import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import type { Ctx } from '../context.js'
import { h, icon } from '../dom.js'
import { keyHint } from '../key-hints.js'

const maxHeight = () => Math.max(160, Math.floor(window.innerHeight * 0.6))
const clampHeight = (value: number) => Math.min(maxHeight(), Math.max(160, Math.round(value)))

export function createFocusDock(ctx: Ctx, cleanups: (() => void)[]) {
	const { store } = ctx
	const dock = h(
		'button',
		{
			type: 'button',
			class: 'icon-button focus-position',
			onclick: () =>
				store.set({ focusDock: store.get().focusDock === 'bottom' ? 'right' : 'bottom' }),
		},
		icon('workbench'),
	)
	const collapse = h(
		'button',
		{
			type: 'button',
			class: 'icon-button focus-collapse',
			'aria-keyshortcuts': ariaKeyshortcuts('mod+j'),
			onclick: () => ctx.toggleDrawer(),
		},
		icon('chevron'),
		keyHint('mod+j'),
	)
	const split = h('div', {
		class: 'focus-split',
		role: 'separator',
		tabindex: 0,
		'aria-label': 'Resize workbench',
		'aria-orientation': 'horizontal',
		'aria-valuemin': '160',
	})
	const sync = () => {
		const { focus, drawer, focusDock, focusHeight } = store.get()
		dock.hidden = collapse.hidden = !focus
		split.hidden = !focus || !drawer || focusDock === 'right'
		dock.title = focusDock === 'bottom' ? 'Dock right' : 'Dock bottom'
		dock.setAttribute('aria-label', dock.title)
		const action = drawer ? 'Collapse workbench' : 'Expand workbench'
		collapse.title = action + ' (' + formatShortcut('mod+j') + ')'
		collapse.setAttribute('aria-label', action)
		collapse.setAttribute('aria-expanded', String(!!drawer))
		split.setAttribute('aria-valuemax', String(maxHeight()))
		split.setAttribute('aria-valuenow', String(clampHeight(focusHeight)))
	}
	let drag: { id: number; y: number; height: number } | null = null
	const stop = () => {
		if (drag) ctx.setResizing(false)
		drag = null
	}
	split.addEventListener('pointerdown', e => {
		if (e.button !== 0) return
		e.preventDefault()
		split.setPointerCapture?.(e.pointerId)
		drag = { id: e.pointerId, y: e.clientY, height: clampHeight(store.get().focusHeight) }
		ctx.setResizing(true)
	})
	split.addEventListener('pointermove', e => {
		if (drag?.id === e.pointerId)
			store.set({ focusHeight: clampHeight(drag.height + drag.y - e.clientY) })
	})
	for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
		split.addEventListener(event, stop)
	split.addEventListener('keydown', e => {
		if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
		e.preventDefault()
		store.set({
			focusHeight: clampHeight(
				clampHeight(store.get().focusHeight) + (e.key === 'ArrowUp' ? 16 : -16),
			),
		})
	})
	window.addEventListener('resize', sync)
	cleanups.push(store.subscribe(sync), () => window.removeEventListener('resize', sync))
	sync()
	return { dock, collapse, split }
}
