import { randomUUID } from 'node:crypto'
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { VERSION as ROLLDOWN_VERSION } from 'rolldown'
import { parseSync } from 'rolldown/utils'
import {
	type DevExternal,
	type DevExternals,
	type Unit,
	buildA11yBundle,
	bundleUnits,
	scanImports,
} from './bundle.js'
import {
	BuildCache,
	FileHasher,
	type UnitRecord,
	createRecord,
	isFresh,
	normalizeModuleId,
	sha256,
	sharedModuleKeys,
} from './cache.js'
import type { ResolvedConfig } from './config.js'
import { GlimpseError, throwIfAborted } from './errors.js'
import {
	type CanvasDeps,
	type FaviconAsset,
	type PreviewPreloads,
	SHELL_ASSET_DIR,
	type ShellAssets,
	renderCanvas,
	renderDocPage,
	renderIndex,
	siteUrl,
} from './html.js'
import { renderDocMarkdown, renderLlmsTxt } from './llms.js'
import { MANIFEST_FILE, type Manifest, createManifest, variantUnitKey } from './manifest.js'
import {
	MAX_ASSET_BYTES,
	SHELL_DIR,
	isWithin,
	ownModule,
	readRegularFileInside,
	resolveInside,
	toPosix,
} from './paths.js'
import {
	PLAYGROUND_MANIFEST_FILE,
	type PlaygroundManifest,
	type PlaygroundVariant,
	decodePlaygroundManifest,
} from './playground-manifest.js'
import { type DocAsset, MAX_TOTAL_DOC_ASSET_BYTES, type Project, loadProject } from './project.js'
import {
	HOME_PAGE,
	LLMS_FILE,
	SHELL_DATA_FILE,
	type RelatedFile,
	createDocSources,
	createShellData,
	docMarkdownPathOf,
	docPageOf,
	docSourcePath,
	serializeShellData,
	skillRawPath,
} from './shell-data.js'
import { FAVICON_MIME_TYPES, isObject } from './util.js'
import { GLIMPSE_VERSION } from './version.js'

export { MANIFEST_FILE }
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const STAGING_WRITE_CONCURRENCY = 16

const isVendorChunk = (file: string) => file.includes('/vendor-')

function entryChunksOf(record: UnitRecord): string[] {
	return (
		record.chunks ??
		record.files.filter(
			f =>
				f !== record.entry &&
				f.startsWith('chunks/') &&
				f.endsWith('.js') &&
				!f.startsWith('chunks/pg-shim-') &&
				!f.startsWith('chunks/pg-renderer-'),
		)
	)
}

export interface BuildOptions {
	dev?: boolean
	signal?: AbortSignal
}

export interface BuildStats {
	docs: number
	skills: number
	examples: number
	variants: number
	liveVariants: number
	bundled: number
	cached: number
	chunks: number
	durationMs: number
}

export interface BuildResult {
	outDir: string
	manifest: Manifest
	stats: BuildStats
	/** Problems a production build would fail on; only dev builds report instead of failing. */
	warnings: string[]
}

export interface BuildWithProjectResult extends BuildResult {
	project: Awaited<ReturnType<typeof loadProject>>
	externals: DevExternals
}

const RUNTIME_UNIT = 'glimpse:runtime'
export const STAGING_PREFIX = '.glimpse-staging-'
export const SHELL_DEV_FILE = 'shell-dev.js'
export const SHELL_PLAYGROUND_FILE = 'shell-playground.js'

const RELATED_EXTENSIONS = [
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mts',
	'.mjs',
	'.cts',
	'.cjs',
	'.vue',
	'.css',
]
const MAX_RELATED_FILES = 16
const MAX_RELATED_DEPTH = 4
const MAX_RELATED_BYTES = 128 * 1024
const MAX_RESOLUTION_ATTEMPTS = 256

function scriptImports(file: string, source: string): string[] {
	const { module } = parseSync(file, source)
	const imports = module.staticImports.map(entry => entry.moduleRequest.value)
	for (const statement of module.staticExports) {
		for (const entry of statement.entries) {
			if (entry.moduleRequest) imports.push(entry.moduleRequest.value)
		}
	}
	return imports
}

function localImports(file: string, source: string): string[] {
	const ext = path.extname(file).toLowerCase()
	if (ext === '.css') return scanImports(source).map(entry => entry.url)
	if (ext !== '.vue') return RELATED_EXTENSIONS.includes(ext) ? scriptImports(file, source) : []

	const imports: string[] = []
	for (const [, tag, attrs = '', body = ''] of source
		.replace(/<!--[\s\S]*?-->/g, '')
		.matchAll(/<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
		const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
		if (src) imports.push(src)
		else if (tag?.toLowerCase() === 'style')
			imports.push(...scanImports(body).map(entry => entry.url))
		else
			imports.push(
				...scriptImports(
					/\blang\s*=\s*["'](?:jsx|tsx)["']/i.test(attrs) ? 'script.tsx' : 'script.ts',
					body,
				),
			)
	}
	return imports
}

function importCandidates(file: string): string[] {
	const ext = path.extname(file).toLowerCase()
	if (ext === '.js') return [file, file.slice(0, -3) + '.ts', file.slice(0, -3) + '.tsx']
	if (ext === '.jsx' || ext === '.mjs' || ext === '.cjs')
		return [file, file.slice(0, -4) + ext.replace('j', 't')]
	if (RELATED_EXTENSIONS.includes(ext)) return [file]
	return [file, path.join(file, 'index')].flatMap(base =>
		RELATED_EXTENSIONS.map(suffix => base + suffix),
	)
}

function isPublishableSource(root: string, file: string): boolean {
	return (
		isWithin(root, file) &&
		!path
			.relative(root, file)
			.split(path.sep)
			.some(
				part =>
					part.startsWith('.') ||
					/^node_modules$/i.test(part) ||
					/(?:^|[._-])(?:secrets?|credentials?|passwords?|private[-_]?key)(?:[._-]|$)/i.test(part),
			)
	)
}

interface RelatedCache {
	real: Map<string, Promise<string | null>>
	bytes: Map<string, Promise<Buffer | null>>
	imports: Map<string, string[]>
}

function createRelatedCache(): RelatedCache {
	return { real: new Map(), bytes: new Map(), imports: new Map() }
}

function cachedLocalImports(cache: RelatedCache, file: string, source: string): string[] {
	const existing = cache.imports.get(file)
	if (existing) return existing
	const parsed = localImports(file, source)
	cache.imports.set(file, parsed)
	return parsed
}

function cachedRealpath(cache: RelatedCache, candidate: string): Promise<string | null> {
	let pending = cache.real.get(candidate)
	if (!pending) {
		pending = realpath(candidate).catch(() => null)
		cache.real.set(candidate, pending)
	}
	return pending
}

function cachedReadBytes(cache: RelatedCache, root: string, real: string): Promise<Buffer | null> {
	let pending = cache.bytes.get(real)
	if (!pending) {
		pending = readRegularFileInside(root, real, MAX_RELATED_BYTES)
		cache.bytes.set(real, pending)
	}
	return pending
}

async function resolveRelatedFiles(
	root: string,
	entry: RelatedFile,
	cache: RelatedCache,
	signal?: AbortSignal,
): Promise<RelatedFile[]> {
	const queue = [{ file: entry, depth: 0 }]
	const related: RelatedFile[] = []
	const seen = new Set([entry.path])
	let remaining = MAX_RELATED_BYTES
	let attempts = 0
	for (const { file, depth } of queue) {
		if (depth === MAX_RELATED_DEPTH) break
		for (const specifier of new Set(cachedLocalImports(cache, file.path, file.source))) {
			if (!/^\.\.?\//.test(specifier) || /[?#\\\p{Cc}]/u.test(specifier)) continue
			const target = path.resolve(root, path.dirname(file.path), specifier)
			for (const candidate of importCandidates(target)) {
				throwIfAborted(signal)
				if (++attempts > MAX_RESOLUTION_ATTEMPTS) return related
				if (!isPublishableSource(root, candidate)) continue
				const relative = toPosix(path.relative(root, candidate))
				if (seen.has(relative)) break
				const real = await cachedRealpath(cache, candidate)
				if (!real) continue
				if (real !== candidate) break
				const bytes = await cachedReadBytes(cache, root, real)
				if (!bytes || bytes.length > remaining) break
				remaining -= bytes.length
				seen.add(relative)
				const dependency = { path: relative, source: bytes.toString('utf8') }
				related.push(dependency)
				if (related.length === MAX_RELATED_FILES || remaining === 0) return related
				queue.push({ file: dependency, depth: depth + 1 })
				break
			}
		}
	}
	return related
}

async function collectRelatedFiles(
	root: string,
	project: Project,
	signal?: AbortSignal,
): Promise<Map<string, RelatedFile[]>> {
	const cache = createRelatedCache()
	const unique: RelatedFile[] = []
	const seen = new Set<string>()
	for (const variant of project.examples.flatMap(e => e.variants)) {
		if (seen.has(variant.relFile)) continue
		seen.add(variant.relFile)
		unique.push({ path: variant.relFile, source: variant.source })
	}
	const resolved = await Promise.all(
		unique.map(
			async entry => [entry.path, await resolveRelatedFiles(root, entry, cache, signal)] as const,
		),
	)
	return new Map(resolved)
}

export async function build(
	config: ResolvedConfig,
	options: BuildOptions = {},
): Promise<BuildResult> {
	const {
		project: _project,
		externals: _externals,
		...result
	} = await buildWithProject(config, options)
	return result
}

export async function buildWithProject(
	config: ResolvedConfig,
	options: BuildOptions = {},
): Promise<BuildWithProjectResult> {
	const started = performance.now()
	const { dev = false, signal } = options
	throwIfAborted(signal)
	const project = await loadProject(config, { signal, strictLinks: !dev })

	const units = new Map<string, Unit>()
	units.set(RUNTIME_UNIT, {
		key: RUNTIME_UNIT,
		name: 'glimpse-runtime',
		imports: [...config.css],
		reexport: ownModule('runtime/main'),
	})
	for (const v of project.examples.flatMap(e => e.variants)) {
		if (!v.renderer) continue
		const key = variantUnitKey(v.relFile, v.renderer.id)
		const stem = v.relFile.replace(/\.[^/]*$/, '').replace(/[^A-Za-z0-9]+/g, '-')
		units.set(key, {
			key,
			name: `${stem}-${v.renderer.id}-${sha256(key).slice(0, 8)}`,
			imports: [],
			example: { renderer: v.renderer.module, rendererId: v.renderer.id, module: v.file },
		})
	}

	const cacheKey = sha256(
		JSON.stringify({
			glimpse: GLIMPSE_VERSION,
			rolldown: ROLLDOWN_VERSION,
			dev,
			config: config.configHash ?? null,
			css: config.css.map(c => toPosix(path.relative(config.root, c))),
			preview: config.preview ? toPosix(path.relative(config.root, config.preview)) : null,
			head: config.head,
			renderers: config.renderers.map(r => ({
				id: r.id,
				extensions: r.extensions,
				module: normalizeModuleId(r.module, config.root),
			})),
			...(dev ? { ephemeralExternals: 2 } : { playgroundManifest: 1 }),
		}),
	)
	const cache = await BuildCache.open(path.join(config.cacheDir, dev ? 'dev' : 'build'), cacheKey)
	const hasher = new FileHasher(config.root)
	const reused = new Map<string, UnitRecord>()
	const stale = new Set<string>()
	const unitList = [...units.values()]
	const freshness = await Promise.all(
		unitList.map(async unit => {
			const record = cache.units[unit.key]
			return record && (await isFresh(unit.key, record, hasher, cache.filesDir)) ? record : null
		}),
	)
	for (const [i, unit] of unitList.entries()) {
		const record = freshness[i]
		if (record) reused.set(unit.key, record)
		else stale.add(unit.key)
	}
	throwIfAborted(signal)

	// A module shared by a rebuilt unit and a reused one would otherwise live in two chunks (two
	// React copies, a double `customElements.define`). Rebuild every unit transitively sharing a
	// module with a stale one, so cached and fresh output never split a shared module.
	let reusedIndex: Map<string, Set<string>> | null = null
	const sharedKeysCache = new Map<UnitRecord, string[]>()
	const sharedOf = (record: UnitRecord): string[] => {
		let keys = sharedKeysCache.get(record)
		if (!keys) {
			keys = sharedModuleKeys(record)
			sharedKeysCache.set(record, keys)
		}
		return keys
	}
	const buildReusedIndex = (): Map<string, Set<string>> => {
		const index = new Map<string, Set<string>>()
		for (const [unitKey, record] of reused) {
			for (const modKey of sharedOf(record)) {
				let set = index.get(modKey)
				if (!set) {
					set = new Set()
					index.set(modKey, set)
				}
				set.add(unitKey)
			}
		}
		return index
	}
	const pullSharing = (keys: Set<string>): boolean => {
		if (reused.size === 0 || keys.size === 0) return false
		reusedIndex ??= buildReusedIndex()
		let pulled = false
		const queue = [...keys]
		const visited = new Set(keys)
		for (let i = 0; i < queue.length; i++) {
			const modKey = queue[i]
			if (modKey === undefined) continue
			const dependents = reusedIndex.get(modKey)
			if (!dependents) continue
			reusedIndex.delete(modKey)
			for (const unitKey of dependents) {
				const record = reused.get(unitKey)
				if (!record) continue
				reused.delete(unitKey)
				stale.add(unitKey)
				pulled = true
				for (const nextMod of sharedOf(record)) {
					if (!visited.has(nextMod)) {
						visited.add(nextMod)
						queue.push(nextMod)
					}
				}
			}
		}
		return pulled
	}
	pullSharing(new Set([...stale].flatMap(k => (cache.units[k] ? sharedOf(cache.units[k]) : []))))

	const a11yPromise = buildA11yBundle(config, dev, cache.filesDir)
	const shellPromise = readShell(dev)
	const relatedPromise = collectRelatedFiles(config.root, project, signal)
	void a11yPromise.catch(() => {})
	void shellPromise.catch(() => {})
	void relatedPromise.catch(() => {})

	const records = new Map(reused)
	try {
		while (stale.size > 0) {
			const batch = [...units.values()].filter(u => stale.has(u.key))
			const { outputs, consumed, guarded } = await bundleUnits(batch, config, dev, cache.filesDir)
			const after = new FileHasher(config.root)
			const freshEntries = await Promise.all(
				batch.map(async unit => {
					const out = outputs.get(unit.key)
					if (!out) throw new GlimpseError(`No bundle output for ${unit.key}`)
					return [
						unit.key,
						await createRecord(unit, out, config.root, after, consumed, guarded),
					] as const
				}),
			)
			const fresh = new Map<string, UnitRecord>(freshEntries)
			throwIfAborted(signal)
			if (pullSharing(new Set([...fresh.values()].flatMap(sharedModuleKeys)))) continue
			for (const [key, record] of fresh) records.set(key, record)
			break
		}
	} catch (error) {
		await Promise.allSettled([a11yPromise, shellPromise, relatedPromise])
		throw error
	}

	const runtime = records.get(RUNTIME_UNIT)
	if (!runtime) throw new GlimpseError('Preview runtime failed to build')
	const [a11y, shell, related] = await Promise.all([a11yPromise, shellPromise, relatedPromise])
	throwIfAborted(signal)
	const manifest = createManifest(project, records, runtime, config, a11y)

	const files = new Set([...records.values()].flatMap(r => r.files))
	if (a11y) {
		files.add(a11y.entry)
		if (a11y.map) files.add(a11y.map)
	}
	const docAssets = new Map<string, DocAsset>()
	let totalDocAssetBytes = 0
	for (const asset of project.docs.flatMap(d => d.assets)) {
		const existing = docAssets.get(asset.output)
		if (existing) {
			if (existing.hash !== asset.hash) {
				throw new GlimpseError(`Image output collision at ${asset.output}`)
			}
			continue
		}
		totalDocAssetBytes += asset.size
		if (totalDocAssetBytes > MAX_TOTAL_DOC_ASSET_BYTES) {
			throw new GlimpseError(
				`Markdown image assets exceed the ${MAX_TOTAL_DOC_ASSET_BYTES}-byte total limit`,
			)
		}
		docAssets.set(asset.output, asset)
	}
	const data = serializeShellData(createShellData(project, manifest, config))
	const sourceWrites: [string, string][] = [...createDocSources(project, related)].map(
		([docId, sources]) => [docSourcePath(docId), `${JSON.stringify(sources)}\n`],
	)
	const dataVersion = sha256(
		[data, ...sourceWrites.map(([file, content]) => `${file}\0${content}`)].join('\n'),
	).slice(0, 12)
	let favicon: FaviconAsset | undefined
	let faviconWrite: [string, Buffer] | undefined
	if (config.favicon) {
		const ext = path.extname(config.favicon).toLowerCase()
		const type = FAVICON_MIME_TYPES[ext]
		if (type) {
			const bytes = await readRegularFileInside(config.root, config.favicon, MAX_ASSET_BYTES)
			if (!bytes) throw new GlimpseError(`favicon file not found: ${config.favicon}`)
			const output = `assets/favicon-${sha256(bytes).slice(0, 16)}${ext}`
			favicon = { path: output, type }
			faviconWrite = [output, bytes]
		}
	}
	const assets: ShellAssets = {
		script: `${SHELL_ASSET_DIR}/shell.js?v=${shell.version}`,
		style: `${SHELL_ASSET_DIR}/shell.css?v=${shell.version}`,
		dataVersion,
		preloads: shell.preloads,
		...(favicon ? { favicon } : {}),
	}
	const runtimeChunks = entryChunksOf(runtime)
	const chunkIndex = new Map<string, number>()
	const canvasChunks: string[] = []
	const internChunk = (file: string): number => {
		const href = siteUrl(config, 0, file)
		const existing = chunkIndex.get(href)
		if (existing !== undefined) return existing
		const next = canvasChunks.length
		canvasChunks.push(href)
		chunkIndex.set(href, next)
		return next
	}
	const byEntry: Record<string, number[]> = {}
	for (const example of project.examples) {
		for (const v of example.variants) {
			if (!v.renderer) continue
			const record = records.get(variantUnitKey(v.relFile, v.renderer.id))
			if (!record) continue
			const entryHref = siteUrl(config, 0, record.entry)
			if (Object.hasOwn(byEntry, entryHref)) continue
			const deps = entryChunksOf(record).map(internChunk)
			if (deps.length > 0) byEntry[entryHref] = deps
		}
	}
	const canvasDeps: CanvasDeps = { runtime: runtimeChunks, chunks: canvasChunks, byEntry }
	const previewPreloads = (doc: (typeof project.docs)[number]): PreviewPreloads | undefined => {
		if (dev) return undefined
		const liveExamples = doc.examples.filter(e => Boolean(e.primary))
		const first = liveExamples[0]
		if (!first) return undefined
		const recordOf = (example: (typeof liveExamples)[number]) => {
			const variant = example.variants.find(v => v.framework === example.primary && v.renderer)
			return variant?.renderer
				? records.get(variantUnitKey(variant.relFile, variant.renderer.id))
				: undefined
		}
		const firstRecord = recordOf(first)
		if (!firstRecord) return undefined
		const firstChunks = entryChunksOf(firstRecord)
		const scripts = [
			...new Set([
				...firstChunks.filter(isVendorChunk),
				runtime.entry,
				firstRecord.entry,
				...firstChunks.filter(file => !isVendorChunk(file)),
				...runtimeChunks,
			]),
		]
		const seenScripts = new Set(scripts)
		const warmScripts: string[] = []
		for (const example of liveExamples.slice(1)) {
			const rec = recordOf(example)
			if (!rec) continue
			for (const file of [rec.entry, ...entryChunksOf(rec)]) {
				if (!seenScripts.has(file)) {
					seenScripts.add(file)
					warmScripts.push(file)
				}
			}
		}
		return {
			scripts,
			...(warmScripts.length > 0 ? { warmScripts } : {}),
		}
	}
	const pages = {
		config,
		dev,
		assets,
		previewPreloads,
	}
	const manifestText = `${JSON.stringify(manifest, null, '\t')}\n`
	if (Buffer.byteLength(manifestText, 'utf8') > MAX_MANIFEST_BYTES) {
		throw new GlimpseError(`${MANIFEST_FILE} exceeds the ${MAX_MANIFEST_BYTES}-byte limit`)
	}
	const hasHome = project.docs.some(doc => doc.kind === 'home')
	const writes: [string, string | Buffer][] = [
		[MANIFEST_FILE, manifestText],
		[SHELL_DATA_FILE, data],
		...sourceWrites,
		[LLMS_FILE, renderLlmsTxt(project, config)],
		...(faviconWrite ? [faviconWrite] : []),
		...(hasHome ? [] : ([[HOME_PAGE, renderIndex(project.docs, pages)]] as [string, string][])),
		['canvas.html', renderCanvas(manifest, { ...pages, canvasDeps })],
		...project.docs.map((doc): [string, string] => [
			docPageOf(doc),
			renderDocPage(doc, project.docs, pages),
		]),
		...project.docs.map((doc): [string, string] => [
			docMarkdownPathOf(doc),
			renderDocMarkdown(doc, config, related),
		]),
		...project.docs.flatMap(({ skill }): [string, Buffer][] =>
			skill ? [[skillRawPath(skill.name), skill.raw]] : [],
		),
	]
	if (!dev) {
		const playgroundVariants: Record<string, Record<string, PlaygroundVariant>> = {}
		for (const example of project.examples) {
			const fwMap: Record<string, PlaygroundVariant> = {}
			for (const v of example.variants) {
				if (!v.renderer) continue
				const record = records.get(variantUnitKey(v.relFile, v.renderer.id))
				if (!record?.playground) continue
				fwMap[v.framework] = {
					renderer: record.playground.renderer,
					css: record.css,
					imports: record.playground.imports,
				}
			}
			if (Object.keys(fwMap).length > 0) playgroundVariants[example.id] = fwMap
		}
		const rawPlayground: PlaygroundManifest = {
			schema: 1,
			runtime: runtime.entry,
			css: runtime.css ? [runtime.css] : [],
			a11y: a11y ? a11y.entry : null,
			...(a11y
				? {
						a11yOptions: {
							tags: [...config.a11y.tags],
							disabledRules: [...config.a11y.disabledRules],
						},
					}
				: {}),
			variants: playgroundVariants,
		}
		const validatedPlayground = decodePlaygroundManifest(rawPlayground)
		if (!validatedPlayground) {
			throw new GlimpseError(`Generated invalid ${PLAYGROUND_MANIFEST_FILE}`)
		}
		writes.push([PLAYGROUND_MANIFEST_FILE, `${JSON.stringify(validatedPlayground)}\n`])
		writes.push(['.nojekyll', ''])
	}
	const outParent = path.dirname(config.outDir)
	const resolvedOutParent = await resolveInside(config.root, config.root, outParent, 'outDir')
	if (resolvedOutParent !== path.resolve(outParent)) {
		throw new GlimpseError(`Refusing to write through ${outParent}: not a real directory`)
	}
	await mkdir(resolvedOutParent, { recursive: true })
	const staging = await mkdtemp(path.join(resolvedOutParent, STAGING_PREFIX))
	const stagingPath = (rel: string): string => {
		const dest = path.resolve(staging, rel)
		if (!isWithin(staging, dest)) {
			throw new GlimpseError(`Refusing to write outside staging: ${rel}`)
		}
		return dest
	}
	let published = false
	try {
		const shellFiles = shell.files.map(name => path.posix.join(SHELL_ASSET_DIR, name))
		const dirs = new Set(
			[...files, ...docAssets.keys(), ...shellFiles, ...writes.map(([file]) => file)].map(file =>
				path.dirname(stagingPath(file)),
			),
		)
		for (const dir of dirs) await mkdir(dir, { recursive: true })
		const stagingTasks: Array<() => Promise<void>> = [
			...[...files].map(file => async () => {
				throwIfAborted(signal)
				await copyFile(path.join(cache.filesDir, file), stagingPath(file))
			}),
			...[...docAssets.values()].map(asset => async () => {
				throwIfAborted(signal)
				const content = await readRegularFileInside(config.root, asset.file, MAX_ASSET_BYTES)
				if (!content) {
					throw new GlimpseError(`Image not found or exceeds size limit: ${asset.file}`)
				}
				if (content.byteLength !== asset.size || sha256(content) !== asset.hash) {
					throw new GlimpseError(`Image changed during build: ${asset.file}`)
				}
				await writeFile(stagingPath(asset.output), content)
			}),
			...shell.files.map(name => async () => {
				throwIfAborted(signal)
				await copyFile(
					path.join(SHELL_DIR, name),
					stagingPath(path.posix.join(SHELL_ASSET_DIR, name)),
				)
			}),
			...writes.map(([file, content]) => async () => {
				throwIfAborted(signal)
				await writeFile(stagingPath(file), content)
			}),
		]
		let nextTask = 0
		let firstFailure: unknown
		let hasFailure = false
		const workerCount = Math.min(STAGING_WRITE_CONCURRENCY, stagingTasks.length)
		await Promise.allSettled(
			Array.from({ length: workerCount }, async () => {
				while (!hasFailure) {
					const task = stagingTasks[nextTask++]
					if (!task) return
					try {
						await task()
					} catch (error) {
						if (!hasFailure) {
							hasFailure = true
							firstFailure = error
						}
						return
					}
				}
			}),
		)
		if (hasFailure) throw firstFailure
		throwIfAborted(signal)
		await chmod(staging, 0o755)
		await replaceOutDir(config.outDir, resolvedOutParent, staging)
		published = true
	} finally {
		if (!published) await rm(staging, { recursive: true, force: true }).catch(() => {})
	}
	await cache.save(records, a11y ? [a11y.entry, ...(a11y.map ? [a11y.map] : [])] : [])

	const externals = new Map<string, DevExternal>()
	if (dev) {
		for (const record of records.values()) {
			if (!record.externals) continue
			for (const [id, ext] of Object.entries(record.externals)) {
				externals.set(id, ext)
			}
		}
	}

	const variants = project.examples.flatMap(e => e.variants)
	return {
		outDir: config.outDir,
		manifest,
		project,
		externals,
		warnings: project.warnings,
		stats: {
			docs: project.docs.length,
			skills: project.docs.filter(d => d.skill).length,
			examples: project.examples.length,
			variants: variants.length,
			liveVariants: variants.filter(v => v.renderer).length,
			bundled: stale.size,
			cached: units.size - stale.size,
			chunks: [...files].filter(f => f.startsWith('chunks/') && f.endsWith('.js')).length,
			durationMs: Math.round(performance.now() - started),
		},
	}
}

const SHELL_CHUNK_IMPORT_RE = /\b(?:from\s*|import\s*\(\s*|import\s*)['"`]\.\/([^'"`/]+\.js)['"`]/g

async function readShell(
	dev: boolean,
): Promise<{ files: string[]; version: string; preloads: string[] }> {
	const allFiles = (await readdir(SHELL_DIR).catch(() => null)) ?? []
	if (
		!allFiles.includes('shell.js') ||
		!allFiles.includes('shell.css') ||
		!allFiles.includes(SHELL_PLAYGROUND_FILE) ||
		(dev && !allFiles.includes(SHELL_DEV_FILE))
	) {
		throw new GlimpseError(
			`The Glimpse workbench shell is missing from ${SHELL_DIR}; rebuild @workday/glimpse`,
		)
	}
	const files = (dev ? allFiles : allFiles.filter(name => name !== SHELL_DEV_FILE)).toSorted()
	const contents = await Promise.all(files.map(name => readFile(path.join(SHELL_DIR, name))))
	const version = sha256(
		files.map((name, i) => `${name}\0${sha256(contents[i] ?? '')}`).join('\n'),
	).slice(0, 12)
	const entryContent = contents[files.indexOf('shell.js')]?.toString('utf8') ?? ''
	const preloads = [
		...new Set(
			[...entryContent.matchAll(SHELL_CHUNK_IMPORT_RE)]
				.map(match => match[1])
				.filter(
					(name): name is string =>
						typeof name === 'string' &&
						files.includes(name) &&
						name !== SHELL_DEV_FILE &&
						name !== SHELL_PLAYGROUND_FILE,
				),
		),
	].map(name => `${SHELL_ASSET_DIR}/${name}`)
	return { files, version, preloads }
}

function isGlimpseManifest(data: Buffer): boolean {
	try {
		const parsed: unknown = JSON.parse(data.toString('utf8'))
		if (!isObject(parsed)) return false
		return (
			parsed['schema'] === 1 &&
			isObject(parsed['generator']) &&
			typeof parsed['generator']['glimpse'] === 'string' &&
			typeof parsed['basePath'] === 'string' &&
			isObject(parsed['examples'])
		)
	} catch {
		return false
	}
}

async function replaceOutDir(outDir: string, outParent: string, staging: string): Promise<void> {
	const info = await lstat(outDir).catch(() => undefined)
	let backupPath: string | undefined
	if (info) {
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new GlimpseError(`Refusing to overwrite ${outDir}: not a real directory`)
		}
		const entries = await readdir(outDir)
		if (entries.length > 0) {
			const manifestData = await readRegularFileInside(
				outDir,
				path.join(outDir, MANIFEST_FILE),
				MAX_MANIFEST_BYTES,
			)
			if (!manifestData || !isGlimpseManifest(manifestData)) {
				throw new GlimpseError(
					`Refusing to overwrite ${outDir}: it exists and was not created by Glimpse`,
				)
			}
		}
		backupPath = path.join(outParent, `${STAGING_PREFIX}old-${randomUUID()}`)
		await rename(outDir, backupPath)
	}
	try {
		await rename(staging, outDir)
	} catch (error) {
		if (backupPath) await rename(backupPath, outDir).catch(() => {})
		throw error
	}
	if (backupPath) await rm(backupPath, { recursive: true, force: true }).catch(() => {})
}
