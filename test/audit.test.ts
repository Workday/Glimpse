import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	A11Y_REPORT_FILE,
	type AuditEntry,
	type AuditReport,
	type SarifLog,
	audit,
	auditExceedsThreshold,
	computeAxeVersion,
	decodeAuditReport,
	formatAuditMarkdown,
	formatAuditSarif,
	isA11yImpact,
	planAudit,
	readBaselineAudit,
	summarizeAudit,
} from '../src/audit.js'
import { build } from '../src/build.js'
import { sha256 } from '../src/cache.js'
import {
	CAPTURE_VERSION,
	type CaptureTarget,
	type TargetAuditResult,
	auditTargets,
} from '../src/capture.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { ENVIRONMENTS } from '../src/manifest.js'
import { decodeSite, siteTargets } from '../src/snapshot.js'
import { GLIMPSE_VERSION } from '../src/version.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

vi.mock('../src/capture.js', { spy: true })

afterEach(() => {
	vi.mocked(auditTargets).mockReset()
})

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
	return {
		example: 'docs-button--basic',
		framework: 'react',
		environment: 'light-ltr',
		state: null,
		report: {
			available: true,
			violations: [],
			incomplete: [],
			passes: 10,
			truncated: false,
			error: null,
		},
		error: null,
		...overrides,
	}
}

function makeSiteManifest(file: string) {
	return {
		schema: 1,
		generator: { glimpse: GLIMPSE_VERSION },
		environments: ENVIRONMENTS,
		basePath: '',
		docs: [{ id: 'docs-button', file: 'docs/button.glimpse.md' }],
		examples: {
			'docs-button--basic': {
				doc: 'docs-button',
				primary: 'react',
				states: [],
				variants: {
					react: {
						entry: 'chunks/a.js',
						file,
						environments: { 'light-ltr': 'a'.repeat(64) },
					},
				},
			},
		},
	}
}

describe('audit summary and thresholds', () => {
	it('aggregates violations by impact, incomplete checks, passes, and errors', () => {
		const summary = summarizeAudit([
			entry({
				report: {
					available: true,
					violations: [
						{
							id: 'button-name',
							impact: 'critical',
							help: 'Buttons must have discernible text',
							helpUrl: 'https://example.com/button-name',
							tags: ['wcag2a'],
							nodes: [{ target: ['button'], html: '<button />', summary: 'missing name' }],
						},
						{
							id: 'color-contrast',
							impact: 'serious',
							help: 'Contrast',
							helpUrl: 'https://example.com/contrast',
							tags: ['wcag2aa'],
							nodes: [{ target: ['span'], html: '<span />', summary: 'low contrast' }],
						},
					],
					incomplete: [
						{
							id: 'link-in-text-block',
							impact: 'moderate',
							help: 'Links must be distinguishable',
							helpUrl: 'https://example.com/link',
							tags: ['wcag2a'],
							nodes: [{ target: ['a'], html: '<a />', summary: 'verify' }],
						},
					],
					passes: 12,
					truncated: false,
					error: null,
				},
			}),
			entry({ state: 'Pressed', report: null, error: 'Mount failed' }),
		])

		expect(summary).toEqual({
			entries: 2,
			violations: 2,
			incomplete: 1,
			passes: 12,
			errors: 1,
			byImpact: { critical: 1, serious: 1, moderate: 0, minor: 0 },
		})
	})

	it('evaluates impact thresholds in severity order', () => {
		const moderateOnly = summarizeAudit([
			entry({
				report: {
					available: true,
					violations: [
						{
							id: 'heading-order',
							impact: 'moderate',
							help: 'Heading levels should only increase by one',
							helpUrl: 'https://example.com/heading',
							tags: ['best-practice'],
							nodes: [{ target: ['h3'], html: '<h3>x</h3>', summary: 'order' }],
						},
					],
					incomplete: [],
					passes: 5,
					truncated: false,
					error: null,
				},
			}),
		])

		expect(auditExceedsThreshold(moderateOnly, 'critical')).toBe(false)
		expect(auditExceedsThreshold(moderateOnly, 'serious')).toBe(false)
		expect(auditExceedsThreshold(moderateOnly, 'moderate')).toBe(true)
		expect(auditExceedsThreshold(moderateOnly, 'minor')).toBe(true)
		expect(isA11yImpact('serious')).toBe(true)
		expect(isA11yImpact('blocker')).toBe(false)
	})

	it('counts runner errors and unavailable reports even when outer entry.error is null', () => {
		const summary = summarizeAudit([
			entry({
				error: null,
				report: {
					available: true,
					violations: [],
					incomplete: [],
					passes: 0,
					truncated: false,
					error: 'axe.run threw unexpectedly',
				},
			}),
			entry({
				error: null,
				report: {
					available: false,
					violations: [],
					incomplete: [],
					passes: 0,
					truncated: false,
					error: null,
				},
			}),
			entry({ error: null, report: null }),
		])
		expect(summary.errors).toBe(3)
		expect(summary.violations).toBe(0)

		const nullImpactSummary = summarizeAudit([
			entry({
				report: {
					available: true,
					violations: [
						{
							id: 'custom-rule',
							impact: null,
							help: 'Unknown impact',
							helpUrl: 'https://example.com/custom',
							tags: ['wcag2a'],
							nodes: [{ target: ['div'], html: '<div></div>', summary: 'fix' }],
						},
					],
					incomplete: [],
					passes: 1,
					truncated: false,
					error: null,
				},
			}),
		])
		expect(nullImpactSummary.byImpact.moderate).toBe(1)
		expect(auditExceedsThreshold(nullImpactSummary, 'moderate')).toBe(true)
	})

	it('rejects invalid --fail-on values on the CLI', async () => {
		const err: string[] = []
		const code = await runCli(['audit', '--fail-on', 'blocker'], {
			cwd: process.cwd(),
			stdout: () => {},
			stderr: text => err.push(text),
		})
		expect(code).toBe(2)
		expect(err.join('')).toContain('Invalid --fail-on value')
		expect(err.join('')).toContain('Usage: glimpse audit [options]')
	})

	it('formats audit reports as GitHub-ready Markdown', () => {
		const cleanReport: AuditReport = {
			schema: 1,
			chrome: 'HeadlessChrome/130.0',
			entries: [entry()],
			summary: summarizeAudit([entry()]),
		}
		expect(formatAuditMarkdown(cleanReport)).toContain('No accessibility violations found.')

		const failingEntries: AuditEntry[] = [
			entry({
				example: 'docs-button--basic',
				framework: 'react',
				environment: 'dark-ltr',
				state: 'Hovered',
				file: 'docs/examples/Basic.tsx',
				report: {
					available: true,
					violations: [
						{
							id: 'color-contrast',
							impact: 'serious',
							help: 'Elements must meet minimum color contrast ratio thresholds',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/color-contrast',
							tags: ['wcag2aa'],
							nodes: [{ target: ['button.primary'], html: '<button>Go</button>', summary: 'Fix' }],
						},
						{
							id: 'button-name',
							impact: 'critical',
							help: 'Buttons must have discernible text',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
							tags: ['wcag2a'],
							nodes: [
								{ target: ['button.icon'], html: '<button></button>', summary: 'Add aria-label' },
								{ target: ['button.close'], html: '<button></button>', summary: 'Add aria-label' },
							],
						},
					],
					incomplete: [],
					passes: 10,
					truncated: false,
					error: null,
				},
			}),
			entry({
				example: 'docs-dialog--broken',
				framework: 'wc',
				environment: 'light-ltr',
				report: {
					available: false,
					violations: [],
					incomplete: [],
					passes: 0,
					truncated: false,
					error: 'Timed out waiting for mount',
				},
				error: 'Timed out waiting for mount',
			}),
		]
		const report: AuditReport = {
			schema: 1,
			chrome: 'HeadlessChrome/130.0',
			entries: failingEntries,
			summary: summarizeAudit(failingEntries),
		}
		const md = formatAuditMarkdown(report)
		expect(md).toContain('## Glimpse Accessibility Audit')
		expect(md).toContain('**2** violations')
		expect(md).toContain('**1 errors**')
		expect(md).toContain('| Impact | Rule | Example | Framework | Environment | Nodes | Details |')
		expect(md).toContain('[`button-name`](https://dequeuniversity.com/rules/axe/4.10/button-name)')
		expect(md.indexOf('button-name')).toBeLessThan(md.indexOf('color-contrast'))
		expect(md).toContain('### Audit Errors')
		expect(md).toContain('Timed out waiting for mount')
	})

	it('reports incomplete SVG contrast as manual review without counting a violation', () => {
		const item = entry()
		item.report?.incomplete.push({
			id: 'color-contrast',
			impact: 'serious',
			help: 'Check contrast',
			helpUrl: 'https://example.com/contrast',
			tags: [],
			nodes: [{ target: ['svg text'], html: '<text/>', summary: 'Check label' }],
		})
		const report: AuditReport = {
			schema: 1,
			chrome: null,
			entries: [item],
			summary: summarizeAudit([item]),
		}
		expect(report.summary.violations).toBe(0)
		const md = formatAuditMarkdown(report)
		expect(md).not.toContain('No accessibility violations found')
		expect(md).toContain('Manual review')
		expect(md).toContain('color-contrast')
		const results = formatAuditSarif(report).runs[0].results
		expect(results[0]?.message.text).toContain('svg text')
		expect(results).toMatchObject([
			{
				ruleId: 'color-contrast',
				level: 'warning',
				properties: { impact: 'serious', incomplete: true },
			},
		])
	})

	it('formats audit reports as valid SARIF 2.1.0 with source file locations', () => {
		const entries: AuditEntry[] = [
			entry({
				example: 'docs-button--basic',
				framework: 'react',
				environment: 'light-ltr',
				file: 'docs/examples/Basic.tsx',
				report: {
					available: true,
					violations: [
						{
							id: 'button-name',
							impact: 'critical',
							help: 'Buttons must have discernible text',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
							tags: ['wcag2a'],
							nodes: [{ target: ['button.a'], html: '<button></button>', summary: 'Add text' }],
						},
						{
							id: 'region',
							impact: 'moderate',
							help: 'All page content should be contained by landmarks',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/region',
							tags: ['best-practice'],
							nodes: [{ target: ['div'], html: '<div></div>', summary: 'Use main' }],
						},
					],
					incomplete: [],
					passes: 4,
					truncated: false,
					error: null,
				},
			}),
			entry({
				example: 'docs-card--basic',
				framework: 'react',
				environment: 'dark-ltr',
				state: 'Expanded',
				report: {
					available: true,
					violations: [
						{
							id: 'button-name',
							impact: 'minor',
							help: 'Buttons must have discernible text',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
							tags: ['wcag2a'],
							nodes: [{ target: ['button.b'], html: '<button></button>', summary: 'Add text' }],
						},
						{
							id: 'custom-null-impact',
							impact: null,
							help: 'Null impact defaults to moderate warning',
							helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/custom',
							tags: ['wcag2a'],
							nodes: [{ target: ['div'], html: '<div></div>', summary: 'Check' }],
						},
					],
					incomplete: [],
					passes: 2,
					truncated: false,
					error: null,
				},
			}),
		]
		const report: AuditReport = {
			schema: 1,
			chrome: 'HeadlessChrome/130.0',
			entries,
			summary: summarizeAudit(entries),
		}
		const sarif: SarifLog = formatAuditSarif(report)

		expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json')
		expect(sarif.version).toBe('2.1.0')
		expect(sarif.runs).toHaveLength(1)
		const run = sarif.runs[0]
		expect(run?.tool.driver.name).toBe('glimpse')
		expect(run?.tool.driver.rules.map(r => r.id)).toEqual([
			'button-name',
			'custom-null-impact',
			'region',
		])
		expect(run?.invocations[0]?.executionSuccessful).toBe(true)

		expect(run?.results).toHaveLength(4)
		expect(run?.results[0]).toMatchObject({
			ruleId: 'button-name',
			level: 'error',
			locations: [
				{
					physicalLocation: {
						artifactLocation: { uri: 'docs/examples/Basic.tsx' },
					},
				},
			],
		})
		expect(run?.results[1]).toMatchObject({
			ruleId: 'region',
			level: 'warning',
		})
		expect(run?.results[2]).toMatchObject({
			ruleId: 'button-name',
			level: 'note',
			locations: [
				{
					logicalLocations: [
						{ name: 'docs-card--basic (react, dark-ltr, Expanded)', kind: 'example' },
					],
				},
			],
		})
		expect(run?.results[2]?.locations[0]?.physicalLocation).toBeUndefined()
		expect(run?.results[2]?.message.text).toContain('Expanded')
		expect(run?.results[3]).toMatchObject({
			ruleId: 'custom-null-impact',
			level: 'warning',
			properties: { impact: 'moderate' },
		})
	})

	it('rejects unsafe variant file paths in decodeSite', () => {
		expect(decodeSite(makeSiteManifest('docs/examples/Basic.tsx'), '/tmp/out')).not.toBeNull()
		expect(decodeSite(makeSiteManifest('../outside.tsx'), '/tmp/out')).toBeNull()
		expect(decodeSite(makeSiteManifest('/etc/passwd'), '/tmp/out')).toBeNull()
		expect(decodeSite(makeSiteManifest('docs/bad\npath.tsx'), '/tmp/out')).toBeNull()
	})
})

function mustString(value: string | null | undefined): string {
	if (typeof value !== 'string') throw new Error('expected a string')
	return value
}

function mustTarget(target: CaptureTarget | undefined): CaptureTarget {
	if (!target) throw new Error('expected a target')
	return target
}

function mutateBaselineForPlanTest(
	targets: readonly ReturnType<typeof siteTargets>[number][],
	baselineEntries: readonly AuditEntry[],
): AuditEntry[] {
	const t0 = targets[0]
	const t1 = targets[1]
	const t2 = targets[2]
	const t3 = targets[3]
	return baselineEntries
		.filter(
			item =>
				!(
					t3 &&
					item.example === t3.example &&
					item.framework === t3.framework &&
					item.environment === t3.environment.id &&
					item.state !== null
				),
		)
		.map(item => {
			if (
				t0 &&
				item.example === t0.example &&
				item.framework === t0.framework &&
				item.environment === t0.environment.id
			) {
				return { ...item, manifestHash: sha256('old-manifest') }
			}
			if (
				t1 &&
				item.example === t1.example &&
				item.framework === t1.framework &&
				item.environment === t1.environment.id &&
				item.state === null
			) {
				return { ...item, error: 'Timed out' }
			}
			if (
				t2 &&
				item.example === t2.example &&
				item.framework === t2.framework &&
				item.environment === t2.environment.id &&
				item.state !== null &&
				item.report
			) {
				return { ...item, report: { ...item.report, error: 'axe threw' } }
			}
			return { ...item }
		})
}

function targetAuditEntries(
	target: CaptureTarget,
	passes: number,
	manifestHash = target.manifestHash,
): TargetAuditResult[] {
	const report = {
		available: true,
		violations: [],
		incomplete: [],
		passes,
		truncated: false,
		error: null,
	}
	return [
		entry({
			example: target.example,
			framework: target.framework,
			environment: target.environment.id,
			state: null,
			manifestHash,
			report,
		}),
		...target.states.map(s =>
			entry({
				example: target.example,
				framework: target.framework,
				environment: target.environment.id,
				state: s.name,
				manifestHash,
				report,
			}),
		),
	]
}

describe('incremental audit caching and decoding', () => {
	it('decodes valid audit reports and rejects malformed or unsafe baseline reports', () => {
		const item = entry({
			manifestHash: sha256('m1'),
			file: 'docs/examples/Basic.tsx',
		})
		const valid: AuditReport = {
			schema: 1,
			captureVersion: CAPTURE_VERSION,
			axeVersion: sha256('axe1'),
			chrome: 'HeadlessChrome/131.0',
			summary: summarizeAudit([item]),
			entries: [item],
		}
		expect(decodeAuditReport(valid)).toEqual(valid)

		const legacy: AuditReport = {
			schema: 1,
			chrome: null,
			summary: summarizeAudit([entry()]),
			entries: [entry()],
		}
		expect(decodeAuditReport(legacy)).toEqual(legacy)

		for (const bad of [
			{ ...valid, schema: 2 },
			{ ...valid, extra: true },
			{ ...valid, captureVersion: '' },
			{ ...valid, axeVersion: '' },
			{ ...valid, entries: [item, item] },
			{ ...valid, entries: [{ ...item, manifestHash: 'short' }] },
			{ ...valid, entries: [{ ...item, file: '../outside.tsx' }] },
			{ ...valid, entries: [{ ...item, state: '' }] },
			{ ...valid, entries: [{ ...item, report: { available: 'yes' } }] },
		]) {
			expect(decodeAuditReport(bad)).toBeNull()
		}
	})

	it('plans audit reuse by manifestHash, axeVersion, captureVersion, states, and error status', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const axeVersion = mustString(computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y))

		const baselineEntries: AuditEntry[] = targets.flatMap(target => [
			entry({
				example: target.example,
				framework: target.framework,
				environment: target.environment.id,
				state: null,
				manifestHash: target.manifestHash,
				report: {
					available: true,
					violations: [
						{
							id: 'color-contrast',
							impact: 'serious',
							help: 'Contrast',
							helpUrl: 'https://example.com/contrast',
							tags: ['wcag2aa'],
							nodes: [{ target: ['button'], html: '<button />', summary: 'low contrast' }],
						},
					],
					incomplete: [],
					passes: 8,
					truncated: false,
					error: null,
				},
			}),
			...target.states.map(s =>
				entry({
					example: target.example,
					framework: target.framework,
					environment: target.environment.id,
					state: s.name,
					manifestHash: target.manifestHash,
				}),
			),
		])
		const baseline: AuditReport = {
			schema: 1,
			captureVersion: CAPTURE_VERSION,
			axeVersion,
			chrome: 'HeadlessChrome/131.0',
			summary: summarizeAudit(baselineEntries),
			entries: baselineEntries,
		}

		// All match (including entries with deterministic axe violations).
		const full = planAudit(targets, baseline, axeVersion, true)
		expect(full.map(Boolean)).toEqual(targets.map(() => true))

		// Different captureVersion or axeVersion invalidates all targets.
		expect(planAudit(targets, { ...baseline, captureVersion: 'stale' }, axeVersion, true)).toEqual(
			targets.map(() => undefined),
		)
		const otherTagsAxe = computeAxeVersion(manifest.runtime.a11y?.hash, {
			...config.a11y,
			tags: ['wcag2a'],
		})
		expect(planAudit(targets, baseline, otherTagsAxe, true)).toEqual(targets.map(() => undefined))

		// Mutate target 0 manifestHash, target 1 execution error, target 2 report error, target 3 missing state.
		const filtered = mutateBaselineForPlanTest(targets, baselineEntries)
		const partial = planAudit(targets, { ...baseline, entries: filtered }, axeVersion, true)
		expect(partial.map(Boolean)).toEqual([false, false, false, false, true, true, true, true])

		// includeStates: false can reuse initial entries even when states are missing.
		const initialOnly = planAudit(targets, { ...baseline, entries: filtered }, axeVersion, false)
		expect(initialOnly.map(Boolean)).toEqual([false, false, true, true, true, true, true, true])
	})

	it('reuses all baseline audit entries without launching Chrome via --baseline or --baseline-audit and enforces path boundaries', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const axeVersion = mustString(computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y))
		const entries: AuditEntry[] = targets.flatMap(target => [
			entry({
				example: target.example,
				framework: target.framework,
				environment: target.environment.id,
				state: null,
				manifestHash: target.manifestHash,
			}),
			...target.states.map(s =>
				entry({
					example: target.example,
					framework: target.framework,
					environment: target.environment.id,
					state: s.name,
					manifestHash: target.manifestHash,
				}),
			),
		])
		const baselineReport: AuditReport = {
			schema: 1,
			captureVersion: CAPTURE_VERSION,
			axeVersion,
			chrome: 'HeadlessChrome/131.0',
			summary: summarizeAudit(entries),
			entries,
		}
		const baselineDir = path.join(root, '.glimpse-snapshots')
		await mkdir(baselineDir, { recursive: true })
		const baselineFile = path.join(baselineDir, A11Y_REPORT_FILE)
		await writeFile(baselineFile, JSON.stringify(baselineReport, null, '\t'))

		// Non-executable chrome path proves Chrome is never looked up or launched.
		const fakeChrome = path.join(root, 'docs/examples/button.css')
		const viaBaseline = await audit(config, {
			baseline: '.glimpse-snapshots',
			skipBuild: true,
			chrome: fakeChrome,
			format: 'sarif',
		})
		expect(viaBaseline.audited).toBe(0)
		expect(viaBaseline.reused).toBe(8)
		expect(viaBaseline.report.chrome).toBe('HeadlessChrome/131.0')
		expect(viaBaseline.report.captureVersion).toBe(CAPTURE_VERSION)
		expect(viaBaseline.report.axeVersion).toBe(axeVersion)
		expect(viaBaseline.report.entries).toHaveLength(16)
		expect(viaBaseline.report.entries[0]?.file).toBe('docs/examples/Basic.tsx')
		expect(viaBaseline.sarifFile).toBe(path.join(outDir, 'glimpse-a11y.sarif'))
		const written = decodeAuditReport(JSON.parse(await readFile(viaBaseline.file, 'utf8')))
		expect(written).toEqual(viaBaseline.report)

		const viaFile = await audit(config, {
			baselineAudit: `.glimpse-snapshots/${A11Y_REPORT_FILE}`,
			skipBuild: true,
			chrome: fakeChrome,
		})
		expect(viaFile.audited).toBe(0)
		expect(viaFile.reused).toBe(8)

		// Missing baseline audit returns null gracefully.
		expect(
			await readBaselineAudit(config, { baselineAudit: 'missing/glimpse-a11y.json' }),
		).toBeNull()

		// Path traversal & symlink boundaries are enforced.
		await expect(readBaselineAudit(config, { baseline: '../outside' })).rejects.toThrow(
			/escapes the project root/,
		)
		await expect(readBaselineAudit(config, { baselineAudit: '../outside.json' })).rejects.toThrow(
			/escapes the project root/,
		)

		const outside = await createProject({ [A11Y_REPORT_FILE]: JSON.stringify(baselineReport) })
		const symlinkDir = path.join(root, '.symlink-baseline')
		await mkdir(symlinkDir, { recursive: true })
		await symlink(path.join(outside, A11Y_REPORT_FILE), path.join(symlinkDir, A11Y_REPORT_FILE))
		await expect(readBaselineAudit(config, { baseline: '.symlink-baseline' })).rejects.toThrow(
			/not a regular file inside the baseline/,
		)
		await expect(
			readBaselineAudit(config, { baselineAudit: `.symlink-baseline/${A11Y_REPORT_FILE}` }),
		).rejects.toThrow(/resolves outside the project root/)

		const corruptFile = path.join(root, 'corrupt-a11y.json')
		await writeFile(corruptFile, '{"schema":1,"entries":[]}')
		await expect(readBaselineAudit(config, { baselineAudit: 'corrupt-a11y.json' })).rejects.toThrow(
			/not a valid Glimpse audit report/,
		)
	})

	it('re-audits reused entries when standalone audit detects a Chrome version mismatch', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const axeVersion = mustString(computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y))
		const firstTarget = mustTarget(targets[0])
		const baselineEntries: AuditEntry[] = [
			...targetAuditEntries(firstTarget, 1, sha256('stale-target-0')),
			...targets.slice(1).flatMap(target => targetAuditEntries(target, 1)),
		]
		const baselineDir = path.join(root, '.glimpse-snapshots')
		await mkdir(baselineDir, { recursive: true })
		await writeFile(
			path.join(baselineDir, A11Y_REPORT_FILE),
			JSON.stringify({
				schema: 1,
				captureVersion: CAPTURE_VERSION,
				axeVersion,
				chrome: 'HeadlessChrome/120.0',
				summary: summarizeAudit(baselineEntries),
				entries: baselineEntries,
			}),
		)

		const batches: CaptureTarget[][] = []
		vi.mocked(auditTargets).mockImplementation(batch => {
			batches.push(batch)
			const entriesByTarget = batch.map(target => targetAuditEntries(target, 99))
			return Promise.resolve({
				entries: entriesByTarget.flat(),
				entriesByTarget,
				chrome: 'HeadlessChrome/131.0',
			})
		})

		const logs: string[] = []
		const result = await audit(config, {
			baseline: '.glimpse-snapshots',
			skipBuild: true,
			log: message => logs.push(message),
		})

		expect(batches.map(b => b.length)).toEqual([1, 7])
		expect(result.audited).toBe(8)
		expect(result.reused).toBe(0)
		expect(result.report.chrome).toBe('HeadlessChrome/131.0')
		expect(result.report.entries).toHaveLength(16)
		expect(result.report.entries.every(item => item.report?.passes === 99)).toBe(true)
		expect(logs.join('\n')).toContain(
			'baseline audit entries were captured with HeadlessChrome/120.0 but changed ones with HeadlessChrome/131.0; re-auditing reused entries',
		)
	})
})
