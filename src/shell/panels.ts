import { formatShortcut } from '@ui-sdk/web'
import type { Ctx, DevFeature, Specimen } from './context.js'
import { copyButtons, detailValue, h, icon } from './dom.js'
import { focusTabs } from './focus.js'
import { a11yPanel } from './panels/a11y.js'
import { codePanel } from './panels/code.js'
import { controlsPanel } from './panels/controls.js'
import { diffPanel } from './panels/diff.js'
import { environmentPanel } from './panels/environment.js'
import { createFocusDock } from './panels/focus-dock.js'
import { interactionsPanel } from './panels/interactions.js'
import { webmcpPanel } from './panels/webmcp.js'
import { setControlValue } from './specimen.js'
import { DRAWER_TABS, drawerTabs, type DrawerTab } from './store.js'

function updateBadge(badge: HTMLElement, count: number, noun: string) {
	badge.hidden = count === 0
	badge.textContent = count === 0 ? '' : count > 99 ? '99+' : String(count)
	const description = `${count} ${noun}${count === 1 ? '' : 's'}`
	badge.setAttribute('aria-label', description)
	const button = badge.closest('button')
	if (button)
		button.setAttribute('aria-label', count ? `${button.title}, ${description}` : button.title)
}

export function createDrawer(
	ctx: Ctx,
	cleanups: (() => void)[],
	devFeature?: DevFeature,
): HTMLElement {
	let engaged = false
	const { status, makeCopyButton } = copyButtons(cleanups)
	let promptAction: { target: Specimen; button: HTMLButtonElement } | undefined
	const copyPrompt = (target: Specimen) => {
		if (promptAction?.target === target) return promptAction.button
		const { button } = makeCopyButton(
			'Copy prompt',
			'copy',
			'button small',
			() => ctx.buildPrompt(target.example.id).prompt,
		)
		button.dataset['playgroundCopyPrompt'] = ''
		promptAction = { target, button }
		return button
	}
	const panels: Record<DrawerTab, () => HTMLElement> = {
		environment: () => environmentPanel(ctx),
		controls: () => controlsPanel(ctx),
		interactions: () => interactionsPanel(ctx, cleanups, () => engaged),
		a11y: () => a11yPanel(ctx),
		code: () => codePanel(ctx, makeCopyButton),
		diff: () => diffPanel(ctx, copyPrompt, devFeature),
		webmcp: () => webmcpPanel(ctx, makeCopyButton),
	}
	const a11yBadge = h('span', { class: 'drawer-tab-badge', hidden: true })
	const syncA11yBadge = () => {
		const count = ctx.a11y?.report?.violations.length ?? 0
		updateBadge(a11yBadge, count, 'violation')
	}
	ctx.on('a11y', syncA11yBadge)
	ctx.on('active', syncA11yBadge)
	const diffBadge = h('span', { class: 'drawer-tab-badge diff-badge', hidden: true })
	const syncDiffBadge = () => {
		let liveCount = 0
		for (const specimen of ctx.specimens.values()) {
			const fw = specimen.liveFramework ?? specimen.framework
			if (specimen.ephemeral(fw) !== null) liveCount++
		}
		const baselineCount =
			ctx.diff.report?.entries.filter(entry => entry.status !== 'unchanged').length ?? 0
		updateBadge(diffBadge, liveCount || baselineCount, liveCount ? 'live edit' : 'change')
	}
	ctx.on('edit', syncDiffBadge)
	ctx.on('diff', syncDiffBadge)
	const docsTabs = drawerTabs(ctx.specimens.size > 0)
	const available = ctx.specimens.size ? DRAWER_TABS : docsTabs
	const initial = ctx.store.get().drawer ?? 'environment'
	const panelHosts = new Map<DrawerTab, HTMLElement>()
	const mountedPanels = new Set<DrawerTab>()
	const ensurePanel = (tab: DrawerTab) => {
		if (mountedPanels.has(tab)) return
		mountedPanels.add(tab)
		panelHosts.get(tab)?.append(panels[tab]())
	}
	const tablist = h('ui-tabs-list', { class: 'drawer-tablist', 'aria-label': 'Workbench' })
	const buttons = available.map(t => {
		const tab = h(
			'ui-tabs-tab',
			{ value: t.id },
			h(
				'button',
				{ type: 'button', title: t.label, 'aria-label': t.label },
				icon(t.icon),
				h('span', { class: 'drawer-tab-label', 'aria-hidden': 'true' }, t.short),
				t.id === 'a11y' ? a11yBadge : t.id === 'diff' ? diffBadge : null,
			),
		)
		tab.addEventListener('click', () => {
			if (ctx.store.get().focus && ctx.store.get().drawer !== t.id)
				ctx.openDrawer(t.id, undefined, { focus: false })
		})
		return { id: t.id, tab }
	})
	let drawerEl: HTMLElement | null = null
	const syncTabs = () => {
		const state = ctx.store.get()
		const visible = state.focus ? focusTabs(ctx) : docsTabs
		const active = document.activeElement
		const hadFocus = active instanceof Node && drawerEl !== null && drawerEl.contains(active)
		let position = 0
		for (const { id, tab } of buttons) {
			if (!visible.some(t => t.id === id)) tab.remove()
			else {
				const next = tablist.children.item(position++)
				if (next !== tab) tablist.insertBefore(tab, next)
			}
		}
		if (state.focus && state.drawer && !visible.some(t => t.id === state.drawer))
			ctx.openDrawer(visible[0]?.id ?? 'webmcp', undefined, { focus: hadFocus })
	}
	syncTabs()
	ctx.on('active', syncTabs)
	ctx.on('edit', syncTabs)
	ctx.on('diff', syncTabs)
	const { dock, collapse, split } = createFocusDock(ctx, cleanups)
	const tabs = h(
		'ui-tabs',
		{ class: 'drawer-tabs', 'default-value': initial },
		h(
			'div',
			{ class: 'drawer-head' },
			tablist,
			dock,
			collapse,
			h(
				'button',
				{
					type: 'button',
					class: 'icon-button',
					'aria-label': 'Close workbench',
					title: `Close (${formatShortcut('mod+j')})`,
					onclick: () => ctx.closeDrawer(),
				},
				icon('close'),
			),
		),
		available.map(t => {
			const host = h('ui-tabs-panel', { value: t.id, class: 'drawer-panel' })
			panelHosts.set(t.id, host)
			return host
		}),
	)
	const initialOpen = ctx.store.get().drawer
	if (initialOpen) ensurePanel(initialOpen)
	tabs.addEventListener('valuechange', event => {
		const value = detailValue(event)
		const tab = available.find(t => t.id === value)
		if (tab && ctx.store.get().drawer !== tab.id)
			ctx.openDrawer(tab.id, undefined, { focus: false })
	})
	ctx.store.subscribe((state, previous) => {
		if (state.focus !== previous.focus) syncTabs()
		if (state.drawer) {
			ensurePanel(state.drawer)
			setControlValue(tabs, state.drawer)
		}
	})
	const drawer = h('aside', { class: 'drawer', 'aria-label': 'Workbench' }, split, tabs, status)
	drawerEl = drawer
	syncDiffBadge()
	syncA11yBadge()
	const track = (event: Event) => {
		engaged = event.target instanceof Node && drawer.contains(event.target)
	}
	const events = new AbortController()
	document.addEventListener('pointerdown', track, { capture: true, signal: events.signal })
	document.addEventListener('focusin', track, { signal: events.signal })
	cleanups.push(
		() => events.abort(),
		ctx.store.subscribe((state, previous) => {
			if (state.drawer !== previous.drawer) engaged = state.drawer !== null
		}),
	)
	return drawer
}
