import { navGroupId, treeRowAttrs } from '../nav-groups.js'
import { type Attrs, type Child, h } from './dom.js'

export interface TreeItem {
	path: string
	attrs: Attrs
	content: Child[]
	/** Present on anything that can fold, even when it is folded. */
	children?: TreeItem[]
	/** Runs instead of following an `href`. */
	activate?: () => void
	className?: string
}

interface TreeOptions {
	input: HTMLInputElement
	singleKeys(): boolean
	setFilter(value: string): void
	/** The last step of the Escape ladder; returns whether it did anything. */
	leave(): boolean
}

interface TreeView {
	/** Paths of unfolded groups. The tree edits this set in place. */
	open: Set<string>
	/** Opening one family folds the others. */
	accordion: boolean
	cursor?: string | undefined
}

const ROW = '[role="treeitem"]'

export function createNavTree(options: TreeOptions) {
	const { input } = options
	const el = h('ul', { class: 'nav-tree', role: 'tree', 'aria-label': 'Docs' })
	let index = new Map<string, { item: TreeItem; level: number; parent?: string }>()
	let elements = new Map<string, HTMLElement>()
	let roots: TreeItem[] = []
	let view: TreeView = { open: new Set(), accordion: false }
	let cursor: string | undefined

	const rows = () => [...el.querySelectorAll<HTMLElement>(ROW)]
	const row = (path = cursor) => (path === undefined ? undefined : elements.get(path))
	const isOpen = (path: string) => row(path)?.getAttribute('aria-expanded') === 'true'
	const hasFocus = () => el.contains(document.activeElement)

	function branch(item: TreeItem, level: number): HTMLElement {
		const open = item.children && view.open.has(item.path)
		const split = Boolean(item.attrs['href'] && item.children)
		const disclosure = split
			? h('span', {
					class: 'nav-toggle',
					'aria-hidden': 'true',
					onclick: (event: Event) => {
						event.preventDefault()
						event.stopPropagation()
						toggle(item.path)
					},
				})
			: null
		const element = h(
			item.attrs['href'] ? 'a' : 'div',
			{
				...item.attrs,
				...treeRowAttrs(item.path, level, open),
				...(split ? { 'data-split': '' } : {}),
				tabindex: -1,
			},
			disclosure,
			...item.content,
		)
		elements.set(item.path, element)
		return h('li', { role: 'none', class: item.className }, element, open && group(item, level + 1))
	}
	function group(item: TreeItem, level: number) {
		return h(
			'ul',
			{ role: 'group', id: navGroupId(item.path), style: `--level:${level}` },
			(item.children ?? []).map(child => branch(child, level)),
		)
	}

	function mark(path: string | undefined) {
		for (const [at, tabIndex] of [
			[cursor, -1],
			[path, 0],
		] as const) {
			const element = row(at ?? '')
			element?.toggleAttribute('data-cursor', tabIndex === 0)
			for (const stop of [element, element?.querySelector('button')]) {
				if (stop) stop.tabIndex = tabIndex
			}
		}
		cursor = path
	}
	function place(path: string, focus = hasFocus()) {
		const next = row(path)
		if (!next) return
		mark(path)
		if (focus) next.focus({ preventScroll: true })
		next.scrollIntoView({ block: 'nearest' })
	}

	function render(next: TreeItem[], nextView: TreeView) {
		const focused = hasFocus()
		roots = next
		view = nextView
		index = new Map()
		elements = new Map()
		const visit = (items: TreeItem[], level: number, parent?: string) => {
			for (const item of items) {
				index.set(item.path, { item, level, ...(parent === undefined ? {} : { parent }) })
				if (item.children) visit(item.children, level + 1, item.path)
			}
		}
		visit(roots, 1)
		el.replaceChildren(...roots.map(item => branch(item, 1)))
		el.hidden = roots.length === 0
		const target = [view.cursor, cursor, roots[0]?.path].find(
			path => path !== undefined && elements.has(path),
		)
		cursor = undefined
		mark(target)
		if (focused) (row() ?? input).focus({ preventScroll: true })
	}

	function setOpen(path: string, open: boolean) {
		const entry = index.get(path)
		if (!entry?.item.children) return
		if (open) view.open.add(path)
		else view.open.delete(path)
		const element = row(path)
		if (!element || isOpen(path) === open) return
		element.setAttribute('aria-expanded', String(open))
		if (open) {
			element.setAttribute('aria-owns', navGroupId(path))
			const children = group(entry.item, entry.level + 1)
			children.dataset['opening'] = ''
			element.after(children)
			return
		}
		element.removeAttribute('aria-owns')
		const children = element.nextElementSibling
		if (!children) return
		const current = row()
		if (current && children.contains(current)) place(path)
		for (const child of children.querySelectorAll<HTMLElement>(ROW)) {
			if (child.dataset['path']) elements.delete(child.dataset['path'])
		}
		children.remove()
	}
	function unfold(path: string) {
		if (view.accordion && index.get(path)?.level === 1 && row(path)?.matches('.nav-family')) {
			for (const { path: other } of roots) {
				if (other !== path && row(other)?.matches('.nav-family')) setOpen(other, false)
			}
		}
		setOpen(path, true)
	}
	/** Folds or unfolds a group while its header stays under the pointer. */
	function toggle(path: string) {
		const element = row(path)
		if (!element) return
		const top = element.getBoundingClientRect().top
		if (isOpen(path)) setOpen(path, false)
		else unfold(path)
		const scroller = el.parentElement
		if (scroller) scroller.scrollTop += element.getBoundingClientRect().top - top
		place(path)
	}
	function foldAll() {
		for (const path of index.keys()) setOpen(path, false)
	}
	function reveal(path: string, focus?: boolean) {
		const parents: string[] = []
		for (let at = index.get(path)?.parent; at !== undefined; at = index.get(at)?.parent)
			parents.unshift(at)
		for (const parent of parents) unfold(parent)
		place(path, focus)
	}

	function move(delta: number) {
		const visible = rows()
		const next = visible[visible.findIndex(item => item === row()) + delta]
		if (next?.dataset['path']) place(next.dataset['path'])
	}
	function jump(delta: number) {
		const visible = rows()
		const heads = visible.filter(item => item.matches('[aria-level="1"][aria-expanded]'))
		const at = visible.findIndex(item => item === row())
		const next =
			delta > 0
				? heads.find(item => visible.indexOf(item) > at)
				: heads.findLast(item => visible.indexOf(item) < at)
		if (next?.dataset['path']) place(next.dataset['path'])
		return heads.length > 0
	}

	/** Each call undoes exactly one visible step. */
	function unwind(): boolean {
		if (input.value) {
			options.setFilter('')
			return true
		}
		const parent = cursor === undefined ? undefined : index.get(cursor)?.parent
		if (parent !== undefined) {
			setOpen(parent, false)
			place(parent)
			return true
		}
		if (rows().some(item => item.getAttribute('aria-expanded') === 'true')) {
			foldAll()
			row()?.scrollIntoView({ block: 'nearest' })
			return true
		}
		return options.leave()
	}

	/** Returns whether the key was used. */
	function press(event: KeyboardEvent, inField: boolean): boolean {
		const editing = inField && input.value !== ''
		const entry = cursor === undefined ? undefined : index.get(cursor)
		const path = entry?.item.path
		const foldable = !!entry?.item.children
		switch (event.key) {
			case 'ArrowDown':
				if (inField && path) place(path, true)
				else if (!inField) move(1)
				return true
			case 'ArrowUp':
				if (inField) return false
				if (rows()[0] === row()) input.focus()
				else move(-1)
				return true
			case 'ArrowRight':
				if (editing) return false
				if (!path || !foldable) return true
				if (isOpen(path)) move(1)
				else toggle(path)
				return true
			case 'ArrowLeft':
				if (editing) return false
				if (path && isOpen(path)) toggle(path)
				else if (entry?.parent !== undefined) place(entry.parent)
				return true
			case 'Home':
			case 'End': {
				if (inField) return false
				const edge = rows().at(event.key === 'Home' ? 0 : -1)?.dataset['path']
				if (edge) place(edge)
				return true
			}
			case 'PageDown':
				return jump(1)
			case 'PageUp':
				return jump(-1)
			case ' ':
			case 'Enter':
				if (inField && (event.key === ' ' || !input.value)) return false
				if (!event.repeat) row()?.click()
				return true
			case 'Escape':
				return event.repeat || unwind()
			case 'Backspace':
				if (inField || !input.value) return false
				input.focus()
				options.setFilter(Array.from(input.value).slice(0, -1).join(''))
				return true
			case '*': {
				if (inField || !entry || !options.singleKeys()) return false
				const siblings = entry.parent === undefined ? roots : index.get(entry.parent)?.item.children
				for (const sibling of siblings ?? []) setOpen(sibling.path, true)
				row()?.scrollIntoView({ block: 'nearest' })
				return true
			}
			default:
				if (inField || !options.singleKeys() || !/^[\p{L}\p{N}]$/u.test(event.key)) return false
				input.focus()
				options.setFilter(input.value + event.key)
				return true
		}
	}
	const onKeydown = (event: KeyboardEvent) => {
		if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
		if (event.shiftKey && event.key.length > 1) return
		const inField = event.currentTarget === input
		const onButton = event.target instanceof Element && event.target.closest('button') !== null
		if (onButton && (event.key === 'Enter' || event.key === ' ')) return
		if (press(event, inField)) event.preventDefault()
	}
	// Assistive technology can focus a row without going through the cursor keys.
	el.addEventListener('focusin', event => {
		if (!(event.target instanceof Element)) return
		const path = event.target.closest<HTMLElement>(ROW)?.dataset['path']
		if (path !== undefined && path !== cursor) mark(path)
	})
	el.addEventListener('keydown', onKeydown)
	input.addEventListener('keydown', onKeydown)
	el.addEventListener('click', event => {
		if (!(event.target instanceof Element) || event.target.closest('button')) return
		const path = event.target.closest<HTMLElement>(ROW)?.dataset['path']
		const item = path === undefined ? undefined : index.get(path)?.item
		if (!item) return
		if (item.activate) item.activate()
		else if (item.attrs['href']) place(item.path, false)
		else toggle(item.path)
	})

	return {
		el,
		render,
		reveal,
		foldAll,
		unfold,
		row,
		cursor: () => cursor,
		focus() {
			row()?.focus({ preventScroll: true })
		},
	}
}
