import { GlimpseError } from './errors.js'
import {
	MAX_STATES_PER_EXAMPLE,
	MAX_STATE_NAME_LENGTH,
	MAX_STATE_STEPS,
	MAX_STEP_TARGET,
	MAX_STEP_TEXT,
	type DragStep,
	decodeDrag,
	decodeStep,
} from './runtime/protocol.js'
import { type YamlValue, YamlError, parseYaml } from './yaml.js'

export type InteractionStep =
	| { drag: DragStep }
	| { click: string }
	| { type: { text: string; into?: string } }
	| { press: string }
	| { act: string | { [key: string]: YamlValue } }
	| { waitFor: string }

export interface InteractionState {
	name: string
	steps: InteractionStep[]
}

export type SpecimenChrome = 'default' | 'frameless'

export interface GlimpseFence {
	line: number
	src: string
	title?: string
	height?: string
	links?: 'simulate'
	chrome?: SpecimenChrome
	wrap?: boolean
	states: InteractionState[]
}

export interface SpecFence {
	line: number
	from: string
	title?: string
	filter?: string
}

export type CatalogKind = 'component' | 'skill'
export type CatalogLayout = 'grid' | 'compact'

export interface CatalogFence {
	line: number
	kind: CatalogKind
	include?: string[]
	layout: CatalogLayout
}

export interface Heading {
	depth: number
	text: string
	id: string
}

export interface ParsedMarkdown {
	frontmatter: { [key: string]: YamlValue }
	title?: string
	html: string
	headings: Heading[]
	fences: GlimpseFence[]
	specFences: SpecFence[]
	catalogFences: CatalogFence[]
	images: string[]
}

export type ImageResolver = (url: string) => string | null

/** `file` is a project file with no page of its own; `broken` explains an unresolvable link. */
export type LinkTarget = { href: string } | { file: string } | { broken: string }
export type LinkResolver = (url: string) => LinkTarget | null

export interface MarkdownOptions {
	resolveImage?: ImageResolver
	/** Run `glimpse` and `glimpse-spec` fences (default `true`). */
	glimpseFences?: boolean
	/** Run `glimpse-catalog` fences (default `false`; enabled only for Home). */
	catalogFences?: boolean
	resolveLink?: LinkResolver
}

interface Context {
	fences: GlimpseFence[]
	specFences: SpecFence[]
	catalogFences: CatalogFence[]
	headings: Heading[]
	images: string[]
	slugs: Map<string, number>
	glimpseFences: boolean
	allowCatalogFences: boolean
	link: LinkResolver
	resolveImage: ImageResolver
}

const safeLink: LinkResolver = url => {
	const href = safeUrl(url)
	return href === null ? null : { href }
}
export function parseMarkdown(source: string, options: MarkdownOptions = {}): ParsedMarkdown {
	const lines = source
		.replace(/^\uFEFF/, '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
	let frontmatter: { [key: string]: YamlValue } = {}
	let bodyStart = 0
	if (lines[0]?.trimEnd() === '---') {
		const close = lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(l))
		if (close === -1) throw new GlimpseError('Unterminated frontmatter (missing closing "---")')
		const rawYaml = close > 1 ? `${lines.slice(1, close).join('\n')}\n` : ''
		const value = parseYaml(rawYaml, 2)
		if (value !== null && !isMap(value)) throw new YamlError('Frontmatter must be a mapping', 2)
		frontmatter = value ?? {}
		bodyStart = close + 1
	}
	const ctx: Context = {
		fences: [],
		specFences: [],
		catalogFences: [],
		headings: [],
		images: [],
		slugs: new Map(
			['glimpse-doc', 'glimpse-app', 'glimpse-stage', 'glimpse-page'].map(id => [id, 1]),
		),
		glimpseFences: options.glimpseFences ?? true,
		allowCatalogFences: options.catalogFences ?? false,
		link: options.resolveLink ?? safeLink,
		resolveImage: options.resolveImage ?? safeUrl,
	}
	const html = parseBlocks(lines.slice(bodyStart), bodyStart + 1, ctx)
	const fmTitle = frontmatter['title']
	if (fmTitle !== undefined && typeof fmTitle !== 'string') {
		throw new YamlError('Frontmatter "title" must be a string', 2)
	}
	if (fmTitle !== undefined && !fmTitle.trim()) delete frontmatter['title']
	const title = fmTitle?.trim() || ctx.headings.find(h => h.depth === 1)?.text || undefined
	return {
		frontmatter,
		...(title === undefined ? {} : { title }),
		html,
		headings: ctx.headings,
		fences: ctx.fences,
		specFences: ctx.specFences,
		catalogFences: ctx.catalogFences,
		images: ctx.images,
	}
}

export const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/
export const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE = /^ {0,3}> ?/
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/
const TABLE_SEPARATOR = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/

const isBlank = (line: string) => line.trim() === ''
const indentOf = (line: string) => /^ */.exec(line)?.[0].length ?? 0

function startsBlock(lines: string[], i: number): boolean {
	const line = lines[i] ?? ''
	return (
		FENCE_OPEN.test(line) ||
		HEADING.test(line) ||
		HR.test(line) ||
		QUOTE.test(line) ||
		LIST_ITEM.test(line) ||
		isTableStart(lines, i)
	)
}

function isTableStart(lines: string[], i: number): boolean {
	const line = lines[i] ?? ''
	const next = lines[i + 1] ?? ''
	return line.includes('|') && TABLE_SEPARATOR.test(next) && next.includes('-')
}

function parseBlocks(lines: string[], firstLine: number, ctx: Context): string {
	let out = ''
	let i = 0
	while (i < lines.length) {
		const line = lines[i] ?? ''
		if (isBlank(line)) {
			i++
			continue
		}

		const fence = FENCE_OPEN.exec(line)
		if (fence && !(fence[2]?.startsWith('`') && fence[3]?.includes('`'))) {
			const [, indent = '', marker = '', info = ''] = fence
			const body: string[] = []
			let j = i + 1
			for (; j < lines.length; j++) {
				const close = FENCE_CLOSE.exec(lines[j] ?? '')
				if (close?.[1] && close[1][0] === marker[0] && close[1].length >= marker.length) break
				body.push((lines[j] ?? '').replace(new RegExp(`^ {0,${indent.length}}`), ''))
			}
			const lang = info.trim().split(/\s+/)[0] ?? ''
			if (lang === 'glimpse' && ctx.glimpseFences) {
				const index = ctx.fences.push(parseFence(body, firstLine + i)) - 1
				out += `<div class="glimpse-example" data-glimpse-example="${index}"></div>\n`
			} else if (lang === 'glimpse-spec' && ctx.glimpseFences) {
				const index = ctx.specFences.push(parseSpecFence(body, firstLine + i)) - 1
				out += `<div class="glimpse-spec-slot" data-glimpse-spec="${index}"></div>\n`
			} else if (lang === 'glimpse-catalog' && ctx.allowCatalogFences) {
				const index = ctx.catalogFences.push(parseCatalogFence(body, firstLine + i)) - 1
				out += `<div class="glimpse-catalog-slot" data-glimpse-catalog="${index}"></div>\n`
			} else if (lang === 'glimpse-api' && ctx.glimpseFences) {
				throw new GlimpseError(
					`line ${firstLine + i}: \`glimpse-api\` blocks were removed from Glimpse; delete this block or document props in Markdown`,
				)
			} else {
				const cls = /^[\w+-]+$/.test(lang) ? ` class="language-${lang}"` : ''
				const code = body.length > 0 ? `${body.join('\n')}\n` : ''
				out += `<pre><code${cls}>${escapeHtml(code)}</code></pre>\n`
			}
			i = j + 1
			continue
		}

		const heading = HEADING.exec(line)
		if (heading) {
			const depth = heading[1]?.length ?? 1
			const raw = heading[2] ?? ''
			const text = plainText(raw)
			const id = uniqueSlug(text, ctx.slugs)
			ctx.headings.push({ depth, text, id })
			out += `<h${depth} id="${id}">${renderInline(raw, ctx)}</h${depth}>\n`
			i++
			continue
		}

		if (HR.test(line)) {
			out += '<hr>\n'
			i++
			continue
		}

		if (QUOTE.test(line)) {
			const inner: string[] = []
			const start = i
			while (i < lines.length && QUOTE.test(lines[i] ?? ''))
				inner.push((lines[i++] ?? '').replace(QUOTE, ''))
			out += `<blockquote>\n${parseBlocks(inner, firstLine + start, ctx)}</blockquote>\n`
			continue
		}

		if (isTableStart(lines, i)) {
			const header = splitRow(line)
			const align = splitRow(lines[i + 1] ?? '').map(cell =>
				cell.startsWith(':') && cell.endsWith(':')
					? 'center'
					: cell.endsWith(':')
						? 'right'
						: cell.startsWith(':')
							? 'left'
							: '',
			)
			const cell = (tag: string, text: string, col: number) => {
				const a = align[col]
				return `<${tag}${a ? ` style="text-align:${a}"` : ''}>${renderInline(text, ctx)}</${tag}>`
			}
			let table = `<table>\n<thead>\n<tr>${header.map((h, c) => cell('th', h, c)).join('')}</tr>\n</thead>\n`
			i += 2
			const rows: string[] = []
			while (i < lines.length && !isBlank(lines[i] ?? '') && (lines[i] ?? '').includes('|')) {
				const cells = splitRow(lines[i++] ?? '')
				rows.push(`<tr>${header.map((_, c) => cell('td', cells[c] ?? '', c)).join('')}</tr>`)
			}
			if (rows.length > 0) table += `<tbody>\n${rows.join('\n')}\n</tbody>\n`
			out += `<div class="table-scroll" tabindex="0" role="region" aria-label="Table">${table}</table></div>\n`
			continue
		}

		const item = LIST_ITEM.exec(line)
		if (item) {
			const parsed = parseList(lines, i, firstLine, ctx)
			out += parsed.html
			i = parsed.next
			continue
		}

		const para: string[] = [line.trim()]
		i++
		while (i < lines.length && !isBlank(lines[i] ?? '') && !startsBlock(lines, i))
			para.push((lines[i++] ?? '').trim())
		out += `<p>${renderInline(para.join('\n'), ctx)}</p>\n`
	}
	return out
}

function parseList(
	lines: string[],
	start: number,
	firstLine: number,
	ctx: Context,
): { html: string; next: number } {
	const first = LIST_ITEM.exec(lines[start] ?? '')
	const ordered = /\d/.test(first?.[2] ?? '')
	const bullet = (first?.[2] ?? '').slice(-1)
	const listIndent = first?.[1]?.length ?? 0
	const items: string[] = []
	let loose = false
	let i = start
	while (i < lines.length) {
		const m = LIST_ITEM.exec(lines[i] ?? '')
		if (!m || (m[1]?.length ?? 0) !== listIndent || (m[2] ?? '').slice(-1) !== bullet) break
		const markerWidth = (m[1]?.length ?? 0) + (m[2]?.length ?? 0)
		const spaces = m[3]?.length ?? 0
		const contentIndent = markerWidth + (spaces === 0 || spaces > 4 ? 1 : spaces)
		const itemStart = i
		const body: string[] = [(lines[i] ?? '').slice(markerWidth + spaces)]
		i++
		while (i < lines.length) {
			const l = lines[i] ?? ''
			if (isBlank(l)) {
				let k = i
				while (k < lines.length && isBlank(lines[k] ?? '')) k++
				if (k < lines.length && indentOf(lines[k] ?? '') >= contentIndent) {
					loose = true
					for (; i < k; i++) body.push('')
					continue
				}
				break
			}
			if (indentOf(l) >= contentIndent) body.push(l.slice(contentIndent))
			else if (!startsBlock(lines, i) && !isBlank(body.at(-1) ?? '')) body.push(l.trim())
			else break
			i++
		}
		items.push(parseBlocks(body, firstLine + itemStart, ctx))
		if (i < lines.length && isBlank(lines[i] ?? '')) {
			let k = i
			while (k < lines.length && isBlank(lines[k] ?? '')) k++
			const next = LIST_ITEM.exec(lines[k] ?? '')
			if (!next || (next[1]?.length ?? 0) !== listIndent || (next[2] ?? '').slice(-1) !== bullet)
				break
			loose = true
			i = k
		}
	}
	const startNum = ordered ? parseInt(first?.[2] ?? '1', 10) : 1
	const tag = ordered ? 'ol' : 'ul'
	const open = ordered && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`
	const lis = items.map(html => {
		const body = loose ? html : html.replace(/^<p>([\s\S]*?)<\/p>\n/, '$1\n')
		return `<li>${body.trimEnd()}</li>`
	})
	return { html: `${open}\n${lis.join('\n')}\n</${tag}>\n`, next: i }
}

function splitRow(row: string): string[] {
	let text = row.trim()
	if (text.startsWith('|')) text = text.slice(1)
	if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
	return text.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'))
}

const FENCE_KEYS = new Set(['src', 'title', 'height', 'links', 'chrome', 'wrap', 'states'])
const SPEC_FENCE_KEYS = new Set(['from', 'title', 'filter'])
const CATALOG_FENCE_KEYS = new Set(['kind', 'include', 'layout'])
const STEP_KINDS = new Set(['click', 'drag', 'type', 'press', 'act', 'waitFor'])

function parseCatalogFence(body: string[], line: number): CatalogFence {
	const fail = (message: string): never => {
		throw new GlimpseError(`Invalid glimpse-catalog block at line ${line}: ${message}`)
	}
	let value: YamlValue
	try {
		value = parseYaml(body.join('\n'), line + 1)
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error))
	}
	if (!isMap(value)) return fail('expected a mapping with "kind"')
	for (const key of Object.keys(value)) {
		if (!CATALOG_FENCE_KEYS.has(key)) fail(`unknown key "${key}"`)
	}

	const { kind, include, layout } = value
	if (kind !== 'component' && kind !== 'skill') {
		return fail('"kind" must be "component" or "skill"')
	}
	let resolvedLayout: CatalogLayout = 'grid'
	if (layout !== undefined) {
		if (layout !== 'grid' && layout !== 'compact') {
			return fail('"layout" must be "grid" or "compact"')
		}
		resolvedLayout = layout
	}
	let resolvedInclude: string[] | undefined
	if (include !== undefined) {
		if (!Array.isArray(include) || include.length === 0) {
			return fail('"include" must be a non-empty list of doc paths')
		}
		const seen = new Set<string>()
		resolvedInclude = include.map(item => {
			if (typeof item !== 'string' || item.trim() === '') {
				return fail('"include" entries must be non-empty strings')
			}
			const normalized = item.trim().replace(/^\.\//, '')
			if (seen.has(normalized)) return fail(`duplicate doc "${item.trim()}" in "include"`)
			seen.add(normalized)
			return normalized
		})
	}
	return {
		line,
		kind,
		layout: resolvedLayout,
		...(resolvedInclude === undefined ? {} : { include: resolvedInclude }),
	}
}

function parseSpecFence(body: string[], line: number): SpecFence {
	const fail = (message: string): never => {
		throw new GlimpseError(`Invalid glimpse-spec block at line ${line}: ${message}`)
	}
	let value: YamlValue
	try {
		value = parseYaml(body.join('\n'), line + 1)
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error))
	}
	if (!isMap(value)) return fail('expected a mapping with "from"')
	for (const key of Object.keys(value)) if (!SPEC_FENCE_KEYS.has(key)) fail(`unknown key "${key}"`)

	const { from, title, filter } = value
	if (typeof from !== 'string' || from.trim() === '')
		return fail('"from" must be a non-empty string')
	const fence: SpecFence = { line, from: from.trim() }
	if (title !== undefined) {
		if (typeof title !== 'string' || title.trim() === '') fail('"title" must be a non-empty string')
		else fence.title = title.trim()
	}
	if (filter !== undefined) {
		if (typeof filter !== 'string' || filter.trim() === '')
			fail('"filter" must be a non-empty string')
		else fence.filter = filter.trim()
	}
	return fence
}

function parseFence(body: string[], line: number): GlimpseFence {
	const fail = (message: string): never => {
		throw new GlimpseError(`Invalid glimpse block at line ${line}: ${message}`)
	}
	let value: YamlValue
	try {
		value = parseYaml(body.join('\n'), line + 1)
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error))
	}
	if (!isMap(value)) return fail('expected a mapping with "src"')
	for (const key of Object.keys(value)) if (!FENCE_KEYS.has(key)) fail(`unknown key "${key}"`)

	const { src, title, height, links, chrome, wrap, states } = value
	if (typeof src !== 'string' || src.trim() === '') return fail('"src" must be a non-empty string')
	const fence: GlimpseFence = { line, src: src.trim(), states: [] }
	if (title !== undefined) {
		if (typeof title !== 'string') fail('"title" must be a string')
		else fence.title = title
	}
	if (height !== undefined) {
		if (typeof height === 'number' && height > 0) fence.height = `${height}px`
		else if (typeof height === 'string' && /^\d+(?:\.\d+)?(?:px|rem|em|vh|%)$/.test(height))
			fence.height = height
		else fail('"height" must be a positive number or CSS length (px, rem, em, vh, %)')
	}
	if (links !== undefined) {
		if (links !== 'simulate') return fail('"links" must be "simulate"')
		fence.links = links
	}
	if (chrome !== undefined) {
		if (chrome === 'default' || chrome === 'frameless') fence.chrome = chrome
		else fail('"chrome" must be "default" or "frameless"')
	}
	if (wrap !== undefined) {
		if (typeof wrap !== 'boolean') return fail('"wrap" must be a boolean')
		if (!wrap) fence.wrap = false
	}
	if (states !== undefined) {
		if (!isMap(states)) return fail('"states" must map state names to step lists')
		const entries = Object.entries(states)
		if (entries.length > MAX_STATES_PER_EXAMPLE)
			return fail(`example has ${entries.length} states (at most ${MAX_STATES_PER_EXAMPLE})`)
		for (const [name, steps] of entries) {
			if (name.length === 0 || name.length > MAX_STATE_NAME_LENGTH)
				return fail(`state name must be 1-${MAX_STATE_NAME_LENGTH} characters (got ${name.length})`)
			if (!Array.isArray(steps) || steps.length === 0)
				return fail(`state "${name}" must be a non-empty list of steps`)
			if (steps.length > MAX_STATE_STEPS)
				return fail(`state "${name}" has ${steps.length} steps (at most ${MAX_STATE_STEPS})`)
			fence.states.push({
				name,
				steps: steps.map((s, i) =>
					replayable(
						parseStep(s, `state "${name}" step ${i + 1}`, fail),
						`state "${name}" step ${i + 1}`,
						fail,
					),
				),
			})
		}
	}
	return fence
}

function parseStep(step: YamlValue, where: string, fail: (m: string) => never): InteractionStep {
	if (!isMap(step)) return fail(`${where} must be a single "kind: value" mapping`)
	const keys = Object.keys(step)
	const kind = keys[0]
	if (keys.length !== 1 || kind === undefined || !STEP_KINDS.has(kind)) {
		return fail(`${where} must have exactly one of: ${[...STEP_KINDS].join(', ')}`)
	}
	const arg = step[kind]
	switch (kind) {
		case 'drag': {
			const drag = decodeDrag(arg)
			return drag
				? { drag }
				: fail(
						`${where}: "drag" needs a target and from/to [x, y] pairs with percentages between 0% and 100%`,
					)
		}
		case 'click':
			return isText(arg) ? { click: arg } : fail(`${where}: "click" needs a target`)
		case 'press':
			return isText(arg) ? { press: arg } : fail(`${where}: "press" needs a key`)
		case 'waitFor':
			return isText(arg) ? { waitFor: arg } : fail(`${where}: "waitFor" needs a target`)
		case 'type': {
			if (typeof arg === 'string') return { type: { text: arg } }
			if (
				isMap(arg) &&
				typeof arg['text'] === 'string' &&
				Object.keys(arg).every(k => k === 'text' || k === 'into')
			) {
				const into = arg['into']
				if (into === undefined) return { type: { text: arg['text'] } }
				if (isText(into)) return { type: { text: arg['text'], into } }
			}
			return fail(`${where}: "type" needs a string or { text, into? }`)
		}
		default:
			return isText(arg) || isMap(arg)
				? { act: arg }
				: fail(`${where}: "act" needs a string or mapping`)
	}
}

const isText = (v: YamlValue | undefined): v is string => typeof v === 'string' && v !== ''

function replayable(
	step: InteractionStep,
	where: string,
	fail: (m: string) => never,
): InteractionStep {
	if ('drag' in step) return step
	const targets =
		'click' in step
			? [step.click]
			: 'press' in step
				? [step.press]
				: 'waitFor' in step
					? [step.waitFor]
					: 'type' in step
						? step.type.into === undefined
							? []
							: [step.type.into]
						: typeof step.act === 'string'
							? [step.act]
							: []
	if (targets.some(t => t.length > MAX_STEP_TARGET))
		return fail(`${where}: target is longer than ${MAX_STEP_TARGET} characters`)
	if ('type' in step && step.type.text.length > MAX_STEP_TEXT)
		return fail(`${where}: text is longer than ${MAX_STEP_TEXT} characters`)
	if (decodeStep(step) === null)
		return fail(
			'act' in step
				? `${where}: "act" must be a target or { ref, action, args? } with scalar args`
				: `${where}: step cannot be replayed`,
		)
	return step
}

export function isMap(value: YamlValue | undefined): value is { [key: string]: YamlValue } {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ESCAPES: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;',
	"'": '&#39;',
}

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, ch => ESCAPES[ch] ?? ch)
}

export function safeUrl(url: string): string | null {
	// Browsers ignore control characters and spaces inside a scheme (`java\tscript:`).
	// eslint-disable-next-line no-control-regex
	const trimmed = url.replace(/[\u0000-\u001f\u007f]/g, '').trim()
	const compact = trimmed.replace(/ /g, '')
	if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) {
		return /^(?:https?|mailto):/i.test(compact) ? trimmed.replace(/ /g, '%20') : null
	}
	return trimmed.replace(/ /g, '%20')
}

const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

function renderInline(text: string, ctx: Context): string {
	let out = ''
	let i = 0
	while (i < text.length) {
		const ch = text[i] ?? ''

		if (ch === '\\' && PUNCTUATION.test(text[i + 1] ?? '')) {
			out += escapeHtml(text[i + 1] ?? '')
			i += 2
			continue
		}
		if (ch === '\\' && text[i + 1] === '\n') {
			out += '<br>\n'
			i += 2
			continue
		}

		if (ch === '`') {
			const run = /^`+/.exec(text.slice(i))?.[0] ?? '`'
			const close = text.indexOf(run, i + run.length)
			if (close !== -1 && text[close + run.length] !== '`') {
				let code = text.slice(i + run.length, close).replace(/\n/g, ' ')
				if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1)
				out += `<code>${escapeHtml(code)}</code>`
				i = close + run.length
				continue
			}
			out += escapeHtml(run)
			i += run.length
			continue
		}

		if ((ch === '!' && text[i + 1] === '[') || ch === '[') {
			const isImage = ch === '!'
			const link = parseLink(text, isImage ? i + 1 : i)
			if (link) {
				const title = link.title ? ` title="${escapeHtml(link.title)}"` : ''
				if (isImage) {
					const src = ctx.resolveImage(link.url)
					if (src !== null) ctx.images.push(link.url)
					out +=
						src === null
							? escapeHtml(link.label)
							: `<img src="${escapeHtml(src)}" alt="${escapeHtml(plainText(link.label))}"${title}>`
				} else {
					const target = ctx.link(link.url)
					const label = renderInline(link.label, ctx)
					if (!target) out += label
					else if ('href' in target)
						out += `<a href="${escapeHtml(target.href)}"${title}>${label}</a>`
					else if ('file' in target)
						out += `<span class="glimpse-file-link" data-glimpse-file="${escapeHtml(target.file)}">${label}</span>`
					else
						out += `<span class="glimpse-broken-link" title="${escapeHtml(target.broken)}">${label}</span>`
				}
				i = link.end
				continue
			}
		}

		if (ch === '<') {
			const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(i))
			if (auto?.[1]) {
				out += `<a href="${escapeHtml(auto[1])}">${escapeHtml(auto[1])}</a>`
				i += auto[0].length
				continue
			}
		}

		if (ch === '*' || ch === '_' || ch === '~') {
			const emphasis = parseEmphasis(text, i)
			if (emphasis) {
				out += `<${emphasis.tag}>${renderInline(emphasis.inner, ctx)}</${emphasis.tag}>`
				i = emphasis.end
				continue
			}
		}

		if (ch === '\n') {
			out += text.slice(0, i).endsWith('  ') ? '<br>\n' : '\n'
			out = out.replace(/ +(<br>\n)$/, '$1')
			i++
			continue
		}

		out += escapeHtml(ch)
		i++
	}
	return out
}

export function parseLink(
	text: string,
	open: number,
): { label: string; url: string; title?: string; end: number } | null {
	let depth = 0
	let close = -1
	for (let i = open; i < text.length; i++) {
		const ch = text[i]
		if (ch === '\\') i++
		else if (ch === '[') depth++
		else if (ch === ']' && --depth === 0) {
			close = i
			break
		}
	}
	if (close === -1 || text[close + 1] !== '(') return null
	const dest = /^\(\s*(<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"([^"]*)")?\s*\)/.exec(
		text.slice(close + 1),
	)
	if (!dest) return null
	const url = (dest[1] ?? '').replace(/^<(.*)>$/, '$1')
	return {
		label: text.slice(open + 1, close),
		url,
		...(dest[2] === undefined ? {} : { title: dest[2] }),
		end: close + 1 + dest[0].length,
	}
}

function parseEmphasis(
	text: string,
	i: number,
): { tag: string; inner: string; end: number } | null {
	const ch = text[i] ?? ''
	const double = text[i + 1] === ch
	if (ch === '~' && !double) return null
	const delim = double ? ch + ch : ch
	const after = text[i + delim.length] ?? ''
	if (after === '' || /\s/.test(after)) return null
	if (ch === '_' && /[\p{L}\p{N}]/u.test(text[i - 1] ?? '')) return null
	let close = text.indexOf(delim, i + delim.length + 1)
	while (close !== -1) {
		const before = text[close - 1] ?? ''
		const next = text[close + delim.length] ?? ''
		const wordAfter = ch === '_' && /[\p{L}\p{N}]/u.test(next)
		const extendsRun = !double && next === ch
		if (!/\s/.test(before) && before !== '\\' && !wordAfter && !extendsRun) break
		close = text.indexOf(delim, close + 1)
	}
	if (close === -1) return null
	const tag = ch === '~' ? 'del' : double ? 'strong' : 'em'
	return { tag, inner: text.slice(i + delim.length, close), end: close + delim.length }
}

function plainText(text: string): string {
	return text
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/(`+)(.+?)\1|\\(.)|[`*_~]/g, '$2$3')
		.trim()
}

export function slugify(text: string): string {
	return text
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

function uniqueSlug(text: string, seen: Map<string, number>): string {
	const base = slugify(text) || 'section'
	let count = seen.get(base) ?? 0
	let candidate = count === 0 ? base : `${base}-${count}`
	while (seen.has(candidate)) {
		count += 1
		candidate = `${base}-${count}`
	}
	seen.set(base, count + 1)
	seen.set(candidate, 1)
	return candidate
}
