import { parseAst } from 'rolldown/parseAst'
import { assertSafeAttribute } from './renderers/wc.js'
import { isPropName } from './runtime/protocol.js'

export type ControlValue = string | number | boolean

export interface Control {
	name: string
	type: 'string' | 'number' | 'boolean' | 'select'
	default?: ControlValue
	options?: ControlValue[]
	/** Web Component attribute (from `observedAttributes`). */
	attribute?: true
}

interface AstNode {
	type: string
	[key: string]: unknown
}

const MAX_TYPE_DEPTH = 8
function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
	)
}
const asNode = (value: unknown): AstNode | undefined => (isAstNode(value) ? value : undefined)
const child = (node: AstNode | undefined, key: string): AstNode | undefined => asNode(node?.[key])
const children = (node: AstNode | undefined, key: string): AstNode[] => {
	const value = node?.[key]
	return Array.isArray(value) ? value.map(asNode).filter(n => n !== undefined) : []
}
const nameOf = (node: AstNode | undefined): string | undefined => {
	if (node?.type === 'Identifier' && typeof node['name'] === 'string') return node['name']
	if (node?.type === 'Literal' && typeof node['value'] === 'string') return node['value']
	return undefined
}

export function extractControls(source: string, filename: string): Control[] {
	const lang = filename.endsWith('.tsx')
		? 'tsx'
		: /\.[mc]?ts$/.test(filename)
			? 'ts'
			: filename.endsWith('.jsx')
				? 'jsx'
				: /\.[mc]?js$/.test(filename)
					? 'js'
					: undefined
	if (!lang) return []
	let body: AstNode[]
	try {
		body = children(asNode(parseAst(source, { lang, sourceType: 'module' }, filename)), 'body')
	} catch {
		return []
	}
	const scope = new Scope(body)
	const target = findComponent(body, scope)
	if (!target) return []
	if (target.fn.type === 'ClassDeclaration' || target.fn.type === 'ClassExpression')
		return classControls(target.fn)
	return functionControls(target.fn, target.props, scope)
}

class Scope {
	private readonly values = new Map<string, { fn: AstNode; props?: AstNode }>()
	private readonly types = new Map<string, AstNode>()

	constructor(body: AstNode[]) {
		for (const statement of body) {
			const decl = statement.type.startsWith('Export')
				? (child(statement, 'declaration') ?? statement)
				: statement
			this.add(decl)
		}
	}

	private add(decl: AstNode): void {
		const id = nameOf(child(decl, 'id'))
		if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && id)
			this.values.set(id, { fn: decl })
		if ((decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration') && id)
			this.types.set(id, decl)
		if (decl.type === 'VariableDeclaration') {
			for (const d of children(decl, 'declarations')) {
				const name = nameOf(child(d, 'id'))
				const fn = child(d, 'init')
				const declared = child(child(child(d, 'id'), 'typeAnnotation'), 'typeAnnotation')
				const props =
					declared?.type === 'TSTypeReference'
						? children(child(declared, 'typeArguments'), 'params')[0]
						: undefined
				if (name && fn) this.values.set(name, { fn, ...(props ? { props } : {}) })
			}
		}
	}

	value(name: string) {
		return this.values.get(name)
	}

	type(name: string): AstNode | undefined {
		return this.types.get(name)
	}
}

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ClassDeclaration',
	'ClassExpression',
])

function unwrapComponent(node: AstNode | undefined, scope: Scope) {
	let props: AstNode | undefined
	for (let depth = 0; node && depth < MAX_TYPE_DEPTH; depth++) {
		if (FUNCTION_TYPES.has(node.type)) return { fn: node, props }
		if (node.type === 'Identifier') {
			const binding = scope.value(nameOf(node) ?? '')
			props ??= binding?.props
			node = binding?.fn
		} else if (node.type === 'CallExpression') {
			const callee = child(node, 'callee')
			const wrapper = nameOf(child(callee, 'property') ?? callee)
			if (wrapper === 'forwardRef' || wrapper === 'memo') {
				props ??= children(child(node, 'typeArguments'), 'params')[wrapper === 'forwardRef' ? 1 : 0]
			}
			node = children(node, 'arguments')[0]
		} else if (
			node.type === 'TSAsExpression' ||
			node.type === 'TSSatisfiesExpression' ||
			node.type === 'ParenthesizedExpression'
		)
			node = child(node, 'expression')
		else return undefined
	}
	return undefined
}

const TYPE_DECLARATIONS = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration'])

function findComponent(body: AstNode[], scope: Scope) {
	const resolveLocal = (name: string) => unwrapComponent({ type: 'Identifier', name }, scope)
	const defaultExport = body.find(
		s =>
			s.type === 'ExportDefaultDeclaration' &&
			!TYPE_DECLARATIONS.has(child(s, 'declaration')?.type ?? ''),
	)
	if (defaultExport) return unwrapComponent(child(defaultExport, 'declaration'), scope)
	const named: [string, string][] = []
	for (const statement of body.filter(s => s.type === 'ExportNamedDeclaration')) {
		if (statement['exportKind'] === 'type') continue
		const decl = child(statement, 'declaration')
		for (const id of [
			child(decl, 'id'),
			...children(decl, 'declarations').map(d => child(d, 'id')),
		]) {
			const name = nameOf(id)
			if (name) named.push([name, name])
		}
		if (child(statement, 'source')) continue
		for (const spec of children(statement, 'specifiers')) {
			if (spec['exportKind'] === 'type') continue
			const exported = nameOf(child(spec, 'exported'))
			const local = nameOf(child(spec, 'local'))
			if (exported === 'default' && local) return resolveLocal(local)
			if (exported && local) named.push([exported, local])
		}
	}
	const sorted = named.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	for (const [, local] of sorted) {
		const found = resolveLocal(local)
		if (found) return found
	}
	return undefined
}

function functionControls(fn: AstNode, props: AstNode | undefined, scope: Scope): Control[] {
	let param = children(fn, 'params')[0]
	if (param?.type === 'AssignmentPattern') param = child(param, 'left')
	if (!param) return []
	const annotation = child(child(param, 'typeAnnotation'), 'typeAnnotation') ?? props
	if (param.type === 'ObjectPattern') return objectPatternControls(param, annotation, scope)
	if (param.type === 'Identifier' && annotation) {
		const controls: Control[] = []
		for (const [name, type] of typeMembers(annotation, scope, 0)) {
			const kind = classify(type, scope, 0)
			if (isPropName(name) && kind && kind !== 'skip') controls.push({ name, ...kind })
		}
		return controls
	}
	return []
}

function objectPatternControls(
	pattern: AstNode,
	annotation: AstNode | undefined,
	scope: Scope,
): Control[] {
	const members = typeMembers(annotation, scope, 0)
	const controls: Control[] = []
	for (const prop of children(pattern, 'properties')) {
		if (prop.type !== 'Property') continue
		const name = nameOf(child(prop, 'key'))
		if (!name || !isPropName(name)) continue
		const value = child(prop, 'value')
		const defaultExpr = value?.type === 'AssignmentPattern' ? child(value, 'right') : undefined
		const defaultValue = literalValue(defaultExpr)
		const memberType = members.get(name)
		const castType =
			defaultExpr?.type === 'TSAsExpression' ? child(defaultExpr, 'typeAnnotation') : undefined
		const declared = classify(memberType ?? castType, scope, 0)
		if (declared === 'skip') continue
		const kind = declared ?? inferKind(defaultValue)
		if (!kind) continue
		controls.push({
			name,
			...kind,
			...(defaultValue === undefined ? {} : { default: defaultValue }),
		})
	}
	return controls
}

function typeMembers(type: AstNode | undefined, scope: Scope, depth: number): Map<string, AstNode> {
	const members = new Map<string, AstNode>()
	if (!type || depth > MAX_TYPE_DEPTH) return members
	const fromList = (list: AstNode[]) => {
		for (const m of list) {
			const name = nameOf(child(m, 'key'))
			const t = child(child(m, 'typeAnnotation'), 'typeAnnotation')
			if (m.type === 'TSPropertySignature' && name && t) members.set(name, t)
		}
	}
	if (type.type === 'TSTypeLiteral') fromList(children(type, 'members'))
	else if (type.type === 'TSParenthesizedType')
		return typeMembers(child(type, 'typeAnnotation'), scope, depth + 1)
	else if (type.type === 'TSIntersectionType') {
		for (const t of children(type, 'types')) {
			for (const [key, value] of typeMembers(t, scope, depth + 1)) {
				const previous = members.get(key)
				members.set(
					key,
					previous ? { type: 'TSIntersectionType', types: [previous, value] } : value,
				)
			}
		}
	} else if (type.type === 'TSTypeReference') {
		const name = nameOf(child(type, 'typeName')) ?? ''
		const decl = scope.type(name)
		if (!decl && (name === 'Pick' || name === 'Omit')) {
			const [base, keys] = children(child(type, 'typeArguments'), 'params')
			const selected = classify(keys, scope, depth + 1)
			if (!selected || selected === 'skip' || !selected.options) return members
			for (const [key, value] of typeMembers(base, scope, depth + 1)) {
				if (selected.options.includes(key) === (name === 'Pick')) members.set(key, value)
			}
			return members
		}
		if (decl?.type === 'TSInterfaceDeclaration') {
			for (const ext of children(decl, 'extends')) {
				for (const [k, v] of typeMembers(
					{
						type: 'TSTypeReference',
						typeName: child(ext, 'expression'),
						typeArguments: child(ext, 'typeArguments'),
					},
					scope,
					depth + 1,
				))
					members.set(k, v)
			}
			fromList(children(child(decl, 'body'), 'body'))
		} else if (decl?.type === 'TSTypeAliasDeclaration') {
			for (const [k, v] of typeMembers(child(decl, 'typeAnnotation'), scope, depth + 1))
				members.set(k, v)
		}
	}
	return members
}

type Kind = Pick<Control, 'type' | 'options'>

function classify(
	type: AstNode | undefined,
	scope: Scope,
	depth: number,
): Kind | 'skip' | undefined {
	if (!type) return undefined
	if (depth > MAX_TYPE_DEPTH) return 'skip'
	switch (type.type) {
		case 'TSStringKeyword':
			return { type: 'string' }
		case 'TSNumberKeyword':
			return { type: 'number' }
		case 'TSBooleanKeyword':
			return { type: 'boolean' }
		case 'TSLiteralType': {
			const value = literalValue(child(type, 'literal'))
			return value === undefined ? 'skip' : { type: 'select', options: [value] }
		}
		case 'TSParenthesizedType':
			return classify(child(type, 'typeAnnotation'), scope, depth + 1)
		case 'TSTypeReference': {
			const decl = scope.type(nameOf(child(type, 'typeName')) ?? '')
			return decl?.type === 'TSTypeAliasDeclaration'
				? classify(child(decl, 'typeAnnotation'), scope, depth + 1)
				: 'skip'
		}
		case 'TSIntersectionType': {
			let result: Kind | undefined
			for (const part of children(type, 'types')) {
				const kind = classify(part, scope, depth + 1)
				if (!kind || kind === 'skip') return 'skip'
				if (!result) {
					result = kind
					continue
				}
				const options: ControlValue[] | undefined = result.options ?? kind.options
				if (!options) {
					if (kind.type !== result.type) return 'skip'
					continue
				}
				const other: Kind = result.options ? kind : result
				const common = options.filter(
					value => other.options?.includes(value) ?? typeof value === other.type,
				)
				if (!common.length) return 'skip'
				if (other.options)
					common.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'))
				result = { type: 'select', options: common }
			}
			return result
		}
		case 'TSUnionType': {
			const parts = children(type, 'types').filter(
				t => t.type !== 'TSUndefinedKeyword' && t.type !== 'TSNullKeyword',
			)
			const resolved = parts
				.map(t => classify(t, scope, depth + 1))
				.filter((k): k is Kind => k !== undefined && k !== 'skip')
			if (resolved.length === 0 || resolved.length !== parts.length) return 'skip'
			if (resolved.length === 1) return resolved[0]
			if (resolved.every(k => k.type === 'select')) {
				const options = [...new Set(resolved.flatMap(k => k.options ?? []))]
				return options.length === 2 && options.every(o => typeof o === 'boolean')
					? { type: 'boolean' }
					: { type: 'select', options }
			}
			const first = resolved[0]?.type
			return resolved.every(k => k.type === first) ? { type: first ?? 'string' } : 'skip'
		}
		default:
			return 'skip'
	}
}

function inferKind(value: ControlValue | undefined): Kind | undefined {
	if (typeof value === 'string') return { type: 'string' }
	if (typeof value === 'number') return { type: 'number' }
	if (typeof value === 'boolean') return { type: 'boolean' }
	return undefined
}

function literalValue(node: AstNode | undefined): ControlValue | undefined {
	if (!node) return undefined
	switch (node.type) {
		case 'Literal': {
			const v = node['value']
			return typeof v === 'string' ||
				typeof v === 'boolean' ||
				(typeof v === 'number' && Number.isFinite(v))
				? v
				: undefined
		}
		case 'UnaryExpression': {
			const v = literalValue(child(node, 'argument'))
			return node['operator'] === '-' && typeof v === 'number' ? -v : undefined
		}
		case 'TemplateLiteral': {
			const value = children(node, 'quasis')[0]?.['value']
			const cooked =
				typeof value === 'object' && value !== null && 'cooked' in value ? value.cooked : undefined
			return children(node, 'expressions').length === 0 && typeof cooked === 'string'
				? cooked
				: undefined
		}
		case 'TSAsExpression':
		case 'TSSatisfiesExpression':
		case 'ParenthesizedExpression':
			return literalValue(child(node, 'expression'))
		default:
			return undefined
	}
}

function isAllowedAttribute(value: ControlValue | undefined): value is string {
	if (typeof value !== 'string' || !isPropName(value)) return false
	try {
		assertSafeAttribute(value)
		return true
	} catch {
		return false
	}
}

function classControls(cls: AstNode): Control[] {
	for (const member of children(child(cls, 'body'), 'body')) {
		if (member['static'] !== true || nameOf(child(member, 'key')) !== 'observedAttributes') continue
		let list = member.type === 'PropertyDefinition' ? child(member, 'value') : undefined
		if (member.type === 'MethodDefinition' && member['kind'] === 'get') {
			const ret = children(child(child(member, 'value'), 'body'), 'body').find(
				s => s.type === 'ReturnStatement',
			)
			list = child(ret, 'argument')
		}
		while (list && (list.type === 'TSAsExpression' || list.type === 'TSSatisfiesExpression'))
			list = child(list, 'expression')
		if (list?.type !== 'ArrayExpression') return []
		return children(list, 'elements')
			.map(e => literalValue(e))
			.filter(isAllowedAttribute)
			.map(name => ({ name, type: 'string', attribute: true }))
	}
	return []
}
