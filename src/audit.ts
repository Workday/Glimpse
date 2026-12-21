import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { sha256 } from './cache.js'
import {
	CAPTURE_VERSION,
	type CaptureTarget,
	type Site,
	type TargetAuditResult,
	auditTargets,
	entryKey,
	isSafeRelPath,
	prepareSite,
	resolveBaseline,
	siteSourceFile,
	siteTargets,
	targetKey,
	validateConcurrency,
} from './capture.js'
import type { ResolvedA11yConfig, ResolvedConfig } from './config.js'
import { MAX_DIFF_ENTRIES, escapeMarkdownCell, inlineMarkdownCode, isLabel } from './diff-report.js'
import { GlimpseError, sanitizeMessage, throwIfAborted } from './errors.js'
import { isId } from './ids.js'
import {
	isWithin,
	readRegularFileInside,
	resolveInside,
	toPosix,
	writeFileAtomicInside,
} from './paths.js'
import {
	A11Y_IMPACTS,
	type A11yImpact,
	type A11yReport,
	MAX_STATES_PER_EXAMPLE,
	MAX_STATE_NAME_LENGTH,
	decodeA11yReport,
} from './runtime/protocol.js'
import { MAX_STATIC_FILE_BYTES } from './static.js'
import { GLIMPSE_VERSION } from './version.js'

export const A11Y_REPORT_FILE = 'glimpse-a11y.json'
export const A11Y_SARIF_FILE = 'glimpse-a11y.sarif'
export const MAX_AUDIT_REPORT_BYTES = MAX_STATIC_FILE_BYTES
const MAX_AUDIT_ENTRIES = MAX_DIFF_ENTRIES * (MAX_STATES_PER_EXAMPLE + 1)
const HASH = /^[0-9a-f]{64}$/
const FRAMEWORK = /^[a-z][a-z0-9-]{0,31}$/
const ENVIRONMENT = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_ERROR_LENGTH = 10_000

export type AuditFormat = 'json' | 'markdown' | 'sarif'
export const AUDIT_FORMATS: readonly AuditFormat[] = ['json', 'markdown', 'sarif']

export function isAuditFormat(value: unknown): value is AuditFormat {
	return typeof value === 'string' && (AUDIT_FORMATS as readonly string[]).includes(value)
}

export interface AuditEntry extends TargetAuditResult {
	/** Repo-relative source file for this example variant (or its doc), if known. */
	file?: string
}

export interface AuditSummary {
	entries: number
	violations: number
	incomplete: number
	passes: number
	errors: number
	byImpact: Record<A11yImpact, number>
}

export interface AuditReport {
	schema: 1
	captureVersion?: string
	axeVersion?: string
	chrome: string | null
	summary: AuditSummary
	entries: AuditEntry[]
}

export interface AuditOptions {
	baseline?: string
	baselineAudit?: string
	chrome?: string
	concurrency?: number
	skipBuild?: boolean
	includeStates?: boolean
	format?: AuditFormat
	signal?: AbortSignal
	log?: (message: string) => void
}

export interface AuditResult {
	file: string
	sarifFile?: string
	report: AuditReport
	audited: number
	reused: number
	durationMs: number
}

export type SarifLevel = 'error' | 'warning' | 'note'

export interface SarifReportingDescriptor {
	id: string
	shortDescription: { text: string }
	helpUri?: string
	properties: { tags: string[] }
}

export interface SarifResult {
	ruleId: string
	level: SarifLevel
	message: { text: string }
	locations: [
		{
			physicalLocation?: {
				artifactLocation: { uri: string }
				region: { startLine: number }
			}
			logicalLocations: [{ name: string; kind: 'example' }]
		},
	]
	properties: {
		incomplete?: boolean
		impact: A11yImpact
		example: string
		framework: string
		environment: string
		state?: string
		nodes: number
	}
}

export interface SarifInvocation {
	executionSuccessful: boolean
	toolExecutionNotifications?: {
		level: 'error'
		message: { text: string }
	}[]
}

export interface SarifRun {
	tool: {
		driver: {
			name: string
			version: string
			rules: SarifReportingDescriptor[]
		}
	}
	results: SarifResult[]
	invocations: [SarifInvocation]
}

export interface SarifLog {
	$schema: 'https://json.schemastore.org/sarif-2.1.0.json'
	version: '2.1.0'
	runs: [SarifRun]
}

const IMPACT_RANK: Record<A11yImpact, number> = {
	minor: 0,
	moderate: 1,
	serious: 2,
	critical: 3,
}

export function isA11yImpact(value: unknown): value is A11yImpact {
	return typeof value === 'string' && (A11Y_IMPACTS as readonly string[]).includes(value)
}

export function summarizeAudit(entries: readonly AuditEntry[]): AuditSummary {
	const byImpact: Record<A11yImpact, number> = {
		critical: 0,
		serious: 0,
		moderate: 0,
		minor: 0,
	}
	let violations = 0
	let incomplete = 0
	let passes = 0
	let errors = 0
	for (const entry of entries) {
		const reportFailed = !entry.report || !entry.report.available || entry.report.error !== null
		if (entry.error !== null || reportFailed) errors += 1
		if (!entry.report) continue
		passes += entry.report.passes
		incomplete += entry.report.incomplete.length
		for (const violation of entry.report.violations) {
			violations += 1
			const impact = violation.impact ?? 'moderate'
			byImpact[impact] += 1
		}
	}
	return {
		entries: entries.length,
		violations,
		incomplete,
		passes,
		errors,
		byImpact,
	}
}

export function auditExceedsThreshold(summary: AuditSummary, threshold: A11yImpact): boolean {
	const minRank = IMPACT_RANK[threshold]
	for (const impact of A11Y_IMPACTS) {
		if (IMPACT_RANK[impact] >= minRank && summary.byImpact[impact] > 0) return true
	}
	return false
}

function isHttpUrl(url: string): boolean {
	return /^https?:\/\/[^\s<>()]+$/i.test(url)
}

function entryErrorMessage(entry: AuditEntry): string | null {
	if (entry.error) return entry.error
	if (!entry.report) return 'No accessibility report produced'
	if (entry.report.error) return entry.report.error
	if (!entry.report.available) return 'Accessibility runner unavailable'
	return null
}

function exampleLabel(entry: AuditEntry): string {
	return entry.state
		? `${inlineMarkdownCode(entry.example)} (${escapeMarkdownCell(entry.state)})`
		: inlineMarkdownCode(entry.example)
}

function* findings(report: A11yReport) {
	for (const violation of report.violations) yield { violation, review: false }
	for (const violation of report.incomplete) yield { violation, review: true }
}

export function formatAuditMarkdown(report: AuditReport): string {
	const { entries, violations, incomplete, passes, errors, byImpact } = report.summary
	const lines: string[] = [
		'## Glimpse Accessibility Audit',
		'',
		`Audited **${entries}** entries: **${violations}** violations ` +
			`(${byImpact.critical} critical, ${byImpact.serious} serious, ${byImpact.moderate} moderate, ${byImpact.minor} minor), ` +
			`${incomplete} review, ${passes} passed${errors > 0 ? `, **${errors} errors**` : ''}.`,
		'',
	]

	interface Row {
		impact: A11yImpact
		ruleId: string
		helpUrl: string
		help: string
		entry: AuditEntry
		nodes: number
	}
	const rows: Row[] = []
	const errorEntries: { entry: AuditEntry; message: string }[] = []

	for (const entry of report.entries) {
		const err = entryErrorMessage(entry)
		if (err) errorEntries.push({ entry, message: err })
		if (!entry.report) continue
		for (const { violation, review } of findings(entry.report)) {
			rows.push({
				impact: violation.impact ?? 'moderate',
				ruleId: violation.id,
				helpUrl: violation.helpUrl,
				help: review ? `Manual review — ${violation.help}` : violation.help,
				entry,
				nodes: violation.nodes.length,
			})
		}
	}

	if (rows.length === 0 && errorEntries.length === 0) {
		lines.push('No accessibility violations found.')
		return `${lines.join('\n')}\n`
	}

	if (rows.length > 0) {
		rows.sort(
			(a, b) =>
				IMPACT_RANK[b.impact] - IMPACT_RANK[a.impact] ||
				a.ruleId.localeCompare(b.ruleId) ||
				a.entry.example.localeCompare(b.entry.example) ||
				a.entry.framework.localeCompare(b.entry.framework) ||
				a.entry.environment.localeCompare(b.entry.environment),
		)
		lines.push(
			'| Impact | Rule | Example | Framework | Environment | Nodes | Details |',
			'| --- | --- | --- | --- | --- | --- | --- |',
		)
		for (const row of rows) {
			const ruleCell = isHttpUrl(row.helpUrl)
				? `[${inlineMarkdownCode(row.ruleId)}](${row.helpUrl})`
				: inlineMarkdownCode(row.ruleId)
			lines.push(
				`| ${row.impact} | ${ruleCell} | ${exampleLabel(row.entry)} | ${escapeMarkdownCell(row.entry.framework)} | ${escapeMarkdownCell(row.entry.environment)} | ${row.nodes} | ${escapeMarkdownCell(row.help)} |`,
			)
		}
		lines.push('')
	}

	if (errorEntries.length > 0) {
		lines.push('### Audit Errors', '')
		for (const { entry, message } of errorEntries) {
			lines.push(
				`- ${exampleLabel(entry)} (${escapeMarkdownCell(entry.framework)}, ${escapeMarkdownCell(entry.environment)}): ${escapeMarkdownCell(message)}`,
			)
		}
	}

	return `${lines.join('\n').trimEnd()}\n`
}

function impactToSarifLevel(impact: A11yImpact): SarifLevel {
	if (impact === 'critical' || impact === 'serious') return 'error'
	if (impact === 'moderate') return 'warning'
	return 'note'
}

export function formatAuditSarif(report: AuditReport): SarifLog {
	const rulesById = new Map<string, SarifReportingDescriptor>()
	const results: SarifResult[] = []
	const notifications: NonNullable<SarifInvocation['toolExecutionNotifications']> = []

	for (const entry of report.entries) {
		const err = entryErrorMessage(entry)
		if (err) {
			notifications.push({
				level: 'error',
				message: {
					text: `${entry.example} (${entry.framework}, ${entry.environment}${entry.state ? `, ${entry.state}` : ''}): ${sanitizeMessage(err)}`,
				},
			})
		}
		if (!entry.report) continue
		const uri = entry.file ? toPosix(entry.file) : undefined
		const logicalName = entry.state
			? `${entry.example} (${entry.framework}, ${entry.environment}, ${entry.state})`
			: `${entry.example} (${entry.framework}, ${entry.environment})`

		for (const { violation, review } of findings(entry.report)) {
			if (!rulesById.has(violation.id)) {
				rulesById.set(violation.id, {
					id: violation.id,
					shortDescription: { text: violation.help },
					...(isHttpUrl(violation.helpUrl) ? { helpUri: violation.helpUrl } : {}),
					properties: {
						tags: [...new Set(['accessibility', ...violation.tags])],
					},
				})
			}
			const impact: A11yImpact = violation.impact ?? 'moderate'
			const targets = violation.nodes
				.map(n => n.target.join(' '))
				.filter(Boolean)
				.slice(0, 5)
			const firstSummary = violation.nodes.find(n => n.summary)?.summary
			const details = [
				...(review ? ['Manual review'] : []),
				violation.help,
				`[${logicalName}]`,
				...(targets.length > 0 ? [`Targets: ${targets.join(', ')}`] : []),
				...(firstSummary ? [firstSummary] : []),
			].join(' — ')

			results.push({
				ruleId: violation.id,
				level: review ? 'warning' : impactToSarifLevel(impact),
				message: { text: details },
				locations: [
					{
						...(uri
							? {
									physicalLocation: {
										artifactLocation: { uri },
										region: { startLine: 1 },
									},
								}
							: {}),
						logicalLocations: [{ name: logicalName, kind: 'example' }],
					},
				],
				properties: {
					...(review ? { incomplete: true } : {}),
					impact,
					example: entry.example,
					framework: entry.framework,
					environment: entry.environment,
					...(entry.state ? { state: entry.state } : {}),
					nodes: violation.nodes.length,
				},
			})
		}
	}

	const rules = [...rulesById.values()].toSorted((a, b) => a.id.localeCompare(b.id))
	const invocation: SarifInvocation = {
		executionSuccessful: report.summary.errors === 0,
		...(notifications.length > 0 ? { toolExecutionNotifications: notifications } : {}),
	}

	return {
		$schema: 'https://json.schemastore.org/sarif-2.1.0.json',
		version: '2.1.0',
		runs: [
			{
				tool: {
					driver: {
						name: 'glimpse',
						version: GLIMPSE_VERSION,
						rules,
					},
				},
				results,
				invocations: [invocation],
			},
		],
	}
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

const hasAllowedKeys = (
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[],
) => {
	const keys = Object.keys(value)
	return (
		required.every(k => Object.hasOwn(value, k)) &&
		keys.every(k => required.includes(k) || optional.includes(k))
	)
}

export function computeAxeVersion(
	a11yHash: string | null | undefined,
	a11yConfig: Pick<ResolvedA11yConfig, 'tags' | 'disabledRules'>,
): string | null {
	if (!a11yHash) return null
	return sha256(
		JSON.stringify([
			1,
			a11yHash,
			[...a11yConfig.tags].toSorted(),
			[...a11yConfig.disabledRules].toSorted(),
		]),
	)
}

function decodeAuditEntry(value: unknown): AuditEntry | null {
	if (
		!isObject(value) ||
		!hasAllowedKeys(
			value,
			['example', 'framework', 'environment', 'state', 'report', 'error'],
			['file', 'manifestHash'],
		)
	) {
		return null
	}
	const { example, framework, environment, state, error, file, manifestHash } = value
	if (
		!isId(example) ||
		typeof framework !== 'string' ||
		!FRAMEWORK.test(framework) ||
		typeof environment !== 'string' ||
		!ENVIRONMENT.test(environment)
	) {
		return null
	}
	if (
		state !== null &&
		(typeof state !== 'string' || state.length === 0 || state.length > MAX_STATE_NAME_LENGTH)
	) {
		return null
	}
	if (error !== null && (typeof error !== 'string' || error.length > MAX_ERROR_LENGTH)) return null
	if (file !== undefined && !isSafeRelPath(file)) return null
	if (manifestHash !== undefined && (typeof manifestHash !== 'string' || !HASH.test(manifestHash)))
		return null
	const rawReport = value['report']
	const report = rawReport === null ? null : decodeA11yReport(rawReport)
	if (rawReport !== null && !report) return null
	return {
		example,
		framework,
		environment,
		state,
		report,
		error,
		...(file !== undefined ? { file } : {}),
		...(manifestHash !== undefined ? { manifestHash } : {}),
	}
}

export function decodeAuditReport(value: unknown): AuditReport | null {
	if (
		!isObject(value) ||
		!hasAllowedKeys(
			value,
			['schema', 'chrome', 'summary', 'entries'],
			['captureVersion', 'axeVersion'],
		)
	) {
		return null
	}
	const { schema, chrome, summary, entries, captureVersion, axeVersion } = value
	if (schema !== 1 || (chrome !== null && !isLabel(chrome))) return null
	if (captureVersion !== undefined && !isLabel(captureVersion)) return null
	if (axeVersion !== undefined && !isLabel(axeVersion)) return null
	if (!isObject(summary)) return null
	if (!Array.isArray(entries) || entries.length > MAX_AUDIT_ENTRIES) return null
	const seen = new Set<string>()
	const decoded: AuditEntry[] = []
	for (const raw of entries) {
		const item = decodeAuditEntry(raw)
		if (!item) return null
		const key = `${entryKey(item)}\0${item.state === null ? '0' : `1:${item.state}`}`
		if (seen.has(key)) return null
		seen.add(key)
		decoded.push(item)
	}
	return {
		schema: 1,
		...(captureVersion !== undefined ? { captureVersion } : {}),
		...(axeVersion !== undefined ? { axeVersion } : {}),
		chrome,
		summary: summarizeAudit(decoded),
		entries: decoded,
	}
}

export async function readBaselineAudit(
	config: ResolvedConfig,
	options: { baseline?: string | undefined; baselineAudit?: string | undefined },
	signal?: AbortSignal,
): Promise<AuditReport | null> {
	throwIfAborted(signal)
	let file: string
	let rootDir: string
	let label: string
	let scopeName: string
	if (options.baselineAudit !== undefined) {
		const resolved = await resolveInside(
			config.root,
			config.root,
			options.baselineAudit,
			'--baseline-audit',
		)
		if (isWithin(path.join(config.root, '.git'), resolved)) {
			throw new GlimpseError(
				`--baseline-audit must be outside .git: ${path.relative(config.root, resolved)}`,
			)
		}
		const candidate = path.resolve(config.root, options.baselineAudit)
		label = path.relative(config.root, candidate)
		const info = await lstat(candidate).catch(() => null)
		if (!info) return null
		if (resolved !== candidate) {
			throw new GlimpseError(`Refusing to read ${label}: not a regular file inside the project`)
		}
		file = candidate
		rootDir = config.root
		scopeName = 'project'
	} else if (options.baseline !== undefined) {
		const baselineDir = await resolveBaseline(config, options.baseline)
		file = path.join(baselineDir, A11Y_REPORT_FILE)
		label = path.relative(config.root, file)
		const info = await lstat(file).catch(() => null)
		if (!info) return null
		rootDir = baselineDir
		scopeName = 'baseline'
	} else {
		return null
	}
	const data = await readRegularFileInside(rootDir, file, MAX_AUDIT_REPORT_BYTES)
	if (!data) {
		throw new GlimpseError(`Refusing to read ${label}: not a regular file inside the ${scopeName}`)
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(data.toString('utf8'))
	} catch {}
	const decoded = decodeAuditReport(parsed)
	if (!decoded) throw new GlimpseError(`${label} is not a valid Glimpse audit report`)
	return decoded
}

export function planAudit(
	targets: readonly CaptureTarget[],
	baseline: AuditReport | null,
	axeVersion: string | null,
	includeStates: boolean,
	captureVersion = CAPTURE_VERSION,
): (AuditEntry[] | undefined)[] {
	if (
		!baseline ||
		!axeVersion ||
		baseline.captureVersion !== captureVersion ||
		baseline.axeVersion !== axeVersion
	) {
		return targets.map(() => undefined)
	}
	const byTarget = new Map<string, AuditEntry[]>()
	for (const entry of baseline.entries) {
		const key = entryKey(entry)
		let list = byTarget.get(key)
		if (!list) {
			list = []
			byTarget.set(key, list)
		}
		list.push(entry)
	}
	return targets.map(target => {
		const prior = byTarget.get(targetKey(target))
		if (!prior) return undefined
		if (includeStates && target.states.some(s => !s.steps)) return undefined
		const expectedStates: (string | null)[] = includeStates
			? [null, ...target.states.map(s => s.name)]
			: [null]
		if (includeStates && prior.length !== expectedStates.length) return undefined
		const byState = new Map<string | null, AuditEntry>()
		for (const item of prior) byState.set(item.state, item)
		const matched: AuditEntry[] = []
		for (const state of expectedStates) {
			const item = byState.get(state)
			if (!item || item.manifestHash !== target.manifestHash || entryErrorMessage(item) !== null) {
				return undefined
			}
			matched.push(item)
		}
		return matched
	})
}

export function buildAuditReport(
	site: Site,
	targets: readonly CaptureTarget[],
	entriesByTarget: ReadonlyMap<CaptureTarget, readonly TargetAuditResult[]>,
	meta: { chrome: string | null; captureVersion?: string; axeVersion?: string | null },
): AuditReport {
	const entries: AuditEntry[] = []
	for (const target of targets) {
		const list = entriesByTarget.get(target)
		if (!list) throw new GlimpseError(`Missing audit result for ${target.example}`)
		for (const raw of list) {
			const file = siteSourceFile(site, raw.example, raw.framework)
			entries.push({
				example: raw.example,
				framework: raw.framework,
				environment: raw.environment,
				state: raw.state,
				manifestHash: target.manifestHash,
				report: raw.report,
				error: raw.error,
				...(file ? { file } : {}),
			})
		}
	}
	return {
		schema: 1,
		...(meta.captureVersion ? { captureVersion: meta.captureVersion } : {}),
		...(meta.axeVersion ? { axeVersion: meta.axeVersion } : {}),
		chrome: meta.chrome,
		summary: summarizeAudit(entries),
		entries,
	}
}

export async function audit(
	config: ResolvedConfig,
	options: AuditOptions = {},
): Promise<AuditResult> {
	const started = Date.now()
	const { signal, log = () => {}, includeStates = true } = options
	throwIfAborted(signal)
	const concurrency = validateConcurrency(options.concurrency)
	const baseline = await readBaselineAudit(
		config,
		{ baseline: options.baseline, baselineAudit: options.baselineAudit },
		signal,
	)
	throwIfAborted(signal)
	const site = await prepareSite(config, options)
	throwIfAborted(signal)
	if (site.hasA11y === false) {
		throw new GlimpseError(
			'Accessibility auditing is unavailable in this build (install "axe-core" and ensure a11y.enabled is not false)',
		)
	}
	const axeVersion = computeAxeVersion(site.a11yHash, config.a11y)
	const targets = siteTargets(site)
	const reused = planAudit(targets, baseline, axeVersion, includeStates, CAPTURE_VERSION)
	const pending = targets.filter((_, i) => !reused[i])
	const entriesByTarget = new Map<CaptureTarget, readonly TargetAuditResult[]>()
	for (const [i, target] of targets.entries()) {
		const prior = reused[i]
		if (prior) entriesByTarget.set(target, prior)
	}
	let chrome: string | null =
		targets.length > 0 && pending.length === 0 ? (baseline?.chrome ?? null) : null
	let auditedCount = 0
	const auditBatch = async (batch: CaptureTarget[]) => {
		const audited = await auditTargets(batch, {
			siteDir: site.outDir,
			basePath: site.basePath,
			chrome: options.chrome,
			concurrency,
			includeStates,
			signal,
			log,
		})
		throwIfAborted(signal)
		for (const [i, target] of batch.entries()) {
			const targetEntries = audited.entriesByTarget[i]
			if (targetEntries) entriesByTarget.set(target, targetEntries)
		}
		auditedCount += batch.length
		return audited.chrome
	}
	if (pending.length > 0) {
		const version = await auditBatch(pending)
		if (baseline?.chrome && baseline.chrome !== version && pending.length < targets.length) {
			log(
				`baseline audit entries were captured with ${baseline.chrome} but changed ones with ${version}; re-auditing reused entries`,
			)
			await auditBatch(targets.filter((_, i) => Boolean(reused[i])))
			reused.fill(undefined)
		}
		chrome = version
	}
	const report = buildAuditReport(site, targets, entriesByTarget, {
		chrome,
		captureVersion: CAPTURE_VERSION,
		axeVersion,
	})
	const file = path.join(site.outDir, A11Y_REPORT_FILE)
	await writeFileAtomicInside(site.outDir, file, `${JSON.stringify(report, null, '\t')}\n`, {
		signal,
	})
	let sarifFile: string | undefined
	if (options.format === 'sarif') {
		sarifFile = path.join(site.outDir, A11Y_SARIF_FILE)
		const sarif = formatAuditSarif(report)
		await writeFileAtomicInside(site.outDir, sarifFile, `${JSON.stringify(sarif, null, '\t')}\n`, {
			signal,
		})
	}
	return {
		file,
		...(sarifFile ? { sarifFile } : {}),
		report,
		audited: auditedCount,
		reused: targets.length - auditedCount,
		durationMs: Date.now() - started,
	}
}
