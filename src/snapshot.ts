import { lstat, mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
	A11Y_REPORT_FILE,
	type AuditEntry,
	type AuditReport,
	buildAuditReport,
	computeAxeVersion,
	planAudit,
	readBaselineAudit,
} from './audit.js'
import { MANIFEST_FILE, MAX_MANIFEST_BYTES } from './build.js'
import { sha256 } from './cache.js'
import {
	CAPTURE_VERSION,
	DEFAULT_BASELINE,
	type Capture,
	type CaptureTarget,
	type Site,
	type StateCapture,
	type TargetAuditResult,
	auditTargets,
	byKey,
	captureTargets,
	decodeSite,
	entryKey,
	imagePath,
	prepareSite,
	readVerifiedImage,
	resolveBaseline,
	siteTargets,
	targetKey,
	validateConcurrency,
	validateStepTimeout,
} from './capture.js'
import type { ResolvedConfig } from './config.js'
import {
	DEFAULT_THRESHOLD,
	DIFF_FILE,
	type DiffEntry,
	type DiffReport,
	type DiffStatus,
	MAX_BEHAVIOR_TEXT,
	MAX_DIFF_ENTRIES,
	RELEASES_FILE,
	type ReleaseIndex,
	type StateDiff,
	decodeDiffReport,
	decodeReleaseIndex,
	diffEntryId,
	isLabel,
	isRelativeUrl,
	isThreshold,
	parseDiffEntryId,
	summarize,
} from './diff-report.js'
import { GlimpseError, abortError, throwIfAborted } from './errors.js'
import { isId } from './ids.js'
import type { Manifest } from './manifest.js'
import {
	isWithin,
	readRegularFileInside,
	resolveInside,
	toPosix,
	writeFileAtomicInside,
} from './paths.js'
import { MAX_STATES_PER_EXAMPLE } from './runtime/protocol.js'
import { MAX_STATIC_FILE_BYTES } from './static.js'

export { DEFAULT_BASELINE, type Site, decodeSite, prepareSite, siteTargets }

export const SNAPSHOT_FILE = 'glimpse-snapshot.json'

export interface SnapshotEntry extends Capture {
	example: string
	framework: string
	environment: string
	/** The manifest's per-environment hash; an unchanged hash lets `diff` reuse this entry. */
	manifestHash: string
}

export interface Snapshot {
	captureVersion?: string
	schema: 1
	/** Browser that produced the most recent captures, e.g. `HeadlessChrome/131.0.6778.85`. */
	chrome: string | null
	entries: SnapshotEntry[]
}

export interface SnapshotOptions {
	/** Baseline directory inside the project root. Default: `.glimpse-snapshots`. */
	baseline?: string
	/** Optional baseline audit report file used when `audit` is enabled. */
	baselineAudit?: string
	/** Run axe-core accessibility audits in the same Chrome pass and emit `glimpse-a11y.json`. */
	audit?: boolean
	/** Chrome or Chromium executable. Default: `GLIMPSE_CHROME`, then an installed Chrome. */
	chrome?: string
	/** Parallel capture pages (1–16). Default: 4. */
	concurrency?: number
	/** Per-step interaction timeout in milliseconds for declared states (50–15000). Default: 15000. */
	stepTimeoutMs?: number
	skipBuild?: boolean
	signal?: AbortSignal
	/** Receives warnings, such as capturing with an unpinned local Chrome. */
	log?: (message: string) => void
}

export interface DiffOptions extends SnapshotOptions {
	/** Per-pixel YIQ threshold from 0 to 1. Default: 0.1. */
	threshold?: number
	/** Label for the baseline side of the report. Default: `baseline`. */
	base?: string
	/** Label for the candidate side of the report. Default: `current`. */
	head?: string
}

export interface CaptureStats {
	entries: number
	/** Entries captured in Chrome because they were new, changed, or missing a valid baseline image. */
	captured: number
	/** Entries reused from the baseline without launching Chrome. */
	skipped: number
	durationMs: number
}

export interface CombinedAuditResult {
	file: string
	report: AuditReport
	audited: number
	reused: number
}

export interface SnapshotResult extends CaptureStats {
	/** False when a failed capture prevented publication of the baseline. */
	published: boolean
	file: string
	snapshot: Snapshot
	removed: number
	audit?: CombinedAuditResult
}

export interface DiffResult extends CaptureStats {
	file: string
	report: DiffReport
	counts: Record<DiffStatus, number>
	audit?: CombinedAuditResult
}

export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024
const HASH = /^[0-9a-f]{64}$/
const IMAGE_REL = /^img\/[0-9a-f]{2}\/([0-9a-f]{64})\.webp$/
const FRAMEWORK = /^[a-z][a-z0-9-]{0,31}$/
const ENVIRONMENT = /^[a-z0-9][a-z0-9-]{0,63}$/
// oxlint-disable-next-line no-control-regex
const LABEL_CONTROL = /[\u0000-\u001f\u007f]/

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)
const isHash = (v: unknown): v is string => typeof v === 'string' && HASH.test(v)
const isFramework = (v: unknown): v is string => typeof v === 'string' && FRAMEWORK.test(v)
const hasExactKeys = (value: Record<string, unknown>, keys: string[]) =>
	Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))

function decodeVisual(value: unknown) {
	if (!isObject(value) || !hasExactKeys(value, ['hash', 'path'])) return null
	const { hash, path: rel } = value
	if (!isHash(hash) || !isRelativeUrl(rel) || rel !== imagePath(hash)) return null
	return { hash, path: rel }
}

function decodeEntry(value: unknown): SnapshotEntry | null {
	const keys = ['example', 'framework', 'environment', 'manifestHash', 'visual', 'behavior']
	if (!isObject(value)) return null
	const { example, framework, environment, manifestHash, behavior, states, failed } = value
	if (states !== undefined) keys.push('states')
	if (failed !== undefined) keys.push('failed')
	if (!hasExactKeys(value, keys) || (failed !== undefined && failed !== true)) return null
	if (!isId(example) || !isFramework(framework) || !isHash(manifestHash)) return null
	if (typeof environment !== 'string' || !ENVIRONMENT.test(environment)) return null
	const visual = decodeVisual(value['visual'])
	if (!visual) return null
	const decodedStates: StateCapture[] = []
	if (states !== undefined) {
		if (!Array.isArray(states) || states.length > MAX_STATES_PER_EXAMPLE) return null
		const names = new Set<string>()
		for (const state of states) {
			if (!isObject(state) || !hasExactKeys(state, ['name', 'status', 'visual'])) return null
			const { name, status } = state
			if (!isLabel(name) || names.has(name)) return null
			names.add(name)
			if (status === 'failed') {
				if (state['visual'] === null) {
					decodedStates.push({ name, status, visual: null })
				} else {
					const image = decodeVisual(state['visual'])
					if (!image) return null
					decodedStates.push({ name, status, visual: image })
				}
			} else if (status === 'passed') {
				const image = decodeVisual(state['visual'])
				if (!image) return null
				decodedStates.push({ name, status, visual: image })
			} else {
				return null
			}
		}
	}
	if (!isObject(behavior) || !hasExactKeys(behavior, ['hash', 'text'])) return null
	const { hash: behaviorHash, text } = behavior
	if (typeof text !== 'string' || text.length > MAX_BEHAVIOR_TEXT || behaviorHash !== sha256(text))
		return null
	return {
		example,
		framework,
		environment,
		manifestHash,
		visual,
		...(states ? { states: decodedStates } : {}),
		...(failed ? { failed } : {}),
		behavior: { hash: behaviorHash, text },
	}
}

export function decodeSnapshot(value: unknown): Snapshot | null {
	if (!isObject(value)) return null
	const { schema, chrome, entries, captureVersion } = value
	const keys = ['schema', 'chrome', 'entries']
	if (captureVersion !== undefined) {
		if (!isLabel(captureVersion)) return null
		keys.push('captureVersion')
	}
	if (!hasExactKeys(value, keys)) return null
	if (schema !== 1 || (chrome !== null && !isLabel(chrome))) return null
	if (!Array.isArray(entries) || entries.length > MAX_DIFF_ENTRIES) return null
	const seen = new Set<string>()
	const decoded: SnapshotEntry[] = []
	for (const raw of entries) {
		const entry = decodeEntry(raw)
		if (!entry || seen.has(entryKey(entry))) return null
		seen.add(entryKey(entry))
		decoded.push(entry)
	}
	return { schema: 1, chrome, entries: decoded, ...(captureVersion ? { captureVersion } : {}) }
}

function* boundedJsonEntries(
	prefix: string,
	entries: readonly unknown[],
	maxEntries: number,
	maxBytes: number,
	tooManyMessage: string,
	tooLargeMessage: string,
): Generator<string> {
	if (entries.length > maxEntries) throw new GlimpseError(tooManyMessage)
	if (entries.length === 0) {
		const empty = `${prefix}]\n}\n`
		if (Buffer.byteLength(empty, 'utf8') > maxBytes) throw new GlimpseError(tooLargeMessage)
		yield empty
		return
	}
	const open = `${prefix}\n`
	const close = '\t]\n}\n'
	const closeBytes = Buffer.byteLength(close, 'utf8')
	let totalBytes = Buffer.byteLength(open, 'utf8')
	if (totalBytes + closeBytes > maxBytes) throw new GlimpseError(tooLargeMessage)
	yield open
	for (let i = 0; i < entries.length; i++) {
		const raw = JSON.stringify(entries[i], null, '\t')
		const suffix = i < entries.length - 1 ? ',\n' : '\n'
		const chunk = `\t\t${raw.replaceAll('\n', '\n\t\t')}${suffix}`
		totalBytes += Buffer.byteLength(chunk, 'utf8')
		if (totalBytes + closeBytes > maxBytes) throw new GlimpseError(tooLargeMessage)
		yield chunk
	}
	yield close
}

function entriesPrefix(fields: Record<string, unknown>) {
	const json = JSON.stringify({ schema: 1, ...fields }, null, '\t')
	return `${json.slice(0, -2)},\n\t"entries": [`
}

export function snapshotChunks(value: Snapshot): Iterable<string> {
	const prefix = entriesPrefix({ captureVersion: value.captureVersion, chrome: value.chrome })
	return boundedJsonEntries(
		prefix,
		value.entries,
		MAX_DIFF_ENTRIES,
		MAX_SNAPSHOT_BYTES,
		`Snapshot has ${value.entries.length} entries, exceeding the limit of ${MAX_DIFF_ENTRIES}`,
		`${SNAPSHOT_FILE} exceeds the ${MAX_SNAPSHOT_BYTES}-byte limit`,
	)
}

export function diffReportChunks(report: DiffReport): Iterable<string> {
	const { base, head, captureVersion, chrome, threshold } = report
	const prefix = entriesPrefix({ base, head, captureVersion, chrome, threshold })
	return boundedJsonEntries(
		prefix,
		report.entries,
		MAX_DIFF_ENTRIES,
		MAX_STATIC_FILE_BYTES,
		`Diff report has ${report.entries.length} entries, exceeding the limit of ${MAX_DIFF_ENTRIES}`,
		`${DIFF_FILE} exceeds the ${MAX_STATIC_FILE_BYTES}-byte static serving limit`,
	)
}

export function formatSnapshot(value: Snapshot): string {
	return [...snapshotChunks(value)].join('')
}

export function formatDiffReport(report: DiffReport): string {
	return [...diffReportChunks(report)].join('')
}

async function readSnapshot(dir: string, projectRoot: string): Promise<Snapshot | null> {
	const file = path.join(dir, SNAPSHOT_FILE)
	const label = toPosix(path.relative(projectRoot, file))
	const info = await lstat(file).catch(() => null)
	if (!info) return null
	const data = await readRegularFileInside(dir, file, MAX_SNAPSHOT_BYTES)
	if (!data)
		throw new GlimpseError(`Refusing to read ${label}: not a regular file inside the baseline`)
	let parsed: unknown
	try {
		parsed = JSON.parse(data.toString('utf8'))
	} catch {}
	const decoded = decodeSnapshot(parsed)
	if (!decoded) throw new GlimpseError(`${label} is not a valid Glimpse snapshot`)
	return decoded
}

export async function planCapture(
	targets: CaptureTarget[],
	baseline: Snapshot | null,
	baselineDir: string,
	signal?: AbortSignal,
): Promise<(SnapshotEntry | undefined)[]> {
	throwIfAborted(signal)
	if (baseline?.captureVersion !== CAPTURE_VERSION) return targets.map(() => undefined)
	const previous = new Map(baseline.entries.map(e => [entryKey(e), e]))
	const results = await Promise.all(
		targets.map(async target => {
			throwIfAborted(signal)
			const prior = previous.get(targetKey(target))
			if (!prior || prior.manifestHash !== target.manifestHash) return undefined
			if (prior.failed || (prior.states?.length ?? 0) !== target.states.length) return undefined
			for (const [index, state] of (prior.states ?? []).entries()) {
				if (
					state.status !== 'passed' ||
					state.name !== target.states[index]?.name ||
					!target.states[index]?.steps ||
					!(await readVerifiedImage(baselineDir, state.visual.path, state.visual.hash))
				)
					return undefined
			}
			const valid = await readVerifiedImage(baselineDir, prior.visual.path, prior.visual.hash)
			return valid ? prior : undefined
		}),
	)
	throwIfAborted(signal)
	return results
}

export function diffEntries(before: SnapshotEntry[], after: SnapshotEntry[]): DiffEntry[] {
	const old = new Map(before.map(e => [entryKey(e), e]))
	const fresh = new Map(after.map(e => [entryKey(e), e]))
	return [...new Set([...old.keys(), ...fresh.keys()])].toSorted(byKey).map((key): DiffEntry => {
		const b = old.get(key)
		const a = fresh.get(key)
		const source = a ?? b
		if (!source) throw new GlimpseError('Missing diff entry')
		const { example, framework, environment } = source
		const id = { example, framework, environment }
		const prior = new Map(b?.states?.map(s => [s.name, s]))
		const current = new Map(a?.states?.map(s => [s.name, s]))
		const states = [...new Set([...current.keys(), ...prior.keys()])].map((name): StateDiff => ({
			name,
			status: current.get(name)?.status ?? 'removed',
			visual: {
				before: prior.get(name)?.visual?.path ?? null,
				after: current.get(name)?.visual?.path ?? null,
			},
		}))
		const failed = a?.failed || states.some(s => s.status === 'failed')
		if (
			a &&
			b &&
			!failed &&
			!b.failed &&
			a.visual.hash === b.visual.hash &&
			a.behavior.hash === b.behavior.hash &&
			states.every(s => s.status === 'passed' && s.visual.before === s.visual.after)
		)
			return { ...id, status: 'unchanged', visual: null, behavior: null }
		return {
			...id,
			status: !a ? 'removed' : !b ? 'added' : 'changed',
			visual: { before: b?.visual.path ?? null, after: a?.visual.path ?? null },
			behavior: { before: b?.behavior.text ?? '', after: a?.behavior.text ?? '' },
			...(states.length ? { states } : {}),
			...(failed ? { failed: true } : {}),
		}
	})
}

interface CollectedAudit {
	report: AuditReport
	audited: number
	reused: number
}

interface Collected {
	site: Site
	baseline: Snapshot | null
	baselineDir: string
	current: SnapshotEntry[]
	captured: number
	skipped: number
	chrome: string | null
	audit?: CollectedAudit
}

async function collect(
	config: ResolvedConfig,
	options: SnapshotOptions,
	mode: 'snapshot' | 'diff',
	threshold = DEFAULT_THRESHOLD,
): Promise<Collected> {
	const { signal, log = () => {} } = options
	const withAudit = options.audit === true
	throwIfAborted(signal)
	const concurrency = validateConcurrency(options.concurrency)
	const stepTimeoutMs = validateStepTimeout(options.stepTimeoutMs)
	const projectRoot = config.root
	const baselineOption = options.baseline ?? DEFAULT_BASELINE
	const baselineDir = await resolveBaseline(config, baselineOption)
	const baseline = await readSnapshot(baselineDir, projectRoot)
	throwIfAborted(signal)
	if (mode === 'diff' && !baseline)
		throw new GlimpseError(
			`No baseline at ${toPosix(path.relative(config.root, path.join(baselineDir, SNAPSHOT_FILE)))}; run "glimpse snapshot" first`,
		)
	const baselineAudit = withAudit
		? await readBaselineAudit(
				config,
				{ baseline: baselineOption, baselineAudit: options.baselineAudit },
				signal,
			)
		: null
	throwIfAborted(signal)
	const site = await prepareSite(config, options)
	throwIfAborted(signal)
	if (withAudit && site.hasA11y === false) {
		throw new GlimpseError(
			'Accessibility auditing is unavailable in this build (install "axe-core" and ensure a11y.enabled is not false)',
		)
	}
	const targets = siteTargets(site)
	if (targets.length > MAX_DIFF_ENTRIES) {
		throw new GlimpseError(
			`Site has ${targets.length} capture targets, exceeding the limit of ${MAX_DIFF_ENTRIES}`,
		)
	}
	const reused = await planCapture(targets, baseline, baselineDir, signal)
	throwIfAborted(signal)
	const axeVersion = withAudit ? computeAxeVersion(site.a11yHash, config.a11y) : null
	const reusedAudit: (AuditEntry[] | undefined)[] = withAudit
		? planAudit(targets, baselineAudit, axeVersion, true, CAPTURE_VERSION)
		: []
	const pending = targets.filter((_, i) => !reused[i])
	let chrome = baseline?.chrome ?? null
	const fresh = new Map<CaptureTarget, Capture>()
	const freshAudits = new Map<CaptureTarget, TargetAuditResult[]>()
	const previous = new Map(baseline?.entries.map(e => [entryKey(e), e]))
	const lookup = (target: CaptureTarget) => previous.get(targetKey(target))
	const captureBatch = async (batch: CaptureTarget[]) => {
		const result = await captureTargets(batch, {
			siteDir: site.outDir,
			basePath: site.basePath,
			store: mode === 'snapshot' ? baselineDir : site.outDir,
			...(mode === 'diff' ? { baseline: { dir: baselineDir, lookup, threshold } } : {}),
			...(withAudit ? { audit: true } : {}),
			...(stepTimeoutMs !== undefined ? { stepTimeoutMs } : {}),
			chrome: options.chrome,
			concurrency,
			signal,
			log,
		})
		throwIfAborted(signal)
		batch.forEach((target, i) => {
			const capture = result.captures[i]
			if (capture) fresh.set(target, capture)
			const auditEntries = result.auditEntries[i]
			if (withAudit && auditEntries) freshAudits.set(target, auditEntries)
		})
		return result.chrome
	}
	if (pending.length > 0) {
		const version = await captureBatch(pending)
		if (chrome && chrome !== version && pending.length < targets.length) {
			log(
				`baseline entries were captured with ${chrome} but changed ones with ${version}; recapturing reused entries`,
			)
			await captureBatch(targets.filter((_, i) => Boolean(reused[i])))
			reused.fill(undefined)
		}
		chrome = version
	}
	let audit: CollectedAudit | undefined
	if (withAudit) {
		const runAuditBatch = async (batch: CaptureTarget[]) => {
			const standalone = await auditTargets(batch, {
				siteDir: site.outDir,
				basePath: site.basePath,
				chrome: options.chrome,
				concurrency,
				includeStates: true,
				signal,
				log,
			})
			throwIfAborted(signal)
			batch.forEach((target, i) => {
				const targetEntries = standalone.entriesByTarget[i]
				if (targetEntries) freshAudits.set(target, targetEntries)
			})
			return standalone.chrome
		}
		const auditPending = targets.filter((target, i) => !freshAudits.has(target) && !reusedAudit[i])
		let auditChrome: string | null =
			freshAudits.size > 0 ? chrome : (baselineAudit?.chrome ?? chrome)
		if (auditPending.length > 0) {
			auditChrome = await runAuditBatch(auditPending)
		}
		if (
			freshAudits.size > 0 &&
			baselineAudit?.chrome &&
			auditChrome &&
			baselineAudit.chrome !== auditChrome
		) {
			const staleReusedAudit = targets.filter(
				(target, i) => !freshAudits.has(target) && Boolean(reusedAudit[i]),
			)
			if (staleReusedAudit.length > 0) {
				log(
					`baseline audit entries were captured with ${baselineAudit.chrome} but changed ones with ${auditChrome}; re-auditing reused entries`,
				)
				auditChrome = await runAuditBatch(staleReusedAudit)
				reusedAudit.fill(undefined)
			}
		}
		const auditEntriesByTarget = new Map<CaptureTarget, readonly TargetAuditResult[]>()
		for (const [i, target] of targets.entries()) {
			const entries = freshAudits.get(target) ?? reusedAudit[i]
			if (entries) auditEntriesByTarget.set(target, entries)
		}
		audit = {
			report: buildAuditReport(site, targets, auditEntriesByTarget, {
				chrome: targets.length > 0 ? auditChrome : null,
				captureVersion: CAPTURE_VERSION,
				axeVersion,
			}),
			audited: freshAudits.size,
			reused: targets.length - freshAudits.size,
		}
	}
	const capturedCount = fresh.size
	const current = targets.map((target, i): SnapshotEntry => {
		const prior = reused[i]
		if (prior) return prior
		const capture = fresh.get(target)
		if (!capture) throw new GlimpseError(`Missing capture for ${target.example}`)
		return {
			example: target.example,
			framework: target.framework,
			environment: target.environment.id,
			manifestHash: target.manifestHash,
			...capture,
		}
	})
	return {
		site,
		baseline,
		baselineDir,
		current,
		captured: capturedCount,
		skipped: targets.length - capturedCount,
		chrome,
		...(audit ? { audit } : {}),
	}
}

export async function snapshot(
	config: ResolvedConfig,
	options: SnapshotOptions = {},
): Promise<SnapshotResult> {
	const started = performance.now()
	const collected = await collect(config, options, 'snapshot')
	throwIfAborted(options.signal)
	const kept = new Set(collected.current.map(entryKey))
	const result: Snapshot = {
		schema: 1,
		captureVersion: CAPTURE_VERSION,
		chrome: collected.chrome,
		entries: collected.current,
	}
	const file = path.join(collected.baselineDir, SNAPSHOT_FILE)
	const auditFile = path.join(collected.baselineDir, A11Y_REPORT_FILE)
	const published = !result.entries.some(e => e.failed)
	if (published) {
		await writeFileAtomicInside(collected.baselineDir, file, snapshotChunks(result), {
			signal: options.signal,
		})
		if (collected.audit) {
			await writeFileAtomicInside(
				collected.baselineDir,
				auditFile,
				`${JSON.stringify(collected.audit.report, null, '\t')}\n`,
				{ signal: options.signal },
			)
		}
	}
	return {
		published,
		file,
		snapshot: result,
		entries: result.entries.length,
		captured: collected.captured,
		skipped: collected.skipped,
		removed: (collected.baseline?.entries ?? []).filter(e => !kept.has(entryKey(e))).length,
		durationMs: Math.round(performance.now() - started),
		...(collected.audit ? { audit: { file: auditFile, ...collected.audit } } : {}),
	}
}

function diffLabel(name: string, label: string): string {
	if (!isLabel(label) || LABEL_CONTROL.test(label))
		throw new GlimpseError(`Invalid --${name} label: ${JSON.stringify(label)}`)
	return label
}

async function copyImage(
	fromRoot: string,
	toRoot: string,
	rel: string,
	signal?: AbortSignal,
): Promise<boolean> {
	throwIfAborted(signal)
	const match = IMAGE_REL.exec(rel)
	const expectedHash = match?.[1]
	if (!expectedHash) return false
	const target = path.join(toRoot, rel)
	if (await readVerifiedImage(toRoot, rel, expectedHash)) return true
	const data = await readVerifiedImage(fromRoot, rel, expectedHash)
	if (!data) return false
	throwIfAborted(signal)
	await writeFileAtomicInside(toRoot, target, data, { signal })
	return true
}

export const MAX_ACCEPT_BASELINE_BATCH = 500

export interface AcceptBaselineOptions {
	id: string
	diffDir: string
	baseline?: string | undefined
	manifest?: Manifest | undefined
	signal?: AbortSignal | undefined
}

export interface AcceptBaselineResult {
	accepted: DiffEntry
	report: DiffReport
	counts: Record<DiffStatus, number>
}

export interface AcceptBaselinesOptions {
	ids: readonly string[]
	diffDir: string
	baseline?: string | undefined
	manifest?: Manifest | undefined
	signal?: AbortSignal | undefined
}

export interface AcceptBaselinesResult {
	accepted: DiffEntry[]
	report: DiffReport
	counts: Record<DiffStatus, number>
}

async function readDiffSite(diffDir: string): Promise<Site | null> {
	const data = await readRegularFileInside(
		diffDir,
		path.join(diffDir, MANIFEST_FILE),
		MAX_MANIFEST_BYTES,
	)
	if (!data) return null
	let parsed: unknown
	try {
		parsed = JSON.parse(data.toString('utf8'))
	} catch {
		return null
	}
	return decodeSite(parsed, diffDir)
}

const baselineAcceptLocks = new Map<string, Promise<void>>()

async function withBaselineLock<T>(
	lockKey: string,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	throwIfAborted(signal)
	const previous = baselineAcceptLocks.get(lockKey) ?? Promise.resolve()
	let release!: () => void
	const current = new Promise<void>(resolve => {
		release = resolve
	})
	const tail = previous.then(() => current)
	baselineAcceptLocks.set(lockKey, tail)
	void tail.finally(() => {
		if (baselineAcceptLocks.get(lockKey) === tail) {
			baselineAcceptLocks.delete(lockKey)
		}
	})
	try {
		if (signal) {
			await new Promise<void>((resolve, reject) => {
				if (signal.aborted) {
					reject(abortError(signal))
					return
				}
				const onAbort = () => reject(abortError(signal))
				signal.addEventListener('abort', onAbort, { once: true })
				void previous.finally(() => {
					signal.removeEventListener('abort', onAbort)
					resolve()
				})
			})
		} else {
			await previous
		}
		throwIfAborted(signal)
		return await fn()
	} finally {
		release()
	}
}

export async function acceptBaselines(
	config: ResolvedConfig,
	options: AcceptBaselinesOptions,
): Promise<AcceptBaselinesResult> {
	throwIfAborted(options.signal)
	if (!Array.isArray(options.ids) || options.ids.length === 0) {
		throw new GlimpseError('ids must be a non-empty list of diff entry ids')
	}
	if (options.ids.length > MAX_ACCEPT_BASELINE_BATCH) {
		throw new GlimpseError(
			`Cannot accept more than ${MAX_ACCEPT_BASELINE_BATCH} baseline entries in a single batch`,
		)
	}
	const uniqueIds: string[] = []
	const seenIds = new Set<string>()
	for (const id of options.ids) {
		if (typeof id !== 'string' || !parseDiffEntryId(id)) {
			throw new GlimpseError(`Invalid diff entry id: ${JSON.stringify(id)}`)
		}
		if (!seenIds.has(id)) {
			seenIds.add(id)
			uniqueIds.push(id)
		}
	}

	const baselineDir = await resolveBaseline(config, options.baseline ?? DEFAULT_BASELINE)
	return withBaselineLock(baselineDir, options.signal, async () => {
		const diffDir = path.resolve(options.diffDir)
		const diffDirReal = await realpath(diffDir).catch(() => null)
		if (!diffDirReal || diffDirReal !== diffDir || !isWithin(config.root, diffDirReal)) {
			throw new GlimpseError('Diff directory is not a real directory inside the project')
		}
		const diffData = await readRegularFileInside(
			diffDirReal,
			path.join(diffDirReal, DIFF_FILE),
			MAX_STATIC_FILE_BYTES,
		)
		if (!diffData) {
			throw new GlimpseError(`No ${DIFF_FILE} found; run "glimpse diff" first`)
		}
		let rawReport: unknown
		try {
			rawReport = JSON.parse(diffData.toString('utf8'))
		} catch {}
		const report = decodeDiffReport(rawReport)
		if (!report) throw new GlimpseError(`${DIFF_FILE} is not a valid Glimpse diff report`)

		const reportById = new Map<string, { index: number; entry: DiffEntry }>()
		for (let i = 0; i < report.entries.length; i++) {
			const entry = report.entries[i]
			if (entry) reportById.set(diffEntryId(entry), { index: i, entry })
		}

		const targets: Array<{
			id: string
			index: number
			entry: DiffEntry
			afterPath: string | null
			visualHash: string | null
		}> = []
		const imagesToCopy = new Set<string>()
		let needsManifest = false

		for (const id of uniqueIds) {
			const found = reportById.get(id)
			if (!found) throw new GlimpseError(`Unknown diff entry "${id}"`)
			const { index, entry } = found
			if (entry.status === 'unchanged') {
				throw new GlimpseError(`Diff entry "${id}" is already unchanged`)
			}
			if (entry.status === 'removed') {
				targets.push({ id, index, entry, afterPath: null, visualHash: null })
				continue
			}
			if (entry.failed || entry.states?.some(s => s.status === 'failed'))
				throw new GlimpseError(`Cannot accept failed capture "${id}"`)
			for (const state of entry.states ?? []) {
				if (state.visual.after) imagesToCopy.add(state.visual.after)
			}
			const afterPath = entry.visual?.after ?? null
			const match = afterPath ? IMAGE_REL.exec(afterPath) : null
			const visualHash = match?.[1] ?? null
			if (!afterPath || !visualHash) {
				throw new GlimpseError(`Diff entry "${id}" has no valid candidate capture image`)
			}
			imagesToCopy.add(afterPath)
			needsManifest = true
			targets.push({ id, index, entry, afterPath, visualHash })
		}

		const existing = (await readSnapshot(baselineDir, config.root)) ?? {
			schema: 1 as const,
			chrome: null,
			entries: [],
		}
		throwIfAborted(options.signal)

		const diffSite = needsManifest ? await readDiffSite(diffDirReal) : null
		throwIfAborted(options.signal)

		for (const afterPath of imagesToCopy) {
			const copied = await copyImage(diffDirReal, baselineDir, afterPath, options.signal)
			if (!copied) {
				throw new GlimpseError(`Candidate capture image missing or corrupted: ${afterPath}`)
			}
		}

		const byEntry = new Map(existing.entries.map(e => [entryKey(e), e]))
		const acceptedByIndex = new Map<number, DiffEntry>()
		const removedIndices = new Set<number>()
		const accepted: DiffEntry[] = []

		for (const { index, entry, afterPath, visualHash } of targets) {
			const targetEntryKey = entryKey(entry)
			if (entry.status === 'removed') {
				byEntry.delete(targetEntryKey)
				removedIndices.add(index)
				accepted.push({
					example: entry.example,
					framework: entry.framework,
					environment: entry.environment,
					status: 'removed',
					visual: null,
					behavior: null,
				})
				continue
			}
			const behaviorText = entry.behavior?.after ?? ''
			const behaviorHash = sha256(behaviorText)
			const manifestHash =
				diffSite?.examples[entry.example]?.variants[entry.framework]?.environments[
					entry.environment
				] ??
				options.manifest?.examples[entry.example]?.variants[entry.framework]?.environments[
					entry.environment
				] ??
				sha256(`${visualHash ?? ''}\0${behaviorHash}`)
			const states: StateCapture[] = []
			for (const state of entry.states ?? []) {
				const rel = state.visual.after
				if (!rel) continue
				const hash = IMAGE_REL.exec(rel)?.[1]
				if (!hash) throw new GlimpseError('Invalid state capture')
				states.push({ name: state.name, status: 'passed', visual: { path: rel, hash } })
			}
			byEntry.set(targetEntryKey, {
				...(states.length ? { states } : {}),
				example: entry.example,
				framework: entry.framework,
				environment: entry.environment,
				manifestHash,
				visual: { hash: visualHash ?? '', path: afterPath ?? '' },
				behavior: { hash: behaviorHash, text: behaviorText },
			})
			const unchangedEntry: DiffEntry = {
				example: entry.example,
				framework: entry.framework,
				environment: entry.environment,
				status: 'unchanged',
				visual: null,
				behavior: null,
			}
			acceptedByIndex.set(index, unchangedEntry)
			accepted.push(unchangedEntry)
		}

		const candidate = acceptedByIndex.size > 0 ? report : existing
		const mixed =
			acceptedByIndex.size < byEntry.size &&
			(candidate.captureVersion !== existing.captureVersion || candidate.chrome !== existing.chrome)
		const nextSnapshot: Snapshot = {
			schema: 1,
			captureVersion: mixed ? undefined : candidate.captureVersion,
			chrome: mixed ? null : (candidate.chrome ?? null),
			entries: [...byEntry.entries()].toSorted(([a], [b]) => byKey(a, b)).map(([, e]) => e),
		}
		await writeFileAtomicInside(
			baselineDir,
			path.join(baselineDir, SNAPSHOT_FILE),
			snapshotChunks(nextSnapshot),
			{ signal: options.signal },
		)

		const nextEntries: DiffEntry[] = []
		for (let i = 0; i < report.entries.length; i++) {
			if (removedIndices.has(i)) continue
			const updated = acceptedByIndex.get(i)
			const original = report.entries[i]
			if (updated) nextEntries.push(updated)
			else if (original) nextEntries.push(original)
		}
		const nextReport: DiffReport = {
			...report,
			entries: nextEntries,
		}
		await writeFileAtomicInside(
			diffDirReal,
			path.join(diffDirReal, DIFF_FILE),
			diffReportChunks(nextReport),
			{ signal: options.signal },
		)
		return { accepted, report: nextReport, counts: summarize(nextReport) }
	})
}

export async function acceptBaseline(
	config: ResolvedConfig,
	options: AcceptBaselineOptions,
): Promise<AcceptBaselineResult> {
	const result = await acceptBaselines(config, {
		ids: [options.id],
		diffDir: options.diffDir,
		baseline: options.baseline,
		manifest: options.manifest,
		signal: options.signal,
	})
	const accepted = result.accepted[0]
	if (!accepted) throw new GlimpseError(`Unknown diff entry "${options.id}"`)
	return { accepted, report: result.report, counts: result.counts }
}

export async function diff(config: ResolvedConfig, options: DiffOptions = {}): Promise<DiffResult> {
	const started = performance.now()
	const base = diffLabel('base', options.base ?? 'baseline')
	const head = diffLabel('head', options.head ?? 'current')
	const threshold = options.threshold ?? DEFAULT_THRESHOLD
	if (!isThreshold(threshold))
		throw new GlimpseError('Invalid --threshold: expected a number from 0 to 1')
	const collected = await collect(config, options, 'diff', threshold)
	throwIfAborted(options.signal)
	const { site, baselineDir } = collected
	const entries = diffEntries(collected.baseline?.entries ?? [], collected.current)
	const visuals = entries.flatMap(e => [
		...(e.visual ? [e.visual] : []),
		...(e.states ?? []).map(s => s.visual),
	])
	const befores = [...new Set(visuals.flatMap(v => (v.before ? [v.before] : [])))]
	const copied = new Set<string>()
	await Promise.all(
		befores.map(async rel => {
			if (await copyImage(baselineDir, site.outDir, rel, options.signal)) copied.add(rel)
		}),
	)
	throwIfAborted(options.signal)
	for (const visual of visuals) {
		if (visual.before && !copied.has(visual.before)) visual.before = null
	}
	const report: DiffReport = {
		captureVersion: CAPTURE_VERSION,
		chrome: collected.chrome,
		base,
		head,
		entries,
		...(threshold !== DEFAULT_THRESHOLD ? { threshold } : {}),
	}
	throwIfAborted(options.signal)
	const file = path.join(site.outDir, DIFF_FILE)
	await writeFileAtomicInside(site.outDir, file, diffReportChunks(report), {
		signal: options.signal,
	})
	let auditResult: CombinedAuditResult | undefined
	if (collected.audit) {
		const auditFile = path.join(site.outDir, A11Y_REPORT_FILE)
		await writeFileAtomicInside(
			site.outDir,
			auditFile,
			`${JSON.stringify(collected.audit.report, null, '\t')}\n`,
			{ signal: options.signal },
		)
		auditResult = { file: auditFile, ...collected.audit }
	}
	return {
		file,
		report,
		counts: summarize(report),
		entries: collected.current.length,
		captured: collected.captured,
		skipped: collected.skipped,
		durationMs: Math.round(performance.now() - started),
		...(auditResult ? { audit: auditResult } : {}),
	}
}

export interface DiffSnapshotsOptions {
	beforeDir: string
	afterDir: string
	outDir: string
	base: string
	head: string
	outFile?: string
	onlyChanged?: boolean
	compact?: boolean
	environments?: readonly string[]
	threshold?: number
	signal?: AbortSignal
}

export interface DiffSnapshotsResult {
	file: string
	report: DiffReport
	counts: Record<DiffStatus, number>
}

export async function diffSnapshots(options: DiffSnapshotsOptions): Promise<DiffSnapshotsResult> {
	throwIfAborted(options.signal)
	const base = diffLabel('base', options.base)
	const head = diffLabel('head', options.head)
	const threshold = options.threshold ?? DEFAULT_THRESHOLD
	if (!isThreshold(threshold))
		throw new GlimpseError('Invalid --threshold: expected a number from 0 to 1')
	const [beforeRoot, afterRoot] = await Promise.all([
		realpath(path.resolve(options.beforeDir)),
		realpath(path.resolve(options.afterDir)),
	])
	const [before, after] = await Promise.all([
		readSnapshot(beforeRoot, beforeRoot),
		readSnapshot(afterRoot, afterRoot),
	])
	if (!before) throw new GlimpseError(`Missing ${SNAPSHOT_FILE} in ${options.beforeDir}`)
	if (!after) throw new GlimpseError(`Missing ${SNAPSHOT_FILE} in ${options.afterDir}`)
	const envSet = options.environments ? new Set(options.environments) : null
	const beforeEntries = envSet
		? before.entries.filter(e => envSet.has(e.environment))
		: before.entries
	const afterEntries = envSet ? after.entries.filter(e => envSet.has(e.environment)) : after.entries
	const allEntries = diffEntries(beforeEntries, afterEntries)
	let entries = options.onlyChanged ? allEntries.filter(e => e.status !== 'unchanged') : allEntries
	if (options.compact) {
		entries = entries.map(entry => {
			const { states: allStates, ...rest } = entry
			const sameBehavior =
				entry.status === 'added' ||
				(entry.behavior !== null && entry.behavior.before === entry.behavior.after)
			const changedStates = allStates?.filter(
				s => s.status !== 'passed' || s.visual.before !== s.visual.after,
			)
			const sameVisual =
				entry.status === 'changed' &&
				entry.visual !== null &&
				entry.visual.before === entry.visual.after
			return {
				...rest,
				visual: sameVisual && changedStates && changedStates.length > 0 ? null : entry.visual,
				behavior: sameBehavior ? null : entry.behavior,
				...(changedStates && changedStates.length > 0 ? { states: changedStates } : {}),
			}
		})
	}
	const visuals = entries.flatMap(e => [
		...(e.visual ? [e.visual] : []),
		...(e.states ?? []).map(s => s.visual),
	])
	const beforeImgs = [...new Set(visuals.flatMap(v => (v.before ? [v.before] : [])))]
	const afterImgs = [...new Set(visuals.flatMap(v => (v.after ? [v.after] : [])))]
	const outAbs = path.resolve(options.outDir)
	await mkdir(outAbs, { recursive: true })
	const outDirReal = await realpath(outAbs)
	const copiedBefore = new Set<string>()
	const copiedAfter = new Set<string>()
	await Promise.all([
		...beforeImgs.map(async rel => {
			if (await copyImage(beforeRoot, outDirReal, rel, options.signal)) copiedBefore.add(rel)
		}),
		...afterImgs.map(async rel => {
			if (await copyImage(afterRoot, outDirReal, rel, options.signal)) copiedAfter.add(rel)
		}),
	])
	throwIfAborted(options.signal)
	for (const visual of visuals) {
		if (visual.before && !copiedBefore.has(visual.before)) visual.before = null
		if (visual.after && !copiedAfter.has(visual.after)) visual.after = null
	}
	const report: DiffReport = {
		...(after.captureVersion ? { captureVersion: after.captureVersion } : {}),
		...(after.chrome !== undefined ? { chrome: after.chrome } : {}),
		base,
		head,
		entries,
		...(threshold !== DEFAULT_THRESHOLD ? { threshold } : {}),
	}
	const relOut = options.outFile ?? DIFF_FILE
	const target = await resolveInside(outDirReal, outDirReal, relOut, 'outFile')
	await writeFileAtomicInside(outDirReal, target, diffReportChunks(report), {
		signal: options.signal,
	})
	return {
		file: target,
		report,
		counts: summarize({ ...report, entries: allEntries }),
	}
}

export async function writeReleaseIndex(
	outDir: string,
	index: ReleaseIndex,
	signal?: AbortSignal,
): Promise<string> {
	const validated = decodeReleaseIndex(index)
	if (!validated) throw new GlimpseError(`Invalid ${RELEASES_FILE} payload`)
	const outAbs = path.resolve(outDir)
	await mkdir(outAbs, { recursive: true })
	const outDirReal = await realpath(outAbs)
	const target = path.join(outDirReal, RELEASES_FILE)
	await writeFileAtomicInside(outDirReal, target, `${JSON.stringify(validated, null, '\t')}\n`, {
		signal,
	})
	return target
}
