import { createLinkStatus } from '../runtime/link-status.js'
import { envToSearch } from '../runtime/env.js'
import {
	type CanvasEnv,
	MAX_FIT_HEIGHT,
	MIN_FIT_HEIGHT,
	type PropsPayload,
	checkProps,
	decodeProps,
	toControlSpecs,
} from '../runtime/protocol.js'
import type { ShellExample, ShellVariant } from '../shell-data.js'
import type { PreviewInfo } from './bridge.js'
import type { Ctx, Specimen } from './context.js'
import { copyButtons, copyText, frameworkLabel, h, icon, segmented } from './dom.js'
import { editorActionTitle } from './editor.js'
import type { EphemeralEdit } from './playground.js'
import { type SandboxCompiledBundle, createSandboxFrame, stripRemoteFontFaces } from './sandbox.js'

const MIN_HEIGHT = MIN_FIT_HEIGHT
export const MIN_PREVIEW_WIDTH = 320

function declaredDefaults(edit: EphemeralEdit): PropsPayload {
	const defaults: PropsPayload = {}
	for (const c of edit.controls) {
		if (c.default !== undefined) defaults[c.name] = c.default
	}
	return defaults
}

export function resolveCanvasUrl(
	ctx: Pick<Ctx, 'page' | 'url'>,
	params: URLSearchParams,
	env: CanvasEnv,
	embedded = false,
): string | null {
	const envQuery = envToSearch(env)
	const explicitLight =
		env.theme === 'light' && document.documentElement.dataset['theme'] === 'dark'
			? 'theme=light'
			: ''
	const query = [params.toString(), explicitLight, envQuery].filter(Boolean).join('&')
	const sep = embedded ? '#' : '?'
	const previewOrigin = ctx.page.dev ? ctx.page.previewOrigin : undefined
	const href = previewOrigin
		? `${previewOrigin}/canvas.html${sep}${query}`
		: ctx.url(`canvas.html${sep}${query}`)
	const expectedOrigin = previewOrigin ?? location.origin
	try {
		return new URL(href, location.href).origin === expectedOrigin ? href : null
	} catch {
		return null
	}
}

export function isDeferredFrame(frame: HTMLIFrameElement): boolean {
	return frame.hasAttribute('data-glimpse-lazy-src')
}

export function activateDeferredFrame(frame: HTMLIFrameElement, eager = true): void {
	const lazySrc = frame.getAttribute('data-glimpse-lazy-src')
	if (lazySrc) {
		frame.removeAttribute('data-glimpse-lazy-src')
		if (eager) {
			frame.loading = 'eager'
			frame.setAttribute('fetchpriority', 'high')
		}
		frame.src = lazySrc
		return
	}
	if (eager && frame.loading !== 'eager') frame.loading = 'eager'
}

export function setControlValue(el: Element, value: string | boolean): void {
	if ('value' in el && typeof value === 'string' && el.value !== value) el.value = value
	if ('checked' in el && typeof value === 'boolean' && el.checked !== value) el.checked = value
}

export interface SpecimenOptions {
	eager?: boolean
	codeOpen?: boolean
	existingEl?: HTMLElement
	loadDocSources?: () => Promise<boolean>
	hasLoadedSource?: (framework: string) => boolean
	sourceError?: () => string | null
	registerSourceSync?: (sync: () => void) => void
}

function ssrEnvMatches(env: CanvasEnv): boolean {
	const defaultTheme = document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light'
	return (
		env.theme === defaultTheme &&
		env.dir === 'ltr' &&
		!env.grid &&
		!env.outlines &&
		!env.reduceMotion
	)
}

function urlParams(url: URL): URLSearchParams {
	const params = new URLSearchParams(url.hash.startsWith('#') ? url.hash.slice(1) : '')
	for (const [key, value] of url.searchParams) {
		params.set(key, value)
	}
	return params
}

function canAdoptSsrIframe(
	frame: HTMLIFrameElement,
	expectedSrc: string | null,
	env: CanvasEnv,
): boolean {
	if (!expectedSrc || !ssrEnvMatches(env)) return false
	const rawSrc = frame.getAttribute('src') ?? frame.getAttribute('data-glimpse-lazy-src')
	if (!rawSrc) return false
	try {
		const actual = new URL(rawSrc, location.href)
		const expected = new URL(expectedSrc, location.href)
		const actualParams = urlParams(actual)
		const expectedParams = urlParams(expected)
		return (
			actual.origin === expected.origin &&
			actual.pathname === expected.pathname &&
			actualParams.get('id') === expectedParams.get('id') &&
			actualParams.get('fw') === expectedParams.get('fw') &&
			actualParams.get('fit') === expectedParams.get('fit') &&
			actualParams.get('frameless') === expectedParams.get('frameless')
		)
	} catch {
		return false
	}
}

export function createSpecimen(
	ctx: Ctx,
	example: ShellExample,
	cleanups: (() => void)[] = [],
	specimenOptions: SpecimenOptions = {},
): Specimen {
	const eagerInitial = specimenOptions.eager ?? false
	const { bridge, store } = ctx
	const preferred = store.get().framework
	const has = (fw: string | null) => fw !== null && example.variants.some(v => v.framework === fw)
	const isLive = (fw: string | null) =>
		fw !== null && example.variants.some(v => v.framework === fw && v.live)
	let framework = has(preferred)
		? (preferred ?? '')
		: (example.primary ?? example.variants[0]?.framework ?? '')
	let liveFramework = isLive(framework) ? framework : example.primary
	const overrides = new Map<string, PropsPayload>()
	if (location.hash === '#' + example.id && liveFramework) {
		const params = new URLSearchParams(location.search)
		const raw = params.get('props')
		if (raw && params.get('fw') === framework) {
			try {
				const props = decodeProps(JSON.parse(raw))
				const controls = example.variants.find(v => v.framework === liveFramework)?.controls ?? []
				if (props && !checkProps(toControlSpecs(controls), props))
					overrides.set(liveFramework, props)
			} catch {}
		}
	}
	const savedSources = new Map<string, string>()
	const ephemerals = new Map<string, EphemeralEdit>()
	const pendingEphemerals = new Map<
		string,
		{ entryUrl: string; cssUrl: string | null; promise: Promise<PropsPayload> }
	>()
	let generation = 0
	let switchToken = 0

	const existingEl = specimenOptions.existingEl ?? null
	const ssrFramework = example.primary ?? example.variants[0]?.framework ?? null
	const hasLoadedSource = specimenOptions.hasLoadedSource ?? (() => true)
	const loadDocSources = specimenOptions.loadDocSources
	const ssrSources = new Map<string, string>()
	if (existingEl && ssrFramework && !hasLoadedSource(ssrFramework)) {
		const ssrCode = existingEl.querySelector(
			':scope > details.specimen-code pre.specimen-source code',
		)?.textContent
		if (ssrCode !== null && ssrCode !== undefined) {
			ssrSources.set(ssrFramework, ssrCode)
		}
	}
	const hasDisplaySource = (fw: string): boolean => hasLoadedSource(fw) || ssrSources.has(fw)

	const baseSourceOf = (fw: string): string => {
		const saved = savedSources.get(fw)
		if (saved !== undefined) return saved
		const variant = example.variants.find(v => v.framework === fw)
		if (!variant) return ''
		return hasLoadedSource(fw) ? variant.source : (ssrSources.get(fw) ?? variant.source)
	}

	const resolveVariant = (fw: string | null): ShellVariant | undefined => {
		if (!fw) return undefined
		const base = example.variants.find(v => v.framework === fw)
		if (!base) return undefined
		const edit = ephemerals.get(fw)
		if (edit) return { ...base, source: edit.source, controls: edit.controls }
		const source = baseSourceOf(fw)
		return source === base.source ? base : { ...base, source }
	}

	const pruneOverrides = (fw: string, edit: EphemeralEdit): PropsPayload | null => {
		const current = overrides.get(fw)
		if (!current) return null
		const specs = toControlSpecs(edit.controls)
		const kept: PropsPayload = {}
		for (const [name, value] of Object.entries(current)) {
			if (checkProps(specs, { [name]: value }) === null) kept[name] = value
		}
		if (Object.keys(kept).length > 0) {
			overrides.set(fw, kept)
			return kept
		}
		overrides.delete(fw)
		return null
	}

	const frameless = example.chrome === 'frameless'
	const canvasUrl = ({ embedded = false } = {}): string | null => {
		const params = new URLSearchParams({ id: example.id })
		if (liveFramework) params.set('fw', liveFramework)
		if (embedded && !example.height) params.set('fit', '1')
		if (embedded && frameless) params.set('frameless', '1')
		return resolveCanvasUrl(ctx, params, store.get().env, embedded)
	}

	const linkStatus = example.links === 'simulate' ? createLinkStatus(document) : null
	if (linkStatus) cleanups.push(linkStatus.clear)
	const status = h('p', { class: 'specimen-error', role: 'status', hidden: true })
	const showError = (message: string | null) => {
		status.textContent = message ?? ''
		status.hidden = message === null
	}
	const ssrStage = existingEl?.querySelector<HTMLElement>(':scope > .specimen-stage') ?? null
	const ssrResizable = ssrStage?.querySelector<HTMLElement>(':scope > .specimen-resizable') ?? null
	const ssrFrame =
		ssrResizable?.querySelector<HTMLIFrameElement>(
			':scope > iframe.specimen-frame[data-glimpse-ssr-frame]',
		) ?? null
	const adoptingFrame =
		example.primary !== null &&
		existingEl !== null &&
		ssrStage !== null &&
		ssrResizable !== null &&
		ssrFrame !== null &&
		canAdoptSsrIframe(ssrFrame, canvasUrl({ embedded: true }), store.get().env)
	const stage = adoptingFrame ? ssrStage : h('div', { class: 'specimen-stage' })
	let iframe: HTMLIFrameElement | null = null
	let isSandboxFrame = false
	let activeSandboxAbort: (() => void) | null = null

	function bindFrameListeners(frame: HTMLIFrameElement, sandboxed: boolean): void {
		let seenReady = false
		bridge.listen(frame, message => {
			if (message.type === 'glimpse:simulated-link') {
				linkStatus?.show(message)
			} else if (message.type === 'glimpse:ready') {
				linkStatus?.clear()
				if (message.requestId === null) {
					if (seenReady) generation += 1
					seenReady = true
				}
				showError(null)
				if (!sandboxed) {
					bridge.send(frame, { type: 'glimpse:set-env', env: store.get().env })
					const edits = overrides.get(message.framework)
					if (edits && Object.keys(edits).length > 0)
						bridge.send(frame, { type: 'glimpse:set-props', props: edits })
				}
				ctx.emit('props')
			} else if (message.type === 'glimpse:state') {
				ctx.emit('props')
				if (message.requestId === null) ctx.emit('controls')
			} else if (message.type === 'glimpse:height' && !example.height) {
				frame.style.height = `${Math.min(MAX_FIT_HEIGHT, Math.max(MIN_HEIGHT, message.height))}px`
				if (!frame.hasAttribute('data-sized') && typeof requestAnimationFrame === 'function') {
					requestAnimationFrame(() => frame.setAttribute('data-sized', ''))
				}
			} else if (message.type === 'glimpse:error' && message.requestId === null) {
				showError(message.message)
			}
		})
	}

	function createFrame(eager: boolean): HTMLIFrameElement | null {
		const src = canvasUrl({ embedded: true })
		if (!src) {
			showError('The canvas URL does not resolve to this site; check basePath.')
			return null
		}
		const frame = h('iframe', {
			class: 'specimen-frame',
			title: `${example.title} preview`,
			'aria-description': 'Press Alt+Escape to exit preview',
			loading: eager ? 'eager' : 'lazy',
			src,
		})
		frame.style.colorScheme = store.get().env.theme
		if (example.height) frame.style.height = example.height
		else frame.setAttribute('data-fit', '')
		bridge.attach(frame, example.id)
		bindFrameListeners(frame, false)
		return frame
	}

	let customWidth: number | null = null
	const widthBadge = h('span', { class: 'specimen-width mono', hidden: true })
	const makeGrabber = (left: boolean) =>
		h('div', {
			class: left ? 'specimen-grabber focus-left' : 'specimen-grabber',
			role: 'separator',
			'aria-orientation': 'vertical',
			'aria-label': left ? 'Resize preview from left edge' : `Resize ${example.title} preview`,
			'aria-description': '← → resize · Shift for larger steps · Esc resets',
			'aria-valuemin': String(MIN_PREVIEW_WIDTH),
			tabindex: 0,
			title: 'Drag to resize · Double-click to reset',
		})
	const grabber = makeGrabber(false)
	const leftGrabber = makeGrabber(true)
	const resizable = adoptingFrame ? ssrResizable : h('div', { class: 'specimen-resizable' })

	const currentWidth = () =>
		customWidth ??
		(Math.round(resizable.getBoundingClientRect().width) ||
			Math.round(stage.getBoundingClientRect().width) ||
			860)
	const syncGrabberAria = () => {
		const maxW = Math.max(MIN_PREVIEW_WIDTH, ctx.maxPreviewWidth())
		const measured =
			customWidth ??
			(Math.round(resizable.getBoundingClientRect().width) ||
				Math.round(stage.getBoundingClientRect().width) ||
				maxW)
		const current = Math.round(Math.min(maxW, Math.max(MIN_PREVIEW_WIDTH, measured)))
		for (const handle of [grabber, leftGrabber]) {
			handle.setAttribute('aria-valuemax', String(maxW))
			handle.setAttribute('aria-valuenow', String(current))
			handle.setAttribute(
				'aria-valuetext',
				customWidth === null ? `Auto (${current}px)` : `${current}px`,
			)
		}
	}

	const applyCustomWidth = (width: number | null) => {
		if (width === null) {
			customWidth = null
			resizable.style.removeProperty('--specimen-width')
			stage.removeAttribute('data-resized')
			widthBadge.hidden = true
			widthBadge.textContent = ''
			syncGrabberAria()
			ctx.setPreviewWidth(example.id, null)
			return
		}
		const maxW = Math.max(MIN_PREVIEW_WIDTH, ctx.maxPreviewWidth())
		const clamped = Math.round(Math.min(maxW, Math.max(MIN_PREVIEW_WIDTH, width)))
		customWidth = clamped
		resizable.style.setProperty('--specimen-width', `${clamped}px`)
		stage.setAttribute('data-resized', '')
		widthBadge.hidden = false
		widthBadge.textContent = `${clamped}px`
		syncGrabberAria()
		ctx.setPreviewWidth(example.id, clamped)
	}
	syncGrabberAria()

	for (const handle of [grabber, leftGrabber]) {
		const sign = handle === leftGrabber ? -1 : 1
		let dragging = false
		let dragPointerId = -1
		let dragStartX = 0
		let dragStartWidth = 0
		const endDrag = () => {
			if (!dragging) return
			dragging = false
			dragPointerId = -1
			stage.removeAttribute('data-resizing')
			ctx.setResizing(false)
		}
		handle.addEventListener('pointerdown', event => {
			if (event.button !== 0) return
			event.preventDefault()
			dragging = true
			dragPointerId = event.pointerId
			dragStartX = event.clientX
			dragStartWidth = currentWidth()
			stage.setAttribute('data-resizing', '')
			ctx.setResizing(true)
			try {
				handle.setPointerCapture(event.pointerId)
			} catch {}
		})
		handle.addEventListener('pointermove', event => {
			if (!dragging || event.pointerId !== dragPointerId) return
			applyCustomWidth(
				dragStartWidth + sign * (store.get().focus ? 2 : 1) * (event.clientX - dragStartX),
			)
		})
		handle.addEventListener('pointerup', event => {
			if (event.pointerId !== dragPointerId) return
			try {
				handle.releasePointerCapture(event.pointerId)
			} catch {}
			endDrag()
		})
		handle.addEventListener('pointercancel', endDrag)
		handle.addEventListener('lostpointercapture', endDrag)
		handle.addEventListener('dblclick', () => applyCustomWidth(null))
		handle.addEventListener('keydown', event => {
			const step = sign * (event.shiftKey ? 80 : 24)
			if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
				event.preventDefault()
				applyCustomWidth(currentWidth() + (event.key === 'ArrowRight' ? step : -step))
			} else if (event.key === 'Home' || event.key === '0' || event.key === 'Escape') {
				event.preventDefault()
				applyCustomWidth(null)
			}
		})
	}
	store.subscribe((state, previous) => {
		if (previous.viewport !== state.viewport) {
			if (customWidth !== null) applyCustomWidth(null)
			else syncGrabberAria()
		}
		if (previous.env.theme !== state.env.theme && iframe) iframe.style.colorScheme = state.env.theme
	})
	if (typeof ResizeObserver === 'function') {
		const resizeObserver = new ResizeObserver(() => syncGrabberAria())
		resizeObserver.observe(resizable)
		resizeObserver.observe(stage)
		cleanups.push(() => resizeObserver.disconnect())
	}
	queueMicrotask(syncGrabberAria)

	if (adoptingFrame) {
		iframe = ssrFrame
		iframe.removeAttribute('data-glimpse-ssr-frame')
		if (!iframe.hasAttribute('aria-description'))
			iframe.setAttribute('aria-description', 'Press Alt+Escape to exit preview')
		iframe.style.colorScheme = store.get().env.theme
		if (example.height) iframe.style.height = example.height
		else iframe.setAttribute('data-fit', '')
		bridge.attach(iframe, example.id)
		bindFrameListeners(iframe, false)
		resizable.append(grabber, leftGrabber, widthBadge)
	} else if (example.primary) {
		iframe = createFrame(eagerInitial)
		if (iframe) {
			resizable.append(iframe, grabber, leftGrabber, widthBadge)
			stage.append(resizable)
		} else {
			stage.append(h('p', { class: 'specimen-empty' }, 'No live preview'))
		}
	} else {
		stage.append(h('p', { class: 'specimen-empty' }, 'No live preview'))
	}

	const code = h('code')
	const file = h('button', {
		type: 'button',
		class: 'mono subtle specimen-file source-link',
		onclick: () => {
			const target = example.variants.find(v => v.framework === framework)?.file
			if (target) ctx.openSource(target)
		},
	})
	const syncFileTitle = () => {
		const state = store.get()
		file.title = editorActionTitle(state.editor, state.editorTemplate, ctx.editorRoot())
	}
	store.subscribe(syncFileTitle)
	syncFileTitle()
	const pre = h('pre', { class: 'specimen-source', tabindex: 0 }, code)
	const { status: copyStatus, makeCopyButton } = copyButtons(cleanups)
	const copyLabel = h('span', { class: 'agent-action-label' }, 'Copy')
	const copyCheck = icon('check')
	copyCheck.classList.add('copy-check')
	const copyButton = h(
		'button',
		{ type: 'button', class: 'button ghost small' },
		icon('copy'),
		copyCheck,
		copyLabel,
	)
	const { button: share } = makeCopyButton(
		'Copy link',
		'copy',
		'button ghost small',
		() => specimen.permalink(),
		'Copy link to ' + example.title,
	)
	let copyResetTimer: ReturnType<typeof setTimeout> | undefined
	cleanups.push(() => {
		if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
	})
	copyButton.addEventListener('click', () => {
		void (async () => {
			const targetFw = framework
			if (!ephemerals.has(targetFw) && !hasLoadedSource(targetFw) && loadDocSources) {
				const loaded = await loadDocSources()
				renderSource()
				if (!loaded && !hasLoadedSource(targetFw)) {
					copyStatus.textContent = 'Could not load source to copy'
					return
				}
			}
			try {
				await copyText(resolveVariant(targetFw)?.source ?? '')
			} catch {
				copyStatus.textContent = 'Could not copy to clipboard'
				return
			}
			if (!copyButton.isConnected) return
			copyButton.dataset['copied'] = 'true'
			copyLabel.textContent = 'Copied'
			copyStatus.textContent = 'Copy copied to clipboard'
			if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
			copyResetTimer = setTimeout(() => {
				delete copyButton.dataset['copied']
				copyLabel.textContent = 'Copy'
				copyResetTimer = undefined
			}, 1400)
		})()
	})
	const codeOpen = specimenOptions.codeOpen === true || !example.primary
	const codeToggle = h(
		'button',
		{
			type: 'button',
			class: 'button ghost small',
			'aria-expanded': String(codeOpen),
		},
		icon('code'),
		h('span', null, 'Code'),
		icon('chevron'),
	)
	pre.hidden = !codeOpen
	const ensureSource = async (fw = framework): Promise<void> => {
		if (!loadDocSources || hasLoadedSource(fw)) return
		await loadDocSources()
		renderSource()
		if (hasLoadedSource(fw) && ephemerals.size > 0) {
			ctx.emit('edit')
			ctx.emit('diff')
		}
	}
	codeToggle.addEventListener('click', () => {
		pre.hidden = !pre.hidden
		codeToggle.setAttribute('aria-expanded', String(!pre.hidden))
		if (!pre.hidden) void ensureSource()
	})

	const sourceNote = h('div', { class: 'specimen-source-note', role: 'status' })
	const renderSource = () => {
		const variant = resolveVariant(framework)
		sourceNote.hidden = !variant || variant.live || !liveFramework
		sourceNote.textContent =
			sourceNote.hidden || !liveFramework
				? ''
				: `${frameworkLabel(framework)} source only · Previewing ${frameworkLabel(liveFramework)}`
		code.textContent = variant?.source ?? ''
		const pathText = variant?.file ?? ''
		file.textContent = pathText
		file.hidden = !pathText
	}

	const focus = h(
		'button',
		{
			type: 'button',
			class: 'button ghost small specimen-focus',
			onclick: () => ctx.enterFocus(example.id),
		},
		icon('focus'),
		h('span', null, 'Focus'),
	)
	const workbench = h(
		'button',
		{ type: 'button', class: 'button ghost small', 'aria-pressed': 'false' },
		icon('workbench'),
		h('span', null, 'Workbench'),
	)
	let activeBeforePress: boolean | null = null
	const clearActiveBeforePress = () => {
		activeBeforePress = null
	}
	workbench.addEventListener('pointerdown', () => {
		activeBeforePress = store.get().active === example.id
	})
	workbench.addEventListener('pointercancel', clearActiveBeforePress)
	workbench.addEventListener('blur', clearActiveBeforePress)
	workbench.addEventListener('click', () => {
		const { drawer, active } = store.get()
		const wasActive = activeBeforePress ?? active === example.id
		activeBeforePress = null
		if (drawer !== null && wasActive) {
			ctx.closeDrawer()
			return
		}
		ctx.setActive(example.id, { hash: true })
		ctx.openDrawer(drawer ?? (example.states.length > 0 ? 'interactions' : 'controls'), workbench)
	})
	const syncWorkbenchPressed = () => {
		const { drawer, active } = store.get()
		workbench.setAttribute('aria-pressed', String(drawer !== null && active === example.id))
	}
	store.subscribe(syncWorkbenchPressed)
	syncWorkbenchPressed()
	const switcher =
		example.variants.length > 1
			? segmented(
					`Framework for ${example.title}`,
					framework,
					example.variants.map(v => ({
						value: v.framework,
						label: frameworkLabel(v.framework),
						...(v.live ? {} : { title: 'Source only' }),
					})),
					fw => void specimen.setFramework(fw).catch(() => {}),
					'framework-switch',
				)
			: h('span', { class: 'chip' }, frameworkLabel(framework))

	const framelessBar = frameless
		? h(
				'div',
				{ class: 'specimen-frameless-bar' },
				example.variants.length > 1 ? switcher : null,
				share,
				copyStatus,
				focus,
				workbench,
			)
		: null
	const headEl = frameless
		? null
		: h(
				'header',
				{ class: 'specimen-head' },
				h('h3', { class: 'specimen-title' }, h('a', { href: `#${example.id}` }, example.title)),
				h('div', { class: 'specimen-actions' }, switcher, focus, workbench),
			)
	const codeEl = frameless
		? null
		: h(
				'div',
				{ class: 'specimen-code' },
				linkStatus?.el,
				h(
					'div',
					{ class: 'specimen-codebar' },
					codeToggle,
					file,
					h('span', { class: 'grow' }),
					share,
					copyButton,
					copyStatus,
				),
				pre,
			)
	if (frameless && linkStatus) stage.append(linkStatus.el)
	let el: HTMLElement
	if (adoptingFrame) {
		el = existingEl
		el.className = 'specimen'
		el.id = example.id
		el.removeAttribute('data-glimpse-example')
		el.setAttribute('data-example', example.id)
		const existingHead = el.querySelector(':scope > header.specimen-head')
		const existingBar = el.querySelector(':scope > .specimen-frameless-bar')
		const existingCode = el.querySelector(':scope > details.specimen-code')
		if (frameless && framelessBar) {
			el.setAttribute('data-chrome', 'frameless')
			el.setAttribute('aria-label', example.title)
			existingHead?.remove()
			if (existingBar) existingBar.replaceWith(framelessBar)
			else el.prepend(framelessBar)
			stage.before(sourceNote)
			stage.after(status)
			existingCode?.remove()
		} else if (headEl && codeEl) {
			existingBar?.remove()
			if (existingHead) existingHead.replaceWith(headEl)
			else el.prepend(headEl)
			stage.before(sourceNote)
			stage.after(status)
			if (existingCode) existingCode.replaceWith(codeEl)
			else status.after(codeEl)
		}
	} else if (frameless && framelessBar) {
		el = h(
			'section',
			{
				class: 'specimen',
				id: example.id,
				'data-example': example.id,
				'data-chrome': 'frameless',
				'aria-label': example.title,
			},
			framelessBar,
			sourceNote,
			stage,
			status,
		)
	} else {
		el = h(
			'section',
			{ class: 'specimen', id: example.id, 'data-example': example.id },
			headEl,
			sourceNote,
			stage,
			status,
			codeEl,
		)
	}
	el.addEventListener('pointerdown', () => ctx.setActive(example.id, { hash: true }))
	el.addEventListener('focusin', () => ctx.setActive(example.id, { hash: true }))

	function replaceFrame(eager: boolean): void {
		const old = iframe
		if (!old) return
		activeSandboxAbort?.()
		activeSandboxAbort = null
		isSandboxFrame = false
		generation += 1
		switchToken += 1
		bridge.detach(old)
		iframe = createFrame(eager)
		if (iframe) old.replaceWith(iframe)
		else old.remove()
	}

	async function mountSandboxFrame(
		edit: EphemeralEdit & { sandbox: SandboxCompiledBundle },
		myGen: number,
	): Promise<PreviewInfo> {
		const old = iframe
		if (!old) throw new Error(`"${example.title}" has no live preview`)
		activeSandboxAbort?.()
		activeSandboxAbort = null
		const prepared = createSandboxFrame({
			className: 'specimen-frame',
			title: `${example.title} preview`,
			theme: store.get().env.theme,
			height: example.height,
		})
		activeSandboxAbort = prepared.abort
		isSandboxFrame = true
		bridge.detach(old)
		iframe = prepared.iframe
		bridge.attachPort(prepared.iframe, example.id, prepared.port)
		bindFrameListeners(prepared.iframe, true)
		old.replaceWith(prepared.iframe)
		try {
			await prepared.startBoot({
				bundle: edit.sandbox,
				props: declaredDefaults(edit),
				env: store.get().env,
				fit: !example.height,
				simulateLinks: example.links === 'simulate',
				...(frameless ? { frameless: true } : {}),
				...(example.wrap === false ? { wrap: false } : {}),
			})
			const info = await bridge.whenReady(prepared.iframe)
			if (generation !== myGen || iframe !== prepared.iframe) {
				throw new Error('Preview update was superseded')
			}
			return info
		} finally {
			if (activeSandboxAbort === prepared.abort) activeSandboxAbort = null
		}
	}

	cleanups.push(() => {
		activeSandboxAbort?.()
		activeSandboxAbort = null
	})

	function verify(info: PreviewInfo, expectedFramework: string | null): void {
		if (info.example === example.id && info.framework === expectedFramework) return
		throw new Error(
			`The preview mounted ${info.example} (${info.framework ?? 'none'}), not ${example.id} (${expectedFramework ?? 'none'})`,
		)
	}

	const live = () => {
		if (!iframe || !liveFramework) throw new Error(`"${example.title}" has no live preview`)
		return { frame: iframe, fw: liveFramework }
	}

	async function switchLive(fw: string, forceEager: boolean): Promise<string> {
		liveFramework = fw

		const frame = iframe
		if (!frame) throw new Error(`"${example.title}" has no live preview`)
		const edit = ephemerals.get(fw)
		if (edit?.sandbox) {
			generation += 1
			const myGen = generation
			const token = ++switchToken
			try {
				const kept = pruneOverrides(fw, edit)
				const info = await mountSandboxFrame({ ...edit, sandbox: edit.sandbox }, myGen)
				if (switchToken !== token) throw new Error('Preview switch was superseded')
				verify(info, fw)
				if (kept && Object.keys(kept).length > 0 && iframe) {
					await bridge.setProps(iframe, kept)
				}
				return fw
			} catch (error) {
				if (switchToken === token) showError(error instanceof Error ? error.message : String(error))
				throw error
			}
		}
		if (isSandboxFrame || !bridge.info(frame)?.loaded) {
			const eager = forceEager || isSandboxFrame || frame.loading === 'eager'
			replaceFrame(eager)
			if (!eager) return fw
			const targetFrame = iframe
			const token = switchToken
			if (!targetFrame) throw new Error(`"${example.title}" has no live preview`)
			try {
				const info = await bridge.whenReady(targetFrame)
				if (switchToken !== token || iframe !== targetFrame)
					throw new Error('Preview switch was superseded')
				verify(info, fw)
				return fw
			} catch (error) {
				if (switchToken === token && iframe === targetFrame)
					showError(error instanceof Error ? error.message : String(error))
				throw error
			}
		}
		generation += 1
		const token = ++switchToken
		try {
			if (edit) pruneOverrides(fw, edit)
			const info = edit
				? await bridge.mountEphemeral(frame, {
						example: example.id,
						framework: fw,
						entryUrl: edit.entryUrl,
						cssUrl: edit.cssUrl,
						controls: toControlSpecs(edit.controls),
						props: declaredDefaults(edit),
					})
				: await bridge.mount(frame, example.id, fw)
			if (switchToken !== token || iframe !== frame)
				throw new Error('Preview switch was superseded')
			verify(info, fw)
			return fw
		} catch (error) {
			if (switchToken === token && iframe === frame)
				showError(error instanceof Error ? error.message : String(error))
			throw error
		}
	}

	const specimen: Specimen = {
		example,
		el,
		get iframe() {
			return iframe
		},
		get framework() {
			return framework
		},
		get liveFramework() {
			return liveFramework
		},
		get generation() {
			return generation
		},
		variant: () => resolveVariant(framework),
		liveVariant: () => resolveVariant(liveFramework),
		baseSource: (fw = framework) => baseSourceOf(fw),
		ephemeral: (fw = framework) => ephemerals.get(fw) ?? null,
		async applyEphemeral(edit) {
			if (!isLive(edit.framework)) {
				throw new Error(`Example "${example.title}" (${edit.framework}) has no live preview`)
			}
			const existing = ephemerals.get(edit.framework)
			if (
				existing &&
				existing.entryUrl === edit.entryUrl &&
				existing.cssUrl === edit.cssUrl &&
				existing.css === edit.css &&
				existing.source === edit.source
			) {
				return specimen.props()
			}
			const inflight = pendingEphemerals.get(edit.framework)
			if (inflight && inflight.entryUrl === edit.entryUrl && inflight.cssUrl === edit.cssUrl) {
				return inflight.promise
			}
			const sameLiveFramework = liveFramework === edit.framework
			if (edit.framework !== framework) {
				framework = edit.framework
				setControlValue(switcher, edit.framework)
			}
			const sourceLoad = ensureSource(edit.framework)
			liveFramework = edit.framework

			const frame = iframe
			if (!frame) throw new Error(`"${example.title}" has no live preview`)
			activateDeferredFrame(frame, true)
			const canUpdateSandboxCssInPlace =
				isSandboxFrame &&
				sameLiveFramework &&
				existing?.sandbox !== undefined &&
				edit.sandbox !== undefined &&
				existing.source === edit.source &&
				bridge.info(frame)?.ready === true
			const kept = pruneOverrides(edit.framework, edit)
			generation += 1
			const myGen = generation
			const run = (async () => {
				if (canUpdateSandboxCssInPlace && edit.sandbox) {
					const nextBundle: SandboxCompiledBundle = {
						...edit.sandbox,
						ephemeralCss: stripRemoteFontFaces(edit.css.trim()),
					}
					const currentProps = await bridge.setCss(frame, nextBundle.ephemeralCss)
					await sourceLoad
					if (generation !== myGen || iframe !== frame) {
						throw new Error('Preview update was superseded')
					}
					ephemerals.set(edit.framework, { ...edit, sandbox: nextBundle })
					renderSource()
					showError(null)
					ctx.emit('props')
					ctx.emit('edit')
					return currentProps
				}
				let info: PreviewInfo
				let activeFrame: HTMLIFrameElement
				if (edit.sandbox) {
					info = await mountSandboxFrame({ ...edit, sandbox: edit.sandbox }, myGen)
					if (!iframe) throw new Error('Preview update was superseded')
					activeFrame = iframe
				} else {
					info = await bridge.mountEphemeral(frame, {
						example: example.id,
						framework: edit.framework,
						entryUrl: edit.entryUrl,
						cssUrl: edit.cssUrl,
						controls: toControlSpecs(edit.controls),
						props: declaredDefaults(edit),
					})
					activeFrame = frame
				}
				await sourceLoad
				if (generation !== myGen || iframe !== activeFrame) {
					throw new Error('Preview update was superseded')
				}
				verify(info, edit.framework)
				ephemerals.set(edit.framework, edit)
				renderSource()
				const finalProps =
					kept && Object.keys(kept).length > 0
						? await bridge.setProps(activeFrame, kept)
						: { ...info.props }
				if (generation !== myGen || iframe !== activeFrame) {
					throw new Error('Preview update was superseded')
				}
				showError(null)
				ctx.emit('controls')
				ctx.emit('props')
				ctx.emit('edit')
				return finalProps
			})()
			const entry = { entryUrl: edit.entryUrl, cssUrl: edit.cssUrl, promise: run }
			pendingEphemerals.set(edit.framework, entry)
			try {
				return await run
			} finally {
				if (pendingEphemerals.get(edit.framework) === entry) {
					pendingEphemerals.delete(edit.framework)
				}
			}
		},
		async resetEphemeral(fw = liveFramework ?? framework) {
			generation += 1
			const hadPending = pendingEphemerals.delete(fw)
			const had = ephemerals.delete(fw)
			renderSource()
			if ((had || hadPending || isSandboxFrame) && iframe && fw === liveFramework) {
				await specimen.remount()
			}
			ctx.emit('controls')
			ctx.emit('props')
			ctx.emit('edit')
		},
		markSaved(fw, source) {
			savedSources.set(fw, source)
			const current = ephemerals.get(fw)
			if (current && current.source === source && current.css.trim() === '') {
				ephemerals.delete(fw)
			}
			renderSource()
			ctx.emit('edit')
		},
		async setFramework(fw) {
			if (!has(fw) || fw === framework) return
			framework = fw
			setControlValue(switcher, fw)
			renderSource()
			const sourceLoad = ensureSource(fw)
			if (isLive(fw) && fw !== liveFramework && iframe) {
				const pending = switchLive(fw, false)
				ctx.emit('active')
				await Promise.all([pending, sourceLoad])
				return
			}
			await sourceLoad
			ctx.emit('active')
		},
		async open(fw) {
			if (fw && has(fw) && fw !== framework) {
				framework = fw
				setControlValue(switcher, fw)
				renderSource()
				const sourceLoad = ensureSource(fw)
				if (isLive(fw) && fw !== liveFramework && iframe) {
					const pending = switchLive(fw, true)
					ctx.emit('active')
					const [mounted] = await Promise.all([pending, sourceLoad])
					return mounted
				}
				await sourceLoad
				ctx.emit('active')
			}
			if (!iframe) return liveFramework
			if (fw && isLive(fw) && fw !== liveFramework) return switchLive(fw, true)
			const targetFrame = iframe
			const expectedFw = liveFramework
			const token = switchToken
			activateDeferredFrame(targetFrame, true)
			const info = await bridge.whenReady(targetFrame)
			if (switchToken !== token || iframe !== targetFrame)
				throw new Error('Preview switch was superseded')
			verify(info, expectedFw)
			return expectedFw
		},
		props: () => {
			const info = iframe ? bridge.info(iframe) : undefined
			if (info && info.framework === liveFramework) return info.props
			return liveFramework ? { ...overrides.get(liveFramework) } : {}
		},
		propOverrides: (fw = liveFramework ?? undefined) => (fw ? { ...overrides.get(fw) } : {}),
		async setProps(patch, { external = false } = {}) {
			const { frame, fw } = live()
			const problem = checkProps(toControlSpecs(specimen.liveVariant()?.controls ?? []), patch)
			if (problem) throw new Error(problem)
			const acknowledged = await bridge.setProps(frame, patch)
			overrides.set(fw, { ...overrides.get(fw), ...patch })
			ctx.emit('overrides')
			if (external) ctx.emit('controls')
			return acknowledged
		},
		async resetProps() {
			const { frame, fw } = live()
			const acknowledged = await bridge.resetProps(frame)
			overrides.delete(fw)
			ctx.emit('overrides')
			ctx.emit('controls')
			return acknowledged
		},
		async remount({ resetControls = false } = {}) {
			const { frame, fw } = live()
			if (resetControls) {
				overrides.delete(fw)
				ctx.emit('overrides')
			}
			generation += 1
			const myGen = generation
			const edit = ephemerals.get(fw)
			if (edit?.sandbox) {
				const kept = pruneOverrides(fw, edit)
				if (isSandboxFrame && bridge.info(frame)?.ready) {
					const info = await bridge.remount(frame)
					if (generation !== myGen || iframe !== frame)
						throw new Error('Preview remount was superseded')
					verify(info, fw)
					if (kept && Object.keys(kept).length > 0) await bridge.setProps(frame, kept)
					if (resetControls) ctx.emit('controls')
					return
				}
				const info = await mountSandboxFrame({ ...edit, sandbox: edit.sandbox }, myGen)
				if (generation !== myGen || !iframe) throw new Error('Preview remount was superseded')
				verify(info, fw)
				if (kept && Object.keys(kept).length > 0) await bridge.setProps(iframe, kept)
				if (resetControls) ctx.emit('controls')
				return
			}
			if (isSandboxFrame) {
				replaceFrame(true)
				const nextFrame = iframe
				const token = switchToken
				if (!nextFrame) throw new Error(`"${example.title}" has no live preview`)
				const info = await bridge.whenReady(nextFrame)
				if (switchToken !== token || iframe !== nextFrame)
					throw new Error('Preview remount was superseded')
				verify(info, fw)
				if (resetControls) ctx.emit('controls')
				return
			}
			if (edit) pruneOverrides(fw, edit)
			activateDeferredFrame(frame, true)
			const info = edit
				? await bridge.mountEphemeral(frame, {
						example: example.id,
						framework: fw,
						entryUrl: edit.entryUrl,
						cssUrl: edit.cssUrl,
						controls: toControlSpecs(edit.controls),
						props: declaredDefaults(edit),
					})
				: await bridge.mount(frame, example.id, fw)
			if (generation !== myGen || iframe !== frame)
				throw new Error('Preview remount was superseded')
			verify(info, fw)
			if (resetControls) ctx.emit('controls')
		},
		async load() {
			const { frame } = live()
			activateDeferredFrame(frame, true)
			await bridge.whenLoaded(frame)
		},
		hasAgent() {
			const info = iframe && bridge.info(iframe)
			return (
				!!info?.ready &&
				info.example === example.id &&
				info.framework === liveFramework &&
				info.agent
			)
		},
		async ready() {
			const { frame, fw } = live()
			const token = switchToken
			activateDeferredFrame(frame, true)
			const info = await bridge.whenReady(frame)
			if (switchToken !== token || iframe !== frame)
				throw new Error('Preview switch was superseded')
			verify(info, fw)
		},
		recreate: () => {
			const activeEdit = liveFramework ? ephemerals.get(liveFramework) : undefined
			if (activeEdit?.sandbox) {
				generation += 1
				const myGen = generation
				void mountSandboxFrame({ ...activeEdit, sandbox: activeEdit.sandbox }, myGen).catch(
					(error: unknown) => {
						if (generation === myGen) {
							showError(error instanceof Error ? error.message : String(error))
						}
					},
				)
				return
			}
			replaceFrame(true)
		},
		permalink(focused = false) {
			const url = new URL(location.href)
			url.hash = example.id
			url.search = envToSearch(store.get().env)
			if (focused) url.searchParams.set('focus', '1')
			url.searchParams.set('fw', framework)
			const props = specimen.propOverrides()
			for (const c of specimen.liveVariant()?.controls ?? []) {
				if (props[c.name] === c.default) delete props[c.name]
			}
			if (Object.keys(props).length) url.searchParams.set('props', JSON.stringify(props))
			return url.href
		},
		ensureSource,
		...(specimenOptions.sourceError ? { sourceError: specimenOptions.sourceError } : {}),
		resetWidth: () => applyCustomWidth(null),
		canvasUrl: () => canvasUrl() ?? '#',
	}
	renderSource()
	specimenOptions.registerSourceSync?.(renderSource)
	if (!hasDisplaySource(framework)) void ensureSource()
	return specimen
}
