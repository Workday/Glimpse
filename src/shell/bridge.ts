import {
	type A11yReport,
	type AgentTool,
	type CanvasEnv,
	type CanvasMessage,
	type ControlSpec,
	type ElementInspection,
	type HostMessage,
	type HtmlSnapshot,
	type Inspection,
	type JsonValue,
	type PropsPayload,
	type Step,
	type TokenList,
	decodeCanvasMessage,
	isHttpOrigin,
} from '../runtime/protocol.js'

export interface PreviewInfo {
	example: string
	framework: string | null
	props: PropsPayload
	loaded: boolean
	ready: boolean
	agent: boolean
	error: string | null
}

export interface StepResult {
	index: number
	ok: boolean
	error: string | null
}

export interface RunResult {
	ok: boolean
	steps: StepResult[]
	inspection: Inspection
	tainted: boolean
}

export class PreviewTaintedError extends Error {
	override name = 'PreviewTaintedError'
}

export class BridgeTimeoutError extends Error {
	override name = 'BridgeTimeoutError'
}

interface Frame {
	iframe: HTMLIFrameElement
	info: PreviewInfo
	listeners: Set<(message: CanvasMessage, info: PreviewInfo) => void>
	waiters: Set<Pending & { until: 'loaded' | 'ready' }>
	port?: MessagePort
	onPortMessage?: (event: MessageEvent) => void
}

interface Pending {
	frame: Frame
	answer: CanvasMessage['type']
	resolve: (message: CanvasMessage) => void
	reject: (error: Error) => void
	timer: ReturnType<typeof setTimeout>
	onStep?: ((result: StepResult) => void) | undefined
	steps?: StepResult[]
}

export interface BridgeOptions {
	requestTimeoutMs?: number
	runTimeoutMs?: number
	loadTimeoutMs?: number
	previewOrigin?: string
	onReadyChange?: () => void
	onExitPreview?: (iframe: HTMLIFrameElement) => void
}

export interface Bridge {
	attach(iframe: HTMLIFrameElement, example: string): void
	attachPort(iframe: HTMLIFrameElement, example: string, port: MessagePort): void
	detach(iframe: HTMLIFrameElement): void
	reset(iframe: HTMLIFrameElement, reason: string): void
	info(iframe: HTMLIFrameElement): PreviewInfo | undefined
	send(iframe: HTMLIFrameElement, message: HostMessage): void
	broadcastEnv(env: CanvasEnv): void
	listen(
		iframe: HTMLIFrameElement,
		listener: (message: CanvasMessage, info: PreviewInfo) => void,
	): () => void
	mount(iframe: HTMLIFrameElement, example: string, framework: string | null): Promise<PreviewInfo>
	mountEphemeral(
		iframe: HTMLIFrameElement,
		options: {
			example: string
			framework: string
			entryUrl: string
			cssUrl: string | null
			controls: ControlSpec[]
			props: PropsPayload
		},
	): Promise<PreviewInfo>
	setProps(iframe: HTMLIFrameElement, props: PropsPayload): Promise<PropsPayload>
	resetProps(iframe: HTMLIFrameElement): Promise<PropsPayload>
	setCss(iframe: HTMLIFrameElement, css: string): Promise<PropsPayload>
	remount(iframe: HTMLIFrameElement): Promise<PreviewInfo>
	inspect(iframe: HTMLIFrameElement): Promise<Inspection>
	inspectElement(
		iframe: HTMLIFrameElement,
		selector: string,
		styles?: string[],
	): Promise<ElementInspection>
	snapshotHtml(iframe: HTMLIFrameElement): Promise<HtmlSnapshot>
	listTokens(
		iframe: HTMLIFrameElement,
		options?: { query?: string; limit?: number },
	): Promise<TokenList>
	audit(iframe: HTMLIFrameElement): Promise<A11yReport>
	highlight(iframe: HTMLIFrameElement, target: string[] | null): void
	run(
		iframe: HTMLIFrameElement,
		steps: Step[],
		onStep?: (result: StepResult) => void,
	): Promise<RunResult>
	agentCall(iframe: HTMLIFrameElement, tool: AgentTool, input: JsonValue): Promise<JsonValue>
	whenReady(iframe: HTMLIFrameElement): Promise<PreviewInfo>
	whenLoaded(iframe: HTMLIFrameElement): Promise<PreviewInfo>
	ingest(origin: string, source: unknown, data: unknown): void
	dispose(): void
}

const REQUEST_TIMEOUT_MS = 10_000
const RUN_TIMEOUT_MS = 20_000
const LOAD_TIMEOUT_MS = 20_000

export function createBridge(win: Window = window, options: BridgeOptions = {}): Bridge {
	const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
	const runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS
	const loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS
	if (options.previewOrigin !== undefined && !isHttpOrigin(options.previewOrigin)) {
		throw new Error(`Invalid previewOrigin: ${JSON.stringify(options.previewOrigin)}`)
	}
	const expectedOrigin = options.previewOrigin ?? win.location.origin
	const frames = new Map<HTMLIFrameElement, Frame>()
	const pending = new Map<string, Pending>()
	let counter = 0
	let disposed = false

	const frameFor = (source: unknown): Frame | undefined => {
		for (const frame of frames.values()) {
			if (
				!frame.port &&
				frame.iframe.contentWindow !== null &&
				frame.iframe.contentWindow === source
			)
				return frame
		}
		return undefined
	}

	const post = (frame: Frame, message: HostMessage) => {
		if (frame.port) {
			// oxlint-disable-next-line unicorn/require-post-message-target-origin
			frame.port.postMessage(message)
		} else {
			frame.iframe.contentWindow?.postMessage(message, expectedOrigin)
		}
	}

	const closePort = (frame: Frame) => {
		if (!frame.port) return
		if (frame.onPortMessage) frame.port.removeEventListener('message', frame.onPortMessage)
		frame.port.close()
	}

	const settle = (id: string): Pending | undefined => {
		const entry = pending.get(id)
		if (!entry) return undefined
		pending.delete(id)
		clearTimeout(entry.timer)
		return entry
	}

	const failFrame = (frame: Frame, error: Error) => {
		for (const [id, entry] of pending) {
			if (entry.frame === frame) settle(id)?.reject(error)
		}
		for (const waiter of frame.waiters) {
			clearTimeout(waiter.timer)
			waiter.reject(error)
		}
		frame.waiters.clear()
	}

	function ask(
		frame: Frame,
		build: (id: string) => HostMessage,
		answer: CanvasMessage['type'],
		timeoutMs: number,
		extra: Pick<Pending, 'onStep' | 'steps'> = {},
	): Promise<CanvasMessage> {
		if (disposed) return Promise.reject(new Error('Workbench closed'))
		if (frames.get(frame.iframe) !== frame) return Promise.reject(new Error('Preview closed'))
		const id = `r${++counter}`
		return new Promise<CanvasMessage>((resolve, reject) => {
			const timer = setTimeout(() => {
				settle(id)
				reject(new BridgeTimeoutError(`The preview did not answer within ${timeoutMs}ms`))
			}, timeoutMs)
			pending.set(id, { frame, answer, resolve, reject, timer, ...extra })
			post(frame, build(id))
		})
	}

	const handleCanvasData = (frame: Frame, rawData: unknown) => {
		const message = decodeCanvasMessage(rawData)
		if (!message) return
		const { info } = frame
		info.loaded = true
		if (message.type === 'glimpse:ready')
			Object.assign(info, {
				example: message.id,
				framework: message.framework,
				props: message.props,
				ready: true,
				agent: message.agent,
				error: null,
			})
		if (message.type === 'glimpse:error') {
			info.error = message.message
			if (
				message.code === 'preserved' &&
				message.requestId &&
				pending.get(message.requestId)?.frame === frame &&
				frame.info.framework
			)
				info.ready = true
			else if (message.requestId === null) info.ready = false
		}
		if (message.type === 'glimpse:ready' || message.type === 'glimpse:error')
			options.onReadyChange?.()
		for (const waiter of frame.waiters) {
			if (waiter.until === 'ready' && !info.ready && info.error === null) continue
			frame.waiters.delete(waiter)
			clearTimeout(waiter.timer)
			if (waiter.until === 'ready' && !info.ready)
				waiter.reject(new Error(info.error ?? 'Preview failed'))
			else waiter.resolve(message)
		}
		switch (message.type) {
			case 'glimpse:state':
				if (message.framework) info.framework = message.framework
				info.props = message.props
				break
			case 'glimpse:error':
				if (message.requestId && pending.get(message.requestId)?.frame === frame)
					settle(message.requestId)?.reject(new Error(message.message))
				break
			case 'glimpse:step': {
				const run = pending.get(message.runId)
				if (!run || run.frame !== frame) return
				const result = { index: message.index, ok: message.ok, error: message.error }
				run.steps?.push(result)
				run.onStep?.(result)
				break
			}
			case 'glimpse:run-complete': {
				const run = pending.get(message.runId)
				if (run?.frame === frame) settle(message.runId)?.resolve(message)
				break
			}
			case 'glimpse:exit-preview':
				if (win.document.activeElement === frame.iframe) options.onExitPreview?.(frame.iframe)
				break
			case 'glimpse:ready':
			case 'glimpse:height':
			case 'glimpse:simulated-link':
			case 'glimpse:inspection':
			case 'glimpse:element-inspection':
			case 'glimpse:html-snapshot':
			case 'glimpse:tokens':
			case 'glimpse:audit-result':
			case 'glimpse:agent-result':
				break
		}
		if ('requestId' in message && message.requestId && message.type !== 'glimpse:error') {
			const entry = pending.get(message.requestId)
			if (entry?.frame === frame && entry.answer === message.type)
				settle(message.requestId)?.resolve(message)
		}
		for (const listener of frame.listeners) listener(message, { ...info })
	}

	const ingest = (origin: string, source: unknown, data: unknown) => {
		if (origin !== expectedOrigin) return
		const frame = frameFor(source)
		if (!frame) return
		handleCanvasData(frame, data)
	}

	const onMessage = (event: MessageEvent) => {
		ingest(event.origin, event.source, event.data)
	}
	win.addEventListener('message', onMessage)

	const must = (iframe: HTMLIFrameElement): Frame => {
		const frame = frames.get(iframe)
		if (!frame) throw new Error('Preview is not attached')
		return frame
	}
	const attached = (iframe: HTMLIFrameElement): Promise<Frame> => {
		const frame = frames.get(iframe)
		return frame ? Promise.resolve(frame) : Promise.reject(new Error('Preview is not attached'))
	}

	const waitUntil = async (
		iframe: HTMLIFrameElement,
		until: 'loaded' | 'ready',
	): Promise<PreviewInfo> => {
		const frame = await attached(iframe)
		if (disposed) throw new Error('Workbench closed')
		if (frames.get(iframe) !== frame) throw new Error('Preview closed')
		if (until === 'ready' ? frame.info.ready : frame.info.loaded) return { ...frame.info }
		if (until === 'ready' && frame.info.error !== null) throw new Error(frame.info.error)
		await new Promise<CanvasMessage>((resolve, reject) => {
			const waiter: Pending & { until: 'loaded' | 'ready' } = {
				frame,
				until,
				answer: 'glimpse:ready',
				resolve,
				reject,
				timer: setTimeout(() => {
					frame.waiters.delete(waiter)
					reject(new BridgeTimeoutError(`The preview did not load within ${loadTimeoutMs}ms`))
				}, loadTimeoutMs),
			}
			frame.waiters.add(waiter)
		})
		return { ...frame.info }
	}
	const whenReady = (iframe: HTMLIFrameElement) => waitUntil(iframe, 'ready')
	const whenLoaded = (iframe: HTMLIFrameElement) => waitUntil(iframe, 'loaded')

	async function mount(iframe: HTMLIFrameElement, build: (requestId: string) => HostMessage) {
		const frame = await attached(iframe)
		await whenLoaded(iframe)
		frame.info.ready = false
		frame.info.error = null
		options.onReadyChange?.()
		await ask(frame, build, 'glimpse:ready', requestTimeoutMs)
		return { ...frame.info }
	}

	return {
		attach(iframe, example) {
			const previous = frames.get(iframe)
			if (previous) closePort(previous)
			frames.set(iframe, {
				iframe,
				info: {
					example,
					framework: null,
					props: {},
					loaded: false,
					ready: false,
					agent: false,
					error: null,
				},
				listeners: new Set(),
				waiters: new Set(),
			})
		},
		attachPort(iframe, example, port) {
			const previous = frames.get(iframe)
			if (previous) closePort(previous)
			const frame: Frame = {
				iframe,
				info: {
					example,
					framework: null,
					props: {},
					loaded: false,
					ready: false,
					agent: false,
					error: null,
				},
				listeners: new Set(),
				waiters: new Set(),
				port,
			}
			const onPortMessage = (event: MessageEvent) => {
				if (frames.get(iframe) !== frame) return
				handleCanvasData(frame, event.data)
			}
			frame.onPortMessage = onPortMessage
			frames.set(iframe, frame)
			port.addEventListener('message', onPortMessage)
			port.start()
		},
		detach(iframe) {
			const frame = frames.get(iframe)
			if (!frame) return
			frames.delete(iframe)
			options.onReadyChange?.()
			closePort(frame)
			failFrame(frame, new Error('Preview closed'))
		},
		reset(iframe, reason) {
			const frame = frames.get(iframe)
			if (!frame) return
			frame.info.loaded = false
			frame.info.agent = false
			frame.info.ready = false
			frame.info.error = null
			options.onReadyChange?.()
			for (const [id, entry] of pending) {
				if (entry.frame === frame) settle(id)?.reject(new Error(reason))
			}
		},
		info: iframe => {
			const frame = frames.get(iframe)
			return frame ? { ...frame.info } : undefined
		},
		send: (iframe, message) => post(must(iframe), message),
		broadcastEnv(env) {
			const crossOrigin = expectedOrigin !== win.location.origin
			for (const frame of frames.values()) {
				if ((crossOrigin || frame.port) && !frame.info.loaded) continue
				post(frame, { type: 'glimpse:set-env', env })
			}
		},
		listen(iframe, listener) {
			const frame = must(iframe)
			frame.listeners.add(listener)
			return () => frame.listeners.delete(listener)
		},
		mount: (iframe, example, framework) =>
			mount(iframe, requestId => ({
				type: 'glimpse:mount',
				id: example,
				...(framework ? { framework } : {}),
				requestId,
			})),
		mountEphemeral: (iframe, { example, ...ephemeral }) =>
			mount(iframe, requestId => ({
				type: 'glimpse:mount-ephemeral',
				id: example,
				...ephemeral,
				requestId,
			})),
		async setProps(iframe, props) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:set-props', props, requestId }),
				'glimpse:state',
				requestTimeoutMs,
			)
			return answer.type === 'glimpse:state' ? { ...answer.props } : {}
		},
		async resetProps(iframe) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:reset-props', requestId }),
				'glimpse:state',
				requestTimeoutMs,
			)
			return answer.type === 'glimpse:state' ? { ...answer.props } : {}
		},
		async setCss(iframe, css) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:set-css', css, requestId }),
				'glimpse:state',
				requestTimeoutMs,
			)
			return answer.type === 'glimpse:state' ? { ...answer.props } : {}
		},
		remount: iframe => mount(iframe, requestId => ({ type: 'glimpse:remount', requestId })),
		async inspect(iframe) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:inspect', requestId }),
				'glimpse:inspection',
				requestTimeoutMs,
			)
			if (answer.type !== 'glimpse:inspection') throw new Error('Unexpected inspection answer')
			return answer.inspection
		},
		async inspectElement(iframe, selector, styles) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({
					type: 'glimpse:inspect-element',
					selector,
					...(styles !== undefined ? { styles } : {}),
					requestId,
				}),
				'glimpse:element-inspection',
				requestTimeoutMs,
			)
			if (answer.type !== 'glimpse:element-inspection')
				throw new Error('Unexpected element inspection answer')
			return answer.inspection
		},
		async snapshotHtml(iframe) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:snapshot-html', requestId }),
				'glimpse:html-snapshot',
				requestTimeoutMs,
			)
			if (answer.type !== 'glimpse:html-snapshot')
				throw new Error('Unexpected html snapshot answer')
			return {
				html: answer.html,
				css: answer.css,
				width: answer.width,
				height: answer.height,
				truncated: answer.truncated,
			}
		},
		async listTokens(iframe, tokenOptions = {}) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({
					type: 'glimpse:list-tokens',
					...(tokenOptions.query !== undefined ? { query: tokenOptions.query } : {}),
					...(tokenOptions.limit !== undefined ? { limit: tokenOptions.limit } : {}),
					requestId,
				}),
				'glimpse:tokens',
				requestTimeoutMs,
			)
			if (answer.type !== 'glimpse:tokens') throw new Error('Unexpected tokens answer')
			return {
				total: answer.total,
				returned: answer.returned,
				tokens: answer.tokens,
			}
		},
		async audit(iframe) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:audit', requestId }),
				'glimpse:audit-result',
				runTimeoutMs,
			)
			if (answer.type !== 'glimpse:audit-result') throw new Error('Unexpected audit answer')
			return answer.report
		},
		highlight(iframe, target) {
			const frame = frames.get(iframe)
			if (!frame) return
			post(frame, { type: 'glimpse:highlight', target })
		},
		async run(iframe, steps, onStep) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const results: StepResult[] = []
			const answer = await ask(
				frame,
				runId => ({ type: 'glimpse:run-steps', runId, steps }),
				'glimpse:run-complete',
				runTimeoutMs,
				{ onStep, steps: results },
			)
			if (answer.type !== 'glimpse:run-complete') throw new Error('Unexpected run answer')
			return {
				ok: answer.ok,
				steps: results,
				inspection: answer.inspection,
				tainted: answer.tainted,
			}
		},
		async agentCall(iframe, tool, input) {
			const frame = await attached(iframe)
			await whenReady(iframe)
			const answer = await ask(
				frame,
				requestId => ({ type: 'glimpse:agent-call', requestId, tool, input }),
				'glimpse:agent-result',
				requestTimeoutMs + 2_000,
			)
			if (answer.type !== 'glimpse:agent-result') throw new Error('Unexpected agent answer')
			if (answer.tainted) throw new PreviewTaintedError(answer.error ?? `Agent ${tool} timed out`)
			if (!answer.ok) throw new Error(answer.error ?? `Agent ${tool} failed`)
			return answer.result
		},
		whenReady,
		whenLoaded,
		ingest,
		dispose() {
			disposed = true
			win.removeEventListener('message', onMessage)
			for (const frame of frames.values()) {
				closePort(frame)
				failFrame(frame, new Error('Workbench closed'))
			}
			frames.clear()
		},
	}
}
