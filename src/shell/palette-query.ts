import { fold, navCatalog, navSlug } from '../nav-groups.js'
import {
	type ShellData,
	type ShellDoc,
	type ShellExample,
	extractComponentNames,
} from '../shell-data.js'
import type { KeyValueStorage } from './store.js'

export const kinds = [
	'component',
	'example',
	'state',
	'skill',
	'agent',
	'workbench',
	'env',
] as const

export interface PaletteTarget {
	label: string
	kind: (typeof kinds)[number] | 'home'
	keywords?: string
	components?: string
	description?: string | null
	headings?: string[]
	family?: string
	category?: string
	tags?: string[]
	pkg?: string
	frameworks?: string[]
	stateName?: string
	states?: string[]
}

export interface PaletteFilterCatalog {
	families?: readonly string[]
	categories?: readonly string[]
	tags?: readonly string[]
	types: readonly string[]
	states: readonly string[]
	packages: readonly string[]
	frameworks: readonly string[]
}

const filterKeys = [
	['type', 'kind'],
	['state'],
	['pkg', 'package'],
	['fw', 'framework'],
	['family', 'group'],
	['cat', 'category'],
	['tag'],
] as const
type FilterKey = (typeof filterKeys)[number][0]

interface Token {
	start: number
	end: number
	value: string
	key?: FilterKey
}

function unquote(value: string) {
	if (!value.startsWith('"')) return value
	return value.slice(1).replace(/\\(["\\])|"/g, (_, escaped: string | undefined) => escaped ?? '')
}

export function parsePaletteQuery(input: string): Token[] {
	const tokens: Token[] = []
	const pattern =
		/(?=\S)(?:(type|kind|state|pkg|package|fw|framework|family|group|cat|category|tag):)?("(?:\\[\s\S]|[^"\\])*\\?"?|[^\s"]*)/gi
	for (const match of input.matchAll(pattern)) {
		const [text, keyword, raw = ''] = match
		const start = match.index
		const token: Token = { start, end: start + text.length, value: unquote(raw) }
		const key = filterKeys.find(names => names.some(k => k === keyword?.toLowerCase()))?.[0]
		if (key) token.key = key
		tokens.push(token)
	}
	return tokens
}

function oneEdit(a: string, b: string) {
	if (Math.abs(a.length - b.length) > 1) return false
	let i = 0
	while (i < a.length && a[i] === b[i]) i++
	if (a.length !== b.length)
		return a.slice(i + Number(a.length > b.length)) === b.slice(i + Number(b.length > a.length))
	return (
		a.slice(i + 1) === b.slice(i + 1) ||
		(a[i] === b[i + 1] && b[i] === a[i + 1] && a.slice(i + 2) === b.slice(i + 2))
	)
}

function subsequence(label: string, term: string) {
	let offset = 0
	for (const char of term) {
		const index = label.indexOf(char, offset)
		if (index < 0) return false
		offset = index + char.length
	}
	return true
}

/** Matches `btn`, `barchart` and `uh`, but not letters scattered across unrelated words. */
function abbreviates(label: string, term: string) {
	const words = label.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
	const letters = term.replace(/[^\p{L}\p{N}]+/gu, '')
	if (letters.length < 2) return false
	return (
		words.join('').includes(letters) ||
		words
			.map(word => word[0])
			.join('')
			.includes(letters) ||
		words.some(word => word[0] === letters[0] && subsequence(word, letters))
	)
}

export function scorePaletteQuery(command: PaletteTarget, tokens: Token[]): number {
	const label = fold(command.label)
	let score = 0
	const words = []
	for (const { key, value } of tokens) {
		if (!value) continue
		const term = fold(value)
		if (!term) continue
		const includes = (text?: string | null) => !!text && fold(text).includes(term)
		if (key) {
			if (key === 'type' && (command.kind === 'home' || !command.kind.startsWith(term))) return 0
			if (key === 'family') {
				const slug = navSlug(term)
				const pkgLeaf = command.pkg ? navSlug(command.pkg.split('/').at(-1) ?? '') : ''
				if (command.family !== slug && pkgLeaf !== slug) return 0
			}
			if (key === 'cat' && command.category !== navSlug(term)) return 0
			if (key === 'tag' && !command.tags?.some(tag => navSlug(tag) === navSlug(term))) return 0
			if (key === 'pkg' && !includes(command.pkg)) return 0
			if (key === 'fw' && !command.frameworks?.some(includes)) return 0
			if (key === 'state' && !includes(command.stateName) && !command.states?.some(includes))
				return 0
			continue
		}
		words.push(term)
		if (label.startsWith(term)) score += 5
		else if (label.includes(term)) score += 4
		else if (abbreviates(label, term)) score += 3
		else if (
			includes(command.keywords) ||
			includes(command.family) ||
			includes(command.category) ||
			command.tags?.some(includes)
		)
			score += 2
		else if (
			includes(command.description) ||
			includes(command.pkg) ||
			includes(command.components) ||
			command.headings?.some(includes)
		)
			score += 1
		else if (
			term.length >= 4 &&
			[label, ...(command.tags ?? [])].some(text =>
				fold(text)
					.split(/[^\p{L}\p{N}]+/u)
					.some(word => oneEdit(word, term)),
			)
		)
			score += 0.5
		else return 0
	}
	if (!words.length) return 1
	return label === words.join(' ') ? 6 : score / words.length
}

function componentNames(example: ShellExample) {
	const names = new Set<string>(
		Array.isArray(example.components)
			? example.components.filter((c): c is string => typeof c === 'string')
			: [],
	)
	for (const name of extractComponentNames(
		example.variants.map(variant => (typeof variant.source === 'string' ? variant.source : '')),
	)) {
		names.add(name)
	}
	return [...names].join(' ')
}

const catalogs = new WeakMap<ShellData, ReturnType<typeof indexDocs>>()

export function searchCatalog(data: ShellData) {
	const cached = catalogs.get(data)
	if (cached) return cached
	const index = indexDocs(data)
	catalogs.set(data, index)
	return index
}

function indexDocs(data: ShellData) {
	const catalog = navCatalog(data.docs)
	const documents = data.docs.map(doc => {
		const family = catalog.byDoc.get(doc.id)
		const meta = {
			family: family?.familySlug,
			category: doc.category
				? navSlug(doc.category)
				: family?.categories.find(c => c.docs.includes(doc))?.categorySlug,
			tags: doc.tags,
			pkg: doc.package,
			description: doc.description,
		}
		const examples = doc.examples
			.flatMap(id => data.examples[id] ?? [])
			.map(example => ({
				example,
				details: {
					...meta,
					frameworks: example.variants.map(v => v.framework),
					components: componentNames(example),
				},
			}))
		const target = {
			...meta,
			label: doc.kind === 'home' ? doc.title + ' (Home)' : doc.title,
			kind: doc.kind,
			headings: doc.headings.map(h => h.text),
			frameworks: [...new Set(examples.flatMap(e => e.details.frameworks))],
			components: examples.map(e => e.details.components).join(' '),
			keywords: [
				doc.kind === 'home' ? 'home index overview' : '',
				doc.skill?.name,
				family?.overview === doc ? 'overview' : '',
				...examples.map(e => e.example.title),
			].join(' '),
		}
		return { doc, target, examples }
	})
	return { ...catalog, documents }
}

export function searchDocs(catalog: ReturnType<typeof searchCatalog>, tokens: Token[]) {
	return catalog.documents
		.flatMap(entry => {
			const { target, examples } = entry
			const matches = examples.filter(({ example, details }) => {
				const base = {
					...details,
					label: target.label + ' / ' + example.title,
					states: example.states.map(s => s.name),
				}
				return (
					scorePaletteQuery({ ...base, kind: 'example' }, tokens) > 0 ||
					example.states.some(
						s =>
							scorePaletteQuery(
								{ ...base, kind: 'state', label: base.label + ' — ' + s.name, states: [s.name] },
								tokens,
							) > 0,
					)
				)
			})
			const score = scorePaletteQuery(target, tokens) || (matches.length ? 1 : 0)
			return score ? [{ ...entry, score, matches }] : []
		})
		.toSorted((a, b) => b.score - a.score)
}

const quote = (value: string) =>
	/[\s"\\]/.test(value) ? '"' + value.replace(/["\\]/g, '\\$&') + '"' : value

const MIN_SIMILARITY = 0.6
const MAX_REPAIR_TOKENS = 8

/** Typing distance where a swapped pair of letters counts as one edit. */
function editDistance(a: string, b: string) {
	let beforeLast: number[] = []
	let last = Array.from({ length: b.length + 1 }, (_, i) => i)
	for (let i = 1; i <= a.length; i++) {
		const row = [i]
		for (let j = 1; j <= b.length; j++) {
			const same = a[i - 1] === b[j - 1]
			let cost = Math.min(
				(row[j - 1] ?? 0) + 1,
				(last[j] ?? 0) + 1,
				(last[j - 1] ?? 0) + Number(!same),
			)
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
				cost = Math.min(cost, (beforeLast[j - 2] ?? 0) + 1)
			row.push(cost)
		}
		beforeLast = last
		last = row
	}
	return last[b.length] ?? 0
}

function sharedBigrams(a: string, b: string) {
	const pairs = Array.from({ length: Math.max(0, a.length - 1) }, (_, i) => a.slice(i, i + 2))
	const total = pairs.length + Math.max(0, b.length - 1)
	let shared = 0
	for (let i = 0; i < b.length - 1; i++) {
		const at = pairs.indexOf(b.slice(i, i + 2))
		if (at < 0) continue
		pairs.splice(at, 1)
		shared++
	}
	return total ? (2 * shared) / total : 0
}

function similarity(term: string, value: string) {
	const [short, long] = [term.length, value.length].toSorted((a, b) => a - b)
	if (!short || !long) return 0
	const ratio = short / long
	if (short === term.length && short > 1) {
		if (value.startsWith(term)) return 0.9 + ratio / 10
		if (short > 2 && value.includes(term)) return 0.8 + ratio / 10
	}
	if (ratio < MIN_SIMILARITY) return 0
	return Math.max(1 - editDistance(term, value) / long, sharedBigrams(term, value))
}

type Catalog = ReturnType<typeof searchCatalog>

function repairValues({ documents, families }: Catalog, key: FilterKey | undefined) {
	const targets = documents.map(entry => entry.target)
	const packages = targets.flatMap(t => t.pkg?.split('/').at(-1) ?? [])
	if (!key)
		return [
			...targets.flatMap(t => [t.label, ...(t.tags ?? [])]),
			...families.flatMap(f => [f.label, ...f.categories.map(c => c.label)]),
		].flatMap(text =>
			fold(text)
				.split(/[^\p{L}\p{N}]+/u)
				.filter(word => word.length > 2),
		)
	const values: Record<FilterKey, readonly string[]> = {
		type: ['component', 'example', 'state', 'skill'],
		state: documents.flatMap(d => d.examples.flatMap(e => e.example.states.map(s => s.name))),
		pkg: packages,
		fw: targets.flatMap(t => t.frameworks),
		family: [...families.map(f => f.familySlug), ...packages.map(navSlug)],
		cat: targets.flatMap(t => t.category ?? []),
		tag: targets.flatMap(t => t.tags ?? []),
	}
	return values[key]
}

export interface DidYouMean {
	label: string
	/** A query that is known to return results. */
	query: string
	/** Set when the suggestion is a single page. */
	doc?: ShellDoc
}

/**
 * Ways out of a query that matched nothing: repaired spellings and filter values, similarly named
 * pages, then the query with its unmatched terms dropped.
 */
export function suggestDidYouMean(
	catalog: Catalog,
	queryOrTokens: string | Token[],
	limit = 3,
): DidYouMean[] {
	const all = typeof queryOrTokens === 'string' ? parsePaletteQuery(queryOrTokens) : queryOrTokens
	const tokens = all.filter(t => t.value.trim()).slice(0, MAX_REPAIR_TOKENS)
	const found: DidYouMean[] = []
	const add = (suggestion: DidYouMean) => {
		const label = fold(suggestion.label)
		if (!found.some(s => fold(s.label) === label || (s.doc && s.doc === suggestion.doc)))
			found.push(suggestion)
	}
	const addQuery = (list: Token[]) => {
		const hits = list.length ? searchDocs(catalog, list) : []
		if (!hits.length) return false
		const query = list.map(t => (t.key ? t.key + ':' : '') + quote(t.value)).join(' ')
		const [only] = hits
		if (only && hits.length === 1 && list.every(t => !t.key))
			add({ label: only.doc.title, query, doc: only.doc })
		else add({ label: query, query })
		return true
	}

	const repaired = tokens.flatMap(token => {
		const hits = searchDocs(catalog, [token])
		if (hits.some(hit => hit.score >= 1)) return token
		const slugged = token.key === 'family' || token.key === 'cat'
		const term = slugged ? navSlug(token.value) : fold(token.value.trim())
		const [value] = closest(new Set(repairValues(catalog, token.key)), candidate =>
			similarity(term, fold(candidate)),
		)
		if (value !== undefined) return { ...token, value }
		return hits.length ? token : []
	})
	const recovered = addQuery(repaired)

	const phrase = fold(
		tokens
			.filter(t => !t.key)
			.map(t => t.value)
			.join(' '),
	)
	if (phrase) {
		const leaf = phrase.split('/').at(-1) ?? phrase
		const docs = catalog.documents.map(entry => entry.doc)
		const similar = closest(docs, doc => {
			const path = catalog.tree.byDoc.get(doc.id)?.path ?? ''
			const names = [doc.title, navSlug(doc.title), doc.id, doc.skill?.name ?? '', path]
			return Math.max(
				...names.flatMap(name => [similarity(phrase, fold(name)), similarity(leaf, fold(name))]),
			)
		})
		for (const doc of similar.slice(0, limit))
			add({ label: doc.title, query: quote(doc.title), doc })
	}

	if (!recovered && repaired.length > 1) {
		const dropped = repaired.map((_, i) => addQuery(repaired.toSpliced(i, 1)))
		if (!dropped.includes(true)) for (const token of repaired) addQuery([token])
	}
	return found.slice(0, limit)
}

function closest<T>(values: Iterable<T>, score: (value: T) => number): T[] {
	return Array.from(values, value => ({ value, score: score(value) }))
		.filter(item => item.score >= MIN_SIMILARITY)
		.toSorted((a, b) => b.score - a.score)
		.map(item => item.value)
}

export interface PaletteSuggestion {
	start: number
	end: number
	label: string
	text: string
}

export function suggestPaletteFilters(
	input: string,
	caret: number,
	available: PaletteFilterCatalog,
): PaletteSuggestion[] {
	const token = parsePaletteQuery(input).find(t => t.start < caret && caret <= t.end)
	if (!token) return []
	const { start, end, key } = token
	const prefix = input.slice(start, caret).toLowerCase()
	const values = {
		family: available.families ?? [],
		cat: available.categories ?? [],
		tag: available.tags ?? [],
		type: available.types,
		state: available.states,
		pkg: available.packages,
		fw: available.frameworks,
	}
	if (!key || !prefix.includes(':')) {
		const stop = key ? input.indexOf(':', start) + 1 : end
		return filterKeys.flatMap(names => {
			if (!values[names[0]].length) return []
			const alias = names.find(name => name.startsWith(prefix))
			if (!alias || alias + ':' === input.slice(start, stop)) return []
			return [{ start, end: stop, label: alias + ':', text: alias + ':' }]
		})
	}
	const offset = input.indexOf(':', start) + 1
	const partial = unquote(input.slice(offset, caret)).toLowerCase()
	return values[key]
		.filter(value =>
			key === 'type' ? value.startsWith(partial) : value.toLowerCase().includes(partial),
		)
		.map(label => ({ start: offset, end, label, text: quote(label) }))
		.filter(item => item.text !== input.slice(offset, end))
}

const historyKey = 'glimpse:palette:history:v1'
const isDestination = (value: string) => /^(doc|example|state):.+/.test(value)
interface Visit {
	count: number
	lastUsed: number
}
type History = Record<string, Visit>

function isVisit(value: unknown): value is Visit {
	if (!value || typeof value !== 'object' || !('count' in value) || !('lastUsed' in value))
		return false
	const { count, lastUsed } = value
	return (
		typeof count === 'number' &&
		Number.isSafeInteger(count) &&
		count > 0 &&
		typeof lastUsed === 'number' &&
		Number.isSafeInteger(lastUsed) &&
		lastUsed >= 0
	)
}

export function readPaletteHistory(storage: KeyValueStorage | null): History {
	const history: History = {}
	try {
		const data: unknown = JSON.parse(storage?.getItem(historyKey) ?? '{}')
		if (!data || typeof data !== 'object' || Array.isArray(data)) return history
		for (const [value, entry] of Object.entries(data)) {
			if (isDestination(value) && isVisit(entry))
				history[value] = { count: entry.count, lastUsed: entry.lastUsed }
		}
	} catch {}
	return history
}

export function recordPaletteVisit(
	storage: KeyValueStorage | null,
	value: string,
	now = Date.now(),
) {
	if (!storage || !isDestination(value)) return
	const history = readPaletteHistory(storage)
	history[value] = { count: (history[value]?.count ?? 0) + 1, lastUsed: now }
	const recent = Object.entries(history)
		.toSorted(([, a], [, b]) => b.lastUsed - a.lastUsed)
		.slice(0, 24)
	try {
		storage.setItem(historyKey, JSON.stringify(Object.fromEntries(recent)))
	} catch {}
}

export function rankPaletteHistory(history: History, now = Date.now()) {
	const day = 86_400_000
	const score = (visit: Visit) =>
		visit.count * 2 ** (-Math.max(0, now - visit.lastUsed) / (7 * day))
	return Object.entries(history).toSorted(
		([, a], [, b]) => score(b) - score(a) || b.lastUsed - a.lastUsed,
	)
}
