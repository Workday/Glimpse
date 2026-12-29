import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import { PassThrough } from 'node:stream'
import { type TestContext, vi } from 'vitest'
import { type CdpParams, CdpClient } from '../src/cdp.js'
import { findChrome } from '../src/chrome.js'
import { runCli } from '../src/cli.js'
import { requestPathname, serveStatic } from '../src/static.js'
import { REACT_BUTTON } from './fixtures.js'

export const chrome = await findChrome(undefined)
if (chrome === null && process.env['GLIMPSE_REQUIRE_BROWSER'] === '1') {
	throw new Error('No Chrome or Chromium found for test:browser; install one or set GLIMPSE_CHROME')
}
export const browserOptions = { chrome: chrome?.path ?? '' }
export const BUTTON = 'docs-button--basic'

export function spyCdpTraffic() {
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

export function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

export interface Keyed {
	example: string
	framework: string
	environment: string
}

export const entryAt = <T extends Keyed>(entries: T[], example: string, framework: string) =>
	must(
		entries.find(
			e => e.example === example && e.framework === framework && e.environment === 'light-ltr',
		),
	)

export async function listen(
	server: Server,
	onFinished: TestContext['onTestFinished'],
): Promise<number> {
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

export const pressedSource = (color: string) =>
	REACT_BUTTON.replace(
		'<button className',
		`<button style={{background: count ? '${color}' : 'white'}} className`,
	)

export const transformConfig = (label: string) =>
	`export default { plugins: [{ name: 'replace-label', transform(code) { return code.replaceAll('__LABEL__', ${JSON.stringify(label)}) } }] }\n`

export const statefulComponent = (name: string) => `import { useRef } from 'react'
import { nextCounts } from './state'
export default function ${name}() {
	const counts = useRef(nextCounts()).current
	return <p>{\`${name} mount=\${counts.mounts} storage=\${counts.stored}\`}</p>
}
`

export const menuSource = (item: string) => `import { useState } from 'react'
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

export function onMismatchWarning(action: () => void): (message: string) => void {
	return message => {
		if (message.includes('baseline entries were captured with')) action()
	}
}

export function evalResultValue(reply: CdpParams): unknown {
	const inner = reply['result']
	if (typeof inner !== 'object' || inner === null) return undefined
	return Reflect.get(inner, 'value')
}

export function createDelayedCssServer(
	root: string,
	entryPath: string,
	cssPath: string,
	failCss = false,
) {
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

export function readMessage(value: unknown): string {
	return typeof value === 'object' && value !== null && 'message' in value
		? String(value.message)
		: ''
}

export function createSandboxTestServer(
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

export async function evalCdpAsync(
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

export function readStringField(value: unknown, key: string): string {
	if (typeof value === 'object' && value !== null && key in value) {
		const field: unknown = Reflect.get(value, key)
		if (typeof field === 'string') return field
	}
	return ''
}

export function readNumberField(value: unknown, key: string): number {
	if (typeof value === 'object' && value !== null && key in value) {
		const field: unknown = Reflect.get(value, key)
		if (typeof field === 'number') return field
	}
	return -1
}

export function createMcpCliHarness(cwd: string, chromePath: string) {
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

export function extractMcpToolNames(resp: unknown): string[] {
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

export function extractMcpCallJson(resp: unknown): unknown {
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

export function extractMcpToolAnnotation(resp: unknown, toolName: string, key: string): unknown {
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

export async function startStaticFixture(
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

export function countRebuilds(stderr: string): number {
	return (stderr.match(/dev: rebuilt/g) ?? []).length
}

export async function runSpawnedMcp(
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

export function requireTargetId(value: string | undefined): string {
	if (!value) throw new Error('Expected iframe targetId')
	return value
}

export async function sendAltPeriod(cdp: CdpClient, targetSessionId: string): Promise<void> {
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

export async function listSrcdocTargets(cdp: CdpClient): Promise<string[]> {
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

export async function focusAndExitSrcdocTarget(
	cdp: CdpClient,
	iframeTargetId: string,
): Promise<void> {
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
