import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
	type ImportKind,
	type OutputBundle,
	type OutputChunk,
	type Plugin,
	type PluginContext,
	rolldown,
} from 'rolldown'
import { parseAst } from 'rolldown/parseAst'
import type { ResolvedConfig } from './config.js'
import { type Control, createProjectTypeResolver, extractControls } from './controls.js'
import { GlimpseError } from './errors.js'
import {
	type GuardedRead,
	MAX_ASSET_BYTES,
	MAX_TEXT_BYTES,
	guardedReader,
	isWithin,
	ownModule,
	readRegularFile,
	renameWithRetry,
	toPosix,
} from './paths.js'
import { boundControls } from './runtime/protocol.js'

export interface Unit {
	key: string
	name: string
	imports: string[]
	reexport?: string
	example?: { renderer: string; rendererId?: string; module: string }
}

export interface A11yBundle {
	entry: string
	hash: string
	map?: string
}

export interface DevExternal {
	entry: string
	format: 'es' | 'cjs'
}

export type DevExternals = ReadonlyMap<string, DevExternal>

export interface PlaygroundVariantRecord {
	renderer: string
	imports: Record<string, string>
}

export interface UnitOutput {
	entry: string
	css: string | null
	files: string[]
	chunks: string[]
	graph: string[]
	virtual: Record<string, string>
	transformed: Record<string, string>
	cssHash: string
	externals?: Record<string, DevExternal>
	playground?: PlaygroundVariantRecord
}

export interface BundleResult {
	outputs: Map<string, UnitOutput>
	consumed: Map<string, string>
	guarded: Set<string>
}

export const INTERNAL_PREFIX = '\0glimpse-internal:'
const ENTRY_PREFIX = `${INTERNAL_PREFIX}entry:`
const PLAYGROUND_SHIM_PREFIX = `${INTERNAL_PREFIX}pg-shim:`
const PREVIEW_MODULE_ID = 'glimpse:preview'
const EMPTY_PREVIEW_ID = `${INTERNAL_PREFIX}empty-preview`
const ASSET_RE = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i
const EPHEMERAL_CODE_RE = /\.[mc]?[jt]sx?$/i
const MAX_EPHEMERAL_BUILD_BYTES = 16 * 1024 * 1024
const MAX_PLAYGROUND_ASSET_INLINE_BYTES = 256 * 1024
const MAX_GRAPH = 100_000
const MAX_CSS_IMPORT_DEPTH = 16
const RENDERERS_DIR = path.dirname(ownModule('renderers/react'))
const RUNTIME_DIR = path.dirname(ownModule('runtime/main'))
const VALID_JS_IDENT_RE = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u
const RESERVED_JS_WORDS = new Set([
	'break',
	'case',
	'catch',
	'class',
	'const',
	'continue',
	'debugger',
	'default',
	'delete',
	'do',
	'else',
	'enum',
	'export',
	'extends',
	'false',
	'finally',
	'for',
	'function',
	'if',
	'import',
	'in',
	'instanceof',
	'new',
	'null',
	'return',
	'super',
	'switch',
	'this',
	'throw',
	'true',
	'try',
	'typeof',
	'var',
	'void',
	'while',
	'with',
	'yield',
	'let',
	'static',
	'implements',
	'interface',
	'package',
	'private',
	'protected',
	'public',
	'await',
])
const REACT_STANDARD_EXPORTS = [
	'Children',
	'Component',
	'Fragment',
	'Profiler',
	'PureComponent',
	'StrictMode',
	'Suspense',
	'act',
	'cache',
	'cloneElement',
	'createContext',
	'createElement',
	'createFactory',
	'createRef',
	'forwardRef',
	'isValidElement',
	'lazy',
	'memo',
	'startTransition',
	'use',
	'useActionState',
	'useCallback',
	'useContext',
	'useDebugValue',
	'useDeferredValue',
	'useEffect',
	'useId',
	'useImperativeHandle',
	'useInsertionEffect',
	'useLayoutEffect',
	'useMemo',
	'useOptimistic',
	'useReducer',
	'useRef',
	'useState',
	'useSyncExternalStore',
	'useTransition',
	'version',
] as const
const CORE_DEV_EXTERNALS = new Set([
	'react',
	'react/jsx-runtime',
	'react/jsx-dev-runtime',
	'react-dom',
	'react-dom/client',
	'vue',
	'@emotion/react',
	'@emotion/cache',
	'@emotion/styled',
	'@emotion/css',
])

const ASSET_MIME: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.svg': 'image/svg+xml',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.eot': 'application/vnd.ms-fontobject',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
}

interface PlaygroundImportSpec {
	specifier: string
	hasDefault: boolean
	hasNamespace: boolean
	names: Set<string>
	isCore: boolean
}

function isValidExportIdent(name: string): boolean {
	return VALID_JS_IDENT_RE.test(name) && !RESERVED_JS_WORDS.has(name)
}

function parseLangForFile(file: string): 'tsx' | 'ts' | 'jsx' | 'js' | undefined {
	const lower = file.toLowerCase()
	if (lower.endsWith('.tsx')) return 'tsx'
	if (/\.[mc]?ts$/.test(lower)) return 'ts'
	if (lower.endsWith('.jsx')) return 'jsx'
	if (/\.[mc]?js$/.test(lower)) return 'js'
	return undefined
}

function isAstObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && 'type' in value
}

function astName(node: unknown): string | undefined {
	if (!isAstObject(node)) return undefined
	if (node['type'] === 'Identifier' && typeof node['name'] === 'string') return node['name']
	if (node['type'] === 'Literal' && typeof node['value'] === 'string') return node['value']
	return undefined
}

function addImportSpec(
	map: Map<string, PlaygroundImportSpec>,
	specifier: string,
	patch: {
		hasDefault?: boolean
		hasNamespace?: boolean
		names?: Iterable<string>
		isCore?: boolean
	},
): void {
	let entry = map.get(specifier)
	if (!entry) {
		entry = {
			specifier,
			hasDefault: false,
			hasNamespace: false,
			names: new Set(),
			isCore: CORE_DEV_EXTERNALS.has(specifier),
		}
		map.set(specifier, entry)
	}
	if (patch.hasDefault) entry.hasDefault = true
	if (patch.hasNamespace) entry.hasNamespace = true
	if (patch.isCore) entry.isCore = true
	if (patch.names) {
		for (const name of patch.names) entry.names.add(name)
	}
}

function extractExampleDirectImports(
	source: string,
	file: string,
	rendererId: string | undefined,
): Map<string, PlaygroundImportSpec> {
	const specs = new Map<string, PlaygroundImportSpec>()
	if (rendererId === 'react') {
		addImportSpec(specs, 'react', {
			hasDefault: true,
			names: REACT_STANDARD_EXPORTS,
			isCore: true,
		})
		addImportSpec(specs, 'react/jsx-runtime', {
			hasDefault: true,
			names: ['Fragment', 'jsx', 'jsxs'],
			isCore: true,
		})
	} else if (rendererId === 'vue') {
		addImportSpec(specs, 'vue', { hasDefault: true, hasNamespace: true, isCore: true })
	}

	const lang = parseLangForFile(file)
	if (!lang) return specs
	let body: unknown[]
	try {
		const ast: unknown = parseAst(source, { lang, sourceType: 'module' }, file)
		body = isAstObject(ast) && Array.isArray(ast['body']) ? ast['body'] : []
	} catch {
		return specs
	}

	for (const stmt of body) {
		if (!isAstObject(stmt)) continue
		const srcNode = stmt['source']
		const specifier =
			isAstObject(srcNode) && typeof srcNode['value'] === 'string' ? srcNode['value'] : null
		if (!specifier) continue
		if (isPlainCss(cleanId(specifier))) continue
		if (stmt['type'] === 'ImportDeclaration') {
			if (stmt['importKind'] === 'type') continue
			const rawSpecifiers = Array.isArray(stmt['specifiers']) ? stmt['specifiers'] : []
			if (rawSpecifiers.length === 0) {
				addImportSpec(specs, specifier, {})
				continue
			}
			let hasDefault = false
			let hasNamespace = false
			const names: string[] = []
			for (const sp of rawSpecifiers) {
				if (!isAstObject(sp) || sp['importKind'] === 'type') continue
				if (sp['type'] === 'ImportDefaultSpecifier') hasDefault = true
				else if (sp['type'] === 'ImportNamespaceSpecifier') hasNamespace = true
				else if (sp['type'] === 'ImportSpecifier') {
					const imported = astName(sp['imported'])
					if (imported) names.push(imported)
				}
			}
			if (hasDefault || hasNamespace || names.length > 0) {
				addImportSpec(specs, specifier, { hasDefault, hasNamespace, names })
			}
		} else if (stmt['type'] === 'ExportNamedDeclaration') {
			if (stmt['exportKind'] === 'type') continue
			const rawSpecifiers = Array.isArray(stmt['specifiers']) ? stmt['specifiers'] : []
			let hasDefault = false
			const names: string[] = []
			for (const sp of rawSpecifiers) {
				if (!isAstObject(sp) || sp['exportKind'] === 'type') continue
				const local = astName(sp['local'])
				if (local === 'default') hasDefault = true
				else if (local) names.push(local)
			}
			if (hasDefault || names.length > 0) {
				addImportSpec(specs, specifier, { hasDefault, names })
			}
		} else if (stmt['type'] === 'ExportAllDeclaration') {
			if (stmt['exportKind'] === 'type') continue
			addImportSpec(specs, specifier, { hasNamespace: true })
		}
	}
	return specs
}

const cleanId = (id: string) => id.replace(/[?#].*$/, '')
const isPlainCss = (file: string) => file.endsWith('.css') && !file.endsWith('.module.css')
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const isLocal = (url: string) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(url)
const isBareSpecifier = (source: string) =>
	!source.startsWith('.') && !path.isAbsolute(source) && !source.startsWith('\0')

function shouldIgnoreRolldownLog(log: { code?: string; message?: string }): boolean {
	if (log.code === 'EMPTY_IMPORT_META' || log.code === 'EMPTY_CHUNK') return true
	if (log.code === 'MODULE_LEVEL_DIRECTIVE' && log.message?.includes('"use client"')) return true
	return false
}

function isExternalizableCodeId(id: string): boolean {
	if (id.startsWith('\0')) return false
	const file = cleanId(id)
	if (file !== id) return false
	if (
		file.endsWith('.css') ||
		/\.html?$/i.test(file) ||
		file.endsWith('.json') ||
		ASSET_RE.test(file)
	) {
		return false
	}
	return EPHEMERAL_CODE_RE.test(file)
}

function hasHiddenProjectSegment(file: string, root: string): boolean {
	const rel = toPosix(path.relative(root, file))
	const segments = rel.split('/')
	for (const seg of segments) {
		if (seg === 'node_modules') return false
		if (seg.startsWith('.') && seg !== '.' && seg !== '..') return true
	}
	return false
}

function isInsideNodeModules(file: string): boolean {
	return toPosix(file).split('/').includes('node_modules')
}

function isAllowedEphemeralImport(file: string, root: string): boolean {
	if (hasHiddenProjectSegment(file, root)) return false
	if (isInsideNodeModules(file)) {
		return (
			EPHEMERAL_CODE_RE.test(file) ||
			file.endsWith('.css') ||
			file.endsWith('.json') ||
			/\.html?$/i.test(file) ||
			ASSET_RE.test(file)
		)
	}
	return (
		EPHEMERAL_CODE_RE.test(file) ||
		file.endsWith('.css') ||
		/\.html?$/i.test(file) ||
		ASSET_RE.test(file)
	)
}

type Reader = GuardedRead

export async function bundleUnits(
	units: Unit[],
	config: ResolvedConfig,
	dev: boolean,
	writeDir: string,
): Promise<BundleResult> {
	const byEntry = new Map(units.map(u => [ENTRY_PREFIX + u.key, u]))
	const assetRefs = new Map<string, string>()
	const outputs = new Map<string, UnitOutput>()
	const consumed = new Map<string, string>()
	const guardedFiles = new Set<string>()
	const guarded = guardedReader(config.root)
	const read: Reader = async (file, maxBytes) => {
		const data = await guarded(file, maxBytes)
		guardedFiles.add(file)
		if (data && !consumed.has(file)) consumed.set(file, sha256(data))
		return data
	}
	const mustRead = async (file: string, maxBytes: number) => {
		const data = await read(file, maxBytes)
		if (!data) throw new GlimpseError(`Cannot read ${toPosix(path.relative(config.root, file))}`)
		return data
	}

	const css = new CssProcessor(config, read)

	// Snapshot bytes before any loader runs so mid-build edits force a rebuild.
	const sourceHash: Plugin = {
		name: 'glimpse:source-hash',
		load: {
			order: 'pre',
			async handler(id) {
				const file = cleanId(id)
				if (!id.startsWith('\0') && !consumed.has(file)) {
					const data = await readRegularFile(file)
					if (data && !consumed.has(file)) consumed.set(file, sha256(data))
				}
				return null
			},
		},
	}

	const emittedExternals = new Map<string, string>()
	const resolvingExternals = new Set<string>()
	const emitExternalChunk = (ctx: PluginContext, id: string) => {
		if (!dev || emittedExternals.has(id) || !isExternalizableCodeId(id)) return
		emittedExternals.set(id, ctx.emitFile({ type: 'chunk', id, preserveSignature: 'strict' }))
	}

	const staticRendererRefs = new Map<string, string>()
	const unitRendererIds = new Map<string, string>()
	const unitImportTargets = new Map<string, Map<string, string>>()
	const playgroundShims = new Map<string, { resolvedId: string; spec: PlaygroundImportSpec }>()
	const shimRefsByResolvedId = new Map<string, string>()

	const preScannedImports = new Map<string, Map<string, PlaygroundImportSpec>>()
	if (!dev) {
		await Promise.all(
			units.map(async unit => {
				if (!unit.example) return
				const data = await read(unit.example.module, MAX_TEXT_BYTES)
				const source = data ? data.toString('utf8') : ''
				preScannedImports.set(
					unit.key,
					extractExampleDirectImports(source, unit.example.module, unit.example.rendererId),
				)
			}),
		)
	}

	const plugin: Plugin = {
		name: 'glimpse',
		async buildStart() {
			const seenRenderers = new Set<string>()
			for (const unit of units) {
				const renderer = unit.example?.renderer
				if (!renderer) continue
				if (dev) {
					if (seenRenderers.has(renderer)) continue
					seenRenderers.add(renderer)
					const resolved = await this.resolve(renderer, path.join(config.root, 'index.js'))
					if (resolved && !resolved.external) emitExternalChunk(this, resolved.id)
				} else {
					const resolved = await this.resolve(renderer, path.join(config.root, 'index.js'))
					if (resolved && !resolved.external) {
						unitRendererIds.set(unit.key, resolved.id)
						if (!staticRendererRefs.has(resolved.id)) {
							const stem = path
								.basename(cleanId(resolved.id), path.extname(cleanId(resolved.id)))
								.replace(/[^A-Za-z0-9_-]+/g, '-')
							staticRendererRefs.set(
								resolved.id,
								this.emitFile({
									type: 'chunk',
									id: resolved.id,
									name: `pg-renderer-${stem || 'mod'}`,
									preserveSignature: 'strict',
								}),
							)
						}
					}
				}
			}
			if (dev) return

			const mergedByResolvedId = new Map<string, PlaygroundImportSpec>()
			for (const unit of units) {
				if (!unit.example) continue
				const scanned = preScannedImports.get(unit.key)
				if (!scanned || scanned.size === 0) continue
				const targets = new Map<string, string>()
				unitImportTargets.set(unit.key, targets)
				for (const [specifier, spec] of scanned) {
					let resolved = await this.resolve(specifier, unit.example.module)
					if (!resolved && spec.isCore) {
						resolved = await this.resolve(specifier, path.join(config.root, 'index.js'))
					}
					if (!resolved || resolved.external || resolved.id.startsWith('\0')) continue
					const targetFile = cleanId(resolved.id)
					if (isPlainCss(targetFile)) continue
					if (
						isWithin(config.root, targetFile) &&
						!isAllowedEphemeralImport(targetFile, config.root)
					) {
						continue
					}
					targets.set(specifier, resolved.id)
					const existing = mergedByResolvedId.get(resolved.id)
					if (!existing) {
						mergedByResolvedId.set(resolved.id, {
							specifier,
							hasDefault: spec.hasDefault,
							hasNamespace: spec.hasNamespace,
							names: new Set(spec.names),
							isCore: spec.isCore,
						})
					} else {
						if (spec.hasDefault) existing.hasDefault = true
						if (spec.hasNamespace) existing.hasNamespace = true
						if (spec.isCore) existing.isCore = true
						for (const name of spec.names) existing.names.add(name)
					}
				}
			}

			for (const [resolvedId, spec] of mergedByResolvedId) {
				const hash = sha256(resolvedId).slice(0, 10)
				const shimId = `${PLAYGROUND_SHIM_PREFIX}${hash}`
				playgroundShims.set(shimId, { resolvedId, spec })
				const ref = this.emitFile({
					type: 'chunk',
					id: shimId,
					name: `pg-shim-${hash}`,
					preserveSignature: 'strict',
				})
				shimRefsByResolvedId.set(resolvedId, ref)
			}
		},
		async resolveId(source, importer, extra) {
			if (byEntry.has(source) || playgroundShims.has(source)) return source
			if (source === PREVIEW_MODULE_ID) return config.preview ?? EMPTY_PREVIEW_ID
			if (!importer || !isBareSpecifier(source)) return null
			const importerFile = cleanId(importer)
			const importerDir = path.dirname(importerFile)
			if (importerDir === RENDERERS_DIR || importerDir === RUNTIME_DIR) {
				const key = `${source}\0${importerFile}\0${extra.kind}`
				if (resolvingExternals.has(key)) return null
				resolvingExternals.add(key)
				let resolved: Awaited<ReturnType<PluginContext['resolve']>>
				try {
					resolved = await this.resolve(source, path.join(config.root, 'index.js'), {
						skipSelf: true,
						kind: extra.kind,
					})
				} finally {
					resolvingExternals.delete(key)
				}
				if (!resolved)
					this.error(
						`Cannot resolve "${source}" from ${config.root} — install it to render these examples`,
					)
				if (dev && !resolved.external) emitExternalChunk(this, resolved.id)
				return resolved
			}
			if (dev && CORE_DEV_EXTERNALS.has(source)) {
				const key = `${source}\0${importerFile}\0${extra.kind}`
				if (resolvingExternals.has(key)) return null
				resolvingExternals.add(key)
				try {
					const resolved = await this.resolve(source, importer, {
						skipSelf: true,
						kind: extra.kind,
					})
					if (resolved && !resolved.external) emitExternalChunk(this, resolved.id)
					return resolved
				} finally {
					resolvingExternals.delete(key)
				}
			}
			return null
		},
		async load(id) {
			if (id === EMPTY_PREVIEW_ID)
				return { code: 'export {}', moduleType: 'js', moduleSideEffects: false }
			const unit = byEntry.get(id)
			if (unit) return entryCode(unit)
			const shim = playgroundShims.get(id)
			if (shim) {
				const { resolvedId, spec } = shim
				const targetFile = cleanId(resolvedId)
				if (ASSET_RE.test(targetFile)) {
					const bytes = await mustRead(targetFile, MAX_ASSET_BYTES)
					if (bytes.byteLength <= MAX_PLAYGROUND_ASSET_INLINE_BYTES) {
						const mime =
							ASSET_MIME[path.extname(targetFile).toLowerCase()] ?? 'application/octet-stream'
						const dataUri = `data:${mime};base64,${bytes.toString('base64')}`
						return { code: `export default ${JSON.stringify(dataUri)}\n`, moduleType: 'js' }
					}
					return { code: 'export default ""\n', moduleType: 'js' }
				}
				if (/\.html?$/i.test(targetFile) || targetFile.endsWith('.json')) {
					return {
						code: `export { default } from ${JSON.stringify(resolvedId)}\n`,
						moduleType: 'js',
					}
				}
				const info = await this.load({ id: resolvedId })
				const validNames = [...spec.names].filter(isValidExportIdent).toSorted()
				if (info.inputFormat === 'cjs') {
					const lines = [
						`import * as __ns from ${JSON.stringify(resolvedId)}`,
						"const __m = __ns.default !== undefined && __ns.default !== null && (typeof __ns.default === 'object' || typeof __ns.default === 'function') ? __ns.default : __ns",
						'export default __m',
						...validNames.map(name => `export const ${name} = __m[${JSON.stringify(name)}]`),
					]
					return { code: `${lines.join('\n')}\n`, moduleType: 'js' }
				}
				const lines: string[] = []
				const canUseStar =
					(spec.hasNamespace || spec.isCore) &&
					!hasStarReexportFromNonEs(modId => this.getModuleInfo(modId), resolvedId)
				if (canUseStar) {
					lines.push(`export * from ${JSON.stringify(resolvedId)}`)
					if (info.exports.includes('default')) {
						lines.push(`export { default } from ${JSON.stringify(resolvedId)}`)
					}
				} else {
					const reexports: string[] = []
					if (spec.hasDefault && info.exports.includes('default')) reexports.push('default')
					for (const name of validNames) reexports.push(name)
					if (reexports.length > 0) {
						lines.push(`export { ${reexports.join(', ')} } from ${JSON.stringify(resolvedId)}`)
					} else {
						lines.push(`import ${JSON.stringify(resolvedId)}`, 'export {}')
					}
				}
				return { code: `${lines.join('\n')}\n`, moduleType: 'js' }
			}
			const file = cleanId(id)
			if (file.endsWith('.css')) return css.load(file)
			if (/\.html?$/.test(file)) {
				const html = (await mustRead(file, MAX_TEXT_BYTES)).toString('utf8')
				return { code: `export default ${JSON.stringify(html)}`, moduleType: 'js' }
			}
			if (ASSET_RE.test(file)) {
				const source = await mustRead(file, MAX_ASSET_BYTES)
				const ref = this.emitFile({ type: 'asset', name: path.basename(file), source })
				assetRefs.set(file, ref)
				return { code: `export default import.meta.ROLLUP_FILE_URL_${ref}`, moduleType: 'js' }
			}
			return null
		},
		async generateBundle(_options, bundle) {
			const entryChunkByFacade = new Map<string, OutputChunk>()
			for (const item of Object.values(bundle)) {
				if (item.type === 'chunk' && item.isEntry && item.facadeModuleId) {
					entryChunkByFacade.set(item.facadeModuleId, item)
				}
			}
			const moduleInfoCache = new Map<string, ReturnType<PluginContext['getModuleInfo']>>()
			const getInfo = (id: string) => {
				if (!moduleInfoCache.has(id)) moduleInfoCache.set(id, this.getModuleInfo(id))
				return moduleInfoCache.get(id) ?? null
			}
			const reversedDepsCache = new Map<string, string[]>()
			const transformedHashCache = new Map<string, string>()
			const virtualCodeCache = new Map<string, string>()
			const starCjsCache = new Map<string, boolean>()
			const cssGraphCache = new Map<string, boolean>()
			const isUnsafeEsStar = (id: string): boolean => {
				let cached = starCjsCache.get(id)
				if (cached === undefined) {
					cached = hasStarReexportFromNonEs(getInfo, id)
					starCjsCache.set(id, cached)
				}
				return cached
			}
			const importsCss = (id: string): boolean => {
				let cached = cssGraphCache.get(id)
				if (cached === undefined) {
					cached = hasTransitiveCss(getInfo, id, css.modules)
					cssGraphCache.set(id, cached)
				}
				return cached
			}
			const transformedHashOf = (id: string): string => {
				let hash = transformedHashCache.get(id)
				if (hash === undefined) {
					const code = getInfo(id)?.code ?? ''
					if (id.startsWith('\0')) virtualCodeCache.set(id, code)
					hash = sha256(code)
					transformedHashCache.set(id, hash)
				}
				return hash
			}
			for (const [entryId, unit] of byEntry) {
				const graph = walkGraph(getInfo, entryId, reversedDepsCache)
				const files = new Set<string>()
				const entry = entryChunkByFacade.get(entryId)
				if (!entry) throw new GlimpseError(`Rolldown produced no entry chunk for ${unit.key}`)
				collectChunks(entry, bundle, files)
				const entryChunks = [...files]
					.filter(f => f !== entry.fileName && f.endsWith('.js'))
					.toSorted()
				const unitExternals: Record<string, DevExternal> = {}
				if (dev && emittedExternals.size > 0) {
					for (const id of graph) {
						const ref = emittedExternals.get(id)
						if (!ref) continue
						const format = getInfo(id)?.inputFormat
						if (format !== 'es' && format !== 'cjs') continue
						if (format === 'es' && isUnsafeEsStar(id)) continue
						if (importsCss(id)) continue
						const fileName = this.getFileName(ref)
						const extChunk = bundle[fileName]
						if (extChunk?.type !== 'chunk') continue
						collectChunks(extChunk, bundle, files)
						unitExternals[id] = { entry: fileName, format }
					}
				}
				let playground: PlaygroundVariantRecord | undefined
				if (!dev && unit.example) {
					const rendererId = unitRendererIds.get(unit.key)
					const rendererRef = rendererId ? staticRendererRefs.get(rendererId) : undefined
					if (rendererRef) {
						const rendererFile = this.getFileName(rendererRef)
						const rendererChunk = bundle[rendererFile]
						if (rendererChunk?.type === 'chunk') {
							collectChunks(rendererChunk, bundle, files)
							const imports: Record<string, string> = {}
							const targets = unitImportTargets.get(unit.key)
							if (targets) {
								for (const [specifier, resolvedId] of targets) {
									const shimRef = shimRefsByResolvedId.get(resolvedId)
									if (!shimRef) continue
									const shimFile = this.getFileName(shimRef)
									const shimChunk = bundle[shimFile]
									if (shimChunk?.type !== 'chunk') continue
									collectChunks(shimChunk, bundle, files)
									imports[specifier] = shimFile
								}
							}
							playground = { renderer: rendererFile, imports }
						}
					}
				}
				const deps: string[] = []
				let sheet = ''
				for (const id of graph) {
					const file = cleanId(id)
					const ref = assetRefs.get(file)
					if (ref) files.add(this.getFileName(ref))
					if (css.modules.has(file)) {
						sheet += (await css.process(this, file, deps, files)) ?? ''
					}
				}
				let cssFile: string | null = null
				if (sheet !== '') {
					cssFile = this.getFileName(
						this.emitFile({ type: 'asset', name: `${unit.name}.css`, source: sheet }),
					)
					files.add(cssFile)
				}
				const virtual: Record<string, string> = {}
				const transformed: Record<string, string> = {}
				for (const id of graph) {
					if (byEntry.has(id)) continue
					transformed[id] = transformedHashOf(id)
					if (id.startsWith('\0')) virtual[id] = virtualCodeCache.get(id) ?? ''
				}
				outputs.set(unit.key, {
					entry: entry.fileName,
					css: cssFile,
					files: [...files].toSorted(),
					chunks: entryChunks,
					graph: [...graph, ...deps],
					virtual,
					transformed,
					cssHash: sha256(sheet),
					...(Object.keys(unitExternals).length > 0 ? { externals: unitExternals } : {}),
					...(playground ? { playground } : {}),
				})
			}
		},
	}

	if (config.preview) {
		await mustRead(config.preview, MAX_TEXT_BYTES)
	}

	const bundle = await rolldown({
		input: Object.fromEntries(units.map(u => [u.name, ENTRY_PREFIX + u.key])),
		cwd: config.root,
		platform: 'browser',
		logLevel: 'warn',
		onLog(level, log, defaultHandler) {
			if (shouldIgnoreRolldownLog(log)) return
			defaultHandler(level, log)
		},
		resolve: { extensionAlias: { '.js': ['.js', '.ts', '.tsx'] } },
		transform: {
			jsx: 'react-jsx',
			define: { 'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production') },
		},
		plugins: [sourceHash, plugin, ...config.plugins],
	})
	try {
		const { output } = await bundle.generate({
			format: 'esm',
			minify: !dev,
			sourcemap: dev,
			entryFileNames: 'chunks/[name]-[hash].js',
			chunkFileNames: 'chunks/[name]-[hash].js',
			assetFileNames: 'assets/[name]-[hash][extname]',
			...(dev
				? {}
				: {
						codeSplitting: {
							groups: [
								{
									name: 'vendor-react',
									test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
									priority: 20,
								},
								{
									name: 'vendor-common',
									test(id) {
										const file = cleanId(id)
										return (
											/[\\/]node_modules[\\/]/.test(file) &&
											!isWithin(RENDERERS_DIR, file) &&
											!isWithin(RUNTIME_DIR, file)
										)
									},
									minShareCount: Math.max(4, Math.ceil(units.length * 0.75)),
									priority: 15,
								},
							],
						},
					}),
		})
		await Promise.all(
			output.map(async file => {
				const target = path.join(writeDir, file.fileName)
				await mkdir(path.dirname(target), { recursive: true })
				await writeFile(target, file.type === 'chunk' ? file.code : file.source)
			}),
		)
	} finally {
		await bundle.close()
	}
	return { outputs, consumed, guarded: guardedFiles }
}

function entryCode(unit: Unit): string {
	const lines = unit.imports.map(id => `import ${JSON.stringify(id)}`)
	if (unit.reexport) {
		lines.push(`export * from ${JSON.stringify(unit.reexport)}`)
	}
	if (unit.example) {
		lines.push(
			`import renderer from ${JSON.stringify(unit.example.renderer)}`,
			`import * as module from ${JSON.stringify(unit.example.module)}`,
			'export default { renderer, module }',
		)
	}
	return lines.join('\n')
}

function resolveAxeCore(root: string): string | null {
	try {
		return createRequire(path.join(root, 'package.json')).resolve('axe-core')
	} catch {
		return null
	}
}

async function writeAtomicFile(dest: string, data: string | Uint8Array): Promise<void> {
	const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
	try {
		await writeFile(tmp, data)
		await renameWithRetry(tmp, dest)
	} catch (error) {
		await unlink(tmp).catch(() => {})
		throw error
	}
}

const a11yBuildCache = new Map<string, Promise<{ code: string; map?: string }>>()

export async function buildA11yBundle(
	config: ResolvedConfig,
	dev: boolean,
	writeDir: string,
): Promise<A11yBundle | null> {
	if (!config.a11y.enabled) return null
	const axePath = resolveAxeCore(config.root)
	if (!axePath) return null
	const wrapperPath = ownModule('runtime/a11y')
	const [axeBytes, wrapperBytes] = await Promise.all([readFile(axePath), readFile(wrapperPath)])
	const fullHash = sha256(
		JSON.stringify({
			axe: sha256(axeBytes),
			wrapper: sha256(wrapperBytes),
			dev,
		}),
	)
	const hash = fullHash.slice(0, 12)
	const entry = `a11y/glimpse-a11y-${hash}.js`
	const mapEntry = dev ? `${entry}.map` : undefined
	const target = path.join(writeDir, entry)
	const mapTarget = mapEntry ? path.join(writeDir, mapEntry) : undefined
	try {
		await access(target)
		if (mapTarget) await access(mapTarget)
		return { entry, hash, ...(mapEntry ? { map: mapEntry } : {}) }
	} catch {}

	let compiled = a11yBuildCache.get(fullHash)
	if (!compiled) {
		const buildPromise = (async (): Promise<{ code: string; map?: string }> => {
			const plugin: Plugin = {
				name: 'glimpse:a11y',
				resolveId(source) {
					if (source === 'axe-core') return axePath
					return null
				},
			}
			const bundle = await rolldown({
				input: wrapperPath,
				cwd: config.root,
				platform: 'browser',
				logLevel: 'warn',
				onLog(level, log, defaultHandler) {
					if (shouldIgnoreRolldownLog(log)) return
					defaultHandler(level, log)
				},
				resolve: { extensionAlias: { '.js': ['.js', '.ts', '.tsx'] } },
				plugins: [plugin],
			})
			try {
				const { output } = await bundle.generate({
					format: 'esm',
					minify: !dev,
					sourcemap: dev,
					codeSplitting: false,
					entryFileNames: path.basename(entry),
				})
				const chunk = output.find((item): item is OutputChunk => item.type === 'chunk')
				if (!chunk) throw new GlimpseError('Rolldown produced no entry chunk for a11y bundle')
				const mapAsset = mapTarget
					? output.find(item => item.type === 'asset' && item.fileName.endsWith('.map'))
					: undefined
				const mapSource =
					mapAsset?.type === 'asset' && typeof mapAsset.source === 'string'
						? mapAsset.source
						: undefined
				return {
					code: chunk.code,
					...(mapSource !== undefined ? { map: mapSource } : {}),
				}
			} finally {
				await bundle.close()
			}
		})()
		a11yBuildCache.set(fullHash, buildPromise)
		compiled = buildPromise
		buildPromise.catch(() => {
			if (a11yBuildCache.get(fullHash) === buildPromise) a11yBuildCache.delete(fullHash)
		})
	}
	const { code, map } = await compiled
	await mkdir(path.dirname(target), { recursive: true })
	let wroteMap = false
	// Write sourcemap before the JS entry so access(target) never observes a missing map or partial JS.
	if (mapTarget && map !== undefined) {
		await writeAtomicFile(mapTarget, map)
		wroteMap = true
	}
	await writeAtomicFile(target, code)
	return { entry, hash, ...(wroteMap && mapEntry ? { map: mapEntry } : {}) }
}

type ModuleInfoLookup = (id: string) => ReturnType<PluginContext['getModuleInfo']>

function walkGraph(
	getInfo: ModuleInfoLookup,
	entryId: string,
	reversedDepsCache?: Map<string, string[]>,
): string[] {
	const seen = new Set<string>()
	const order: string[] = []
	const stack = [entryId]
	while (stack.length > 0) {
		const id = stack.pop() ?? ''
		if (seen.has(id)) continue
		if (seen.size >= MAX_GRAPH)
			throw new GlimpseError(`Module graph for ${entryId.slice(ENTRY_PREFIX.length)} is too large`)
		seen.add(id)
		order.push(id)
		let deps = reversedDepsCache?.get(id)
		if (deps === undefined) {
			const info = getInfo(id)
			deps = info ? [...info.importedIds, ...info.dynamicallyImportedIds].toReversed() : []
			reversedDepsCache?.set(id, deps)
		}
		if (deps.length > 0) stack.push(...deps)
	}
	return order
}

function hasStarReexportFromNonEs(getInfo: ModuleInfoLookup, startId: string): boolean {
	const seen = new Set<string>()
	const stack = [startId]
	while (stack.length > 0) {
		const id = stack.pop() ?? ''
		if (seen.has(id)) continue
		if (seen.size >= MAX_GRAPH) return true
		seen.add(id)
		const info = getInfo(id)
		if (!info) return true
		if (!info.exports.includes('*')) continue
		for (const dep of info.importedIds) {
			const depInfo = getInfo(dep)
			if (!depInfo || depInfo.inputFormat !== 'es') return true
			stack.push(dep)
		}
	}
	return false
}

function hasTransitiveCss(
	getInfo: ModuleInfoLookup,
	startId: string,
	cssModules: ReadonlySet<string>,
): boolean {
	const seen = new Set<string>()
	const stack = [startId]
	while (stack.length > 0) {
		const id = stack.pop() ?? ''
		if (seen.has(id)) continue
		if (seen.size >= MAX_GRAPH) return true
		seen.add(id)
		if (cssModules.has(cleanId(id))) return true
		const info = getInfo(id)
		if (info) stack.push(...info.importedIds, ...info.dynamicallyImportedIds)
	}
	return false
}

function collectChunks(chunk: OutputChunk, bundle: OutputBundle, files: Set<string>): void {
	if (files.has(chunk.fileName)) return
	files.add(chunk.fileName)
	if (chunk.sourcemapFileName && bundle[chunk.sourcemapFileName]?.type === 'asset') {
		files.add(chunk.sourcemapFileName)
	}
	for (const name of [...chunk.imports, ...chunk.dynamicImports]) {
		const next = bundle[name]
		if (next?.type === 'chunk') collectChunks(next, bundle, files)
	}
}

export interface EphemeralVariantInput {
	file: string
	rendererModule: string
	source: string
	css?: string | undefined
	token: string
}

export interface EphemeralCompileOptions {
	externals?: DevExternals
	guardedRead?: GuardedRead
}

export interface EphemeralCompileResult {
	code: string
	css: string | null
	assets: Map<string, Buffer>
	controls: Control[]
	externals: string[]
}

function moduleTypeForFile(file: string): 'tsx' | 'ts' | 'jsx' | 'js' | 'json' {
	const lower = file.toLowerCase()
	if (lower.endsWith('.json')) return 'json'
	if (lower.endsWith('.tsx')) return 'tsx'
	if (/\.[mc]?ts$/.test(lower)) return 'ts'
	if (lower.endsWith('.jsx')) return 'jsx'
	return 'js'
}

export async function compileEphemeralVariant(
	input: EphemeralVariantInput,
	config: ResolvedConfig,
	options: EphemeralCompileOptions = {},
): Promise<EphemeralCompileResult> {
	const entryId = `${INTERNAL_PREFIX}ephemeral-entry:${input.token}`
	const cjsProxyPrefix = `${INTERNAL_PREFIX}ephemeral-cjs:`
	const cjsProxyByUrl = new Map<string, string>()
	const cjsProxies = new Map<string, string>()
	const usedExternals = new Set<string>()
	const resolving = new Set<string>()
	const devExternals = options.externals
	const guarded = options.guardedRead ?? guardedReader(config.root)
	const toExternalResult = (id: string, kind: ImportKind) => {
		const ext = devExternals?.get(id)
		if (!ext) return null
		if (ext.format === 'es') {
			if (kind !== 'import-statement' && kind !== 'dynamic-import') return null
			usedExternals.add(ext.entry)
			return { id: `${config.basePath || '/'}${ext.entry}`, external: 'absolute' as const }
		}
		if (kind !== 'import-statement' && kind !== 'dynamic-import' && kind !== 'require-call') {
			return null
		}
		usedExternals.add(ext.entry)
		const url = `${config.basePath || '/'}${ext.entry}`
		let proxyId = cjsProxyByUrl.get(url)
		if (!proxyId) {
			proxyId = `${cjsProxyPrefix}${cjsProxies.size}`
			cjsProxyByUrl.set(url, proxyId)
			cjsProxies.set(proxyId, url)
		}
		return proxyId
	}
	let totalBytes =
		Buffer.byteLength(input.source, 'utf8') + Buffer.byteLength(input.css ?? '', 'utf8')
	const accountBytes = (bytes: number) => {
		totalBytes += bytes
		if (totalBytes > MAX_EPHEMERAL_BUILD_BYTES) {
			throw new GlimpseError(`Ephemeral build exceeds ${MAX_EPHEMERAL_BUILD_BYTES} byte budget`)
		}
	}
	const ephemeralRead: Reader = async (file, maxBytes) => {
		if (hasHiddenProjectSegment(file, config.root)) return null
		const data = await guarded(file, maxBytes)
		if (data) accountBytes(data.byteLength)
		return data
	}
	const mustRead = async (file: string, maxBytes: number) => {
		if (isWithin(config.root, file) && !isAllowedEphemeralImport(file, config.root)) {
			throw new GlimpseError(`Import blocked in ephemeral preview: ${path.basename(file)}`)
		}
		const data = await ephemeralRead(file, maxBytes)
		if (!data) throw new GlimpseError(`Cannot read ${toPosix(path.relative(config.root, file))}`)
		return data
	}

	const css = new CssProcessor(config, ephemeralRead, '', true)
	let sheet = ''
	const overridePlugin: Plugin = {
		name: 'glimpse:ephemeral-override',
		load: {
			order: 'pre',
			handler(id) {
				const file = cleanId(id)
				if (file !== input.file) return null
				if (/\.html?$/i.test(file)) {
					return { code: `export default ${JSON.stringify(input.source)}`, moduleType: 'js' }
				}
				return { code: input.source, moduleType: moduleTypeForFile(file) }
			},
		},
	}

	const plugin: Plugin = {
		name: 'glimpse:ephemeral',
		async resolveId(source, importer, extra) {
			if (source === entryId || source.startsWith(cjsProxyPrefix)) return source
			if (importer?.startsWith(cjsProxyPrefix)) return { id: source, external: 'absolute' }
			if (source === input.rendererModule) {
				const ext = toExternalResult(source, extra.kind)
				if (ext) return ext
			}
			if (
				importer &&
				(path.dirname(cleanId(importer)) === RENDERERS_DIR ||
					path.dirname(cleanId(importer)) === RUNTIME_DIR) &&
				isBareSpecifier(source)
			) {
				const key = `${source}\0${cleanId(importer)}\0${extra.kind}`
				if (resolving.has(key)) return null
				resolving.add(key)
				let resolved: Awaited<ReturnType<PluginContext['resolve']>>
				try {
					resolved = await this.resolve(source, path.join(config.root, 'index.js'), {
						skipSelf: true,
						kind: extra.kind,
					})
				} finally {
					resolving.delete(key)
				}
				if (!resolved)
					this.error(
						`Cannot resolve "${source}" from ${config.root} — install it to render these examples`,
					)
				if (!resolved.external) {
					const ext = toExternalResult(resolved.id, extra.kind)
					if (ext) return ext
				}
				return resolved
			}
			if (devExternals && devExternals.size > 0 && importer && !source.startsWith('\0')) {
				const key = `${source}\0${cleanId(importer)}\0${extra.kind}`
				if (resolving.has(key)) return null
				resolving.add(key)
				try {
					const resolved = await this.resolve(source, importer, {
						skipSelf: true,
						kind: extra.kind,
					})
					if (!resolved || resolved.external || resolved.id.startsWith('\0')) return resolved
					if (cleanId(resolved.id) === input.file) return resolved
					const ext = toExternalResult(resolved.id, extra.kind)
					if (ext) return ext
					return resolved
				} finally {
					resolving.delete(key)
				}
			}
			return null
		},
		async load(id) {
			if (id === entryId) {
				return [
					`import renderer from ${JSON.stringify(input.rendererModule)}`,
					`import * as module from ${JSON.stringify(input.file)}`,
					'export default { renderer, module }',
				].join('\n')
			}
			const proxyUrl = cjsProxies.get(id)
			if (proxyUrl !== undefined) {
				return {
					code: `import __cjs from ${JSON.stringify(proxyUrl)};\nmodule.exports = __cjs;\n`,
					moduleType: 'js',
				}
			}
			const file = cleanId(id)
			if (file.endsWith('.css')) {
				if (hasHiddenProjectSegment(file, config.root)) {
					throw new GlimpseError(`Import blocked in ephemeral preview: ${path.basename(file)}`)
				}
				return css.load(file)
			}
			if (/\.html?$/i.test(file)) {
				const html = (await mustRead(file, MAX_TEXT_BYTES)).toString('utf8')
				return { code: `export default ${JSON.stringify(html)}`, moduleType: 'js' }
			}
			if (ASSET_RE.test(file)) {
				const source = await mustRead(file, MAX_ASSET_BYTES)
				const ref = this.emitFile({ type: 'asset', name: path.basename(file), source })
				return { code: `export default import.meta.ROLLUP_FILE_URL_${ref}`, moduleType: 'js' }
			}
			if (
				!id.startsWith('\0') &&
				file !== input.file &&
				file !== input.rendererModule &&
				!isWithin(RENDERERS_DIR, file) &&
				!isWithin(RUNTIME_DIR, file)
			) {
				const code = (await mustRead(file, MAX_TEXT_BYTES)).toString('utf8')
				return { code, moduleType: moduleTypeForFile(file) }
			}
			return null
		},
		async generateBundle() {
			const graph = walkGraph(id => this.getModuleInfo(id), entryId)
			const deps: string[] = []
			const files = new Set<string>()
			for (const id of graph) {
				const file = cleanId(id)
				if (css.modules.has(file)) {
					sheet += (await css.process(this, file, deps, files)) ?? ''
				}
			}
		},
	}

	const bundle = await rolldown({
		input: entryId,
		cwd: config.root,
		platform: 'browser',
		logLevel: 'warn',
		onLog(level, log, defaultHandler) {
			if (shouldIgnoreRolldownLog(log)) return
			defaultHandler(level, log)
		},
		resolve: { extensionAlias: { '.js': ['.js', '.ts', '.tsx'] } },
		transform: {
			jsx: 'react-jsx',
			define: { 'process.env.NODE_ENV': JSON.stringify('development') },
		},
		plugins: [overridePlugin, plugin, ...config.plugins],
	})
	try {
		const { output } = await bundle.generate({
			format: 'esm',
			minify: false,
			sourcemap: false,
			codeSplitting: false,
			entryFileNames: `${input.token}.js`,
			assetFileNames: `${input.token}/assets/[name]-[hash][extname]`,
		})
		const entry = output.find((item): item is OutputChunk => item.type === 'chunk' && item.isEntry)
		if (!entry) throw new GlimpseError('Rolldown produced no entry chunk for ephemeral edit')
		const assets = new Map<string, Buffer>()
		let outputBytes = Buffer.byteLength(entry.code, 'utf8')
		for (const item of output) {
			if (item.type !== 'asset') continue
			const buf =
				typeof item.source === 'string'
					? Buffer.from(item.source, 'utf8')
					: Buffer.from(item.source)
			outputBytes += buf.byteLength
			if (outputBytes > MAX_EPHEMERAL_BUILD_BYTES) {
				throw new GlimpseError(`Ephemeral build output exceeds ${MAX_EPHEMERAL_BUILD_BYTES} bytes`)
			}
			assets.set(item.fileName, buf)
		}
		const extraCss = input.css?.trim() ?? ''
		const combinedCss =
			extraCss !== '' ? `${sheet}${sheet ? '\n' : ''}/* ephemeral css */\n${extraCss}\n` : sheet
		if (outputBytes + Buffer.byteLength(combinedCss, 'utf8') > MAX_EPHEMERAL_BUILD_BYTES) {
			throw new GlimpseError(`Ephemeral build output exceeds ${MAX_EPHEMERAL_BUILD_BYTES} bytes`)
		}
		return {
			code: entry.code,
			css: combinedCss === '' ? null : combinedCss,
			assets,
			controls: boundControls(
				extractControls(input.source, input.file, {
					resolveImport: createProjectTypeResolver(config.root),
				}),
			),
			externals: [...usedExternals].toSorted(),
		}
	} finally {
		await bundle.close()
	}
}

function scopeCssModule(css: string, relativeFile: string) {
	const classes = new Map<string, string>()
	const prefix = path
		.basename(relativeFile, '.module.css')
		.replace(/[^a-zA-Z0-9_-]/g, '_')
		.replace(/^(?=\d|-\d)/, '_')
	const className = /\.((?:[\w\u0080-\uFFFF-]|\\(?:[\da-fA-F]{1,6}\s?|[^\r\n\f]))+)/y
	const scopedName = (raw: string) => {
		const name = raw.replace(
			/\\([\da-fA-F]{1,6})\s?|\\(.)/gu,
			(_, hex: string | undefined, literal: string) => {
				if (!hex) return literal
				const point = Number.parseInt(hex, 16)
				return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\uFFFD'
			},
		)
		let scoped = classes.get(name)
		if (!scoped) {
			const hash = sha256([relativeFile, name].join('\0')).slice(0, 8)
			scoped = prefix + '_' + name.replace(/[^\w-]/g, '_') + '__' + hash
			classes.set(name, scoped)
		}
		return scoped
	}

	const scopeSelector = (selector: string) => {
		let result = ''
		let start = 0
		let globalDepth = 0
		for (let i = 0; i < selector.length;) {
			const next = skipStringOrComment(selector, i)
			if (next !== i || selector[i] === '\\') {
				i = next === i ? i + 2 : next
				continue
			}
			if (globalDepth) {
				if (selector[i] === '(') globalDepth++
				if (selector[i] === ')' && --globalDepth === 0) {
					result += selector.slice(start, i)
					start = i + 1
				}
			} else if (selector.startsWith(':global(', i)) {
				result += selector.slice(start, i)
				globalDepth = 1
				i += ':global('.length
				start = i
				continue
			} else if (selector[i] === '.') {
				className.lastIndex = i
				const raw = className.exec(selector)?.[1]
				if (raw && !/^\d/.test(raw)) {
					result += selector.slice(start, i) + '.' + scopedName(raw)
					i = className.lastIndex
					start = i
					continue
				}
			}
			i++
		}
		return result + selector.slice(start)
	}

	// Only text leading up to a rule's opening brace can contain local selectors.
	let result = ''
	let start = 0
	let depth = 0
	let atRule = false
	for (let i = 0; i < css.length;) {
		const next = skipStringOrComment(css, i)
		const ch = css[i]
		if (next !== i || ch === '\\') {
			i = next === i ? i + 2 : next
			continue
		}
		if (ch === '(' || ch === '[') depth++
		if (ch === ')' || ch === ']') depth--
		if (depth === 0) {
			if (ch === '@') atRule = true
			if (ch === '{' || ch === '}' || ch === ';') {
				const prelude = css.slice(start, i)
				result += (ch === '{' && !atRule ? scopeSelector(prelude) : prelude) + ch
				start = i + 1
				atRule = false
			}
		}
		i++
	}
	const bindings: string[] = []
	const properties: string[] = []
	for (const [name, scoped] of classes) {
		const id = `c${properties.length}`
		bindings.push(`const ${id} = ${JSON.stringify(scoped)}`)
		if (isValidExportIdent(name)) bindings.push(`export { ${id} as ${name} }`)
		properties.push(`[${JSON.stringify(name)}]: ${id}`)
	}
	bindings.push(`export default { ${properties.join(', ')} }`)
	return { css: result + css.slice(start), code: bindings.join('\n') }
}

interface Stylesheet {
	css: string
	code: string
}

class CssProcessor {
	readonly modules = new Set<string>()
	private readonly sheets = new Map<string, Promise<Stylesheet | null>>()
	private readonly assets = new Map<string, string>()

	constructor(
		private readonly config: ResolvedConfig,
		private readonly read: Reader,
		private readonly cssDir = 'assets',
		private readonly restrictAssets = false,
	) {}

	async load(file: string) {
		this.modules.add(file)
		const sheet = await this.stylesheet(file)
		if (!sheet)
			throw new GlimpseError(`Cannot read ${toPosix(path.relative(this.config.root, file))}`)
		return { code: sheet.code, moduleType: 'js' as const, moduleSideEffects: false }
	}

	private stylesheet(file: string) {
		let pending = this.sheets.get(file)
		if (!pending) {
			pending = this.compile(file)
			this.sheets.set(file, pending)
		}
		return pending
	}

	private async compile(file: string): Promise<Stylesheet | null> {
		const data = await this.read(file, MAX_TEXT_BYTES)
		if (!data) return null
		let css = data.toString('utf8')
		if (this.config.cssTransform) {
			css = await this.config.cssTransform(css, file)
			if (typeof css !== 'string')
				throw new GlimpseError(`cssTransform must return a string for ${path.basename(file)}`)
		}
		return file.endsWith('.module.css')
			? scopeCssModule(css, toPosix(path.relative(this.config.root, file)))
			: { css, code: 'export {}' }
	}

	async process(
		ctx: PluginContext,
		file: string,
		deps: string[],
		files: Set<string>,
		visiting = new Set<string>(),
		depth = 0,
	): Promise<string | null> {
		if (visiting.has(file) || depth > MAX_CSS_IMPORT_DEPTH) return ''
		const sheet = await this.stylesheet(file)
		if (!sheet) return null
		visiting.add(file)
		if (depth > 0) deps.push(file)
		const dir = path.dirname(file)
		let css = sheet.css.replace(/@charset\s+["'][^"']*["']\s*;/gi, '')

		const imports = scanImports(css)
		for (const [i, statement] of [...imports.entries()].toReversed()) {
			css = `${css.slice(0, statement.start)}/*glimpse-import-${i}*/${css.slice(statement.end)}`
		}

		const urls = [
			...new Set([...css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)].map(m => m[2] ?? '')),
		].filter(isLocal)
		for (const url of urls) {
			const target = path.resolve(dir, cleanId(url))
			if (this.restrictAssets && !ASSET_RE.test(target)) continue
			let fileName = this.assets.get(target)
			if (!fileName) {
				const source = await this.read(target, MAX_ASSET_BYTES)
				if (!source) continue
				fileName = ctx.getFileName(
					ctx.emitFile({ type: 'asset', name: path.basename(target), source }),
				)
				this.assets.set(target, fileName)
			}
			deps.push(target)
			files.add(fileName)
			const suffix = url.slice(cleanId(url).length)
			const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
			css = css.replace(
				new RegExp(`url\\(\\s*(["']?)${escaped}\\1\\s*\\)`, 'g'),
				`url("${path.posix.relative(this.cssDir, fileName)}${suffix}")`,
			)
		}

		for (const [i, statement] of imports.entries()) {
			const { url } = statement
			const inner = isLocal(url)
				? await this.process(ctx, path.resolve(dir, cleanId(url)), deps, files, visiting, depth + 1)
				: null
			const replacement =
				inner === null ? statement.text : wrapConditions(inner, statement.conditions)
			css = css.replace(`/*glimpse-import-${i}*/`, () => replacement)
		}
		return `/* ${path.basename(file)} */\n${css.trim()}\n`
	}
}

interface ImportStatement {
	text: string
	start: number
	end: number
	url: string
	conditions: string
}

export function scanImports(css: string): ImportStatement[] {
	const found: ImportStatement[] = []
	let i = 0
	while (i < css.length) {
		const skipped = skipStringOrComment(css, i)
		if (skipped !== i) {
			i = skipped
			continue
		}
		if (css[i] !== '@' || !/^@import\b/i.test(css.slice(i, i + 8))) {
			i++
			continue
		}
		const start = i
		let depth = 0
		let end = -1
		for (let j = start + '@import'.length; j < css.length;) {
			const next = skipStringOrComment(css, j)
			if (next !== j) {
				j = next
				continue
			}
			const ch = css[j]
			if (ch === '(') depth++
			else if (ch === ')') depth--
			else if (ch === ';' && depth <= 0) {
				end = j
				break
			}
			j++
		}
		if (end === -1) break
		const text = css.slice(start, end + 1)
		const body = text.slice('@import'.length, -1).trim()
		const target = /^url\(\s*(["']?)(.*?)\1\s*\)|^(["'])(.*?)\3/is.exec(body)
		if (target) {
			found.push({
				text,
				start,
				end: end + 1,
				url: (target[2] ?? target[4] ?? '').trim(),
				conditions: body.slice(target[0].length).trim(),
			})
		}
		i = end + 1
	}
	return found
}

function skipStringOrComment(css: string, i: number): number {
	const ch = css[i]
	if (ch === '/' && css[i + 1] === '*') {
		const close = css.indexOf('*/', i + 2)
		return close === -1 ? css.length : close + 2
	}
	if (ch !== '"' && ch !== "'") return i
	for (let j = i + 1; j < css.length; j++) {
		if (css[j] === '\\') j++
		else if (css[j] === ch) return j + 1
	}
	return css.length
}

export function wrapConditions(css: string, conditions: string): string {
	let rest = conditions.trim()
	let layer: string | undefined
	let supports: string | undefined
	const layerMatch = /^layer(?:\(([^)]*)\))?(?=\s|$)\s*/i.exec(rest)
	if (layerMatch) {
		layer = layerMatch[1]?.trim() ?? ''
		rest = rest.slice(layerMatch[0].length)
	}
	if (/^supports\(/i.test(rest)) {
		let depth = 0
		let end = -1
		let quote = ''
		for (let i = 'supports'.length; i < rest.length; i++) {
			const ch = rest[i]
			if (quote) {
				if (ch === '\\') i++
				else if (ch === quote) quote = ''
			} else if (ch === '"' || ch === "'") quote = ch
			else if (ch === '(') depth++
			else if (ch === ')' && --depth === 0) {
				end = i
				break
			}
		}
		if (end !== -1) {
			supports = rest.slice('supports('.length, end).trim()
			rest = rest.slice(end + 1).trim()
		}
	}
	let out = css
	if (layer !== undefined) out = `@layer${layer ? ` ${layer}` : ''} {\n${out}}\n`
	if (supports !== undefined) out = `@supports (${supports}) {\n${out}}\n`
	if (rest !== '') out = `@media ${rest} {\n${out}}\n`
	return out
}
