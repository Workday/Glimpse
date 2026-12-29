import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/cache.js'
import { isWebp } from '../src/capture.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { DIFF_FILE, decodeDiffReport } from '../src/diff-report.js'
import { decodeSnapshot, diff, snapshot } from '../src/snapshot.js'
import {
	BUTTON,
	browserOptions as options,
	chrome,
	entryAt,
	must,
	onMismatchWarning,
	pressedSource,
} from './browser-helpers.js'
import { BUTTON_PROJECT, REACT_BUTTON } from './fixtures.js'
import { createProject, listStoredImages, referencedImages, writeProject } from './helpers.js'

describe.skipIf(chrome === null)('snapshot and diff in headless Chrome', () => {
	it.concurrent(
		'captures WebP and accessibility baselines, gates unchanged work, and diffs real edits',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const config = await loadConfig({ root })

			const first = await snapshot(config, options)
			expect(first).toMatchObject({ entries: 8, captured: 8, skipped: 0, removed: 0 })
			const stored = must(decodeSnapshot(JSON.parse(await readFile(first.file, 'utf8'))))
			expect(stored.chrome).toMatch(/Chrome\//)
			for (const entry of stored.entries) {
				const image = await readFile(path.join(root, '.glimpse-snapshots', entry.visual.path))
				expect(isWebp(image)).toBe(true)
			}
			const pressed = entryAt(stored.entries, BUTTON, 'react')
			const state = must(pressed.states?.[0])
			expect(state.status).toBe('passed')
			expect(state.visual?.hash).not.toBe(pressed.visual.hash)
			expect(
				isWebp(await readFile(path.join(root, '.glimpse-snapshots', must(state.visual).path))),
			).toBe(true)
			const react = pressed.behavior.text
			expect(react).toMatch(/^# initial\nbutton "Press me 0" focusable @24,24 \d+x\d+\n/)
			expect(react).toContain('focus: none\n# state "Pressed"\nstep 1 click "Press me": ok\n')
			expect(react).toMatch(/^focus: #1 button "Press me 1" focusable$/m)

			const unchanged = await diff(config, options)
			expect(unchanged).toMatchObject({
				captured: 0,
				skipped: 8,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
			})

			await writeProject(root, {
				'docs/examples/Basic.tsx': `// A comment-only edit\n${REACT_BUTTON}`,
			})
			const commented = await diff(config, options)
			expect(commented).toMatchObject({
				captured: 4,
				skipped: 4,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
			})
			expect(await listStoredImages(config.outDir)).toEqual([])

			await writeProject(root, {
				'docs/examples/Basic.tsx': REACT_BUTTON.replace("label = 'Press me'", "label = 'Push me'"),
			})
			const changed = await diff(config, options)
			expect(changed).toMatchObject({
				captured: 4,
				skipped: 4,
				counts: { changed: 4, added: 0, removed: 0, unchanged: 4 },
			})
			const report = must(decodeDiffReport(JSON.parse(await readFile(changed.file, 'utf8'))))
			expect(report).toEqual(changed.report)
			expect(await listStoredImages(config.outDir)).toEqual(referencedImages(report))
			const entry = entryAt(report.entries, BUTTON, 'react')
			const visual = must(entry.visual)
			const behavior = must(entry.behavior)
			expect(entry.status).toBe('changed')
			expect(entry.failed).toBe(true)
			const failedState = must(entry.states?.[0])
			expect(failedState.name).toBe('Pressed')
			expect(failedState.status).toBe('failed')
			expect(failedState.visual.before).toBe(state.visual?.path)
			const failedAfter = must(failedState.visual.after)
			expect(isWebp(await readFile(path.join(config.outDir, failedAfter)))).toBe(true)
			expect(visual.before).not.toBe(visual.after)
			for (const rel of [must(visual.before), must(visual.after)]) {
				expect(isWebp(await readFile(path.join(config.outDir, rel)))).toBe(true)
			}
			expect(behavior.before).toContain('button "Press me 0"')
			expect(behavior.after).toContain('button "Push me 0"')
			expect(behavior.after).toContain(
				'step 1 click "Press me": failed: No element matches "Press me"',
			)

			let stdout = ''
			const code = await runCli(
				['diff', '--no-build', '--fail-on-diff', '--chrome', options.chrome],
				{
					cwd: root,
					stdout: text => (stdout += text),
					stderr: () => {},
				},
			)
			expect(code).toBe(1)
			expect(stdout).toMatch(/4 changed, 0 added, 0 removed, 4 unchanged \(4 captured, 4 skipped\)/)
		},
		120_000,
	)

	it.concurrent(
		'ignores imperceptible state-only noise and reports a visible state-only change',
		async () => {
			const root = await createProject({
				...BUTTON_PROJECT,
				'docs/examples/Basic.tsx': pressedSource('#ffffff'),
			})
			const config = await loadConfig({ root })
			await snapshot(config, options)
			await writeProject(root, { 'docs/examples/Basic.tsx': pressedSource('#fefefe') })
			expect((await diff(config, options)).counts.changed).toBe(0)
			expect(await listStoredImages(config.outDir)).toEqual([])
			await writeProject(root, { 'docs/examples/Basic.tsx': pressedSource('#ff0000') })
			const result = await diff(config, options)
			expect(await listStoredImages(config.outDir)).toEqual(referencedImages(result.report))
			const entry = entryAt(result.report.entries, BUTTON, 'react')
			expect(entry.status).toBe('changed')
			expect(entry.behavior?.before).toBe(entry.behavior?.after)
			expect(entry.visual?.before).toBe(entry.visual?.after)
			const pair = must(entry.states?.[0]).visual
			expect(pair.before).not.toBe(pair.after)
			for (const rel of [pair.before, pair.after])
				expect(isWebp(await readFile(path.join(config.outDir, must(rel))))).toBe(true)
		},
		120_000,
	)

	it.concurrent(
		'recaptures a baseline entry when its cached WebP file is replaced with a 0-byte file',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const config = await loadConfig({ root })
			const first = await snapshot(config, { ...options, concurrency: 4 })
			const target = entryAt(first.snapshot.entries, BUTTON, 'react')
			const imgFile = path.join(root, '.glimpse-snapshots', target.visual.path)
			await writeFile(imgFile, Buffer.alloc(0))

			const repaired = await snapshot(config, { ...options, skipBuild: true, concurrency: 2 })
			expect(repaired).toMatchObject({ entries: 8, captured: 1, skipped: 7 })
			const restored = await readFile(imgFile)
			expect(isWebp(restored)).toBe(true)
			expect(sha256(restored)).toBe(target.visual.hash)
		},
		90_000,
	)

	it.concurrent(
		'honors abort right before diff commit',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const config = await loadConfig({ root })
			const base = await snapshot(config, { ...options, concurrency: 4 })
			const baseSnap = must(decodeSnapshot(JSON.parse(await readFile(base.file, 'utf8'))))
			await writeFile(
				base.file,
				JSON.stringify({ ...baseSnap, chrome: 'HeadlessChrome/0.0.0' }, null, '\t'),
			)
			await writeProject(root, {
				'docs/examples/Basic.tsx': REACT_BUTTON.replace("label = 'Press me'", "label = 'Edited'"),
			})

			const controller = new AbortController()
			await expect(
				diff(config, {
					...options,
					concurrency: 2,
					signal: controller.signal,
					log: onMismatchWarning(() => {
						controller.abort(new Error('stop before commit'))
					}),
				}),
			).rejects.toThrow('stop before commit')
			await expect(readFile(path.join(config.outDir, DIFF_FILE))).rejects.toThrow('ENOENT')
		},
		90_000,
	)
})
