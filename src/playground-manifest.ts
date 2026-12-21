import { isObject } from './util.js'
export const PLAYGROUND_MANIFEST_FILE = 'glimpse-playground.json'

export interface PlaygroundVariant {
	renderer: string
	css: string | null
	imports: Record<string, string>
}

export interface PlaygroundA11yOptions {
	tags: string[]
	disabledRules: string[]
}

export interface PlaygroundManifest {
	schema: 1
	runtime: string
	css: string[]
	a11y: string | null
	a11yOptions?: PlaygroundA11yOptions
	variants: Record<string, Record<string, PlaygroundVariant>>
}

const SAFE_CHUNK_RE = /^chunks\/[A-Za-z0-9._-]+\.js$/
const SAFE_ASSET_CSS_RE = /^assets\/[A-Za-z0-9._-]+\.css$/
const SAFE_A11Y_RE = /^a11y\/[A-Za-z0-9._-]+\.js$/

export function isSafeChunkPath(value: unknown): value is string {
	return typeof value === 'string' && SAFE_CHUNK_RE.test(value) && !value.includes('..')
}

export function isSafeAssetCssPath(value: unknown): value is string {
	return typeof value === 'string' && SAFE_ASSET_CSS_RE.test(value) && !value.includes('..')
}

export function isSafeA11yPath(value: unknown): value is string {
	return typeof value === 'string' && SAFE_A11Y_RE.test(value) && !value.includes('..')
}

export function decodePlaygroundManifest(raw: unknown): PlaygroundManifest | null {
	if (!isObject(raw) || raw['schema'] !== 1) return null
	const runtime = raw['runtime']
	if (!isSafeChunkPath(runtime)) return null
	const rawCss = raw['css']
	if (!Array.isArray(rawCss) || !rawCss.every(isSafeAssetCssPath)) return null
	const rawA11y = raw['a11y']
	if (rawA11y !== null && !isSafeA11yPath(rawA11y)) return null

	let a11yOptions: PlaygroundA11yOptions | undefined
	if (raw['a11yOptions'] !== undefined) {
		const opts = raw['a11yOptions']
		if (
			!isObject(opts) ||
			!Array.isArray(opts['tags']) ||
			!opts['tags'].every((t): t is string => typeof t === 'string') ||
			!Array.isArray(opts['disabledRules']) ||
			!opts['disabledRules'].every((r): r is string => typeof r === 'string')
		) {
			return null
		}
		a11yOptions = { tags: [...opts['tags']], disabledRules: [...opts['disabledRules']] }
	}

	const rawVariants = raw['variants']
	if (!isObject(rawVariants)) return null
	const variants: Record<string, Record<string, PlaygroundVariant>> = {}
	for (const [exampleId, frameworks] of Object.entries(rawVariants)) {
		if (!isObject(frameworks)) return null
		const fwMap: Record<string, PlaygroundVariant> = {}
		for (const [fw, entry] of Object.entries(frameworks)) {
			if (!isObject(entry)) return null
			const renderer = entry['renderer']
			const css = entry['css']
			const rawImports = entry['imports']
			if (!isSafeChunkPath(renderer)) return null
			if (css !== null && !isSafeAssetCssPath(css)) return null
			if (!isObject(rawImports)) return null
			const imports: Record<string, string> = {}
			for (const [spec, chunkPath] of Object.entries(rawImports)) {
				if (!isSafeChunkPath(chunkPath)) return null
				imports[spec] = chunkPath
			}
			fwMap[fw] = { renderer, css, imports }
		}
		variants[exampleId] = fwMap
	}

	return {
		schema: 1,
		runtime,
		css: [...rawCss],
		a11y: rawA11y,
		...(a11yOptions ? { a11yOptions } : {}),
		variants,
	}
}
