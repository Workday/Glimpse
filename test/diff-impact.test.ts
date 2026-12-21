import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	RELEASES_FILE,
	SNAPSHOT_FILE,
	analyzeEntryImpact,
	buildUpgradePrompt,
	decodeDiffReport,
	decodeReleaseIndex,
	diffSnapshots,
	groupExampleImpacts,
	summarizeReleaseVerdict,
	writeReleaseIndex,
	type DiffEntry,
} from '../src/index.js'
import { createProject } from './helpers.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

const webpFixture = (seed: string) => {
	const bytes = Buffer.from(`RIFF\0\0\0\0WEBP${seed}`)
	const hash = createHash('sha256').update(bytes).digest('hex')
	return { bytes, hash, rel: `img/${hash.slice(0, 2)}/${hash}.webp` }
}

const bulkRows = (prefix: string) =>
	'# initial\n' +
	Array.from({ length: 6 }, (_, i) => `button "${prefix}-${1000 + i}" focusable @0,0 40x20`).join(
		'\n',
	)

describe('consumer release diff impact engine', () => {
	it('classifies renamed interactive controls as breaking with exact getByRole hints and ignores coordinate-only shifts', () => {
		const renamed: DiffEntry = {
			example: 'table--compensation',
			framework: 'react',
			environment: 'light-ltr',
			status: 'changed',
			visual: { before: 'img/aa/a.webp', after: 'img/bb/b.webp' },
			behavior: {
				before:
					'# initial\nbutton "Merit" focusable @10,20 80x32\nbutton "Save" focusable @100,20 60x32\nfocus: none\n',
				after:
					'# initial\nbutton "Merit (%)" focusable @14,24 96x32\nbutton "Save" focusable @120,24 60x32\nfocus: none\n',
			},
		}
		const impact = analyzeEntryImpact(renamed)
		expect(impact.tier).toBe('breaking')
		expect(impact.findings).toEqual([
			expect.objectContaining({
				tier: 'breaking',
				kind: 'renamed-control',
				selectorBefore: 'getByRole("button", { name: "Merit" })',
				selectorAfter: 'getByRole("button", { name: "Merit (%)" })',
			}),
		])

		const coordsOnly: DiffEntry = {
			...renamed,
			behavior: {
				before: '# initial\nbutton "Save" focusable @10,20 60x32\nfocus: none\n',
				after: '# initial\nbutton "Save" focusable @24,28 64x32\nfocus: none\n',
			},
		}
		const coordImpact = analyzeEntryImpact(coordsOnly)
		expect(coordImpact.tier).toBe('visual')
		expect(coordImpact.hasSemanticBehaviorChange).toBe(false)
	})

	it('collapses bulk data-driven row renames and downgrades single-environment capture anomalies', () => {
		const bulk = analyzeEntryImpact({
			example: 'table--invoices',
			framework: 'react',
			environment: 'light-ltr',
			status: 'changed',
			visual: null,
			behavior: { before: bulkRows('DEP'), after: bulkRows('INV') },
		})
		expect(bulk.tier).toBe('behavior')
		expect(bulk.findings[0]?.summary).toContain('data-driven rows')

		const groups = groupExampleImpacts([
			{
				example: 'table--server',
				framework: 'react',
				environment: 'light-ltr',
				status: 'unchanged',
				visual: null,
				behavior: null,
			},
			{
				example: 'table--server',
				framework: 'react',
				environment: 'dark-ltr',
				status: 'changed',
				visual: null,
				behavior: {
					before: '# initial\nbutton "Retry" focusable @0,0 60x32\n',
					after: '# initial\n',
				},
			},
		])
		expect(groups[0]?.tier).toBe('behavior')
		expect(groups[0]?.findings[0]?.singleEnv).toBe('dark-ltr')
	})

	it('summarizes verdicts cleanly and builds copyable consumer upgrade prompts', () => {
		const entries: DiffEntry[] = [
			{
				example: 'table--compensation',
				framework: 'react',
				environment: 'light-ltr',
				status: 'changed',
				visual: { before: 'img/aa/a.webp', after: 'img/bb/b.webp' },
				behavior: {
					before: '# initial\nbutton "Merit" focusable @0,0 60x32\n',
					after: '# initial\nbutton "Merit (%)" focusable @0,0 60x32\n',
				},
			},
			{
				example: 'table--filtering',
				framework: 'react',
				environment: 'light-ltr',
				status: 'added',
				visual: { before: null, after: 'img/cc/c.webp' },
				behavior: null,
			},
		]
		const groups = groupExampleImpacts(entries)
		const verdict = summarizeReleaseVerdict(groups, 100, '0.46.0')
		expect(verdict.headline).toBe('1 example can break existing tests or selectors')
		expect(verdict.subline).toContain('1 of 100 documented examples changed since 0.46.0.')
		expect(verdict.subline).toContain('1 new example added since 0.46.0.')

		const prompt = buildUpgradePrompt({
			base: '0.46.0',
			head: '0.47.1',
			siteTitle: 'Acme UI',
			groups,
			exampleTitle: id => id,
			examplePackage: () => '@acme/ui/table',
		})
		expect(prompt).toContain('upgrading Acme UI from 0.46.0 to 0.47.1')
		expect(prompt).toContain('`@acme/ui/table`')
		expect(prompt).toContain('getByRole("button", { name: "Merit" })')
		expect(prompt).not.toContain('table--filtering')
	})

	it('excludes truncated AX sections and truncation markers from semantic comparisons', () => {
		const entry: DiffEntry = {
			example: 'table--annual-compensation',
			framework: 'react',
			environment: 'light-ltr',
			status: 'changed',
			visual: { before: 'img/aa/a.webp', after: 'img/bb/b.webp' },
			behavior: {
				before: [
					'# initial',
					'button "Approve" focusable @0,0 60x32',
					'# state "Undo an increase"',
					'textbox "Row 1" @0,0 60x32',
					'textbox "Row 2" @0,0 60x32',
					'        textbox "S… truncated (full SHA-256: aaaa1111)',
				].join('\n'),
				after: [
					'# initial',
					'button "Approve" focusable @0,0 60x32',
					'# state "Undo an increase"',
					'textbox "Row 1" @0,0 60x32',
					'          StaticT… truncated (full SHA-256: bbbb2222)',
				].join('\n'),
			},
		}
		const impact = analyzeEntryImpact(entry)
		expect(impact.tier).toBe('visual')
		expect(impact.findings.map(f => f.kind)).toEqual(['visual'])
	})

	it('ignores transient mid-step loading labels and compares only the final settled step', () => {
		const entry: DiffEntry = {
			example: 'table--supplier-invoices',
			framework: 'react',
			environment: 'light-ltr',
			status: 'changed',
			visual: { before: 'img/aa/a.webp', after: 'img/bb/b.webp' },
			behavior: {
				before: [
					'# state "filtered"',
					'step 1 click "Filter": ok',
					'button "All" focusable @0,0 40x32',
					'step 2 wait 500ms: ok',
					'button "All (12)" focusable @0,0 60x32',
				].join('\n'),
				after: [
					'# state "filtered"',
					'step 1 click "Filter": ok',
					'button "All (12)" focusable @0,0 60x32',
					'step 2 wait 500ms: ok',
					'button "All (12)" focusable @0,0 60x32',
				].join('\n'),
			},
		}
		const impact = analyzeEntryImpact(entry)
		expect(impact.tier).toBe('visual')
		expect(impact.findings.filter(f => f.tier === 'breaking')).toHaveLength(0)
	})

	it('validates release indices and diffs two snapshot directories without launching Chrome', async () => {
		expect(
			decodeReleaseIndex({
				schema: 1,
				head: { version: '0.47.1' },
				releases: [{ version: '0.47.0', file: '../escape.json', changed: 1, added: 0, removed: 0 }],
			}),
		).toBeNull()

		const root = await createProject({})
		const beforeDir = path.join(root, 'before')
		const afterDir = path.join(root, 'after')
		const outDir = path.join(root, 'out')
		await Promise.all([
			mkdir(beforeDir, { recursive: true }),
			mkdir(afterDir, { recursive: true }),
			mkdir(outDir, { recursive: true }),
		])

		const imgSame = webpFixture('same')
		const imgOld = webpFixture('old')
		const imgNew = webpFixture('new')
		for (const [dir, img] of [
			[beforeDir, imgSame],
			[afterDir, imgSame],
			[beforeDir, imgOld],
			[afterDir, imgNew],
		] as const) {
			await mkdir(path.join(dir, path.dirname(img.rel)), { recursive: true })
			await writeFile(path.join(dir, img.rel), img.bytes)
		}

		const sameBehavior = '# initial\nbutton "OK" focusable\n'
		const oldBehavior = '# initial\nbutton "Old" focusable\n'
		const newBehavior = '# initial\nbutton "New" focusable\n'

		await writeFile(
			path.join(beforeDir, SNAPSHOT_FILE),
			JSON.stringify({
				schema: 1,
				chrome: null,
				entries: [
					{
						example: 'docs-btn--same',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha('h1'),
						visual: { hash: imgSame.hash, path: imgSame.rel },
						behavior: { hash: sha(sameBehavior), text: sameBehavior },
					},
					{
						example: 'docs-btn--changed',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha('h2'),
						visual: { hash: imgOld.hash, path: imgOld.rel },
						behavior: { hash: sha(oldBehavior), text: oldBehavior },
					},
				],
			}),
		)
		await writeFile(
			path.join(afterDir, SNAPSHOT_FILE),
			JSON.stringify({
				schema: 1,
				chrome: null,
				entries: [
					{
						example: 'docs-btn--same',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha('h1'),
						visual: { hash: imgSame.hash, path: imgSame.rel },
						behavior: { hash: sha(sameBehavior), text: sameBehavior },
					},
					{
						example: 'docs-btn--changed',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha('h3'),
						visual: { hash: imgNew.hash, path: imgNew.rel },
						behavior: { hash: sha(newBehavior), text: newBehavior },
					},
				],
			}),
		)

		const res = await diffSnapshots({
			beforeDir,
			afterDir,
			outDir,
			base: '0.46.0',
			head: '0.47.1',
			outFile: 'releases/0.46.0.json',
			onlyChanged: true,
			compact: true,
		})
		expect(res.counts).toEqual({ changed: 1, added: 0, removed: 0, unchanged: 1 })
		expect(res.report.entries).toHaveLength(1)
		expect(res.report.entries[0]?.example).toBe('docs-btn--changed')
		const written = decodeDiffReport(JSON.parse(await readFile(res.file, 'utf8')))
		expect(written?.base).toBe('0.46.0')
		await expect(readFile(path.join(outDir, imgOld.rel))).resolves.toEqual(imgOld.bytes)
		await expect(readFile(path.join(outDir, imgNew.rel))).resolves.toEqual(imgNew.bytes)
		await expect(readFile(path.join(outDir, imgSame.rel))).rejects.toThrow('ENOENT')

		const indexFile = await writeReleaseIndex(outDir, {
			schema: 1,
			head: { version: '0.47.1', date: '2026-12-16' },
			releases: [
				{
					version: '0.46.0',
					date: '2026-12-16',
					file: 'releases/0.46.0.json',
					changed: res.counts.changed,
					added: res.counts.added,
					removed: res.counts.removed,
				},
			],
		})
		expect(path.basename(indexFile)).toBe(RELEASES_FILE)
		expect(decodeReleaseIndex(JSON.parse(await readFile(indexFile, 'utf8')))?.head.version).toBe(
			'0.47.1',
		)
	})
})
