import {
	INTERNAL_ATTRIBUTE,
	accessibleName,
	activeElementIn,
	flattenedElements,
	flattenedNodes,
	isAriaHidden,
	isDisabled,
	isFirstDetailsSummary,
	isNativelyDisabled,
	renderedWithin,
	roleOf,
} from './inspect.js'
import type { ActStep, DragStep, Step } from './protocol.js'

export interface AgentBridge {
	act(input: { steps: ActStep[] }): Promise<unknown>
}

export interface RunOptions {
	root: Element
	agent?: AgentBridge | undefined
	timeoutMs?: number
	signal?: AbortSignal
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise
	if (signal.aborted) return Promise.reject(abortReason(signal))
	let onAbort: (() => void) | undefined
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(abortReason(signal))
		signal.addEventListener('abort', onAbort, { once: true })
	})
	return Promise.race([promise, aborted]).finally(() => {
		if (onAbort) signal.removeEventListener('abort', onAbort)
	})
}

function abortReason(signal: AbortSignal): Error {
	const reason: unknown = signal.reason
	return reason instanceof Error ? reason : new Error('Aborted')
}

const DEFAULT_TIMEOUT_MS = 3000
const INTERACTIVE_ROLES = new Set([
	'button',
	'checkbox',
	'combobox',
	'link',
	'menuitem',
	'option',
	'radio',
	'searchbox',
	'slider',
	'spinbutton',
	'switch',
	'tab',
	'textbox',
	'treeitem',
])

const WHOLE_VALUE_FORMATS = new Map([
	['date', 'YYYY-MM-DD'],
	['time', 'HH:MM'],
	['datetime-local', 'YYYY-MM-DDTHH:MM'],
	['month', 'YYYY-MM'],
	['week', 'YYYY-Www'],
	['color', '#RRGGBB'],
	['range', 'a number'],
	['number', 'a number'],
])

function isWholeValueInput(el: Element): el is HTMLInputElement {
	return el instanceof viewOf(el).HTMLInputElement && WHOLE_VALUE_FORMATS.has(el.type)
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()

function* elementsIn(root: Element | ShadowRoot): Generator<Element> {
	for (const child of flattenedElements(root)) {
		if (child.hasAttribute(INTERNAL_ATTRIBUTE)) continue
		yield child
		yield* elementsIn(child)
	}
}

export function resolveTarget(root: Element, target: string): Element | null {
	const wanted = normalize(target)
	const visible = [...elementsIn(root)].filter(renderedWithin(root))
	const named = visible
		.filter(el => !isAriaHidden(el))
		.map(el => ({ el, role: roleOf(el) }))
		.filter(c => c.role !== null || isWholeValueInput(c.el))
		.map(({ el, role }) => ({
			el,
			interactive: role === null || INTERACTIVE_ROLES.has(role),
			name: normalize(accessibleName(el, role)),
		}))
	const exact = named.filter(c => c.name === wanted)
	const best = exact.find(c => c.interactive) ?? exact[0]
	if (best) return best.el
	const rendered = new Set(visible)
	const visibleText = (el: Element): string =>
		flattenedNodes(el)
			.map(n => {
				if (n.nodeType === 3) return n.textContent
				return n instanceof Element && rendered.has(n) ? visibleText(n) : ''
			})
			.join('')
	const deepest = visible.findLast(
		el => normalize(el.textContent ?? '') === wanted && normalize(visibleText(el)) === wanted,
	)
	if (deepest) return deepest
	const bySelector = matchesSelector(root, visible, target)
	if (bySelector) return bySelector
	const partial = named.filter(c => c.name.includes(wanted))
	return (partial.find(c => c.interactive) ?? partial[0])?.el ?? null
}

function matchesSelector(root: Element, visible: Element[], selector: string): Element | null {
	const visibleSet = new Set(visible)
	const scopes: (Element | ShadowRoot)[] = [root]
	if (root.shadowRoot) scopes.push(root.shadowRoot)
	for (const el of visible) {
		if (el.shadowRoot) scopes.push(el.shadowRoot)
	}
	const matched = new Set<Element>()
	for (const scope of scopes) {
		try {
			for (const el of scope.querySelectorAll(selector)) {
				if (visibleSet.has(el)) matched.add(el)
			}
		} catch {
			return null
		}
	}
	if (matched.size === 0) return null
	return visible.find(el => matched.has(el)) ?? null
}

function mustResolve(root: Element, target: string): Element {
	const el = resolveTarget(root, target)
	if (!el) throw new Error(`No element matches "${target}"`)
	return el
}

const viewOf = (el: Element) => {
	const view = el.ownerDocument.defaultView
	if (!view) throw new Error('Example document has no window')
	return view
}

function focus(el: Element): void {
	const view = el.ownerDocument.defaultView
	if (view && (el instanceof view.HTMLElement || el instanceof view.SVGElement)) el.focus()
}

function click(el: Element): void {
	if (isDisabled(el)) throw new Error(`"${accessibleName(el) || el.localName}" is disabled`)
	const view = viewOf(el)
	const Pointer = view.PointerEvent ?? view.MouseEvent
	const init = { bubbles: true, cancelable: true, composed: true, button: 0 }
	el.dispatchEvent(new Pointer('pointerdown', init))
	el.dispatchEvent(new view.MouseEvent('mousedown', init))
	focus(el)
	el.dispatchEvent(new Pointer('pointerup', init))
	el.dispatchEvent(new view.MouseEvent('mouseup', init))
	if (el instanceof view.HTMLElement) el.click()
	else el.dispatchEvent(new view.MouseEvent('click', init))
}

async function drag(
	el: Element,
	{ target, from, to }: DragStep,
	signal?: AbortSignal,
): Promise<void> {
	if (isDisabled(el)) throw new Error(`"${target}" is disabled`)
	const { left, top, width, height } = el.getBoundingClientRect()
	if (!width || !height) throw new Error(`"${target}" has an empty bounding box`)
	const view = viewOf(el)
	const x = (value: string) => left + (width * Number.parseFloat(value)) / 100
	const y = (value: string) => top + (height * Number.parseFloat(value)) / 100
	const startX = x(from[0])
	const startY = y(from[1])
	const dx = x(to[0]) - startX
	const dy = y(to[1]) - startY
	let clientX = startX
	let clientY = startY
	function dispatch(type: string, buttons: number) {
		el.dispatchEvent(
			new view.PointerEvent(type, {
				pointerId: 1,
				pointerType: 'mouse',
				isPrimary: true,
				button: type === 'pointermove' || type === 'pointercancel' ? -1 : 0,
				buttons,
				clientX,
				clientY,
				bubbles: true,
				composed: true,
				cancelable: type !== 'pointercancel',
			}),
		)
	}

	async function settlePointer() {
		if (signal?.aborted) throw abortReason(signal)
		await settle(el)
		if (signal?.aborted) throw abortReason(signal)
		if (!el.isConnected) throw new Error(`"${target}" was removed during drag`)
	}

	dispatch('pointerdown', 1)
	try {
		// Give event-driven views a chance to commit between moves, even in a hidden iframe.
		const moves = 8
		await settlePointer()
		for (let i = 1; i <= moves; i++) {
			clientX = startX + (dx * i) / moves
			clientY = startY + (dy * i) / moves
			dispatch('pointermove', 1)
			await settlePointer()
		}
	} catch (error) {
		dispatch('pointercancel', 0)
		throw error
	}
	dispatch('pointerup', 0)
}

const isEditable = (e: Element) =>
	e.localName === 'input' ||
	e.localName === 'textarea' ||
	e.localName === 'select' ||
	e.getAttribute('contenteditable') === '' ||
	e.getAttribute('contenteditable') === 'true'

function editableIn(el: Element): Element | null {
	const rendered = renderedWithin(el)
	if (isEditable(el) && rendered(el)) return el
	for (const child of elementsIn(el)) if (isEditable(child) && rendered(child)) return child
	return null
}

function setNativeValue(el: Element, value: string): void {
	const proto: unknown = Object.getPrototypeOf(el)
	if (typeof proto === 'object' && proto !== null && 'value' in proto)
		Reflect.set(proto, 'value', value, el)
	else if ('value' in el) el.value = value
}

function keyEvent(el: Element, type: string, key: string, mods: KeyMods): boolean {
	const view = viewOf(el)
	return el.dispatchEvent(
		new view.KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true, ...mods }),
	)
}

function dispatchValueChange(field: HTMLInputElement | HTMLSelectElement): void {
	const view = viewOf(field)
	field.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }))
	field.dispatchEvent(new view.Event('change', { bubbles: true }))
}

function enabledOption(option: HTMLOptionElement): boolean {
	return !isDisabled(option) && !option.closest('optgroup[disabled]')
}

function moveSelection(select: HTMLSelectElement, direction: 1 | -1): void {
	if (isDisabled(select)) return
	const { options, selectedIndex } = select
	const start = selectedIndex < 0 && direction < 0 ? options.length : selectedIndex
	for (let i = start + direction; i >= 0 && i < options.length; i += direction) {
		const option = options[i]
		if (!option || !enabledOption(option)) continue
		select.selectedIndex = i
		dispatchValueChange(select)
		return
	}
}

function typeText(root: Element, text: string, into: string | undefined): void {
	const target = into ? mustResolve(root, into) : activeElementIn(root)
	if (!target) throw new Error('Nothing is focused to type into; add "into"')
	const field = editableIn(target)
	if (!field)
		throw new Error(`"${accessibleName(target) || target.localName}" does not accept text`)
	if (isDisabled(field) || field.hasAttribute('readonly'))
		throw new Error(`"${accessibleName(field) || field.localName}" is read-only`)
	focus(field)
	const view = viewOf(field)
	if (field instanceof view.HTMLSelectElement) {
		const options = Array.from(field.options).filter(enabledOption)
		const label = normalize(text)
		const match =
			options.find(option => option.value === text) ??
			options.find(option => normalize(option.getAttribute('label') || option.text) === label)
		if (!match)
			throw new Error(
				`No enabled option matches "${text}" in "${accessibleName(field) || 'select'}"`,
			)
		field.selectedIndex = match.index
		dispatchValueChange(field)
		return
	}
	if (isWholeValueInput(field)) {
		const previous = field.value
		setNativeValue(field, text)
		if (text !== '' && field.value === '') {
			setNativeValue(field, previous)
			throw new Error(
				`Invalid ${field.type} value for "${accessibleName(field) || 'input'}". Expected ${WHOLE_VALUE_FORMATS.get(field.type)}`,
			)
		}
		dispatchValueChange(field)
		return
	}
	const contentEditable = field.localName !== 'input' && field.localName !== 'textarea'
	for (const ch of text) {
		const proceed = keyEvent(field, 'keydown', ch, NO_MODS)
		if (proceed) {
			if (contentEditable) field.append(field.ownerDocument.createTextNode(ch))
			else setNativeValue(field, `${'value' in field ? String(field.value) : ''}${ch}`)
			field.dispatchEvent(
				new view.InputEvent('input', {
					bubbles: true,
					composed: true,
					data: ch,
					inputType: 'insertText',
				}),
			)
		}
		keyEvent(field, 'keyup', ch, NO_MODS)
	}
	if (!contentEditable) field.dispatchEvent(new view.Event('change', { bubbles: true }))
}

interface KeyMods {
	shiftKey: boolean
	ctrlKey: boolean
	altKey: boolean
	metaKey: boolean
}
const NO_MODS: KeyMods = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }
const KEY_ALIASES: Record<string, string> = {
	space: ' ',
	esc: 'Escape',
	escape: 'Escape',
	enter: 'Enter',
	return: 'Enter',
	tab: 'Tab',
	up: 'ArrowUp',
	down: 'ArrowDown',
	left: 'ArrowLeft',
	right: 'ArrowRight',
}

export function parseKey(combo: string): { key: string; mods: KeyMods } {
	const parts = combo.split('+').map(p => p.trim())
	const last = parts.pop() ?? ''
	const raw = last === '' && combo.endsWith('+') ? '+' : last
	const mods = { ...NO_MODS }
	for (const mod of parts.map(p => p.toLowerCase())) {
		if (mod === 'shift') mods.shiftKey = true
		else if (mod === 'ctrl' || mod === 'control') mods.ctrlKey = true
		else if (mod === 'alt' || mod === 'option') mods.altKey = true
		else if (mod === 'meta' || mod === 'cmd' || mod === 'command') mods.metaKey = true
		else if (mod !== '') throw new Error(`Unknown modifier "${mod}" in "${combo}"`)
	}
	const key = KEY_ALIASES[raw.toLowerCase()] ?? raw
	if (key === '') throw new Error(`Missing key in "${combo}"`)
	return { key, mods }
}

function isNativelyTabbable(el: Element): boolean {
	const tag = el.localName
	if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true
	if (tag === 'button' || tag === 'select' || tag === 'textarea') return true
	if (tag === 'input') return (el.getAttribute('type') ?? 'text').toLowerCase() !== 'hidden'
	if (tag === 'iframe') return true
	if (tag === 'summary') return isFirstDetailsSummary(el)
	const ce = el.getAttribute('contenteditable')
	return ce === '' || ce === 'true'
}

function effectiveTabIndex(el: Element): number | null {
	if (isNativelyDisabled(el)) return null
	const raw = el.getAttribute('tabindex')
	if (raw !== null) {
		const parsed = Number.parseInt(raw.trim(), 10)
		if (!Number.isNaN(parsed)) return parsed >= 0 ? parsed : null
	}
	return isNativelyTabbable(el) ? 0 : null
}

function isNamedRadio(el: Element): boolean {
	return (
		el.localName === 'input' &&
		(el.getAttribute('type') ?? '').toLowerCase() === 'radio' &&
		(el.getAttribute('name') ?? '') !== ''
	)
}

function radioGroupKey(el: Element, rootIds: Map<object, number>): string {
	const root = el.getRootNode()
	const form = 'form' in el && el.form instanceof Element ? el.form : null
	const owner = form ?? root
	let id = rootIds.get(owner)
	if (id === undefined) {
		id = rootIds.size + 1
		rootIds.set(owner, id)
	}
	return `${id}:${el.getAttribute('name') ?? ''}`
}

function collapseRadioGroups(
	entries: { el: Element; tabIndex: number }[],
	focused: Element | null,
) {
	const rootIds = new Map<object, number>()
	const groups = new Map<string, Element[]>()
	for (const { el } of entries) {
		if (!isNamedRadio(el)) continue
		const key = radioGroupKey(el, rootIds)
		const list = groups.get(key)
		if (list) list.push(el)
		else groups.set(key, [el])
	}
	const winners = new Set<Element>()
	for (const radios of groups.values()) {
		const checked = radios.find(r => 'checked' in r && r.checked === true)
		const active = radios.find(r => r === focused)
		const winner = checked ?? active ?? radios[0]
		if (winner) winners.add(winner)
	}
	return entries.filter(({ el }) => !isNamedRadio(el) || winners.has(el))
}

function tabbables(root: Element, focused: Element | null): Element[] {
	const raw: { el: Element; tabIndex: number }[] = []
	const rendered = renderedWithin(root)
	for (const el of elementsIn(root)) {
		const tabIndex = effectiveTabIndex(el)
		if (tabIndex !== null && rendered(el)) raw.push({ el, tabIndex })
	}
	const collapsed = collapseRadioGroups(raw, focused)
	const positive = collapsed
		.filter(item => item.tabIndex > 0)
		.toSorted((a, b) => a.tabIndex - b.tabIndex)
	const zero = collapsed.filter(item => item.tabIndex === 0)
	return [...positive, ...zero].map(item => item.el)
}

function moveTabFocus(root: Element, target: Element, backwards: boolean, order: Element[]): void {
	const at = order.indexOf(target)
	let startIndex: number
	if (at >= 0) {
		startIndex = backwards
			? at === 0
				? order.length - 1
				: at - 1
			: at === order.length - 1
				? 0
				: at + 1
	} else if (target !== root) {
		// Focused element has tabindex="-1" (not in tab order): move relative to its flat-tree position.
		const flat = [...elementsIn(root)]
		const targetPos = flat.indexOf(target)
		if (targetPos >= 0) {
			const nextIdx = backwards
				? order.findLastIndex(el => flat.indexOf(el) < targetPos)
				: order.findIndex(el => flat.indexOf(el) > targetPos)
			startIndex = nextIdx >= 0 ? nextIdx : backwards ? order.length - 1 : 0
		} else {
			startIndex = backwards ? order.length - 1 : 0
		}
	} else {
		startIndex = backwards ? order.length - 1 : 0
	}

	for (let step = 0; step < order.length; step++) {
		const idx = backwards
			? (startIndex - step + order.length) % order.length
			: (startIndex + step) % order.length
		const candidate = order[idx]
		if (!candidate) continue
		focus(candidate)
		if (activeElementIn(root) === candidate) return
	}
	throw new Error('Tab could not focus a visible control')
}

const NATIVE_ENTER_INPUT_TYPES = new Set(['button', 'image', 'reset', 'submit'])
const NATIVE_SPACE_INPUT_TYPES = new Set(['button', 'checkbox', 'radio', 'reset', 'submit'])

function isNativeEnterActivatable(el: Element): boolean {
	if (isNativelyDisabled(el)) return false
	const tag = el.localName
	if (tag === 'button') return true
	if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true
	if (tag === 'summary') return isFirstDetailsSummary(el)
	if (tag === 'input') {
		return NATIVE_ENTER_INPUT_TYPES.has((el.getAttribute('type') ?? 'text').toLowerCase())
	}
	return false
}

function isNativeSpaceActivatable(el: Element): boolean {
	if (isNativelyDisabled(el)) return false
	const tag = el.localName
	if (tag === 'button') return true
	if (tag === 'summary') return isFirstDetailsSummary(el)
	if (tag === 'input') {
		return NATIVE_SPACE_INPUT_TYPES.has((el.getAttribute('type') ?? 'text').toLowerCase())
	}
	return false
}

function nativeActivate(el: Element): void {
	const view = viewOf(el)
	if (el instanceof view.HTMLElement) el.click()
}

function hasNoModifiers(mods: KeyMods): boolean {
	return !mods.shiftKey && !mods.ctrlKey && !mods.altKey && !mods.metaKey
}

async function press(root: Element, combo: string, timeoutMs: number, signal?: AbortSignal) {
	const { key, mods } = parseKey(combo)
	const tab = key === 'Tab' && !mods.ctrlKey && !mods.altKey && !mods.metaKey
	const focused = () => {
		const el = activeElementIn(root)
		return el && renderedWithin(root)(el) ? el : null
	}
	const target = focused() ?? root
	const proceed = keyEvent(target, 'keydown', key, mods)
	if (proceed) {
		if (tab) {
			const order = await waitFor(root, 'a tabbable control', timeoutMs, signal, () => {
				const candidates = tabbables(root, focused())
				return candidates.length ? candidates : null
			})
			moveTabFocus(root, target, mods.shiftKey, order)
		} else if (
			(key === 'ArrowDown' || key === 'ArrowUp') &&
			hasNoModifiers(mods) &&
			target instanceof viewOf(target).HTMLSelectElement
		) {
			moveSelection(target, key === 'ArrowDown' ? 1 : -1)
		} else if (key === 'Enter' && hasNoModifiers(mods) && isNativeEnterActivatable(target)) {
			nativeActivate(target)
		}
	}
	const keyupTarget = focused() ?? root
	const keyupProceed = keyEvent(keyupTarget, 'keyup', key, mods)
	if (
		proceed &&
		keyupProceed &&
		key === ' ' &&
		hasNoModifiers(mods) &&
		keyupTarget === target &&
		isNativeSpaceActivatable(target)
	) {
		nativeActivate(target)
	}
}

const POLL_MS = 50

function waitFor<T>(
	root: Element,
	target: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	find: () => T | null,
): Promise<T> {
	if (signal?.aborted) return Promise.reject(abortReason(signal))
	const value = find()
	if (value !== null) return Promise.resolve(value)
	const view = viewOf(root)
	return new Promise((resolve, reject) => {
		const check = () => {
			const result = find()
			if (result === null) return
			cleanup()
			resolve(result)
		}
		const observer = new view.MutationObserver(check)
		const poll = view.setInterval(check, POLL_MS)
		const timer = view.setTimeout(() => {
			cleanup()
			reject(new Error(`Timed out after ${timeoutMs}ms waiting for "${target}"`))
		}, timeoutMs)
		const onAbort = () => {
			cleanup()
			reject(signal ? abortReason(signal) : new Error('Aborted'))
		}
		const cleanup = () => {
			observer.disconnect()
			view.clearInterval(poll)
			view.clearTimeout(timer)
			signal?.removeEventListener('abort', onAbort)
		}
		signal?.addEventListener('abort', onAbort, { once: true })
		observer.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			characterData: true,
		})
	})
}

async function act(
	agent: AgentBridge | undefined,
	step: string | ActStep,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (!agent)
		throw new Error('"act" needs the preview to expose an @ui-sdk agent as window.glimpseAgent')
	const request = typeof step === 'string' ? { ref: step, action: 'press', args: [] } : step
	const result = await abortable(agent.act({ steps: [request] }), signal)
	if (typeof result === 'object' && result !== null && 'ok' in result && result.ok === false) {
		const error = 'error' in result ? result.error : undefined
		const message =
			typeof error === 'object' && error !== null && 'message' in error
				? String(error.message)
				: `act ${request.action} on "${request.ref}" failed`
		throw new Error(message)
	}
}

const settle = (root: Element) =>
	new Promise<void>(resolve => {
		viewOf(root).setTimeout(() => resolve(), 0)
	})

export async function runStep(step: Step, options: RunOptions): Promise<void> {
	const { root, agent, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options
	if (signal?.aborted) throw abortReason(signal)
	if ('click' in step) click(mustResolve(root, step.click))
	else if ('drag' in step) await drag(mustResolve(root, step.drag.target), step.drag, signal)
	else if ('type' in step) typeText(root, step.type.text, step.type.into)
	else if ('press' in step) await press(root, step.press, timeoutMs, signal)
	else if ('waitFor' in step)
		await waitFor(root, step.waitFor, timeoutMs, signal, () => resolveTarget(root, step.waitFor))
	else await act(agent, step.act, signal)
	await abortable(settle(root), signal)
}

export function describeStep(step: Step): string {
	if ('click' in step) return `click "${step.click}"`
	if ('drag' in step)
		return `drag "${step.drag.target}" from [${step.drag.from.join(', ')}] to [${step.drag.to.join(', ')}]`
	if ('type' in step)
		return `type "${step.type.text}"${step.type.into ? ` into "${step.type.into}"` : ''}`
	if ('press' in step) return `press ${step.press}`
	if ('waitFor' in step) return `wait for "${step.waitFor}"`
	return typeof step.act === 'string'
		? `act press "${step.act}"`
		: `act ${step.act.action} on "${step.act.ref}"`
}
