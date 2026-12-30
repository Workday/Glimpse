import { formatShortcut } from '@ui-sdk/web'
import type { CanvasEnv } from '../runtime/protocol.js'
import { DOC_SECTIONS, docPageOf, isSkillsOverview } from '../shell-data.js'
import type { Ctx } from './context.js'
import { type IconName, detailValue, frameworkLabel, h, icon } from './dom.js'
import { focusTabs, openFocusExample } from './focus.js'
import {
	type PaletteFilterCatalog,
	type PaletteSuggestion,
	type PaletteTarget,
	kinds,
	parsePaletteQuery,
	rankPaletteHistory,
	readPaletteHistory,
	recordPaletteVisit,
	scorePaletteQuery,
	searchCatalog,
	suggestDidYouMean,
	suggestPaletteFilters,
} from './palette-query.js'
import { DRAWER_TABS, drawerTabs, type KeyValueStorage, PIN_SLOTS, VIEWPORTS } from './store.js'

export const PALETTE_ID = 'glimpse-palette'

export interface Command extends PaletteTarget {
	value: string
	group: string
	icon: IconName
	shortcut?: string
}

export function buildCommands(ctx: Ctx): Command[] {
	const { data } = ctx
	const isFocus = !!ctx.store.get().focus
	const commands: Command[] = []
	const savedPins = ctx.store.get().navPins
	if (savedPins) {
		for (const slot of PIN_SLOTS) {
			const pin = savedPins[slot]
			if (!pin) continue
			const pinDoc = pin.kind === 'doc' ? data.docs.find(d => d.id === pin.target) : undefined
			commands.push({
				value: `pin:${slot}`,
				label: pin.label,
				group: 'Pinned',
				kind: pin.kind === 'example' ? 'example' : (pinDoc?.kind ?? 'component'),
				icon: 'pin',
				shortcut: `alt+${slot}`,
				keywords: `pin pinned ${pin.label}`,
			})
		}
	}
	const thisPage: Command[] = []
	const examples: Command[] = []
	const states: Command[] = []
	const { documents } = searchCatalog(data)
	const docs = [
		...documents.filter(entry => entry.doc.kind === 'home'),
		...DOC_SECTIONS.flatMap(section =>
			documents
				.filter(entry => entry.doc.kind === section.kind)
				.toSorted((a, b) => Number(isSkillsOverview(b.doc)) - Number(isSkillsOverview(a.doc))),
		),
	]
	for (const { doc, target, examples: entries } of docs) {
		const section = DOC_SECTIONS.find(s => s.kind === doc.kind)
		for (const { example, details } of entries) {
			const label = doc.title + ' / ' + example.title
			if (isFocus && doc === ctx.doc) {
				thisPage.push({
					...details,
					kind: 'example',
					value: 'example:' + example.id,
					label: example.title,
					group: 'This page',
					icon: 'example',
					keywords: `${doc.title} this page`,
					states: example.states.map(state => state.name),
				})
			} else {
				examples.push({
					...details,
					kind: 'example',
					value: 'example:' + example.id,
					label,
					group: 'Examples',
					icon: 'example',
					states: example.states.map(state => state.name),
				})
			}
			for (const state of example.states) {
				states.push({
					...details,
					kind: 'state',
					value: 'state:' + example.id + ':' + state.name,
					label: label + ' — ' + state.name,
					group: 'States',
					icon: 'interact',
					stateName: state.name,
				})
			}
		}
		commands.push({
			...target,
			value: 'doc:' + doc.id,
			group: section?.label ?? 'Navigation',
			icon: doc.kind === 'skill' ? 'skill' : 'doc',
		})
	}
	if (thisPage.length)
		commands.splice(commands.filter(c => c.group === 'Pinned').length, 0, ...thisPage)
	const agentGroup =
		ctx.doc?.kind === 'skill'
			? ctx.doc.skill
				? 'Use this skill'
				: 'Use these skills'
			: 'Use with agents'
	for (const action of ctx.agentActions()) {
		commands.push({
			value: `agent:${action.id}`,
			label: action.label,
			kind: 'agent',
			group: agentGroup,
			icon: action.icon,
			...(action.keywords ? { keywords: action.keywords } : {}),
		})
	}
	commands.push(...examples, ...states)
	const frameworks = [
		...new Set(Object.values(data.examples).flatMap(e => e.variants.map(v => v.framework))),
	]
	if (frameworks.length > 1) {
		for (const fw of frameworks)
			commands.push({
				value: `framework:${fw}`,
				label: `Show ${frameworkLabel(fw)}`,
				group: 'Framework',
				kind: 'env',
				icon: 'code',
			})
	}
	const env = ctx.store.get().env
	commands.push(
		{
			value: 'theme',
			label: env.theme === 'dark' ? 'Light preview theme' : 'Dark preview theme',
			group: 'Environment',
			kind: 'env',
			icon: env.theme === 'dark' ? 'sun' : 'moon',
			keywords: 'theme appearance color scheme',
		},
		{
			value: 'dir',
			label: env.dir === 'rtl' ? 'Left-to-right previews' : 'Right-to-left previews',
			group: 'Environment',
			kind: 'env',
			icon: 'rtl',
			keywords: 'rtl ltr direction',
		},
		...VIEWPORTS.map((v): Command => ({
			value: `viewport:${v.id}`,
			label: v.width ? `${v.label} viewport (${v.width}px)` : `${v.label} viewport`,
			group: 'Environment',
			kind: 'env',
			icon: 'viewport',
		})),
		{ value: 'toggle:grid', label: 'Toggle grid', group: 'Environment', kind: 'env', icon: 'grid' },
		{
			value: 'toggle:outlines',
			label: 'Toggle outlines',
			group: 'Environment',
			kind: 'env',
			icon: 'outlines',
		},
		{
			value: 'toggle:reduceMotion',
			label: 'Toggle reduced motion',
			group: 'Environment',
			kind: 'env',
			icon: 'motion',
			keywords: 'animation',
		},
	)
	const tabs = ctx.store.get().focus ? focusTabs(ctx) : drawerTabs(ctx.specimens.size > 0)
	for (const tab of tabs) {
		commands.push({
			value: `tab:${tab.id}`,
			label: tab.label,
			group: 'Workbench',
			kind: 'workbench',
			icon: tab.icon,
		})
	}
	commands.push({
		value: 'workbench',
		label: ctx.store.get().drawer ? 'Close workbench' : 'Open workbench',
		group: 'Workbench',
		kind: 'workbench',
		icon: 'workbench',
		shortcut: 'mod+j',
	})
	return commands
}

const TOGGLES = ['grid', 'outlines', 'reduceMotion'] as const satisfies readonly (keyof CanvasEnv)[]

export function runCommand(ctx: Ctx, value: string, activatePin?: (slot: string) => void): void {
	const { store } = ctx
	const [kind = '', arg = ''] = value.split(/:(.*)/s)
	const env = store.get().env
	switch (kind) {
		case 'pin':
			activatePin?.(arg)
			return
		case 'doc': {
			const doc = ctx.data.docs.find(d => d.id === arg)
			if (doc) location.assign(ctx.url(docPageOf(doc)))
			return
		}
		case 'example':
			if (store.get().focus) openFocusExample(ctx, arg)
			else void ctx.openExample(arg)
			return
		case 'state': {
			const [id, name] = arg.split(/:(.*)/s)
			if (!id || !name) return
			void ctx.openExample(id, undefined, name).catch(() => {})
			return
		}
		case 'framework':
			store.set({ framework: arg })
			for (const specimen of ctx.specimens.values()) void specimen.setFramework(arg).catch(() => {})
			return
		case 'theme':
			store.set({ env: { ...env, theme: env.theme === 'dark' ? 'light' : 'dark' } })
			return
		case 'dir':
			store.set({ env: { ...env, dir: env.dir === 'rtl' ? 'ltr' : 'rtl' } })
			return
		case 'viewport': {
			const viewport = VIEWPORTS.find(v => v.id === arg)
			if (viewport) store.set({ viewport: viewport.id })
			return
		}
		case 'toggle': {
			const key = TOGGLES.find(t => t === arg)
			if (key) store.set({ env: { ...env, [key]: !env[key] } })
			return
		}
		case 'tab': {
			const tab = DRAWER_TABS.find(t => t.id === arg)
			if (tab) ctx.openDrawer(tab.id)
			return
		}
		case 'workbench':
			ctx.toggleDrawer()
			return
		case 'agent': {
			ctx
				.agentActions()
				.find(action => action.id === arg)
				?.run()
			return
		}
	}
}

const unique = (values: string[]) => [...new Set(values)].toSorted((a, b) => a.localeCompare(b))

function filterCatalog(commands: Command[]): PaletteFilterCatalog {
	const rawFamilies = commands.flatMap(c => c.family ?? [])
	const packages = unique(commands.flatMap(c => c.pkg?.split('/').at(-1) ?? []))
	return {
		families: rawFamilies.length ? unique([...rawFamilies, ...packages]) : [],
		categories: unique(commands.flatMap(c => c.category ?? [])),
		tags: unique(commands.flatMap(c => c.tags ?? [])),
		types: kinds.filter(kind => commands.some(c => c.kind === kind)),
		states: unique(commands.flatMap(c => c.stateName ?? [])),
		packages,
		frameworks: unique(commands.flatMap(c => c.frameworks ?? [])),
	}
}

function mountFilters(input: HTMLInputElement, strip: HTMLElement, hint: HTMLElement) {
	let catalog: PaletteFilterCatalog = { types: [], states: [], packages: [], frameworks: [] }
	const complete = ({ start, end, text }: PaletteSuggestion) => {
		const space = text && !text.endsWith(':') && end === input.value.length ? ' ' : ''
		input.focus()
		input.setRangeText(text + space, start, end, 'end')
		input.dispatchEvent(new Event('input', { bubbles: true }))
		const caret = start + text.length + space.length
		input.setSelectionRange(caret, caret)
	}
	const suggestions = (value: string) =>
		suggestPaletteFilters(value, input.selectionStart ?? value.length, catalog)
	const update = (value: string, available = catalog) => {
		catalog = available
		const chips: HTMLElement[] = []
		const chip = (
			item: PaletteSuggestion,
			mode: 'starter' | 'active' | 'suggestion',
			first = false,
		) => {
			const active = mode === 'active'
			chips.push(
				h(
					'button',
					{
						type: 'button',
						class: 'palette-chip',
						'data-mode': mode,
						'aria-label': active ? 'Remove ' + item.label : undefined,
						onclick: () => complete(item),
					},
					h('span', null, item.label),
					active ? '×' : null,
					first ? h('kbd', { class: 'kbd' }, 'Tab') : null,
				),
			)
		}
		const matches = suggestions(value)
		const first = matches[0]
		const message = first ? `Press Tab to complete ${first.text}` : ''
		if (hint.textContent !== message) hint.textContent = message
		if (!value.trim()) {
			const starters = ['example', 'agent', 'state', 'skill']
				.filter(kind => catalog.types.includes(kind))
				.map(kind => 'type:' + kind)
			if (catalog.families?.length) starters.push('family:')
			else if (catalog.packages.length) starters.push('pkg:')
			if (catalog.categories?.length) starters.push('cat:')
			if (catalog.tags?.length) starters.push('tag:')
			for (const text of starters)
				chip({ start: 0, end: value.length, label: text, text }, 'starter')
		} else {
			for (const { start, end, key, value: term } of parsePaletteQuery(value)) {
				if (!key || !term) continue
				const after = value.slice(end).match(/^\s*/)?.[0] ?? ''
				chip({ start, end: end + after.length, label: value.slice(start, end), text: '' }, 'active')
			}
			matches.forEach((item, i) => chip(item, 'suggestion', i === 0))
		}
		strip.replaceChildren(...chips)
	}
	input.addEventListener('selectionchange', () => update(input.value))
	input.addEventListener('keydown', event => {
		if (
			event.key !== 'Tab' ||
			event.shiftKey ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.isComposing
		)
			return
		const first = suggestions(input.value)[0]
		if (!first) return
		event.preventDefault()
		complete(first)
	})
	return update
}

function visitBadge(count?: number) {
	if (!count) return null
	return h(
		'span',
		{
			class: 'palette-visits',
			role: 'img',
			'aria-label': `${count} ${count === 1 ? 'visit' : 'visits'}`,
		},
		count,
		h('span', { 'aria-hidden': 'true' }, '×'),
	)
}

function commandGroups(commands: Command[], recent = new Map<Command, number>()) {
	const groups = new Map<string, Command[]>()
	const pinned = commands.filter(c => c.group === 'Pinned')
	if (pinned.length) groups.set('Pinned', pinned)
	const thisPage = commands.filter(c => c.group === 'This page')
	if (thisPage.length) groups.set('This page', thisPage)
	const recentItems = [...recent.keys()].filter(
		c => c.group !== 'Pinned' && c.group !== 'This page',
	)
	if (recentItems.length) groups.set('Recent & Frequent', recentItems)
	for (const c of commands) {
		if (c.group === 'Pinned' || c.group === 'This page' || recent.has(c)) continue
		const items = groups.get(c.group)
		if (items) items.push(c)
		else groups.set(c.group, [c])
	}
	return [...groups].map(([group, items]) => ({
		type: 'group' as const,
		label: group,
		items: items.map(({ value, label }) => ({ value, label })),
	}))
}

/** Selectable ways out of a query that matched no command. */
function recoveryCommands(ctx: Ctx, query: string): Command[] {
	return suggestDidYouMean(searchCatalog(ctx.data), query).map(suggestion => ({
		value: suggestion.doc ? `doc:${suggestion.doc.id}` : `suggest:${suggestion.query}`,
		label: suggestion.label,
		group: 'Did you mean',
		kind: suggestion.doc?.kind ?? 'component',
		icon: suggestion.doc?.kind === 'skill' ? 'skill' : suggestion.doc ? 'doc' : 'search',
	}))
}

export function createPalette(
	ctx: Ctx,
	storage: KeyValueStorage | null,
	cleanups: (() => void)[],
	activatePin?: (slot: string) => void,
) {
	const list = h('ui-command-list', { class: 'palette-list' })
	const hint = h('span', { id: 'glimpse-palette-hint', class: 'sr-only', 'aria-live': 'polite' })
	const input = h('input', {
		'aria-label': 'Search commands',
		'aria-describedby': hint.id,
		placeholder: 'Jump to…',
	})
	const strip = h('div', {
		class: 'palette-filters',
		role: 'group',
		'aria-label': 'Search filters',
	})
	const updateFilters = mountFilters(input, strip, hint)
	const template = h('template')
	template.content.append(
		h('ui-command-group-label', { class: 'palette-group' }),
		h('ui-command-item', { class: 'palette-item' }, h('ui-command-item-text')),
	)
	const command = h(
		'ui-command',
		{ loop: true },
		h('div', { class: 'palette-search' }, icon('search'), h('ui-command-input', null, input)),
		hint,
		strip,
		h('ui-command-empty', { class: 'palette-empty' }, 'No matches'),
		template,
		list,
	)
	const byValue = new Map<string, Command>()
	const recent = new Map<Command, number>()
	let commands: Command[] = []
	let items: ReturnType<typeof commandGroups> = []
	let recovering = false
	const recover = (query: string) => {
		const tokens = parsePaletteQuery(query)
		const missed = query.trim() !== '' && !commands.some(c => scorePaletteQuery(c, tokens) > 0)
		if (!missed && !recovering) return
		recovering = missed
		const suggestions = missed ? recoveryCommands(ctx, query) : []
		for (const item of suggestions) if (!byValue.has(item.value)) byValue.set(item.value, item)
		command.items = missed ? commandGroups(suggestions) : items
	}
	const decorateItems = () => {
		for (const row of list.querySelectorAll('ui-command-item')) {
			const item = byValue.get(row.getAttribute('value') ?? '')
			if (!item) continue
			if (!row.querySelector('ui-command-item-icon')) {
				row.prepend(h('ui-command-item-icon', null, icon(item.icon)))
				if (item.shortcut) row.append(h('kbd', { class: 'kbd' }, formatShortcut(item.shortcut)))
			}
			if (!recent.has(item)) continue
			row.querySelector('.palette-visits')?.remove()
			const badge = !command.query.trim() && visitBadge(recent.get(item))
			if (badge) row.append(badge)
		}
	}
	command.addEventListener('querychange', event => {
		updateFilters(event.detail.value)
		recover(event.detail.value)
		queueMicrotask(decorateItems)
	})
	const render = () => {
		commands = buildCommands(ctx)
		recovering = false
		byValue.clear()
		for (const item of commands) byValue.set(item.value, item)
		let lastQuery = ''
		let tokens = parsePaletteQuery(lastQuery)
		command.filter = ({ value }, query) => {
			if (recovering) return 1
			if (lastQuery !== query) {
				lastQuery = query
				tokens = parsePaletteQuery(query)
			}
			const item = byValue.get(value)
			return item ? scorePaletteQuery(item, tokens) : 0
		}
		recent.clear()
		for (const [key, visit] of rankPaletteHistory(readPaletteHistory(storage))) {
			const item = byValue.get(key)
			if (item) recent.set(item, visit.count)
			if (recent.size === 5) break
		}
		input.value = ''
		command.query = ''
		updateFilters('', filterCatalog(commands))
		items = commandGroups(commands)
		const initial = recent.size ? commandGroups(commands, recent) : items
		command.emptyItems = initial
		command.items = items
		command.value = initial[0]?.items[0]?.value ?? null
		queueMicrotask(decorateItems)
		list.scrollTop = 0
	}

	const dockHint = h('span', { id: 'glimpse-dock-search-hint', class: 'sr-only' })
	const button = h(
		'button',
		{
			type: 'button',
			class: 'dock-button',
			'aria-label': 'Open command palette',
			'aria-describedby': dockHint.id,
			title: 'Commands',
		},
		icon('search'),
		h('kbd', { class: 'kbd' }, formatShortcut('mod+k')),
	)
	const syncDockPinHint = () => {
		const saved = ctx.store.get().navPins
		const count = PIN_SLOTS.filter(slot => saved?.[slot]).length
		dockHint.textContent =
			count > 0
				? `${count} pinned ${count === 1 ? 'item appears' : 'items appear'} first in search.`
				: 'Pinned items appear first in search.'
	}
	syncDockPinHint()
	cleanups.push(
		ctx.store.subscribe((state, prev) => {
			if (state.navPins !== prev.navPins) syncDockPinHint()
		}),
	)
	const trigger = h('ui-dialog-trigger', { for: PALETTE_ID, shortcut: 'mod+k' }, button)
	const dialog = h(
		'ui-dialog',
		{ id: PALETTE_ID, class: 'palette' },
		dockHint,
		h('ui-dialog-backdrop', { class: 'palette-backdrop', hidden: true }),
		h(
			'ui-dialog-content',
			{ class: 'palette-content', hidden: true },
			h('ui-dialog-title', { class: 'sr-only' }, 'Commands'),
			command,
		),
	)
	command.addEventListener('action', event => {
		const value = detailValue(event)
		if (typeof value === 'string' && value.startsWith('suggest:')) {
			input.focus()
			input.value = value.slice('suggest:'.length)
			input.dispatchEvent(new Event('input', { bubbles: true }))
			return
		}
		dialog.open = false
		if (typeof value === 'string') {
			recordPaletteVisit(storage, value)
			if (value.startsWith('agent:')) runCommand(ctx, value, activatePin)
			else setTimeout(() => runCommand(ctx, value, activatePin), 0)
		}
	})
	dialog.addEventListener('openchange', event => {
		if (detailValue(event) === true) render()
	})
	return {
		el: dialog,
		trigger,
	}
}
