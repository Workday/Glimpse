// @vitest-environment happy-dom
import { ariaKeyshortcuts } from '@ui-sdk/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEY_HINT_DELAY_MS, bindKeyHints, isEditableElement } from '../src/shell/key-hints.js'

const MOD = ariaKeyshortcuts('mod')
const MOD_FLAGS = { metaKey: MOD === 'Meta', ctrlKey: MOD === 'Control' }
const MOD_DOWN = { key: MOD, ...MOD_FLAGS }
const ALT_DOWN = { key: 'Alt', altKey: true }

let root: HTMLElement
let unbind: () => void

const press = (init: KeyboardEventInit, target: EventTarget = document.body) =>
	target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))

const held = () => root.dataset['keys']

beforeEach(() => {
	vi.useFakeTimers()
	root = document.createElement('div')
	document.body.replaceChildren(root)
	unbind = bindKeyHints(root)
})

afterEach(() => {
	unbind()
	vi.useRealTimers()
	document.body.replaceChildren()
})

describe('hold-to-reveal key hints', () => {
	it('reveals command hints only after the hold delay', () => {
		press(MOD_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS - 1)
		expect(held()).toBeUndefined()
		vi.advanceTimersByTime(1)
		expect(held()).toBe('mod')
	})

	it('never flashes for quick chords, second modifiers, or key repeat restarts', () => {
		press(MOD_DOWN)
		vi.advanceTimersByTime(100)
		press({ key: 'c', ...MOD_FLAGS })
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS * 2)
		expect(held()).toBeUndefined()

		press(MOD_DOWN)
		press({ key: 'Shift', shiftKey: true, ...MOD_FLAGS })
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS * 2)
		expect(held()).toBeUndefined()

		press(MOD_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS - 50)
		press({ ...MOD_DOWN, repeat: true })
		vi.advanceTimersByTime(50)
		expect(held()).toBe('mod')
	})

	it('clears on keyup, window blur, pointerdown, visibility change, and any other key', () => {
		const clearers: (() => void)[] = [
			() => window.dispatchEvent(new KeyboardEvent('keyup', { key: MOD })),
			() => window.dispatchEvent(new Event('blur')),
			() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })),
			() => document.dispatchEvent(new Event('visibilitychange')),
			() => press({ key: 'j', ...MOD_FLAGS }),
		]
		for (const clearHints of clearers) {
			press(MOD_DOWN)
			vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
			expect(held()).toBe('mod')
			clearHints()
			expect(held()).toBeUndefined()
		}
	})

	it('suppresses both modifier hints while focused in or moving focus to an editable field', () => {
		press(ALT_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBe('alt')

		const input = document.createElement('input')
		root.append(input)
		input.focus()
		expect(held()).toBeUndefined()

		press(ALT_DOWN, input)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBeUndefined()

		press(MOD_DOWN, input)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBeUndefined()

		input.blur()
		press(ALT_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS - 10)
		input.focus()
		vi.advanceTimersByTime(10)
		expect(held()).toBeUndefined()
	})

	it('keeps alt hints visible while holding Option across alt+[ / alt+] / alt+p presses until Alt is released', () => {
		press(ALT_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBe('alt')

		press({ key: '‘', code: 'BracketRight', altKey: true })
		expect(held()).toBe('alt')
		window.dispatchEvent(
			new KeyboardEvent('keyup', { key: '‘', code: 'BracketRight', altKey: true }),
		)
		expect(held()).toBe('alt')

		press({ key: 'π', code: 'KeyP', altKey: true })
		window.dispatchEvent(new KeyboardEvent('keyup', { key: 'π', code: 'KeyP', altKey: true }))
		expect(held()).toBe('alt')

		window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }))
		expect(held()).toBeUndefined()
	})

	it('carries Option hints across page navigation and clears if Alt was released during load', () => {
		press(ALT_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBe('alt')

		// Simulate MPA navigation (visibilitychange before pagehide) while Alt is held
		document.dispatchEvent(new Event('visibilitychange'))
		window.dispatchEvent(new Event('pagehide'))
		unbind()

		const nextRoot = document.createElement('div')
		document.body.replaceChildren(nextRoot)
		unbind = bindKeyHints(nextRoot)
		expect(nextRoot.dataset['keys']).toBe('alt')

		// If Alt was released during load, moving the pointer without altKey clears it
		document.body.dispatchEvent(new PointerEvent('pointermove', { altKey: false, bubbles: true }))
		expect(nextRoot.dataset['keys']).toBeUndefined()
		sessionStorage.clear()
	})

	it('stops listening after cleanup', () => {
		press(MOD_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		unbind()
		expect(held()).toBeUndefined()
		press(MOD_DOWN)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(held()).toBeUndefined()
	})
})

const makeEl = (html: string) => {
	const host = document.createElement('div')
	host.innerHTML = html
	return host.firstElementChild
}

describe('isEditableElement', () => {
	it('treats text-entry controls as editable and other controls as not', () => {
		expect(isEditableElement(makeEl('<input type="search">'))).toBe(true)
		expect(isEditableElement(makeEl('<input>'))).toBe(true)
		expect(isEditableElement(makeEl('<textarea></textarea>'))).toBe(true)
		expect(isEditableElement(makeEl('<select></select>'))).toBe(true)
		expect(isEditableElement(makeEl('<input type="checkbox">'))).toBe(false)
		expect(isEditableElement(makeEl('<button></button>'))).toBe(false)
		expect(isEditableElement(null)).toBe(false)
	})
})
