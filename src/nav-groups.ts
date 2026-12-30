import { SKILLS_OVERVIEW_ID, type ShellDoc } from './shell-data.js'

type NavDoc = Pick<ShellDoc, 'id' | 'title' | 'kind' | 'group' | 'package' | 'category'>

export interface NavFamily<T> {
	label: string
	familySlug: string
	chord?: string
	docs: T[]
	overview?: T
	categories: { label: string; categorySlug: string; docs: T[] }[]
	/** Whether the family is large enough for its categories to become sub-groups. */
	nested: boolean
}

export interface NavNode<T> {
	/** Stable slash-separated address, such as `inputs/dates/date-picker`. */
	path: string
	kind: 'home' | 'family' | 'category' | 'doc'
	label: string
	doc?: T
	family?: NavFamily<T>
	parent?: NavNode<T>
	children: NavNode<T>[]
	count: number
}

const FLAT_MAX_DOCS = 12
const NESTED_MIN_DOCS = 13
const ACCORDION_MIN_DOCS = 121

export const PINNED_PATH = 'pinned'

export const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
export const navSlug = (text: string) =>
	fold(text)
		.replace(/[^\p{L}\p{N}]+/gu, '-')
		.replace(/^-|-$/g, '')

function familyOf<T extends NavDoc>(key: string, members: T[]): NavFamily<T> {
	const first = members[0]
	const leaf = first?.package?.split('/').at(-1)?.replace(/[-_]+/g, ' ') ?? ''
	let label =
		key === 'skills' ? 'Skills' : (first?.group ?? leaf.charAt(0).toUpperCase() + leaf.slice(1))
	const docs = members.toSorted(
		(a, b) => a.title.localeCompare(b.title, 'en') || a.id.localeCompare(b.id, 'en'),
	)
	const overview =
		key === 'skills'
			? docs.find(doc => doc.id === SKILLS_OVERVIEW_ID)
			: (docs.find(doc => fold(doc.title) === fold(label)) ??
				docs.find(
					doc => fold(doc.title) === 'overview' || fold(doc.title) === fold(label) + ' overview',
				) ??
				(key.startsWith('package:')
					? docs.find(doc => fold(doc.title) === fold(label) + 's')
					: undefined))
	if (overview && fold(overview.title) === fold(label) + 's') label = overview.title
	const rest = docs.filter(doc => doc !== overview)
	const categories: NavFamily<T>['categories'] = []
	if (rest.some(doc => doc.category)) {
		const groups = Map.groupBy(rest, doc => (doc.category ? navSlug(doc.category) : ''))
		for (const [slug, items] of groups) {
			categories.push({
				label: items[0]?.category ?? 'Uncategorized',
				categorySlug: slug || 'uncategorized',
				docs: items,
			})
		}
		categories.sort(
			(a, b) =>
				Number(!a.docs[0]?.category) - Number(!b.docs[0]?.category) ||
				a.label.localeCompare(b.label, 'en'),
		)
	}
	const nested = docs.length >= NESTED_MIN_DOCS && categories.length > 1
	return {
		label,
		familySlug: navSlug(label) || 'family',
		overview,
		categories,
		nested,
		docs: [...(overview ? [overview] : []), ...(nested ? categories.flatMap(c => c.docs) : rest)],
	}
}

function navTree<T extends NavDoc>(docs: T[], families: NavFamily<T>[], standalone: T[]) {
	const home = docs.find(doc => doc.kind === 'home')
	const size = docs.filter(doc => doc.kind !== 'home').length
	const flat = size <= FLAT_MAX_DOCS
	const used = new Set([PINNED_PATH])
	const byPath = new Map<string, NavNode<T>>()
	const byDoc = new Map<string, NavNode<T>>()
	const claim = (base: string) => {
		let path = base
		for (let i = 2; used.has(path); i++) path = base + '-' + i
		used.add(path)
		return path
	}
	const add = (node: Omit<NavNode<T>, 'children' | 'count'>) => {
		const created: NavNode<T> = { ...node, children: [], count: 0 }
		byPath.set(created.path, created)
		if (created.doc) byDoc.set(created.doc.id, created)
		created.parent?.children.push(created)
		for (let at = created.doc ? created.parent : undefined; at; at = at.parent) at.count++
		return created
	}
	const addDoc = (doc: T, base: string, parent?: NavNode<T>, family?: NavFamily<T>) => {
		const slug = family?.overview === doc ? 'overview' : navSlug(doc.title) || navSlug(doc.id)
		return add({
			path: claim(base + slug),
			kind: 'doc',
			label: !flat && family?.overview === doc ? 'Overview' : doc.title,
			doc,
			family,
			parent,
		})
	}

	// Families claim their slugs first so a like-named page never displaces one.
	const familyPaths = new Map(families.map(family => [family, claim(family.familySlug)]))
	const addFamily = (family: NavFamily<T>) => {
		const path = familyPaths.get(family) ?? family.familySlug
		if (flat) return family.docs.map(doc => addDoc(doc, path + '/', undefined, family))
		const node = add({ path, kind: 'family', label: family.label, family })
		if (!family.nested) {
			for (const doc of family.docs) addDoc(doc, path + '/', node, family)
			return [node]
		}
		if (family.overview) addDoc(family.overview, path + '/', node, family)
		for (const { label, categorySlug, docs: members } of family.categories) {
			const category = add({
				path: claim(path + '/' + categorySlug),
				kind: 'category',
				label,
				family,
				parent: node,
			})
			for (const doc of members) addDoc(doc, category.path + '/', category, family)
		}
		return [node]
	}
	const homeNode = add({ path: claim('home'), kind: 'home', label: 'Home', doc: home })
	const skills = families.filter(family => family.docs[0]?.kind === 'skill')
	const roots = [
		homeNode,
		...families.filter(family => !skills.includes(family)).flatMap(addFamily),
		...standalone.map(doc => addDoc(doc, '')),
		...skills.flatMap(addFamily),
	]
	const order: NavNode<T>[] = []
	const walk = (nodes: NavNode<T>[]) => {
		for (const node of nodes) {
			if (node.children.length) walk(node.children)
			else order.push(node)
		}
	}
	walk(roots)
	return {
		roots,
		home: homeNode,
		byPath,
		byDoc,
		/** Every page in reading order, starting at Home. */
		order,
		size,
		flat,
		accordion: size >= ACCORDION_MIN_DOCS,
	}
}

export function navCatalog<T extends NavDoc>(docs: T[]) {
	const families: NavFamily<T>[] = []
	const byDoc = new Map<string, NavFamily<T>>()
	const groups = Map.groupBy(docs, doc => {
		if (doc.kind === 'home') return null
		if (doc.kind === 'skill') return 'skills'
		if (doc.group) return 'group:' + doc.group
		return doc.package ? 'package:' + doc.package : ''
	})
	const slugs = new Set(groups.has('skills') ? ['skills'] : [])
	for (const [key, members] of groups) {
		if (key === null) continue
		if (!key || (key.startsWith('package:') && members.length === 1)) {
			continue
		}
		const family = familyOf(key, members)
		if (key !== 'skills') {
			const base = family.familySlug
			for (let i = 2; slugs.has(family.familySlug); i++) family.familySlug = base + '-' + i
			slugs.add(family.familySlug)
		}
		families.push(family)
		for (const doc of members) byDoc.set(doc.id, family)
	}
	const used = new Set(['h'])
	const initials = new Set(families.map(f => f.familySlug[0]))
	for (const family of families) {
		family.chord = (family.familySlug + 'abcdefghijklmnopqrstuvwxyz')
			.split('')
			.find(
				(letter, i) => /[a-z]/.test(letter) && !used.has(letter) && (!i || !initials.has(letter)),
			)
		if (family.chord) used.add(family.chord)
	}
	const standalone = docs.filter(doc => doc.kind === 'component' && !byDoc.has(doc.id))
	return { families, standalone, byDoc, tree: navTree(docs, families, standalone) }
}

export function navAncestors<T>(node: NavNode<T> | undefined) {
	const ancestors: NavNode<T>[] = []
	for (let at = node?.parent; at; at = at.parent) ancestors.unshift(at)
	return ancestors
}

/** Breadcrumb labels above a page; a flat list has a family but no group to point at. */
export function navCrumbs<T>(node: NavNode<T> | undefined): { label: string; path?: string }[] {
	const ancestors = navAncestors(node)
	if (ancestors.length) return ancestors.map(({ label, path }) => ({ label, path }))
	return node?.family ? [{ label: node.family.label }] : []
}

export const navGroupId = (path: string) => 'nav-group:' + path

export function treeRowAttrs(path: string, level: number, open?: boolean) {
	return {
		role: 'treeitem',
		'aria-level': level,
		'aria-expanded': open === undefined ? null : String(open),
		'aria-owns': open ? navGroupId(path) : null,
		'data-path': path,
	}
}

export function navNodeAttrs<T extends NavDoc>(node: NavNode<T>, current: boolean) {
	const renamed = node.kind === 'doc' && node.doc && node.doc.title !== node.label
	return {
		class: `nav-row nav-${node.kind}`,
		'aria-label': renamed ? `${node.doc?.title} — ${node.label}` : null,
		'aria-current': current ? 'page' : null,
	}
}

/** Trailing text on a row: a group's size, or the family a flat list no longer shows. */
export const navNodeMeta = <T>(node: NavNode<T>, flat: boolean) =>
	node.children.length
		? String(node.count)
		: flat
			? node.family && fold(node.label) === fold(node.family.label)
				? 'Overview'
				: (node.family?.label ?? null)
			: null

export function sibling<T>(docs: T[], index: number, delta: number) {
	return docs[(index + delta + docs.length) % docs.length]
}

export interface NavSection {
	id: string
	text: string
	depth: 2 | 3
	section: number
	exampleId?: string
}

export const tocNumber = (value: number) => String(value).padStart(2, '0')

const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ')

export function outlineSections<T>(
	items: { id: string; text: string; depth: number | 'example'; el: T }[],
) {
	const sections: (NavSection & { el: T })[] = []
	const topDepth = items.some(item => item.depth === 2) ? 2 : 3
	let heading: (NavSection & { el: T }) | undefined
	let firstExample = false
	let section = 0
	for (const { id, text, depth, el } of items) {
		if (depth === 2 || depth === 3) {
			const top = depth === topDepth || !section
			if (top) section++
			heading = { id, text, depth: top ? 2 : 3, section, el }
			sections.push(heading)
			firstExample = true
		} else if (depth === 'example') {
			const label = normalize(text)
			if (
				heading &&
				firstExample &&
				label &&
				(normalize(heading.text) + ' ').startsWith(label + ' ')
			) {
				heading.exampleId = id
			} else {
				if (!heading) section++
				sections.push({ id, text, depth: heading ? 3 : 2, section, el, exampleId: id })
			}
			firstExample = false
		}
	}
	return sections
}
