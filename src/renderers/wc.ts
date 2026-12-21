import { type Props, defineRenderer, pickExport } from './contract.js'

export interface DomHandle {
	container: HTMLElement
	update(props: Props): void
}

let generated = 0

export const mountDom = (
	container: HTMLElement,
	mod: Record<string, unknown>,
	props: Props,
): DomHandle => {
	const target = pickExport(mod)
	if (typeof target === 'string') {
		container.innerHTML = target
		return { container, update: () => {} }
	}
	if (isElementClass(target)) {
		const el = document.createElement(tagFor(target))
		const applied = new Set<string>()
		applyAttributes(el, props, applied)
		container.replaceChildren(el)
		return { container, update: next => applyAttributes(el, next, applied) }
	}
	if (typeof target === 'function') {
		const render = (next: Props) => {
			const result: unknown = Reflect.apply(target, undefined, [next])
			if (result instanceof Node) container.replaceChildren(result)
			else if (typeof result === 'string') container.innerHTML = result
			else throw new Error('Example function must return a DOM node or an HTML string')
		}
		render(props)
		return { container, update: render }
	}
	throw new Error(
		'Example must export a custom element class, a render function, or an HTML string',
	)
}

export const domRenderer = {
	mount: mountDom,
	update: (handle: DomHandle, props: Props) => handle.update(props),
	unmount: (handle: DomHandle) => handle.container.replaceChildren(),
}

export default defineRenderer({
	id: 'wc',
	extensions: ['.wc.ts', '.wc.js', '.ts', '.js'],
	...domRenderer,
})

function isElementClass(value: unknown): value is CustomElementConstructor {
	return typeof value === 'function' && value.prototype instanceof HTMLElement
}

function tagFor(ctor: CustomElementConstructor): string {
	const existing = customElements.getName(ctor)
	if (existing) return existing
	// This module may be duplicated across chunks, so never trust the counter alone.
	let tag = `glimpse-element-${++generated}`
	while (customElements.get(tag)) tag = `glimpse-element-${++generated}`
	customElements.define(tag, ctor)
	return tag
}

const ATTRIBUTE_NAME = /^[A-Za-z_][\w.-]*$/
const UNSAFE_ATTRIBUTES = new Set([
	'action',
	'formaction',
	'href',
	'src',
	'srcdoc',
	'srcset',
	'xlink:href',
	'style',
])

export function assertSafeAttribute(name: string): void {
	const lower = name.toLowerCase()
	if (!ATTRIBUTE_NAME.test(name) || lower.startsWith('on') || UNSAFE_ATTRIBUTES.has(lower))
		throw new Error(`Refusing to set attribute "${name}"`)
}

function applyAttributes(el: HTMLElement, props: Props, applied: Set<string>): void {
	for (const name of Object.keys(props)) assertSafeAttribute(name)
	for (const name of applied) {
		if (!Object.hasOwn(props, name)) {
			el.removeAttribute(name)
			applied.delete(name)
		}
	}
	for (const [name, value] of Object.entries(props)) {
		if (value === false || value === null || value === undefined) {
			el.removeAttribute(name)
			applied.delete(name)
		} else if (value === true) {
			el.setAttribute(name, '')
			applied.add(name)
		} else if (typeof value === 'string' || typeof value === 'number') {
			el.setAttribute(name, String(value))
			applied.add(name)
		} else {
			Reflect.set(el, name, value)
		}
	}
}
