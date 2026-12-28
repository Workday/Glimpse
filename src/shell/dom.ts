import type { Store } from './store.js'
import { FRAMEWORK_LABELS, frameworkLabel, monogram } from '../shell-data.js'

export { FRAMEWORK_LABELS, frameworkLabel, monogram }

export type Child = Node | string | number | false | null | undefined
export type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>

export function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attrs?: Attrs | null,
	...children: (Child | Child[])[]
): HTMLElementTagNameMap[K]
export function h(tag: string, attrs?: Attrs | null, ...children: (Child | Child[])[]): HTMLElement
export function h(
	tag: string,
	attrs?: Attrs | null,
	...children: (Child | Child[])[]
): HTMLElement {
	const el = document.createElement(tag)
	setAttrs(el, attrs)
	append(el, children)
	return el
}

export function setAttrs(el: Element, attrs: Attrs | null | undefined): void {
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (typeof value === 'function') el.addEventListener(key.replace(/^on/, ''), value)
		else if (value === true) el.setAttribute(key, '')
		else if (value !== false && value !== null && value !== undefined)
			el.setAttribute(key, String(value))
	}
}

export function append(el: Element | DocumentFragment, children: (Child | Child[])[]): void {
	for (const child of children.flat()) {
		if (child === false || child === null || child === undefined) continue
		el.append(typeof child === 'number' ? String(child) : child)
	}
}

const SVG = 'http://www.w3.org/2000/svg'

const ICONS = {
	home: [['path', { d: 'M1.5 7 8 1.5 14.5 7M3 6v8h10V6M6.5 14V9.5h3V14' }]],
	family: [['path', { d: 'm1.5 5 6.5-3 6.5 3L8 8zM1.5 8 8 11l6.5-3M1.5 11 8 14l6.5-3' }]],
	pin: [['path', { d: 'm9 1 6 6-2 1-3 3v3l-8-8h3l3-3zM6 10l-4 4' }]],
	search: [
		['circle', { cx: 7, cy: 7, r: 4.5 }],
		['path', { d: 'm13.5 13.5-3.3-3.3' }],
	],
	sidebar: [
		['rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }],
		['path', { d: 'M6 2.5v11' }],
	],
	workbench: [
		['rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }],
		['path', { d: 'M10 2.5v11' }],
	],
	focus: [
		['path', { d: 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4' }],
		['circle', { cx: 8, cy: 8, r: 2 }],
	],
	link: [
		[
			'path',
			{
				d: 'M7 5.5 9.5 3a2.5 2.5 0 0 1 3.5 3.5L10.5 9M9 10.5 6.5 13A2.5 2.5 0 0 1 3 9.5L5.5 7M6 10l4-4',
			},
		],
	],
	isolate: [
		[
			'path',
			{ d: 'M9.5 2.5h4v4M13.5 2.5 8 8M7 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9' },
		],
	],
	copy: [
		['rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }],
		['path', { d: 'M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2' }],
	],
	check: [['path', { d: 'm3 8.5 3 3 7-7', pathLength: 1 }]],
	code: [['path', { d: 'm5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5' }]],
	close: [['path', { d: 'm4 4 8 8M12 4l-8 8' }]],
	play: [['path', { d: 'M4.5 3v10l8-5z', fill: 'currentColor' }]],
	step: [['path', { d: 'M4 3.5v9l6-4.5zM12.5 3.5v9' }]],
	reset: [['path', { d: 'M3 8a5 5 0 1 0 1.5-3.6L3 6M3 2.5V6h3.5' }]],
	refresh: [
		[
			'path',
			{ d: 'M2.5 6a5.8 5.8 0 0 1 11 0M10 6h3.5V2.5M13.5 10a5.8 5.8 0 0 1-11 0M6 10H2.5v3.5' },
		],
	],
	sun: [
		['circle', { cx: 8, cy: 8, r: 2.8 }],
		[
			'path',
			{
				d: 'M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9',
			},
		],
	],
	moon: [['path', { d: 'M13.5 9.6A5.5 5.5 0 0 1 6.4 2.5a5.5 5.5 0 1 0 7.1 7.1Z' }]],
	viewport: [
		['rect', { x: 1.5, y: 3, width: 13, height: 8.5, rx: 1.5 }],
		['path', { d: 'M5.5 14h5' }],
	],
	env: [
		['rect', { x: 1.5, y: 2, width: 13, height: 10, rx: 2 }],
		['path', { d: 'M5.5 14.5h5M4.5 7h7M9 5v4' }],
	],
	controls: [
		['path', { d: 'M1.5 4.5h7M12.5 4.5h2M1.5 11.5h2M7.5 11.5h7' }],
		['circle', { cx: 10.5, cy: 4.5, r: 2 }],
		['circle', { cx: 5.5, cy: 11.5, r: 2 }],
	],
	interact: [
		['path', { d: 'M2 3.5h9M2 8h5M2 12.5h5' }],
		['path', { d: 'M10 7v6l4.5-3z', fill: 'currentColor' }],
	],
	a11y: [
		['circle', { cx: 8, cy: 2.5, r: 1.6, fill: 'currentColor', stroke: 'none' }],
		['path', { d: 'M2 5q6 2 12 0M8 6v3l-3.5 5.5M8 9l3.5 5.5' }],
	],
	agent: [
		['rect', { x: 1.5, y: 4.5, width: 13, height: 9, rx: 3 }],
		['path', { d: 'M8 1.5v3M5.5 8v2M10.5 8v2' }],
	],
	diff: [['path', { d: 'M1.5 5h5M4 2.5v5M9.5 11h5M11 2.5l-6 11' }]],
	chevron: [['path', { d: 'm6 4 4 4-4 4' }]],
	skill: [
		['path', { d: 'M4.5 1.5h4.8l3.2 3.2v8.8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z' }],
		['path', { d: 'M9.3 1.5v3.2h3.2' }],
		['path', { d: 'm7 7.5-1.5 2L7 11.5m2-4 1.5 2-1.5 2' }],
	],
	doc: [
		['rect', { x: 3, y: 1.5, width: 10, height: 13, rx: 1.5 }],
		['path', { d: 'M5.5 5h5M5.5 8h5M5.5 11h2.5' }],
	],
	example: [
		['rect', { x: 1.5, y: 2, width: 13, height: 12, rx: 2 }],
		['path', { d: 'M1.5 5.5h13M5 9.5h6' }],
	],
	rtl: [['path', { d: 'M14 3H6M14 7H9M14 11H2m3-3-3 3 3 3' }]],
	grid: [
		['rect', { x: 2, y: 2, width: 12, height: 12, rx: 1.5 }],
		['path', { d: 'M8 2v12M2 8h12' }],
	],
	outlines: [
		['rect', { x: 2, y: 2, width: 12, height: 12, 'stroke-dasharray': '2 2' }],
		['rect', { x: 5.5, y: 5.5, width: 5, height: 5 }],
	],
	motion: [
		['path', { d: 'M3 4h3M1 8h3M3 12h3' }],
		['circle', { cx: 10.5, cy: 8, r: 4 }],
	],
	terminal: [
		['rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2 }],
		['path', { d: 'm4.5 6 2 2-2 2M8.5 10h3' }],
	],
} satisfies Record<string, [string, Record<string, string | number>][]>

export type IconName = keyof typeof ICONS

export function icon(name: IconName): SVGSVGElement {
	const svg = document.createElementNS(SVG, 'svg')
	for (const [k, v] of Object.entries({
		class: 'icon',
		viewBox: '0 0 16 16',
		width: 16,
		height: 16,
		fill: 'none',
		stroke: 'currentColor',
		'stroke-width': 1.5,
		'stroke-linecap': 'round',
		'stroke-linejoin': 'round',
		'aria-hidden': 'true',
	}))
		svg.setAttribute(k, String(v))
	for (const [tag, attrs] of ICONS[name]) {
		const shape = document.createElementNS(SVG, tag)
		for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, String(v))
		svg.append(shape)
	}
	return svg
}

export async function copyText(text: string | Promise<string>): Promise<void> {
	if (typeof text !== 'string') {
		// Safari requires clipboard.write to start during the click, before source files resolve.
		if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
			const blob = text.then(value => new Blob([value], { type: 'text/plain' }))
			try {
				await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
				return
			} catch {
				const content = await blob
				await copyText(await content.text())
				return
			}
		}
		await copyText(await text)
		return
	}
	try {
		await navigator.clipboard.writeText(text)
	} catch {
		const area = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;opacity:0' })
		area.value = text
		document.body.append(area)
		try {
			area.select()
			if (!document.execCommand('copy')) throw new Error('Could not copy to clipboard')
		} finally {
			area.remove()
		}
	}
}

export function copyButtons(cleanups: (() => void)[], feedback: 'label' | 'icon' = 'label') {
	const status = h('span', { class: 'sr-only', role: 'status' })
	const timers = new Set<ReturnType<typeof setTimeout>>()
	cleanups.push(() => {
		for (const timer of timers) clearTimeout(timer)
		timers.clear()
	})

	const makeCopyButton = (
		label: string,
		iconName: IconName,
		className: string,
		getText: () => string | Promise<string>,
		ariaLabel?: string,
		getStatus?: () => string,
	) => {
		const labelEl = h('span', { class: 'agent-action-label' }, label)
		const check = icon('check')
		check.classList.add('copy-check')
		const button = h(
			'button',
			{ type: 'button', class: className, 'aria-label': ariaLabel },
			icon(iconName),
			check,
			labelEl,
		)
		let resetTimer: ReturnType<typeof setTimeout> | undefined
		const run = () => {
			void (async () => {
				const statusMessage = getStatus?.() ?? `${label} copied to clipboard`
				try {
					await copyText(getText())
				} catch {
					status.textContent = 'Could not copy to clipboard'
					return
				}
				if (!button.isConnected) return
				button.dataset['copied'] = 'true'
				if (feedback === 'label') labelEl.textContent = 'Copied'
				status.textContent = statusMessage
				if (resetTimer !== undefined) {
					clearTimeout(resetTimer)
					timers.delete(resetTimer)
				}
				const timer = setTimeout(() => {
					delete button.dataset['copied']
					if (feedback === 'label') labelEl.textContent = label
					timers.delete(timer)
					resetTimer = undefined
				}, 1400)
				resetTimer = timer
				timers.add(timer)
			})()
		}
		button.addEventListener('click', run)
		return { button, run }
	}
	return { status, makeCopyButton }
}

export function segmented(
	label: string,
	value: string,
	options: { value: string; label: string; title?: string }[],
	onChange: (value: string) => void,
	className = '',
): HTMLElement {
	const control = h(
		'ui-segmented-control',
		{ class: `segmented ${className}`.trim(), 'aria-label': label, 'default-value': value },
		h('ui-segmented-control-indicator'),
		options.map(o => h('ui-segmented-control-item', { value: o.value, title: o.title }, o.label)),
	)
	control.addEventListener('valuechange', event => {
		const next = detailValue(event)
		if (typeof next === 'string') onChange(next)
	})
	return control
}

export function detailValue(event: Event): unknown {
	const detail: unknown = event instanceof CustomEvent ? event.detail : null
	return typeof detail === 'object' && detail !== null && 'value' in detail
		? detail.value
		: undefined
}

export function environmentSwitches(store: Store) {
	const { env } = store.get()
	const theme = segmented(
		'Preview theme',
		env.theme,
		[
			{ value: 'light', label: 'Light' },
			{ value: 'dark', label: 'Dark' },
		],
		value => store.set({ env: { ...store.get().env, theme: value === 'dark' ? 'dark' : 'light' } }),
	)
	const dir = segmented(
		'Preview direction',
		env.dir,
		[
			{ value: 'ltr', label: 'LTR' },
			{ value: 'rtl', label: 'RTL' },
		],
		value => store.set({ env: { ...store.get().env, dir: value === 'rtl' ? 'rtl' : 'ltr' } }),
	)
	return { theme, dir }
}
