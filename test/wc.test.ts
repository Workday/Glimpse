// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { assertSafeAttribute, mountDom } from '../src/renderers/wc.js'

class SafeElement extends HTMLElement {}

describe('web component attributes', () => {
	it.each([
		'onclick',
		'OnMouseOver',
		'srcdoc',
		'formaction',
		'href',
		'SRC',
		'style',
		'a b',
		'1x',
		'x"y',
	])('refuses %s', name => {
		expect(() => assertSafeAttribute(name)).toThrow(`Refusing to set attribute "${name}"`)
	})

	it('sets ordinary attributes and refuses the whole update on an unsafe one', () => {
		const container = document.createElement('div')
		const handle = mountDom(container, { default: SafeElement }, { label: 'Hi', size: 2 })
		const el = container.firstElementChild
		expect([el?.getAttribute('label'), el?.getAttribute('size')]).toEqual(['Hi', '2'])
		expect(() => handle.update({ label: 'Evil', onclick: 'alert(1)' })).toThrow('"onclick"')
		expect([el?.getAttribute('label'), el?.hasAttribute('onclick')]).toEqual(['Hi', false])
	})

	it('removes previously applied attributes when omitted from later updates without touching element-owned attributes', () => {
		const container = document.createElement('div')
		const handle = mountDom(container, { default: SafeElement }, { label: 'Hi', disabled: true })
		const el = container.firstElementChild
		el?.setAttribute('data-internal', 'keep')
		expect([el?.getAttribute('label'), el?.hasAttribute('disabled')]).toEqual(['Hi', true])

		handle.update({ label: 'Updated' })
		expect([
			el?.getAttribute('label'),
			el?.hasAttribute('disabled'),
			el?.getAttribute('data-internal'),
		]).toEqual(['Updated', false, 'keep'])

		handle.update({})
		expect([el?.hasAttribute('label'), el?.getAttribute('data-internal')]).toEqual([false, 'keep'])
	})
})
