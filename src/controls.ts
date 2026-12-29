import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { parseAst } from 'rolldown/parseAst'
import { MAX_TEXT_BYTES, isWithin } from './paths.js'
import { assertSafeAttribute } from './renderers/wc.js'
import { isPropName } from './runtime/protocol.js'

export type ControlValue = string | number | boolean

export const MAX_CONTROL_DESCRIPTION = 300

export interface Control {
	name: string
	type: 'string' | 'number' | 'boolean' | 'select'
	default?: ControlValue
	options?: ControlValue[]
	/** Leading JSDoc summary extracted from the prop's type declaration. */
	description?: string
	/** Web Component attribute (from `observedAttributes`). */
	attribute?: true
}

export interface ResolvedImportSource {
	file: string
	source: string
}

export type ControlImportResolver = (
	specifier: string,
	fromFile: string,
) => ResolvedImportSource | null

export interface ExtractControlsOptions {
	/** Resolve relative `import` / `import type` specifiers one hop from the example file. */
	resolveImport?: ControlImportResolver
}

interface AstNode {
	type: string
	start?: number
	end?: number
	[key: string]: unknown
}

const MAX_TYPE_DEPTH = 8
const MAX_RESOLVED_IMPORTS = 16
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.mts', '.d.ts', '.jsx', '.js', '.mjs'] as const
const KNOWN_SOURCE_EXTENSIONS = new Set([
	'.ts',
	'.tsx',
	'.mts',
	'.cts',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
])
const INDEX_FILES = ['index.tsx', 'index.ts', 'index.d.ts', 'index.jsx', 'index.js'] as const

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

function langOf(filename: string): 'tsx' | 'ts' | 'jsx' | 'js' | undefined {
	if (filename.endsWith('.tsx')) return 'tsx'
	if (/\.[mc]?ts$/.test(filename)) return 'ts'
	if (filename.endsWith('.jsx')) return 'jsx'
	if (/\.[mc]?js$/.test(filename)) return 'js'
	return undefined
}

function parseModuleBody(source: string, filename: string): AstNode[] | null {
	const lang = langOf(filename)
	if (!lang) return null
	try {
		return children(asNode(parseAst(source, { lang, sourceType: 'module' }, filename)), 'body')
	} catch {
		return null
	}
}

function candidatePaths(basePath: string): string[] {
	const ext = path.extname(basePath).toLowerCase()
	if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
		const stem = basePath.slice(0, -ext.length)
		const tsExt = ext === '.mjs' ? '.mts' : ext === '.cjs' ? '.cts' : '.ts'
		return [`${stem}${tsExt}`, `${stem}.tsx`, `${stem}.d.ts`, basePath]
	}
	if (ext === '.jsx') {
		const stem = basePath.slice(0, -ext.length)
		return [`${stem}.tsx`, basePath]
	}
	if (KNOWN_SOURCE_EXTENSIONS.has(ext) || basePath.toLowerCase().endsWith('.d.ts')) {
		return [basePath]
	}
	return [
		...(ext !== '' ? [basePath] : []),
		...RESOLVE_EXTENSIONS.map(suffix => `${basePath}${suffix}`),
		...INDEX_FILES.map(indexFile => path.join(basePath, indexFile)),
	]
}

export function createProjectTypeResolver(root: string): ControlImportResolver {
	let resolvedRoot: string
	try {
		resolvedRoot = realpathSync(root)
	} catch {
		resolvedRoot = path.resolve(root)
	}
	const fileCache = new Map<string, ResolvedImportSource | null>()

	const readBounded = (candidate: string): ResolvedImportSource | null => {
		const cached = fileCache.get(candidate)
		if (cached !== undefined) return cached
		let real: string
		try {
			real = realpathSync(candidate)
		} catch {
			fileCache.set(candidate, null)
			return null
		}
		if (!isWithin(resolvedRoot, real)) {
			fileCache.set(candidate, null)
			return null
		}
		try {
			const info = statSync(real)
			if (!info.isFile() || info.size > MAX_TEXT_BYTES) {
				fileCache.set(candidate, null)
				return null
			}
			const loaded: ResolvedImportSource = { file: real, source: readFileSync(real, 'utf8') }
			fileCache.set(candidate, loaded)
			return loaded
		} catch {
			fileCache.set(candidate, null)
			return null
		}
	}

	return (specifier, fromFile) => {
		if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
		const fromDir = path.dirname(fromFile)
		const base = path.resolve(fromDir, specifier)
		for (const candidate of candidatePaths(base)) {
			const loaded = readBounded(candidate)
			if (loaded) return loaded
		}
		return null
	}
}

export function extractControls(
	source: string,
	filename: string,
	options: ExtractControlsOptions = {},
): Control[] {
	const body = parseModuleBody(source, filename)
	if (!body) return []
	const scope = new Scope(body, source, filename, options.resolveImport)
	const target = findComponent(body, scope)
	if (!target) return []
	if (target.fn.type === 'ClassDeclaration' || target.fn.type === 'ClassExpression')
		return classControls(target.fn)
	return functionControls(target.fn, target.props, scope)
}

function extractJsDocBefore(source: string, offset: number | undefined): string | undefined {
	if (typeof offset !== 'number' || offset <= 0 || offset > source.length) return undefined
	let i = offset - 1
	while (i >= 0 && /\s/.test(source[i] ?? '')) i--
	if (i < 1 || source[i] !== '/' || source[i - 1] !== '*') return undefined
	const end = i - 1
	const open = source.lastIndexOf('/**', end - 1)
	if (open === -1) return undefined
	// Reject if another block comment closed between `open` and `end`, or if it starts with `/***`.
	if (source.slice(open + 3, end).includes('*/')) return undefined
	const afterOpen = source[open + 3]
	if (afterOpen === '*') return undefined
	const raw = source.slice(open + 3, end)
	const lines = raw.split(/\r?\n/).map(line => line.replace(/^\s*\*\s?/, '').trim())
	const summaryLines: string[] = []
	for (const line of lines) {
		if (line.startsWith('@')) break
		if (line) summaryLines.push(line)
	}
	const summary = summaryLines.join(' ').replace(/\s+/g, ' ').trim()
	if (!summary) return undefined
	return summary.length <= MAX_CONTROL_DESCRIPTION
		? summary
		: `${summary.slice(0, MAX_CONTROL_DESCRIPTION - 1)}…`
}

interface ResolvedType {
	decl: AstNode
	scope: Scope
}

class Scope {
	private readonly values = new Map<string, { fn: AstNode; props?: AstNode }>()
	private readonly types = new Map<string, AstNode>()
	private readonly exportedTypes = new Map<string, string>()
	private readonly imports = new Map<string, { specifier: string; imported: string }>()
	private readonly importedScopes = new Map<string, Scope | null>()
	private resolvedImportsCount = 0

	constructor(
		body: AstNode[],
		readonly source: string,
		private readonly filename: string,
		private readonly resolveImport?: ControlImportResolver,
	) {
		for (const statement of body) {
			if (statement.type === 'ImportDeclaration') {
				this.addImport(statement)
				continue
			}
			if (statement.type === 'ExportNamedDeclaration') {
				const decl = child(statement, 'declaration')
				if (decl) {
					this.add(decl, true)
				} else if (!child(statement, 'source')) {
					for (const spec of children(statement, 'specifiers')) {
						const local = nameOf(child(spec, 'local'))
						const exported = nameOf(child(spec, 'exported'))
						if (local && exported) this.exportedTypes.set(exported, local)
					}
				}
				continue
			}
			const decl = statement.type.startsWith('Export')
				? (child(statement, 'declaration') ?? statement)
				: statement
			this.add(decl, false)
		}
	}

	private addImport(statement: AstNode): void {
		const specifier = nameOf(child(statement, 'source'))
		if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../'))) return
		for (const spec of children(statement, 'specifiers')) {
			if (spec.type !== 'ImportSpecifier') continue
			const imported = nameOf(child(spec, 'imported'))
			const local = nameOf(child(spec, 'local'))
			if (imported && local) this.imports.set(local, { specifier, imported })
		}
	}

	private add(decl: AstNode, exported: boolean): void {
		const id = nameOf(child(decl, 'id'))
		if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && id)
			this.values.set(id, { fn: decl })
		if ((decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration') && id) {
			this.types.set(id, decl)
			if (exported) this.exportedTypes.set(id, id)
		}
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

	exportedType(name: string): AstNode | undefined {
		const local = this.exportedTypes.get(name)
		return local ? this.types.get(local) : undefined
	}

	type(name: string): ResolvedType | undefined {
		const local = this.types.get(name)
		if (local) return { decl: local, scope: this }
		if (!this.resolveImport) return undefined
		const imported = this.imports.get(name)
		if (!imported) return undefined
		let targetScope = this.importedScopes.get(imported.specifier)
		if (targetScope === undefined) {
			if (this.resolvedImportsCount >= MAX_RESOLVED_IMPORTS) {
				this.importedScopes.set(imported.specifier, null)
				return undefined
			}
			this.resolvedImportsCount++
			const loaded = this.resolveImport(imported.specifier, this.filename)
			const parsed = loaded ? parseModuleBody(loaded.source, loaded.file) : null
			// One-hop only: child Scope receives no resolveImport callback.
			targetScope = loaded && parsed ? new Scope(parsed, loaded.source, loaded.file) : null
			this.importedScopes.set(imported.specifier, targetScope)
		}
		if (!targetScope) return undefined
		const decl = targetScope.exportedType(imported.imported)
		return decl ? { decl, scope: targetScope } : undefined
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

interface ScopedType {
	type: AstNode
	scope: Scope
}

interface MemberInfo {
	parts: ScopedType[]
	description?: string
}

function functionControls(fn: AstNode, props: AstNode | undefined, scope: Scope): Control[] {
	let param = children(fn, 'params')[0]
	if (param?.type === 'AssignmentPattern') param = child(param, 'left')
	if (!param) return []
	const annotation = child(child(param, 'typeAnnotation'), 'typeAnnotation') ?? props
	if (param.type === 'ObjectPattern') return objectPatternControls(param, annotation, scope)
	if (param.type === 'Identifier' && annotation) {
		const controls: Control[] = []
		for (const [name, member] of typeMembers(annotation, scope, 0)) {
			const kind = classifyParts(member.parts, 0)
			if (isPropName(name) && kind && kind !== 'skip' && kind !== 'unresolved') {
				controls.push({
					name,
					...kind,
					...(member.description ? { description: member.description } : {}),
				})
			}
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
		const member = members.get(name)
		const castType =
			defaultExpr?.type === 'TSAsExpression' ? child(defaultExpr, 'typeAnnotation') : undefined
		const declared = member ? classifyParts(member.parts, 0) : classify(castType, scope, 0)
		if (declared === 'skip') continue
		const kind = declared && declared !== 'unresolved' ? declared : inferKind(defaultValue)
		if (!kind) continue
		controls.push({
			name,
			...kind,
			...(defaultValue === undefined ? {} : { default: defaultValue }),
			...(member?.description ? { description: member.description } : {}),
		})
	}
	return controls
}

function typeMembers(
	type: AstNode | undefined,
	scope: Scope,
	depth: number,
): Map<string, MemberInfo> {
	const members = new Map<string, MemberInfo>()
	if (!type || depth > MAX_TYPE_DEPTH) return members
	const fromList = (list: AstNode[], listScope: Scope) => {
		for (const m of list) {
			const name = nameOf(child(m, 'key'))
			const t = child(child(m, 'typeAnnotation'), 'typeAnnotation')
			if (m.type === 'TSPropertySignature' && name && t) {
				const description = extractJsDocBefore(listScope.source, m.start)
				members.set(name, {
					parts: [{ type: t, scope: listScope }],
					...(description ? { description } : {}),
				})
			}
		}
	}
	if (type.type === 'TSTypeLiteral') fromList(children(type, 'members'), scope)
	else if (type.type === 'TSParenthesizedType')
		return typeMembers(child(type, 'typeAnnotation'), scope, depth + 1)
	else if (type.type === 'TSIntersectionType') {
		for (const t of children(type, 'types')) {
			for (const [key, value] of typeMembers(t, scope, depth + 1)) {
				const previous = members.get(key)
				if (!previous) {
					members.set(key, value)
				} else {
					const description = value.description ?? previous.description
					members.set(key, {
						parts: [...previous.parts, ...value.parts],
						...(description ? { description } : {}),
					})
				}
			}
		}
	} else if (type.type === 'TSTypeReference') {
		const name = nameOf(child(type, 'typeName')) ?? ''
		const resolved = scope.type(name)
		if (!resolved && (name === 'Pick' || name === 'Omit')) {
			const [base, keys] = children(child(type, 'typeArguments'), 'params')
			const selected = classify(keys, scope, depth + 1)
			if (!selected || selected === 'skip' || selected === 'unresolved' || !selected.options)
				return members
			for (const [key, value] of typeMembers(base, scope, depth + 1)) {
				if (selected.options.includes(key) === (name === 'Pick')) members.set(key, value)
			}
			return members
		}
		if (resolved?.decl.type === 'TSInterfaceDeclaration') {
			for (const ext of children(resolved.decl, 'extends')) {
				for (const [k, v] of typeMembers(
					{
						type: 'TSTypeReference',
						typeName: child(ext, 'expression'),
						typeArguments: child(ext, 'typeArguments'),
					},
					resolved.scope,
					depth + 1,
				))
					members.set(k, v)
			}
			fromList(children(child(resolved.decl, 'body'), 'body'), resolved.scope)
		} else if (resolved?.decl.type === 'TSTypeAliasDeclaration') {
			for (const [k, v] of typeMembers(
				child(resolved.decl, 'typeAnnotation'),
				resolved.scope,
				depth + 1,
			))
				members.set(k, v)
		}
	}
	return members
}

type Kind = Pick<Control, 'type' | 'options'>
type Classification = Kind | 'skip' | 'unresolved' | undefined

function intersectKinds(kinds: readonly Kind[]): Kind | 'skip' | undefined {
	let result: Kind | undefined
	for (const kind of kinds) {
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

function classifyParts(parts: readonly ScopedType[], depth: number): Classification {
	const resolved: Kind[] = []
	let sawUnresolved = false
	for (const part of parts) {
		const kind = classify(part.type, part.scope, depth)
		if (kind === 'skip') return 'skip'
		if (kind === 'unresolved') {
			sawUnresolved = true
			continue
		}
		if (kind) resolved.push(kind)
	}
	if (resolved.length === 0) return sawUnresolved ? 'unresolved' : undefined
	return intersectKinds(resolved)
}

function classify(type: AstNode | undefined, scope: Scope, depth: number): Classification {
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
			const resolved = scope.type(nameOf(child(type, 'typeName')) ?? '')
			if (!resolved) return 'unresolved'
			return resolved.decl.type === 'TSTypeAliasDeclaration'
				? classify(child(resolved.decl, 'typeAnnotation'), resolved.scope, depth + 1)
				: 'skip'
		}
		case 'TSIntersectionType': {
			const kinds: Kind[] = []
			let sawUnresolved = false
			for (const part of children(type, 'types')) {
				const kind = classify(part, scope, depth + 1)
				if (!kind || kind === 'skip') return 'skip'
				if (kind === 'unresolved') {
					sawUnresolved = true
					continue
				}
				kinds.push(kind)
			}
			if (kinds.length === 0) return sawUnresolved ? 'unresolved' : 'skip'
			return intersectKinds(kinds)
		}
		case 'TSUnionType': {
			const parts = children(type, 'types').filter(
				t => t.type !== 'TSUndefinedKeyword' && t.type !== 'TSNullKeyword',
			)
			if (parts.length === 0) return 'skip'
			const resolved: Kind[] = []
			let sawUnresolved = false
			for (const part of parts) {
				const kind = classify(part, scope, depth + 1)
				if (kind === 'unresolved') {
					sawUnresolved = true
					continue
				}
				if (!kind || kind === 'skip') return 'skip'
				resolved.push(kind)
			}
			if (sawUnresolved) return 'unresolved'
			if (resolved.length === 0) return 'skip'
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
