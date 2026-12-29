import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { type TestContext, describe, expect, it, vi } from 'vitest'
import { A11Y_REPORT_FILE, audit, decodeAuditReport } from '../src/audit.js'
import { build } from '../src/build.js'
import { sha256 } from '../src/cache.js'
import { CAPTURE_VERSION, isWebp } from '../src/capture.js'
import { type CdpParams, CdpClient } from '../src/cdp.js'
import { findChrome, launchChrome } from '../src/chrome.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { DIFF_FILE, decodeDiffReport } from '../src/diff-report.js'
import { decodeSnapshot, diff, snapshot } from '../src/snapshot.js'
import { requestPathname, serveStatic } from '../src/static.js'
import { BUTTON_PROJECT, REACT_BUTTON } from './fixtures.js'
import { createProject, listStoredImages, referencedImages, writeProject } from './helpers.js'

const chrome = await findChrome(undefined)
if (chrome === null && process.env['GLIMPSE_REQUIRE_BROWSER'] === '1') {
	throw new Error('No Chrome or Chromium found for test:browser; install one or set GLIMPSE_CHROME')
}
const options = { chrome: chrome?.path ?? '' }
const BUTTON = 'docs-button--basic'

function spyCdpTraffic() {
	const createdTargets: string[] = []
	const screenshotSessions: (string | undefined)[] = []
	let historyResets = 0
	const origConnect = CdpClient.connect.bind(CdpClient)
	const spy = vi.spyOn(CdpClient, 'connect').mockImplementation(async (...args) => {
		const client = await origConnect(...args)
		const origSend = client.send.bind(client)
		vi.spyOn(client, 'send').mockImplementation(async (method, params, sendOptions) => {
			if (method === 'Page.resetNavigationHistory') historyResets += 1
			if (method === 'Page.captureScreenshot') screenshotSessions.push(sendOptions?.sessionId)
			const response = await origSend(method, params, sendOptions)
			if (method === 'Target.createTarget' && typeof response['targetId'] === 'string') {
				createdTargets.push(response['targetId'])
			}
			return response
		})
		return client
	})
	return {
		createdTargets,
		screenshotSessions,
		get historyResets() {
			return historyResets
		},
		restore: () => spy.mockRestore(),
	}
}

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

interface Keyed {
	example: string
	framework: string
	environment: string
}

const entryAt = <T extends Keyed>(entries: T[], example: string, framework: string) =>
	must(
		entries.find(
			e => e.example === example && e.framework === framework && e.environment === 'light-ltr',
		),
	)

async function listen(server: Server, onFinished: TestContext['onTestFinished']): Promise<number> {
	await new Promise<void>(resolve => {
		server.listen(0, '127.0.0.1', resolve)
	})
	onFinished(() => {
		server.closeAllConnections()
		return new Promise<void>(resolve => {
			server.close(() => resolve())
		})
	})
	const address = server.address()
	return typeof address === 'object' && address ? address.port : 0
}

const pressedSource = (color: string) =>
	REACT_BUTTON.replace(
		'<button className',
		`<button style={{background: count ? '${color}' : 'white'}} className`,
	)

const transformConfig = (label: string) =>
	`export default { plugins: [{ name: 'replace-label', transform(code) { return code.replaceAll('__LABEL__', ${JSON.stringify(label)}) } }] }\n`

const statefulComponent = (name: string) => `import { useRef } from 'react'
import { nextCounts } from './state'
export default function ${name}() {
	const counts = useRef(nextCounts()).current
	return <p>{\`${name} mount=\${counts.mounts} storage=\${counts.stored}\`}</p>
}
`

const menuSource = (item: string) => `import { useState } from 'react'
export default function Menu() {
	const [open, setOpen] = useState(false)
	return (
		<div>
			<button onClick={() => setOpen(v => !v)}>{open ? 'Close menu' : 'Open menu'}</button>
			{open && (
				<div role="menu">
					<button role="menuitem">${item}</button>
				</div>
			)}
		</div>
	)
}
`

function onMismatchWarning(action: () => void): (message: string) => void {
	return message => {
		if (message.includes('baseline entries were captured with')) action()
	}
}

function evalResultValue(reply: CdpParams): unknown {
	const inner = reply['result']
	if (typeof inner !== 'object' || inner === null) return undefined
	return Reflect.get(inner, 'value')
}

function createDelayedCssServer(root: string, entryPath: string, cssPath: string, failCss = false) {
	const { promise: entryRequested, resolve: onEntryRequested } = Promise.withResolvers<void>()
	const { promise: cssRequested, resolve: onCssRequested } = Promise.withResolvers<void>()
	const { promise: releaseCss, resolve: allowCss } = Promise.withResolvers<void>()
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const pathname = requestPathname(req)
		if (pathname === entryPath) onEntryRequested()
		if (pathname === cssPath) {
			onCssRequested()
			void releaseCss.then(() => {
				if (failCss) {
					res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
					res.end('Not found')
					return undefined
				}
				void serveStatic(req, res, root, pathname)
				return undefined
			})
			return
		}
		void serveStatic(req, res, root, pathname ?? '/')
	})
	return { server, entryRequested, cssRequested, allowCss }
}

function readMessage(value: unknown): string {
	return typeof value === 'object' && value !== null && 'message' in value
		? String(value.message)
		: ''
}

function createSandboxTestServer(
	outDir: string,
	requestedPaths: string[],
	probeRequests: string[],
): Server {
	return createServer((req: IncomingMessage, res: ServerResponse) => {
		const pathname = requestPathname(req) ?? '/'
		requestedPaths.push(pathname)
		if (pathname.startsWith('/secret-session-probe')) {
			probeRequests.push(req.url ?? pathname)
			res.writeHead(200, { 'Content-Type': 'text/plain' })
			res.end('LEAKED')
			return
		}
		const extraHeaders =
			pathname === '/docs/docs-button.html'
				? { 'Set-Cookie': 'ghe_session=top-secret-session; Path=/' }
				: undefined
		void serveStatic(req, res, outDir, pathname, extraHeaders)
	})
}

async function evalCdpAsync(
	cdp: CdpClient,
	sessionId: string,
	expression: string,
): Promise<unknown> {
	const reply = await cdp.send(
		'Runtime.evaluate',
		{ expression, awaitPromise: true, returnByValue: true },
		{ sessionId },
	)
	if (reply['exceptionDetails']) {
		throw new Error(`Browser eval failed: ${JSON.stringify(reply['exceptionDetails'])}`)
	}
	return evalResultValue(reply)
}

function readStringField(value: unknown, key: string): string {
	if (typeof value === 'object' && value !== null && key in value) {
		const field: unknown = Reflect.get(value, key)
		if (typeof field === 'string') return field
	}
	return ''
}

function readNumberField(value: unknown, key: string): number {
	if (typeof value === 'object' && value !== null && key in value) {
		const field: unknown = Reflect.get(value, key)
		if (typeof field === 'number') return field
	}
	return -1
}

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
			const result = await snapshot(await loadConfig({ root }), { ...options, concurrency: 4 })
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

	// Kept sequential because spyCdpTraffic() instruments CdpClient.connect globally.
	it('runs snapshot --audit and diff --audit in a single Chrome pass and reuses unchanged audit entries incrementally', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const baselineAuditPath = path.join(root, '.glimpse-snapshots', A11Y_REPORT_FILE)

		// 1. Cold snapshot --audit: captures AND audits all 8 targets (16 frames) in one Chrome pass.
		const snapTraffic = spyCdpTraffic()
		let snapResult
		try {
			snapResult = await snapshot(config, { ...options, audit: true, concurrency: 2 })
		} finally {
			snapTraffic.restore()
		}
		expect(snapResult).toMatchObject({
			published: true,
			entries: 8,
			captured: 8,
			skipped: 0,
			audit: { file: baselineAuditPath, audited: 8, reused: 0 },
		})
		// 8 targets × (1 initial + 1 Pressed state) = 16 mounts total (NOT 32).
		expect(snapTraffic.historyResets).toBe(16)
		const baselineAudit = must(
			decodeAuditReport(JSON.parse(await readFile(baselineAuditPath, 'utf8'))),
		)
		expect(baselineAudit.captureVersion).toBe(CAPTURE_VERSION)
		expect(baselineAudit.axeVersion).toBeTruthy()
		expect(baselineAudit.summary.errors).toBe(0)
		expect(baselineAudit.entries).toHaveLength(16)
		expect(baselineAudit.entries.every(e => Boolean(e.manifestHash))).toBe(true)

		// 2. 0-diff incremental audit & diff --audit: ZERO Chrome launches!
		const cachedTraffic = spyCdpTraffic()
		try {
			const reusedAudit = await audit(config, {
				...options,
				baseline: '.glimpse-snapshots',
				skipBuild: true,
			})
			expect(reusedAudit).toMatchObject({ audited: 0, reused: 8 })
			expect(reusedAudit.report.entries).toHaveLength(16)

			const reusedDiff = await diff(config, {
				...options,
				audit: true,
				skipBuild: true,
			})
			expect(reusedDiff).toMatchObject({
				captured: 0,
				skipped: 8,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
				audit: {
					file: path.join(config.outDir, A11Y_REPORT_FILE),
					audited: 0,
					reused: 8,
				},
			})
			expect(cachedTraffic.createdTargets).toHaveLength(0)
			expect(cachedTraffic.historyResets).toBe(0)
		} finally {
			cachedTraffic.restore()
		}

		// 3. Cold-start diff --audit when visual baseline exists without glimpse-a11y.json:
		//    skips all 8 visual captures and runs standalone audit ONLY for missing audit entries.
		await rm(baselineAuditPath)
		const coldAuditTraffic = spyCdpTraffic()
		try {
			const coldDiff = await diff(config, {
				...options,
				audit: true,
				skipBuild: true,
				concurrency: 2,
			})
			expect(coldDiff).toMatchObject({
				captured: 0,
				skipped: 8,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
				audit: { audited: 8, reused: 0 },
			})
			expect(coldAuditTraffic.screenshotSessions).toHaveLength(0)
			expect(coldAuditTraffic.historyResets).toBe(16)
		} finally {
			coldAuditTraffic.restore()
		}
		// Restore baseline audit file for the partial-change test below.
		await writeFile(baselineAuditPath, JSON.stringify(baselineAudit, null, '\t'))

		// 4. Edit 1 of 2 variants (4 of 8 targets) introducing a real critical button-name violation.
		await writeProject(root, {
			'docs/examples/Basic.tsx': REACT_BUTTON.replace(
				'</button>',
				'</button>\n\t\t<button type="button" />',
			)
				.replace('<button', '<>\n\t\t<button')
				.replace(
					'</button>\n\t\t<button type="button" />',
					'</button>\n\t\t<button type="button" />\n\t</>',
				),
		})
		const changedTraffic = spyCdpTraffic()
		let changedDiff
		try {
			changedDiff = await diff(config, { ...options, audit: true, concurrency: 2 })
		} finally {
			changedTraffic.restore()
		}
		expect(changedDiff).toMatchObject({
			captured: 4,
			skipped: 4,
			counts: { changed: 4, added: 0, removed: 0, unchanged: 4 },
			audit: {
				file: path.join(config.outDir, A11Y_REPORT_FILE),
				audited: 4,
				reused: 4,
			},
		})
		// Only 4 changed targets × 2 frames = 8 mounts total (NOT 16).
		expect(changedTraffic.historyResets).toBe(8)
		const emittedAudit = must(
			decodeAuditReport(
				JSON.parse(await readFile(path.join(config.outDir, A11Y_REPORT_FILE), 'utf8')),
			),
		)
		expect(emittedAudit.entries).toHaveLength(16)
		expect(emittedAudit.summary.errors).toBe(0)
		expect(emittedAudit.summary.byImpact.critical).toBeGreaterThan(0)
		expect(
			emittedAudit.entries
				.filter(e => e.framework === 'react')
				.flatMap(e => must(e.report).violations.map(v => v.id)),
		).toContain('button-name')

		// CLI diff --audit --fail-on critical exits 1 on the detected violation.
		const cliCode = await runCli(
			['diff', '--no-build', '--audit', '--fail-on', 'critical', '--chrome', options.chrome],
			{
				cwd: root,
				stdout: () => {},
				stderr: () => {},
			},
		)
		expect(cliCode).toBe(1)

		// 5. Incremental standalone audit --baseline re-audits ONLY the 4 changed targets.
		const incAuditTraffic = spyCdpTraffic()
		try {
			const incAudit = await audit(config, {
				...options,
				baseline: '.glimpse-snapshots',
				skipBuild: true,
				concurrency: 2,
			})
			expect(incAudit).toMatchObject({ audited: 4, reused: 4 })
			expect(incAuditTraffic.historyResets).toBe(8)
		} finally {
			incAuditTraffic.restore()
		}
	}, 120_000)

	it('drives live components end-to-end over stdio via glimpse mcp including navigation, batch, dialogs, and glimpse_inspect_element', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/AlertButton.tsx': `export default function AlertButton() {
	return <button onClick={() => { alert('hi') }}>Trigger Alert</button>
}
`,
			'docs/alert.glimpse.md': `---
title: Alert
---

# Alert

\`\`\`glimpse
src: ./examples/AlertButton
title: Alert
states:
  Trigger:
    - click: 'Trigger Alert'
\`\`\`
`,
		})
		const harness = createMcpCliHarness(root, options.chrome)

		try {
			harness.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2025-03-26', capabilities: {} },
			})
			const initResp = await harness.nextResponse(1)
			expect(initResp).toMatchObject({
				id: 1,
				result: { serverInfo: { name: 'glimpse' } },
			})

			harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
			harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
			const toolsResp = await harness.nextResponse(2)
			const toolNames = extractMcpToolNames(toolsResp)
			expect(toolNames).toContain('glimpse_list_components')
			expect(toolNames).toContain('glimpse_inspect_element')
			expect(extractMcpToolAnnotation(toolsResp, 'glimpse_edit_example', 'destructiveHint')).toBe(
				false,
			)
			expect(
				extractMcpToolAnnotation(toolsResp, 'glimpse_accept_baseline', 'destructiveHint'),
			).toBe(true)

			// Batch across page navigation: open wc variant + inspect element in one call!
			harness.send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'glimpse_batch',
					arguments: {
						steps: [
							{
								tool: 'glimpse_open_example',
								args: { example: BUTTON, framework: 'wc' },
							},
							{
								tool: 'glimpse_inspect_element',
								args: {
									example: BUTTON,
									selector: 'glimpse-button',
									styles: ['backgroundColor', 'display'],
								},
							},
						],
					},
				},
			})
			const batchResp = await harness.nextResponse(3)
			expect(batchResp).toMatchObject({ id: 3, result: { isError: false } })
			expect(extractMcpCallJson(batchResp)).toMatchObject({
				ok: true,
				completed: 2,
				total: 2,
				results: [
					{
						index: 0,
						tool: 'glimpse_open_example',
						ok: true,
						result: { example: BUTTON, navigating: false, navigated: true },
					},
					{
						index: 1,
						tool: 'glimpse_inspect_element',
						ok: true,
						result: {
							example: BUTTON,
							framework: 'wc',
							env: { theme: 'light', dir: 'ltr' },
							selector: 'glimpse-button',
							found: true,
							tag: 'glimpse-button',
						},
					},
				],
			})

			// Open Alert example and trigger alert('hi') — must auto-accept without wedging Chrome!
			harness.send({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: { name: 'glimpse_open_example', arguments: { example: 'docs-alert--alert' } },
			})
			expect(await harness.nextResponse(4)).toMatchObject({
				id: 4,
				result: { isError: false },
			})
			harness.send({
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: {
					name: 'glimpse_run_state',
					arguments: { example: 'docs-alert--alert', state: 'Trigger' },
				},
			})
			const alertResp = await harness.nextResponse(5)
			expect(alertResp).toMatchObject({ id: 5, result: { isError: false } })
		} finally {
			expect(await harness.stop()).toBe(0)
		}
	}, 90_000)

	it('shuts down cleanly on SIGTERM with stdin open and on --url with stdin EOF without exit 13', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		await build(config)
		const cliBin = path.resolve(process.cwd(), 'dist/cli.js')

		// 1. --url + stdin EOF exits cleanly with code 0 (never exit 13)
		const staticServer = await startStaticFixture(config.outDir)
		try {
			const eofResult = await runSpawnedMcp(
				cliBin,
				['mcp', '--url', staticServer.url, '--chrome', options.chrome],
				root,
				{
					mode: 'eof',
				},
			)
			expect(eofResult.code).toBe(0)
			expect(eofResult.stderr).not.toContain('Unsettled top-level await')
		} finally {
			await staticServer.close()
		}

		// 2. SIGTERM while stdin stays open exits cleanly without hanging
		const sigtermResult = await runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], root, {
			mode: 'sigterm',
		})
		expect([0, 130]).toContain(sigtermResult.code)

		// 3. Failed session setup (--url unreachable) + EOF returns a JSON-RPC error and exits 0 (never exit 13)
		const badUrlResult = await runSpawnedMcp(
			cliBin,
			['mcp', '--url', 'http://127.0.0.1:9/', '--chrome', options.chrome],
			root,
			{ mode: 'immediate-eof' },
		)
		expect(badUrlResult.code).toBe(0)
		expect(badUrlResult.stderr).not.toContain('Unsettled top-level await')
		expect(badUrlResult.stdout).toContain('"error"')

		// 4. Isolated cache dirs + config file + two concurrent MCP servers produce no rebuild loop
		const cfgRoot = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs':
				"const c = {}; c.self = c; console.log('boot', c); export default { title: 'Cfg' }\n",
		})
		const [srvA, srvB] = await Promise.all([
			runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], cfgRoot, {
				mode: 'edit-and-settle',
				editFile: path.join(cfgRoot, 'docs/examples/Basic.tsx'),
				editContent: REACT_BUTTON.replace("label = 'Press me'", "label = 'Updated'"),
			}),
			runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], cfgRoot, {
				mode: 'wait-and-eof',
			}),
		])
		expect(srvA.code).toBe(0)
		expect(srvB.code).toBe(0)
		expect(countRebuilds(srvA.stderr)).toBeGreaterThanOrEqual(1)
		expect(countRebuilds(srvA.stderr)).toBeLessThanOrEqual(3)
		expect(countRebuilds(srvB.stderr)).toBeLessThanOrEqual(3)
	}, 90_000)
})

function createMcpCliHarness(cwd: string, chromePath: string) {
	const stdin = new PassThrough()
	const lines: string[] = []
	let partial = ''
	const waiters: (() => void)[] = []
	const controller = new AbortController()
	const cliPromise = runCli(['mcp', '--chrome', chromePath], {
		cwd,
		stdin,
		signal: controller.signal,
		stdout: text => {
			partial += text
			let idx = partial.indexOf('\n')
			while (idx !== -1) {
				const line = partial.slice(0, idx).trim()
				partial = partial.slice(idx + 1)
				if (line) lines.push(line)
				idx = partial.indexOf('\n')
			}
			for (const w of waiters) w()
		},
		stderr: () => {},
	})
	return {
		send(payload: Record<string, unknown>) {
			stdin.write(`${JSON.stringify(payload)}\n`)
		},
		async nextResponse(count: number): Promise<unknown> {
			await new Promise<void>((resolve, reject) => {
				if (lines.length >= count) {
					resolve()
					return
				}
				const timer = setTimeout(
					() =>
						reject(new Error(`Timed out waiting for ${count} MCP responses (got ${lines.length})`)),
					45_000,
				)
				waiters.push(() => {
					if (lines.length >= count) {
						clearTimeout(timer)
						resolve()
					}
				})
			})
			return JSON.parse(must(lines[count - 1])) as unknown
		},
		async stop(): Promise<number> {
			stdin.end()
			controller.abort()
			return cliPromise
		},
	}
}

function extractMcpToolNames(resp: unknown): string[] {
	if (typeof resp !== 'object' || resp === null || !('result' in resp)) return []
	const res = resp.result
	if (typeof res !== 'object' || res === null || !('tools' in res) || !Array.isArray(res.tools))
		return []
	const names: string[] = []
	for (const raw of res.tools) {
		const item: unknown = raw
		if (
			typeof item === 'object' &&
			item !== null &&
			'name' in item &&
			typeof item.name === 'string'
		)
			names.push(item.name)
	}
	return names
}

function extractMcpCallJson(resp: unknown): unknown {
	if (typeof resp !== 'object' || resp === null || !('result' in resp)) return null
	const res = resp.result
	if (typeof res !== 'object' || res === null || !('content' in res) || !Array.isArray(res.content))
		return null
	const first: unknown = res.content[0]
	if (
		typeof first !== 'object' ||
		first === null ||
		!('text' in first) ||
		typeof first.text !== 'string'
	)
		return null
	return JSON.parse(first.text) as unknown
}

function extractMcpToolAnnotation(resp: unknown, toolName: string, key: string): unknown {
	if (typeof resp !== 'object' || resp === null || !('result' in resp)) return undefined
	const res = resp.result
	if (typeof res !== 'object' || res === null || !('tools' in res) || !Array.isArray(res.tools))
		return undefined
	for (const raw of res.tools) {
		const item: unknown = raw
		if (
			typeof item === 'object' &&
			item !== null &&
			'name' in item &&
			item.name === toolName &&
			'annotations' in item &&
			typeof item.annotations === 'object' &&
			item.annotations !== null &&
			key in item.annotations
		) {
			return Reflect.get(item.annotations, key)
		}
	}
	return undefined
}

async function startStaticFixture(
	rootDir: string,
): Promise<{ url: string; close(): Promise<void> }> {
	const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const pathname = requestPathname(req)
		if (pathname === null) {
			res.writeHead(400)
			res.end()
			return
		}
		void serveStatic(req, res, rootDir, pathname)
	})
	await new Promise<void>(resolve => {
		srv.listen(0, '127.0.0.1', () => resolve())
	})
	const addr = srv.address()
	if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
	return {
		url: `http://127.0.0.1:${addr.port}/`,
		close: () =>
			new Promise<void>(resolve => {
				srv.close(() => resolve())
			}),
	}
}

function countRebuilds(stderr: string): number {
	return (stderr.match(/dev: rebuilt/g) ?? []).length
}

async function runSpawnedMcp(
	cliBin: string,
	args: string[],
	cwd: string,
	opts: {
		mode: 'eof' | 'sigterm' | 'immediate-eof' | 'edit-and-settle' | 'wait-and-eof'
		editFile?: string
		editContent?: string
	},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [cliBin, ...args], {
			cwd,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		let stdout = ''
		let stderr = ''
		let triggered = false
		const timer = setTimeout(() => {
			child.kill('SIGKILL')
			reject(new Error(`Spawned glimpse mcp (${opts.mode}) timed out\nstderr: ${stderr}`))
		}, 40_000)
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf8')
		})
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8')
			const lineCount = stdout.split('\n').filter(Boolean).length
			if (!triggered && lineCount >= 2) {
				triggered = true
				if (opts.mode === 'eof') child.stdin.end()
				else if (opts.mode === 'sigterm') child.kill('SIGTERM')
				else if (opts.mode === 'edit-and-settle') {
					void (async () => {
						if (opts.editFile && opts.editContent) await writeFile(opts.editFile, opts.editContent)
						setTimeout(() => child.stdin.end(), 1_500)
					})()
				} else if (opts.mode === 'wait-and-eof') {
					setTimeout(() => child.stdin.end(), 1_500)
				}
			}
		})
		child.on('error', error => {
			clearTimeout(timer)
			reject(error)
		})
		child.on('exit', code => {
			clearTimeout(timer)
			resolve({ code, stdout, stderr })
		})
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
		)
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
		if (opts.mode === 'immediate-eof') child.stdin.end()
	})
}

function requireTargetId(value: string | undefined): string {
	if (!value) throw new Error('Expected iframe targetId')
	return value
}

async function sendAltPeriod(cdp: CdpClient, targetSessionId: string): Promise<void> {
	await cdp.send(
		'Input.dispatchKeyEvent',
		{
			type: 'rawKeyDown',
			key: '.',
			code: 'Period',
			windowsVirtualKeyCode: 190,
			modifiers: 1,
		},
		{ sessionId: targetSessionId },
	)
	await cdp.send(
		'Input.dispatchKeyEvent',
		{
			type: 'keyUp',
			key: '.',
			code: 'Period',
			windowsVirtualKeyCode: 190,
			modifiers: 1,
		},
		{ sessionId: targetSessionId },
	)
}

async function listSrcdocTargets(cdp: CdpClient): Promise<string[]> {
	const raw = await cdp.send('Target.getTargets')
	const rawInfos: unknown = raw['targetInfos']
	if (!Array.isArray(rawInfos)) return []
	const ids: string[] = []
	for (const entry of rawInfos) {
		if (typeof entry !== 'object' || entry === null) continue
		const type: unknown = Reflect.get(entry, 'type')
		const url: unknown = Reflect.get(entry, 'url')
		const targetId: unknown = Reflect.get(entry, 'targetId')
		if (type === 'iframe' && url === 'about:srcdoc' && typeof targetId === 'string') {
			ids.push(targetId)
		}
	}
	return ids
}

async function focusAndExitSrcdocTarget(cdp: CdpClient, iframeTargetId: string): Promise<void> {
	const { sessionId: frameSession } = await cdp.send('Target.attachToTarget', {
		targetId: iframeTargetId,
		flatten: true,
	})
	const fSid = String(frameSession)
	try {
		await cdp.send('Runtime.enable', {}, { sessionId: fSid })
		await evalCdpAsync(
			cdp,
			fSid,
			`(async () => {
				for (let i = 0; i < 80; i++) {
					const btn = document.querySelector('button')
					if (btn) {
						btn.focus()
						return document.activeElement?.tagName ?? null
					}
					await new Promise(resolve => setTimeout(resolve, 25))
				}
				throw new Error('Timed out waiting for button inside sandbox iframe')
			})()`,
		)
		await sendAltPeriod(cdp, fSid)
	} finally {
		await cdp.send('Target.detachFromTarget', { sessionId: fSid })
	}
}
