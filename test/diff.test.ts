import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, it, expect, vi, onTestFinished } from 'vitest'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import {
	compareImages,
	diffEntryId,
	decodeDiffReport,
	pixelDiff,
	resolveDiffState,
} from '../src/shell/diff.js'
import {
	acceptBaseline,
	acceptBaselines,
	decodeSnapshot,
	diff,
	formatSnapshot,
	snapshot,
} from '../src/snapshot.js'
import { BUTTON_DOC } from './fixtures.js'
import { createProject, listStoredImages, referencedImages, writeProject } from './helpers.js'

const { send, close } = vi.hoisted(() => ({
	send: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
	close: vi.fn<() => void>(),
}))
vi.mock('../src/chrome.js', () => ({
	CHROME_FLAGS: [],
	findChrome: () => ({ path: 'chrome', pinned: true }),
	launchChrome: () => ({ wsUrl: 'ws://localhost', close }),
}))
vi.mock('../src/cdp.js', () => ({
	CdpError: class extends Error {},
	CdpClient: {
		connect: () => ({
			send,
			close: () => {},
			on: () => () => {},
			waitFor: () => Promise.resolve(),
		}),
	},
}))

const gray = (value: number) => new Uint8ClampedArray([value, value, value, 255])

function browser(shade: number, ok = true, axLabel?: string) {
	const shots: number[] = []
	const comparisons: number[] = []
	const ready = {
		type: 'glimpse:ready',
		id: 'docs-button--basic',
		framework: 'react',
		props: {},
		requestId: 'm0',
		agent: false,
	}
	const steps = [
		{ type: 'glimpse:step', runId: 'r1_0', index: 0, ok, error: ok ? null : 'Missing button' },
		{
			type: 'glimpse:run-complete',
			runId: 'r1_0',
			ok,
			tainted: false,
			inspection: { focus: null, nodes: [], truncated: false },
		},
	]
	const axNodes = axLabel
		? [
				{
					nodeId: 'root',
					ignored: false,
					role: { value: 'RootWebArea' },
					name: { value: '' },
					childIds: ['btn'],
				},
				{
					nodeId: 'btn',
					ignored: false,
					role: { value: 'button' },
					name: { value: axLabel },
					childIds: [],
				},
			]
		: []
	close.mockClear()
	send.mockImplementation(async (method: string, params: Record<string, unknown>) => {
		switch (method) {
			case 'Browser.getVersion':
				return { product: 'Chrome/1' }
			case 'Target.createBrowserContext':
				return { browserContextId: 'context' }
			case 'Target.createTarget':
				return { targetId: 'page' }
			case 'Target.attachToTarget':
				return { sessionId: 'session' }
			case 'Page.getFrameTree':
				return { frameTree: { childFrames: [{ frame: { id: 'frame' } }] } }
			case 'Accessibility.getFullAXTree':
				return { nodes: axNodes }
			case 'Page.captureScreenshot': {
				const color = shots.length % 2 === 0 || !ok ? 42 : shade
				shots.push(color)
				return { data: Buffer.from(`RIFF....WEBP${color}`).toString('base64') }
			}
			case 'Runtime.evaluate': {
				const expression = String(params['expression'])
				if (expression.includes('data:image/webp;base64,')) {
					let color = 0
					const canvas = {
						getContext: () => ({
							fillRect: () => {},
							drawImage: (image: { src: string }) => {
								color = Number(
									Buffer.from(image.src.split(',')[1] ?? '', 'base64')
										.subarray(12)
										.toString(),
								)
							},
							getImageData: () => ({ data: gray(color) }),
						}),
					}
					const value: unknown = await runInNewContext(expression, {
						Image: class {
							naturalWidth = 1
							naturalHeight = 1
							decode() {
								return Promise.resolve()
							}
						},
						document: { createElement: () => canvas },
					})
					comparisons.push(Number(value))
					return { result: { value } }
				}
				const messages = expression.includes('glimpse:run-complete')
					? steps
					: expression.includes('glimpse:audit-result')
						? [{ type: 'glimpse:error', requestId: 'a0', message: 'Audit runner failed' }]
						: [ready]
				return { result: { value: { timedOut: false, messages } } }
			}
			default:
				return {}
		}
	})
	return { shots, comparisons }
}

const project = async () => {
	const root = await createProject({
		'docs/button.glimpse.md': BUTTON_DOC,
		'docs/examples/Basic.tsx': 'export default function Basic() {return <button>Press me</button>}',
	})
	return loadConfig({ root })
}

function must<T>(value: T | undefined | null): T {
	if (value === undefined || value === null) throw new Error('missing capture')
	return value
}

it('counts and highlights white pixels outside the other image even at maximum threshold', async () => {
	onTestFinished(() => {
		vi.unstubAllGlobals()
	})
	vi.stubGlobal(
		'Image',
		class {
			set src(value: 'wide' | 'tall') {
				Object.assign(
					this,
					{
						wide: { naturalWidth: 2, naturalHeight: 1 },
						tall: { naturalWidth: 1, naturalHeight: 2 },
					}[value],
				)
			}
			decode() {
				return Promise.resolve()
			}
		},
	)
	const output = new Uint8ClampedArray(16)
	const context = {
		fillRect: () => {},
		drawImage: () => {},
		putImageData: () => {},
		getImageData: () => ({ data: new Uint8ClampedArray(16).fill(255) }),
		createImageData: () => ({ data: output }),
	}
	vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) })
	expect((await compareImages('wide', 'tall', 1, pixelDiff, false)).changed).toBe(1)
	expect((await compareImages('wide', 'tall', 1, pixelDiff, true)).changed).toBe(2)
	expect(Array.from(output.slice(4, 12))).toEqual([232, 62, 140, 255, 232, 62, 140, 255])
})

describe('capture through CDP', () => {
	it('uses the reviewer comparison for changed bytes, preserves state assets on acceptance and rechecks damaged state images', async () => {
		const config = await project()
		const initial = browser(255)
		const base = await snapshot(config, { concurrency: 1 })
		expect(initial.shots).toEqual([42, 255, 42, 255, 42, 255, 42, 255])
		await writeProject(config.root, {
			'docs/examples/Basic.tsx':
				(await readFile(path.join(config.root, 'docs/examples/Basic.tsx'), 'utf8')) + '\n// edit\n',
		})
		for (const [shade, threshold] of [
			[254, 0.1],
			[254, 0],
		] as const) {
			const { comparisons } = browser(shade)
			const result = await diff(config, { concurrency: 1, threshold })
			const changed = pixelDiff(gray(255), gray(shade), new Uint8ClampedArray(4), threshold)
			expect(comparisons).toEqual(Array(4).fill(changed))
			expect(result.counts.changed).toBe(changed * 4)
			expect(decodeDiffReport(JSON.parse(await readFile(result.file, 'utf8')))).toEqual(
				result.report,
			)
		}
		browser(0)
		const result = await diff(config, { concurrency: 1 })
		expect(result.counts.changed).toBe(4)
		expect(result.report.captureVersion).toBe(base.snapshot.captureVersion)
		expect(result.report.chrome).toBe('Chrome/1')
		const entry = must(result.report.entries[0])
		expect(entry.visual?.before).toBe(entry.visual?.after)
		expect(entry.behavior?.before).toBe(entry.behavior?.after)
		const state = entry.states?.[0]
		expect(state?.status).toBe('passed')
		expect(state?.visual.before).not.toBe(state?.visual.after)
		await acceptBaseline(config, { id: diffEntryId(entry), diffDir: config.outDir })
		const accepted = decodeSnapshot(JSON.parse(await readFile(base.file, 'utf8')))
		const image = must(accepted?.entries[0]?.states?.[0]?.visual)
		expect(image.path).toBe(state?.visual.after)
		const file = path.join(path.dirname(base.file), image.path)
		expect((await readFile(file)).toString()).toBe('RIFF....WEBP0')
		await writeFile(file, 'corrupt')
		expect((await snapshot(config, { concurrency: 1 })).captured).toBe(4)
	})
	it('clears mixed provenance and records candidate versions on full replacement', async () => {
		const config = await project()
		browser(255)
		const base = await snapshot(config, { concurrency: 1 })
		const stale = formatSnapshot({ ...base.snapshot, captureVersion: 'old', chrome: 'Chrome/0' })
		await writeFile(base.file, stale)
		browser(0)
		const candidate = await diff(config, { concurrency: 1 })
		const ids = candidate.report.entries.map(diffEntryId)
		const accepted = async () => must(decodeSnapshot(JSON.parse(await readFile(base.file, 'utf8'))))
		await acceptBaseline(config, { id: must(ids[0]), diffDir: config.outDir })
		const partial = await accepted()
		expect(partial.captureVersion).toBeUndefined()
		expect(partial.chrome).toBeNull()
		await writeFile(base.file, stale)
		await diff(config, { concurrency: 1 })
		await acceptBaselines(config, { ids, diffDir: config.outDir })
		expect(await accepted()).toMatchObject({
			captureVersion: base.snapshot.captureVersion,
			chrome: 'Chrome/1',
		})
		expect((await diff(config)).captured).toBe(0)
	})

	it('preserves the last good baseline when snapshot replays fail', async () => {
		const config = await project()
		browser(255)
		const base = await snapshot(config, { concurrency: 1 })
		const original = await readFile(base.file)
		await writeProject(config.root, {
			'docs/examples/Basic.tsx': 'export default function Basic(){return <button>Changed</button>}',
		})
		browser(0, false)
		const stdout = vi.fn<(msg: string) => void>()
		const stderr = vi.fn<(msg: string) => void>()
		expect(
			await runCli(['snapshot', '--concurrency', '1'], { cwd: config.root, stdout, stderr }),
		).toBe(1)
		expect(stdout).not.toHaveBeenCalled()
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Baseline was not updated'))
		expect(await readFile(base.file)).toEqual(original)
	})

	it('replays a failing baseline again and rejects strict verification and acceptance', async () => {
		const config = await project()
		const { shots } = browser(0, false)
		const base = await snapshot(config, { concurrency: 1 })
		expect(shots).toEqual([42, 42, 42, 42, 42, 42, 42, 42])
		expect(base.published).toBe(false)
		await expect(readFile(base.file)).rejects.toMatchObject({ code: 'ENOENT' })
		await writeFile(base.file, formatSnapshot(base.snapshot))
		const entry = must(base.snapshot.entries[0])
		const failedState = must(entry.states?.[0])
		expect(failedState.name).toBe('Pressed')
		expect(failedState.status).toBe('failed')
		expect(failedState.visual?.hash).toMatch(/^[a-f0-9]{64}$/)
		expect(failedState.visual?.path).toMatch(/\.webp$/)
		// Legacy snapshots storing visual: null on failed states still decode cleanly.
		const legacyDecoded = decodeSnapshot({
			...base.snapshot,
			entries: [
				{ ...entry, states: [{ name: 'Pressed', status: 'failed', visual: null }] },
				...base.snapshot.entries.slice(1),
			],
		})
		expect(legacyDecoded?.entries[0]?.states).toEqual([
			{ name: 'Pressed', status: 'failed', visual: null },
		])
		const stderr = vi.fn<(msg: string) => void>()
		expect(
			await runCli(['diff', '--fail-on-diff', '--no-build', '--concurrency', '1'], {
				cwd: config.root,
				stdout: () => {},
				stderr,
			}),
		).toBe(1)
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining('capture failed for 4 entries'))
		expect(shots).toHaveLength(16)
		await expect(
			acceptBaseline(config, { id: diffEntryId(entry), diffDir: config.outDir }),
		).rejects.toThrow('Cannot accept failed capture')
		expect(close).toHaveBeenCalledTimes(2)
		const stdout = vi.fn<(msg: string) => void>()
		expect(
			await runCli(['audit', '--fail-on', 'critical', '--no-build', '--concurrency', '1'], {
				cwd: config.root,
				stdout,
				stderr,
			}),
		).toBe(1)
		expect(stdout).toHaveBeenCalledWith(expect.stringContaining('8 errors'))
		expect(shots).toHaveLength(16)
		expect(close).toHaveBeenCalledTimes(3)
	})

	it('opens the diff view on a failed state even when its screenshot matches the baseline', () => {
		expect(
			resolveDiffState({
				example: 'docs-button--basic',
				framework: 'react',
				environment: 'desktop-light',
				status: 'changed',
				failed: true,
				visual: { before: 'a.webp', after: 'a.webp' },
				states: [
					{ name: 'Pressed', status: 'failed', visual: { before: 's.webp', after: 's.webp' } },
				],
				behavior: null,
			}),
		).toBe('Pressed')
	})

	it('only writes images referenced by glimpse-diff.json during diff', async () => {
		const config = await project()
		browser(255, true, 'Press me')
		const base = await snapshot(config, { concurrency: 1 })
		expect(await listStoredImages(path.dirname(base.file))).toHaveLength(2)

		// Invalidate manifestHash without changing visuals or behavior.
		await writeProject(config.root, {
			'docs/examples/Basic.tsx':
				(await readFile(path.join(config.root, 'docs/examples/Basic.tsx'), 'utf8')) + '\n// edit\n',
		})

		// 1. Byte-identical recaptures write zero images into outDir/img/.
		browser(255, true, 'Press me')
		const identical = await diff(config, { concurrency: 1 })
		expect(identical).toMatchObject({
			captured: 4,
			skipped: 0,
			counts: { changed: 0, added: 0, removed: 0, unchanged: 4 },
		})
		expect(referencedImages(identical.report)).toEqual([])
		expect(await listStoredImages(config.outDir)).toEqual([])

		// 2. Perceptually identical recaptures (changed === 0) also write zero images into outDir/img/.
		browser(254, true, 'Press me')
		const perceptual = await diff(config, { concurrency: 1, threshold: 0.1 })
		expect(perceptual).toMatchObject({
			captured: 4,
			skipped: 0,
			counts: { changed: 0, added: 0, removed: 0, unchanged: 4 },
		})
		expect(referencedImages(perceptual.report)).toEqual([])
		expect(await listStoredImages(config.outDir)).toEqual([])

		// 3. Visual change on a state writes only the referenced before/after images (including unchanged initial view).
		browser(0, true, 'Press me')
		const visualDiff = await diff(config, { concurrency: 1 })
		expect(visualDiff.counts).toEqual({ changed: 4, added: 0, removed: 0, unchanged: 0 })
		const visualRefs = referencedImages(visualDiff.report)
		expect(visualRefs).toHaveLength(3)
		expect(await listStoredImages(config.outDir)).toEqual(visualRefs)

		// 4. Behavior-only change with unchanged visuals (both byte-identical and perceptual) populates outDir/img/ via baseline copy and supports acceptBaseline.
		browser(254, true, 'Renamed button')
		const behaviorDiff = await diff(config, { concurrency: 1, threshold: 0.1 })
		expect(behaviorDiff.counts).toEqual({ changed: 4, added: 0, removed: 0, unchanged: 0 })
		const behaviorEntry = must(behaviorDiff.report.entries[0])
		expect(behaviorEntry.visual?.before).toBe(behaviorEntry.visual?.after)
		expect(behaviorEntry.states?.[0]?.visual.before).toBe(behaviorEntry.states?.[0]?.visual.after)
		expect(behaviorEntry.behavior?.before).not.toBe(behaviorEntry.behavior?.after)
		const behaviorRefs = referencedImages(behaviorDiff.report)
		expect(behaviorRefs).toHaveLength(2)
		expect(await listStoredImages(config.outDir)).toEqual(behaviorRefs)
		await acceptBaseline(config, { id: diffEntryId(behaviorEntry), diffDir: config.outDir })

		// 5. Failed state with unchanged initial view writes only the referenced images.
		await writeProject(config.root, {
			'docs/examples/Basic.tsx':
				(await readFile(path.join(config.root, 'docs/examples/Basic.tsx'), 'utf8')) +
				'\n// edit 2\n',
		})
		browser(0, false, 'Press me')
		const failedDiff = await diff(config, { concurrency: 1 })
		expect(failedDiff.counts).toEqual({ changed: 4, added: 0, removed: 0, unchanged: 0 })
		const failedRefs = referencedImages(failedDiff.report)
		expect(failedRefs).toHaveLength(2)
		expect(await listStoredImages(config.outDir)).toEqual(failedRefs)

		// 6. Missing/corrupt baseline image fails fast even when recaptured bytes match previous.hash.
		const initialRel = must(base.snapshot.entries[0]).visual.path
		await rm(path.join(path.dirname(base.file), initialRel))
		browser(255, true, 'Press me')
		await expect(diff(config, { concurrency: 1 })).rejects.toThrow(
			/Missing or corrupt baseline image/,
		)
	})
})
