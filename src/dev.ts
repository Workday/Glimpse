import { randomBytes, timingSafeEqual } from 'node:crypto'
import { type FSWatcher, lstatSync, opendirSync, watch } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import {
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
	type ServerResponse,
	createServer,
} from 'node:http'
import path from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { STAGING_PREFIX, buildWithProject } from './build.js'
import { type DevExternals, compileEphemeralVariant } from './bundle.js'
import { sha256 } from './cache.js'
import { CACHE_DIR, type ResolvedConfig, loadConfig } from './config.js'
import type { Control } from './controls.js'
import { DIFF_FILE, diffEntryId, parseDiffEntryId } from './diff-report.js'
import { GlimpseError, abortError, sanitizeMessage, throwIfAborted } from './errors.js'
import { DEV_EVENTS_PATH, injectDevCanvasMeta, injectDevShellMeta } from './html.js'
import {
	MAX_SOURCE_BYTES,
	guardedReader,
	isWithin,
	openRegularFileInside,
	readRegularFileInside,
	resolveInside,
	writeFileAtomicInside,
} from './paths.js'
import { isSafeAssetCssPath } from './playground-manifest.js'
import type { Project } from './project.js'
import {
	DEFAULT_BASELINE,
	MAX_ACCEPT_BASELINE_BATCH,
	acceptBaseline,
	acceptBaselines,
} from './snapshot.js'
import { MAX_STATIC_FILE_BYTES, requestPathname, sendText, serveStatic } from './static.js'
import { assetMimeType, isObject } from './util.js'

export interface DevServerOptions {
	config: ResolvedConfig
	/** The explicit `--config` path, if any; otherwise reloads re-discover `glimpse.config.*`. */
	configFile?: string
	/** Baseline directory inside the project root for accepting diff baselines. */
	baseline?: string
	port?: number
	/** Port for the companion preview server on loopback binds (defaults to `port + 1`, or `0` when `port === 0`). */
	previewPort?: number
	host?: string
	signal?: AbortSignal
	log?: (message: string) => void
}

export interface DevServer {
	url: string
	previewUrl: string
	close(): Promise<void>
}

export const DEV_EPHEMERAL_PATH = '/__glimpse/ephemeral'
export const DEV_SAVE_SOURCE_PATH = '/__glimpse/save-source'
export const DEV_ACCEPT_BASELINE_PATH = '/__glimpse/accept-baseline'
export const DEV_TOKEN_HEADER = 'x-glimpse-token'

export const MAX_EPHEMERAL_BODY_BYTES = 512 * 1024
const MAX_EPHEMERAL_CSS_BYTES = 128 * 1024
const MAX_EPHEMERAL_BUILD_BYTES = 16 * 1024 * 1024
const MAX_EPHEMERAL_CACHE_BYTES = 64 * 1024 * 1024
const MAX_ACCEPT_BODY_BYTES = 256 * 1024
const MAX_OVERSIZED_DRAIN_BYTES = 2 * 1024 * 1024
const OVERSIZED_DRAIN_TIMEOUT_MS = 200
export const MAX_BASELINE_QUEUE_DEPTH = 16
const MAX_EPHEMERAL_BUILDS = 32
const MAX_CONCURRENT_COMPILES = 2
const MAX_SSE_CLIENTS = 64
const MAX_SSE_BACKPRESSURE_BYTES = 2 * 1024 * 1024
const DEBOUNCE_MS = 50
const POLL_MS = 250
const MAX_POLL_ENTRIES = 4096
const MAX_POLL_DEPTH = 32
const IGNORED_TOP_LEVEL = new Set(['node_modules', '.git', 'dist'])
const EPHEMERAL_TOKEN_RE = /^\/([0-9a-f]{24})(?:\.(js|css)|\/(.+))$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const DEV_HTML_HEADERS = { 'Content-Security-Policy': "frame-ancestors 'self'" }
const DOC_ASSET_HEADERS = { 'Content-Security-Policy': "default-src 'none'; sandbox" }
const SOURCE_MAP_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

interface VariantRecord {
	file: string
	relFile: string
	source: string
	rendererModule: string | null
}

interface EphemeralAsset {
	contentType: string
	body: Buffer
}

interface ActiveEphemeral {
	token: string
	exampleId: string
	framework: string
	baseSource: string
	source: string
	css: string
	entryUrl: string
	cssUrl: string | null
	controls: Control[]
}

function ephemeralApplyPayload(entry: ActiveEphemeral) {
	return {
		kind: 'apply' as const,
		exampleId: entry.exampleId,
		framework: entry.framework,
		source: entry.source,
		css: entry.css,
		entryUrl: entry.entryUrl,
		cssUrl: entry.cssUrl,
		controls: entry.controls,
	}
}

function ephemeralEventData(entry: ActiveEphemeral): string {
	return JSON.stringify(ephemeralApplyPayload(entry))
}

export interface PostValidationError {
	status: number
	error: string
}

function normalizeHost(host: string): string {
	return host.replace(/^\[|\]$/g, '').toLowerCase()
}

function validateDevHost(
	headers: IncomingHttpHeaders,
	boundHost: string,
	boundPort: number,
): { ok: true; parsedHost: URL } | { ok: false; error: PostValidationError } {
	const rawHost = headers.host
	if (typeof rawHost !== 'string' || rawHost.trim() === '') {
		return { ok: false, error: { status: 403, error: 'Missing Host header' } }
	}
	let parsedHost: URL
	try {
		parsedHost = new URL(`http://${rawHost}`)
	} catch {
		return { ok: false, error: { status: 403, error: 'Invalid Host header' } }
	}
	if (
		parsedHost.username !== '' ||
		parsedHost.password !== '' ||
		parsedHost.pathname !== '/' ||
		parsedHost.search !== '' ||
		parsedHost.hash !== ''
	) {
		return { ok: false, error: { status: 403, error: 'Invalid Host header' } }
	}
	const effectivePort = parsedHost.port === '' ? 80 : Number(parsedHost.port)
	if (effectivePort !== boundPort) {
		return { ok: false, error: { status: 403, error: 'Host port mismatch' } }
	}
	const normalizedBound = normalizeHost(boundHost)
	if (!LOOPBACK_HOSTS.has(normalizedBound)) {
		return {
			ok: false,
			error: { status: 403, error: 'Dev write endpoints require a loopback bind address' },
		}
	}
	const normalizedHostname = normalizeHost(parsedHost.hostname)
	if (!LOOPBACK_HOSTS.has(normalizedHostname)) {
		return { ok: false, error: { status: 403, error: 'Non-loopback Host rejected' } }
	}
	return { ok: true, parsedHost }
}

function tokensEqual(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, 'utf8')
	const b = Buffer.from(expected, 'utf8')
	return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function validateSameOriginHeader(
	rawOrigin: string | string[] | undefined,
	parsedHost: URL,
): PostValidationError | null {
	if (rawOrigin === undefined) return null
	if (typeof rawOrigin !== 'string' || rawOrigin === 'null') {
		return { status: 403, error: 'Cross-origin request rejected' }
	}
	let parsedOrigin: URL
	try {
		parsedOrigin = new URL(rawOrigin)
	} catch {
		return { status: 403, error: 'Invalid Origin header' }
	}
	if (
		parsedOrigin.protocol !== 'http:' ||
		parsedOrigin.host.toLowerCase() !== parsedHost.host.toLowerCase()
	) {
		return { status: 403, error: 'Cross-origin request rejected' }
	}
	return null
}

export function validateDevPostRequest(
	headers: IncomingHttpHeaders,
	boundHost: string,
	boundPort: number,
	expectedToken: string,
): PostValidationError | null {
	const hostCheck = validateDevHost(headers, boundHost, boundPort)
	if (!hostCheck.ok) return hostCheck.error
	const { parsedHost } = hostCheck

	const originProblem = validateSameOriginHeader(headers.origin, parsedHost)
	if (originProblem) return originProblem

	const fetchSite = headers['sec-fetch-site']
	if (typeof fetchSite === 'string' && fetchSite !== 'same-origin') {
		return { status: 403, error: 'Cross-site request rejected' }
	}

	const providedToken = headers[DEV_TOKEN_HEADER]
	if (
		typeof providedToken !== 'string' ||
		expectedToken === '' ||
		!tokensEqual(providedToken, expectedToken)
	) {
		return { status: 403, error: 'Missing or invalid workbench token' }
	}

	const rawType = headers['content-type']
	const mediaType =
		typeof rawType === 'string' ? rawType.split(';')[0]?.trim().toLowerCase() : undefined
	if (mediaType !== 'application/json') {
		return { status: 415, error: 'Content-Type must be application/json' }
	}

	return null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!isObject(value)) return false
	const proto: unknown = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function drainRequest(req: IncomingMessage, maxDrainBytes: number): Promise<void> {
	if (req.complete || req.destroyed || req.readableEnded || maxDrainBytes <= 0) {
		return Promise.resolve()
	}
	return new Promise<void>(resolve => {
		let drained = 0
		let settled = false
		const done = () => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			req.off('data', onData)
			req.off('end', done)
			req.off('close', done)
			req.off('error', done)
			if (!req.readableEnded && !req.destroyed) req.pause()
			resolve()
		}
		const onData = (chunk: Buffer | string) => {
			drained += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength
			if (drained > maxDrainBytes) done()
		}
		const timer = setTimeout(done, OVERSIZED_DRAIN_TIMEOUT_MS)
		timer.unref()
		req.on('data', onData)
		req.once('end', done)
		req.once('close', done)
		req.once('error', done)
		req.resume()
	})
}

async function readJsonBody(
	req: IncomingMessage,
	maxBytes: number,
): Promise<
	{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }
> {
	const maxDrain = Math.max(maxBytes * 2, MAX_OVERSIZED_DRAIN_BYTES)
	const rawLength = req.headers['content-length']
	if (typeof rawLength === 'string') {
		const declared = Number(rawLength)
		if (Number.isFinite(declared) && declared > maxBytes) {
			if (declared <= maxDrain) await drainRequest(req, maxDrain)
			return { ok: false, status: 413, error: `Request body exceeds ${maxBytes} bytes` }
		}
	}
	const body = await new Promise<Buffer | 'too-large'>((resolve, reject) => {
		if (req.readableEnded) {
			resolve(Buffer.alloc(0))
			return
		}
		if (req.destroyed) {
			reject(new Error('Request aborted before body completed'))
			return
		}
		const chunks: Buffer[] = []
		let total = 0
		let tooLarge = false
		let settled = false
		let drainTimer: ReturnType<typeof setTimeout> | undefined
		const cleanup = () => {
			if (drainTimer !== undefined) clearTimeout(drainTimer)
			req.off('data', onData)
			req.off('end', onEnd)
			req.off('close', onClose)
			req.off('error', onError)
		}
		const finishTooLarge = () => {
			if (settled) return
			settled = true
			cleanup()
			if (!req.readableEnded && !req.destroyed) req.pause()
			resolve('too-large')
		}
		const onData = (chunk: Buffer | string) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
			total += buf.byteLength
			if (!tooLarge) {
				if (total > maxBytes) {
					tooLarge = true
					chunks.length = 0
					if (total > maxDrain) {
						finishTooLarge()
						return
					}
					drainTimer = setTimeout(finishTooLarge, OVERSIZED_DRAIN_TIMEOUT_MS)
					drainTimer.unref()
					return
				}
				chunks.push(buf)
			} else if (total > maxDrain) {
				finishTooLarge()
			}
		}
		const onEnd = () => {
			if (settled) return
			settled = true
			cleanup()
			resolve(tooLarge ? 'too-large' : Buffer.concat(chunks, total))
		}
		const onClose = () => {
			if (settled) return
			if (tooLarge) {
				finishTooLarge()
				return
			}
			if (!req.readableEnded) {
				settled = true
				cleanup()
				reject(new Error('Request aborted before body completed'))
			}
		}
		const onError = (err: Error) => {
			if (settled) return
			if (tooLarge) {
				finishTooLarge()
				return
			}
			settled = true
			cleanup()
			reject(err)
		}
		req.on('data', onData)
		req.once('end', onEnd)
		req.once('close', onClose)
		req.once('error', onError)
	})
	if (body === 'too-large') {
		return { ok: false, status: 413, error: `Request body exceeds ${maxBytes} bytes` }
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(body.toString('utf8'))
	} catch {
		return { ok: false, status: 400, error: 'Request body must be valid JSON' }
	}
	if (!isPlainObject(parsed)) {
		return { ok: false, status: 400, error: 'Request body must be a JSON object' }
	}
	return { ok: true, body: parsed }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = Buffer.from(JSON.stringify(payload), 'utf8')
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': body.byteLength,
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		...(status === 413 ? { Connection: 'close' } : {}),
	})
	res.end(body)
}

function indexProjectVariants(project: Project): Map<string, Map<string, VariantRecord>> {
	const byExample = new Map<string, Map<string, VariantRecord>>()
	for (const example of project.examples) {
		const byFramework = new Map<string, VariantRecord>()
		for (const variant of example.variants) {
			byFramework.set(variant.framework, {
				file: variant.file,
				relFile: variant.relFile,
				source: variant.source,
				rendererModule: variant.renderer?.module ?? null,
			})
		}
		byExample.set(example.id, byFramework)
	}
	return byExample
}

function indexDocAssetPaths(project: Project): Set<string> {
	const paths = new Set<string>()
	for (const doc of project.docs) {
		for (const asset of doc.assets) paths.add(`/${asset.output}`)
	}
	return paths
}

function isPortUnavailable(error: unknown): boolean {
	const code =
		typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
	return code === 'EADDRINUSE' || code === 'EACCES'
}

function canonicalRedirectTarget(
	shellOrigin: string,
	rawUrl: string | undefined,
	normalizedPath: string,
): string {
	const raw = rawUrl ?? '/'
	const queryIndex = raw.indexOf('?')
	const search = queryIndex === -1 ? '' : raw.slice(queryIndex).replace(/[\r\n]/g, '')
	const safePath = encodeURI(
		normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`,
	).replace(/#/g, '%23')
	return `${shellOrigin}${safePath}${search}`
}

function listenServer(target: Server, port: number, host: string): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			target.off('listening', onListening)
			reject(error)
		}
		const onListening = () => {
			target.off('error', onError)
			resolve()
		}
		target.once('error', onError)
		target.once('listening', onListening)
		target.listen(port, host)
	})
}

function closeHttpServer(target: Server): Promise<void> {
	if (!target.listening) return Promise.resolve()
	const stopped = new Promise<void>(resolve => {
		target.close(() => resolve())
	})
	target.closeAllConnections()
	return stopped
}

async function pollSnapshot(root: string, skip: (file: string) => boolean, stopped: () => boolean) {
	const files = new Map<string, string>()
	const dirs = [{ dir: root, depth: 0 }]
	let remaining = MAX_POLL_ENTRIES
	let operations = 0
	for (const { dir, depth } of dirs) {
		if (++operations % 128 === 0) await yieldToLoop()
		if (stopped()) break
		try {
			const handle = opendirSync(dir)
			try {
				for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
					if (--remaining < 0) return files
					if (++operations % 128 === 0) {
						await yieldToLoop()
						if (stopped()) return files
					}
					if (entry.name === 'node_modules' || (depth === 0 && IGNORED_TOP_LEVEL.has(entry.name)))
						continue
					const file = path.join(dir, entry.name)
					if (skip(file)) continue
					if (entry.isDirectory()) {
						if (depth < MAX_POLL_DEPTH) dirs.push({ dir: file, depth: depth + 1 })
					} else if (entry.isFile() || entry.isSymbolicLink()) {
						const stat = lstatSync(file, { throwIfNoEntry: false })
						if (stat) files.set(file, `${stat.mtimeMs}:${stat.size}:${stat.ino}`)
					}
				}
			} finally {
				handle.closeSync()
			}
		} catch {
			// Directories can disappear or become inaccessible between scans.
		}
	}
	return files
}

export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
	const { signal, log = () => {} } = options
	throwIfAborted(signal)
	const siteDir = path.join(options.config.cacheDir, 'dev', 'site')
	const devConfig = (c: ResolvedConfig): ResolvedConfig => ({
		...c,
		cacheDir: options.config.cacheDir,
		outDir: siteDir,
		basePath: '',
	})
	let config = devConfig(options.config)
	const explicitConfig = options.configFile ?? options.config.explicitConfigFile
	const loadDisk = () =>
		loadConfig({
			root: options.config.root,
			...(explicitConfig === undefined ? {} : { configFile: explicitConfig }),
		})
	const disk = await loadDisk().catch(() => undefined)
	const overrides = disk ? overridesOf(options.config, disk) : {}
	const extraPlugins = disk ? programmaticPlugins(options.config, disk) : []
	const reloadConfig = async () => {
		const next = await loadDisk()
		if (next.configHash === options.config.configHash) return devConfig(options.config)
		return devConfig({ ...next, ...overrides, plugins: [...next.plugins, ...extraPlugins] })
	}

	let variantsByExample = new Map<string, Map<string, VariantRecord>>()
	let docAssetPaths = new Set<string>()
	let devExternals: DevExternals = new Map()
	let validExternalEntries = new Set<string>()
	let guardedRead = guardedReader(config.root)
	const updateDevExternals = (next: DevExternals) => {
		devExternals = next
		validExternalEntries = new Set([...next.values()].map(ext => ext.entry))
		guardedRead = guardedReader(config.root)
	}
	const ephemeralBuilds = new Map<
		string,
		{ files: Map<string, EphemeralAsset>; bytes: number; externals: readonly string[] }
	>()
	const activeEphemerals = new Map<string, ActiveEphemeral>()
	const ephemeralSeq = new Map<string, number>()
	let ephemeralTotalBytes = 0
	let activeCompiles = 0
	const compileWaiters: Array<() => void> = []
	let baselineQueue: Promise<void> = Promise.resolve()
	let baselineQueueDepth = 0

	const acquireCompileSlot = async (): Promise<void> => {
		if (activeCompiles < MAX_CONCURRENT_COMPILES) {
			activeCompiles++
			return
		}
		await new Promise<void>(resolve => {
			compileWaiters.push(resolve)
		})
		activeCompiles++
	}

	const releaseCompileSlot = () => {
		activeCompiles = Math.max(0, activeCompiles - 1)
		const next = compileWaiters.shift()
		if (next) next()
	}

	const clients = new Set<ServerResponse>()
	function broadcast(event: string, data: string): void {
		const frame = `event: ${event}\ndata: ${data}\n\n`
		for (const res of Array.from(clients)) {
			if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
				clients.delete(res)
				res.destroy()
				continue
			}
			res.write(frame)
		}
	}

	const evictEphemeral = () => {
		while (
			ephemeralBuilds.size > MAX_EPHEMERAL_BUILDS ||
			(ephemeralTotalBytes > MAX_EPHEMERAL_CACHE_BYTES && ephemeralBuilds.size > 1)
		) {
			const activeTokens = new Set<string>()
			for (const entry of activeEphemerals.values()) activeTokens.add(entry.token)
			let victim:
				| [
						string,
						{ files: Map<string, EphemeralAsset>; bytes: number; externals: readonly string[] },
				  ]
				| undefined
			for (const candidate of ephemeralBuilds.entries()) {
				if (!activeTokens.has(candidate[0])) {
					victim = candidate
					break
				}
			}
			victim ??= ephemeralBuilds.entries().next().value
			if (victim === undefined) break
			ephemeralBuilds.delete(victim[0])
			ephemeralTotalBytes -= victim[1].bytes
			for (const [key, entry] of Array.from(activeEphemerals.entries())) {
				if (entry.token === victim[0]) {
					activeEphemerals.delete(key)
					broadcast(
						'ephemeral',
						JSON.stringify({
							kind: 'reset',
							exampleId: entry.exampleId,
							framework: entry.framework,
						}),
					)
				}
			}
		}
	}

	const storeEphemeral = (
		token: string,
		files: Map<string, EphemeralAsset>,
		externals: readonly string[],
	): boolean => {
		let bytes = 0
		for (const asset of files.values()) bytes += asset.body.byteLength
		if (bytes > MAX_EPHEMERAL_BUILD_BYTES) return false
		const existing = ephemeralBuilds.get(token)
		if (existing) {
			ephemeralBuilds.delete(token)
			ephemeralTotalBytes -= existing.bytes
		}
		ephemeralBuilds.set(token, { files, bytes, externals })
		ephemeralTotalBytes += bytes
		evictEphemeral()
		return true
	}

	let building: Promise<void> | undefined
	let pending = false
	let closed = false
	const warn = (warnings: string[]) => {
		for (const warning of warnings) log(`warning: ${sanitizeMessage(warning)}`)
	}
	const rebuild = async (): Promise<void> => {
		try {
			config = await reloadConfig()
			const { stats, warnings, project, externals } = await buildWithProject(config, { dev: true })
			variantsByExample = indexProjectVariants(project)
			docAssetPaths = indexDocAssetPaths(project)
			updateDevExternals(externals)
			for (const [token, build] of Array.from(ephemeralBuilds.entries())) {
				if (build.externals.some(file => !validExternalEntries.has(file))) {
					ephemeralBuilds.delete(token)
					ephemeralTotalBytes -= build.bytes
				}
			}
			for (const [key, entry] of Array.from(activeEphemerals.entries())) {
				const nextVariant = variantsByExample.get(entry.exampleId)?.get(entry.framework)
				if (
					!nextVariant ||
					!ephemeralBuilds.has(entry.token) ||
					nextVariant.source !== entry.baseSource
				) {
					activeEphemerals.delete(key)
				}
			}
			log(`rebuilt in ${stats.durationMs}ms (${stats.bundled} bundled, ${stats.cached} cached)`)
			warn(warnings)
			broadcast('reload', String(stats.durationMs))
		} catch (error) {
			log(
				`build failed: ${sanitizeMessage(error instanceof Error ? error.message : String(error))}`,
			)
		}
	}
	const schedule = () => {
		if (closed) return
		if (building) {
			pending = true
			return
		}
		building = (async () => {
			await rebuild()
			if (await refreshWatchers()) pending = true
			building = undefined
			if (pending && !closed) {
				pending = false
				schedule()
			}
		})()
	}

	const initial = await buildWithProject(config, { dev: true, signal })
	variantsByExample = indexProjectVariants(initial.project)
	docAssetPaths = indexDocAssetPaths(initial.project)
	updateDevExternals(initial.externals)
	log(`built in ${initial.stats.durationMs}ms (${initial.stats.chunks} chunks)`)
	warn(initial.warnings)
	throwIfAborted(signal)
	const resolvedSiteDir = path.resolve(siteDir)
	if ((await realpath(resolvedSiteDir).catch(() => null)) !== resolvedSiteDir) {
		throw new GlimpseError(`Refusing to serve ${siteDir}: not a real directory`)
	}

	const baselineDir = path.resolve(config.root, options.baseline ?? DEFAULT_BASELINE)
	const rootCacheDir = path.join(config.root, CACHE_DIR)
	const watchers = new Map<string, FSWatcher>()
	let timer: NodeJS.Timeout | undefined
	const skip = (file: string) =>
		isWithin(config.cacheDir, file) ||
		isWithin(rootCacheDir, file) ||
		isWithin(options.config.outDir, file) ||
		isWithin(baselineDir, file) ||
		file.split(path.sep).some(segment => segment.startsWith(STAGING_PREFIX))
	const debounce = () => {
		if (closed) return
		clearTimeout(timer)
		timer = setTimeout(schedule, DEBOUNCE_MS)
	}
	const onChange = (dir: string) => (_event: string, name: string | Buffer | null) => {
		const file = path.join(dir, typeof name === 'string' ? name : '')
		if (skip(file) || file.split(path.sep).includes('node_modules')) return
		debounce()
	}
	const failed = new Set<string>()
	const warned = new Set<string>()
	let pollTimer: NodeJS.Timeout | undefined
	let polling: Promise<void> | undefined
	let previous: Map<string, string> | undefined
	const poll = async () => {
		const next = await pollSnapshot(config.root, skip, () => closed)
		if (closed) return
		if (previous && !isDeepStrictEqual(previous, next)) debounce()
		if (!failed.size) {
			previous = undefined
			polling = undefined
			return
		}
		previous = next
		pollTimer = setTimeout(() => {
			polling = poll()
		}, POLL_MS)
	}
	const watchFailed = (target: string, error: unknown) => {
		if (closed) return
		failed.add(target)
		const code =
			isObject(error) && typeof error['code'] === 'string' ? error['code'] : 'unknown error'
		if (!warned.has(code)) {
			warned.add(code)
			warn([
				`fs.watch failed (${code}) for ${target}. Switching live reload to bounded polling (up to ${MAX_POLL_ENTRIES} entries, depth ${MAX_POLL_DEPTH}). Retrying native watches on rebuild.`,
			])
		}
		polling ??= poll()
	}
	const addWatcher = (target: string, recursive: boolean) => {
		let watcher: FSWatcher
		try {
			watcher = watch(target, { recursive }, onChange(target))
		} catch (error) {
			watchFailed(target, error)
			return
		}
		watchers.set(target, watcher)
		failed.delete(target)
		watcher.on('error', error => {
			if (watchers.get(target) !== watcher) return
			watchers.delete(target)
			watcher.close()
			watchFailed(target, error)
		})
	}
	/** `true` when a newly watched directory may hold files the last build missed. */
	async function refreshWatchers(): Promise<boolean> {
		if (closed) return false
		const entries = await readdir(config.root, { withFileTypes: true }).catch(() => [])
		if (closed) return false
		const wanted = new Set(
			entries
				.filter(e => e.isDirectory() && !IGNORED_TOP_LEVEL.has(e.name))
				.map(e => path.join(config.root, e.name))
				.filter(dir => !skip(dir)),
		)
		for (const [dir, w] of watchers) {
			if (dir !== config.root && !wanted.has(dir)) {
				w.close()
				watchers.delete(dir)
			}
		}
		for (const target of failed) {
			if (target !== config.root && !wanted.has(target)) failed.delete(target)
		}
		if (!watchers.has(config.root)) addWatcher(config.root, false)
		let added = false
		for (const dir of wanted) {
			if (watchers.has(dir)) continue
			const retry = failed.has(dir)
			addWatcher(dir, true)
			added ||= !retry && watchers.has(dir)
		}
		return added
	}

	const sessionId = randomBytes(16).toString('hex')
	const sessionToken = randomBytes(24).toString('hex')
	let boundHost = options.host ?? '127.0.0.1'
	let boundPort = options.port ?? 4173
	let isLoopbackBind = false
	let canonicalShellHost = ''
	let previewBoundHost = boundHost
	let previewBoundPort = 0
	let shellOrigin = ''
	let previewOrigin = ''

	const resolveDiffDir = async (): Promise<string | null> => {
		const inSite = await openRegularFileInside(
			resolvedSiteDir,
			path.join(resolvedSiteDir, DIFF_FILE),
		)
		if (inSite) {
			await inSite.handle.close().catch(() => {})
			return resolvedSiteDir
		}
		const outDirPath = path.resolve(options.config.outDir)
		const outDirReal = await realpath(outDirPath).catch(() => null)
		if (!outDirReal || outDirReal !== outDirPath || !isWithin(config.root, outDirReal)) return null
		const inOut = await openRegularFileInside(outDirReal, path.join(outDirReal, DIFF_FILE))
		if (!inOut) return null
		await inOut.handle.close().catch(() => {})
		return outDirReal
	}

	const serveEphemeral = (req: IncomingMessage, res: ServerResponse, pathname: string): void => {
		const rest = pathname.slice(DEV_EPHEMERAL_PATH.length)
		const match = EPHEMERAL_TOKEN_RE.exec(rest)
		if (!match) {
			sendText(res, 404, 'Not found')
			return
		}
		const token = match[1] ?? ''
		const ext = match[2]
		const sub = match[3]
		const entry = ephemeralBuilds.get(token)
		if (!entry) {
			sendText(res, 404, 'Not found')
			return
		}
		ephemeralBuilds.delete(token)
		ephemeralBuilds.set(token, entry)
		const key = ext ? `${token}.${ext}` : `${token}/${sub ?? ''}`
		const asset = entry.files.get(key)
		if (!asset) {
			sendText(res, 404, 'Not found')
			return
		}
		res.writeHead(200, {
			'Content-Type': asset.contentType,
			'Content-Length': asset.body.byteLength,
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
		})
		res.end(req.method === 'HEAD' ? undefined : asset.body)
	}

	const handleEphemeralCompile = async (
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> => {
		const parsed = await readJsonBody(req, MAX_EPHEMERAL_BODY_BYTES)
		if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.error })
		const { exampleId, framework, source, css, reset } = parsed.body
		if (typeof exampleId !== 'string' || typeof framework !== 'string') {
			return sendJson(res, 400, { error: 'exampleId and framework must be strings' })
		}
		const variant = variantsByExample.get(exampleId)?.get(framework)
		if (!variant) {
			return sendJson(res, 404, {
				error: `Unknown example variant "${exampleId}" (${framework})`,
			})
		}
		const activeKey = `${exampleId}\0${framework}`
		if (reset === true) {
			const nextSeq = (ephemeralSeq.get(activeKey) ?? 0) + 1
			ephemeralSeq.set(activeKey, nextSeq)
			const hadActive = activeEphemerals.delete(activeKey)
			if (hadActive || nextSeq > 1) {
				broadcast('ephemeral', JSON.stringify({ kind: 'reset', exampleId, framework }))
			}
			return sendJson(res, 200, { ok: true, reset: true })
		}
		if (typeof source !== 'string') {
			return sendJson(res, 400, { error: 'source must be a string' })
		}
		if (css !== undefined && typeof css !== 'string') {
			return sendJson(res, 400, { error: 'css must be a string' })
		}
		if (css !== undefined && Buffer.byteLength(css, 'utf8') > MAX_EPHEMERAL_CSS_BYTES) {
			return sendJson(res, 413, { error: `css exceeds ${MAX_EPHEMERAL_CSS_BYTES} bytes` })
		}
		if (!variant.rendererModule) {
			return sendJson(res, 400, {
				error: `Example "${exampleId}" (${framework}) has no live renderer`,
			})
		}
		const seq = (ephemeralSeq.get(activeKey) ?? 0) + 1
		ephemeralSeq.set(activeKey, seq)
		const token = randomBytes(12).toString('hex')
		await acquireCompileSlot()
		try {
			if (closed || res.destroyed || ephemeralSeq.get(activeKey) !== seq) {
				if (!res.writableEnded && !res.destroyed) {
					sendJson(res, 409, { error: 'Preview update was superseded' })
				}
				return
			}
			const compiled = await compileEphemeralVariant(
				{
					file: variant.file,
					rendererModule: variant.rendererModule,
					source,
					css,
					token,
				},
				config,
				{ externals: devExternals, guardedRead },
			)
			if (
				closed ||
				ephemeralSeq.get(activeKey) !== seq ||
				compiled.externals.some(file => !validExternalEntries.has(file))
			) {
				if (!res.writableEnded) {
					sendJson(res, 409, { error: 'Preview update was superseded' })
				}
				return
			}
			const files = new Map<string, EphemeralAsset>()
			files.set(`${token}.js`, {
				contentType: assetMimeType('.js'),
				body: Buffer.from(compiled.code, 'utf8'),
			})
			let cssUrl: string | null = null
			if (compiled.css !== null) {
				files.set(`${token}.css`, {
					contentType: assetMimeType('.css'),
					body: Buffer.from(compiled.css, 'utf8'),
				})
				cssUrl = `${DEV_EPHEMERAL_PATH}/${token}.css`
			}
			for (const [name, data] of compiled.assets) {
				const contentType = assetMimeType(path.extname(name).toLowerCase())
				files.set(name, { contentType, body: data })
			}
			if (!storeEphemeral(token, files, compiled.externals)) {
				return sendJson(res, 413, {
					error: `Ephemeral build output exceeds ${MAX_EPHEMERAL_BUILD_BYTES} bytes`,
				})
			}
			const entryUrl = `${DEV_EPHEMERAL_PATH}/${token}.js`
			const active: ActiveEphemeral = {
				token,
				exampleId,
				framework,
				baseSource: variant.source,
				source,
				css: css ?? '',
				entryUrl,
				cssUrl,
				controls: compiled.controls,
			}
			activeEphemerals.set(activeKey, active)
			broadcast('ephemeral', ephemeralEventData(active))
			return sendJson(res, 200, {
				entryUrl,
				cssUrl,
				controls: compiled.controls,
			})
		} catch (error) {
			const rawMessage = error instanceof Error ? error.message : String(error)
			return sendJson(res, 400, { error: sanitizeMessage(rawMessage) })
		} finally {
			releaseCompileSlot()
		}
	}

	const savingFiles = new Set<string>()
	const handleSaveSource = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const parsed = await readJsonBody(req, MAX_EPHEMERAL_BODY_BYTES)
		if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.error })
		const { exampleId, framework, source, expectedBaseHash } = parsed.body
		if (
			typeof exampleId !== 'string' ||
			typeof framework !== 'string' ||
			typeof source !== 'string'
		) {
			return sendJson(res, 400, { error: 'exampleId, framework, and source must be strings' })
		}
		const variant = variantsByExample.get(exampleId)?.get(framework)
		if (!variant) {
			return sendJson(res, 404, {
				error: `Unknown example variant "${exampleId}" (${framework})`,
			})
		}
		if (savingFiles.has(variant.file)) {
			return sendJson(res, 409, { error: 'Another save is in progress for this file' })
		}
		savingFiles.add(variant.file)
		try {
			const resolved = await resolveInside(config.root, config.root, variant.relFile, 'source file')
			if (resolved !== variant.file) {
				return sendJson(res, 403, { error: 'Resolved source path does not match variant file' })
			}
			if (expectedBaseHash !== undefined) {
				const current = await readRegularFileInside(config.root, resolved, MAX_SOURCE_BYTES)
				if (!current || sha256(current) !== expectedBaseHash) {
					return sendJson(res, 409, {
						error: 'File changed on disk since this edit began; reload before saving',
					})
				}
			}
			await writeFileAtomicInside(config.root, resolved, source)
			const activeKey = `${exampleId}\0${framework}`
			const existingActive = activeEphemerals.get(activeKey)
			if (existingActive && existingActive.source === source && existingActive.css.trim() === '') {
				activeEphemerals.delete(activeKey)
			}
			return sendJson(res, 200, { ok: true, file: variant.relFile })
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			return sendJson(res, 400, { error: sanitizeMessage(message) })
		} finally {
			savingFiles.delete(variant.file)
		}
	}

	const handleAcceptBaseline = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const parsed = await readJsonBody(req, MAX_ACCEPT_BODY_BYTES)
		if (!parsed.ok) {
			sendJson(res, parsed.status, { error: parsed.error })
			return
		}
		const { id, ids } = parsed.body
		if (id !== undefined && ids !== undefined) {
			sendJson(res, 400, { error: 'Provide either "id" or "ids", not both' })
			return
		}
		let batchIds: string[] | null = null
		let singleId: string | null = null
		if (ids !== undefined) {
			if (!Array.isArray(ids) || ids.length === 0) {
				sendJson(res, 400, { error: 'ids must be a non-empty array of strings' })
				return
			}
			if (ids.length > MAX_ACCEPT_BASELINE_BATCH) {
				sendJson(res, 400, {
					error: `ids exceeds maximum batch size of ${MAX_ACCEPT_BASELINE_BATCH}`,
				})
				return
			}
			const validated: string[] = []
			for (const item of ids) {
				if (typeof item !== 'string' || item.trim() === '') {
					sendJson(res, 400, { error: 'ids must contain only non-empty strings' })
					return
				}
				if (!parseDiffEntryId(item)) {
					sendJson(res, 400, { error: `Invalid diff entry id: ${JSON.stringify(item)}` })
					return
				}
				validated.push(item)
			}
			batchIds = validated
		} else {
			if (typeof id !== 'string' || id.trim() === '') {
				sendJson(res, 400, { error: 'id must be a non-empty string' })
				return
			}
			if (!parseDiffEntryId(id)) {
				sendJson(res, 400, { error: `Invalid diff entry id: ${JSON.stringify(id)}` })
				return
			}
			singleId = id
		}
		if (baselineQueueDepth >= MAX_BASELINE_QUEUE_DEPTH) {
			sendJson(res, 429, {
				error: 'Too many baseline accept requests queued; try again shortly',
			})
			return
		}
		baselineQueueDepth++
		const prev = baselineQueue
		const run = (async () => {
			await prev
			try {
				if (closed || res.destroyed) return
				const diffDir = await resolveDiffDir()
				if (!diffDir) {
					sendJson(res, 404, { error: `No ${DIFF_FILE} found; run "glimpse diff" first` })
					return
				}
				try {
					if (batchIds !== null) {
						const result = await acceptBaselines(config, {
							ids: batchIds,
							diffDir,
							baseline: options.baseline,
						})
						sendJson(res, 200, {
							accepted: result.accepted,
							acceptedIds: result.accepted.map(diffEntryId),
							report: { schema: 1, ...result.report },
							counts: result.counts,
						})
					} else if (singleId !== null) {
						const result = await acceptBaseline(config, {
							id: singleId,
							diffDir,
							baseline: options.baseline,
						})
						sendJson(res, 200, {
							accepted: result.accepted,
							report: { schema: 1, ...result.report },
							counts: result.counts,
						})
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					sendJson(res, 400, { error: sanitizeMessage(message) })
				}
			} finally {
				baselineQueueDepth = Math.max(0, baselineQueueDepth - 1)
			}
		})()
		baselineQueue = run.catch(() => {})
		await run
	}

	const server = createServer((req, res) => {
		handle(req, res).catch(() => {
			if (!res.headersSent) sendText(res, 500, 'Internal error')
			else res.destroy()
		})
	})

	let previewServer: Server | undefined

	async function serveDevHtml(
		req: IncomingMessage,
		res: ServerResponse,
		pathname: string,
		transform: (html: string) => string,
		extraHeaders: Record<string, string>,
	): Promise<void> {
		const target = pathname.endsWith('/') ? `${pathname}index.html` : pathname
		const candidate = path.join(resolvedSiteDir, target)
		if (!isWithin(resolvedSiteDir, candidate)) {
			sendText(res, 404, 'Not found')
			return
		}
		const raw = await readRegularFileInside(resolvedSiteDir, candidate, MAX_STATIC_FILE_BYTES)
		if (!raw) {
			sendText(res, 404, 'Not found')
			return
		}
		if (req.destroyed || res.destroyed || res.writableEnded) return
		const body = Buffer.from(transform(raw.toString('utf8')), 'utf8')
		res.writeHead(200, {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Length': body.byteLength,
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			...extraHeaders,
		})
		res.end(req.method === 'HEAD' ? undefined : body)
	}

	async function handlePreview(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const pathname = requestPathname(req)
		if (pathname === null) return sendText(res, 400, 'Bad request')
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			return sendText(res, 405, 'Method not allowed')
		}
		if (pathname.split('/').includes('..')) {
			return sendText(res, 404, 'Not found')
		}
		if (LOOPBACK_HOSTS.has(normalizeHost(previewBoundHost))) {
			const hostCheck = validateDevHost(req.headers, previewBoundHost, previewBoundPort)
			if (!hostCheck.ok) return sendText(res, hostCheck.error.status, hostCheck.error.error)
		}
		const normalizedPath = path.posix.normalize(pathname)
		if (normalizedPath.startsWith(`${DEV_EPHEMERAL_PATH}/`)) {
			serveEphemeral(req, res, normalizedPath)
			return
		}
		if (normalizedPath === '/canvas.html') {
			return serveDevHtml(
				req,
				res,
				normalizedPath,
				html => injectDevCanvasMeta(html, shellOrigin),
				{
					'Content-Security-Policy': `frame-ancestors ${shellOrigin}`,
				},
			)
		}
		const isPreviewAsset =
			(normalizedPath.startsWith('/chunks/') ||
				normalizedPath.startsWith('/assets/') ||
				normalizedPath.startsWith('/a11y/')) &&
			!normalizedPath.toLowerCase().endsWith('.html')
		if (isSafeAssetCssPath(normalizedPath.slice(1))) {
			return serveStatic(req, res, resolvedSiteDir, normalizedPath, {
				'Access-Control-Allow-Origin': shellOrigin,
			})
		}
		if (isPreviewAsset) {
			const extraHeaders = normalizedPath.toLowerCase().endsWith('.map')
				? SOURCE_MAP_HEADERS
				: undefined
			return serveStatic(req, res, resolvedSiteDir, normalizedPath, extraHeaders)
		}
		return sendText(res, 404, 'Not found')
	}

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const pathname = requestPathname(req)
		if (pathname === null) return sendText(res, 400, 'Bad request')
		if (req.method === 'POST') {
			if (
				pathname !== DEV_EPHEMERAL_PATH &&
				pathname !== DEV_SAVE_SOURCE_PATH &&
				pathname !== DEV_ACCEPT_BASELINE_PATH
			) {
				return sendText(res, 405, 'Method not allowed')
			}
			const problem = validateDevPostRequest(req.headers, boundHost, boundPort, sessionToken)
			if (problem) return sendJson(res, problem.status, { error: problem.error })
			if (pathname === DEV_EPHEMERAL_PATH) return handleEphemeralCompile(req, res)
			if (pathname === DEV_SAVE_SOURCE_PATH) return handleSaveSource(req, res)
			return handleAcceptBaseline(req, res)
		}
		if (req.method !== 'GET' && req.method !== 'HEAD')
			return sendText(res, 405, 'Method not allowed')
		if (pathname.split('/').includes('..')) {
			return sendText(res, 404, 'Not found')
		}
		let parsedHost: URL | undefined
		if (isLoopbackBind) {
			const hostCheck = validateDevHost(req.headers, boundHost, boundPort)
			if (!hostCheck.ok) return sendText(res, hostCheck.error.status, hostCheck.error.error)
			parsedHost = hostCheck.parsedHost
		}
		if (pathname === DEV_EVENTS_PATH) {
			if (parsedHost) {
				const originProblem = validateSameOriginHeader(req.headers.origin, parsedHost)
				if (originProblem) return sendText(res, originProblem.status, originProblem.error)
			}
			const fetchSite = req.headers['sec-fetch-site']
			if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
				return sendText(res, 403, 'Cross-site event stream rejected')
			}
			if (clients.size >= MAX_SSE_CLIENTS) {
				return sendText(res, 503, 'Too many event stream clients')
			}
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-store',
				Connection: 'keep-alive',
			})
			res.write(': connected\n\n')
			const active = [...activeEphemerals.values()]
				.filter(entry => ephemeralBuilds.has(entry.token))
				.map(ephemeralApplyPayload)
			res.write(
				`event: snapshot\ndata: ${JSON.stringify({ kind: 'snapshot', sessionId, active })}\n\n`,
			)
			clients.add(res)
			req.on('close', () => clients.delete(res))
			return
		}
		const normalizedPath = path.posix.normalize(pathname)
		const lowerPath = normalizedPath.toLowerCase()
		if (lowerPath === DEV_EPHEMERAL_PATH || lowerPath.startsWith(`${DEV_EPHEMERAL_PATH}/`)) {
			return sendText(res, 404, 'Not found')
		}
		if (isLoopbackBind) {
			if (
				lowerPath === '/canvas.html' ||
				lowerPath.startsWith('/chunks/') ||
				lowerPath.startsWith('/a11y/')
			) {
				return sendText(res, 404, 'Not found')
			}
			if (lowerPath.startsWith('/assets/')) {
				if (!docAssetPaths.has(normalizedPath)) return sendText(res, 404, 'Not found')
				return serveStatic(req, res, resolvedSiteDir, normalizedPath, DOC_ASSET_HEADERS)
			}
		}
		const isImgFallback = normalizedPath.startsWith('/img/') && lowerPath.endsWith('.webp')
		if (normalizedPath === `/${DIFF_FILE}` || isImgFallback) {
			const inSite = await openRegularFileInside(
				resolvedSiteDir,
				path.join(resolvedSiteDir, normalizedPath),
			)
			if (inSite) {
				await inSite.handle.close().catch(() => {})
				return serveStatic(req, res, resolvedSiteDir, normalizedPath)
			}
			const outDirPath = path.resolve(options.config.outDir)
			const outDirReal = await realpath(outDirPath).catch(() => null)
			if (outDirReal && outDirReal === outDirPath && isWithin(config.root, outDirReal)) {
				return serveStatic(req, res, outDirReal, normalizedPath)
			}
		}
		const isHtmlRoute = normalizedPath.endsWith('/') || lowerPath.endsWith('.html')
		if (!isHtmlRoute && !path.posix.extname(normalizedPath)) {
			const dirIndex = path.join(resolvedSiteDir, normalizedPath, 'index.html')
			if (
				isWithin(resolvedSiteDir, dirIndex) &&
				(await readRegularFileInside(resolvedSiteDir, dirIndex, MAX_STATIC_FILE_BYTES))
			) {
				const query = req.url?.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''
				res.writeHead(302, { Location: `${normalizedPath}/${query}`, 'Cache-Control': 'no-store' })
				res.end()
				return
			}
		}
		if (isHtmlRoute) {
			if (isLoopbackBind && parsedHost && parsedHost.host.toLowerCase() !== canonicalShellHost) {
				const location = canonicalRedirectTarget(shellOrigin, req.url, normalizedPath)
				res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' })
				res.end()
				return
			}
			if (!isLoopbackBind) {
				return serveStatic(req, res, resolvedSiteDir, normalizedPath, DEV_HTML_HEADERS)
			}
			return serveDevHtml(
				req,
				res,
				normalizedPath,
				html => injectDevShellMeta(html, { previewOrigin, devToken: sessionToken }),
				DEV_HTML_HEADERS,
			)
		}
		const extraHeaders = lowerPath.endsWith('.map') ? SOURCE_MAP_HEADERS : undefined
		return serveStatic(req, res, resolvedSiteDir, normalizedPath, extraHeaders)
	}

	await listenServer(server, options.port ?? 4173, options.host ?? '127.0.0.1')
	const address = server.address()
	if (address === null || typeof address === 'string') {
		await closeHttpServer(server)
		throw new Error('Dev server has no TCP address')
	}
	const host = address.family === 'IPv6' ? `[${address.address}]` : address.address
	boundHost = address.address
	boundPort = address.port
	shellOrigin = `http://${host}:${address.port}`
	canonicalShellHost = new URL(shellOrigin).host.toLowerCase()
	isLoopbackBind = LOOPBACK_HOSTS.has(normalizeHost(boundHost))

	if (isLoopbackBind) {
		const isolatedPreview = createServer((req, res) => {
			handlePreview(req, res).catch(() => {
				if (!res.headersSent) sendText(res, 500, 'Internal error')
				else res.destroy()
			})
		})
		previewServer = isolatedPreview
		const explicitPreviewPort = options.previewPort
		const autoPreviewPort = options.port === 0 || boundPort >= 65535 ? 0 : boundPort + 1
		try {
			if (explicitPreviewPort !== undefined) {
				await listenServer(isolatedPreview, explicitPreviewPort, address.address)
			} else if (autoPreviewPort !== 0) {
				try {
					await listenServer(isolatedPreview, autoPreviewPort, address.address)
				} catch (error) {
					if (!isPortUnavailable(error)) throw error
					await listenServer(isolatedPreview, 0, address.address)
				}
			} else {
				await listenServer(isolatedPreview, 0, address.address)
			}
		} catch (error) {
			await closeHttpServer(server)
			throw error
		}
		const previewAddress = isolatedPreview.address()
		if (previewAddress === null || typeof previewAddress === 'string') {
			await Promise.all([closeHttpServer(server), closeHttpServer(isolatedPreview)])
			throw new Error('Preview server has no TCP address')
		}
		const previewHost =
			previewAddress.family === 'IPv6' ? `[${previewAddress.address}]` : previewAddress.address
		previewBoundHost = previewAddress.address
		previewBoundPort = previewAddress.port
		previewOrigin = `http://${previewHost}:${previewAddress.port}`
	}

	await refreshWatchers()
	await polling

	let closing: Promise<void> | undefined
	const close = (): Promise<void> => {
		closing ??= (async () => {
			closed = true
			signal?.removeEventListener('abort', onAbort)
			clearTimeout(timer)
			clearTimeout(pollTimer)
			for (const w of watchers.values()) w.close()
			watchers.clear()
			for (const res of clients) res.end()
			clients.clear()
			for (const wake of compileWaiters.splice(0)) wake()
			ephemeralBuilds.clear()
			activeEphemerals.clear()
			await Promise.all([
				closeHttpServer(server),
				...(previewServer ? [closeHttpServer(previewServer)] : []),
			])
			await polling
			await building
			await baselineQueue
		})()
		return closing
	}
	const onAbort = () => void close()
	if (signal?.aborted) {
		await close()
		throw abortError(signal)
	}
	signal?.addEventListener('abort', onAbort, { once: true })
	return { url: `${shellOrigin}/`, previewUrl: `${previewOrigin || shellOrigin}/`, close }
}

const OVERRIDABLE = ['include', 'exclude', 'title', 'head', 'css', 'preview', 'renderers'] as const

function overridesOf(supplied: ResolvedConfig, disk: ResolvedConfig): Partial<ResolvedConfig> {
	const overrides: Partial<ResolvedConfig> = {}
	for (const key of OVERRIDABLE) {
		if (JSON.stringify(supplied[key]) !== JSON.stringify(disk[key])) {
			Object.assign(overrides, { [key]: supplied[key] })
		}
	}
	return overrides
}

function pluginNames(entry: unknown, depth = 0): string[] {
	if (Array.isArray(entry)) return depth > 8 ? [] : entry.flatMap(e => pluginNames(e, depth + 1))
	return isObject(entry) && typeof entry['name'] === 'string' ? [entry['name']] : []
}

function stripDiskPlugins(
	entry: ResolvedConfig['plugins'][number],
	onDiskNames: ReadonlySet<string>,
	diskEntries: ReadonlySet<unknown>,
	depth = 0,
): ResolvedConfig['plugins'][number] | undefined {
	if (!entry) return undefined
	if (Array.isArray(entry)) {
		if (depth > 8) return undefined
		const kept = entry
			.map(item => stripDiskPlugins(item, onDiskNames, diskEntries, depth + 1))
			.filter((item): item is NonNullable<typeof item> => item !== undefined)
		return kept.length > 0 ? kept : undefined
	}
	const names = pluginNames(entry)
	const keep = names.length > 0 ? names.every(n => !onDiskNames.has(n)) : !diskEntries.has(entry)
	return keep ? entry : undefined
}

function programmaticPlugins(
	supplied: ResolvedConfig,
	disk: ResolvedConfig,
): ResolvedConfig['plugins'] {
	const onDiskNames = new Set(disk.plugins.flatMap(p => pluginNames(p)))
	const diskEntries = new Set<unknown>(disk.plugins)
	return supplied.plugins
		.map(p => stripDiskPlugins(p, onDiskNames, diskEntries))
		.filter((p): p is NonNullable<typeof p> => p !== undefined)
}
