import type { MountContext, PreviewModule, Renderer } from '../renderers/contract.js'
import { ROOT_ATTRIBUTE, applyEnv, watchShadowEnv } from './env.js'
import { INTERNAL_ATTRIBUTE, hidesSelf, inspect, inspectElement, nameOf } from './inspect.js'
import { type AgentBridge, abortable, runStep } from './interact.js'
import {
	type A11yReport,
	type A11yRuntimeConfig,
	type AgentTool,
	type CanvasEnv,
	type CanvasMessage,
	type ControlSpec,
	DEFAULT_ENV,
	type HostMessage,
	type HtmlSnapshot,
	type JsonValue,
	MAX_CSS_SNAPSHOT,
	MAX_ERROR_LENGTH,
	MAX_FIT_HEIGHT,
	MAX_HEIGHT,
	MAX_HTML_SNAPSHOT,
	MAX_LINK_HREF,
	type PropsPayload,
	type Step,
	checkProps,
	decodeA11yReport,
	decodeControlSpecs,
	decodeHostMessage,
	decodeJson,
	decodeProps,
	isHttpOrigin,
} from './protocol.js'
import { createLinkStatus } from './link-status.js'
import { collectCssTokens } from './tokens.js'

const EPHEMERAL_CSS_ATTR = 'data-glimpse-ephemeral-css'

function clipError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error)
	return raw.length <= MAX_ERROR_LENGTH ? raw : `${raw.slice(0, MAX_ERROR_LENGTH - 1)}…`
}

export interface RouteVariant {
	entry: string
	css: string | null
	props: PropsPayload
	controls: ControlSpec[]
}
export type Routes = Record<
	string,
	{ primary: string; links?: 'simulate'; wrap?: boolean; variants: Record<string, RouteVariant> }
>

export interface CanvasOptions {
	routes: Routes
	root: HTMLElement
	window: Window
	parent?: { postMessage(message: CanvasMessage, targetOrigin: string): void } | undefined
	port?: MessagePort | undefined
	shellOrigin?: string | undefined
	load?: (url: string) => Promise<unknown>
	loadA11y?: (url: string) => Promise<unknown>
	a11y?: A11yRuntimeConfig | null | undefined
	preview?: PreviewModule | undefined
	env?: CanvasEnv
	stepTimeoutMs?: number
	runTimeoutMs?: number
	agentTimeoutMs?: number
	fit?: boolean
}

const RUN_TIMEOUT_MS = 15_000
const AGENT_TIMEOUT_MS = 10_000
const STYLESHEET_TIMEOUT_MS = 10_000

interface Mounted {
	id: string
	framework: string
	renderer: Renderer
	handle: unknown
	cleanup?: (() => void | Promise<void>) | undefined
	defaults: PropsPayload
	props: PropsPayload
	controls: ControlSpec[]
	link?: HTMLLinkElement | undefined
	sandbox?: SandboxMountTarget | undefined
	entry: string
}

const AGENT_KEY = 'glimpseAgent'
export const TAINTED_MESSAGE =
	'This preview is tainted: an action outlived its deadline and may still change it. Reload it.'

export interface SandboxMountTarget {
	simulateLinks?: boolean
	wrap?: boolean
	id: string
	framework: string
	renderer: Renderer
	module: Record<string, unknown>
	props: PropsPayload
	controls: ControlSpec[]
}

export interface Canvas {
	mount(id: string, framework?: string): Promise<void>
	mountSandbox(target: SandboxMountTarget): Promise<void>
	audit(): Promise<A11yReport>
	dispose(): Promise<void>
}

export function createCanvas(options: CanvasOptions): Canvas {
	const { routes, root, window: win, parent, port } = options
	if (options.shellOrigin !== undefined && !isHttpOrigin(options.shellOrigin)) {
		throw new Error(`Invalid shellOrigin: ${JSON.stringify(options.shellOrigin)}`)
	}
	const expectedShellOrigin = options.shellOrigin ?? win.location.origin
	const hasHost = Boolean(parent || port)
	const doc = root.ownerDocument
	const scope = doc.body
	let env: CanvasEnv = { ...DEFAULT_ENV, ...options.env }
	applyEnv(doc, env)
	root.setAttribute(ROOT_ATTRIBUTE, '')
	let clearShadowEnv = watchShadowEnv(root, env)
	if (hasHost) doc.documentElement.setAttribute('data-glimpse-embedded', '')
	const load = options.load ?? ((url: string) => import(/* @vite-ignore */ url) as Promise<unknown>)
	const loadA11y = options.loadA11y ?? load
	const a11yConfig = options.a11y ?? null
	let a11yRunnerPromise: Promise<(...args: unknown[]) => unknown> | null = null
	let highlightEl: HTMLElement | null = null
	let current: Mounted | undefined
	let renderError: Error | undefined
	let running: AbortController | undefined
	let queue: Promise<void> = Promise.resolve()

	const applyEphemeralCss = (css: string) => {
		let style = doc.head.querySelector<HTMLStyleElement>(`style[${EPHEMERAL_CSS_ATTR}]`)
		const trimmed = css.trim()
		if (trimmed === '') {
			style?.remove()
			return
		}
		if (!style) {
			style = doc.createElement('style')
			style.setAttribute(EPHEMERAL_CSS_ATTR, '')
			doc.head.append(style)
		}
		style.textContent = trimmed
	}

	const clearHighlight = () => {
		highlightEl?.remove()
		highlightEl = null
	}

	const applyHighlight = (target: string[] | null) => {
		clearHighlight()
		if (!target || target.length === 0) return
		const el = resolveHighlightTarget(doc, target)
		if (!el) return
		const rect = el.getBoundingClientRect()
		if (rect.width <= 0 && rect.height <= 0) return
		const box = doc.createElement('div')
		box.setAttribute(INTERNAL_ATTRIBUTE, '')
		box.setAttribute('aria-hidden', 'true')
		box.style.position = 'fixed'
		box.style.left = `${rect.left}px`
		box.style.top = `${rect.top}px`
		box.style.width = `${rect.width}px`
		box.style.height = `${rect.height}px`
		box.style.pointerEvents = 'none'
		box.style.zIndex = '2147483647'
		box.style.boxSizing = 'border-box'
		box.style.border = '2px solid #e11d48'
		box.style.background = 'rgba(225, 29, 72, 0.14)'
		box.style.borderRadius = '4px'
		doc.body.append(box)
		highlightEl = box
	}

	function assertHealthy() {
		if (renderError) throw renderError
	}

	async function audit(): Promise<A11yReport> {
		assertHealthy()
		if (!a11yConfig) {
			return {
				available: false,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: 'Install axe-core to run accessibility audits.',
			}
		}
		try {
			const resolveA11yUrl = (entry: string): string => {
				if (options.loadA11y) return entry
				return new URL(entry, doc.baseURI).href
			}
			a11yRunnerPromise ??= Promise.resolve(loadA11y(resolveA11yUrl(a11yConfig.entry))).then(
				loaded => {
					const fn: unknown = isObject(loaded) ? loaded['runA11yAudit'] : undefined
					if (typeof fn !== 'function') {
						a11yRunnerPromise = null
						throw new Error('Accessibility runner module does not export runA11yAudit')
					}
					return (...args: unknown[]): unknown => Reflect.apply(fn, undefined, args)
				},
			)
			const runA11yAudit = await a11yRunnerPromise
			if (typeof doc.getAnimations === 'function') {
				for (const anim of doc.getAnimations()) {
					const iterations = anim.effect?.getComputedTiming().iterations
					if (iterations !== Infinity) {
						try {
							anim.finish()
						} catch {}
					}
				}
			}
			const raw: unknown = await Promise.resolve(
				runA11yAudit(doc, {
					tags: a11yConfig.tags,
					disabledRules: a11yConfig.disabledRules,
				}),
			)
			assertHealthy()
			const decoded = decodeA11yReport(raw)
			if (!decoded) throw new Error('Accessibility runner returned an invalid report')
			return decoded
		} catch (error) {
			a11yRunnerPromise = null
			return {
				available: true,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: clipError(error),
			}
		}
	}

	const enqueue = (task: () => Promise<void>): Promise<void> => {
		const run = queue.then(task)
		queue = run.catch(() => {})
		return run
	}
	const post = (message: CanvasMessage) => {
		if (port) port.postMessage(message)
		else parent?.postMessage(message, expectedShellOrigin)
	}
	let announcer: ReturnType<typeof createLinkStatus> | undefined
	let standaloneStatus: ReturnType<typeof createLinkStatus> | undefined
	const onLink = (event: MouseEvent) => {
		if (event.defaultPrevented || (event.type === 'auxclick' && event.button !== 1)) return
		const link = event
			.composedPath()
			.find((node): node is Element => node instanceof Element && node.matches('a[href]'))
		if (!link) return
		event.preventDefault()
		const name = nameOf(link)
		const href = (link.getAttribute('href') ?? '').slice(0, MAX_LINK_HREF)
		announcer?.show({ name, href })
		if (hasHost) post({ type: 'glimpse:simulated-link', name, href })
		else standaloneStatus?.show({ name, href })
	}

	function simulateLinks() {
		announcer = createLinkStatus(doc, 'announcer')
		announcer.el.setAttribute(INTERNAL_ATTRIBUTE, '')
		doc.body.append(announcer.el)
		if (!hasHost) {
			standaloneStatus = createLinkStatus(doc)
			standaloneStatus.el.setAttribute(INTERNAL_ATTRIBUTE, '')
			doc.body.append(standaloneStatus.el)
		}
		doc.addEventListener('click', onLink, true)
		doc.addEventListener('auxclick', onLink, true)
	}

	const fail = (error: unknown, requestId: string | null = null) =>
		post({
			type: 'glimpse:error',
			message: clipError(error),
			requestId,
			code: error instanceof StylesheetLoadError ? 'stylesheet' : 'render',
		})

	const onRenderError = (event: Event) => {
		if (!(event instanceof CustomEvent) || !current || renderError) return
		renderError = new Error(clipError(event.detail))
		running?.abort(renderError)
		fail(renderError)
	}
	root.addEventListener('glimpse:render-error', onRenderError)

	const agentsByEntry = new Map<string, unknown>()
	const clearAgent = () => Reflect.deleteProperty(win, AGENT_KEY)
	let tainted = false
	let swapping = false
	const isWrapped = (id: string, sandbox?: SandboxMountTarget): boolean =>
		sandbox ? sandbox.wrap !== false : routes[id]?.wrap !== false
	const mountContext = (id: string, framework: string, wrapped = true): MountContext => ({
		exampleId: id,
		framework,
		theme: env.theme,
		dir: env.dir,
		preview: wrapped ? options.preview : undefined,
	})

	async function unmount() {
		doc.removeEventListener('click', onLink, true)
		doc.removeEventListener('auxclick', onLink, true)
		announcer?.clear()
		announcer?.el.remove()
		announcer = undefined
		standaloneStatus?.clear()
		standaloneStatus?.el.remove()
		standaloneStatus = undefined
		clearHighlight()
		const mounted = current
		current = undefined
		renderError = undefined
		try {
			if (!mounted) return
			try {
				await mounted.renderer.unmount(mounted.handle)
			} finally {
				await mounted.cleanup?.()
			}
		} finally {
			mounted?.link?.remove()
			if (mounted && new URL(mounted.entry).pathname.startsWith('/__glimpse/ephemeral/'))
				agentsByEntry.delete(mounted.entry)
			clearAgent()
		}
	}

	async function mountResolved(
		target: SandboxMountTarget | (RouteVariant & { id: string; framework: string }),
		requestId: string | null = null,
		ephemeral = false,
	) {
		const { id, framework, controls } = target
		const sandbox = 'renderer' in target ? target : undefined
		const entry = 'entry' in target ? target.entry : `sandbox:${id}:${framework}`
		const previousAgent: unknown = Reflect.get(win, AGENT_KEY)
		let link: HTMLLinkElement | undefined
		let cleanup: Mounted['cleanup']
		const props = { ...target.props }
		const abort = new AbortController()
		try {
			let ready: Promise<void> | undefined
			if ('css' in target && target.css) {
				link = doc.createElement('link')
				link.rel = 'stylesheet'
				link.href = target.css
				ready = waitForStylesheet(link, win, abort.signal, target.css)
				doc.head.append(link)
				if (link.sheet) abort.abort()
			}
			const { renderer, module } =
				sandbox ?? decodeEntry((await Promise.all([load(entry), ready]))[0])
			const evaluated: unknown = Reflect.get(win, AGENT_KEY)
			if (evaluated !== undefined && ((sandbox && !current) || evaluated !== previousAgent))
				agentsByEntry.set(entry, evaluated)
			swapping = true
			await unmount()
			const wrapped = isWrapped(id, sandbox)
			const context = mountContext(id, framework, wrapped)
			const setup = wrapped
				? await options.preview?.setup?.({
						container: root,
						props: { ...props },
						exampleId: id,
						framework,
						theme: env.theme,
						dir: env.dir,
					})
				: undefined
			if (typeof setup === 'function') cleanup = setup
			const handle = await renderer.mount(root, module, props, context)
			const registered: unknown = Reflect.get(win, AGENT_KEY)
			if (registered !== undefined) agentsByEntry.set(entry, registered)
			else if (agentsByEntry.has(entry)) Reflect.set(win, AGENT_KEY, agentsByEntry.get(entry))
			current = {
				id,
				framework,
				renderer,
				handle,
				cleanup,
				defaults: { ...props },
				props,
				controls,
				link,
				entry,
				sandbox,
			}
		} catch (error) {
			abort.abort()
			link?.remove()
			if (
				!swapping &&
				ephemeral &&
				current?.id === id &&
				current.framework === framework &&
				!renderError
			) {
				if (previousAgent === undefined) clearAgent()
				else Reflect.set(win, AGENT_KEY, previousAgent)
				post({
					type: 'glimpse:error',
					message: clipError(error),
					requestId,
					code: 'preserved',
				})
				return
			}
			try {
				await cleanup?.()
			} finally {
				await unmount()
			}
			throw error
		} finally {
			swapping = false
		}
		if (sandbox ? sandbox.simulateLinks : routes[id]?.links === 'simulate') simulateLinks()
		post({
			type: 'glimpse:ready',
			id,
			framework,
			props: { ...props },
			requestId,
			agent: Boolean(currentAgent()),
		})
		measureSoon()
	}

	async function mount(
		id: string,
		framework?: string,
		requestId: string | null = null,
	): Promise<void> {
		const example = Object.hasOwn(routes, id) ? routes[id] : undefined
		if (!example) throw new Error(`Unknown example "${id}"`)
		const fw =
			framework !== undefined && Object.hasOwn(example.variants, framework)
				? framework
				: example.primary
		const variant = example.variants[fw]
		if (!variant) throw new Error(`Example "${id}" has no live variant`)
		await mountResolved(
			{
				id,
				framework: fw,
				entry: new URL(variant.entry, doc.baseURI).href,
				css: variant.css ? new URL(variant.css, doc.baseURI).href : null,
				props: variant.props,
				controls: variant.controls,
			},
			requestId,
		)
	}

	async function mountEphemeral(
		message: Extract<HostMessage, { type: 'glimpse:mount-ephemeral' }>,
		requestId: string | null,
	): Promise<void> {
		const example = Object.hasOwn(routes, message.id) ? routes[message.id] : undefined
		if (!example) throw new Error(`Unknown example "${message.id}"`)
		if (!Object.hasOwn(example.variants, message.framework))
			throw new Error(`Example "${message.id}" has no live "${message.framework}" variant`)
		const entryUrl = new URL(message.entryUrl, win.location.origin)
		if (entryUrl.origin !== win.location.origin)
			throw new Error('Refusing to mount cross-origin ephemeral entry')
		let cssHref: string | null = null
		if (message.cssUrl !== null) {
			const cssUrl = new URL(message.cssUrl, win.location.origin)
			if (cssUrl.origin !== win.location.origin)
				throw new Error('Refusing to load cross-origin ephemeral stylesheet')
			cssHref = cssUrl.href
		}
		await mountResolved(
			{
				id: message.id,
				framework: message.framework,
				entry: entryUrl.href,
				css: cssHref,
				props: message.props,
				controls: message.controls,
			},
			requestId,
			true,
		)
	}

	const postState = (requestId: string | null) =>
		post({
			type: 'glimpse:state',
			id: current?.id ?? null,
			framework: current?.framework ?? null,
			props: { ...current?.props },
			requestId,
		})

	async function setProps(props: PropsPayload): Promise<void> {
		if (!current) throw new Error('No example mounted')
		const mounted = current
		await mounted.renderer.update(
			mounted.handle,
			{ ...props },
			mountContext(mounted.id, mounted.framework, isWrapped(mounted.id, mounted.sandbox)),
		)
		mounted.props = props
	}

	function currentAgent(): unknown {
		if (!current) return undefined
		const candidate: unknown = Reflect.get(win, AGENT_KEY)
		if (candidate !== undefined) agentsByEntry.set(current.entry, candidate)
		return candidate
	}

	function agent(): AgentBridge | undefined {
		const candidate = currentAgent()
		if (!isObject(candidate) || typeof candidate['act'] !== 'function') return undefined
		const actFn = candidate['act']
		return {
			act: input => {
				const result: unknown = Reflect.apply(actFn, candidate, [input])
				return Promise.resolve(result)
			},
		}
	}

	async function agentCall(tool: AgentTool, input: JsonValue): Promise<JsonValue> {
		const candidate = currentAgent()
		const method = isObject(candidate) ? candidate[tool] : undefined
		if (!isObject(candidate) || typeof method !== 'function')
			throw new Error(`This preview exposes no agent with "${tool}" (window.glimpseAgent)`)
		const controller = new AbortController()
		const timeoutMs = options.agentTimeoutMs ?? AGENT_TIMEOUT_MS
		const timer = win.setTimeout(
			() => controller.abort(new Error(`Agent ${tool} timed out after ${timeoutMs}ms`)),
			timeoutMs,
		)
		try {
			const args = tool === 'snapshot' ? [] : [input]
			let raw: unknown
			try {
				raw = await abortable(
					Promise.resolve(Reflect.apply(method, candidate, args)),
					controller.signal,
				)
			} catch (error) {
				if (controller.signal.aborted) tainted = true
				throw error
			}
			const result = decodeJson(raw, { omitUndefined: true })
			if (result === undefined)
				throw new Error(`Agent ${tool} returned an unsupported or oversized value`)
			return result
		} finally {
			win.clearTimeout(timer)
		}
	}

	async function runSteps(runId: string, steps: Step[], timeoutOverrideMs?: number): Promise<void> {
		const runTimeoutMs = timeoutOverrideMs ?? options.runTimeoutMs ?? RUN_TIMEOUT_MS
		const controller = new AbortController()
		const deadline = win.setTimeout(
			() => controller.abort(new Error(`Timed out after ${runTimeoutMs}ms`)),
			runTimeoutMs,
		)
		let ok = true
		let stepError: Error | undefined
		const onStepError = (event: ErrorEvent | PromiseRejectionEvent) => {
			if (event.defaultPrevented) return
			if ('message' in event && event.message.startsWith('ResizeObserver loop')) return
			const reason: unknown = 'reason' in event ? event.reason : (event.error ?? event.message)
			stepError ??= new Error(clipError(reason))
		}
		win.addEventListener('error', onStepError)
		win.addEventListener('unhandledrejection', onStepError)
		running = controller
		if (renderError) controller.abort(renderError)
		try {
			for (const [index, step] of steps.entries()) {
				try {
					if (!current) throw new Error('No example mounted')
					await runStep(step, {
						root: scope,
						agent: agent(),
						signal: controller.signal,
						...(options.stepTimeoutMs === undefined ? {} : { timeoutMs: options.stepTimeoutMs }),
					})
					controller.signal.throwIfAborted()
					if (stepError) throw stepError
					post({ type: 'glimpse:step', runId, index, ok: true, error: null })
				} catch (error) {
					ok = false
					if (controller.signal.aborted && 'act' in step) tainted = true
					post({ type: 'glimpse:step', runId, index, ok: false, error: clipError(error) })
					break
				}
			}
		} finally {
			win.removeEventListener('error', onStepError)
			win.removeEventListener('unhandledrejection', onStepError)
			running = undefined
			win.clearTimeout(deadline)
		}
		post({ type: 'glimpse:run-complete', runId, ok, inspection: inspect(scope), tainted })
	}

	function refuseTainted(message: HostMessage): void {
		if (message.type === 'glimpse:set-env' || message.type === 'glimpse:highlight') return
		if (message.type === 'glimpse:run-steps') {
			post({
				type: 'glimpse:step',
				runId: message.runId,
				index: 0,
				ok: false,
				error: TAINTED_MESSAGE,
			})
			post({
				type: 'glimpse:run-complete',
				runId: message.runId,
				ok: false,
				inspection: inspect(scope),
				tainted: true,
			})
			return
		}
		if (message.type === 'glimpse:agent-call') {
			post({
				type: 'glimpse:agent-result',
				requestId: message.requestId,
				ok: false,
				result: null,
				error: TAINTED_MESSAGE,
				tainted: true,
			})
			return
		}
		throw new Error(TAINTED_MESSAGE)
	}

	const handleHostData = (data: unknown) => {
		const message = decodeHostMessage(data)
		if (!message) {
			post({
				type: 'glimpse:error',
				message: 'Rejected malformed message',
				requestId: null,
				code: 'render',
			})
			return
		}
		const requestId = 'requestId' in message ? (message.requestId ?? null) : null
		enqueue(async () => {
			if (tainted) {
				refuseTainted(message)
				return
			}
			switch (message.type) {
				case 'glimpse:mount':
					await mount(message.id, message.framework, requestId)
					return
				case 'glimpse:mount-ephemeral':
					await mountEphemeral(message, requestId)
					return
				case 'glimpse:set-css': {
					applyEphemeralCss(message.css)
					measureSoon()
					postState(requestId)
					return
				}
				case 'glimpse:remount': {
					if (current?.sandbox) {
						await mountResolved(current.sandbox, requestId)
						return
					}
					if (!current) throw new Error('No example mounted')
					await mount(current.id, current.framework, requestId)
					return
				}
				case 'glimpse:list-tokens': {
					const result = collectCssTokens(doc, {
						...(message.query !== undefined ? { query: message.query } : {}),
						...(message.limit !== undefined ? { limit: message.limit } : {}),
					})
					post({ type: 'glimpse:tokens', ...result, requestId })
					return
				}
				case 'glimpse:set-props': {
					if (!current) throw new Error('No example mounted')
					const problem = checkProps(current.controls, message.props)
					if (problem) throw new Error(`Rejected props: ${problem}`)
					await setProps({ ...current.props, ...message.props })
					postState(requestId)
					return
				}
				case 'glimpse:reset-props':
					if (!current) throw new Error('No example mounted')
					await setProps({ ...current.defaults })
					postState(requestId)
					return
				case 'glimpse:get-state':
					postState(requestId)
					return
				case 'glimpse:set-env': {
					const envChanged =
						(message.env.theme !== undefined && message.env.theme !== env.theme) ||
						(message.env.dir !== undefined && message.env.dir !== env.dir)
					env = { ...env, ...message.env }
					applyEnv(doc, env)
					if (
						envChanged &&
						current &&
						isWrapped(current.id, current.sandbox) &&
						(options.preview?.wrapReact || options.preview?.wrap)
					) {
						await current.renderer.update(
							current.handle,
							{ ...current.props },
							mountContext(current.id, current.framework, true),
						)
					}
					clearShadowEnv()
					clearShadowEnv = watchShadowEnv(root, env)
					return
				}
				case 'glimpse:run-steps':
					await runSteps(message.runId, message.steps, message.timeoutMs)
					return
				case 'glimpse:inspect':
					post({ type: 'glimpse:inspection', inspection: inspect(scope), requestId })
					return
				case 'glimpse:inspect-element':
					post({
						type: 'glimpse:element-inspection',
						inspection: inspectElement(scope, message.selector, message.styles),
						requestId,
					})
					return
				case 'glimpse:snapshot-html': {
					const snap = captureHtmlSnapshot(root, doc)
					post({ type: 'glimpse:html-snapshot', ...snap, requestId })
					return
				}
				case 'glimpse:audit':
					post({ type: 'glimpse:audit-result', report: await audit(), requestId })
					return
				case 'glimpse:highlight':
					applyHighlight(message.target)
					return
				case 'glimpse:agent-call': {
					const id = message.requestId
					try {
						const result = await agentCall(message.tool, message.input)
						post({
							type: 'glimpse:agent-result',
							requestId: id,
							ok: true,
							result,
							error: null,
							tainted: false,
						})
						return
					} catch (error) {
						post({
							type: 'glimpse:agent-result',
							requestId: id,
							ok: false,
							result: null,
							error: clipError(error),
							tainted,
						})
						return
					}
				}
			}
		}).catch((error: unknown) => fail(error, requestId))
	}

	const onMessage = (event: MessageEvent) => {
		if (!parent || event.source !== parent || event.origin !== expectedShellOrigin) return
		handleHostData(event.data)
	}
	const onPortMessage = (event: MessageEvent) => {
		handleHostData(event.data)
	}
	const onKeydown = (event: KeyboardEvent) => {
		if (
			(running && !event.isTrusted) ||
			event.defaultPrevented ||
			event.isComposing ||
			event.repeat ||
			!event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			(event.code !== 'Period' && event.key !== '.')
		) {
			return
		}
		event.preventDefault()
		post({ type: 'glimpse:exit-preview' })
	}
	if (hasHost) win.addEventListener('keydown', onKeydown, true)
	if (port) {
		port.addEventListener('message', onPortMessage)
		port.start()
	} else {
		win.addEventListener('message', onMessage)
	}

	const fit = Boolean(hasHost && options.fit)
	let lastHeight = -1
	const contentHeight = () => {
		const rect = root.getBoundingClientRect()
		let bottom = Math.max(rect.bottom, rect.top + root.scrollHeight)
		for (const el of doc.body.children) {
			if (el === root || hidesSelf(el) || win.getComputedStyle(el).position === 'fixed') continue
			bottom = Math.max(bottom, el.getBoundingClientRect().bottom)
		}
		const measured = Math.ceil(bottom + win.scrollY)
		return Number.isFinite(measured) ? Math.min(MAX_HEIGHT, Math.max(0, measured)) : 0
	}
	const reportHeight = () => {
		if (swapping) return
		const height = contentHeight()
		if (fit) doc.documentElement.toggleAttribute('data-glimpse-fit', height <= MAX_FIT_HEIGHT)
		if (height === lastHeight) return
		lastHeight = height
		post({ type: 'glimpse:height', height })
	}
	if (fit) doc.documentElement.setAttribute('data-glimpse-fit', '')
	const resizeObserver =
		hasHost && typeof ResizeObserver === 'function' ? new ResizeObserver(reportHeight) : null
	resizeObserver?.observe(root)
	resizeObserver?.observe(doc.body)
	const mutationObserver =
		hasHost && typeof MutationObserver === 'function' ? new MutationObserver(reportHeight) : null
	mutationObserver?.observe(doc.body, {
		childList: true,
		subtree: true,
		attributes: true,
	})
	const measureSoon = () => {
		if (!hasHost) return
		queueMicrotask(reportHeight)
		if (typeof win.requestAnimationFrame === 'function')
			win.requestAnimationFrame(() => win.requestAnimationFrame(reportHeight))
	}

	return {
		mount: (id, framework) =>
			enqueue(() => mount(id, framework)).catch((error: unknown) => {
				fail(error)
				throw error
			}),
		mountSandbox: target =>
			enqueue(() => mountResolved(target)).catch((error: unknown) => {
				fail(error)
				throw error
			}),
		audit: () => {
			let result: A11yReport = {
				available: false,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: null,
			}
			return enqueue(async () => {
				result = await audit()
			}).then(() => result)
		},
		dispose: () => {
			clearHighlight()
			root.removeEventListener('glimpse:render-error', onRenderError)
			if (hasHost) win.removeEventListener('keydown', onKeydown, true)
			if (port) {
				port.removeEventListener('message', onPortMessage)
				port.close()
			} else {
				win.removeEventListener('message', onMessage)
			}
			clearShadowEnv()
			resizeObserver?.disconnect()
			mutationObserver?.disconnect()
			return enqueue(unmount)
		},
	}
}

interface Queryable {
	querySelector(selector: string): Element | null
}

function isQueryable(value: unknown): value is Queryable {
	return (
		typeof value === 'object' &&
		value !== null &&
		'querySelector' in value &&
		typeof value.querySelector === 'function'
	)
}

function resolveHighlightTarget(doc: Document, target: readonly string[]): Element | null {
	let root: Queryable | null = doc
	let found: Element | null = null
	for (let i = 0; i < target.length; i++) {
		const selector = target[i]
		if (!root || !selector) return null
		try {
			found = root.querySelector(selector)
		} catch {
			return null
		}
		if (!found) return null
		if (i < target.length - 1) {
			if (found.shadowRoot) {
				root = found.shadowRoot
			} else if (found.localName === 'iframe') {
				try {
					const frameDoc: unknown = 'contentDocument' in found ? found.contentDocument : null
					root = isQueryable(frameDoc) ? frameDoc : null
				} catch {
					return null
				}
			} else {
				return null
			}
		}
	}
	return found
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

class StylesheetLoadError extends Error {
	override name = 'StylesheetLoadError'
}

function waitForStylesheet(
	link: HTMLLinkElement,
	win: Window,
	signal: AbortSignal,
	href: string,
): Promise<void> {
	if (link.sheet || signal.aborted) return Promise.resolve()
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			win.clearTimeout(timer)
			link.removeEventListener('load', onLoad)
			link.removeEventListener('error', onError)
			signal.removeEventListener('abort', onAbort)
		}
		const onLoad = () => {
			cleanup()
			resolve()
		}
		const onError = () => {
			cleanup()
			reject(new StylesheetLoadError(`Failed to load stylesheet "${href}"`))
		}
		const onAbort = () => {
			cleanup()
			resolve()
		}
		const timer = win.setTimeout(() => {
			cleanup()
			reject(
				new StylesheetLoadError(
					`Timed out after ${STYLESHEET_TIMEOUT_MS}ms loading stylesheet "${href}"`,
				),
			)
		}, STYLESHEET_TIMEOUT_MS)
		link.addEventListener('load', onLoad, { once: true })
		link.addEventListener('error', onError, { once: true })
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

const DANGEROUS_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'base', 'meta'])
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster'])

function isDangerousUrl(value: string): boolean {
	// Strip ASCII control characters (<= 0x20) before scheme check
	let normalized = ''
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code > 0x20) normalized += value[i]
	}
	const lower = normalized.toLowerCase()
	return (
		lower.startsWith('javascript:') ||
		lower.startsWith('vbscript:') ||
		lower.startsWith('data:text/html')
	)
}

function snapshotMarkup(root: HTMLElement, doc: Document) {
	const inert = doc.implementation.createHTMLDocument()
	const container = inert.createElement('div')
	const adopted = new Set<CSSStyleSheet>()
	const pending: { source: Node; parent: ParentNode }[] = [{ source: root, parent: container }]
	const enqueue = (nodes: Iterable<Node>, parent: ParentNode) => {
		for (const source of nodes) pending.push({ source, parent })
	}
	for (const { source, parent } of pending) {
		if (!(source instanceof Element)) {
			parent.append(inert.importNode(source, false))
			continue
		}
		if (
			DANGEROUS_TAGS.has(source.localName.toLowerCase()) ||
			source.hasAttribute(INTERNAL_ATTRIBUTE) ||
			source.hasAttribute('data-glimpse-env')
		)
			continue
		const copy = source === root ? container : inert.importNode(source, false)
		for (const attr of Array.from(copy.attributes)) {
			const name = attr.name.toLowerCase()
			if (name.startsWith('on') || (URL_ATTRS.has(name) && isDangerousUrl(attr.value))) {
				copy.removeAttribute(attr.name)
			}
		}
		if (source !== root) parent.append(copy)
		if (source instanceof HTMLInputElement) {
			if (source.type === 'password' || source.type === 'file') copy.removeAttribute('value')
			else copy.setAttribute('value', source.value)
			copy.toggleAttribute('checked', source.checked)
		} else if (source instanceof HTMLOptionElement) {
			copy.toggleAttribute('selected', source.selected)
		} else if (source instanceof HTMLTextAreaElement) {
			copy.textContent = source.value
			continue
		} else if (source.localName === 'style') {
			copy.textContent = source.textContent.replace(/<\/style/gi, '<\\/style')
			continue
		} else if (source instanceof HTMLTemplateElement && copy instanceof HTMLTemplateElement) {
			enqueue(source.content.childNodes, copy.content)
			continue
		}
		const shadow = source.shadowRoot
		if (shadow) {
			const template = inert.createElement('template')
			template.setAttribute('shadowrootmode', 'open')
			copy.append(template)
			enqueue(shadow.childNodes, template.content)
			for (const sheet of shadow.adoptedStyleSheets ?? []) {
				adopted.add(sheet)
				const style = inert.createElement('style')
				style.textContent = Array.from(sheet.cssRules, rule => rule.cssText).join('\n')
				enqueue([style], template.content)
			}
		}
		enqueue(source.childNodes, copy)
		if (source === root && root !== doc.body) {
			for (const sibling of doc.body.children) {
				if (sibling.contains(root) || sibling.matches('style, link, script')) continue
				pending.push({ source: sibling, parent: container })
			}
		}
	}
	return { html: container.innerHTML, adopted }
}

function captureHtmlSnapshot(root: HTMLElement, doc: Document): HtmlSnapshot {
	const { html: safeHtml, adopted } = snapshotMarkup(root, doc)
	const cssChunks: string[] = []
	let cssChars = 0
	let truncated = false
	outer: for (const sheet of [...doc.styleSheets, ...adopted]) {
		const owner = sheet.ownerNode
		if (
			owner instanceof Element &&
			(owner.id === 'glimpse-canvas-base' ||
				owner.id === 'glimpse-env' ||
				owner.hasAttribute('data-glimpse-internal'))
		) {
			continue
		}
		try {
			const rules = sheet.cssRules
			if (!rules) continue
			for (const rule of Array.from(rules)) {
				// The shell inserts this CSS globally. Shadow rules are active only in their templates.
				const text = adopted.has(sheet) ? `@media not all { ${rule.cssText} }` : rule.cssText
				const needed = (cssChunks.length > 0 ? 1 : 0) + text.length
				if (cssChars + needed > MAX_CSS_SNAPSHOT) {
					const remaining = MAX_CSS_SNAPSHOT - cssChars - (cssChunks.length > 0 ? 1 : 0)
					if (remaining > 0) cssChunks.push(text.slice(0, remaining))
					truncated = true
					break outer
				}
				cssChunks.push(text)
				cssChars += needed
			}
		} catch {
			// Cross-origin stylesheet — skip
		}
	}
	const css = cssChunks.join('\n')

	const html =
		safeHtml.length > MAX_HTML_SNAPSHOT
			? ((truncated = true), safeHtml.slice(0, MAX_HTML_SNAPSHOT))
			: safeHtml

	const rect = root.getBoundingClientRect()
	const width = Math.min(MAX_HEIGHT, Math.max(0, Math.round(rect.width || root.scrollWidth || 0)))
	const height = Math.min(
		MAX_HEIGHT,
		Math.max(0, Math.round(rect.height || root.scrollHeight || 0)),
	)

	return { html, css, width, height, truncated }
}

export function isRenderer(v: unknown): v is Renderer {
	return (
		isObject(v) &&
		typeof v['mount'] === 'function' &&
		typeof v['update'] === 'function' &&
		typeof v['unmount'] === 'function'
	)
}

function decodeEntry(entry: unknown): { renderer: Renderer; module: Record<string, unknown> } {
	const value = isObject(entry) ? entry['default'] : undefined
	const renderer = isObject(value) ? value['renderer'] : undefined
	const module = isObject(value) ? value['module'] : undefined
	if (!isRenderer(renderer) || !isObject(module))
		throw new Error('Example chunk does not export { renderer, module }')
	return { renderer, module }
}

export function decodeRoutes(value: unknown): Routes {
	if (!isObject(value)) throw new Error('Invalid canvas routes')
	const routes: Routes = {}
	for (const [id, example] of Object.entries(value)) {
		if (
			!isObject(example) ||
			typeof example['primary'] !== 'string' ||
			(example['links'] !== undefined && example['links'] !== 'simulate') ||
			(example['wrap'] !== undefined && typeof example['wrap'] !== 'boolean') ||
			!isObject(example['variants'])
		)
			throw new Error(`Invalid route "${id}"`)
		const variants: Record<string, RouteVariant> = {}
		for (const [fw, v] of Object.entries(example['variants'])) {
			const props = isObject(v) ? decodeProps(v['props']) : null
			const controls = isObject(v) ? decodeControlSpecs(v['controls']) : null
			if (
				!isObject(v) ||
				typeof v['entry'] !== 'string' ||
				(v['css'] !== null && typeof v['css'] !== 'string') ||
				!props ||
				!controls
			) {
				throw new Error(`Invalid route "${id}" (${fw})`)
			}
			variants[fw] = { entry: v['entry'], css: v['css'], props, controls }
		}
		routes[id] = {
			primary: example['primary'],
			links: example['links'],
			...(example['wrap'] === false ? { wrap: false } : {}),
			variants,
		}
	}
	return routes
}
