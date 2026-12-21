import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Window as HappyWindow } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { BuildCache } from '../src/cache.js'
import { parseMarkdown } from '../src/markdown.js'
import htmlRenderer from '../src/renderers/html.js'
import { createCanvas } from '../src/runtime/canvas.js'
import { inspect } from '../src/runtime/inspect.js'
import { MAX_STEP_TEXT } from '../src/runtime/protocol.js'
import { createBridge } from '../src/shell/bridge.js'
import { buildEditorUri, editorActionTitle } from '../src/shell/editor.js'
import { createStaticPlaygroundCompiler } from '../src/shell/playground-static.js'

const tempDirs: string[] = []

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) await rm(dir, { recursive: true, force: true })
	}
})

describe('Tear-discovered regressions', () => {
	it('persists concurrent cache saves without colliding on temp filenames', async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'glimpse-cache-race-'))
		tempDirs.push(dir)
		const [cacheA, cacheB] = await Promise.all([
			BuildCache.open(dir, 'v1'),
			BuildCache.open(dir, 'v1'),
		])
		await expect(
			Promise.all([
				...Array.from({ length: 8 }, () => cacheA.save(new Map())),
				...Array.from({ length: 8 }, () => cacheB.save(new Map())),
			]),
		).resolves.toHaveLength(16)
	})

	it('handles circular aria-labelledby on sections without overflowing the stack', async () => {
		const dom = new HappyWindow()
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
			const win = dom as unknown as Window
			win.document.body.innerHTML =
				'<section id="a" aria-labelledby="b"></section><section id="b" aria-labelledby="a"></section>'
			expect(() => inspect(win.document.body)).not.toThrow()
		} finally {
			await dom.happyDOM.close()
		}
	})

	it('recovers static playground compiler after an invalid manifest', async () => {
		const responses: unknown[] = [
			{ schema: 0 },
			{
				schema: 1,
				runtime: 'chunks/runtime.js',
				css: [],
				a11y: null,
				variants: {
					basic: { html: { renderer: 'chunks/html.js', css: null, imports: {} } },
				},
			},
		]
		const compiler = createStaticPlaygroundCompiler({
			fetchManifest: () => Promise.resolve(responses.shift()),
			fetchText: () => Promise.resolve('export default {}'),
		})
		const input = {
			exampleId: 'basic',
			framework: 'html',
			file: 'Basic.html',
			source: '<button>Save</button>',
			css: '',
			baseControls: [],
		}
		await expect(compiler.compile(input)).rejects.toThrow('Invalid glimpse-playground.json')
		await expect(compiler.compile(input)).resolves.toBeDefined()
	})

	it('delivers failed interaction steps even when the preview error exceeds MAX_STEP_TEXT', async () => {
		const dom = new HappyWindow()
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
			const win = dom as unknown as Window
			const frame = win.document.createElement('iframe')
			const { port1, port2 } = new MessageChannel()
			const bridge = createBridge(win)
			bridge.attachPort(frame, 'basic', port1)
			const canvas = createCanvas({ window: win, root: win.document.body, routes: {}, port: port2 })
			try {
				await canvas.mountSandbox({
					id: 'basic',
					framework: htmlRenderer.id,
					renderer: htmlRenderer,
					module: { default: '<button>Save</button>' },
					props: {},
					controls: [],
				})
				const hugeError = 'x'.repeat(MAX_STEP_TEXT + 120)
				Reflect.set(win, 'glimpseAgent', {
					act() {
						throw new Error(hugeError)
					},
				})
				const result = await bridge.run(frame, [
					{ act: { ref: 'button', action: 'press', args: [] } },
				])
				expect(result.ok).toBe(false)
				expect(result.steps).toHaveLength(1)
				expect(result.steps[0]?.ok).toBe(false)
				expect(result.steps[0]?.error?.length).toBe(MAX_STEP_TEXT)
			} finally {
				await canvas.dispose()
				bridge.dispose()
				port1.close()
				port2.close()
			}
		} finally {
			await dom.happyDOM.close()
		}
	})

	it('generates unique heading IDs when headings collide with generated suffixes', () => {
		const parsed = parseMarkdown('# Usage\n\n## Usage 1\n\n## Usage\n')
		const ids = parsed.headings.map(h => h.id)
		expect(new Set(ids).size).toBe(ids.length)
		expect(ids).toEqual(['usage', 'usage-1', 'usage-2'])
	})

	it('invokes throwing preview cleanup at most once', async () => {
		const dom = new HappyWindow()
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
			const win = dom as unknown as Window
			const failure = new Error('Preview cleanup failed')
			let calls = 0
			const canvas = createCanvas({
				window: win,
				root: win.document.body,
				routes: {},
				preview: {
					setup() {
						return () => {
							calls += 1
							throw failure
						}
					},
				},
			})
			await canvas.mountSandbox({
				id: 'throw',
				framework: htmlRenderer.id,
				renderer: htmlRenderer,
				module: { default: '<p>One</p>' },
				props: {},
				controls: [],
			})
			await expect(
				canvas.mountSandbox({
					id: 'next',
					framework: htmlRenderer.id,
					renderer: htmlRenderer,
					module: { default: '<p>Two</p>' },
					props: {},
					controls: [],
				}),
			).rejects.toBe(failure)
			expect(calls).toBe(1)
		} finally {
			await dom.happyDOM.close()
		}
	})

	it('keeps editorActionTitle and buildEditorUri consistent for bare root paths', () => {
		expect(editorActionTitle('cursor', '', '/')).toBe('Configure local editor')
		expect(buildEditorUri({ editor: 'cursor', template: '', root: '/', file: 'src/App.tsx' })).toBe(
			null,
		)
	})
})
