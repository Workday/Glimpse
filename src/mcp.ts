import type { Readable, Writable } from 'node:stream'
import { CdpClient, CdpError } from './cdp.js'
import { findChrome, launchChrome } from './chrome.js'
import type { ResolvedConfig } from './config.js'
import { type DevServer, startDevServer } from './dev.js'
import { GlimpseError, sanitizeMessage } from './errors.js'
import { isObject } from './util.js'
import { GLIMPSE_VERSION } from './version.js'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'
const MAX_LINE_BYTES = 4 * 1024 * 1024
const GLIMPSE_READY_TIMEOUT_MS = 15_000
const NAVIGATION_SETTLE_TIMEOUT_MS = 15_000
const TOOL_CALL_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 50
const DEFAULT_VIEWPORT = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }

const MCP_INSTRUCTIONS =
	'Use glimpse_list_components to discover live component examples, glimpse_open_example to activate one, and glimpse_set_controls, glimpse_run_state, glimpse_inspect_ax, glimpse_inspect_element, glimpse_audit_a11y, or glimpse_edit_example to inspect and iterate on rendered UI.'

export interface McpToolAnnotations {
	readOnlyHint?: boolean
	destructiveHint?: boolean
	openWorldHint?: boolean
}

export interface McpToolDefinition {
	name: string
	description: string
	inputSchema: Record<string, unknown>
	annotations?: McpToolAnnotations
}

export type McpCallResult = { result: unknown } | { error: string }

export interface McpBackend {
	listTools(): Promise<McpToolDefinition[]>
	callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>
	close(): Promise<void>
}

export interface ServeMcpOptions {
	backend: McpBackend
	input: Readable
	output: Writable
	signal?: AbortSignal
	log?: (message: string) => void
}

export interface BrowserMcpBackendOptions {
	url?: string
	config?: ResolvedConfig
	configFile?: string
	baseline?: string
	chrome?: string
	signal?: AbortSignal
	log?: (message: string) => void
}

interface JsonRpcRequest {
	jsonrpc: '2.0'
	id?: string | number | null
	method: string
	params?: unknown
}

export function validateMcpUrl(raw: string): string {
	const trimmed = raw.trim()
	if (!trimmed) throw new GlimpseError('Invalid --url: expected an http(s) URL')
	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch {
		throw new GlimpseError(`Invalid --url ${JSON.stringify(raw)}: expected an http(s) URL`)
	}
	if (
		(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
		parsed.username ||
		parsed.password
	) {
		throw new GlimpseError(
			`Invalid --url ${JSON.stringify(raw)}: expected an http(s) URL without credentials`,
		)
	}
	return parsed.href
}

function toMcpTool(raw: unknown): McpToolDefinition | null {
	if (!isObject(raw)) return null
	const { name, description, inputSchema, annotations } = raw
	if (typeof name !== 'string' || !name || typeof description !== 'string') return null
	if (!isObject(inputSchema)) return null
	let mappedAnnotations: McpToolAnnotations | undefined
	if (isObject(annotations)) {
		mappedAnnotations = {
			...(typeof annotations['readOnlyHint'] === 'boolean'
				? { readOnlyHint: annotations['readOnlyHint'] }
				: {}),
			...(typeof annotations['consequentialHint'] === 'boolean'
				? { destructiveHint: annotations['consequentialHint'] }
				: {}),
			openWorldHint: false,
		}
	}
	return {
		name,
		description,
		inputSchema,
		...(mappedAnnotations ? { annotations: mappedAnnotations } : {}),
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve()
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			resolve()
		}
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

function extractEvalValue(response: Record<string, unknown>): unknown {
	const exception = response['exceptionDetails']
	if (isObject(exception)) {
		const ex = isObject(exception['exception']) ? exception['exception'] : null
		const description =
			(typeof ex?.['description'] === 'string' && ex['description']) ||
			(typeof exception['text'] === 'string' && exception['text']) ||
			'Browser evaluation failed'
		throw new Error(sanitizeMessage(description))
	}
	const result = response['result']
	if (!isObject(result)) return undefined
	return result['value']
}

function isNavigationDestroyError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error)
	return (
		msg.includes('Execution context was destroyed') ||
		msg.includes('Cannot find context with specified id') ||
		msg.includes('Inspected target navigated or closed')
	)
}

interface BrowserSession {
	chrome: { wsUrl: string; close(): Promise<void> }
	cdp: CdpClient
	sessionId: string
}

export function createBrowserMcpBackend(options: BrowserMcpBackendOptions): McpBackend {
	const log = options.log ?? (() => {})
	let devServer: DevServer | null = null
	let devServerPromise: Promise<DevServer> | null = null
	let session: BrowserSession | null = null
	let sessionPromise: Promise<BrowserSession> | null = null
	let closed = false

	const resolveTargetUrl = async (): Promise<string> => {
		if (options.url !== undefined) return validateMcpUrl(options.url)
		if (devServer) return devServer.url
		if (!devServerPromise) {
			if (!options.config) {
				throw new GlimpseError(
					'Either --url or a Glimpse project config is required for `glimpse mcp`',
				)
			}
			const { config } = options
			devServerPromise = startDevServer({
				config,
				...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
				...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
				port: 0,
				host: '127.0.0.1',
				...(options.signal ? { signal: options.signal } : {}),
				log: msg => log(`dev: ${msg}`),
			})
				.then(started => {
					devServer = started
					return started
				})
				.catch((error: unknown) => {
					devServerPromise = null
					throw error
				})
		}
		const started = await devServerPromise
		return started.url
	}

	const waitForGlimpse = async (
		cdp: CdpClient,
		sessionId: string,
		timeoutMs: number,
	): Promise<void> => {
		const deadline = Date.now() + timeoutMs
		while (Date.now() < deadline) {
			if (closed || options.signal?.aborted) throw new Error('MCP session closed')
			try {
				const res = await cdp.send(
					'Runtime.evaluate',
					{
						expression: 'Boolean(window.$glimpse && Array.isArray(window.$glimpse.tools))',
						returnByValue: true,
					},
					{ sessionId, signal: options.signal, timeoutMs: 5_000 },
				)
				if (extractEvalValue(res) === true) return
			} catch (error) {
				if (error instanceof CdpError && error.code === 'closed') throw error
			}
			await sleep(POLL_INTERVAL_MS, options.signal)
		}
		throw new Error(
			'Timed out waiting for Glimpse workbench (window.$glimpse) to boot on the target page',
		)
	}

	const waitForPageNavigation = async (
		cdp: CdpClient,
		sessionId: string,
		marker: string,
	): Promise<void> => {
		const deadline = Date.now() + NAVIGATION_SETTLE_TIMEOUT_MS
		while (Date.now() < deadline) {
			if (closed || options.signal?.aborted) throw new Error('MCP session closed')
			try {
				const res = await cdp.send(
					'Runtime.evaluate',
					{
						expression: `window.__glimpseMcpNavMarker !== ${JSON.stringify(marker)} && Boolean(window.$glimpse && Array.isArray(window.$glimpse.tools))`,
						returnByValue: true,
					},
					{ sessionId, signal: options.signal, timeoutMs: 5_000 },
				)
				if (extractEvalValue(res) === true) return
			} catch (error) {
				if (error instanceof CdpError && error.code === 'closed') throw error
			}
			await sleep(POLL_INTERVAL_MS, options.signal)
		}
		throw new Error('Timed out waiting for Glimpse workbench to load after page navigation')
	}

	const disposeSession = async (): Promise<void> => {
		const current = session
		session = null
		sessionPromise = null
		if (!current) return
		current.cdp.close()
		await current.chrome.close().catch(() => {})
	}

	const ensureSession = async (): Promise<BrowserSession> => {
		if (closed) throw new Error('MCP backend is closed')
		if (session) return session
		if (!sessionPromise) {
			sessionPromise = (async () => {
				const targetUrl = await resolveTargetUrl()
				const chromeInfo = await findChrome(options.chrome)
				if (!chromeInfo) {
					throw new GlimpseError(
						'Chrome or Chromium not found; install Chrome, pass --chrome <path>, or set GLIMPSE_CHROME',
					)
				}
				const chrome = await launchChrome(chromeInfo.path, { signal: options.signal })
				let cdp: CdpClient | null = null
				try {
					cdp = await CdpClient.connect(chrome.wsUrl, { signal: options.signal })
					const ctxRes = await cdp.send(
						'Target.createBrowserContext',
						{},
						{ signal: options.signal },
					)
					const browserContextId =
						typeof ctxRes['browserContextId'] === 'string' ? ctxRes['browserContextId'] : undefined
					const targetRes = await cdp.send(
						'Target.createTarget',
						{
							url: 'about:blank',
							...(browserContextId ? { browserContextId } : {}),
						},
						{ signal: options.signal },
					)
					const targetId = targetRes['targetId']
					if (typeof targetId !== 'string') throw new Error('Chrome did not return a targetId')
					const attachRes = await cdp.send(
						'Target.attachToTarget',
						{ targetId, flatten: true },
						{ signal: options.signal },
					)
					const sessionId = attachRes['sessionId']
					if (typeof sessionId !== 'string') throw new Error('Chrome did not return a sessionId')
					await cdp.send('Page.enable', {}, { sessionId, signal: options.signal })
					await cdp.send('Runtime.enable', {}, { sessionId, signal: options.signal })
					await cdp.send('Emulation.setDeviceMetricsOverride', DEFAULT_VIEWPORT, {
						sessionId,
						signal: options.signal,
					})
					await cdp.send('Page.navigate', { url: targetUrl }, { sessionId, signal: options.signal })
					await waitForGlimpse(cdp, sessionId, GLIMPSE_READY_TIMEOUT_MS)
					log(`connected headless Chrome to ${targetUrl}`)
					const ready: BrowserSession = { chrome, cdp, sessionId }
					session = ready
					return ready
				} catch (error) {
					cdp?.close()
					await chrome.close().catch(() => {})
					throw error
				}
			})().catch((error: unknown) => {
				sessionPromise = null
				throw error
			})
		}
		return sessionPromise
	}

	const withRecovery = async <T>(run: (active: BrowserSession) => Promise<T>): Promise<T> => {
		const active = await ensureSession()
		try {
			return await run(active)
		} catch (error) {
			if (error instanceof CdpError && error.code === 'closed') {
				await disposeSession()
			}
			throw error
		}
	}

	return {
		listTools: () =>
			withRecovery(async active => {
				const res = await active.cdp.send(
					'Runtime.evaluate',
					{ expression: 'window.$glimpse ? window.$glimpse.tools : []', returnByValue: true },
					{ sessionId: active.sessionId, signal: options.signal, timeoutMs: 10_000 },
				)
				const raw = extractEvalValue(res)
				if (!Array.isArray(raw)) return []
				return raw.map(toMcpTool).filter((tool): tool is McpToolDefinition => tool !== null)
			}),

		callTool: (name, args) =>
			withRecovery(async active => {
				const navMarker = `nav-${Date.now()}-${Math.random().toString(36).slice(2)}`
				const expression = `(async (toolName, toolArgs, marker) => {
	window.__glimpseMcpNavMarker = marker;
	const g = window.$glimpse;
	if (!g) return { error: 'Glimpse workbench is not loaded on this page' };
	return g.call(toolName, toolArgs);
})(${JSON.stringify(name)}, ${JSON.stringify(args)}, ${JSON.stringify(navMarker)})`
				let raw: unknown
				try {
					const evalRes = await active.cdp.send(
						'Runtime.evaluate',
						{ expression, awaitPromise: true, returnByValue: true },
						{
							sessionId: active.sessionId,
							signal: options.signal,
							timeoutMs: TOOL_CALL_TIMEOUT_MS,
						},
					)
					raw = extractEvalValue(evalRes)
				} catch (error) {
					if (
						isNavigationDestroyError(error) &&
						(name === 'glimpse_open_doc' || name === 'glimpse_open_example')
					) {
						await waitForPageNavigation(active.cdp, active.sessionId, navMarker)
						return { result: { navigating: false, navigated: true } }
					}
					throw error
				}
				if (isObject(raw) && typeof raw['error'] === 'string') {
					return { error: raw['error'] }
				}
				if (isObject(raw) && raw['navigating'] === true) {
					await waitForPageNavigation(active.cdp, active.sessionId, navMarker)
				}
				return { result: raw }
			}),

		async close() {
			if (closed) return
			closed = true
			await disposeSession()
			const pendingDev = devServerPromise
			const currentDev = devServer
			devServer = null
			devServerPromise = null
			if (currentDev) {
				await currentDev.close().catch(() => {})
			} else if (pendingDev) {
				const started = await pendingDev.catch(() => null)
				if (started) await started.close().catch(() => {})
			}
		},
	}
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
	return (
		isObject(value) &&
		value['jsonrpc'] === '2.0' &&
		typeof value['method'] === 'string' &&
		value['method'].length > 0
	)
}

function negotiateProtocolVersion(params: unknown): string {
	const requested =
		isObject(params) && typeof params['protocolVersion'] === 'string'
			? params['protocolVersion']
			: null
	if (requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
		return requested
	}
	return DEFAULT_PROTOCOL_VERSION
}

function formatToolResult(value: unknown): string {
	return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

export async function serveMcpStdio(options: ServeMcpOptions): Promise<void> {
	const { backend, input, output, signal } = options
	const writeMessage = (payload: Record<string, unknown>) => {
		if (output.writableEnded || output.destroyed) return
		output.write(`${JSON.stringify(payload)}\n`)
	}
	const writeResult = (id: string | number | null, result: unknown) => {
		writeMessage({ jsonrpc: '2.0', id, result })
	}
	const writeError = (id: string | number | null, code: number, message: string) => {
		writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
	}

	let queue: Promise<void> = Promise.resolve()
	const enqueue = (task: () => Promise<void>) => {
		queue = queue.then(task, task)
	}

	const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
		const isNotification = req.id === undefined
		const id = req.id ?? null

		if (req.method === 'initialize') {
			if (isNotification) return
			writeResult(id, {
				protocolVersion: negotiateProtocolVersion(req.params),
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: 'glimpse', version: GLIMPSE_VERSION },
				instructions: MCP_INSTRUCTIONS,
			})
			return
		}
		if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
			return
		}
		if (req.method === 'ping') {
			if (!isNotification) writeResult(id, {})
			return
		}
		if (req.method === 'tools/list') {
			if (isNotification) return
			try {
				const tools = await backend.listTools()
				writeResult(id, { tools })
			} catch (error) {
				writeError(
					id,
					-32603,
					sanitizeMessage(error instanceof Error ? error.message : String(error)),
				)
			}
			return
		}
		if (req.method === 'tools/call') {
			if (isNotification) return
			const params = req.params
			if (!isObject(params) || typeof params['name'] !== 'string' || !params['name']) {
				writeError(id, -32602, 'Invalid params: "name" must be a non-empty string')
				return
			}
			const rawArgs = params['arguments']
			if (rawArgs !== undefined && !isObject(rawArgs)) {
				writeError(id, -32602, 'Invalid params: "arguments" must be an object')
				return
			}
			try {
				const res = await backend.callTool(params['name'], rawArgs ?? {})
				if ('error' in res) {
					writeResult(id, {
						content: [{ type: 'text', text: res.error }],
						isError: true,
					})
				} else {
					writeResult(id, {
						content: [{ type: 'text', text: formatToolResult(res.result) }],
						isError: false,
					})
				}
			} catch (error) {
				writeResult(id, {
					content: [
						{
							type: 'text',
							text: sanitizeMessage(error instanceof Error ? error.message : String(error)),
						},
					],
					isError: true,
				})
			}
			return
		}
		if (!isNotification) {
			writeError(id, -32601, `Method not found: ${req.method}`)
		}
	}

	const processLine = (line: string) => {
		const trimmed = line.trim()
		if (!trimmed) return
		let parsed: unknown
		try {
			parsed = JSON.parse(trimmed)
		} catch {
			writeError(null, -32700, 'Parse error')
			return
		}
		if (!isJsonRpcRequest(parsed)) {
			const id =
				isObject(parsed) && (typeof parsed['id'] === 'string' || typeof parsed['id'] === 'number')
					? parsed['id']
					: null
			writeError(id, -32600, 'Invalid Request')
			return
		}
		if (parsed.method === 'initialize' || parsed.method === 'ping') {
			void handleRequest(parsed)
			return
		}
		enqueue(() => handleRequest(parsed))
	}

	try {
		await new Promise<void>(resolve => {
			let buffer = ''
			let droppingOversized = false
			let finished = false
			const finish = () => {
				if (finished) return
				finished = true
				input.off('data', onData)
				input.off('end', onEnd)
				input.off('close', finish)
				input.off('error', finish)
				signal?.removeEventListener('abort', finish)
				resolve()
			}
			const onData = (chunk: Buffer | string) => {
				const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
				if (droppingOversized) {
					const nl = text.indexOf('\n')
					if (nl === -1) return
					droppingOversized = false
					buffer = text.slice(nl + 1)
				} else {
					buffer += text
				}
				if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES && !buffer.includes('\n')) {
					buffer = ''
					droppingOversized = true
					writeError(null, -32700, 'Message exceeds size limit')
					return
				}
				let idx = buffer.indexOf('\n')
				while (idx !== -1) {
					const line = buffer.slice(0, idx)
					buffer = buffer.slice(idx + 1)
					if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
						writeError(null, -32700, 'Message exceeds size limit')
					} else {
						processLine(line)
					}
					idx = buffer.indexOf('\n')
				}
			}
			const onEnd = () => {
				if (!droppingOversized && buffer.trim()) {
					if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
						writeError(null, -32700, 'Message exceeds size limit')
					} else {
						processLine(buffer)
					}
					buffer = ''
				}
				finish()
			}
			if (signal?.aborted) {
				finish()
				return
			}
			input.on('data', onData)
			input.on('end', onEnd)
			input.on('close', finish)
			input.on('error', finish)
			signal?.addEventListener('abort', finish, { once: true })
		})
		await queue
	} finally {
		await backend.close()
	}
}
