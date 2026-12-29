import { createSocket } from 'node:dgram'
import { mkdir, readdir, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { build } from '../src/build.js'
import { CdpClient } from '../src/cdp.js'
import { launchChrome } from '../src/chrome.js'
import { loadConfig } from '../src/config.js'
import { snapshot } from '../src/snapshot.js'
import {
	BUTTON,
	browserOptions as options,
	chrome,
	createSandboxTestServer,
	entryAt,
	evalCdpAsync,
	focusAndExitSrcdocTarget,
	listSrcdocTargets,
	listen,
	readNumberField,
	readStringField,
	requireTargetId,
	sendAltPeriod,
	spyCdpTraffic,
	statefulComponent,
} from './browser-helpers.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

describe.skipIf(chrome === null)('isolation, egress, and sandbox in headless Chrome', () => {
	it.concurrent(
		'freezes time, reseeds randomness per mount, and blocks HTTP, WebSocket, and image egress to other loopback listeners',
		async ({ onTestFinished }) => {
			let httpHits = 0
			let wsHits = 0
			const otherServer = createServer((_req, res) => {
				httpHits++
				res.end('leaked')
			})
			otherServer.on('upgrade', (_req, socket) => {
				wsHits++
				socket.destroy()
			})
			const port = await listen(otherServer, onTestFinished)
			const root = await createProject({
				'docs/probe.glimpse.md':
					'# Probe\n\n```glimpse\nsrc: ./examples/Probe\nstates:\n  Again:\n    - waitFor: "all blocked"\n```\n',
				'docs/examples/Probe.tsx': `import { useEffect, useState } from 'react'
export default function Probe() {
	const [sample] = useState(() => \`\${new Date().toISOString()} \${Date.now()} \${Math.random().toFixed(8)}\`)
	const [imgState, setImgState] = useState('pending')
	const [fetchState, setFetchState] = useState('pending')
	const [wsState, setWsState] = useState('pending')
	useEffect(() => {
		fetch('http://127.0.0.1:${port}/api')
			.then(() => setFetchState('loaded'))
			.catch(() => setFetchState('blocked'))
		const ws = new WebSocket('ws://127.0.0.1:${port}/ws')
		ws.onopen = () => {
			setWsState('connected')
			ws.close()
		}
		ws.onerror = () => setWsState('blocked')
		ws.onclose = () => setWsState(prev => (prev === 'connected' ? prev : 'blocked'))
	}, [])
	const allBlocked = imgState === 'blocked' && fetchState === 'blocked' && wsState === 'blocked'
	return (
		<main>
			<p>{sample}</p>
			<p>{allBlocked ? 'all blocked' : [imgState, fetchState, wsState].join(',')}</p>
			<img src="http://127.0.0.1:${port}/pixel.png" alt={'remote ' + imgState} onLoad={() => setImgState('loaded')} onError={() => setImgState('blocked')} />
		</main>
	)
}
`,
			})
			const result = await snapshot(await loadConfig({ root }), { ...options, concurrency: 1 })
			const text = entryAt(result.snapshot.entries, 'docs-probe--probe', 'react').behavior.text
			const probe =
				/ {2}paragraph @\d+,\d+ \d+x\d+\n {4}StaticText "2026-01-01T00:00:00\.000Z 1767225600000 (0\.\d{8})"/g
			const randoms = [...text.matchAll(probe)].map(match => match[1])
			expect(randoms).toHaveLength(2)
			expect(new Set(randoms).size).toBe(1)
			expect(text).toContain('step 1 wait for "all blocked": ok')
			expect(text).toContain('StaticText "all blocked"')
			expect(httpHits).toBe(0)
			expect(wsHits).toBe(0)
		},
		60_000,
	)

	it.concurrent(
		'blocks direct WebRTC STUN UDP egress while capturing same-origin previews',
		async ({ onTestFinished }) => {
			const udp = createSocket('udp4')
			let udpPackets = 0
			const firstUdp = Promise.withResolvers<void>()
			udp.on('message', () => {
				udpPackets++
				firstUdp.resolve()
			})
			await new Promise<void>(resolve => {
				udp.bind(0, '127.0.0.1', resolve)
			})
			onTestFinished(
				() =>
					new Promise<void>(resolve => {
						udp.close(() => resolve())
					}),
			)
			const udpPort = udp.address().port

			const probeServer = createServer((_req, res) => {
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
				res.end(`<!doctype html><html><body><script>
				const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udpPort}' }] })
				pc.createDataChannel('probe')
				void pc.createOffer().then(o => pc.setLocalDescription(o))
			</script></body></html>`)
			})
			const probePort = await listen(probeServer, onTestFinished)
			const unhardened = await launchChrome(options.chrome)
			try {
				const cdp = await CdpClient.connect(unhardened.wsUrl)
				try {
					const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
					const { sessionId } = await cdp.send('Target.attachToTarget', {
						targetId: String(targetId),
						flatten: true,
					})
					await cdp.send(
						'Page.navigate',
						{ url: `http://127.0.0.1:${probePort}/` },
						{ sessionId: String(sessionId) },
					)
					let udpTimer: NodeJS.Timeout | undefined
					try {
						await Promise.race([
							firstUdp.promise,
							new Promise<never>((_resolve, reject) => {
								udpTimer = setTimeout(
									() => reject(new Error('Timed out waiting for STUN UDP packet')),
									5_000,
								)
							}),
						])
					} finally {
						clearTimeout(udpTimer)
					}
				} finally {
					await cdp.send('Browser.close', {}, { timeoutMs: 2_000 }).catch(() => {})
					cdp.close()
				}
			} finally {
				await unhardened.close()
			}
			expect(udpPackets).toBeGreaterThanOrEqual(1)

			udpPackets = 0
			const root = await createProject({
				'docs/rtc.glimpse.md':
					'# RTC\n\n```glimpse\nsrc: ./examples/Rtc\nstates:\n  Gathered:\n    - waitFor: "ice complete"\n```\n',
				'docs/examples/Rtc.tsx': `import { useEffect, useState } from 'react'
export default function Rtc() {
	const [status, setStatus] = useState('gathering')
	useEffect(() => {
		const pc = new RTCPeerConnection({
			iceServers: [
				{ urls: 'stun:127.0.0.1:${udpPort}' },
				{ urls: 'stun:example.invalid:3478' },
			],
		})
		pc.createDataChannel('probe')
		pc.onicecandidate = event => {
			if (!event.candidate) setStatus('ice complete')
		}
		pc.onicegatheringstatechange = () => {
			if (pc.iceGatheringState === 'complete') setStatus('ice complete')
		}
		void pc.createOffer()
			.then(offer => pc.setLocalDescription(offer))
			.catch(err => setStatus('ice error: ' + (err instanceof Error ? err.message : String(err))))
		return () => pc.close()
	}, [])
	return <p>{status}</p>
}
`,
			})
			const result = await snapshot(await loadConfig({ root }), { ...options, concurrency: 1 })
			const text = entryAt(result.snapshot.entries, 'docs-rtc--rtc', 'react').behavior.text
			expect(text).toContain('step 1 wait for "ice complete": ok')
			expect(text).not.toContain('ice error')
			expect(udpPackets).toBe(0)
		},
		60_000,
	)

	it.concurrent(
		'rejects snapshot capture when .glimpse-snapshots/img is a symlink',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const outside = await createProject({})
			await mkdir(path.join(root, '.glimpse-snapshots'), { recursive: true })
			await symlink(outside, path.join(root, '.glimpse-snapshots/img'))

			await expect(
				snapshot(await loadConfig({ root }), { ...options, concurrency: 1 }),
			).rejects.toThrow(/Refusing to write outside/)
			expect(await readdir(outside)).toEqual([])
		},
		60_000,
	)

	it.concurrent(
		'isolates module state and browser storage across targets, subsets, and concurrency',
		async () => {
			const sharedModule = `let mounts = 0
export function nextCounts() {
	mounts += 1
	const stored = Number(window.localStorage.getItem('glimpse-test-count') ?? '0') + 1
	window.localStorage.setItem('glimpse-test-count', String(stored))
	const session = Number(window.sessionStorage.getItem('glimpse-test-session') ?? '0') + 1
	window.sessionStorage.setItem('glimpse-test-session', String(session))
	const cookieCount = document.cookie.includes('glimpse_seen=1') ? 2 : 1
	document.cookie = 'glimpse_seen=1; path=/'
	return { mounts, stored: stored + (session - 1) + (cookieCount - 1) }
}
`
			const fullFiles = {
				'docs/alpha.glimpse.md': '# Alpha\n\n```glimpse\nsrc: ./examples/Alpha.tsx\n```\n',
				'docs/beta.glimpse.md': '# Beta\n\n```glimpse\nsrc: ./examples/Beta.tsx\n```\n',
				'docs/examples/state.ts': sharedModule,
				'docs/examples/Alpha.tsx': statefulComponent('Alpha'),
				'docs/examples/Beta.tsx': statefulComponent('Beta'),
			}
			const rootFull = await createProject(fullFiles)
			const fullC1 = await snapshot(await loadConfig({ root: rootFull }), {
				...options,
				baseline: '.snap-c1',
				concurrency: 1,
			})
			const fullC2 = await snapshot(await loadConfig({ root: rootFull }), {
				...options,
				baseline: '.snap-c2',
				concurrency: 2,
			})
			const rootSubset = await createProject({
				'docs/beta.glimpse.md': fullFiles['docs/beta.glimpse.md'],
				'docs/examples/state.ts': sharedModule,
				'docs/examples/Beta.tsx': fullFiles['docs/examples/Beta.tsx'],
			})
			const subset = await snapshot(await loadConfig({ root: rootSubset }), {
				...options,
				concurrency: 1,
			})

			const bC1 = entryAt(fullC1.snapshot.entries, 'docs-beta--beta', 'react')
			const bC2 = entryAt(fullC2.snapshot.entries, 'docs-beta--beta', 'react')
			const bSub = entryAt(subset.snapshot.entries, 'docs-beta--beta', 'react')
			expect(bC1.behavior.text).toContain('StaticText "Beta mount=1 storage=1"')
			expect(bC2.visual.hash).toBe(bC1.visual.hash)
			expect(bC2.behavior.hash).toBe(bC1.behavior.hash)
			expect(bSub.visual.hash).toBe(bC1.visual.hash)
			expect(bSub.behavior.hash).toBe(bC1.behavior.hash)
		},
		120_000,
	)

	it.concurrent(
		'runs static ephemeral edits inside an opaque sandboxed iframe with strict CSP, MessageChannel bridge, a11y, props, Live diff, and zero exfiltration',
		async ({ onTestFinished }) => {
			const root = await createProject({
				...BUTTON_PROJECT,
				'docs/button.glimpse.md': `${BUTTON_PROJECT['docs/button.glimpse.md']}\n\`\`\`glimpse\nsrc: ./examples/Banner.html\ntitle: Banner\n\`\`\`\n`,
				'docs/examples/Banner.html': '<p>Original Banner</p>\n',
			})
			const config = await loadConfig({ root })
			const { outDir } = await build(config)

			const requestedPaths: string[] = []
			const probeRequests: string[] = []
			const server = createSandboxTestServer(outDir, requestedPaths, probeRequests)
			const port = await listen(server, onTestFinished)
			const origin = `http://127.0.0.1:${port}`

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
			await cdp.send(
				'Page.navigate',
				{ url: `${origin}/docs/docs-button.html` },
				{ sessionId: sid },
			)
			await loaded

			const evalAsync = (expression: string) => evalCdpAsync(cdp, sid, expression)

			// Wait for shell ready
			await evalAsync(`new Promise((resolve, reject) => {
			const deadline = Date.now() + 15000
			const tick = () => {
				if (document.documentElement.dataset.glimpseShell === 'ready' && window.$glimpse) return resolve(true)
				if (Date.now() > deadline) return reject(new Error('Shell state=' + document.documentElement.dataset.glimpseShell))
				setTimeout(tick, 50)
			}
			tick()
		})`)

			// Zero initial playground chunk or manifest fetch on normal static page load
			expect(requestedPaths).not.toContain('/glimpse-playground.json')
			expect(requestedPaths).not.toContain('/shell/shell-playground.js')

			await cdp.send(
				'Emulation.setDeviceMetricsOverride',
				{ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
				{ sessionId: sid },
			)
			const focusRoundTrip = await evalAsync(`(async () => {
				await window.$glimpse.open('${BUTTON}')
				const card = document.getElementById('${BUTTON}')
				const iframe = card.querySelector('iframe')
				const preview = iframe.contentDocument
				const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
				preview.querySelector('button').click()
				await tick()
				card.querySelector('.specimen-focus').click()
				await tick()
				const rect = iframe.getBoundingClientRect()
				const drawer = document.querySelector('.drawer').getBoundingClientRect()
				const visible = rect.width >= 320 && rect.top >= 52 && rect.bottom <= drawer.top
				const otherHidden = !document.querySelector('.specimen:not([data-active])').getClientRects().length
				document.querySelector('.focus-presets [title="Mobile"]').click()
				await tick()
				const width = iframe.contentWindow.innerWidth
				document.querySelector('.focus-presets [title="Fluid"]').click()
				document.querySelector('.focus-docs').click()
				await tick()
				return {visible, otherHidden, width, sameDocument: iframe.contentDocument === preview,
					label: iframe.contentDocument.querySelector('button')?.textContent.trim()}
			})()`)
			await cdp.send('Emulation.clearDeviceMetricsOverride', {}, { sessionId: sid })
			expect(focusRoundTrip).toEqual({
				visible: true,
				otherHidden: true,
				width: 375,
				sameDocument: true,
				label: 'Press me 1',
			})

			// Alt+. exits a focused preview iframe in real Chromium straight to the current doc in navigation
			await evalAsync(`(() => {
				const btn = document.getElementById('${BUTTON}').querySelector('iframe').contentDocument.querySelector('button')
				btn.focus()
				return document.activeElement?.tagName
			})()`)
			await sendAltPeriod(cdp, sid)
			const exitedToNav = await evalAsync(`(async () => {
				const expected = document.querySelector('.nav-scroll [aria-current="page"]')
				for (let i = 0; i < 40; i++) {
					if (document.activeElement === expected) {
						const rect = expected.getBoundingClientRect()
						return { focused: true, inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight }
					}
					await new Promise(resolve => setTimeout(resolve, 25))
				}
				return { focused: false, active: document.activeElement?.className ?? null }
			})()`)
			expect(exitedToNav).toEqual({ focused: true, inViewport: true })

			// Static $glimpse omits disk-persistence methods
			const apiShape = await evalAsync(`({
			hasEdit: typeof window.$glimpse.edit === 'function',
			hasResetEdit: typeof window.$glimpse.resetEdit === 'function',
			hasPrompt: typeof window.$glimpse.prompt === 'function',
			hasCopyPrompt: typeof window.$glimpse.copyPrompt === 'function',
			hasSaveEdit: 'saveEdit' in window.$glimpse,
			hasAcceptBaseline: 'acceptBaseline' in window.$glimpse,
			hasAcceptBaselines: 'acceptBaselines' in window.$glimpse,
		})`)
			expect(apiShape).toEqual({
				hasEdit: true,
				hasResetEdit: true,
				hasPrompt: true,
				hasCopyPrompt: true,
				hasSaveEdit: false,
				hasAcceptBaseline: false,
				hasAcceptBaselines: false,
			})

			const probeUrl = `${origin}/secret-session-probe`
			const editedTsx = `
import { useEffect, useState } from 'react'
export default function Basic({ label = 'Sandbox Edited' }: { label?: string }) {
	const [count, setCount] = useState(0)
	const [probe, setProbe] = useState('pending')
	useEffect(() => {
		const originVal = String(window.origin)
		let parentDoc = 'leaked'
		try { void window.parent.document.title } catch (e) { parentDoc = e && e.name ? e.name : 'blocked' }
		let cookieVal = 'leaked'
		try { void document.cookie } catch (e) { cookieVal = e && e.name ? e.name : 'blocked' }
		let beaconVal = 'sent'
		try { if (!navigator.sendBeacon(${JSON.stringify(`${probeUrl}?beacon=1`)}, 'x')) beaconVal = 'blocked' } catch { beaconVal = 'blocked' }
		try {
			const xhr = new XMLHttpRequest()
			xhr.open('GET', ${JSON.stringify(`${probeUrl}?xhr=1`)})
			xhr.send()
		} catch {}
		fetch(${JSON.stringify(`${probeUrl}?fetch=1`)}).then(
			() => setProbe('origin=' + originVal + '|parent=' + parentDoc + '|cookie=' + cookieVal + '|fetch=leaked|beacon=' + beaconVal),
			() => setProbe('origin=' + originVal + '|parent=' + parentDoc + '|cookie=' + cookieVal + '|fetch=blocked|beacon=' + beaconVal),
		)
	}, [])
	return (
		<div>
			<button type="button" className="sandbox-badge" onClick={() => setCount(c => c + 1)}>
				{label} {count}
			</button>
			<img src={${JSON.stringify(`${probeUrl}?img=1`)}} alt="" />
			<output data-probe="">{probe}</output>
		</div>
	)
}
`
			const editResult = await evalAsync(
				`window.$glimpse.edit(${JSON.stringify(editedTsx)}, { example: ${JSON.stringify(BUTTON)}, css: '.sandbox-badge { color: rgb(220, 20, 60); }' })`,
			)
			expect(editResult).toMatchObject({
				example: BUTTON,
				framework: 'react',
			})

			// Verify lazy fetch happened only after edit
			expect(requestedPaths).toContain('/glimpse-playground.json')
			expect(requestedPaths).toContain('/shell/shell-playground.js')

			// Verify iframe sandbox attributes (NO allow-same-origin, allow-top-navigation, allow-popups, allow-modals)
			const frameAttrs = await evalAsync(`(() => {
			const frame = document.querySelector('[data-example="${BUTTON}"] iframe')
			return frame ? {
				sandbox: frame.getAttribute('sandbox'),
				referrerpolicy: frame.getAttribute('referrerpolicy'),
				hasSrc: frame.hasAttribute('src'),
				hasSrcdoc: frame.hasAttribute('srcdoc'),
			} : null
		})()`)
			expect(frameAttrs).toEqual({
				sandbox: 'allow-scripts',
				referrerpolicy: 'no-referrer',
				hasSrc: false,
				hasSrcdoc: true,
			})

			// Wait for useEffect security probe inside sandbox to settle and inspect via previewHtml
			const probeHtml = await evalAsync(`(async () => {
			const deadline = Date.now() + 10000
			while (Date.now() < deadline) {
				const snap = await window.$glimpse.previewHtml(${JSON.stringify(BUTTON)})
				if (snap.html.includes('fetch=blocked') || snap.html.includes('fetch=leaked')) return snap
				await new Promise(r => setTimeout(r, 50))
			}
			return window.$glimpse.previewHtml(${JSON.stringify(BUTTON)})
		})()`)
			expect(probeHtml).toMatchObject({ example: BUTTON, framework: 'react' })
			const htmlText = readStringField(probeHtml, 'html')
			expect(htmlText).toContain('Sandbox Edited 0')
			expect(htmlText).toContain('origin=null')
			expect(htmlText).toContain('parent=SecurityError')
			expect(htmlText).toContain('cookie=SecurityError')
			expect(htmlText).toContain('fetch=blocked')

			// Server MUST have received ZERO exfiltration requests from sandbox
			expect(probeRequests).toEqual([])

			// Props update works live inside the sandbox
			const updatedProps = await evalAsync(`window.$glimpse.props({ label: 'Prop Updated' })`)
			expect(updatedProps).toMatchObject({ label: 'Prop Updated' })
			const afterPropsSnap = await evalAsync(
				`window.$glimpse.previewHtml(${JSON.stringify(BUTTON)})`,
			)
			expect(readStringField(afterPropsSnap, 'html')).toContain('Prop Updated 0')

			// Accessibility audit (axe-core) works inside the sandbox
			const a11yReport = await evalAsync(`window.$glimpse.a11y(${JSON.stringify(BUTTON)})`)
			expect(a11yReport).toMatchObject({ available: true, error: null })
			expect(readNumberField(a11yReport, 'passes')).toBeGreaterThan(0)

			// Alt+. exits an opaque sandboxed iframe (sandbox="allow-scripts", MessagePort bridge) straight to nav
			const sandboxTargets = await listSrcdocTargets(cdp)
			expect(sandboxTargets).toHaveLength(1)
			await evalAsync(`document.querySelector('[data-example="${BUTTON}"] iframe')?.focus()`)
			await focusAndExitSrcdocTarget(cdp, requireTargetId(sandboxTargets[0]))
			const exitedSandbox = await evalAsync(`(async () => {
				const expected = document.querySelector('.nav-scroll [aria-current="page"]')
				for (let i = 0; i < 40; i++) {
					if (document.activeElement === expected) {
						const rect = expected.getBoundingClientRect()
						return { focused: true, inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight }
					}
					await new Promise(resolve => setTimeout(resolve, 25))
				}
				return { focused: false, active: document.activeElement?.className ?? null }
			})()`)
			expect(exitedSandbox).toEqual({ focused: true, inViewport: true })

			// Diff -> Live edits UI works with Split/Swipe/Overlay, Copy prompt, Reset, and ZERO Save/Accept buttons
			const diffCheck = await evalAsync(`(async () => {
			const waitForDom = (predicate, label, timeoutMs = 5000) =>
				new Promise((resolve, reject) => {
					const immediate = predicate()
					if (immediate) return resolve(immediate)
					const observer = new MutationObserver(() => {
						const value = predicate()
						if (!value) return
						clearTimeout(timer)
						observer.disconnect()
						resolve(value)
					})
					const timer = setTimeout(() => {
						observer.disconnect()
						reject(new Error('Timed out waiting for ' + label))
					}, timeoutMs)
					observer.observe(document.body, { childList: true, subtree: true, attributes: true })
				})
			document.querySelector('[data-example="${BUTTON}"] button[aria-pressed]')?.click()
			const diffTab = await waitForDom(() => {
				const app = document.querySelector('.app')
				if (!app || app.getAttribute('data-drawer') === 'closed') return null
				return document.querySelector('ui-tabs-tab[value="diff"] button')
			}, 'diff tab in open drawer')
			diffTab.click()
			await waitForDom(() => {
				if (document.querySelector('.app')?.getAttribute('data-drawer') !== 'diff') return null
				const liveStage = document.querySelector('[data-live-diff]')
				const afterFrame = document.querySelector('.diff-live-after iframe')
				const modeItems = document.querySelectorAll(
					'ui-segmented-control[aria-label="Live diff mode"] ui-segmented-control-item',
				)
				return liveStage && afterFrame && modeItems.length > 0 ? true : null
			}, 'live diff stage')
			const saveBtn = document.querySelector('[data-playground-save]')
			const acceptBtn = document.querySelector('[data-accept-baseline]')
			const resetBtn = document.querySelector('[data-playground-reset]')
			const copyBtn = document.querySelector('[data-playground-copy-prompt]')
			const liveStage = document.querySelector('[data-live-diff]')
			const afterFrame = document.querySelector('.diff-live-after iframe')
			const modeItems = [...document.querySelectorAll('ui-segmented-control[aria-label="Live diff mode"] ui-segmented-control-item')].map(el => el.textContent?.trim())
			return {
				hasSave: saveBtn !== null,
				hasAccept: acceptBtn !== null,
				hasReset: resetBtn !== null,
				hasCopy: copyBtn !== null,
				hasLiveStage: liveStage !== null,
				afterSandbox: afterFrame?.getAttribute('sandbox') ?? null,
				afterReferrer: afterFrame?.getAttribute('referrerpolicy') ?? null,
				modeItems,
			}
		})()`)
			expect(diffCheck).toEqual({
				hasSave: false,
				hasAccept: false,
				hasReset: true,
				hasCopy: true,
				hasLiveStage: true,
				afterSandbox: 'allow-scripts',
				afterReferrer: 'no-referrer',
				modeItems: ['Split', 'Swipe', 'Overlay'],
			})

			// Alt+. exits a Live Diff opaque sandbox iframe back to the diff header
			await cdp.send(
				'Emulation.setDeviceMetricsOverride',
				{ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
				{ sessionId: sid },
			)
			await evalAsync(`(() => {
				document
					.querySelector('ui-segmented-control[aria-label="Live diff mode"] ui-segmented-control-item[value="side"] button')
					?.click()
				document.querySelector('.diff-live-after iframe')?.focus()
			})()`)
			const liveDiffTargets = (await listSrcdocTargets(cdp)).filter(
				id => !sandboxTargets.includes(id),
			)
			expect(liveDiffTargets).toHaveLength(1)
			await focusAndExitSrcdocTarget(cdp, requireTargetId(liveDiffTargets[0]))
			const exitedLiveDiff = await evalAsync(`(async () => {
				const header = document.querySelector('.diff-view .diff-header')
				for (let i = 0; i < 40; i++) {
					if (header?.contains(document.activeElement)) return true
					await new Promise(resolve => setTimeout(resolve, 25))
				}
				return document.activeElement?.className ?? null
			})()`)
			await cdp.send('Emulation.clearDeviceMetricsOverride', {}, { sessionId: sid })
			expect(exitedLiveDiff).toBe(true)

			// HTML variant static sandbox edit works
			const htmlEdit = await evalAsync(
				`window.$glimpse.edit('<div role="status">Static HTML Sandbox</div>', { example: 'docs-button--banner' })`,
			)
			expect(htmlEdit).toMatchObject({ example: 'docs-button--banner', framework: 'html' })
			const htmlSnap = await evalAsync(`window.$glimpse.previewHtml('docs-button--banner')`)
			expect(readStringField(htmlSnap, 'html')).toContain('Static HTML Sandbox')

			// Reset restores original preview and non-sandbox iframe
			await evalAsync(`window.$glimpse.resetEdit(${JSON.stringify(BUTTON)})`)
			const afterReset = await evalAsync(`(async () => {
			const src = await window.$glimpse.source(${JSON.stringify(BUTTON)})
			const frame = document.querySelector('[data-example="${BUTTON}"] iframe')
			return {
				modified: src.modified,
				hasSandbox: frame?.hasAttribute('sandbox') ?? null,
				hasSrc: frame?.hasAttribute('src') ?? null,
			}
		})()`)
			expect(afterReset).toEqual({
				modified: false,
				hasSandbox: false,
				hasSrc: true,
			})

			// Re-confirm ZERO exfiltration requests throughout the entire session
			expect(probeRequests).toEqual([])
		},
		90_000,
	)

	// Kept sequential because spyCdpTraffic() instruments CdpClient.connect globally.
	it('resets harness window globals, listeners, and DOM between captures on a reused worker', async () => {
		const root = await createProject({
			'docs/alpha.glimpse.md': '# Alpha\n\n```glimpse\nsrc: ./examples/Alpha.tsx\n```\n',
			'docs/beta.glimpse.md': '# Beta\n\n```glimpse\nsrc: ./examples/Beta.tsx\n```\n',
			'docs/examples/Alpha.tsx': `import { useState } from 'react'
export default function Alpha() {
	const [status] = useState(() => {
		const host = window.parent as Window & { __leaked?: string }
		host.__leaked = 'dirty'
		host.addEventListener('glimpse-leak-probe', event => {
			const detail = (event as CustomEvent<{ hit: boolean }>).detail
			if (detail) detail.hit = true
		})
		const marker = host.document.createElement('div')
		marker.id = 'glimpse-leaked-node'
		host.document.body.append(marker)
		const probe = new CustomEvent('glimpse-leak-probe', { detail: { hit: false } })
		host.dispatchEvent(probe)
		const hasNode = host.document.getElementById('glimpse-leaked-node') !== null
		return \`alpha global=\${host.__leaked ?? 'none'} listener=\${probe.detail.hit ? 'hit' : 'none'} dom=\${hasNode ? 'present' : 'none'} history=\${host.history.length}\`
	})
	return <p>{status}</p>
}
`,
			'docs/examples/Beta.tsx': `import { useState } from 'react'
export default function Beta() {
	const [status] = useState(() => {
		const host = window.parent as Window & { __leaked?: string }
		const probe = new CustomEvent('glimpse-leak-probe', { detail: { hit: false } })
		host.dispatchEvent(probe)
		const hasNode = host.document.getElementById('glimpse-leaked-node') !== null
		return \`beta global=\${host.__leaked ?? 'none'} listener=\${probe.detail.hit ? 'hit' : 'none'} dom=\${hasNode ? 'present' : 'none'} history=\${host.history.length}\`
	})
	return <p>{status}</p>
}
`,
		})
		const traffic = spyCdpTraffic()
		try {
			const result = await snapshot(await loadConfig({ root }), { ...options, concurrency: 1 })
			const alpha = entryAt(result.snapshot.entries, 'docs-alpha--alpha', 'react')
			const beta = entryAt(result.snapshot.entries, 'docs-beta--beta', 'react')
			expect(alpha.behavior.text).toContain(
				'StaticText "alpha global=dirty listener=hit dom=present history=1"',
			)
			expect(beta.behavior.text).toContain(
				'StaticText "beta global=none listener=none dom=none history=1"',
			)
			expect(traffic.createdTargets).toHaveLength(1)
			expect(traffic.screenshotSessions).toHaveLength(8)
			expect(new Set(traffic.screenshotSessions).size).toBe(1)
			expect(traffic.historyResets).toBe(8)
		} finally {
			traffic.restore()
		}
	}, 90_000)
})
