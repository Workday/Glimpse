import { openFocusExample, stepFocus } from './focus.js'
import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import {
	type NavNode,
	type NavSection,
	PINNED_PATH,
	fold,
	navAncestors,
	navCrumbs,
	navNodeAttrs,
	navNodeMeta,
	sibling,
	tocNumber,
} from '../nav-groups.js'
import { HOME_PAGE, type ShellDoc, docPageOf } from '../shell-data.js'
import type { Ctx } from './context.js'
import { h, icon, monogram } from './dom.js'
import {
	bindNavigationKeys,
	blocksNavigation,
	carryNavFocus,
	consumeNavFocus,
	isEditing,
	keyHint,
} from './key-hints.js'
import { type TreeItem, createNavTree } from './nav-tree.js'
import { parsePaletteQuery, searchCatalog, searchDocs, suggestDidYouMean } from './palette-query.js'
import { type NavPin, PIN_SLOTS, type PinSlot } from './store.js'

type DocNode = NavNode<ShellDoc>
type Hit = ReturnType<typeof searchDocs>[number]

interface NavOptions {
	isOverlay(): boolean
	isCompact(): boolean
	initialFilter: string
	paletteId: string
	stepSection?: (delta: number) => boolean
	hasSections?: () => boolean
	/** Returns to the top of the page that is already open. */
	reopen(doc: ShellDoc): void
	focusStage(): void
}

const rowContent = (label: string, meta: string | null) => [
	h('span', { class: 'nav-label' }, label),
	meta === null ? null : h('small', { class: 'nav-meta' }, meta),
]

const isModified = (event: Event) =>
	event instanceof MouseEvent && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)

export function createNav(ctx: Ctx, options: NavOptions) {
	const { data, store, doc } = ctx
	const catalog = searchCatalog(data)
	const { standalone, tree } = catalog
	const pageOf = (node: DocNode) => ctx.url(node.doc ? docPageOf(node.doc) : HOME_PAGE)
	const currentNode = doc ? tree.byDoc.get(doc.id) : tree.home
	const currentTop = navAncestors(currentNode)[0] ?? currentNode
	const homeCurrent = currentNode === tree.home ? 'page' : null
	const home = pageOf(tree.home)
	const singleKeys = () => store.get().singleKeys !== false
	const currentPin: NavPin | null =
		doc && doc.kind !== 'home' ? { kind: 'doc', target: doc.id, label: doc.title } : null
	const input = h('input', {
		type: 'search',
		placeholder: `Filter ${tree.size} docs…`,
		'aria-label': 'Filter docs',
		'aria-keyshortcuts': '/',
		autocomplete: 'off',
		spellcheck: 'false',
	})
	const filterKey = h('kbd', { class: 'nav-keys', 'aria-hidden': 'true' }, '/')
	const resultCount = h('span', { class: 'sr-only', role: 'status' })
	const empty = h('p', { class: 'nav-empty', hidden: true })
	const pinButton = h('button', {
		class: 'nav-pin',
		type: 'button',
		onclick: () => {
			if (currentPin) togglePin(currentPin)
		},
	})
	const status = h('div', { class: 'nav-status sr-only', role: 'status' })
	const overlay = h('div', { class: 'nav-hints', 'aria-hidden': 'true' })
	const open = new Set([PINNED_PATH, ...navAncestors(currentNode).map(node => node.path)])
	let anchor: HTMLElement | null = null
	let returnFocus: HTMLElement | null = null
	let filtering = false
	let usingKeyboard = false
	let messageTimer: ReturnType<typeof setTimeout> | undefined

	const view = createNavTree({
		input,
		singleKeys,
		setFilter: setQuery,
		leave() {
			if (anchor) close(true)
			else if (options.isOverlay() && store.get().nav) return false
			else if (returnFocus?.isConnected) {
				const target = returnFocus
				returnFocus = null
				target.focus()
			} else options.focusStage()
			return true
		},
	})
	const scroll = h('nav', { class: 'nav-scroll', 'aria-label': 'Docs' }, empty, view.el)

	function message(text: string) {
		clearTimeout(messageTimer)
		status.textContent = text
		if (text)
			messageTimer = setTimeout(() => {
				status.textContent = ''
			}, 2200)
	}
	function activePinTarget(): NavPin | null {
		if (store.get().focus) {
			const active = ctx.active()
			if (!active) return null
			return {
				kind: 'example',
				target: active.example.id,
				label:
					doc && doc.kind !== 'home'
						? `${doc.title} / ${active.example.title}`
						: active.example.title,
			}
		}
		return currentPin
	}
	function slotOf(pin: NavPin) {
		const saved = store.get().navPins
		return PIN_SLOTS.find(
			slot => saved?.[slot]?.kind === pin.kind && saved[slot]?.target === pin.target,
		)
	}
	function removePin(slot: PinSlot) {
		const next = { ...store.get().navPins }
		delete next[slot]
		store.set({ navPins: next })
	}
	function togglePin(pin: NavPin, slot?: PinSlot) {
		const previous = slotOf(pin)
		if (!slot && previous) {
			removePin(previous)
			message('Unpinned ' + pin.label)
			return
		}
		const next = { ...store.get().navPins }
		const target = slot ?? PIN_SLOTS.find(n => !next[n])
		if (!target) {
			message('All 9 slots are full. Unpin an item first.')
			return
		}
		const replaced = previous === target ? undefined : next[target]
		if (previous) delete next[previous]
		next[target] = pin
		store.set({ navPins: next })
		if (!slotOf(pin)) {
			message('Unable to save pin')
			return
		}
		const shortcut = formatShortcut('alt+' + target)
		const suffix = replaced ? ' (replaced ' + replaced.label + ')' : ''
		message('Pinned ' + pin.label + ' to ' + shortcut + suffix)
	}
	function activate(number: string) {
		const slot = PIN_SLOTS.find(n => n === number)
		if (!slot) return
		const pin = store.get().navPins?.[slot]
		if (!pin) {
			message('Slot ' + slot + ' is empty')
			return
		}
		if (pin.kind === 'example') {
			close()
			if (store.get().focus) {
				if (ctx.store.get().active === pin.target) {
					message('Already on ' + pin.label)
					return
				}
				if (!openFocusExample(ctx, pin.target)) message('Specimen unavailable')
				return
			}
			if (!ctx.docOf(pin.target)) {
				message('Specimen unavailable')
				return
			}
			void ctx.openExample(pin.target).catch(() => {})
			return
		}
		if (pin.kind === 'doc') {
			const target = data.docs.find(d => d.id === pin.target)
			if (!target) {
				message('Document unavailable')
				return
			}
			if (target.id === doc?.id) {
				close(true)
				message('Already on ' + target.title)
				return
			}
			close(usingKeyboard)
			location.assign(ctx.url(docPageOf(target)))
			return
		}
		const family =
			pin.kind === 'family' &&
			tree.roots.find(node => node.kind === 'family' && node.family?.familySlug === pin.target)
		if (family) revealNode(family)
		else focusFilter(pin.kind === 'family' ? 'family:' + pin.target : pin.target)
	}
	function renderHints() {
		const saved = store.get().navPins
		const enabled = singleKeys()
		overlay.replaceChildren()
		if (enabled) {
			for (const slot of PIN_SLOTS) {
				const pin = saved?.[slot]
				if (pin) overlay.append(h('div', null, keyHint('alt+' + slot), pin.label))
			}
		}
		overlay.append(h('div', null, keyHint('alt+['), keyHint('alt+]'), 'Previous / next doc'))
		if (store.get().focus ? ctx.specimens.size > 1 : (options.hasSections?.() ?? false)) {
			overlay.append(
				h(
					'div',
					null,
					keyHint('alt+arrowup', 'alt'),
					keyHint('alt+arrowdown', 'alt'),
					store.get().focus ? 'Previous / next specimen' : 'Previous / next section',
				),
			)
		}
		if (!store.get().focus && (options.hasSections?.() ?? false)) {
			overlay.append(h('div', null, keyHint('alt+o'), 'On this page'))
		}
		if (activePinTarget()) {
			overlay.append(
				h(
					'div',
					null,
					keyHint('alt+p'),
					store.get().focus ? 'Pin / unpin specimen' : 'Pin / unpin doc',
				),
			)
		}
		const hasPreview = [...ctx.specimens.values()].some(s => s.iframe !== null)
		if (store.get().focus) {
			if (hasPreview) overlay.append(h('div', null, keyHint('alt+.'), 'Exit preview'))
		} else {
			overlay.append(
				h(
					'div',
					null,
					keyHint('alt+.'),
					hasPreview ? 'Reveal in navigation / exit preview' : 'Reveal current doc',
				),
			)
		}
	}
	function pinnedItems(): TreeItem[] {
		const saved = store.get().navPins
		const children = PIN_SLOTS.flatMap((slot): TreeItem[] => {
			const pin = saved?.[slot]
			if (!pin) return []
			const keys = 'alt+' + slot
			return [
				{
					path: PINNED_PATH + '/' + slot,
					attrs: {
						class: 'nav-row nav-pinned-item',
						'aria-label': singleKeys() ? `${pin.label} ${formatShortcut(keys)}` : pin.label,
						'aria-keyshortcuts': singleKeys() ? ariaKeyshortcuts(keys) : null,
						'data-slot': slot,
						title: pin.label,
					},
					content: [
						h('span', { class: 'nav-label' }, pin.label),
						h(
							'button',
							{
								type: 'button',
								class: 'nav-unpin',
								tabindex: -1,
								'data-unpin': slot,
								'aria-label': 'Unpin ' + pin.label,
								title: 'Unpin',
								onclick: () => {
									view.reveal(PINNED_PATH + '/' + slot, false)
									removePin(slot)
								},
							},
							icon('close'),
							singleKeys() ? keyHint(keys, 'alt') : null,
						),
					],
					activate: () => activate(slot),
				},
			]
		})
		if (!children.length) return []
		return [
			{
				path: PINNED_PATH,
				attrs: { class: 'nav-row nav-pinned' },
				content: rowContent('Pinned', String(children.length)),
				children,
				className: 'nav-pins',
			},
		]
	}
	function nodeItem(node: DocNode): TreeItem {
		const current = node === currentNode
		return {
			path: node.path,
			attrs: {
				...navNodeAttrs(node, current),
				href: node.children.length ? null : pageOf(node),
				onclick: (event: Event) => {
					if (!current || !doc || isModified(event)) return
					event.preventDefault()
					if (anchor) close(usingKeyboard)
					options.reopen(doc)
				},
			},
			content: rowContent(node.label, navNodeMeta(node, tree.flat)),
			...(node.children.length ? { children: node.children.map(nodeItem) } : {}),
		}
	}

	function exampleItems(node: DocNode, hit: Hit, tokens: ReturnType<typeof parsePaletteQuery>) {
		const words = tokens.flatMap(t => (t.key || !t.value ? [] : fold(t.value)))
		const phrase = words.join(' ')
		const wanted = tokens.flatMap(t => (t.key === 'state' && t.value ? fold(t.value) : []))
		const byType = tokens.some(t => t.key === 'type' && t.value)
		return hit.matches.flatMap(({ example, details }): TreeItem[] => {
			const titleText = fold(node.label + ' ' + example.title)
			const state = example.states.find(({ name }) => {
				const label = fold(name)
				return (
					wanted.some(term => label.includes(term)) ||
					(phrase !== '' &&
						(label === phrase ||
							((words.length > 1 || !titleText.includes(phrase)) &&
								words.every(word => label.includes(word)))))
				)
			})
			const text = fold(example.title + (hit.score > 2 ? '' : ' ' + details.components))
			if (!state && !byType && !words.some(word => text.includes(word))) return []
			const search = state ? '?state=' + encodeURIComponent(state.name) : ''
			const page = node === currentNode ? '' : pageOf(node)
			return [
				{
					path: node.path + '#' + example.id,
					attrs: {
						class: 'nav-row nav-example',
						href: page + search + '#' + example.id,
						onclick: (event: Event) => {
							if (node !== currentNode || isModified(event)) return
							event.preventDefault()
							void ctx.openExample(example.id, undefined, state?.name).catch(() => {})
						},
					},
					content: rowContent(state ? example.title + ' · ' + state.name : example.title, null),
				},
			]
		})
	}
	function matchingItem(
		node: DocNode,
		hits: ReadonlyMap<string, Hit>,
		tokens: ReturnType<typeof parsePaletteQuery>,
	): { item: TreeItem; count: number } | null {
		if (!node.children.length) {
			const hit = node.doc && hits.get(node.doc.id)
			if (!hit) return null
			const examples = exampleItems(node, hit, tokens)
			const item = nodeItem(node)
			return { item: examples.length ? { ...item, children: examples } : item, count: 1 }
		}
		const found = node.children.flatMap(child => matchingItem(child, hits, tokens) ?? [])
		if (!found.length) return null
		const count = found.reduce((sum, child) => sum + child.count, 0)
		return {
			item: {
				...nodeItem(node),
				content: rowContent(node.label, `${count}/${node.count}`),
				children: found.map(child => child.item),
			},
			count,
		}
	}
	function suggestionItems(query: string): TreeItem[] {
		return suggestDidYouMean(catalog, query).map((suggestion, i) => {
			const node = suggestion.doc && tree.byDoc.get(suggestion.doc.id)
			return {
				path: 'suggestion/' + i,
				attrs: {
					class: 'nav-row nav-suggestion',
					'aria-label': 'Did you mean ' + suggestion.label,
					href: node ? pageOf(node) : null,
				},
				content: rowContent(suggestion.label, node?.family?.label ?? null),
				...(node ? {} : { activate: () => focusFilter(suggestion.query) }),
			}
		})
	}
	function browse(cursor?: string) {
		view.render([...pinnedItems(), ...tree.roots.map(nodeItem)], {
			open,
			accordion: tree.accordion,
			cursor,
		})
	}
	function applyFilter() {
		const query = input.value.trim()
		filterKey.hidden = !!input.value || !singleKeys()
		empty.hidden = true
		if (!query) {
			resultCount.textContent = ''
			const found = filtering ? tree.byPath.get(view.cursor()?.split('#')[0] ?? '') : undefined
			filtering = false
			const target = found ?? currentNode
			browse(target?.path)
			if (target) view.reveal(target.path)
			return
		}
		filtering = true
		const tokens = parsePaletteQuery(query)
		const results = searchDocs(catalog, tokens)
		resultCount.textContent = results.length + (results.length === 1 ? ' result' : ' results')
		let items: TreeItem[]
		let cursor: string | undefined
		if (results.length) {
			const hits = new Map(results.map(hit => [hit.doc.id, hit]))
			items = tree.roots.flatMap(node => matchingItem(node, hits, tokens)?.item ?? [])
			const top = results[0]?.score
			const best = tree.order.find(node => node.doc && hits.get(node.doc.id)?.score === top)
			cursor = best?.path
			const hit = best?.doc && hits.get(best.doc.id)
			if (hit && hit.score <= 2) {
				const shown = hit.matches.find(match => hasPath(items, cursor + '#' + match.example.id))
				if (shown) cursor += '#' + shown.example.id
			}
		} else {
			items = suggestionItems(query)
			empty.hidden = false
			empty.textContent = `No docs match “${query}”.` + (items.length ? ' Did you mean…' : '')
			if (items.length) resultCount.textContent += `, ${items.length} suggestions`
		}
		view.render(items, { open: new Set(groupPaths(items)), accordion: false, cursor })
		view.row()?.scrollIntoView({ block: 'nearest' })
	}
	function setQuery(query: string) {
		input.value = query
		applyFilter()
	}
	input.addEventListener('input', event => {
		if (!(event instanceof InputEvent && event.isComposing)) applyFilter()
	})

	function renderPins() {
		const cursor = view.cursor()
		const slot = cursor?.startsWith(PINNED_PATH + '/') ? cursor.split('/')[1] : undefined
		const saved = PIN_SLOTS.filter(n => store.get().navPins?.[n])
		if (!filtering) {
			const next = slot && (saved.find(n => n >= slot) ?? saved.at(-1))
			browse(next ? PINNED_PATH + '/' + next : cursor)
		}
		filterKey.hidden = !!input.value || !singleKeys()
		if (!saved.length && anchor === pinRail) anchor = expand
		pinRail.hidden = saved.length === 0
		pinRail.title = 'Pinned · ' + saved.length + ' of 9'
		if (currentPin) {
			const pinned = slotOf(currentPin)
			pinButton.setAttribute('aria-pressed', String(!!pinned))
			pinButton.setAttribute('aria-keyshortcuts', ariaKeyshortcuts('alt+p'))
			pinButton.replaceChildren(icon('pin'), pinned ? 'Unpin' : 'Pin', keyHint('alt+p', 'alt'))
			pinButton.title = pinned
				? `Unpin (${formatShortcut('alt+p')} · slot ${formatShortcut('alt+' + pinned)})`
				: `Pin document (${formatShortcut('alt+p')})`
		}
		renderHints()
	}

	const toggleButton = (opens: boolean) => {
		const label = (opens ? 'Expand' : 'Collapse') + ' navigation'
		return h(
			'button',
			{
				type: 'button',
				class: opens ? 'rail-item' : 'icon-button',
				title: label,
				'aria-label': label,
				'aria-keyshortcuts': ariaKeyshortcuts('mod+b'),
				onclick: () => {
					if (anchor && !opens) close(true)
					else setNavOpen(opens, true)
				},
			},
			icon('sidebar'),
			keyHint('mod+b'),
		)
	}
	const collapse = toggleButton(false)
	const expand = toggleButton(true)
	const pinRail = h(
		'button',
		{
			type: 'button',
			class: 'rail-item',
			'data-rail-pins': '',
			'aria-label': 'Pinned',
			'aria-expanded': 'false',
			onclick: () => peek(pinRail, PINNED_PATH),
		},
		icon('pin'),
	)
	const railItem = (node: DocNode) => {
		const attrs = {
			class: 'rail-item',
			'data-path': node.path,
			title: node.children.length ? `${node.label} · ${node.count}` : node.label,
			'aria-label': node.label,
			'data-mark': node.kind === 'home' ? null : monogram(node.label),
			'data-count': node.children.length ? node.count : null,
		}
		if (!node.children.length)
			return h(
				'a',
				{ ...attrs, href: pageOf(node), 'aria-current': node === currentNode ? 'page' : null },
				node.kind === 'home' && icon('home'),
			)
		const button = h('button', {
			...attrs,
			type: 'button',
			'aria-current': node === currentTop ? 'true' : null,
			'aria-expanded': 'false',
			onclick: () => peek(button, node.path),
		})
		return button
	}
	const rail = h(
		'nav',
		{ class: 'nav-rail', 'aria-label': 'Navigation spine' },
		expand,
		pinRail,
		tree.roots.map(railItem),
		h(
			'ui-dialog-trigger',
			{ for: options.paletteId },
			h(
				'button',
				{
					type: 'button',
					class: 'rail-item',
					'aria-label': 'Search commands',
					title: `Search commands (${formatShortcut('mod+k')})`,
					onclick: () => close(),
				},
				icon('search'),
			),
		),
	)
	rail.addEventListener('keydown', event => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
		const stops = [...rail.querySelectorAll<HTMLElement>('.rail-item:not([hidden])')]
		const at = stops.findIndex(stop => stop === event.target)
		if (at < 0) return
		switch (event.key) {
			case 'ArrowDown':
				stops[at + 1]?.focus()
				break
			case 'ArrowUp':
				stops[at - 1]?.focus()
				break
			case 'Home':
				stops[0]?.focus()
				break
			case 'End':
				stops.at(-1)?.focus()
				break
			case 'ArrowRight':
				if (stops[at]?.hasAttribute('aria-expanded') && stops[at] !== anchor) stops[at].click()
				break
			case 'Escape':
				if (anchor) return
				options.focusStage()
				break
			default:
				return
		}
		event.preventDefault()
	})
	const panel = h(
		'div',
		{ class: 'nav-panel' },
		h(
			'div',
			{ class: 'nav-head' },
			h('a', { class: 'brand', href: home, 'aria-current': homeCurrent }, data.title),
			collapse,
		),
		h('div', { class: 'nav-filter' }, icon('search'), h('ui-input', null, input), filterKey),
		resultCount,
		scroll,
	)
	const el = h(
		'aside',
		{
			class: 'nav',
			'aria-label': 'Navigation',
			'data-density': tree.accordion ? 'compact' : null,
		},
		panel,
		rail,
	)
	function close(restore = false) {
		if (!anchor) return
		panel.removeAttribute('data-popover')
		collapse.title = 'Collapse navigation'
		collapse.setAttribute('aria-label', collapse.title)
		if (rail.contains(anchor) && anchor.hasAttribute('aria-expanded'))
			anchor.setAttribute('aria-expanded', 'false')
		const trigger = anchor
		anchor = null
		if (restore) trigger.focus()
	}
	function show(trigger?: HTMLElement) {
		if (options.isOverlay() && store.get().drawer) ctx.closeDrawer()
		if (store.get().nav || anchor) return
		anchor =
			trigger ??
			(document.activeElement instanceof HTMLElement &&
			!(document.activeElement instanceof HTMLIFrameElement)
				? document.activeElement
				: expand)
		panel.setAttribute('data-popover', '')
		collapse.title = 'Close navigator'
		collapse.setAttribute('aria-label', collapse.title)
		if (rail.contains(anchor) && anchor.hasAttribute('aria-expanded'))
			anchor.setAttribute('aria-expanded', 'true')
	}
	function focusFilter(query?: string) {
		show()
		if (query !== undefined) setQuery(query)
		input.focus()
		if (query === undefined) input.select()
		view.row()?.scrollIntoView({ block: 'nearest' })
	}
	function revealPath(path: string, trigger?: HTMLElement) {
		show(trigger)
		if (filtering) setQuery('')
		view.unfold(path)
		view.reveal(path, true)
	}
	const revealNode = (node: DocNode) => revealPath(node.path)
	function peek(button: HTMLElement, path: string) {
		const wasOpen = anchor === button
		close()
		if (!wasOpen) revealPath(path, button)
	}
	function setNavOpen(opens: boolean, restoreFocus: boolean) {
		const fromDrawer = Boolean(document.activeElement?.closest('.drawer'))
		store.set({
			nav: opens,
			...(options.isOverlay() ? {} : { navBeforeCollapse: null }),
			...(opens && options.isCompact() ? { drawer: null } : {}),
		})
		if (restoreFocus || options.isOverlay() || (opens && fromDrawer))
			(opens ? collapse : expand).focus()
	}
	const toggleNav = () => setNavOpen(!store.get().nav, el.contains(document.activeElement))
	const events = new AbortController()
	const { signal } = events
	const outside = (event: Event) => {
		if (!(event.target instanceof Node)) return
		if (!el.contains(event.target)) {
			returnFocus = null
			close()
		}
	}
	document.addEventListener('pointerdown', outside, { signal })
	document.addEventListener('click', outside, { signal, capture: true })
	document.addEventListener('focusin', outside, { signal })
	for (const type of ['keydown', 'pointerdown'])
		el.addEventListener(
			type,
			() => {
				usingKeyboard = type === 'keydown'
			},
			{ capture: true },
		)
	window.addEventListener(
		'pagehide',
		() => {
			if (usingKeyboard && el.contains(document.activeElement)) carryNavFocus()
		},
		{ signal },
	)
	el.addEventListener('click', event => {
		if (event.target instanceof Element && event.target.closest('a')) {
			close(usingKeyboard)
			if (options.isOverlay() && store.get().nav) setNavOpen(false, false)
		}
	})
	const unsubscribe = store.subscribe((state, previous) => {
		if (state.nav !== previous.nav || state.drawer !== previous.drawer) close()
		if (state.navPins !== previous.navPins || state.singleKeys !== previous.singleKeys) renderPins()
		else if (!!state.focus !== !!previous.focus) renderHints()
	})
	const position = tree.order.findIndex(node => node === currentNode)
	const revealCurrent = (trigger?: HTMLElement): boolean => {
		if (store.get().focus || !currentNode) return false
		returnFocus = store.get().nav ? (trigger ?? null) : null
		revealPath(currentNode.path, trigger)
		return true
	}
	const unbind = bindNavigationKeys({
		singleKeys,
		escape() {
			if (!anchor) return false
			close(true)
			return true
		},
		focus: () => {
			if (!store.get().focus) focusFilter()
		},
		reveal: () => revealCurrent(),
		toggle: () => {
			if (!store.get().focus) toggleNav()
		},
		pin: () => {
			const target = activePinTarget()
			if (target) togglePin(target)
		},
		slot: activate,
		step(delta) {
			if (store.get().focus) stepLocal(delta)
			else walkDoc(delta)
		},
		walkDoc,
		stepLocal,
	})
	function walkDoc(delta: number) {
		if (store.get().focus) {
			const candidates = tree.order.flatMap(node => (node.doc?.examples.length ? node.doc : []))
			const at = doc ? candidates.indexOf(doc) : -1
			const target = at < 0 ? candidates.at(delta > 0 ? 0 : -1) : sibling(candidates, at, delta)
			const firstExample = target?.examples[0]
			if (target && target !== doc && firstExample) {
				close()
				openFocusExample(ctx, firstExample)
			}
			return
		}
		const target = position < 0 ? undefined : sibling(tree.order, position, delta)
		if (!target || target === currentNode) return
		close(usingKeyboard && el.contains(document.activeElement))
		location.assign(pageOf(target))
	}
	function stepLocal(delta: number) {
		if (!store.get().focus) return options.stepSection?.(delta) ?? false
		if (ctx.specimens.size < 2) return false
		stepFocus(ctx, delta)
		return true
	}
	setQuery(options.initialFilter)
	renderPins()
	return {
		el,
		overlay,
		status,
		activatePin: activate,
		toggleCurrentPin() {
			const target = activePinTarget()
			if (target) togglePin(target)
		},
		currentPinSlot() {
			const target = activePinTarget()
			return target ? slotOf(target) : undefined
		},
		canPin: () => activePinTarget() !== null,
		dispose() {
			events.abort()
			unsubscribe()
			unbind()
			clearTimeout(messageTimer)
		},
		close,
		revealCurrent,
		focusFilter: () => focusFilter(),
		restoreFilterFocus(selection?: readonly [number, number] | null) {
			if (!store.get().nav) return
			input.focus()
			if (selection) input.setSelectionRange(...selection)
		},
		/** Puts focus back in the navigation after a page opened from it with the keyboard or during hydration. */
		restoreFocus(preHydration?: { path: string; rail: boolean } | null) {
			if (store.get().focus) return
			if (consumeNavFocus()) {
				usingKeyboard = true
				if (store.get().nav) view.focus()
				else rail.querySelector<HTMLElement>('.rail-item[aria-current]')?.focus()
				return
			}
			if (!preHydration) return
			if (preHydration.rail && !store.get().nav) {
				;[...rail.querySelectorAll<HTMLElement>('.rail-item[data-path]')]
					.find(item => item.dataset['path'] === preHydration.path)
					?.focus()
			} else if (!preHydration.rail && store.get().nav) {
				view.reveal(preHydration.path, true)
			}
		},
		toggleNav,
		syncHints: renderHints,
		addHeader(header: HTMLElement) {
			const crumb = header.querySelector('.breadcrumb')
			if (crumb && doc && currentNode && (currentNode.family || standalone.length > 1)) {
				const pager = (delta: number) => {
					const target = sibling(tree.order, position, delta) ?? tree.home
					const shortcut = delta < 0 ? 'alt+[' : 'alt+]'
					return h(
						'a',
						{
							class: 'nav-step',
							href: pageOf(target),
							title: `${target.doc?.title ?? target.label} (${formatShortcut(shortcut)})`,
							'aria-label': delta < 0 ? 'Previous doc' : 'Next doc',
							'aria-keyshortcuts': ariaKeyshortcuts(shortcut),
						},
						delta < 0 ? '‹' : '›',
						keyHint(shortcut, 'alt'),
					)
				}
				const familySlug = currentNode.family?.familySlug
				crumb.replaceChildren(
					h('button', { type: 'button', onclick: showAll }, 'All'),
					' / ',
					...navCrumbs(currentNode).flatMap(({ label, path }) => [
						h(
							'button',
							{
								type: 'button',
								onclick: () => {
									if (path) revealPath(path)
									else focusFilter('family:' + familySlug)
								},
							},
							label,
						),
						' / ',
					]),
					pager(-1),
					h('span', { 'aria-current': 'page' }, doc.title),
					` (${position}/${tree.size})`,
					pager(1),
				)
			}
			if (currentPin) {
				if (crumb) {
					crumb.querySelector('.nav-pin')?.remove()
					crumb.append(pinButton)
				} else {
					header.prepend(pinButton)
				}
			}
		},
	}
	function showAll() {
		show()
		if (filtering) setQuery('')
		view.foldAll()
		view.reveal(tree.home.path, true)
	}
}

function* groupPaths(items: TreeItem[]): Generator<string> {
	for (const { path, children } of items) {
		if (!children) continue
		yield path
		yield* groupPaths(children)
	}
}
const hasPath = (items: TreeItem[], path: string): boolean =>
	items.some(item => item.path === path || hasPath(item.children ?? [], path))

export function createOutline(
	entries: NavSection[],
	onSelect: (entry: NavSection) => void,
	stage: HTMLElement,
	docView: HTMLElement,
	ctx: Ctx,
	cleanups: (() => void)[],
) {
	const heads = entries.filter(entry => entry.depth === 2)
	const total = tocNumber(heads.length)
	const count = h('b')
	const list = h('ol', { role: 'list' })
	const el = h(
		'nav',
		{ class: 'doc-toc', 'aria-label': 'On this page', 'aria-keyshortcuts': 'Alt+O' },
		h(
			'div',
			{ class: 'toc-head' },
			h('span', { class: 'panel-label' }, 'On this page'),
			keyHint('alt+o'),
			h('span', { class: 'toc-count' }, count, ' / ', total),
		),
		list,
	)
	const number = h('span', { class: 'toc-number' })
	const title = h('span', { class: 'toc-title' })
	const sub = h('span', { class: 'toc-sub' })
	const of = h('span', { class: 'toc-of' })
	const progress = h('span', { class: 'toc-progress' })
	const popover = h('div', { class: 'toc-popover', id: 'glimpse-outline', hidden: true })
	const trigger = h(
		'button',
		{
			type: 'button',
			class: 'toc-trigger',
			'aria-expanded': 'false',
			'aria-controls': popover.id,
			'aria-keyshortcuts': 'Alt+O',
			title: 'On this page',
			onclick: () => toggle(Boolean(popover.hidden)),
		},
		number,
		title,
		sub,
		icon('chevron'),
		of,
		keyHint('alt+o'),
	)
	const stepButton = (delta: number, label: string, shortcut: string) =>
		h(
			'button',
			{
				type: 'button',
				class: 'icon-button small',
				'aria-label': label,
				'aria-keyshortcuts': shortcut,
				title: label + ' (' + shortcut + ')',
				onclick: () => step(delta),
			},
			icon('chevron'),
		)
	const prev = stepButton(-1, 'Previous section', 'Alt+ArrowUp')
	const next = stepButton(1, 'Next section', 'Alt+ArrowDown')
	const bar = h('div', { class: 'toc-bar' }, trigger, prev, next, progress, popover)
	const inline = h('div', { class: 'doc-outline-inline' }, bar)
	const links = entries.map((entry, index) => {
		const link = h(
			'a',
			{
				href: '#' + entry.id,
				'data-depth': entry.depth,
				'data-section': entry.id,
				'data-example': entry.exampleId,
				tabindex: -1,
				onfocus: () => setTabStop(index),
				onclick: (event: Event) => {
					if (
						event instanceof MouseEvent &&
						(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
					)
						return
					event.preventDefault()
					if (!popover.hidden) toggle(false)
					onSelect(entry)
				},
			},
			entry.depth === 2
				? h('span', { class: 'toc-num', 'aria-hidden': 'true' }, tocNumber(entry.section))
				: null,
			entry.exampleId ? h('span', { class: 'toc-glyph', 'aria-hidden': 'true' }) : null,
			h('span', { class: 'toc-text' }, entry.text),
		)
		list.append(h('li', null, link))
		return link
	})

	let tabIndex = -1
	let activeIndex = -1
	let section = 1
	let agent: HTMLAnchorElement | undefined
	let readyFrame: number | null = null

	const cancelReady = () => {
		if (readyFrame !== null) {
			cancelAnimationFrame(readyFrame)
			readyFrame = null
		}
	}

	const resetIndicator = () => {
		cancelReady()
		delete list.dataset['indicator']
		delete list.dataset['animated']
		delete list.dataset['step']
	}

	const syncIndicator = (animate = false) => {
		const activeLink = links[activeIndex]
		if (!activeLink) {
			resetIndicator()
			return
		}
		let firstItem: HTMLElement | null = null
		let lastItem: HTMLElement | null = null
		for (let i = 0; i < entries.length; i++) {
			if (entries[i]?.section !== section) continue
			const item = links[i]?.parentElement ?? null
			if (!item) continue
			firstItem ??= item
			lastItem = item
		}
		if (!firstItem || !lastItem) {
			resetIndicator()
			return
		}
		const linkRect = activeLink.getBoundingClientRect()
		const firstRect = firstItem.getBoundingClientRect()
		const lastRect = lastItem.getBoundingClientRect()
		if (linkRect.height <= 0 || firstRect.height <= 0 || lastRect.height <= 0) {
			resetIndicator()
			return
		}
		const listRect = list.getBoundingClientRect()
		const origin = listRect.top + list.clientTop - list.scrollTop
		const barY = firstRect.top - origin
		const barH = Math.max(0, lastRect.bottom - firstRect.top)
		const dotY = linkRect.top - origin + 9
		list.style.setProperty('--toc-bar-y', `${barY}px`)
		list.style.setProperty('--toc-bar-h', `${barH}px`)
		list.style.setProperty('--toc-dot-y', `${dotY}px`)
		if (list.dataset['indicator'] !== 'ready') {
			list.dataset['indicator'] = 'ready'
			delete list.dataset['animated']
			delete list.dataset['step']
			cancelReady()
			readyFrame = requestAnimationFrame(() => {
				readyFrame = requestAnimationFrame(() => {
					readyFrame = null
					if (list.dataset['indicator'] === 'ready') list.dataset['animated'] = 'true'
				})
			})
		} else if (animate && list.dataset['animated'] === 'true') {
			list.dataset['step'] = list.dataset['step'] === 'a' ? 'b' : 'a'
		}
	}

	function setTabStop(index: number) {
		const link = links[index]
		if (!link || index === tabIndex) return
		links[tabIndex]?.setAttribute('tabindex', '-1')
		tabIndex = index
		link.tabIndex = 0
	}

	function reveal(link: HTMLAnchorElement) {
		if (list.scrollHeight <= list.clientHeight) return
		const rect = link.getBoundingClientRect()
		const bounds = list.getBoundingClientRect()
		if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top
		else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom
	}

	function focusCurrent() {
		const current = links[activeIndex]
		if (!current) return
		current.focus({ preventScroll: true })
		reveal(current)
	}

	function toggle(open: boolean, restore = true) {
		if (!open && restore) trigger.focus({ preventScroll: true })
		popover.hidden = !open
		trigger.setAttribute('aria-expanded', String(open))
		if (open) {
			focusCurrent()
			syncIndicator(false)
		} else {
			resetIndicator()
		}
	}

	function step(delta: number) {
		const head = heads[section - 1 + delta]
		if (!head) return
		if (!popover.hidden) toggle(false)
		onSelect(head)
		if (el.contains(document.activeElement)) focusCurrent()
	}

	el.addEventListener('keydown', event => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing)
			return
		const index = links.findIndex(link => link === event.target)
		if (index < 0) return
		let target: number
		switch (event.key) {
			case 'ArrowDown':
				target = index + 1
				break
			case 'ArrowUp':
				target = index - 1
				break
			case 'Home':
				target = 0
				break
			case 'End':
				target = links.length - 1
				break
			case 'Enter':
				event.preventDefault()
				links[index]?.click()
				return
			default:
				return
		}
		event.preventDefault()
		const link = links[target]
		if (link) {
			link.focus({ preventScroll: true })
			reveal(link)
		}
	})

	const events = new AbortController()
	const { signal } = events
	const outside = (event: Event) => {
		if (!popover.hidden && event.target instanceof Node && !inline.contains(event.target))
			toggle(false, false)
	}
	document.addEventListener('pointerdown', outside, { signal })
	document.addEventListener('focusin', outside, { signal })
	window.addEventListener(
		'blur',
		() => {
			if (!popover.hidden) toggle(false, false)
		},
		{ signal },
	)
	window.addEventListener(
		'keydown',
		event => {
			if (event.key !== 'Escape' && !event.altKey) return
			if (ctx.store.get().focus || docView.hidden || stage.inert || blocksNavigation(event)) return
			if (event.key === 'Escape') {
				if (!popover.hidden) {
					event.preventDefault()
					toggle(false)
				}
				return
			}
			if (event.ctrlKey || event.metaKey || event.shiftKey || isEditing(event)) return
			if (event.code === 'KeyO' || event.key.toLowerCase() === 'o') {
				event.preventDefault()
				if (popover.contains(el)) toggle(Boolean(popover.hidden))
				else focusCurrent()
			}
		},
		{ signal },
	)
	cleanups.push(() => {
		cancelReady()
		events.abort()
	})
	if (typeof ResizeObserver === 'function') {
		const observer = new ResizeObserver(() => syncIndicator(false))
		observer.observe(list)
		cleanups.push(() => observer.disconnect())
	}
	let heading: Element | null = null
	function syncProgress() {
		if (!popover.contains(el)) return
		heading ??= docView.querySelector('.doc-title')
		inline.toggleAttribute(
			'data-show',
			!!heading && heading.getBoundingClientRect().bottom < stage.getBoundingClientRect().top + 8,
		)
		const fraction = stage.scrollTop / Math.max(1, stage.scrollHeight - stage.clientHeight)
		progress.style.transform = 'scaleX(' + Math.max(0, Math.min(1, fraction)) + ')'
	}

	return {
		el,
		inline,
		syncProgress,
		sectionCount: heads.length,
		stepSection(delta: number) {
			if (docView.hidden || stage.inert) return false
			step(delta)
			return true
		},
		setInline(dropped: boolean, aside: HTMLElement) {
			inline.toggleAttribute('data-dropped', dropped)
			if (dropped === popover.contains(el)) return
			const focused = el.contains(document.activeElement) || inline.contains(document.activeElement)
			resetIndicator()
			if (dropped) {
				popover.append(el)
				syncProgress()
				if (focused) toggle(true)
			} else {
				toggle(false, false)
				aside.prepend(el)
				if (focused) focusCurrent()
				else {
					const current = links[activeIndex]
					if (current) reveal(current)
				}
				syncIndicator(false)
			}
		},
		setAgent(id: string) {
			agent?.removeAttribute('data-agent')
			agent = links.find(link => link.dataset['example'] === id)
			agent?.setAttribute('data-agent', '')
		},
		setActiveSection(id: string | null, scroll = false) {
			const index = entries.findIndex(entry => entry.id === id)
			const entry = entries[index]
			const link = links[index]
			if (!entry || !link) return
			if (index === activeIndex) {
				if (list.dataset['indicator'] !== 'ready') syncIndicator(false)
				return
			}
			links[activeIndex]?.removeAttribute('aria-current')
			activeIndex = index
			link.setAttribute('aria-current', 'location')
			section = entry.section
			entries.forEach((row, i) => {
				const item = links[i]?.parentElement
				item?.toggleAttribute('data-in', row.section === section)
				item?.toggleAttribute('data-read', row.section < section)
			})
			const label = tocNumber(section)
			count.textContent = label
			of.textContent = label + '/' + total
			number.textContent = '§' + label
			title.textContent = heads[section - 1]?.text ?? ''
			trigger.setAttribute(
				'aria-label',
				`On this page, section ${section} of ${heads.length}, ${title.textContent}`,
			)
			sub.textContent = entry.depth === 3 ? entry.text : ''
			const disablePrev = section === 1
			const disableNext = section === heads.length
			if (
				(disablePrev && document.activeElement === prev) ||
				(disableNext && document.activeElement === next)
			) {
				trigger.focus({ preventScroll: true })
			}
			prev.disabled = disablePrev
			next.disabled = disableNext
			if (!el.contains(document.activeElement)) {
				setTabStop(index)
				if (scroll) reveal(link)
			}
			syncIndicator(true)
		},
	}
}
