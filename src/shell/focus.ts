import { ariaKeyshortcuts, formatShortcut, registerShortcut } from '@ui-sdk/web'
import { envToSearch } from '../runtime/env.js'
import { docPageOf } from '../shell-data.js'
import { buildExampleMarkdown } from './agent-rail.js'
import type { Ctx } from './context.js'
import { copyButtons, environmentSwitches, frameworkLabel, h, icon } from './dom.js'
import { keyHint } from './key-hints.js'
import { MIN_PREVIEW_WIDTH, setControlValue } from './specimen.js'
import {
	DRAWER_TABS,
	type DrawerTab,
	PIN_SLOTS,
	type PinSlot,
	type Store,
	VIEWPORTS,
} from './store.js'

export function focusTabs(ctx: Ctx) {
	const specimen = ctx.active()
	return DRAWER_TABS.filter(tab => {
		switch (tab.id) {
			case 'environment':
				return false
			case 'controls':
				return !!specimen?.liveVariant()?.controls.length
			case 'interactions':
				return !!specimen?.iframe && !!specimen.example.states.length
			case 'a11y':
				return !!specimen?.iframe
			case 'code':
				return !!specimen?.variant()
			case 'diff':
				return (
					!!ctx.diffEntries().length ||
					[...ctx.specimens.values()].some(s => s.ephemeral(s.liveFramework ?? s.framework))
				)
			case 'webmcp':
				return true
			default:
				return false
		}
	})
}

function defaultFocusTab(ctx: Ctx): DrawerTab {
	return focusTabs(ctx).find(tab => tab.id !== 'diff')?.id ?? 'webmcp'
}

export function prefersReducedMotion(store: Store) {
	return (
		store.get().env.reduceMotion || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
	)
}

type FocusTransition = 'enter-focus' | 'exit-focus' | 'step-next' | 'step-prev'

type Interruption = 'finish' | 'cancel'
const interruptions = new WeakMap<Ctx, (action: Interruption) => void>()

function transition(ctx: Ctx, kind: FocusTransition, update: () => void) {
	if (typeof document.startViewTransition !== 'function' || prefersReducedMotion(ctx.store)) {
		update()
		return
	}

	const root = document.documentElement
	root.dataset['glimpseVt'] = kind
	let pending = true
	const apply = () => {
		if (!pending) return
		pending = false
		update()
	}
	let view: ViewTransition
	try {
		view = document.startViewTransition(apply)
	} catch (error) {
		delete root.dataset['glimpseVt']
		if (!pending) throw error
		apply()
		return
	}
	const clear = () => {
		if (interruptions.get(ctx) !== interrupt) return
		interruptions.delete(ctx)
		delete root.dataset['glimpseVt']
	}
	// Skipping a transition still schedules its update, even after disposal.
	const interrupt = (action: Interruption) => {
		clear()
		view.skipTransition()
		if (action === 'finish') apply()
		else pending = false
	}
	interruptions.set(ctx, interrupt)
	void view.ready.catch(() => {})
	void view.finished.finally(clear).catch(() => {})
}

function selectSpecimen(ctx: Ctx, id: string) {
	ctx.setActive(id)
	if (ctx.store.get().stage === 'diff')
		ctx.openDrawer(defaultFocusTab(ctx), undefined, { focus: false })
}

export function openFocusExample(ctx: Ctx, id: string): boolean {
	interruptions.get(ctx)?.('finish')
	if (ctx.specimens.has(id)) {
		selectSpecimen(ctx, id)
		return true
	}
	const targetDoc = ctx.docOf(id)
	const example = ctx.data.examples[id]
	if (!targetDoc || !example) return false
	const url = new URL(ctx.url(docPageOf(targetDoc)), location.href)
	url.search = envToSearch(ctx.store.get().env)
	url.searchParams.set('focus', '1')
	const fw = ctx.active()?.framework
	const variant = example.variants.find(v => v.framework === fw) ?? example.variants[0]
	if (variant) url.searchParams.set('fw', variant.framework)
	url.hash = id
	location.assign(url.href)
	return true
}

export function stepFocus(ctx: Ctx, delta: number) {
	interruptions.get(ctx)?.('finish')
	if (!ctx.store.get().focus) return
	const ids = [...ctx.specimens.keys()]
	const index = ids.indexOf(ctx.store.get().active ?? '')
	const next = ids[(index + delta + ids.length) % ids.length]
	if (next && next !== ids[index])
		transition(ctx, delta > 0 ? 'step-next' : 'step-prev', () => selectSpecimen(ctx, next))
}

function pagerTitle(title: string) {
	const characters = Array.from(title)
	const split = Math.max(Math.ceil(characters.length / 2), characters.length - 8)
	return [h('span', null, characters.slice(0, split).join('')), characters.slice(split).join('')]
}

interface FocusPinActions {
	toggle(): void
	slot(): PinSlot | undefined
	canPin(): boolean
}

function createPager(ctx: Ctx, paletteId: string, pin: FocusPinActions) {
	const name = h('span', { class: 'focus-title', 'aria-live': 'polite' })
	const count = h('span', { class: 'mono subtle' })
	const searchHint = h('span', { id: 'glimpse-focus-search-hint', class: 'sr-only' })
	const jump = h(
		'button',
		{
			type: 'button',
			class: 'button focus-jump',
			'aria-haspopup': 'dialog',
			'aria-keyshortcuts': ariaKeyshortcuts('mod+k'),
			'aria-describedby': searchHint.id,
		},
		icon('search'),
		name,
		count,
		h('kbd', { class: 'kbd', 'aria-hidden': 'true' }, formatShortcut('mod+k')),
	)
	const jumpTrigger = h('ui-dialog-trigger', { for: paletteId }, jump)
	const step = (delta: number, label: string) => {
		const shortcut = delta < 0 ? 'alt+arrowup' : 'alt+arrowdown'
		const disabled = ctx.specimens.size < 2
		return h(
			'button',
			{
				type: 'button',
				class: 'icon-button',
				title: `${label} (${formatShortcut(shortcut)})`,
				'aria-label': label,
				'aria-keyshortcuts': disabled
					? null
					: `${delta < 0 ? '[' : ']'} ${ariaKeyshortcuts(shortcut)}`,
				disabled,
				onclick: () => stepFocus(ctx, delta),
			},
			icon('chevron'),
			disabled ? null : keyHint(shortcut, 'alt'),
		)
	}
	const pinButton = h(
		'button',
		{
			type: 'button',
			class: 'icon-button focus-pin',
			'aria-pressed': 'false',
			'aria-keyshortcuts': ariaKeyshortcuts('alt+p'),
			onclick: () => pin.toggle(),
		},
		icon('pin'),
		keyHint('alt+p', 'alt'),
	)
	const pager = h(
		'nav',
		{ class: 'focus-pager', 'aria-label': 'Specimens' },
		step(-1, 'Previous specimen'),
		jumpTrigger,
		step(1, 'Next specimen'),
		pinButton,
		searchHint,
	)
	const syncPin = () => {
		const saved = ctx.store.get().navPins
		const pinCount = PIN_SLOTS.filter(slot => saved?.[slot]).length
		const slot = pin.slot()
		const canPin = pin.canPin()
		pinButton.hidden = !canPin
		pinButton.setAttribute('aria-pressed', String(!!slot))
		pinButton.setAttribute('aria-label', slot ? 'Unpin specimen' : 'Pin specimen')
		pinButton.title = slot
			? `Unpin specimen (${formatShortcut('alt+p')} · slot ${formatShortcut('alt+' + slot)})`
			: `Pin specimen (${formatShortcut('alt+p')}) · Appears first in search (${formatShortcut('mod+k')})`
		const s = ctx.active()
		const title = s?.example.title ?? ''
		const index = [...ctx.specimens.keys()].indexOf(s?.example.id ?? '')
		const fraction = `(${index + 1}/${ctx.specimens.size})`
		const pinnedSummary = pinCount > 0 ? `, ${pinCount} pinned first in search` : ''
		jump.setAttribute(
			'aria-label',
			`Search commands and specimens: ${title} ${fraction}${pinnedSummary}`,
		)
		searchHint.textContent =
			pinCount > 0
				? `${pinCount} pinned ${pinCount === 1 ? 'item appears' : 'items appear'} first in search.`
				: 'Pinned items appear first in search.'
	}
	const sync = () => {
		const s = ctx.active()
		const title = s?.example.title ?? ''
		name.replaceChildren(...pagerTitle(title))
		const index = [...ctx.specimens.keys()].indexOf(s?.example.id ?? '')
		count.textContent = `(${index + 1}/${ctx.specimens.size})`
		jump.title = title
		syncPin()
	}
	return { pager, sync, syncPin, jump }
}

function createToolbar(ctx: Ctx) {
	const { store } = ctx
	const viewport = VIEWPORTS.map(v =>
		h(
			'button',
			{
				type: 'button',
				title: v.label,
				onclick: () => {
					ctx.active()?.resetWidth()
					store.set({ viewport: v.id })
				},
			},
			v.width ?? v.label,
		),
	)
	const { theme, dir } = environmentSwitches(store)
	const toggle = (key: 'grid' | 'outlines', label: string) =>
		h(
			'button',
			{
				type: 'button',
				class: 'icon-button',
				title: label,
				'aria-label': label,
				onclick: () => {
					const { env } = store.get()
					store.set({ env: { ...env, [key]: !env[key] } })
				},
			},
			icon(key),
		)
	const grid = toggle('grid', '8px grid')
	const outlines = toggle('outlines', 'Outlines')
	const framework = h('select', { class: 'select', 'aria-label': 'Framework' })
	framework.addEventListener(
		'change',
		() =>
			void ctx
				.active()
				?.setFramework(framework.value)
				.catch(() => {}),
	)
	const toolbar = h(
		'div',
		{ class: 'focus-tools', role: 'group', 'aria-label': 'Stage controls' },
		h('div', { class: 'focus-presets', role: 'group', 'aria-label': 'Viewport preset' }, viewport),
		theme,
		dir,
		grid,
		outlines,
		framework,
	)
	const sync = () => {
		const state = store.get()
		const s = ctx.active()
		viewport.forEach((button, i) =>
			button.setAttribute(
				'aria-pressed',
				String(state.viewport === VIEWPORTS[i]?.id && !s?.el.querySelector('[data-resized]')),
			),
		)
		setControlValue(theme, state.env.theme)
		setControlValue(dir, state.env.dir)
		grid.setAttribute('aria-pressed', String(state.env.grid))
		outlines.setAttribute('aria-pressed', String(state.env.outlines))
		if (framework.dataset['example'] !== s?.example.id && s) {
			framework.dataset['example'] = s.example.id
			framework.hidden = s.example.variants.length < 2
			framework.replaceChildren(
				...s.example.variants.map(v =>
					h(
						'option',
						{ value: v.framework },
						frameworkLabel(v.framework) + (v.live ? '' : ' (source only)'),
					),
				),
			)
		}
		framework.value = s?.framework ?? ''
	}
	return { toolbar, sync }
}

function createRuler(ctx: Ctx, cleanups: (() => void)[]) {
	const readout = h('output', { class: 'focus-pixels mono' })
	const ruler = h(
		'div',
		{ class: 'focus-ruler' },
		[MIN_PREVIEW_WIDTH, 768, 1024, 1280].flatMap(width =>
			[-1, 1].map(sign =>
				h(
					'span',
					{ 'aria-hidden': 'true', style: 'left:calc(50% + ' + (sign * width) / 2 + 'px)' },
					width,
				),
			),
		),
		readout,
	)
	const measure = () => {
		const frame = ctx.active()?.el.querySelector<HTMLElement>('.specimen-resizable')
		const width =
			Math.round(frame?.getBoundingClientRect().width ?? 0) ||
			Number.parseInt(frame?.style.getPropertyValue('--specimen-width') ?? '', 10)
		readout.hidden = !width
		if (!width) {
			ruler.style.removeProperty('--focus-pixels')
			return
		}
		readout.textContent = width + ' px' + (width === MIN_PREVIEW_WIDTH ? ' · reflow min' : '')
		readout.toggleAttribute('data-min', width === MIN_PREVIEW_WIDTH)
		ruler.style.setProperty('--focus-pixels', width + 'px')
	}
	const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
	cleanups.push(() => observer?.disconnect())
	const sync = () => {
		observer?.disconnect()
		const frame = ctx.active()?.el.querySelector('.specimen-resizable')
		if (frame && ctx.store.get().focus) observer?.observe(frame)
		measure()
	}
	return { ruler, sync }
}

export function createFocus(
	ctx: Ctx,
	app: HTMLElement,
	stage: HTMLElement,
	pill: HTMLElement,
	paletteId: string,
	pin: FocusPinActions,
	focusTarget: () => string | null,
	onLeaveDocs: (id: string) => void,
	restoreDocs: (drawer: DrawerTab | null) => void,
	cleanups: (() => void)[],
) {
	const { store } = ctx
	const pager = createPager(ctx, paletteId, pin)
	const tools = createToolbar(ctx)
	const ruler = createRuler(ctx, cleanups)
	const { makeCopyButton, status } = copyButtons(cleanups, 'icon')
	const link = makeCopyButton(
		'Copy link',
		'link',
		'button ghost focus-link',
		() => ctx.active()?.permalink(true) ?? location.href,
		'Copy link',
	).button
	link.title = 'Copy link'
	const copy = makeCopyButton(
		'Copy for agent',
		'agent',
		'button small primary',
		async () => {
			const s = ctx.active()
			if (!s || !ctx.doc) throw new Error('No active specimen')
			await s.ensureSource()
			return buildExampleMarkdown(ctx.doc, s)
		},
		'Copy for agent',
		() => 'Copied to clipboard',
	).button
	const docs = h(
		'button',
		{
			type: 'button',
			class: 'button ghost focus-docs',
			title: `Back to Glimpse docs (${formatShortcut('mod+shift+f')})`,
			'aria-label': 'Back to Glimpse docs',
			'aria-keyshortcuts': ariaKeyshortcuts('mod+shift+f'),
		},
		'← Docs',
		keyHint('mod+shift+f'),
	)
	const bar = h(
		'header',
		{ class: 'focus-bar', hidden: true },
		docs,
		pager.pager,
		tools.toolbar,
		link,
		copy,
		status,
	)
	stage.before(bar)
	stage.prepend(ruler.ruler, pill)
	const syncUrl = () => {
		const s = ctx.active()
		if (!store.get().focus || !s) return
		const url = s.permalink(true)
		if (url !== location.href) history.replaceState(history.state, '', url)
	}
	const sync = () => {
		const state = store.get()
		bar.hidden = !state.focus
		ruler.ruler.hidden = !state.focus || state.stage === 'diff'
		app.dataset['mode'] = state.focus ? 'focus' : 'docs'
		if (state.focus) {
			app.dataset['dock'] = state.focusDock
			app.style.setProperty('--focus-height', state.focusHeight + 'px')
			tools.sync()
		} else delete app.dataset['dock']
	}
	const active = () => {
		if (!store.get().focus) return
		pager.sync()
		ruler.sync()
		tools.sync()
		syncUrl()
		stage.scrollTop = 0
	}
	const cancelTransition = () => interruptions.get(ctx)?.('cancel')
	const enter = (id: string, push = true) => {
		const s = ctx.specimens.get(id)
		if (!s) return
		cancelTransition()
		ctx.setActive(id)
		const update = () => {
			if (push) history.pushState(history.state, '', s.permalink(true))
			const state = store.get()
			if (!state.focus) {
				store.set({
					focus: { docsDrawer: state.drawer === 'diff' ? null : state.drawer },
					stage: 'docs',
					drawer: defaultFocusTab(ctx),
				})
				void ctx.loadDiff()
			}
			active()
			if (push) pager.jump.focus({ preventScroll: true })
		}
		if (push && !store.get().focus) transition(ctx, 'enter-focus', update)
		else update()
	}
	const leave = (reason: 'docs' | 'restore' | 'navigation' = 'docs') => {
		interruptions.get(ctx)?.(reason === 'docs' ? 'finish' : 'cancel')
		const { focus } = store.get()
		const s = ctx.active()
		if (!focus || !s) return
		const update = () => {
			if (reason !== 'restore')
				history.pushState(
					history.state,
					'',
					location.pathname + '#' + encodeURIComponent(s.example.id),
				)
			restoreDocs(focus.docsDrawer)
			ruler.sync()
			s.el.scrollIntoView({ block: 'start', behavior: 'instant' })
			if (reason !== 'restore')
				s.el.querySelector<HTMLElement>('.specimen-focus')?.focus({ preventScroll: true })
			onLeaveDocs(s.example.id)
		}
		if (reason === 'docs') transition(ctx, 'exit-focus', update)
		else update()
	}
	docs.addEventListener('click', () => leave())
	const restore = () => {
		const id = location.hash.slice(1)
		if (new URL(location.href).searchParams.get('focus') === '1' && ctx.specimens.has(id))
			enter(id, false)
		else leave('restore')
	}
	window.addEventListener('popstate', restore)
	cleanups.push(
		() => window.removeEventListener('popstate', restore),
		cancelTransition,
		registerShortcut(
			'mod+shift+f',
			() => {
				interruptions.get(ctx)?.('finish')
				const state = store.get()
				if (state.focus) leave()
				else {
					const target = focusTarget() ?? state.active
					if (target) enter(target)
				}
			},
			{ description: 'Toggle Focus mode' },
		),
		store.subscribe((state, prev) => {
			sync()
			if (state.env !== prev.env) syncUrl()
			if (state.navPins !== prev.navPins && state.focus) pager.syncPin()
		}),
		ctx.on('active', active),
		ctx.on('overrides', syncUrl),
		ctx.on('edit', () => {
			if (store.get().focus) {
				tools.sync()
				syncUrl()
			}
		}),
		ctx.on('width', () => {
			if (store.get().focus) {
				tools.sync()
				ruler.sync()
			}
		}),
	)
	sync()
	return {
		enter,
		restore,
		leave,
		cancelTransition,
		focusBar: () => pager.jump.focus({ preventScroll: true }),
	}
}
