import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import { h } from './dom.js'

export type KeyHintMode = 'mod' | 'alt'

export const KEY_HINT_DELAY_MS = 250

const ALT_CARRY_KEY = 'glimpse:key-hints:alt'
const ALT_CARRY_TTL_MS = 2500
const NAV_CARRY_KEY = 'glimpse:nav:focus'
const NAV_CARRY_TTL_MS = 10_000

const MODIFIERS = new Set(['Meta', 'Control', 'Alt', 'Shift'])
const NON_TEXT_INPUTS = /^(button|checkbox|radio|submit|reset|range|color|file|image)$/

export function isEditableElement(el: Element | null): boolean {
	if (!(el instanceof HTMLElement)) return false
	if (el.isContentEditable) return true
	if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
	return el instanceof HTMLInputElement && !NON_TEXT_INPUTS.test(el.type)
}

export function keyHint(
	keys: string,
	mode: KeyHintMode = keys.startsWith('alt+') ? 'alt' : 'mod',
): HTMLElement {
	return h(
		'kbd',
		{
			class: 'key-hint',
			'data-keys': mode,
			'aria-hidden': 'true',
		},
		formatShortcut(keys),
	)
}

function holdMode(event: KeyboardEvent): KeyHintMode | null {
	const held = [event.metaKey, event.ctrlKey, event.altKey, event.shiftKey].filter(Boolean)
	if (held.length !== 1 || isEditableElement(document.activeElement)) return null
	if (event.key === ariaKeyshortcuts('mod')) return 'mod'
	if (event.key === 'Alt') return 'alt'
	return null
}

function carry(key: string) {
	try {
		sessionStorage.setItem(key, String(Date.now()))
	} catch {}
}

function consume(key: string, ttl: number): boolean {
	try {
		const raw = sessionStorage.getItem(key)
		if (!raw) return false
		sessionStorage.removeItem(key)
		const age = Date.now() - Number(raw)
		return age >= 0 && age <= ttl
	} catch {
		return false
	}
}

export const carryNavFocus = () => carry(NAV_CARRY_KEY)
export const consumeNavFocus = () => consume(NAV_CARRY_KEY, NAV_CARRY_TTL_MS)

export function bindKeyHints(root: HTMLElement): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined
	let altHeld = false
	const clear = () => {
		clearTimeout(timer)
		timer = undefined
		altHeld = false
		delete root.dataset['keys']
	}
	if (consume(ALT_CARRY_KEY, ALT_CARRY_TTL_MS) && !isEditableElement(document.activeElement)) {
		altHeld = true
		root.dataset['keys'] = 'alt'
	}
	const onKeydown = (event: KeyboardEvent) => {
		if (event.repeat) return
		if (
			root.dataset['keys'] === 'alt' &&
			!MODIFIERS.has(event.key) &&
			event.altKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.shiftKey &&
			!isEditableElement(document.activeElement)
		) {
			altHeld = true
			return
		}
		clear()
		const mode = MODIFIERS.has(event.key) ? holdMode(event) : null
		if (mode)
			timer = setTimeout(() => {
				if (isEditableElement(document.activeElement)) return
				altHeld = mode === 'alt'
				root.dataset['keys'] = mode
			}, KEY_HINT_DELAY_MS)
	}
	const onKeyup = (event: KeyboardEvent) => {
		if (
			root.dataset['keys'] === 'alt' &&
			event.key !== 'Alt' &&
			event.altKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.shiftKey
		) {
			return
		}
		clear()
	}
	const onFocusIn = (event: FocusEvent) => {
		if (
			(event.target instanceof Element && isEditableElement(event.target)) ||
			isEditableElement(document.activeElement)
		)
			clear()
	}
	const onVisibilityChange = () => {
		clearTimeout(timer)
		timer = undefined
		delete root.dataset['keys']
	}
	const onPageHide = () => {
		if (altHeld) carry(ALT_CARRY_KEY)
	}
	const onPointerMove = (event: PointerEvent) => {
		if (root.dataset['keys'] === 'alt' && !event.altKey) clear()
	}
	const events = new AbortController()
	const { signal } = events
	window.addEventListener('keydown', onKeydown, { capture: true, signal })
	window.addEventListener('keyup', onKeyup, { capture: true, signal })
	window.addEventListener('blur', clear, { signal })
	window.addEventListener('pagehide', onPageHide, { signal })
	document.addEventListener('focusin', onFocusIn, { capture: true, signal })
	document.addEventListener('visibilitychange', onVisibilityChange, { signal })
	document.addEventListener('pointerdown', clear, { capture: true, signal })
	document.addEventListener('pointermove', onPointerMove, { passive: true, signal })
	return () => {
		events.abort()
		clear()
	}
}

export function blocksNavigation(event: KeyboardEvent) {
	return (
		event.defaultPrevented ||
		event.isComposing ||
		event.repeat ||
		document.querySelector('ui-dialog[open], ui-dialog-content:not([hidden])') !== null
	)
}

export function isEditing(event: KeyboardEvent) {
	return (
		isEditableElement(document.activeElement) ||
		(event.target instanceof Element && isEditableElement(event.target))
	)
}

const inWorkbench = (event: KeyboardEvent) =>
	event.target instanceof Element && event.target.closest('.drawer, .dock') !== null

export function bindNavigationKeys(actions: {
	singleKeys(): boolean
	escape(): boolean
	focus(): void
	reveal(): boolean
	toggle(): void
	pin(): void
	slot(number: string): void
	step(delta: number): void
	walkDoc(delta: number): void
	stepLocal(delta: number): boolean
}) {
	const events = new AbortController()
	const { signal } = events
	window.addEventListener(
		'keydown',
		event => {
			if (blocksNavigation(event)) return
			const { key, code, altKey, metaKey, ctrlKey, shiftKey } = event
			if (key === 'Escape') {
				if (actions.escape()) event.preventDefault()
				return
			}
			if (metaKey || ctrlKey || isEditing(event)) return
			if (altKey && !shiftKey) {
				if (actions.singleKeys() && /^Digit[1-9]$/.test(code)) {
					event.preventDefault()
					actions.slot(code.slice(-1))
					return
				}
				if (code === 'BracketLeft' || code === 'BracketRight') {
					event.preventDefault()
					actions.walkDoc(code === 'BracketLeft' ? -1 : 1)
					return
				}
				if (key === 'ArrowUp' || key === 'ArrowDown') {
					if (actions.stepLocal(key === 'ArrowUp' ? -1 : 1)) event.preventDefault()
					return
				}
				if (code === 'KeyP') {
					event.preventDefault()
					actions.pin()
					return
				}
				if (code === 'Period' || key === '.') {
					if (actions.reveal()) event.preventDefault()
					return
				}
				return
			}
			if (altKey || !actions.singleKeys() || inWorkbench(event)) return
			switch (key) {
				case '/':
					actions.focus()
					break
				case '.':
					actions.reveal()
					break
				case '\\':
					actions.toggle()
					break
				case '[':
				case ']':
					actions.step(key === '[' ? -1 : 1)
					break
				default:
					return
			}
			event.preventDefault()
		},
		{ signal },
	)
	return () => {
		events.abort()
	}
}
