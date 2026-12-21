import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	A11Y_REPORT_FILE,
	type AuditEntry,
	type AuditReport,
	computeAxeVersion,
	decodeAuditReport,
	summarizeAudit,
} from '../src/audit.js'
import { build } from '../src/build.js'
import { sha256 } from '../src/cache.js'
import {
	CAPTURE_VERSION,
	type CaptureTarget,
	type TargetAuditResult,
	auditTargets,
	captureTargets,
	imagePath,
} from '../src/capture.js'
import { loadConfig } from '../src/config.js'
import {
	DIFF_FILE,
	type DiffEntry,
	MAX_BEHAVIOR_TEXT,
	MAX_DIFF_ENTRIES,
	decodeDiffReport,
	diffEntryId,
	formatDiffMarkdown,
} from '../src/diff-report.js'
import {
	MAX_ACCEPT_BASELINE_BATCH,
	MAX_SNAPSHOT_BYTES,
	SNAPSHOT_FILE,
	type Snapshot,
	type SnapshotEntry,
	acceptBaseline,
	acceptBaselines,
	decodeSite,
	decodeSnapshot,
	diff,
	diffEntries,
	formatDiffReport,
	formatSnapshot,
	planCapture,
	siteTargets,
	snapshot,
} from '../src/snapshot.js'
import { ENVIRONMENTS } from '../src/manifest.js'
import { MAX_STATES_PER_EXAMPLE, MAX_STATE_NAME_LENGTH } from '../src/runtime/protocol.js'
import { MAX_STATIC_FILE_BYTES } from '../src/static.js'
import { GLIMPSE_VERSION } from '../src/version.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

const BASELINE = '.glimpse-snapshots'

vi.mock('../src/capture.js', { spy: true })

afterEach(() => {
	vi.mocked(captureTargets).mockReset()
	vi.mocked(auditTargets).mockReset()
})

function fakeCaptureFromTarget(target: CaptureTarget) {
	const { image: _image, ...entry } = targetEntry(target)
	return {
		visual: entry.visual,
		behavior: entry.behavior,
		...(entry.states ? { states: entry.states } : {}),
	}
}

function fakeAuditEntries(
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
		{
			example: target.example,
			framework: target.framework,
			environment: target.environment.id,
			state: null,
			manifestHash,
			report,
			error: null,
		},
		...target.states.map(s => ({
			example: target.example,
			framework: target.framework,
			environment: target.environment.id,
			state: s.name,
			manifestHash,
			report,
			error: null,
		})),
	]
}

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

const at = (example: string) => ({ example, framework: 'react', environment: 'light-ltr' })

function fakeEntry(
	{ example, framework, environment }: { example: string; framework: string; environment: string },
	manifestHash: string,
	label: string,
): SnapshotEntry & { image: Buffer } {
	const image = Buffer.from(`RIFF\0\0\0\0WEBP${label}`)
	const text = `button ${JSON.stringify(label)}\nfocus: none\n`
	const hash = sha256(image)
	return {
		example,
		framework,
		environment,
		manifestHash,
		visual: { hash, path: imagePath(hash) },
		behavior: { hash: sha256(text), text },
		image,
	}
}

const targetEntry = (target: CaptureTarget) => {
	const entry = fakeEntry(
		{ ...target, environment: target.environment.id },
		target.manifestHash,
		`${target.framework}/${target.environment.id}`,
	)
	entry.states = target.states.map(({ name }) => ({ name, status: 'passed', visual: entry.visual }))
	return entry
}

async function builtProject() {
	const root = await createProject(BUTTON_PROJECT)
	const config = await loadConfig({ root })
	const { manifest, outDir } = await build(config)
	const targets = siteTargets({ outDir, basePath: manifest.basePath, examples: manifest.examples })
	return { root, config, targets }
}

async function writeBaseline(root: string, entries: (SnapshotEntry & { image: Buffer })[]) {
	const dir = path.join(root, BASELINE)
	await mkdir(dir, { recursive: true })
	for (const { visual, image } of entries) {
		await mkdir(path.dirname(path.join(dir, visual.path)), { recursive: true })
		await writeFile(path.join(dir, visual.path), image)
	}
	const value: Snapshot = {
		schema: 1,
		captureVersion: CAPTURE_VERSION,
		chrome: 'HeadlessChrome/1.0',
		entries: entries.map(({ image: _image, ...entry }) => entry),
	}
	await writeFile(path.join(dir, SNAPSHOT_FILE), JSON.stringify(value))
	return { dir, value }
}

describe.concurrent('Tier 1 manifest gate', () => {
	it('reuses every unchanged entry without looking for Chrome', async () => {
		const { root, config, targets } = await builtProject()
		expect(targets.map(t => `${t.framework}/${t.environment.id}`)).toEqual([
			'react/dark-ltr',
			'react/dark-rtl',
			'react/light-ltr',
			'react/light-rtl',
			'wc/dark-ltr',
			'wc/dark-rtl',
			'wc/light-ltr',
			'wc/light-rtl',
		])
		const { value } = await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const chrome = path.join(root, 'docs/examples/button.css')

		const result = await diff(config, { skipBuild: true, chrome })
		expect(result).toMatchObject({
			entries: 8,
			captured: 0,
			skipped: 8,
			counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
		})
		const report = decodeDiffReport(JSON.parse(await readFile(result.file, 'utf8')))
		expect(result.file).toBe(path.join(config.outDir, DIFF_FILE))
		expect(report).toEqual(result.report)
		expect(must(report).entries.map(({ visual, behavior }) => ({ visual, behavior }))).toEqual(
			Array.from({ length: 8 }, () => ({ visual: null, behavior: null })),
		)

		const again = await snapshot(config, { skipBuild: true, chrome })
		expect(again).toMatchObject({ entries: 8, captured: 0, skipped: 8, removed: 0 })
		expect(decodeSnapshot(JSON.parse(await readFile(again.file, 'utf8')))).toEqual(value)
	})

	it('queues changed, new, missing, symlinked, or corrupt baseline images for Chrome', async () => {
		const { root, targets } = await builtProject()
		const entries = targets.map(t => targetEntry(t))
		const changed = must(entries[0])
		const deleted = must(entries[2])
		const escaped = must(entries[3])
		const zeroed = must(entries[4])
		const tampered = must(entries[5])
		changed.manifestHash = sha256('older build')
		const { dir } = await writeBaseline(
			root,
			entries.filter((_, i) => i !== 1),
		)
		await rm(path.join(dir, deleted.visual.path))
		await writeFile(path.join(root, 'outside.webp'), escaped.image)
		await rm(path.join(dir, escaped.visual.path))
		await symlink(path.join(root, 'outside.webp'), path.join(dir, escaped.visual.path))
		await writeFile(path.join(dir, zeroed.visual.path), Buffer.alloc(0))
		await writeFile(path.join(dir, tampered.visual.path), Buffer.from('RIFF\0\0\0\0WEBPwrong'))

		const stored = decodeSnapshot(JSON.parse(await readFile(path.join(dir, SNAPSHOT_FILE), 'utf8')))
		for (const captureVersion of [undefined, 'previous']) {
			const stale = { ...must(stored), captureVersion }
			expect(await planCapture(targets, stale, dir)).toEqual(targets.map(() => undefined))
		}
		const reused = await planCapture(targets, stored, dir)
		expect(reused.map(Boolean)).toEqual([false, false, false, false, false, false, true, true])
		expect(await planCapture(targets, stored, path.join(root, 'missing'))).toEqual(
			targets.map(() => undefined),
		)
	})

	it('reports removed entries with valid images copied and corrupt ones cleared to null', async () => {
		const { root, config, targets } = await builtProject()
		const gone = fakeEntry(
			{ example: 'docs-button--gone', framework: 'react', environment: 'light-ltr' },
			sha256('gone'),
			'gone',
		)
		const corruptGone = fakeEntry(
			{ example: 'docs-button--corrupt', framework: 'react', environment: 'light-ltr' },
			sha256('corrupt'),
			'corrupt',
		)
		const { dir } = await writeBaseline(root, [
			...targets.map(t => targetEntry(t)),
			gone,
			corruptGone,
		])
		await writeFile(path.join(dir, corruptGone.visual.path), Buffer.alloc(0))

		const result = await diff(config, {
			skipBuild: true,
			chrome: path.join(root, 'missing'),
			base: 'v1.0.0',
			head: 'feature/x',
		})
		expect(result.counts).toEqual({ changed: 0, added: 0, removed: 2, unchanged: 8 })
		expect(result.report.entries.find(e => e.example === 'docs-button--gone')).toEqual({
			example: 'docs-button--gone',
			framework: 'react',
			environment: 'light-ltr',
			status: 'removed',
			visual: { before: gone.visual.path, after: null },
			behavior: { before: gone.behavior.text, after: '' },
		})
		expect(result.report.entries.find(e => e.example === 'docs-button--corrupt')).toEqual({
			example: 'docs-button--corrupt',
			framework: 'react',
			environment: 'light-ltr',
			status: 'removed',
			visual: { before: null, after: null },
			behavior: { before: corruptGone.behavior.text, after: '' },
		})
		expect(await readFile(path.join(config.outDir, gone.visual.path))).toEqual(gone.image)
		expect(result.report).toMatchObject({ base: 'v1.0.0', head: 'feature/x' })
	})

	it('rejects copying baseline images into a symlinked outDir/img directory', async () => {
		const { root, config, targets } = await builtProject()
		const gone = fakeEntry(
			{ example: 'docs-button--gone', framework: 'react', environment: 'light-ltr' },
			sha256('gone'),
			'gone',
		)
		await writeBaseline(root, [...targets.map(t => targetEntry(t)), gone])
		const outside = await createProject({})
		await symlink(outside, path.join(config.outDir, 'img'))

		await expect(
			diff(config, { skipBuild: true, chrome: path.join(root, 'missing') }),
		).rejects.toThrow(/Refusing to write outside/)
		await expect(readFile(path.join(outside, gone.visual.path.slice(4)))).rejects.toThrow('ENOENT')
	})

	it('invalidates Tier 1 reuse when only programmatic basePath changes', async () => {
		const { root, targets } = await builtProject()
		const { dir, value } = await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const withBase = await loadConfig({ root, basePath: '/docs/' })
		const rebuilt = await build(withBase)
		const nextTargets = siteTargets({
			outDir: rebuilt.outDir,
			basePath: rebuilt.manifest.basePath,
			examples: rebuilt.manifest.examples,
		})
		expect(nextTargets.map(t => t.manifestHash)).not.toEqual(targets.map(t => t.manifestHash))
		const reused = await planCapture(nextTargets, value, dir)
		expect(reused).toEqual(nextTargets.map(() => undefined))
	})

	it('reuses both visual and audit baselines in diff --audit and snapshot --audit without launching Chrome', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const { dir } = await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const axeVersion = must(computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y))
		const auditEntries: AuditEntry[] = targets.flatMap(target => [
			{
				example: target.example,
				framework: target.framework,
				environment: target.environment.id,
				state: null,
				manifestHash: target.manifestHash,
				report: {
					available: true,
					violations: [],
					incomplete: [],
					passes: 10,
					truncated: false,
					error: null,
				},
				error: null,
			},
			...target.states.map(s => ({
				example: target.example,
				framework: target.framework,
				environment: target.environment.id,
				state: s.name,
				manifestHash: target.manifestHash,
				report: {
					available: true,
					violations: [],
					incomplete: [],
					passes: 10,
					truncated: false,
					error: null,
				},
				error: null,
			})),
		])
		const baselineAudit: AuditReport = {
			schema: 1,
			captureVersion: CAPTURE_VERSION,
			axeVersion,
			chrome: 'HeadlessChrome/1.0',
			summary: summarizeAudit(auditEntries),
			entries: auditEntries,
		}
		await writeFile(path.join(dir, A11Y_REPORT_FILE), JSON.stringify(baselineAudit))
		const chrome = path.join(root, 'docs/examples/button.css')

		const diffResult = await diff(config, { skipBuild: true, chrome, audit: true })
		expect(diffResult).toMatchObject({
			entries: 8,
			captured: 0,
			skipped: 8,
			counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
			audit: {
				file: path.join(config.outDir, A11Y_REPORT_FILE),
				audited: 0,
				reused: 8,
			},
		})
		const emittedAudit = decodeAuditReport(
			JSON.parse(await readFile(path.join(config.outDir, A11Y_REPORT_FILE), 'utf8')),
		)
		expect(emittedAudit?.entries).toHaveLength(16)
		expect(emittedAudit?.axeVersion).toBe(axeVersion)

		const snapResult = await snapshot(config, { skipBuild: true, chrome, audit: true })
		expect(snapResult).toMatchObject({
			published: true,
			entries: 8,
			captured: 0,
			skipped: 8,
			audit: {
				file: path.join(dir, A11Y_REPORT_FILE),
				audited: 0,
				reused: 8,
			},
		})
	})

	it('fails fast when --audit is enabled on a build with a11y disabled', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': 'export default { a11y: { enabled: false } }\n',
		})
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		await expect(
			diff(config, { skipBuild: true, audit: true, chrome: path.join(root, 'missing') }),
		).rejects.toThrow(/Accessibility auditing is unavailable/)
		await expect(
			snapshot(config, { skipBuild: true, audit: true, chrome: path.join(root, 'missing') }),
		).rejects.toThrow(/Accessibility auditing is unavailable/)
	})
})

describe('Chrome version mismatch on combined audit', () => {
	it('re-audits reused audit entries in combined diff --audit when Chrome version mismatches', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest, outDir } = await build(config)
		const targets = siteTargets({
			outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const axeVersion = must(computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y))
		const firstTarget = must(targets[0])

		// Subcase A: in-place capture triggers Chrome mismatch against baselineAudit.chrome while visual chrome matches.
		const visualEntries = [
			{ ...targetEntry(firstTarget), manifestHash: sha256('stale-visual-0') },
			...targets.slice(1).map(t => targetEntry(t)),
		]
		const { dir } = await writeBaseline(root, visualEntries)
		const snapWithCurrentChrome: Snapshot = {
			schema: 1,
			captureVersion: CAPTURE_VERSION,
			chrome: 'HeadlessChrome/131.0',
			entries: visualEntries.map(({ image: _image, ...entry }) => entry),
		}
		await writeFile(path.join(dir, SNAPSHOT_FILE), JSON.stringify(snapWithCurrentChrome))

		const auditEntriesA: AuditEntry[] = [
			...fakeAuditEntries(firstTarget, 1, sha256('stale-audit-0')),
			...targets.slice(1).flatMap(t => fakeAuditEntries(t, 1)),
		]
		await writeFile(
			path.join(dir, A11Y_REPORT_FILE),
			JSON.stringify({
				schema: 1,
				captureVersion: CAPTURE_VERSION,
				axeVersion,
				chrome: 'HeadlessChrome/120.0',
				summary: summarizeAudit(auditEntriesA),
				entries: auditEntriesA,
			}),
		)

		const capturedBatches: CaptureTarget[][] = []
		const auditedBatches: CaptureTarget[][] = []
		vi.mocked(captureTargets).mockImplementation(batch => {
			capturedBatches.push(batch)
			return Promise.resolve({
				captures: batch.map(t => fakeCaptureFromTarget(t)),
				auditEntries: batch.map(t => fakeAuditEntries(t, 77)),
				chrome: 'HeadlessChrome/131.0',
			})
		})
		vi.mocked(auditTargets).mockImplementation(batch => {
			auditedBatches.push(batch)
			const entriesByTarget = batch.map(t => fakeAuditEntries(t, 77))
			return Promise.resolve({
				entries: entriesByTarget.flat(),
				entriesByTarget,
				chrome: 'HeadlessChrome/131.0',
			})
		})

		const logsA: string[] = []
		const resA = await diff(config, {
			skipBuild: true,
			audit: true,
			log: message => logsA.push(message),
		})
		expect(capturedBatches.map(b => b.length)).toEqual([1])
		expect(auditedBatches.map(b => b.length)).toEqual([7])
		expect(resA.captured).toBe(1)
		expect(resA.skipped).toBe(7)
		expect(resA.audit).toMatchObject({ audited: 8, reused: 0 })
		expect(resA.audit?.report.chrome).toBe('HeadlessChrome/131.0')
		expect(resA.audit?.report.entries.every(item => item.report?.passes === 77)).toBe(true)
		expect(logsA.join('\n')).toContain(
			'baseline audit entries were captured with HeadlessChrome/120.0 but changed ones with HeadlessChrome/131.0; re-auditing reused entries',
		)

		// Subcase B: all visual entries reused (0 captureTargets calls), 1 missing audit triggers Chrome mismatch for the 7 reused audit entries.
		await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const auditEntriesB: AuditEntry[] = targets.slice(1).flatMap(t => fakeAuditEntries(t, 1))
		await writeFile(
			path.join(dir, A11Y_REPORT_FILE),
			JSON.stringify({
				schema: 1,
				captureVersion: CAPTURE_VERSION,
				axeVersion,
				chrome: 'HeadlessChrome/120.0',
				summary: summarizeAudit(auditEntriesB),
				entries: auditEntriesB,
			}),
		)
		capturedBatches.length = 0
		auditedBatches.length = 0
		const resB = await diff(config, { skipBuild: true, audit: true })
		expect(capturedBatches).toHaveLength(0)
		expect(auditedBatches.map(b => b.length)).toEqual([1, 7])
		expect(resB.captured).toBe(0)
		expect(resB.skipped).toBe(8)
		expect(resB.audit).toMatchObject({ audited: 8, reused: 0 })
		expect(resB.audit?.report.chrome).toBe('HeadlessChrome/131.0')
		expect(resB.audit?.report.entries.every(item => item.report?.passes === 77)).toBe(true)
	})
})

describe('diffEntries', () => {
	it('classifies captures by visual and behavioral identity, not by manifest hash', () => {
		const commented = fakeEntry(at('a'), sha256('v1'), 'a')
		const restyled = fakeEntry(at('b'), sha256('v1'), 'b')
		const removed = fakeEntry(at('c'), sha256('v1'), 'c')
		const after = [
			{ ...commented, manifestHash: sha256('comment edit') },
			{ ...fakeEntry(at('b'), sha256('v2'), 'b2'), behavior: restyled.behavior },
			fakeEntry(at('d'), sha256('v1'), 'd'),
		]
		const restyledAfter = must(after[1])
		const added = must(after[2])
		expect(diffEntries([commented, restyled, removed], after)).toEqual([
			{ ...at('a'), status: 'unchanged', visual: null, behavior: null },
			{
				...at('b'),
				status: 'changed',
				visual: { before: restyled.visual.path, after: restyledAfter.visual.path },
				behavior: { before: restyled.behavior.text, after: restyled.behavior.text },
			},
			{
				...at('c'),
				status: 'removed',
				visual: { before: removed.visual.path, after: null },
				behavior: { before: removed.behavior.text, after: '' },
			},
			{
				...at('d'),
				status: 'added',
				visual: { before: null, after: added.visual.path },
				behavior: { before: '', after: added.behavior.text },
			},
		])
	})

	it('formats diff reports as GitHub-ready Markdown', () => {
		const clean = formatDiffMarkdown({
			base: 'main',
			head: 'pr-1',
			entries: [{ ...at('docs-button--basic'), status: 'unchanged', visual: null, behavior: null }],
		})
		expect(clean).toContain('## Glimpse Diff (main → pr-1)')
		expect(clean).toContain('No visual or behavioral changes detected.')

		const md = formatDiffMarkdown({
			base: 'main',
			head: 'feat/x',
			entries: [
				{
					...at('docs-button--unchanged'),
					status: 'unchanged',
					visual: null,
					behavior: null,
				},
				{
					...at('docs-button--added'),
					status: 'added',
					visual: { before: null, after: 'img/aa/a.webp' },
					behavior: { before: '', after: 'hello' },
				},
				{
					...at('docs-button--changed'),
					status: 'changed',
					visual: { before: 'img/aa/a.webp', after: 'img/bb/b.webp' },
					behavior: { before: 'old', after: 'new' },
				},
				{
					...at('docs-button--removed'),
					status: 'removed',
					visual: { before: 'img/aa/a.webp', after: null },
					behavior: { before: 'gone', after: '' },
				},
			],
		})
		expect(md).toContain('**1 changed**, **1 added**, **1 removed**, 1 unchanged (4 total)')
		expect(md).toContain('| Status | Example | Framework | Environment | Visual | Behavior |')
		expect(md).toContain(
			'| changed | `docs-button--changed` | react | light-ltr | changed | changed |',
		)
		expect(md).toContain('| added | `docs-button--added` | react | light-ltr | added | added |')
		expect(md).toContain(
			'| removed | `docs-button--removed` | react | light-ltr | removed | removed |',
		)
		expect(md.indexOf('docs-button--changed')).toBeLessThan(md.indexOf('docs-button--added'))
		expect(md.indexOf('docs-button--added')).toBeLessThan(md.indexOf('docs-button--removed'))
		expect(md).not.toContain('docs-button--unchanged')
	})
})

describe('decodeSnapshot', () => {
	it('accepts only well-formed, content-addressed, bounded snapshots', () => {
		const { image: _image, ...entry } = fakeEntry(
			{ example: 'docs-button--basic', framework: 'react', environment: 'light-ltr' },
			sha256('m'),
			'x',
		)
		const valid = { schema: 1, chrome: null, entries: [entry] }
		expect(decodeSnapshot(valid)).toEqual(valid)
		const withEntry = (patch: Record<string, unknown>) => ({
			...valid,
			entries: [{ ...entry, ...patch }],
		})
		const withPath = (p: string) => withEntry({ visual: { hash: entry.visual.hash, path: p } })
		const text = 'x'.repeat(200_001)
		for (const invalid of [
			{ ...valid, schema: 2 },
			{ ...valid, extra: true },
			{ ...valid, chrome: '' },
			{ ...valid, entries: [entry, entry] },
			withPath(`img/../../${entry.visual.hash}.webp`),
			withPath(`../img/${entry.visual.hash.slice(0, 2)}/${entry.visual.hash}.webp`),
			withPath(`https://example.com/${entry.visual.hash}.webp`),
			withPath(`/img/${entry.visual.hash.slice(0, 2)}/${entry.visual.hash}.webp`),
			withPath(`img/${entry.visual.hash.slice(0, 2)}/${entry.visual.hash}.webp\n`),
			withPath(`img/00/${entry.visual.hash}.webp`),
			withEntry({ behavior: { hash: entry.behavior.hash, text: 'tampered' } }),
			withEntry({ behavior: { hash: sha256(text), text } }),
			withEntry({ example: '../escape' }),
			withEntry({ environment: 'light/ltr' }),
			withEntry({ manifestHash: 'abc' }),
			withEntry({ extra: 1 }),
		]) {
			expect(decodeSnapshot(invalid)).toBeNull()
		}
	})
})

describe('artifact budgets and round-trip serialization', () => {
	it('validates entry count and serialized byte limits before publishing snapshots and diffs', () => {
		const { image: _image, ...base } = fakeEntry(at('a'), sha256('m'), 'a')
		const validSnapshot: Snapshot = { schema: 1, chrome: 'HeadlessChrome/1.0', entries: [base] }
		expect(decodeSnapshot(JSON.parse(formatSnapshot(validSnapshot)))).toEqual(validSnapshot)

		const tooManySnapshots: Snapshot = {
			schema: 1,
			chrome: null,
			entries: Array.from({ length: MAX_DIFF_ENTRIES + 1 }, (_, i) => ({
				...base,
				example: `ex-${i}`,
			})),
		}
		expect(() => formatSnapshot(tooManySnapshots)).toThrow(
			`exceeding the limit of ${MAX_DIFF_ENTRIES}`,
		)

		const validDiff = {
			base: 'main',
			head: 'pr',
			entries: [
				{
					...at('a'),
					status: 'unchanged' as const,
					visual: null,
					behavior: null,
				},
			],
		}
		expect(decodeDiffReport(JSON.parse(formatDiffReport(validDiff)))).toEqual(validDiff)
		expect(decodeDiffReport({ schema: 1, ...validDiff, captureVersion: '' })).toBeNull()
		expect(decodeDiffReport({ schema: 1, ...validDiff, chrome: 42 })).toBeNull()

		const tooManyDiffs = {
			base: 'main',
			head: 'pr',
			entries: Array.from({ length: MAX_DIFF_ENTRIES + 1 }, (_, i) => ({
				...at(`ex-${i}`),
				status: 'unchanged' as const,
				visual: null,
				behavior: null,
			})),
		}
		expect(() => formatDiffReport(tooManyDiffs)).toThrow(
			`exceeding the limit of ${MAX_DIFF_ENTRIES}`,
		)

		const bigText = 'a'.repeat(MAX_BEHAVIOR_TEXT)
		const bigDiffEntries: DiffEntry[] = Array.from({ length: 140 }, (_, i) => ({
			...at(`ex-${i}`),
			status: 'changed',
			visual: null,
			behavior: { before: bigText, after: bigText },
		}))
		expect(() => formatDiffReport({ base: 'main', head: 'pr', entries: bigDiffEntries })).toThrow(
			`${DIFF_FILE} exceeds the ${MAX_STATIC_FILE_BYTES}-byte static serving limit`,
		)

		const bigSnapshotHash = sha256(bigText)
		const bigSnapshot: Snapshot = {
			schema: 1,
			chrome: null,
			entries: Array.from({ length: 1350 }, (_, i) => ({
				...base,
				example: `ex-${i}`,
				behavior: { hash: bigSnapshotHash, text: bigText },
			})),
		}
		expect(() => formatSnapshot(bigSnapshot)).toThrow(
			`${SNAPSHOT_FILE} exceeds the ${MAX_SNAPSHOT_BYTES}-byte limit`,
		)

		let tailAccessed = false
		const guardedDiffEntries: DiffEntry[] = Array.from({ length: 140 }, (_, i) => ({
			...at(`ex-${i}`),
			status: 'changed',
			visual: null,
			behavior: { before: bigText, after: bigText },
		}))
		const sentinel = { ...at('sentinel'), status: 'changed' as const, visual: null, behavior: null }
		Object.defineProperty(sentinel, 'example', {
			enumerable: true,
			get() {
				tailAccessed = true
				return 'sentinel'
			},
		})
		guardedDiffEntries.push(sentinel)
		expect(() =>
			formatDiffReport({ base: 'main', head: 'pr', entries: guardedDiffEntries }),
		).toThrow(`${DIFF_FILE} exceeds the ${MAX_STATIC_FILE_BYTES}-byte static serving limit`)
		expect(tailAccessed).toBe(false)
	})
})

const baseSite = (patch: Record<string, unknown> = {}) => ({
	schema: 1,
	generator: { glimpse: GLIMPSE_VERSION, rolldown: '1.3.4' },
	basePath: '',
	environments: ENVIRONMENTS,
	examples: {
		'docs-button--basic': {
			primary: 'react',
			states: [],
			variants: {
				react: {
					entry: 'chunks/a.js',
					environments: Object.fromEntries(ENVIRONMENTS.map(e => [e.id, sha256(e.id)])),
				},
			},
		},
	},
	...patch,
})

const siteWithStates = (states: { name: string; steps: unknown[] }[]) =>
	baseSite({
		examples: {
			'docs-button--basic': {
				primary: 'react',
				states,
				variants: {
					react: {
						entry: 'chunks/a.js',
						environments: Object.fromEntries(ENVIRONMENTS.map(e => [e.id, sha256(e.id)])),
					},
				},
			},
		},
	})

describe('decodeSite validation', () => {
	it('rejects malformed or unsafe percent-encoded basePaths and accepts valid ones', () => {
		expect(decodeSite(baseSite({ basePath: '/my%20docs/' }), '/out')).not.toBeNull()
		for (const bad of ['/%FF/', '/%00/', '/%2e%2e/', '/%1f/', '/%3f/', '/%23/']) {
			expect(decodeSite(baseSite({ basePath: bad }), '/out')).toBeNull()
		}
	})

	it('enforces the shared state count and state name length limits', () => {
		const validStates = Array.from({ length: MAX_STATES_PER_EXAMPLE }, (_, i) => ({
			name: `S${i}`,
			steps: [{ click: 'Go' }],
		}))
		expect(decodeSite(siteWithStates(validStates), '/out')).not.toBeNull()
		expect(
			decodeSite(
				siteWithStates([...validStates, { name: 'Extra', steps: [{ click: 'Go' }] }]),
				'/out',
			),
		).toBeNull()
		expect(
			decodeSite(
				siteWithStates([{ name: 'a'.repeat(MAX_STATE_NAME_LENGTH), steps: [{ click: 'Go' }] }]),
				'/out',
			),
		).not.toBeNull()
		expect(
			decodeSite(
				siteWithStates([{ name: 'a'.repeat(MAX_STATE_NAME_LENGTH + 1), steps: [{ click: 'Go' }] }]),
				'/out',
			),
		).toBeNull()
		expect(decodeSite(siteWithStates([{ name: '', steps: [{ click: 'Go' }] }]), '/out')).toBeNull()
	})
})

describe.concurrent('snapshot and diff boundaries', () => {
	it('confines the baseline to a dedicated directory inside the project', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		await expect(snapshot(config, { baseline: '../outside' })).rejects.toThrow(
			'--baseline escapes the project root',
		)
		await expect(snapshot(config, { baseline: '-rf' })).rejects.toThrow('Invalid --baseline')
		await expect(snapshot(config, { baseline: 'glimpse-dist/baseline' })).rejects.toThrow(
			'--baseline must be a dedicated directory inside the project, outside outDir',
		)
		await expect(snapshot(config, { baseline: '.' })).rejects.toThrow(
			'--baseline must be a dedicated directory',
		)
		const outside = await createProject({ [SNAPSHOT_FILE]: '{}' })
		await mkdir(path.join(root, BASELINE))
		await symlink(path.join(outside, SNAPSHOT_FILE), path.join(root, BASELINE, SNAPSHOT_FILE))
		await expect(diff(config)).rejects.toThrow(
			`Refusing to read ${BASELINE}/${SNAPSHOT_FILE}: not a regular file inside the baseline`,
		)
	})

	it('requires a baseline and a site built by this Glimpse version', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		await expect(diff(config)).rejects.toThrow(
			`No baseline at ${BASELINE}/${SNAPSHOT_FILE}; run "glimpse snapshot" first`,
		)
		await expect(snapshot(config, { skipBuild: true })).rejects.toThrow(
			'No built site at glimpse-dist/glimpse-manifest.json; run "glimpse build" first',
		)
		await build(config)
		const manifestFile = path.join(config.outDir, 'glimpse-manifest.json')
		const manifest = await readFile(manifestFile, 'utf8')
		await writeFile(
			manifestFile,
			manifest.replace(/"glimpse": "[^"]+"/, '"glimpse": "0.0.0-other"'),
		)
		await expect(snapshot(config, { skipBuild: true })).rejects.toThrow(
			'glimpse-dist/glimpse-manifest.json was not built by Glimpse',
		)
		await writeBaseline(root, [])
		await writeFile(path.join(root, BASELINE, SNAPSHOT_FILE), '{"schema":1,"chrome":null}')
		await expect(diff(config)).rejects.toThrow(
			`${BASELINE}/${SNAPSHOT_FILE} is not a valid Glimpse snapshot`,
		)
		await expect(diff(config, { head: 'a\u001b[31mb' })).rejects.toThrow('Invalid --head label')
	})

	it('validates concurrency at the shared snapshot and diff API boundary', async () => {
		const { root, config, targets } = await builtProject()
		await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		for (const concurrency of [Number.NaN, 0, -1, 1.5, 17, Number.POSITIVE_INFINITY]) {
			await expect(snapshot(config, { skipBuild: true, concurrency })).rejects.toThrow(
				/Invalid concurrency/,
			)
			await expect(diff(config, { skipBuild: true, concurrency })).rejects.toThrow(
				/Invalid concurrency/,
			)
		}
	})

	it('honors cancellation on all-reused runs without publishing artifacts', async () => {
		const { root, config, targets } = await builtProject()
		const { dir, value } = await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const aborted = AbortSignal.abort(new Error('already cancelled'))
		await expect(planCapture(targets, value, dir, aborted)).rejects.toThrow('already cancelled')
		await expect(diff(config, { skipBuild: true, signal: aborted })).rejects.toThrow(
			'already cancelled',
		)
		await expect(readFile(path.join(config.outDir, DIFF_FILE))).rejects.toThrow('ENOENT')

		await rm(config.cacheDir, { recursive: true, force: true })
		const controller = new AbortController()
		const abortingConfig = {
			...config,
			plugins: [
				...config.plugins,
				{
					name: 'abort-after-build',
					buildEnd() {
						controller.abort(new Error('cancelled before publish'))
					},
				},
			],
		}
		await expect(diff(abortingConfig, { signal: controller.signal })).rejects.toThrow(
			'cancelled before publish',
		)
		await expect(readFile(path.join(config.outDir, DIFF_FILE))).rejects.toThrow('ENOENT')
	})

	it('rejects diff with --no-build when outDir is replaced by a symlink outside the project', async () => {
		const { root, config, targets } = await builtProject()
		await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const outside = await createProject({})
		const movedOut = path.join(outside, 'site')
		await rename(config.outDir, movedOut)
		await symlink(movedOut, config.outDir)

		await expect(diff(config, { skipBuild: true })).rejects.toThrow(/not a real directory|outside/i)
		await expect(readFile(path.join(movedOut, DIFF_FILE))).rejects.toThrow('ENOENT')
	})

	it('rejects baseline reuse when baselineDir is redirected and rejects build publish through a symlinked outDir ancestor', async () => {
		const { root, targets } = await builtProject()
		const { dir, value } = await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const outside = await createProject({})
		const movedBaseline = path.join(outside, 'baseline')
		await rename(dir, movedBaseline)
		await symlink(movedBaseline, dir)

		const planned = await planCapture(targets, value, dir)
		expect(planned.every(item => item === undefined)).toBe(true)

		await rm(dir)
		await rename(movedBaseline, dir)

		const nestedConfig = await loadConfig({ root, outDir: 'nested/site' })
		const outsideOut = await createProject({})
		await symlink(outsideOut, path.join(root, 'nested'))

		await expect(diff(nestedConfig)).rejects.toThrow(/not a real directory|outside/i)
		expect(await readdir(outsideOut)).toEqual([])
	})

	it('refuses to write diff artifacts when an outDir ancestor is replaced with an outside symlink', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root, outDir: 'nested/site' })
		const { manifest } = await build(config)
		const targets = siteTargets({
			outDir: config.outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		await writeBaseline(
			root,
			targets.map(t => targetEntry(t)),
		)
		const outside = await createProject({})
		const movedNested = path.join(outside, 'nested')
		await rename(path.join(root, 'nested'), movedNested)
		await symlink(movedNested, path.join(root, 'nested'))

		await expect(diff(config, { skipBuild: true })).rejects.toThrow(/not a real directory|outside/i)
		await expect(readFile(path.join(movedNested, 'site', DIFF_FILE))).rejects.toThrow('ENOENT')
	})
})

async function setupDiffFixture() {
	const { root, config, targets } = await builtProject()
	const baseEntries = targets.map(t => targetEntry(t))
	const changedTarget = must(baseEntries[0])
	const addedEntry = fakeEntry(
		{ example: 'docs-button--added', framework: 'react', environment: 'light-ltr' },
		sha256('added-manifest'),
		'added-v1',
	)
	const removedEntry = fakeEntry(
		{ example: 'docs-button--removed', framework: 'react', environment: 'light-ltr' },
		sha256('removed-manifest'),
		'removed-v1',
	)
	const { dir: baselineDir } = await writeBaseline(root, [...baseEntries, removedEntry])

	const changedCandidate = fakeEntry(
		{
			example: changedTarget.example,
			framework: changedTarget.framework,
			environment: changedTarget.environment,
		},
		sha256('new-manifest'),
		'changed-v2',
	)
	for (const candidate of [changedCandidate, addedEntry]) {
		const dest = path.join(config.outDir, candidate.visual.path)
		await mkdir(path.dirname(dest), { recursive: true })
		await writeFile(dest, candidate.image)
	}
	const reportEntries: DiffEntry[] = [
		{
			example: changedTarget.example,
			framework: changedTarget.framework,
			environment: changedTarget.environment,
			status: 'changed',
			visual: { before: changedTarget.visual.path, after: changedCandidate.visual.path },
			behavior: { before: changedTarget.behavior.text, after: changedCandidate.behavior.text },
		},
		{
			example: addedEntry.example,
			framework: addedEntry.framework,
			environment: addedEntry.environment,
			status: 'added',
			visual: { before: null, after: addedEntry.visual.path },
			behavior: { before: '', after: addedEntry.behavior.text },
		},
		{
			example: removedEntry.example,
			framework: removedEntry.framework,
			environment: removedEntry.environment,
			status: 'removed',
			visual: { before: removedEntry.visual.path, after: null },
			behavior: { before: removedEntry.behavior.text, after: '' },
		},
	]
	await writeFile(
		path.join(config.outDir, DIFF_FILE),
		formatDiffReport({ base: 'baseline', head: 'current', entries: reportEntries }),
	)
	return { root, config, baselineDir, changedTarget, changedCandidate, addedEntry, removedEntry }
}

describe.concurrent('acceptBaseline', () => {
	it('atomically accepts changed, added, and removed entries and updates both snapshot and diff files', async () => {
		const { config, baselineDir, changedTarget, changedCandidate, addedEntry, removedEntry } =
			await setupDiffFixture()

		const changedId = diffEntryId(changedTarget)
		const res1 = await acceptBaseline(config, { id: changedId, diffDir: config.outDir })
		expect(res1.accepted.status).toBe('unchanged')
		expect(res1.counts).toEqual({ changed: 0, added: 1, removed: 1, unchanged: 1 })
		expect(await readFile(path.join(baselineDir, changedCandidate.visual.path))).toEqual(
			changedCandidate.image,
		)

		const addedId = diffEntryId(addedEntry)
		const res2 = await acceptBaseline(config, { id: addedId, diffDir: config.outDir })
		expect(res2.accepted.status).toBe('unchanged')
		expect(res2.counts).toEqual({ changed: 0, added: 0, removed: 1, unchanged: 2 })
		expect(await readFile(path.join(baselineDir, addedEntry.visual.path))).toEqual(addedEntry.image)

		const removedId = diffEntryId(removedEntry)
		const res3 = await acceptBaseline(config, { id: removedId, diffDir: config.outDir })
		expect(res3.accepted.status).toBe('removed')
		expect(res3.counts).toEqual({ changed: 0, added: 0, removed: 0, unchanged: 2 })

		const snap = must(
			decodeSnapshot(JSON.parse(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8'))),
		)
		const acceptedChanged = snap.entries.find(e => diffEntryId(e) === changedId)
		expect(acceptedChanged?.visual.hash).toBe(changedCandidate.visual.hash)
		expect(acceptedChanged?.behavior.text).toBe(changedCandidate.behavior.text)
		expect(snap.entries.some(e => diffEntryId(e) === addedId)).toBe(true)
		expect(snap.entries.some(e => diffEntryId(e) === removedId)).toBe(false)

		const updatedDiff = must(
			decodeDiffReport(JSON.parse(await readFile(path.join(config.outDir, DIFF_FILE), 'utf8'))),
		)
		expect(updatedDiff.entries).toHaveLength(2)
		expect(updatedDiff.entries.every(e => e.status === 'unchanged')).toBe(true)
	})

	it('rejects invalid ids, corrupt candidate images, and baseline escapes', async () => {
		const { config, changedTarget, changedCandidate } = await setupDiffFixture()
		await expect(
			acceptBaseline(config, { id: '../bad::react::light-ltr', diffDir: config.outDir }),
		).rejects.toThrow(/Invalid diff entry id/)
		await expect(
			acceptBaseline(config, {
				id: diffEntryId(changedTarget),
				diffDir: config.outDir,
				baseline: '../escape',
			}),
		).rejects.toThrow(/escapes the project root/)

		await writeFile(
			path.join(config.outDir, changedCandidate.visual.path),
			Buffer.from('RIFF\0\0\0\0WEBPtampered'),
		)
		await expect(
			acceptBaseline(config, { id: diffEntryId(changedTarget), diffDir: config.outDir }),
		).rejects.toThrow(/missing or corrupted/)
	})

	it('acceptBaselines atomically accepts changed, added, and removed entries with deduplication in one update', async () => {
		const { config, baselineDir, changedTarget, changedCandidate, addedEntry, removedEntry } =
			await setupDiffFixture()

		const changedId = diffEntryId(changedTarget)
		const addedId = diffEntryId(addedEntry)
		const removedId = diffEntryId(removedEntry)

		const res = await acceptBaselines(config, {
			ids: [changedId, addedId, changedId, removedId],
			diffDir: config.outDir,
		})
		expect(res.accepted.map(e => `${diffEntryId(e)}:${e.status}`)).toEqual([
			`${changedId}:unchanged`,
			`${addedId}:unchanged`,
			`${removedId}:removed`,
		])
		expect(res.counts).toEqual({ changed: 0, added: 0, removed: 0, unchanged: 2 })
		expect(await readFile(path.join(baselineDir, changedCandidate.visual.path))).toEqual(
			changedCandidate.image,
		)
		expect(await readFile(path.join(baselineDir, addedEntry.visual.path))).toEqual(addedEntry.image)

		const snap = must(
			decodeSnapshot(JSON.parse(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8'))),
		)
		expect(snap.entries.find(e => diffEntryId(e) === changedId)?.visual.hash).toBe(
			changedCandidate.visual.hash,
		)
		expect(snap.entries.find(e => diffEntryId(e) === changedId)?.behavior.text).toBe(
			changedCandidate.behavior.text,
		)
		expect(snap.entries.some(e => diffEntryId(e) === addedId)).toBe(true)
		expect(snap.entries.some(e => diffEntryId(e) === removedId)).toBe(false)

		const updatedDiff = must(
			decodeDiffReport(JSON.parse(await readFile(path.join(config.outDir, DIFF_FILE), 'utf8'))),
		)
		expect(updatedDiff.entries).toHaveLength(2)
		expect(updatedDiff.entries.every(e => e.status === 'unchanged')).toBe(true)
	})

	it('acceptBaselines rejects empty, invalid, oversized, or partially corrupt batches without mutating snapshot or diff', async () => {
		const { config, baselineDir, changedTarget, addedEntry } = await setupDiffFixture()
		const changedId = diffEntryId(changedTarget)
		const addedId = diffEntryId(addedEntry)
		const snapshotBefore = await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8')
		const diffBefore = await readFile(path.join(config.outDir, DIFF_FILE), 'utf8')

		await expect(acceptBaselines(config, { ids: [], diffDir: config.outDir })).rejects.toThrow(
			/non-empty/,
		)
		await expect(
			acceptBaselines(config, {
				ids: [changedId, '../bad::react::light-ltr'],
				diffDir: config.outDir,
			}),
		).rejects.toThrow(/Invalid diff entry id/)
		await expect(
			acceptBaselines(config, {
				ids: Array.from({ length: MAX_ACCEPT_BASELINE_BATCH + 1 }, () => changedId),
				diffDir: config.outDir,
			}),
		).rejects.toThrow(/Cannot accept more than/)

		await writeFile(
			path.join(config.outDir, addedEntry.visual.path),
			Buffer.from('RIFF\0\0\0\0WEBPcorrupt'),
		)
		await expect(
			acceptBaselines(config, { ids: [changedId, addedId], diffDir: config.outDir }),
		).rejects.toThrow(/missing or corrupted/)

		expect(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8')).toBe(snapshotBefore)
		expect(await readFile(path.join(config.outDir, DIFF_FILE), 'utf8')).toBe(diffBefore)
	})

	it('serializes concurrent acceptBaselines calls on the same canonical baseline directory without losing updates', async () => {
		const { config, baselineDir, changedTarget, changedCandidate, addedEntry, removedEntry } =
			await setupDiffFixture()
		const changedId = diffEntryId(changedTarget)
		const addedId = diffEntryId(addedEntry)
		const removedId = diffEntryId(removedEntry)

		const [first, second] = await Promise.all([
			acceptBaselines(config, {
				ids: [changedId],
				diffDir: config.outDir,
				baseline: BASELINE,
			}),
			acceptBaselines(config, {
				ids: [addedId, removedId],
				diffDir: config.outDir,
				baseline: `./${BASELINE}`,
			}),
		])

		expect(first.accepted.map(diffEntryId)).toEqual([changedId])
		expect(second.accepted.map(diffEntryId)).toEqual([addedId, removedId])

		const snap = must(
			decodeSnapshot(JSON.parse(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8'))),
		)
		const acceptedChanged = snap.entries.find(e => diffEntryId(e) === changedId)
		expect(acceptedChanged?.visual.hash).toBe(changedCandidate.visual.hash)
		expect(acceptedChanged?.behavior.text).toBe(changedCandidate.behavior.text)
		expect(snap.entries.some(e => diffEntryId(e) === addedId)).toBe(true)
		expect(snap.entries.some(e => diffEntryId(e) === removedId)).toBe(false)

		const updatedDiff = must(
			decodeDiffReport(JSON.parse(await readFile(path.join(config.outDir, DIFF_FILE), 'utf8'))),
		)
		expect(updatedDiff.entries).toHaveLength(2)
		expect(updatedDiff.entries.map(diffEntryId).toSorted()).toEqual([changedId, addedId].toSorted())
		expect(updatedDiff.entries.every(e => e.status === 'unchanged')).toBe(true)
	})
})
