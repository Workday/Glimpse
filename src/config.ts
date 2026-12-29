import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { type RolldownPluginOption, rolldown } from 'rolldown'
import { normalizeBasePath } from './base-path.js'
import { GlimpseError, throwIfAborted } from './errors.js'
import { MAX_TEXT_BYTES, isWithin, renameWithRetry, resolveInside } from './paths.js'
import { type ResolvedRenderer, builtinRenderers } from './renderers/index.js'
import { FAVICON_MIME_TYPES, isObject } from './util.js'

export interface RendererConfig {
	/** Framework id shown in the switcher, e.g. `vue`. Overrides a built-in with the same id. */
	id: string
	/** File suffixes this renderer claims, e.g. `['.vue']`. Longest suffix wins across renderers. */
	extensions: string[]
	/** Browser module whose default export implements the renderer contract. */
	module: string
}

export interface ThemeConfig {
	/** Opaque CSS color (hex, rgb, hsl, oklch, or oklab) used to derive accent, focus, and indicator tokens. */
	accent?: string
	/** Opaque CSS color whose hue and low chroma tint surfaces, borders, and ink across light and dark modes. */
	neutral?: string
}

export interface A11yConfig {
	enabled?: boolean
	tags?: string[]
	disabledRules?: string[]
}

export interface ResolvedA11yConfig {
	enabled: boolean
	tags: string[]
	disabledRules: string[]
}

export const DEFAULT_A11Y_TAGS: readonly string[] = [
	'wcag2a',
	'wcag2aa',
	'wcag21a',
	'wcag21aa',
	'wcag22aa',
]

export const DEFAULT_DISABLED_A11Y_RULES: readonly string[] = [
	'region',
	'landmark-one-main',
	'page-has-heading-one',
	'bypass',
	'html-has-lang',
	'document-title',
]

export { FAVICON_MIME_TYPES }

export interface GlimpseConfig {
	include?: string[]
	/** Publish one level of skills with true, or select SKILL.md files by glob. Defaults to false. */
	skills?: boolean | string | string[]
	exclude?: string[]
	outDir?: string
	basePath?: string
	/** Public root URL of the deployed site including any `basePath` (e.g. `https://example.com/my-repo/`), used for canonical and Open Graph URLs. */
	siteUrl?: string
	/** Hosted social preview image URL (absolute `https://...` or site-relative path resolved against `siteUrl`). Glimpse emits the meta tags without copying this asset into `outDir`. */
	ogImage?: string
	title?: string
	/** Fallback metadata for pages without a document description. */
	description?: string
	favicon?: string
	theme?: ThemeConfig
	head?: string
	css?: string[]
	/** Transform each stylesheet with its absolute path before resolving imports and scoping classes. */
	cssTransform?: (css: string, file: string) => string | Promise<string>
	preview?: string
	renderers?: RendererConfig[]
	plugins?: RolldownPluginOption[]
	a11y?: A11yConfig
}

export interface ResolvedConfig {
	root: string
	configFile: string | undefined
	explicitConfigFile: string | undefined
	configHash: string | undefined
	include: string[]
	skills: boolean | string | string[]
	exclude: string[]
	outDir: string
	cacheDir: string
	basePath: string
	siteUrl?: string
	ogImage?: string
	title: string
	description?: string
	favicon: string | undefined
	theme?: ThemeConfig
	head: string
	css: string[]
	cssTransform?: GlimpseConfig['cssTransform']
	preview: string | undefined
	renderers: ResolvedRenderer[]
	plugins: RolldownPluginOption[]
	a11y: ResolvedA11yConfig
}

export interface LoadConfigOptions {
	root?: string
	configFile?: string
	outDir?: string
	basePath?: string
	signal?: AbortSignal
}

export function defineConfig(config: GlimpseConfig): GlimpseConfig {
	return config
}

const CONFIG_FILES = [
	'glimpse.config.ts',
	'glimpse.config.mts',
	'glimpse.config.mjs',
	'glimpse.config.js',
]
const CONFIG_KEYS = new Set([
	'include',
	'skills',
	'exclude',
	'outDir',
	'basePath',
	'siteUrl',
	'ogImage',
	'title',
	'description',
	'favicon',
	'theme',
	'head',
	'css',
	'cssTransform',
	'preview',
	'renderers',
	'plugins',
	'a11y',
])
const RENDERER_KEYS = new Set(['id', 'extensions', 'module'])
const A11Y_KEYS = new Set(['enabled', 'tags', 'disabledRules'])
const THEME_KEYS = new Set(['accent', 'neutral'])
const MAX_THEME_COLOR_LENGTH = 128
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const FUNC_COLOR_RE = /^(rgb|hsl|oklch|oklab)\(\s*([^()]+?)\s*\)$/i
const NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/
const PCT_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/
const ANGLE_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|rad|grad|turn)?$/i
export const CACHE_DIR = '.glimpse-cache'

function inRange(token: string, min: number, max: number, percent = false): boolean {
	if (percent ? !PCT_RE.test(token) : !NUM_RE.test(token)) return false
	const value = Number(percent ? token.slice(0, -1) : token)
	return Number.isFinite(value) && value >= min && value <= max
}

function normalizeThemeColor(raw: string): string | null {
	if (/[\p{Cc}]/u.test(raw)) return null
	const trimmed = raw.trim().replace(/\s+/g, ' ')
	if (trimmed.length === 0 || trimmed.length > MAX_THEME_COLOR_LENGTH) return null
	if (HEX_COLOR_RE.test(trimmed)) return trimmed
	const match = FUNC_COLOR_RE.exec(trimmed)
	if (!match) return null
	const fn = match[1]?.toLowerCase()
	const body = match[2] ?? ''
	if (body.includes('/')) return null
	const usesCommas = body.includes(',')
	if (usesCommas && (fn === 'oklch' || fn === 'oklab')) return null
	const parts = usesCommas ? body.split(/\s*,\s*/) : body.split(' ')
	if (parts.length !== 3) return null
	const [c0 = '', c1 = '', c2 = ''] = parts
	if (fn === 'rgb') {
		const nums = [c0, c1, c2].every(c => inRange(c, 0, 255))
		const pcts = [c0, c1, c2].every(c => inRange(c, 0, 100, true))
		const ok = usesCommas
			? nums || pcts
			: [c0, c1, c2].every(c => inRange(c, 0, 255) || inRange(c, 0, 100, true))
		return ok ? trimmed : null
	}
	if (fn === 'hsl') {
		return ANGLE_RE.test(c0) && inRange(c1, 0, 100, true) && inRange(c2, 0, 100, true)
			? trimmed
			: null
	}
	if (fn === 'oklch') {
		const l = inRange(c0, 0, 1) || inRange(c0, 0, 100, true)
		const c = inRange(c1, 0, 0.5) || inRange(c1, 0, 100, true)
		const h = c2.toLowerCase() === 'none' || ANGLE_RE.test(c2)
		return l && c && h ? trimmed : null
	}
	if (fn === 'oklab') {
		const l = inRange(c0, 0, 1) || inRange(c0, 0, 100, true)
		const a = inRange(c1, -0.5, 0.5) || inRange(c1, -100, 100, true)
		const b = inRange(c2, -0.5, 0.5) || inRange(c2, -100, 100, true)
		return l && a && b ? trimmed : null
	}
	return null
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
	throwIfAborted(options.signal)
	const root = await realpath(path.resolve(options.root ?? process.cwd()))
	const cacheDir = path.join(root, CACHE_DIR)

	let configFile: string | undefined
	if (options.configFile !== undefined) {
		configFile = await resolveInside(root, root, options.configFile, '--config')
		if (!existsSync(configFile))
			throw new GlimpseError(`Config file not found: ${options.configFile}`)
	} else {
		configFile = CONFIG_FILES.map(f => path.join(root, f)).find(f => existsSync(f))
	}
	const configDir = configFile ? path.dirname(configFile) : root
	const resolveOutDir = async (target: string | undefined) => {
		const outDir = await resolveInside(root, configDir, target ?? 'glimpse-dist', 'outDir')
		if (
			outDir === root ||
			isWithin(outDir, root) ||
			isWithin(path.join(root, '.git'), outDir) ||
			isWithin(cacheDir, outDir)
		) {
			throw new GlimpseError(
				`outDir must be a dedicated directory inside the project: ${path.relative(root, outDir) || '.'}`,
			)
		}
		return outDir
	}
	const cliOutDir = options.outDir === undefined ? undefined : await resolveOutDir(options.outDir)
	const cliBase = options.basePath === undefined ? undefined : validateBasePath(options.basePath)
	const { config: user, hash: configHash } = configFile
		? await importConfig(configFile, cacheDir)
		: { config: {}, hash: undefined }
	throwIfAborted(options.signal)

	const outDir = cliOutDir ?? (await resolveOutDir(user.outDir))

	const renderers = new Map(builtinRenderers().map(r => [r.id, r]))
	for (const r of user.renderers ?? []) {
		renderers.set(r.id, {
			id: r.id,
			extensions: r.extensions,
			module: await resolveInside(root, configDir, r.module, `renderer "${r.id}" module`),
		})
	}

	let preview: string | undefined
	if (user.preview !== undefined) {
		preview = await resolveInside(root, configDir, user.preview, 'preview')
		let info: Awaited<ReturnType<typeof stat>>
		try {
			info = await stat(preview)
		} catch {
			throw new GlimpseError(`preview file not found: ${user.preview}`)
		}
		if (!info.isFile()) {
			throw new GlimpseError(`preview must be a regular file: ${user.preview}`)
		}
		if (info.size > MAX_TEXT_BYTES) {
			throw new GlimpseError(`preview file exceeds ${MAX_TEXT_BYTES} byte limit: ${user.preview}`)
		}
	}

	let favicon: string | undefined
	if (user.favicon !== undefined) {
		favicon = await resolveInside(root, configDir, user.favicon, 'favicon')
		const ext = path.extname(favicon).toLowerCase()
		if (!Object.hasOwn(FAVICON_MIME_TYPES, ext)) {
			throw new GlimpseError(`favicon must be a .svg, .png, or .ico file: ${user.favicon}`)
		}
		let info: Awaited<ReturnType<typeof stat>>
		try {
			info = await stat(favicon)
		} catch {
			throw new GlimpseError(`favicon file not found: ${user.favicon}`)
		}
		if (!info.isFile()) {
			throw new GlimpseError(`favicon must be a regular file: ${user.favicon}`)
		}
		if (info.size > MAX_TEXT_BYTES) {
			throw new GlimpseError(`favicon file exceeds ${MAX_TEXT_BYTES} byte limit: ${user.favicon}`)
		}
	}

	return {
		root,
		configFile,
		configHash,
		// Unresolved path so retargeting a config symlink is picked up on reload.
		explicitConfigFile:
			options.configFile === undefined ? undefined : path.resolve(root, options.configFile),
		include: user.include ?? ['**/*.glimpse.md'],
		skills: user.skills ?? false,
		exclude: user.exclude ?? [],
		outDir,
		cacheDir,
		basePath: cliBase ?? validateBasePath(user.basePath ?? ''),
		...(user.siteUrl !== undefined ? { siteUrl: user.siteUrl } : {}),
		...(user.ogImage !== undefined ? { ogImage: user.ogImage } : {}),
		title: user.title ?? 'Glimpse',
		description: user.description,
		favicon,
		...(user.theme && (user.theme.accent || user.theme.neutral) ? { theme: user.theme } : {}),
		head: user.head ?? '',
		css: await Promise.all((user.css ?? []).map(c => resolveInside(root, configDir, c, 'css'))),
		cssTransform: user.cssTransform,
		preview,
		renderers: [...renderers.values()],
		plugins: user.plugins ?? [],
		a11y: {
			enabled: user.a11y?.enabled ?? true,
			tags: user.a11y?.tags ? [...user.a11y.tags] : [...DEFAULT_A11Y_TAGS],
			disabledRules: user.a11y?.disabledRules
				? [...user.a11y.disabledRules]
				: [...DEFAULT_DISABLED_A11Y_RULES],
		},
	}
}

export function validateBasePath(base: string): string {
	const normalized = normalizeBasePath(base)
	if (normalized === null) {
		throw new GlimpseError(
			`Invalid base path ${JSON.stringify(base)}: use a same-origin path like "/my-repo/" (leading and trailing "/")`,
		)
	}
	return normalized
}

async function importConfig(
	file: string,
	cacheDir: string,
): Promise<{ config: GlimpseConfig; hash: string }> {
	const bundle = await rolldown({
		input: file,
		platform: 'node',
		logLevel: 'silent',
		external: id => !id.startsWith('.') && !path.isAbsolute(id) && !id.startsWith('\0'),
	})
	let code: string
	try {
		const { output } = await bundle.generate({ format: 'esm' })
		code = output[0].code
	} finally {
		await bundle.close()
	}
	const hash = createHash('sha256').update(code).digest('hex')
	const outFile = path.join(cacheDir, 'config', `glimpse.config.${hash.slice(0, 16)}.mjs`)
	await mkdir(path.dirname(outFile), { recursive: true })
	const tmpFile = `${outFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
	try {
		await writeFile(tmpFile, code)
		await renameWithRetry(tmpFile, outFile)
	} catch (error) {
		await unlink(tmpFile).catch(() => {})
		throw error
	}
	const mod: unknown = await import(pathToFileURL(outFile).href)
	const value =
		typeof mod === 'object' && mod !== null && 'default' in mod ? mod.default : undefined
	return { config: validateConfig(value, path.basename(file)), hash }
}

function validateConfig(value: unknown, label: string): GlimpseConfig {
	const fail = (message: string): never => {
		throw new GlimpseError(`${label}: ${message}`)
	}
	if (!isObject(value)) return fail('default export must be a config object')
	const config: Record<string, unknown> = { ...value }
	for (const key of Object.keys(config)) if (!CONFIG_KEYS.has(key)) fail(`unknown option "${key}"`)

	const strings = (key: string) => {
		const v = config[key]
		if (v !== undefined && (!Array.isArray(v) || !v.every(s => typeof s === 'string' && s !== '')))
			fail(`"${key}" must be an array of strings`)
	}
	const string = (key: string) => {
		if (config[key] !== undefined && typeof config[key] !== 'string')
			fail(`"${key}" must be a string`)
	}
	strings('include')
	const skills = config['skills']
	if (typeof skills !== 'boolean' && !(typeof skills === 'string' && skills !== ''))
		strings('skills')
	strings('exclude')
	strings('css')
	if (config['cssTransform'] !== undefined && typeof config['cssTransform'] !== 'function')
		fail('"cssTransform" must be a function')
	for (const key of ['outDir', 'basePath', 'title', 'head']) string(key)
	const description = config['description']
	if (description !== undefined) {
		if (typeof description !== 'string' || !description.trim())
			return fail('"description" must be a non-empty string')
		config['description'] = description.trim()
	}
	const rawSiteUrl = config['siteUrl']
	let normalizedSiteUrl: string | undefined
	if (rawSiteUrl !== undefined) {
		if (typeof rawSiteUrl !== 'string' || !rawSiteUrl.trim())
			return fail('"siteUrl" must be a non-empty http(s) URL')
		let parsed: URL
		try {
			parsed = new URL(rawSiteUrl.trim())
		} catch {
			return fail('"siteUrl" must be a valid absolute http(s) URL')
		}
		if (
			(parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash
		) {
			return fail('"siteUrl" must be an http(s) URL without credentials, query, or hash')
		}
		normalizedSiteUrl = parsed.href.replace(/\/+$/, '')
		config['siteUrl'] = normalizedSiteUrl
	}
	const rawOgImage = config['ogImage']
	if (rawOgImage !== undefined) {
		if (typeof rawOgImage !== 'string' || !rawOgImage.trim())
			return fail('"ogImage" must be a non-empty URL or path string')
		const trimmed = rawOgImage.trim()
		if (/^https?:\/\//i.test(trimmed)) {
			let parsed: URL
			try {
				parsed = new URL(trimmed)
			} catch {
				return fail('"ogImage" must be a valid http(s) URL')
			}
			if (parsed.username || parsed.password) {
				return fail('"ogImage" must not include credentials')
			}
			config['ogImage'] = parsed.href
		} else {
			if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
				return fail('"ogImage" must be an http(s) URL or a relative path')
			}
			if (trimmed.split(/[\\/]/).includes('..')) {
				return fail('"ogImage" must not contain ".." path segments')
			}
			if (!normalizedSiteUrl) {
				return fail('"ogImage" requires "siteUrl" when using a relative path')
			}
			config['ogImage'] = `${normalizedSiteUrl}/${trimmed.replace(/^\/+/, '')}`
		}
	}
	if (
		config['favicon'] !== undefined &&
		(typeof config['favicon'] !== 'string' || config['favicon'] === '')
	)
		fail('"favicon" must be a non-empty string')
	if (
		config['preview'] !== undefined &&
		(typeof config['preview'] !== 'string' || config['preview'] === '')
	)
		fail('"preview" must be a non-empty path string')

	const renderers = config['renderers']
	if (renderers !== undefined) {
		if (!Array.isArray(renderers)) return fail('"renderers" must be an array')
		const list: unknown[] = renderers
		for (const [i, r] of list.entries()) {
			const where = `renderers[${i}]`
			if (!isObject(r)) return fail(`${where} must be an object`)
			const entry: Record<string, unknown> = { ...r }
			for (const key of Object.keys(entry))
				if (!RENDERER_KEYS.has(key)) fail(`${where}: unknown key "${key}"`)
			if (typeof entry['id'] !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(entry['id']))
				fail(`${where}.id must match /^[a-z][a-z0-9-]*$/`)
			const ext = entry['extensions']
			if (
				!Array.isArray(ext) ||
				ext.length === 0 ||
				!ext.every(e => typeof e === 'string' && /^(?:\.[\w-]+)+$/.test(e))
			) {
				fail(`${where}.extensions must be a non-empty array like [".vue"]`)
			}
			if (typeof entry['module'] !== 'string') fail(`${where}.module must be a path string`)
		}
	}
	if (config['plugins'] !== undefined && !Array.isArray(config['plugins']))
		fail('"plugins" must be an array')
	const a11y = config['a11y']
	if (a11y !== undefined) {
		if (!isObject(a11y)) return fail('"a11y" must be an object')
		const entry: Record<string, unknown> = { ...a11y }
		for (const key of Object.keys(entry))
			if (!A11Y_KEYS.has(key)) fail(`a11y: unknown key "${key}"`)
		if (entry['enabled'] !== undefined && typeof entry['enabled'] !== 'boolean')
			fail('a11y.enabled must be a boolean')
		for (const key of ['tags', 'disabledRules']) {
			const list = entry[key]
			if (
				list !== undefined &&
				(!Array.isArray(list) || !list.every(s => typeof s === 'string' && s !== ''))
			) {
				fail(`a11y.${key} must be an array of strings`)
			}
		}
	}
	const theme = config['theme']
	if (theme !== undefined) {
		if (!isObject(theme)) return fail('"theme" must be an object')
		const entry: Record<string, unknown> = { ...theme }
		for (const key of Object.keys(entry))
			if (!THEME_KEYS.has(key)) fail(`theme: unknown key "${key}"`)
		const normalized: ThemeConfig = {}
		for (const key of ['accent', 'neutral'] as const) {
			const raw = entry[key]
			if (raw === undefined) continue
			if (typeof raw !== 'string')
				return fail(`theme.${key} must be an opaque CSS color (hex, rgb, hsl, oklch, or oklab)`)
			const color = normalizeThemeColor(raw)
			if (color === null)
				return fail(`theme.${key} must be an opaque CSS color (hex, rgb, hsl, oklch, or oklab)`)
			normalized[key] = color
		}
		config['theme'] = normalized
	}
	return config
}
