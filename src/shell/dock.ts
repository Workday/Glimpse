import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import type { Ctx } from './context.js'
import { h, icon } from './dom.js'
import { keyHint } from './key-hints.js'
import { DRAWER_TABS, VIEWPORTS } from './store.js'

export function createDock(ctx: Ctx, palette: HTMLElement): HTMLElement {
	const { store } = ctx
	const status = h('span', { class: 'dock-status-text mono' })
	const workbench = h(
		'button',
		{
			type: 'button',
			class: 'dock-button dock-primary',
			'aria-label': 'Workbench',
			'aria-keyshortcuts': ariaKeyshortcuts('mod+j'),
			title: `Workbench (${formatShortcut('mod+j')})`,
		},
		icon('workbench'),
		'Workbench',
		status,
		keyHint('mod+j'),
	)
	workbench.addEventListener('click', () => {
		ctx.toggleDrawer(workbench)
	})
	const render = () => {
		const { env, viewport, drawer } = store.get()
		const vp = VIEWPORTS.find(v => v.id === viewport)
		const flags = [
			env.grid && 'grid',
			env.outlines && 'outlines',
			env.reduceMotion && 'no motion',
		].filter(Boolean)
		const summary = [
			env.theme === 'dark' ? 'Dark' : 'Light',
			env.dir.toUpperCase(),
			vp?.width ? `${vp.width}` : 'Fluid',
			...flags,
		].join(' · ')
		status.textContent = summary
		workbench.setAttribute('aria-pressed', String(drawer !== null))
		const tab = DRAWER_TABS.find(t => t.id === drawer)
		workbench.title = tab
			? `Close workbench (${formatShortcut('mod+j')}) · ${summary}`
			: `Workbench (${formatShortcut('mod+j')}) · ${summary}`
	}
	store.subscribe(render)
	render()
	return h('div', { class: 'dock', role: 'toolbar', 'aria-label': 'Workbench' }, palette, workbench)
}
