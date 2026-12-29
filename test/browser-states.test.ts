import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { build } from '../src/build.js'
import { isWebp } from '../src/capture.js'
import { CdpClient } from '../src/cdp.js'
import { launchChrome } from '../src/chrome.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { DIFF_FILE, decodeDiffReport } from '../src/diff-report.js'
import { diff, snapshot } from '../src/snapshot.js'
import {
	BUTTON,
	browserOptions as options,
	chrome,
	createDelayedCssServer,
	entryAt,
	evalCdpAsync,
	evalResultValue,
	listen,
	menuSource,
	must,
	readMessage,
	transformConfig,
} from './browser-helpers.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

describe.skipIf(chrome === null)('states, routing, and styles in headless Chrome', () => {
	it.concurrent(
		'invalidates Tier 1 and fails diff on config-only Rolldown plugin transform edits',
		async () => {
			const root = await createProject({
				'docs/t.glimpse.md': '# T\n\n```glimpse\nsrc: ./examples/Transformed.tsx\n```\n',
				'docs/examples/Transformed.tsx': `export default function Transformed() {\n\treturn <button>__LABEL__</button>\n}\n`,
				'glimpse.config.mjs': transformConfig('Initial Label'),
			})
			await snapshot(await loadConfig({ root }), { ...options, concurrency: 2 })

			await writeProject(root, { 'glimpse.config.mjs': transformConfig('Transformed Label') })
			let stdout = ''
			const code = await runCli(['diff', '--fail-on-diff', '--chrome', options.chrome], {
				cwd: root,
				stdout: text => (stdout += text),
				stderr: () => {},
			})
			expect(code).toBe(1)
			expect(stdout).toMatch(/4 changed, 0 added, 0 removed, 0 unchanged/)
			const report = must(
				decodeDiffReport(
					JSON.parse(await readFile(path.join(root, 'glimpse-dist', DIFF_FILE), 'utf8')),
				),
			)
			const entry = entryAt(report.entries, 'docs-t--transformed', 'react')
			expect(entry.behavior?.before).toContain('button "Initial Label"')
			expect(entry.behavior?.after).toContain('button "Transformed Label"')
		},
		90_000,
	)

	it.concurrent(
		'replays a percentage drag in each capture environment',
		async () => {
			const root = await createProject({
				'docs/plot.glimpse.md':
					'# Plot\n\n```glimpse\nsrc: ./examples/Plot.tsx\nstates:\n  Select:\n    - drag: { target: svg, from: [25%, 50%], to: [75%, 50%] }\n    - waitFor: "Selected 50 to 150"\n```\n',
				'docs/examples/Plot.tsx': `import { useState } from 'react'
export default function Plot() {
	const [start, setStart] = useState(null)
	const [end, setEnd] = useState(null)
	const [released, setReleased] = useState(false)
	const x = event => Math.round(event.clientX - event.currentTarget.getBoundingClientRect().left)
	return <>
		<svg width="200" height="100" onPointerDown={event => setStart(x(event))}
			onPointerMove={event => setEnd(x(event))}
			onPointerUp={() => setReleased(true)} />
		<output>{released ? 'Selected ' + start + ' to ' + end : 'Ready'}</output>
	</>
}`,
			})
			const result = await snapshot(await loadConfig({ root }), options)
			expect(result.snapshot.entries).toHaveLength(4)
			for (const entry of result.snapshot.entries) {
				expect(entry.behavior.text).toContain('step 1 drag "svg" from [25%, 50%] to [75%, 50%]: ok')
				expect(entry.behavior.text).toContain('step 2 wait for "Selected 50 to 150": ok')
			}
		},
		90_000,
	)

	it.concurrent(
		'captures AX tree and focus after every interaction step to catch open-then-close regressions',
		async () => {
			const root = await createProject({
				'docs/menu.glimpse.md':
					'# Menu\n\n```glimpse\nsrc: ./examples/Menu.tsx\nstates:\n  Toggle:\n    - click: "Open menu"\n    - click: "Close menu"\n```\n',
				'docs/examples/Menu.tsx': menuSource('First Item'),
			})
			const config = await loadConfig({ root })
			const base = await snapshot(config, { ...options, concurrency: 2 })
			const baseText = entryAt(base.snapshot.entries, 'docs-menu--menu', 'react').behavior.text
			expect(baseText).toContain('step 1 click "Open menu": ok\n')
			expect(baseText).toContain('menuitem "First Item"')
			expect(baseText).toContain('step 2 click "Close menu": ok\n')

			await writeProject(root, { 'docs/examples/Menu.tsx': menuSource('Renamed Item') })
			const changed = await diff(config, { ...options, concurrency: 2 })
			expect(changed.counts).toEqual({ changed: 4, added: 0, removed: 0, unchanged: 0 })
			const entry = entryAt(changed.report.entries, 'docs-menu--menu', 'react')
			expect(entry.behavior?.before).toContain('menuitem "First Item"')
			expect(entry.behavior?.after).toContain('menuitem "Renamed Item"')
		},
		90_000,
	)

	it.concurrent(
		'handles a tainted act timeout immediately without sampling or skipping subsequent states',
		async () => {
			const root = await createProject({
				'docs/taint.glimpse.md':
					'# Taint\n\n```glimpse\nsrc: ./examples/Taint.tsx\nstates:\n  Stuck:\n    - act: "hang"\n  AfterStuck:\n    - click: "Press me 0"\n```\n',
				'docs/examples/Taint.tsx': `import { useEffect, useState } from 'react'
export default function Taint() {
	const [count, setCount] = useState(0)
	useEffect(() => {
		;(window as unknown as { glimpseAgent?: unknown }).glimpseAgent = {
			act: () => new Promise(() => {}),
		}
	}, [])
	return <button onClick={() => setCount(c => c + 1)}>Press me {count}</button>
}
`,
			})
			const result = await snapshot(await loadConfig({ root }), {
				...options,
				concurrency: 4,
				stepTimeoutMs: 500,
			})
			const text = entryAt(result.snapshot.entries, 'docs-taint--taint', 'react').behavior.text
			expect(text).toMatch(
				/# state "Stuck"\nstep 1 act press "hang": failed: Timed out after \d+ms\ntainted\n# state "AfterStuck"\nstep 1 click "Press me 0": ok\n/,
			)
			expect(text).not.toContain('skipped: preview tainted')
			expect(text).toContain('button "Press me 1" focusable')
		},
		90_000,
	)

	it.concurrent(
		'routes percent-encoded basePath cleanly during real headless Chrome capture',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const config = await loadConfig({ root, basePath: '/my%20repo/' })
			const result = await snapshot(config, { ...options, concurrency: 2 })
			expect(result).toMatchObject({ entries: 8, captured: 8, skipped: 0 })
			const react = entryAt(result.snapshot.entries, BUTTON, 'react')
			expect(react.behavior.text).toContain('button "Press me 0"')
			expect(isWebp(await readFile(path.join(root, '.glimpse-snapshots', react.visual.path)))).toBe(
				true,
			)
		},
		90_000,
	)

	it.concurrent(
		'waits for stylesheets, respects native modal inertness, and surfaces load errors',
		async ({ onTestFinished }) => {
			const root = await createProject({
				'docs/styled.glimpse.md': '# Styled\n\n```glimpse\nsrc: ./examples/Styled.tsx\n```\n',
				'docs/examples/Styled.tsx': `import { useLayoutEffect, useRef } from 'react'
import './styled.css'
export default function Styled() {
	const ref = useRef<HTMLButtonElement>(null)
	useLayoutEffect(() => {
		if (ref.current) ref.current.dataset.mountBg = getComputedStyle(ref.current).backgroundColor
	}, [])
	return <button ref={ref} className="hero">Styled</button>
}
`,
				'docs/examples/styled.css':
					'.hero { background: rgb(220, 20, 60); color: rgb(255, 255, 255); width: 240px; height: 96px; border: 0; }\n',
			})
			const { outDir, manifest } = await build(await loadConfig({ root }))
			const variant = must(manifest.examples['docs-styled--styled']?.variants['react'])
			const delayed = createDelayedCssServer(
				outDir,
				`/${must(variant.entry)}`,
				`/${must(variant.css)}`,
			)
			const port = await listen(delayed.server, onTestFinished)
			const origin = `http://127.0.0.1:${port}`

			const harnessHtml = `<!doctype html><html><body style="margin:0"><iframe style="border:0;width:400px;height:200px" src="${origin}/canvas.html"></iframe><script>
			window.__ready = false
			window.__error = null
			window.__outcome = new Promise(resolve => {
				window.addEventListener('message', e => {
					if (e.data && e.data.type === 'glimpse:ready') {
						window.__ready = true
						const win = document.querySelector('iframe').contentWindow
						const btn = document.querySelector('iframe').contentDocument.querySelector('button.hero')
						win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
							resolve({
								type: 'ready',
								bg: btn ? getComputedStyle(btn).backgroundColor : '',
								mountBg: btn ? btn.dataset.mountBg : '',
							})
						}))
					}
					if (e.data && e.data.type === 'glimpse:error') {
						window.__error = e.data.message
						const btn = document.querySelector('iframe').contentDocument.querySelector('button.hero')
						resolve({ type: 'error', message: e.data.message, mounted: Boolean(btn) })
					}
				})
			})
			document.querySelector('iframe').addEventListener('load', () => {
				document.querySelector('iframe').contentWindow.postMessage(
					{ type: 'glimpse:mount', id: 'docs-styled--styled', framework: 'react', requestId: 'm1' },
					location.origin,
				)
			})
		</script></body></html>`
			await writeFile(path.join(outDir, 'harness.html'), harnessHtml)

			const browser = await launchChrome(options.chrome, { allowHostPort: `127.0.0.1:${port}` })
			onTestFinished(() => browser.close())
			const cdp = await CdpClient.connect(browser.wsUrl)
			onTestFinished(() => cdp.close())
			const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
			const { sessionId } = await cdp.send('Target.attachToTarget', {
				targetId: String(targetId),
				flatten: true,
			})
			const sid = String(sessionId)
			await cdp.send('Page.enable', {}, { sessionId: sid })
			await cdp.send('Runtime.enable', {}, { sessionId: sid })
			const loaded = cdp.waitFor('Page.loadEventFired', { sessionId: sid })
			await cdp.send('Page.navigate', { url: `${origin}/harness.html` }, { sessionId: sid })
			await loaded
			await Promise.all([delayed.entryRequested, delayed.cssRequested])

			const whileHeld = await cdp.send(
				'Runtime.evaluate',
				{
					expression: `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
					const btn = document.querySelector('iframe')?.contentDocument?.querySelector('button.hero')
					resolve({ ready: window.__ready, mounted: Boolean(btn) })
				})))`,
					awaitPromise: true,
					returnByValue: true,
				},
				{ sessionId: sid },
			)
			expect(evalResultValue(whileHeld)).toEqual({ ready: false, mounted: false })

			delayed.allowCss()
			const readyResult = await cdp.send(
				'Runtime.evaluate',
				{ expression: 'window.__outcome', awaitPromise: true, returnByValue: true },
				{ sessionId: sid },
			)
			expect(evalResultValue(readyResult)).toEqual({
				type: 'ready',
				bg: 'rgb(220, 20, 60)',
				mountBg: 'rgb(220, 20, 60)',
			})

			const modal = await evalCdpAsync(
				cdp,
				sid,
				`new Promise(resolve => {
				const preview = document.querySelector('iframe').contentWindow
				const dialog = preview.document.createElement('dialog')
				dialog.innerHTML = '<button>Inside</button>'
				preview.document.body.append(dialog)
				dialog.showModal()
				window.addEventListener('message', function receive({ source, data }) {
					if (source !== preview || data.type !== 'glimpse:run-complete' || data.runId !== 'modal') return
					window.removeEventListener('message', receive)
					resolve({
						ok: data.ok,
						buttons: data.inspection.nodes.filter(n => n.role === 'button').map(n => n.name),
						focus: data.inspection.focus?.name,
					})
				})
				preview.postMessage({
					type: 'glimpse:run-steps',
					runId: 'modal',
					steps: [{ press: 'Tab' }, { click: 'Styled' }],
				}, location.origin)
			})`,
			)
			expect(modal).toEqual({ ok: false, buttons: ['Inside'], focus: 'Inside' })

			const broken = createDelayedCssServer(
				outDir,
				`/${must(variant.entry)}`,
				`/${must(variant.css)}`,
				true,
			)
			const brokenPort = await listen(broken.server, onTestFinished)
			const brokenOrigin = `http://127.0.0.1:${brokenPort}`
			await writeFile(
				path.join(outDir, 'harness-broken.html'),
				harnessHtml.replace(`${origin}/canvas.html`, `${brokenOrigin}/canvas.html`),
			)
			const brokenBrowser = await launchChrome(options.chrome, {
				allowHostPort: `127.0.0.1:${brokenPort}`,
			})
			onTestFinished(() => brokenBrowser.close())
			const brokenCdp = await CdpClient.connect(brokenBrowser.wsUrl)
			onTestFinished(() => brokenCdp.close())
			const { targetId: bTargetId } = await brokenCdp.send('Target.createTarget', {
				url: 'about:blank',
			})
			const { sessionId: bSid } = await brokenCdp.send('Target.attachToTarget', {
				targetId: String(bTargetId),
				flatten: true,
			})
			const bSession = String(bSid)
			await brokenCdp.send('Page.enable', {}, { sessionId: bSession })
			await brokenCdp.send('Runtime.enable', {}, { sessionId: bSession })
			const bLoaded = brokenCdp.waitFor('Page.loadEventFired', { sessionId: bSession })
			await brokenCdp.send(
				'Page.navigate',
				{ url: `${brokenOrigin}/harness-broken.html` },
				{ sessionId: bSession },
			)
			await bLoaded
			broken.allowCss()
			const errorResult = await brokenCdp.send(
				'Runtime.evaluate',
				{ expression: 'window.__outcome', awaitPromise: true, returnByValue: true },
				{ sessionId: bSession },
			)
			const errorValue = evalResultValue(errorResult)
			expect(errorValue).toMatchObject({ type: 'error', mounted: false })
			expect(readMessage(errorValue)).toMatch(/Failed to load stylesheet/)
		},
		60_000,
	)

	it.concurrent(
		'escapes HTML entity sequences in basePath for the capture harness iframe src',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const config = await loadConfig({ root, basePath: '/&copy;/' })
			const result = await snapshot(config, { ...options, concurrency: 2 })
			expect(result).toMatchObject({ entries: 8, captured: 8, skipped: 0 })
			const react = entryAt(result.snapshot.entries, BUTTON, 'react')
			expect(react.behavior.text).toContain('button "Press me 0"')
		},
		90_000,
	)

	it.concurrent(
		'records component errors mentioning stylesheet as normal per-example render errors',
		async () => {
			const root = await createProject({
				'docs/broken.glimpse.md': '# Broken\n\n```glimpse\nsrc: ./examples/Broken.tsx\n```\n',
				'docs/examples/Broken.tsx': `export default function Broken(): never {
	throw new Error('Bad stylesheet prop')
}
`,
			})
			const result = await snapshot(await loadConfig({ root }), { ...options, concurrency: 1 })
			expect(result).toMatchObject({ entries: 4, captured: 4, skipped: 0 })
			const entry = entryAt(result.snapshot.entries, 'docs-broken--broken', 'react')
			expect(entry.behavior.text).toContain('error: Bad stylesheet prop')
		},
		90_000,
	)
})
