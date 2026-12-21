import { isObject } from './util.js'
import path from 'node:path'
import { parseAst } from 'rolldown/parseAst'
import { GlimpseError } from './errors.js'
import { escapeHtml } from './markdown.js'
import { readFileInside, resolveInside, toPosix } from './paths.js'

export type SpecStatus = 'active' | 'skip' | 'todo'

export interface SpecCase {
	kind: 'case'
	title: string
	status: SpecStatus
	each?: boolean
}

export interface SpecSuite {
	kind: 'suite'
	title: string
	status: SpecStatus
	each?: boolean
	children: SpecNode[]
}

export type SpecNode = SpecSuite | SpecCase

export interface SpecDoc {
	title: string
	source: string
	total: number
	nodes: SpecNode[]
	files: string[]
	line?: number
}

export interface ExtractSpecOptions {
	root: string
	docDir: string
	from: string
	title?: string
	filter?: string
}

interface AstNode {
	type: string
	start?: number
	end?: number
	[key: string]: unknown
}

interface CalleeInfo {
	kind: 'suite' | 'case'
	status: SpecStatus
	each: boolean
}

const SUITE_NAMES = new Set(['describe', 'context', 'suite', 'fdescribe', 'xdescribe'])
const CASE_NAMES = new Set(['it', 'test', 'specify', 'fit', 'xit', 'xtest'])
const SKIP_PREFIX_NAMES = new Set(['xdescribe', 'xit', 'xtest'])
const CHAIN_MODIFIERS = new Set([
	'skip',
	'todo',
	'only',
	'concurrent',
	'sequential',
	'shuffle',
	'fails',
	'each',
	'for',
	'skipIf',
	'runIf',
	'retry',
])

function isAstNode(value: unknown): value is AstNode {
	return isObject(value) && typeof value['type'] === 'string'
}

const asNode = (value: unknown): AstNode | undefined => (isAstNode(value) ? value : undefined)
const child = (node: AstNode | undefined, key: string): AstNode | undefined => asNode(node?.[key])
const children = (node: AstNode | undefined, key: string): AstNode[] => {
	const value = node?.[key]
	return Array.isArray(value) ? value.map(asNode).filter(n => n !== undefined) : []
}

function nameOf(node: AstNode | undefined): string | undefined {
	if (node?.type === 'Identifier' && typeof node['name'] === 'string') return node['name']
	return undefined
}

function sliceNode(source: string, node: AstNode | undefined): string {
	if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return ''
	return source.slice(node.start, node.end)
}

function langForFile(file: string): 'tsx' | 'ts' | 'jsx' | 'js' | undefined {
	if (file.endsWith('.tsx')) return 'tsx'
	if (/\.[mc]?ts$/.test(file)) return 'ts'
	if (file.endsWith('.jsx')) return 'jsx'
	if (/\.[mc]?js$/.test(file)) return 'js'
	return undefined
}

export async function extractSpecDoc(options: ExtractSpecOptions): Promise<SpecDoc> {
	const absPath = await resolveInside(
		options.root,
		options.docDir,
		options.from,
		`from "${options.from}"`,
	)
	const relSource = toPosix(path.relative(options.root, absPath))
	const source = await readFileInside(options.root, absPath)
	const allNodes = extractSpecsFromSource(source, absPath, relSource)
	const filterText = options.filter?.trim().toLowerCase()
	const nodes = filterText
		? allNodes.filter(node => node.title.toLowerCase().includes(filterText))
		: allNodes

	return {
		title: options.title ?? path.basename(absPath),
		source: relSource,
		total: countSpecs(nodes),
		nodes,
		files: [absPath],
	}
}

export function extractSpecsFromSource(
	source: string,
	filename: string,
	displayName = filename,
): SpecNode[] {
	const lang = langForFile(filename)
	if (!lang) {
		throw new GlimpseError(`Unsupported spec file for glimpse-spec: ${displayName}`)
	}
	let body: AstNode[]
	try {
		body = children(asNode(parseAst(source, { lang, sourceType: 'module' }, filename)), 'body')
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		throw new GlimpseError(`Failed to parse ${displayName}: ${detail}`)
	}
	const nodes = collectStatements(body, source)
	inheritSkip(nodes, false)
	return nodes
}

function inheritSkip(nodes: SpecNode[], skipped: boolean): void {
	for (const node of nodes) {
		if (skipped && node.status === 'active') node.status = 'skip'
		if (node.kind === 'suite') inheritSkip(node.children, node.status === 'skip')
	}
}

function collectStatements(statements: AstNode[], source: string): SpecNode[] {
	const out: SpecNode[] = []
	for (const stmt of statements) {
		collectStatement(stmt, source, out)
	}
	return out
}

function collectStatement(stmt: AstNode | undefined, source: string, out: SpecNode[]): void {
	if (!stmt) return
	if (stmt.type === 'ExpressionStatement') {
		collectCall(child(stmt, 'expression'), source, out)
		return
	}
	if (stmt.type === 'BlockStatement') {
		for (const inner of children(stmt, 'body')) collectStatement(inner, source, out)
		return
	}
	if (stmt.type === 'IfStatement') {
		collectStatement(child(stmt, 'consequent'), source, out)
		collectStatement(child(stmt, 'alternate'), source, out)
		return
	}
	if (
		stmt.type === 'ForStatement' ||
		stmt.type === 'ForOfStatement' ||
		stmt.type === 'ForInStatement'
	) {
		collectStatement(child(stmt, 'body'), source, out)
		return
	}
	if (stmt.type === 'TryStatement') {
		collectStatement(child(stmt, 'block'), source, out)
	}
}

function eachTitles(callee: AstNode | undefined, title: string): string[] | undefined {
	const table = children(callee, 'arguments')[0]
	if (table?.type !== 'ArrayExpression') return undefined
	const rows = children(table, 'elements')
	if (rows.some(row => row.type === 'SpreadElement') || rows.length * title.length > 1_000_000)
		return undefined
	return rows.map((row, index) => {
		const args = row.type === 'ArrayExpression' ? children(row, 'elements') : [row]
		let next = 0
		return title.replace(/%[%#sifdjoO]|\$(\w+)/g, (token: string, key: string | undefined) => {
			if (token === '%%') return '%'
			if (token === '%#') return String(index)
			const value = key
				? child(
						children(row, 'properties').find(prop => nameOf(child(prop, 'key')) === key),
						'value',
					)
				: args[next++]
			return value?.type === 'Literal' ? String(value['value']) : '…'
		})
	})
}

function collectCall(expr: AstNode | undefined, source: string, out: SpecNode[]): void {
	if (expr?.type !== 'CallExpression') return
	const callee = child(expr, 'callee')
	const calleeInfo = inspectCallee(callee)
	if (!calleeInfo) return

	const args = children(expr, 'arguments')
	const title = extractTitle(args[0], source)?.trim()
	if (!title) return

	const { status, each } = calleeInfo
	if (calleeInfo.kind === 'case') {
		if (each) {
			const titles = eachTitles(callee, title) ?? [title.replace(/%[#sifdjoO]/g, '…')]
			for (const row of titles) out.push({ kind: 'case', title: row, status, each: true })
		} else {
			out.push({ kind: 'case', title, status })
		}
		return
	}

	const callback = args
		.slice(1)
		.find(arg => arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression')
	const body = child(callback, 'body')
	const suiteChildren: SpecNode[] = []
	if (body?.type === 'BlockStatement') collectStatement(body, source, suiteChildren)
	else collectCall(body, source, suiteChildren)

	out.push({
		kind: 'suite',
		title,
		status,
		...(each ? { each: true } : {}),
		children: suiteChildren,
	})
}

function inspectCallee(node: AstNode | undefined): CalleeInfo | undefined {
	if (!node) return undefined

	if (node.type === 'Identifier') {
		const name = nameOf(node)
		if (!name) return undefined
		if (SUITE_NAMES.has(name)) {
			return {
				kind: 'suite',
				status: SKIP_PREFIX_NAMES.has(name) ? 'skip' : 'active',
				each: false,
			}
		}
		if (CASE_NAMES.has(name)) {
			return {
				kind: 'case',
				status: SKIP_PREFIX_NAMES.has(name) ? 'skip' : 'active',
				each: false,
			}
		}
		return undefined
	}

	if (node.type === 'MemberExpression' && node['computed'] !== true) {
		const prop = nameOf(child(node, 'property'))
		if (!prop || !CHAIN_MODIFIERS.has(prop)) return undefined
		const base = inspectCallee(child(node, 'object'))
		if (!base) return undefined
		return {
			kind: base.kind,
			status: prop === 'skip' ? 'skip' : prop === 'todo' ? 'todo' : base.status,
			each: base.each || prop === 'each' || prop === 'for',
		}
	}

	if (node.type === 'CallExpression') {
		const inner = child(node, 'callee')
		if (inner?.type !== 'MemberExpression' || inner['computed'] === true) return undefined
		const prop = nameOf(child(inner, 'property'))
		if (prop === 'each' || prop === 'for' || prop === 'retry') return inspectCallee(inner)
		if (prop !== 'skipIf' && prop !== 'runIf') return undefined

		const base = inspectCallee(inner)
		const condition = children(node, 'arguments')[0]
		if (!base || condition?.type !== 'Literal') return base
		const skip = prop === 'skipIf' ? condition['value'] === true : condition['value'] === false
		return skip ? { ...base, status: 'skip' } : base
	}

	if (node.type === 'TaggedTemplateExpression') {
		const tag = child(node, 'tag')
		if (tag?.type !== 'MemberExpression' || tag['computed'] === true) return undefined
		const prop = nameOf(child(tag, 'property'))
		if (prop !== 'each' && prop !== 'for') return undefined
		return inspectCallee(tag)
	}

	return undefined
}

function extractTitle(node: AstNode | undefined, source: string): string | undefined {
	if (!node) return undefined
	if (node.type === 'Literal' && typeof node['value'] === 'string') {
		return node['value']
	}
	if (node.type === 'TemplateLiteral') {
		const quasis = children(node, 'quasis')
		const exprs = children(node, 'expressions')
		let text = ''
		for (let i = 0; i < quasis.length; i++) {
			const val = quasis[i]?.['value']
			if (isObject(val)) {
				const cooked = typeof val['cooked'] === 'string' ? val['cooked'] : undefined
				const raw = typeof val['raw'] === 'string' ? val['raw'] : ''
				text += cooked ?? raw
			}
			const expr = exprs[i]
			if (expr) text += `\${${sliceNode(source, expr).trim()}}`
		}
		return text || undefined
	}
	if (node.type === 'BinaryExpression' && node['operator'] === '+') {
		const left = extractTitle(child(node, 'left'), source)
		const right = extractTitle(child(node, 'right'), source)
		if (left !== undefined && right !== undefined) return `${left}${right}`
	}
	const raw = sliceNode(source, node).trim()
	return raw || undefined
}

function countSpecs(nodes: SpecNode[]): number {
	let count = 0
	for (const node of nodes) {
		if (node.kind === 'case') count++
		else count += countSpecs(node.children)
	}
	return count
}

function statusPills(node: SpecNode): string {
	const pills: string[] = []
	if (node.each) pills.push('<span class="glimpse-spec-pill" data-kind="each">each</span>')
	if (node.status === 'skip') {
		pills.push('<span class="glimpse-spec-pill" data-kind="skip">skip</span>')
	} else if (node.status === 'todo') {
		pills.push('<span class="glimpse-spec-pill" data-kind="todo">todo</span>')
	}
	return pills.length > 0 ? `<span class="glimpse-spec-pills">${pills.join('')}</span>` : ''
}

function renderSpecNodes(nodes: SpecNode[], isRoot: boolean): string {
	const cls = isRoot ? 'glimpse-spec-tree' : 'glimpse-spec-list'
	const items = nodes
		.map(node => {
			const statusAttr = node.status !== 'active' ? ` data-status="${node.status}"` : ''
			const pills = statusPills(node)
			if (node.kind === 'case') {
				return `<li class="glimpse-spec-case"${statusAttr}><span class="glimpse-spec-marker" aria-hidden="true"></span><span class="glimpse-spec-case-text">${escapeHtml(node.title)}</span>${pills}</li>`
			}
			const nested = node.children.length > 0 ? `\n${renderSpecNodes(node.children, false)}\n` : ''
			return `<li class="glimpse-spec-suite"${statusAttr}><div class="glimpse-spec-suite-label"><span>${escapeHtml(node.title)}</span>${pills}</div>${nested}</li>`
		})
		.join('\n')
	return `<ul class="${cls}">\n${items}\n</ul>`
}

export function renderSpecDoc(doc: SpecDoc): string {
	const { nodes, total } = doc
	const countLabel = `${total} ${total === 1 ? 'spec' : 'specs'}`
	const body =
		nodes.length > 0
			? `<div class="glimpse-spec-body">\n${renderSpecNodes(nodes, true)}\n</div>\n`
			: '<p class="glimpse-spec-empty">No specifications found.</p>\n'

	return `<section class="glimpse-spec" aria-label="${escapeHtml(doc.title)}">\n<header class="glimpse-spec-head">\n<div class="glimpse-spec-title-group"><span class="glimpse-spec-title">${escapeHtml(doc.title)}</span><span class="glimpse-spec-count mono">${countLabel}</span></div>\n<span class="glimpse-spec-source mono">${escapeHtml(doc.source)}</span>\n</header>\n${body}</section>\n`
}
