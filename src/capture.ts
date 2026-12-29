import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import path from 'node:path'
import { normalizeBasePath } from './base-path.js'
import { MANIFEST_FILE, MAX_MANIFEST_BYTES, build } from './build.js'
import { sha256 } from './cache.js'
import { type CdpParams, CdpClient, CdpError } from './cdp.js'
import { CHROME_FLAGS, findChrome, launchChrome } from './chrome.js'
import type { ResolvedConfig } from './config.js'
import { MAX_BEHAVIOR_TEXT, compareImages, pixelDiff } from './diff-report.js'
import { GlimpseError, abortError, sanitizeMessage, throwIfAborted } from './errors.js'
import { isId } from './ids.js'
import { ENVIRONMENTS } from './manifest.js'
import { escapeHtml } from './markdown.js'
import {
	MAX_ASSET_BYTES,
	isWithin,
	readRegularFileInside,
	resolveInside,
	toPosix,
	writeFileAtomicInside,
} from './paths.js'
import { describeStep } from './runtime/interact.js'
import {
	type A11yReport,
	type CanvasMessage,
	type HostMessage,
	MAX_STATES_PER_EXAMPLE,
	MAX_STATE_NAME_LENGTH,
	MAX_STEP_TIMEOUT_MS,
	MIN_STEP_TIMEOUT_MS,
	type Step,
	decodeCanvasMessage,
	decodeSteps,
} from './runtime/protocol.js'
import { requestPathname, sendText, serveStatic } from './static.js'
import { GLIMPSE_VERSION } from './version.js'

export interface CaptureTarget {
	example: string
	framework: string
	environment: (typeof ENVIRONMENTS)[number]
	manifestHash: string
	states: { name: string; steps: Step[] | null }[]
}

export type StateCapture = { name: string } & (
	| { status: 'passed'; visual: Capture['visual'] }
	| { status: 'failed'; visual: Capture['visual'] | null }
)

export interface Capture {
	states?: StateCapture[]
	failed?: true
	visual: { hash: string; path: string }
	behavior: { hash: string; text: string }
}

interface BrowserOptions {
	siteDir: string
	basePath: string
	chrome?: string | undefined
	concurrency?: number | undefined
	signal?: AbortSignal | undefined
	log: (message: string) => void
}

export interface CaptureOptions extends BrowserOptions {
	store: string
	baseline?: {
		dir: string
		lookup: (target: CaptureTarget) => Capture | undefined
		threshold: number
	}
	audit?: boolean | undefined
	stepTimeoutMs?: number | undefined
}

export interface TargetAuditResult {
	example: string
	framework: string
	environment: string
	state: string | null
	manifestHash?: string
	report: A11yReport | null
	error: string | null
}

export interface AuditTargetsOptions extends BrowserOptions {
	includeStates?: boolean | undefined
}

export const DEFAULT_CONCURRENCY = 4
export const MAX_CONCURRENCY = 16
const HARNESS_PATH = '/__glimpse/capture'
const INITIAL_TIMEOUT_MS = 30_000
const STATE_TIMEOUT_MS = 30_000
const MOUNT_TIMEOUT_MS = 15_000
const RUN_TIMEOUT_MS = 20_000
const SETTLE_TIMEOUT_MS = 10_000
const CLOSE_TIMEOUT_MS = 2_000
const MAX_AX_NODES = 20_000
const MAX_AX_LINES = 2_000
const MAX_NAME = 200
const BOX_QUERY_CONCURRENCY = 8
const ATTEMPTS = 2
const TRUNCATED_LINE = '… truncated\n'

export const imagePath = (hash: string) => `img/${hash.slice(0, 2)}/${hash}.webp`

export function validateConcurrency(value: number | undefined, label = 'concurrency'): number {
	if (value === undefined) return DEFAULT_CONCURRENCY
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY)
		throw new GlimpseError(`Invalid ${label}: ${value}`)
	return value
}

export function validateStepTimeout(
	value: number | undefined,
	label = 'stepTimeoutMs',
): number | undefined {
	if (value === undefined) return undefined
	if (
		typeof value !== 'number' ||
		!Number.isInteger(value) ||
		value < MIN_STEP_TIMEOUT_MS ||
		value > MAX_STEP_TIMEOUT_MS
	) {
		throw new GlimpseError(
			`Invalid ${label}: ${value} (expected an integer between ${MIN_STEP_TIMEOUT_MS} and ${MAX_STEP_TIMEOUT_MS})`,
		)
	}
	return value
}

export const isWebp = (data: Buffer) =>
	data.length > 12 &&
	data.toString('latin1', 0, 4) === 'RIFF' &&
	data.toString('latin1', 8, 12) === 'WEBP'

export async function readVerifiedImage(
	root: string,
	rel: string,
	expectedHash: string,
): Promise<Buffer | null> {
	if (rel !== imagePath(expectedHash)) return null
	const data = await readRegularFileInside(root, path.join(root, rel), MAX_ASSET_BYTES)
	if (!data || data.length === 0 || !isWebp(data) || sha256(data) !== expectedHash) return null
	return data
}

export async function storeImage(
	dir: string,
	data: Buffer,
	signal?: AbortSignal,
): Promise<Capture['visual']> {
	const hash = sha256(data)
	const rel = imagePath(hash)
	const file = path.join(dir, rel)
	if (!(await readVerifiedImage(dir, rel, hash))) {
		await writeFileAtomicInside(dir, file, data, { signal })
	}
	return { hash, path: rel }
}

function remainingMs(deadline: number, label: string): number {
	const remaining = deadline - Date.now()
	if (remaining <= 0) throw new GlimpseError(`Capture deadline exceeded during ${label}`)
	return remaining
}

function determinism(): void {
	const fixed = Date.parse('2026-01-01T00:00:00.000Z')
	const NativeDate = Date
	function GlimpseDate(this: unknown, ...args: unknown[]): unknown {
		if (!new.target) return new NativeDate(fixed).toString()
		return args.length === 0 ? new NativeDate(fixed) : Reflect.construct(NativeDate, args)
	}
	GlimpseDate.prototype = NativeDate.prototype
	GlimpseDate.now = () => fixed
	GlimpseDate.parse = NativeDate.parse
	GlimpseDate.UTC = NativeDate.UTC
	Reflect.set(globalThis, 'Date', GlimpseDate)
	let state = 0
	const reset = () => {
		state = 0x9e3779b9
	}
	reset()
	Math.random = () => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	Object.defineProperty(globalThis, '__glimpseResetSeed', { value: reset })
}

// Bump the revision when changing capture or AX serialization semantics.
export const CAPTURE_VERSION = sha256(
	JSON.stringify([1, CHROME_FLAGS, process.platform, process.arch, determinism.toString()]),
)

interface HostCallResult {
	timedOut: boolean
	messages: unknown[]
}

function hostCall(
	messages: HostMessage[],
	answer: CanvasMessage['type'],
	id: string,
	timeoutMs: number,
	resetSeed: boolean,
): Promise<HostCallResult> {
	const target = document.querySelector('iframe')?.contentWindow
	if (!target) return Promise.reject(new Error('The capture canvas is missing'))
	if (resetSeed) {
		const reset: unknown = Reflect.get(target, '__glimpseResetSeed')
		if (typeof reset === 'function') Reflect.apply(reset, target, [])
	}
	return new Promise(resolve => {
		const seen: unknown[] = []
		const finish = (timedOut: boolean) => {
			clearTimeout(timer)
			removeEventListener('message', onMessage)
			resolve({ timedOut, messages: seen })
		}
		const timer = setTimeout(() => finish(true), timeoutMs)
		const onMessage = (event: MessageEvent) => {
			if (event.source !== target || event.origin !== location.origin) return
			const data: unknown = event.data
			if (typeof data !== 'object' || data === null) return
			const matches = Reflect.get(data, 'requestId') === id || Reflect.get(data, 'runId') === id
			if (!matches) return
			seen.push(data)
			const type: unknown = Reflect.get(data, 'type')
			if (type === answer || type === 'glimpse:error') finish(false)
		}
		addEventListener('message', onMessage)
		for (const message of messages) target.postMessage(message, location.origin)
	})
}

function settleCanvas(timeoutMs: number): Promise<void> {
	const frame = document.querySelector('iframe')
	const win = frame?.contentWindow
	const doc = frame?.contentDocument
	if (!win || !doc) return Promise.reject(new Error('The capture canvas is missing'))
	const budget = Math.max(1, Math.min(5_000, timeoutMs))
	const images: HTMLImageElement[] = []
	const roots: (Document | ShadowRoot)[] = [doc]
	const seen = new Set<Document | ShadowRoot>()
	while (roots.length > 0 && seen.size < 2_000) {
		const root = roots.pop()
		if (!root || seen.has(root)) continue
		seen.add(root)
		for (const img of root.querySelectorAll('img')) images.push(img)
		for (const el of root.querySelectorAll('*')) {
			if (el.shadowRoot && !seen.has(el.shadowRoot)) roots.push(el.shadowRoot)
		}
	}
	const waitImage = (img: HTMLImageElement): Promise<void> => {
		const decodeLoaded = () =>
			img.naturalWidth > 0 ? img.decode().catch(() => {}) : Promise.resolve()
		if (img.complete) return decodeLoaded()
		return new Promise(resolve => {
			const done = () => {
				win.clearTimeout(timer)
				img.removeEventListener('load', done)
				img.removeEventListener('error', done)
				void decodeLoaded().then(() => resolve())
			}
			const timer = win.setTimeout(done, budget)
			img.addEventListener('load', done, { once: true })
			img.addEventListener('error', done, { once: true })
		})
	}
	const stylesheets = [...doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(
		link => {
			if (link.sheet) return Promise.resolve()
			return new Promise<void>((resolve, reject) => {
				const cleanup = () => {
					win.clearTimeout(timer)
					link.removeEventListener('load', onLoad)
					link.removeEventListener('error', onError)
				}
				const onLoad = () => {
					cleanup()
					resolve()
				}
				const onError = () => {
					cleanup()
					reject(new Error(`Failed to load stylesheet "${link.href}"`))
				}
				const timer = win.setTimeout(() => {
					cleanup()
					reject(new Error(`Timed out after ${budget}ms loading stylesheet "${link.href}"`))
				}, budget)
				link.addEventListener('load', onLoad, { once: true })
				link.addEventListener('error', onError, { once: true })
			})
		},
	)
	return Promise.all([doc.fonts.ready, ...stylesheets, ...images.map(waitImage)]).then(
		() =>
			new Promise<void>(resolve => {
				win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()))
			}),
	)
}

const invoke = (fn: (...args: never[]) => unknown, args: unknown[]) =>
	`(${fn.toString()})(${args.map(a => (typeof a === 'function' ? a.toString() : JSON.stringify(a))).join(',')})`

const harnessHtml = (canvasUrl: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Glimpse capture</title>
<link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#fff}iframe{display:block;border:0;width:100vw;height:100vh}</style>
</head>
<body><iframe src="${escapeHtml(canvasUrl)}" title="Glimpse canvas"></iframe></body>
</html>
`

function clearSessionStorage(): void {
	try {
		sessionStorage.clear()
	} catch {}
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const axValue = (v: unknown): unknown => (isObject(v) ? v['value'] : undefined)

async function serveSite(siteDir: string, basePath: string) {
	const normalizedBase = normalizeBasePath(basePath)
	if (normalizedBase === null) {
		throw new GlimpseError(`Invalid base path: ${JSON.stringify(basePath)}`)
	}
	const siteRoot = path.resolve(siteDir)
	if ((await realpath(siteRoot).catch(() => null)) !== siteRoot) {
		throw new GlimpseError(`Refusing to serve ${siteDir}: not a real directory`)
	}
	const decodedBasePath = normalizedBase ? decodeURIComponent(normalizedBase) : ''
	const canvasUrl = `${normalizedBase || '/'}canvas.html`
	const harness = harnessHtml(canvasUrl)
	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (req.method !== 'GET' && req.method !== 'HEAD')
			return sendText(res, 405, 'Method not allowed')
		const pathname = requestPathname(req)
		if (pathname === null) return sendText(res, 400, 'Bad request')
		if (pathname === HARNESS_PATH) {
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
			})
			res.end(req.method === 'HEAD' ? undefined : harness)
			return
		}
		if (decodedBasePath && !pathname.startsWith(decodedBasePath)) {
			return sendText(res, 404, 'Not found')
		}
		const local = decodedBasePath ? `/${pathname.slice(decodedBasePath.length)}` : pathname
		return serveStatic(req, res, siteRoot, local)
	}
	const server = createServer((req, res) => {
		handle(req, res).catch(() => {
			if (!res.headersSent) sendText(res, 500, 'Internal error')
			else res.destroy()
		})
	})
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject)
			resolve()
		})
	})
	const address = server.address()
	if (address === null || typeof address === 'string') {
		server.close()
		throw new Error('Capture server has no TCP address')
	}
	const hostPort = `127.0.0.1:${address.port}`
	return {
		origin: `http://${hostPort}`,
		hostPort,
		close: () => {
			const closed = new Promise<void>(resolve => {
				server.close(() => resolve())
			})
			server.closeAllConnections()
			return closed
		},
	}
}

export interface CapturePage {
	call(method: string, params?: CdpParams, timeoutMs?: number): Promise<CdpParams>
	evaluate(fn: (...args: never[]) => unknown, args: unknown[], timeoutMs: number): Promise<unknown>
	frameId: string
	close(): Promise<void>
}

interface WorkerPage extends CapturePage {
	reset(deadline: number): Promise<void>
}

interface Context {
	cdp: CdpClient
	origin: string
	signal: AbortSignal
}

const allowedUrl = (url: string, origin: string) => {
	try {
		const parsed = new URL(url)
		return ['data:', 'blob:', 'about:'].includes(parsed.protocol) || parsed.origin === origin
	} catch {
		return false
	}
}

async function resolveCanvasFrameId(
	call: (method: string, params?: CdpParams, timeoutMs?: number) => Promise<CdpParams>,
	deadline: number,
): Promise<string> {
	const tree = await call('Page.getFrameTree', {}, remainingMs(deadline, 'frame tree'))
	const children = isObject(tree['frameTree']) ? tree['frameTree']['childFrames'] : undefined
	const child: unknown = Array.isArray(children) ? children[0] : undefined
	const frameId = text(isObject(child) && isObject(child['frame']) ? child['frame']['id'] : '')
	if (!frameId) throw new GlimpseError('The capture canvas frame did not load')
	return frameId
}

async function openPage({ cdp, origin, signal }: Context, deadline: number): Promise<WorkerPage> {
	const context = await cdp.send(
		'Target.createBrowserContext',
		{ disposeOnDetach: true },
		{ signal, timeoutMs: remainingMs(deadline, 'browser context') },
	)
	const browserContextId = text(context['browserContextId'])
	if (!browserContextId) throw new GlimpseError('Chrome did not return a browser context id')
	let targetId = ''
	const cleanupTarget = async () => {
		if (targetId) {
			try {
				await cdp.send('Target.closeTarget', { targetId }, { timeoutMs: 5_000 })
			} catch {}
		}
		try {
			await cdp.send('Target.disposeBrowserContext', { browserContextId }, { timeoutMs: 5_000 })
		} catch {}
	}
	let offEvents: (() => void) | undefined
	try {
		const created = await cdp.send(
			'Target.createTarget',
			{ url: 'about:blank', browserContextId },
			{ signal, timeoutMs: remainingMs(deadline, 'target creation') },
		)
		targetId = text(created['targetId'])
		const attached = await cdp.send(
			'Target.attachToTarget',
			{ targetId, flatten: true },
			{ signal, timeoutMs: remainingMs(deadline, 'target attach') },
		)
		const sessionId = text(attached['sessionId'])
		const sessions = new Set<string>([sessionId])
		const call = (method: string, params: CdpParams = {}, timeoutMs?: number) =>
			cdp.send(method, params, { sessionId, signal, ...(timeoutMs ? { timeoutMs } : {}) })
		offEvents = cdp.on(event => {
			if (event.sessionId === sessionId && event.method === 'Page.javascriptDialogOpening') {
				void cdp
					.send('Page.handleJavaScriptDialog', { accept: true }, { sessionId })
					.catch(() => {})
				return
			}
			if (event.sessionId === sessionId && event.method === 'Target.attachedToTarget') {
				const childSessionId = text(event.params['sessionId'])
				if (!childSessionId) return
				sessions.add(childSessionId)
				const waiting = event.params['waitingForDebugger'] === true
				void cdp
					.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, { sessionId: childSessionId })
					.catch(() => {})
					.finally(() => {
						if (waiting) {
							void cdp
								.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId })
								.catch(() => {})
						}
					})
				return
			}
			if (event.sessionId === sessionId && event.method === 'Target.detachedFromTarget') {
				const childSessionId = text(event.params['sessionId'])
				if (childSessionId) sessions.delete(childSessionId)
				return
			}
			if (
				event.sessionId === undefined ||
				!sessions.has(event.sessionId) ||
				event.method !== 'Fetch.requestPaused'
			) {
				return
			}
			const requestId = text(event.params['requestId'])
			const url = text(isObject(event.params['request']) ? event.params['request']['url'] : '')
			const reply = allowedUrl(url, origin)
				? cdp.send('Fetch.continueRequest', { requestId }, { sessionId: event.sessionId })
				: cdp.send(
						'Fetch.failRequest',
						{ requestId, errorReason: 'BlockedByClient' },
						{ sessionId: event.sessionId },
					)
			reply.catch(() => {})
		})
		const setupTimeout = remainingMs(deadline, 'page setup')
		await Promise.all([
			call('Page.enable', {}, setupTimeout),
			call(
				'Page.addScriptToEvaluateOnNewDocument',
				{ source: invoke(determinism, []) },
				setupTimeout,
			),
			call('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, setupTimeout),
			call(
				'Target.setAutoAttach',
				{
					autoAttach: true,
					waitForDebuggerOnStart: true,
					flatten: true,
				},
				setupTimeout,
			),
			call('Emulation.setFocusEmulationEnabled', { enabled: true }, setupTimeout),
		])
		const navigate = async (url: string, navDeadline: number, label: string): Promise<void> => {
			const navTimeout = remainingMs(navDeadline, label)
			const loaded = cdp.waitFor('Page.loadEventFired', {
				sessionId,
				signal,
				timeoutMs: navTimeout,
			})
			loaded.catch(() => {})
			const navigated = await call('Page.navigate', { url }, navTimeout)
			if (navigated['errorText']) {
				throw new GlimpseError(`Capture harness failed to load: ${text(navigated['errorText'])}`)
			}
			await loaded
		}
		await navigate(`${origin}${HARNESS_PATH}`, deadline, 'harness navigation')
		await call('Page.resetNavigationHistory', {}, remainingMs(deadline, 'history reset'))
		let currentFrameId = await resolveCanvasFrameId(call, deadline)
		const evaluate = async (
			fn: (...args: never[]) => unknown,
			args: unknown[],
			timeoutMs: number,
		) => {
			const result = await call(
				'Runtime.evaluate',
				{ expression: invoke(fn, args), awaitPromise: true, returnByValue: true },
				timeoutMs,
			)
			const details = result['exceptionDetails']
			if (isObject(details)) {
				const exception = details['exception']
				const description = isObject(exception) ? text(exception['description']) : ''
				throw new GlimpseError(
					sanitizeMessage(description || text(details['text']) || 'Evaluation failed'),
				)
			}
			return isObject(result['result']) ? result['result']['value'] : undefined
		}
		return {
			call,
			evaluate,
			get frameId() {
				return currentFrameId
			},
			set frameId(next: string) {
				currentFrameId = next
			},
			async reset(resetDeadline) {
				await navigate('about:blank', resetDeadline, 'canvas reset')
				const storageTimeout = remainingMs(resetDeadline, 'storage reset')
				await Promise.all([
					call('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }, storageTimeout),
					call('Network.clearBrowserCookies', {}, storageTimeout),
				])
				await navigate(`${origin}${HARNESS_PATH}`, resetDeadline, 'harness reload')
				await call('Page.resetNavigationHistory', {}, remainingMs(resetDeadline, 'history reset'))
				await evaluate(clearSessionStorage, [], remainingMs(resetDeadline, 'session storage reset'))
				currentFrameId = await resolveCanvasFrameId(call, resetDeadline)
			},
			async close() {
				offEvents?.()
				await cleanupTarget()
			},
		}
	} catch (error) {
		offEvents?.()
		await cleanupTarget()
		throw error
	}
}

function decodeHostResult(raw: unknown): { timedOut: boolean; messages: CanvasMessage[] } {
	if (!isObject(raw) || typeof raw['timedOut'] !== 'boolean' || !Array.isArray(raw['messages']))
		throw new GlimpseError('The canvas returned a malformed answer')
	const messages = raw['messages'].map(item => {
		const message = decodeCanvasMessage(item)
		if (!message) throw new GlimpseError('The canvas returned a malformed message')
		return message
	})
	return { timedOut: raw['timedOut'], messages }
}

export interface AxNode {
	role: string
	name: string
	fullName: string
	nameFromContents: boolean
	details: string[]
	focused: boolean
	ignored: boolean
	children: string[]
	backendId: number | undefined
}

const AX_PROPERTIES = new Set([
	'autocomplete',
	'busy',
	'checked',
	'disabled',
	'expanded',
	'focusable',
	'haspopup',
	'invalid',
	'level',
	'live',
	'modal',
	'multiline',
	'multiselectable',
	'orientation',
	'pressed',
	'readonly',
	'required',
	'selected',
	'valuemax',
	'valuemin',
	'valuetext',
])
const MEANINGFUL_FALSE = new Set(['checked', 'expanded', 'pressed', 'selected'])
const FLATTENED_ROLES = new Set(['generic', 'none', 'presentation'])
const NAME_FROM_CONTENT_ROLES = new Set([
	'button',
	'checkbox',
	'columnheader',
	'heading',
	'label',
	'link',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'option',
	'radio',
	'rowheader',
	'switch',
	'tab',
	'treeitem',
])

const compactSpace = (value: string) => value.replace(/\s+/g, ' ').trim()

const clip = (value: string) => {
	const compact = compactSpace(value)
	return compact.length > MAX_NAME ? `${compact.slice(0, MAX_NAME - 1)}…` : compact
}

function isNameFromContents(rawName: unknown): boolean {
	if (!isObject(rawName) || !Array.isArray(rawName['sources'])) return false
	let hasContents = false
	for (const source of rawName['sources']) {
		if (!isObject(source) || source['superseded'] === true || source['invalid'] === true) continue
		if (source['value'] === undefined) continue
		if (source['type'] === 'contents') hasContents = true
		else return false
	}
	return hasContents
}

function parseAxNode(raw: unknown): [string, AxNode] | null {
	if (!isObject(raw) || typeof raw['nodeId'] !== 'string') return null
	const details: string[] = []
	let focused = false
	for (const prop of Array.isArray(raw['properties']) ? raw['properties'] : []) {
		if (!isObject(prop) || typeof prop['name'] !== 'string') continue
		const value = axValue(prop['value'])
		if (prop['name'] === 'focused') focused = value === true
		if (!AX_PROPERTIES.has(prop['name'])) continue
		if (value === true || value === 'true') details.push(prop['name'])
		else if (value === false || value === 'false') {
			if (MEANINGFUL_FALSE.has(prop['name'])) details.push(`${prop['name']}=false`)
		} else if (typeof value === 'string' || typeof value === 'number')
			details.push(`${prop['name']}=${clip(String(value))}`)
	}
	const rawValue = axValue(raw['value'])
	const value =
		typeof rawValue === 'string' || typeof rawValue === 'number' ? clip(String(rawValue)) : ''
	if (value) details.push(`value=${JSON.stringify(value)}`)
	const description = clip(text(axValue(raw['description'])))
	if (description) details.push(`description=${JSON.stringify(description)}`)
	const backendId = raw['backendDOMNodeId']
	const fullName = compactSpace(text(axValue(raw['name'])))
	return [
		raw['nodeId'],
		{
			role: text(axValue(raw['role'])) || 'unknown',
			name: fullName.length > MAX_NAME ? `${fullName.slice(0, MAX_NAME - 1)}…` : fullName,
			fullName,
			nameFromContents: isNameFromContents(raw['name']),
			details: details.toSorted(),
			focused,
			ignored: raw['ignored'] === true,
			children: Array.isArray(raw['childIds'])
				? raw['childIds'].filter((c): c is string => typeof c === 'string')
				: [],
			backendId: typeof backendId === 'number' ? backendId : undefined,
		},
	]
}

export interface NormalizedAxTree {
	emitted: { depth: number; node: AxNode }[]
	focus: { index: number; node: AxNode } | undefined
	truncated: boolean
}

export function normalizeAxTree(rawNodes: readonly unknown[]): NormalizedAxTree {
	const byId = new Map<string, AxNode>()
	let root: string | undefined
	for (const raw of rawNodes.slice(0, MAX_AX_NODES)) {
		const parsed = parseAxNode(raw)
		if (!parsed) continue
		root ??= parsed[0]
		byId.set(...parsed)
	}
	const emitted: { depth: number; node: AxNode }[] = []
	let focus: { index: number; node: AxNode } | undefined
	let emittedCount = 0
	let truncated = false
	const visited = new Set<string>()
	const stack: { id: string; depth: number; suppressName: string | null }[] = root
		? [{ id: root, depth: 0, suppressName: null }]
		: []
	for (let item = stack.pop(); item; item = stack.pop()) {
		const { id, depth, suppressName } = item
		const node = byId.get(id)
		if (!node || visited.has(id)) continue
		visited.add(id)
		const suppressedText =
			node.role === 'StaticText' &&
			(!node.fullName || (suppressName !== null && node.fullName === suppressName))
		const hidden =
			node.ignored ||
			node.role === 'RootWebArea' ||
			node.role === 'InlineTextBox' ||
			(FLATTENED_ROLES.has(node.role) && !node.name && !node.focused && !node.details.length) ||
			suppressedText
		let currentIndex = 0
		if (!hidden) {
			emittedCount += 1
			currentIndex = emittedCount
			if (emitted.length >= MAX_AX_LINES) truncated = true
			else emitted.push({ depth, node })
		}
		if (node.focused && node.role !== 'RootWebArea') focus = { index: currentIndex, node }
		const nextDepth = hidden ? depth : depth + 1
		const nextSuppress = hidden
			? suppressName
			: NAME_FROM_CONTENT_ROLES.has(node.role) && node.nameFromContents && node.fullName !== ''
				? node.fullName
				: null
		for (const child of node.children.toReversed())
			stack.push({ id: child, depth: nextDepth, suppressName: nextSuppress })
	}
	return { emitted, focus, truncated }
}

const describeAxNode = (node: AxNode) =>
	[node.role, ...(node.name ? [JSON.stringify(node.name)] : []), ...node.details].join(' ')

export function formatAxLines(tree: NormalizedAxTree, boxes: readonly string[] = []): string[] {
	const focusText = tree.focus
		? `${tree.focus.index > 0 ? `#${tree.focus.index} ` : ''}${describeAxNode(tree.focus.node)}`
		: 'none'
	return [
		...tree.emitted.map(
			({ depth, node }, i) => `${'  '.repeat(depth)}${describeAxNode(node)}${boxes[i] ?? ''}`,
		),
		...(tree.truncated ? ['… truncated'] : []),
		`focus: ${focusText}`,
	]
}

async function mapConcurrent<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = Array.from<R>({ length: items.length })
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (let i = next++; i < items.length; i = next++) {
			const item = items[i]
			if (item !== undefined) results[i] = await fn(item, i)
		}
	})
	await Promise.all(workers)
	return results
}

async function boxOf(
	page: CapturePage,
	{ backendId: backendNodeId, role }: AxNode,
	deadline: number,
): Promise<string> {
	if (backendNodeId === undefined || role === 'StaticText') return ''
	const remaining = remainingMs(deadline, 'bounding box query')
	try {
		const { model } = await page.call('DOM.getBoxModel', { backendNodeId }, remaining)
		const quad = isObject(model) ? model['border'] : undefined
		if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(n => typeof n === 'number'))
			return ''
		const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number)
		const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number)
		const x = Math.round(Math.min(...xs))
		const y = Math.round(Math.min(...ys))
		return ` @${x},${y} ${Math.round(Math.max(...xs)) - x}x${Math.round(Math.max(...ys)) - y}`
	} catch (error) {
		if (error instanceof CdpError && error.code === 'protocol' && Date.now() < deadline) return ''
		throw error
	}
}

export async function collectAccessibilityTree(
	page: CapturePage,
	deadline: number,
): Promise<string[]> {
	const { nodes } = await page.call(
		'Accessibility.getFullAXTree',
		{ frameId: page.frameId },
		remainingMs(deadline, 'accessibility tree'),
	)
	const tree = normalizeAxTree(Array.isArray(nodes) ? nodes : [])
	const boxes = await mapConcurrent(tree.emitted, BOX_QUERY_CONCURRENCY, ({ node }) =>
		boxOf(page, node, deadline),
	)
	return formatAxLines(tree, boxes)
}

export class BehaviorLog {
	private readonly parts: string[] = []
	private readonly stream = createHash('sha256')
	private length = 0
	private truncated = false
	private readonly maxContent: number

	constructor(
		private readonly origin: string,
		maxChars = MAX_BEHAVIOR_TEXT,
	) {
		this.maxContent = Math.max(0, maxChars - TRUNCATED_LINE.length)
	}

	push(rawLine: string): void {
		const line = this.origin ? rawLine.replaceAll(this.origin, '') : rawLine
		this.stream.update(line).update('\n')
		if (this.truncated) return
		const needed = line.length + 1
		if (this.length + needed <= this.maxContent) {
			this.parts.push(`${line}\n`)
			this.length += needed
			return
		}
		const room = this.maxContent - this.length
		if (room > 1) {
			this.parts.push(`${line.slice(0, room - 1)}\n`)
			this.length += room
		}
		this.parts.push(TRUNCATED_LINE)
		this.length += TRUNCATED_LINE.length
		this.truncated = true
	}

	pushAll(lines: readonly string[]): void {
		for (const line of lines) this.push(line)
	}

	get hash(): string {
		return this.stream.copy().digest('hex')
	}

	capture(): Capture['behavior'] {
		const content = this.toString()
		if (!this.truncated) return { hash: this.hash, text: content }
		const marker = `… truncated (full SHA-256: ${this.hash})\n`
		const room = this.maxContent + TRUNCATED_LINE.length - marker.length
		if (room < 0) return { hash: this.hash, text: content }
		const display = content.slice(0, room) + marker
		return { hash: sha256(display), text: display }
	}

	toString(): string {
		return this.parts.join('')
	}
}

async function applyEmulation(
	page: CapturePage,
	env: CaptureTarget['environment'],
	deadline: number,
): Promise<void> {
	const { width, height } = env.viewport
	const timeoutMs = remainingMs(deadline, 'emulation')
	await Promise.all([
		page.call(
			'Emulation.setDeviceMetricsOverride',
			{
				width,
				height,
				deviceScaleFactor: 1,
				mobile: false,
			},
			timeoutMs,
		),
		page.call(
			'Emulation.setEmulatedMedia',
			{
				media: 'screen',
				features: [
					{ name: 'prefers-color-scheme', value: env.theme },
					{ name: 'prefers-reduced-motion', value: 'reduce' },
				],
			},
			timeoutMs,
		),
	])
}

async function mount(
	page: CapturePage,
	target: CaptureTarget,
	id: string,
	deadline: number,
): Promise<string | null> {
	const env: HostMessage = {
		type: 'glimpse:set-env',
		env: { theme: target.environment.theme, dir: target.environment.dir, reduceMotion: true },
	}
	const mountMessage: HostMessage = {
		type: 'glimpse:mount',
		id: target.example,
		framework: target.framework,
		requestId: id,
	}
	const remaining = remainingMs(deadline, 'mount')
	const budget = Math.min(MOUNT_TIMEOUT_MS, remaining)
	const hostTimeout = budget > 250 ? budget - 200 : budget
	const { timedOut, messages } = decodeHostResult(
		await page.evaluate(
			hostCall,
			[[env, mountMessage], 'glimpse:ready', id, hostTimeout, true],
			budget,
		),
	)
	if (timedOut) throw new GlimpseError(`The canvas did not answer within ${budget}ms`)
	const last = messages.at(-1)
	if (last?.type === 'glimpse:ready') return null
	if (last?.type === 'glimpse:error') {
		if (last.code === 'stylesheet') throw new GlimpseError(last.message)
		return last.message
	}
	throw new GlimpseError('The canvas answered the mount unexpectedly')
}

export function settlePage(page: CapturePage, deadline: number): Promise<unknown> {
	const remaining = remainingMs(deadline, 'settle')
	const budget = Math.min(SETTLE_TIMEOUT_MS, remaining)
	return page.evaluate(settleCanvas, [budget], budget)
}

async function runSingleStep(
	page: CapturePage,
	step: Step,
	runId: string,
	deadline: number,
	stepTimeoutMs?: number,
): Promise<{ ok: boolean; error: string | null; tainted: boolean; timedOut: boolean }> {
	const remaining = deadline - Date.now()
	if (remaining <= 0) {
		return {
			ok: false,
			error: `Timed out after ${RUN_TIMEOUT_MS}ms`,
			tainted: true,
			timedOut: true,
		}
	}
	const stepCap =
		stepTimeoutMs !== undefined ? Math.min(RUN_TIMEOUT_MS, stepTimeoutMs + 5_000) : RUN_TIMEOUT_MS
	const budget = Math.min(stepCap, remaining)
	const hostTimeout = budget > 250 ? budget - 200 : budget
	let raw: unknown
	try {
		raw = await page.evaluate(
			hostCall,
			[
				[
					{
						type: 'glimpse:run-steps',
						runId,
						steps: [step],
						...(stepTimeoutMs !== undefined ? { timeoutMs: stepTimeoutMs } : {}),
					},
				],
				'glimpse:run-complete',
				runId,
				hostTimeout,
				false,
			],
			budget,
		)
	} catch (error) {
		if (error instanceof CdpError && error.code === 'timeout') {
			return {
				ok: false,
				error: `Timed out after ${budget}ms`,
				tainted: true,
				timedOut: true,
			}
		}
		throw error
	}
	const { timedOut, messages } = decodeHostResult(raw)
	if (timedOut) {
		return {
			ok: false,
			error: `Timed out after ${budget}ms`,
			tainted: true,
			timedOut: true,
		}
	}
	const complete = messages.find(m => m.type === 'glimpse:run-complete')
	if (!complete) throw new GlimpseError('The canvas did not complete the interaction run')
	const stepMsg = messages.find(m => m.type === 'glimpse:step')
	return {
		ok: complete.ok && stepMsg?.ok === true,
		error: stepMsg?.error ?? null,
		tainted: complete.tainted,
		timedOut: false,
	}
}

class WorkerSession {
	private page: WorkerPage | undefined
	private dirty = false

	constructor(private readonly ctx: Context) {}

	async acquire(deadline: number): Promise<WorkerPage> {
		if (this.page && this.dirty) {
			try {
				await this.page.reset(deadline)
				this.dirty = false
				return this.page
			} catch {
				await this.discard()
				throwIfAborted(this.ctx.signal)
			}
		}
		if (!this.page) {
			this.page = await openPage(this.ctx, deadline)
			this.dirty = false
		}
		return this.page
	}

	markDirty(): void {
		this.dirty = true
	}

	async discard(): Promise<void> {
		const current = this.page
		this.page = undefined
		this.dirty = false
		if (current) await current.close()
	}
}

async function runWorkers<T>(
	targets: CaptureTarget[],
	options: BrowserOptions,
	action: 'capture' | 'audit',
	runTarget: (ctx: Context, session: WorkerSession, target: CaptureTarget) => Promise<T>,
): Promise<{ results: T[]; chrome: string }> {
	const { signal, log } = options
	throwIfAborted(signal)
	const validatedConcurrency = validateConcurrency(options.concurrency)
	if (!targets.length) return { results: [], chrome: 'none' }
	const binary = await findChrome(options.chrome)
	if (!binary)
		throw new GlimpseError(
			'No Chrome or Chromium found: install one, set GLIMPSE_CHROME, or pass --chrome <path>',
		)
	if (action === 'capture' && !binary.pinned)
		log('Snapshots can vary across Chrome versions and operating systems.')
	const concurrency = Math.min(targets.length, validatedConcurrency)
	const failed = new AbortController()
	const scope = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal
	const server = await serveSite(options.siteDir, options.basePath)
	try {
		const chrome = await launchChrome(binary.path, {
			allowHostPort: server.hostPort,
			signal: scope,
		})
		try {
			const { wsUrl } = chrome
			const cdp = await CdpClient.connect(wsUrl, { signal: scope })
			try {
				const version = await cdp.send('Browser.getVersion', {}, { signal: scope })
				const ctx: Context = {
					cdp,
					origin: server.origin,
					signal: scope,
				}
				const results: T[] = []
				let next = 0
				const run = async () => {
					const session = new WorkerSession(ctx)
					try {
						for (let index = next++; index < targets.length; index = next++) {
							const target = targets[index]
							if (!target) continue
							for (let attempt = 1; ; attempt++) {
								throwIfAborted(scope)
								try {
									results[index] = await runTarget(ctx, session, target)
									break
								} catch (error) {
									await session.discard()
									if (scope.aborted) throw abortError(scope)
									if (attempt >= ATTEMPTS) {
										const message = error instanceof Error ? error.message : String(error)
										throw new GlimpseError(
											`Could not ${action} ${target.example} (${target.framework}, ${target.environment.id}): ${sanitizeMessage(message)}`,
										)
									}
								}
							}
						}
					} catch (error) {
						failed.abort(error)
						throw error
					} finally {
						await session.discard()
					}
				}
				const outcomes = await Promise.allSettled(Array.from({ length: concurrency }, run))
				const rejected = outcomes.find(o => o.status === 'rejected')
				if (signal?.aborted) throw abortError(signal)
				if (failed.signal.aborted && failed.signal.reason instanceof Error) {
					throw failed.signal.reason
				}
				if (rejected) {
					const reason: unknown = rejected.reason
					throw reason instanceof Error ? reason : new Error(String(reason))
				}
				return { results, chrome: text(version['product']) || 'unknown' }
			} finally {
				await cdp.send('Browser.close', {}, { timeoutMs: CLOSE_TIMEOUT_MS }).catch(() => {})
				cdp.close()
			}
		} finally {
			await chrome.close()
		}
	} finally {
		await server.close()
	}
}

export async function runAuditOnPage(
	page: CapturePage,
	id: string,
	deadline: number,
): Promise<{ report: A11yReport | null; error: string | null }> {
	const remaining = remainingMs(deadline, 'a11y audit')
	const budget = Math.min(RUN_TIMEOUT_MS, remaining)
	const hostTimeout = budget > 250 ? budget - 200 : budget
	const { timedOut, messages } = decodeHostResult(
		await page.evaluate(
			hostCall,
			[[{ type: 'glimpse:audit', requestId: id }], 'glimpse:audit-result', id, hostTimeout, false],
			budget,
		),
	)
	if (timedOut) {
		return { report: null, error: `Accessibility audit timed out after ${budget}ms` }
	}
	const last = messages.at(-1)
	if (last?.type === 'glimpse:audit-result') {
		const reportError =
			last.report.error ?? (!last.report.available ? 'Accessibility audit is unavailable' : null)
		return { report: last.report, error: reportError }
	}
	if (last?.type === 'glimpse:error') return { report: null, error: last.message }
	return { report: null, error: 'The canvas answered the accessibility audit unexpectedly' }
}

async function screenshot(
	page: CapturePage,
	deadline: number,
	options: CaptureOptions,
	signal: AbortSignal,
	previous?: Capture['visual'] | null,
) {
	const shot = await page.call(
		'Page.captureScreenshot',
		{ format: 'webp', quality: 100, fromSurface: true },
		remainingMs(deadline, 'screenshot'),
	)
	const data = text(shot['data'])
	const image = Buffer.from(data, 'base64')
	if (!isWebp(image)) throw new GlimpseError('Chrome did not return a WebP screenshot')
	const { baseline, store } = options
	if (baseline && previous) {
		const before = await readVerifiedImage(baseline.dir, previous.path, previous.hash)
		if (!before) throw new GlimpseError(`Missing or corrupt baseline image: ${previous.path}`)
		if (sha256(image) === previous.hash) return { hash: previous.hash, path: previous.path }
		const changed = await page.evaluate(
			async (
				a: string,
				b: string,
				threshold: number,
				compare: typeof compareImages,
				pixels: typeof pixelDiff,
			) => (await compare(a, b, threshold, pixels, false)).changed,
			[
				`data:image/webp;base64,${before.toString('base64')}`,
				`data:image/webp;base64,${data}`,
				baseline.threshold,
				compareImages,
				pixelDiff,
			],
			remainingMs(deadline, 'pixel comparison'),
		)
		if (changed !== 0 && changed !== 1)
			throw new GlimpseError('Chrome did not compare the screenshots')
		if (changed === 0) return { hash: previous.hash, path: previous.path }
	}
	return storeImage(store, image, signal)
}

async function replay(
	page: CapturePage,
	steps: Step[],
	id: string,
	deadline: number,
	behavior?: BehaviorLog,
	stepTimeoutMs?: number,
): Promise<string | null> {
	for (const [index, step] of steps.entries()) {
		const result = await runSingleStep(page, step, `r${id}_${index}`, deadline, stepTimeoutMs)
		const tainted = result.tainted || result.timedOut
		const error = result.ok && !tainted ? null : result.error || 'Interaction step failed'
		behavior?.push(
			`step ${index + 1} ${describeStep(step)}: ${error ? `failed: ${clip(error)}` : 'ok'}`,
		)
		if (tainted) {
			behavior?.push('tainted')
			return error
		}
		await settlePage(page, deadline)
		behavior?.pushAll(await collectAccessibilityTree(page, deadline))
		if (error) return error
	}
	return null
}

async function visitTarget(
	session: WorkerSession,
	target: CaptureTarget,
	includeStates: boolean,
	visit: (
		state: string | null,
		page: CapturePage | null,
		deadline: number,
		error: string | null,
	) => Promise<void>,
	behavior?: BehaviorLog,
	stepTimeoutMs?: number,
) {
	const states = includeStates ? target.states : []
	for (const [index, state] of [null, ...states].entries()) {
		const name = state?.name ?? null
		behavior?.push(state ? `# state ${JSON.stringify(name)}` : '# initial')
		if (state && !state.steps) {
			behavior?.push('invalid steps')
			await visit(name, null, 0, `Declared state "${name}" has invalid steps`)
			continue
		}
		const deadline = Date.now() + (state ? STATE_TIMEOUT_MS : INITIAL_TIMEOUT_MS)
		const page = await session.acquire(deadline)
		await applyEmulation(page, target.environment, deadline)
		let error = await mount(page, target, `m${index}`, deadline)
		if (error !== null) behavior?.push(`error: ${clip(error)}`)
		if (error === null || !state) await settlePage(page, deadline)
		if (error === null && state?.steps)
			error = await replay(page, state.steps, String(index), deadline, behavior, stepTimeoutMs)
		await visit(name, page, deadline, error)
		if (error !== null) await session.discard()
		else session.markDirty()
	}
}

export const DEFAULT_BASELINE = '.glimpse-snapshots'
const SITE_HASH = /^[0-9a-f]{64}$/
const SITE_FRAMEWORK = /^[a-z][a-z0-9-]{0,31}$/
const SITE_ENVIRONMENT = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_REL_PATH_LENGTH = 512

export const entryKey = (e: { example: string; framework: string; environment: string }) =>
	`${e.example}\0${e.framework}\0${e.environment}`
export const targetKey = (t: CaptureTarget) => entryKey({ ...t, environment: t.environment.id })
export const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export interface SiteExample {
	primary: string | null
	docFile?: string
	states: readonly { name: string; steps: unknown }[]
	variants: Record<
		string,
		{ entry: string | null; file?: string; environments: Record<string, string> }
	>
}

export interface Site {
	outDir: string
	basePath: string
	examples: Record<string, SiteExample>
	hasA11y?: boolean
	a11yHash?: string | null
}

export function isSafeRelPath(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REL_PATH_LENGTH)
		return false
	// oxlint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(value)) return false
	if (value.startsWith('/') || value.includes('\\')) return false
	return !value.split('/').some(seg => seg === '..' || seg === '')
}

function decodeSiteExample(
	value: unknown,
	docFiles: ReadonlyMap<string, string>,
): SiteExample | null {
	if (!isObject(value) || !isObject(value['variants'])) return null
	const { primary, states } = value
	if (primary !== null && (typeof primary !== 'string' || !SITE_FRAMEWORK.test(primary)))
		return null
	if (!Array.isArray(states) || states.length > MAX_STATES_PER_EXAMPLE) return null
	const decodedStates: SiteExample['states'][number][] = []
	for (const state of states) {
		if (
			!isObject(state) ||
			typeof state['name'] !== 'string' ||
			state['name'].length === 0 ||
			state['name'].length > MAX_STATE_NAME_LENGTH ||
			!Array.isArray(state['steps'])
		) {
			return null
		}
		decodedStates.push({ name: state['name'], steps: state['steps'] })
	}
	const variants: SiteExample['variants'] = {}
	for (const [framework, variant] of Object.entries(value['variants'])) {
		if (!SITE_FRAMEWORK.test(framework) || !isObject(variant) || !isObject(variant['environments']))
			return null
		const { entry, file } = variant
		if (entry !== null && typeof entry !== 'string') return null
		if (file !== undefined && !isSafeRelPath(file)) return null
		const environments: Record<string, string> = {}
		for (const [id, hash] of Object.entries(variant['environments'])) {
			if (!SITE_ENVIRONMENT.test(id) || typeof hash !== 'string' || !SITE_HASH.test(hash))
				return null
			environments[id] = hash
		}
		variants[framework] = {
			entry,
			...(file !== undefined ? { file } : {}),
			environments,
		}
	}
	const docId = typeof value['doc'] === 'string' ? value['doc'] : undefined
	const docFile = docId ? docFiles.get(docId) : undefined
	return {
		primary,
		...(docFile ? { docFile } : {}),
		states: decodedStates,
		variants,
	}
}

export function decodeSite(value: unknown, outDir: string): Site | null {
	if (!isObject(value) || value['schema'] !== 1 || !isObject(value['examples'])) return null
	const { generator, environments, basePath } = value
	if (!isObject(generator) || generator['glimpse'] !== GLIMPSE_VERSION) return null
	if (JSON.stringify(environments) !== JSON.stringify(ENVIRONMENTS)) return null
	if (typeof basePath !== 'string' || normalizeBasePath(basePath) !== basePath) return null
	const docFiles = new Map<string, string>()
	if (Array.isArray(value['docs'])) {
		for (const doc of value['docs']) {
			if (isObject(doc) && typeof doc['id'] === 'string' && isSafeRelPath(doc['file'])) {
				docFiles.set(doc['id'], doc['file'])
			}
		}
	}
	const examples: Site['examples'] = {}
	for (const [id, example] of Object.entries(value['examples'])) {
		const decoded = isId(id) ? decodeSiteExample(example, docFiles) : null
		if (!decoded) return null
		examples[id] = decoded
	}
	const runtime = value['runtime']
	const a11y = isObject(runtime) && isObject(runtime['a11y']) ? runtime['a11y'] : null
	const hasA11y = a11y !== null && typeof a11y['entry'] === 'string'
	const a11yHash =
		hasA11y && typeof a11y['hash'] === 'string' && a11y['hash'].length > 0 ? a11y['hash'] : null
	return { outDir, basePath, examples, hasA11y, a11yHash }
}

export async function prepareSite(
	config: ResolvedConfig,
	options: { skipBuild?: boolean | undefined; signal?: AbortSignal | undefined },
): Promise<Site> {
	if (!options.skipBuild) {
		const { manifest, outDir } = await build(
			config,
			options.signal ? { signal: options.signal } : {},
		)
		const docFiles = new Map(manifest.docs.map(d => [d.id, d.file]))
		const examples: Site['examples'] = Object.fromEntries(
			Object.entries(manifest.examples).map(([id, ex]) => {
				const docFile = docFiles.get(ex.doc)
				return [
					id,
					{
						primary: ex.primary,
						...(docFile ? { docFile } : {}),
						states: ex.states,
						variants: ex.variants,
					},
				]
			}),
		)
		return {
			outDir,
			basePath: manifest.basePath,
			examples,
			hasA11y: manifest.runtime.a11y !== null,
			a11yHash: manifest.runtime.a11y?.hash ?? null,
		}
	}
	const manifestFile = path.join(config.outDir, MANIFEST_FILE)
	const label = toPosix(path.relative(config.root, manifestFile))
	const outStat = await lstat(config.outDir).catch(() => null)
	if (!outStat) throw new GlimpseError(`No built site at ${label}; run "glimpse build" first`)
	if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
		throw new GlimpseError(
			`Refusing to read ${path.relative(config.root, config.outDir)}: not a real directory`,
		)
	}
	const outPath = path.resolve(config.outDir)
	const outReal = await realpath(outPath)
	if (outReal !== outPath || !isWithin(config.root, outReal)) {
		throw new GlimpseError(
			`Refusing to read ${path.relative(config.root, config.outDir)}: not a real directory inside the project`,
		)
	}
	const data = await readRegularFileInside(
		outPath,
		path.join(outPath, MANIFEST_FILE),
		MAX_MANIFEST_BYTES,
	)
	if (!data) throw new GlimpseError(`No built site at ${label}; run "glimpse build" first`)
	let parsed: unknown
	try {
		parsed = JSON.parse(data.toString('utf8'))
	} catch {}
	const site = decodeSite(parsed, config.outDir)
	if (!site)
		throw new GlimpseError(`${label} was not built by Glimpse ${GLIMPSE_VERSION}; rebuild the site`)
	return site
}

export function siteTargets(site: Site): CaptureTarget[] {
	const targets: CaptureTarget[] = []
	for (const [example, { primary, states, variants }] of Object.entries(site.examples)) {
		if (!primary) continue
		const decodedStates = states.map(s => ({ name: s.name, steps: decodeSteps(s.steps) }))
		for (const [framework, variant] of Object.entries(variants)) {
			if (!variant.entry) continue
			for (const environment of ENVIRONMENTS) {
				const manifestHash = variant.environments[environment.id]
				if (manifestHash)
					targets.push({ example, framework, environment, manifestHash, states: decodedStates })
			}
		}
	}
	return targets.toSorted((a, b) => byKey(targetKey(a), targetKey(b)))
}

export function siteSourceFile(
	site: Site,
	exampleId: string,
	framework: string,
): string | undefined {
	const ex = site.examples[exampleId]
	if (!ex) return undefined
	return ex.variants[framework]?.file ?? ex.docFile
}

export async function resolveBaseline(config: ResolvedConfig, baseline: string): Promise<string> {
	const dir = await resolveInside(config.root, config.root, baseline, '--baseline')
	if (
		dir === config.root ||
		isWithin(config.outDir, dir) ||
		isWithin(config.cacheDir, dir) ||
		isWithin(path.join(config.root, '.git'), dir)
	) {
		throw new GlimpseError(
			`--baseline must be a dedicated directory inside the project, outside outDir: ${path.relative(config.root, dir) || '.'}`,
		)
	}
	return dir
}

interface TargetCaptureOutcome {
	capture: Capture
	auditEntries: TargetAuditResult[]
}

export async function captureTargets(targets: CaptureTarget[], options: CaptureOptions) {
	const stepTimeoutMs = validateStepTimeout(options.stepTimeoutMs)
	const { results, chrome } = await runWorkers(
		targets,
		options,
		'capture',
		async (ctx, session, target): Promise<TargetCaptureOutcome> => {
			const behavior = new BehaviorLog(ctx.origin)
			const baseline = options.baseline?.lookup(target)
			const states: StateCapture[] = []
			const auditEntries: TargetAuditResult[] = []
			let visual: Capture['visual'] | undefined
			let failed = false
			await visitTarget(
				session,
				target,
				true,
				async (name, page, deadline, error) => {
					if (error !== null) failed = true
					if (name === null && page) {
						visual = await screenshot(page, deadline, options, ctx.signal, baseline?.visual)
						behavior.pushAll(await collectAccessibilityTree(page, deadline))
					} else if (name !== null) {
						if (error !== null || !page) {
							const failedVisual = page
								? await screenshot(page, Date.now() + 3_000, options, ctx.signal).catch(() => null)
								: null
							states.push({ name, status: 'failed', visual: failedVisual })
						} else {
							const previous = baseline?.states?.find(s => s.name === name)?.visual
							states.push({
								name,
								status: 'passed',
								visual: await screenshot(page, deadline, options, ctx.signal, previous),
							})
						}
					}
					if (options.audit) {
						const audited =
							error === null && page
								? await runAuditOnPage(page, `a${auditEntries.length}`, Date.now() + RUN_TIMEOUT_MS)
								: { report: null, error }
						auditEntries.push({
							example: target.example,
							framework: target.framework,
							environment: target.environment.id,
							state: name,
							manifestHash: target.manifestHash,
							...audited,
						})
					}
				},
				behavior,
				stepTimeoutMs,
			)
			if (!visual) throw new GlimpseError('Missing initial capture')
			return {
				capture: {
					visual,
					behavior: behavior.capture(),
					...(failed ? { failed: true } : {}),
					...(states.length ? { states } : {}),
				},
				auditEntries,
			}
		},
	)
	return {
		captures: results.map(r => r.capture),
		auditEntries: results.map(r => r.auditEntries),
		chrome,
	}
}

export async function auditTargets(targets: CaptureTarget[], options: AuditTargetsOptions) {
	const { results, chrome } = await runWorkers(
		targets,
		options,
		'audit',
		async (_, session, target) => {
			const entries: TargetAuditResult[] = []
			await visitTarget(
				session,
				target,
				options.includeStates ?? true,
				async (state, page, deadline, error) => {
					const audited =
						error === null && page
							? await runAuditOnPage(page, `a${entries.length}`, deadline)
							: { report: null, error }
					entries.push({
						example: target.example,
						framework: target.framework,
						environment: target.environment.id,
						state,
						manifestHash: target.manifestHash,
						...audited,
					})
				},
			)
			return entries
		},
	)
	options.log(`audited ${targets.length} targets`)
	return { entries: results.flat(), entriesByTarget: results, chrome }
}
