import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
	type DevExternal,
	INTERNAL_PREFIX,
	type PlaygroundVariantRecord,
	type Unit,
	type UnitOutput,
} from './bundle.js'
import {
	type GuardedRead,
	byteLimit,
	guardedReader,
	isWithin,
	ownModule,
	readRegularFile,
	toPosix,
} from './paths.js'
import { isSafeChunkPath } from './playground-manifest.js'

export interface GraphEntry {
	key: string
	hash: string
	path?: string
	guarded?: true
}

export interface UnitRecord {
	graphHash: string
	outputHash: string
	graph: GraphEntry[]
	entry: string
	css: string | null
	files: string[]
	chunks?: string[]
	externals?: Record<string, DevExternal>
	playground?: PlaygroundVariantRecord
}

interface SerializedUnitRecord {
	graphHash: string
	outputHash: string
	graph: number[]
	entry: string
	css: string | null
	files: string[]
	chunks?: string[]
	externals?: Record<string, DevExternal>
	playground?: PlaygroundVariantRecord
}

interface CacheIndex {
	version: 4
	key: string
	modules: GraphEntry[]
	units: Record<string, SerializedUnitRecord>
}

const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

async function renameWithRetry(from: string, to: string): Promise<void> {
	const maxAttempts = process.platform === 'win32' ? 6 : 1
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			await rename(from, to)
			return
		} catch (error) {
			const code =
				typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
			if (
				attempt >= maxAttempts ||
				typeof code !== 'string' ||
				!WINDOWS_RENAME_RETRY_CODES.has(code)
			) {
				throw error
			}
			await new Promise<void>(resolve => {
				setTimeout(resolve, attempt * 15)
			})
		}
	}
}
const OWN_DIR = path.dirname(ownModule('paths'))
const MAX_FS_CONCURRENCY = 64

export function sha256(data: string | Buffer): string {
	return createHash('sha256').update(data).digest('hex')
}

export class FileHasher {
	private readonly memo = new Map<string, Promise<string | null>>()
	private readonly existsMemo = new Map<string, Promise<boolean>>()
	private readonly guarded: GuardedRead
	private active = 0
	private readonly queue: Array<() => void> = []

	constructor(root: string) {
		this.guarded = guardedReader(root)
	}

	private async limit<T>(task: () => Promise<T>): Promise<T> {
		if (this.active >= MAX_FS_CONCURRENCY) {
			await new Promise<void>(resolve => {
				this.queue.push(resolve)
			})
		}
		this.active++
		try {
			return await task()
		} finally {
			this.active--
			this.queue.shift()?.()
		}
	}

	hash(file: string, guarded = false): Promise<string | null> {
		const memoKey = `${guarded ? 'guarded' : 'plain'}:${file}`
		let pending = this.memo.get(memoKey)
		if (!pending) {
			pending = this.limit(async () => {
				try {
					const data = guarded
						? await this.guarded(file, byteLimit(file))
						: await readRegularFile(file)
					return data ? sha256(data) : null
				} catch {
					return null
				}
			})
			this.memo.set(memoKey, pending)
		}
		return pending
	}

	exists(file: string): Promise<boolean> {
		let pending = this.existsMemo.get(file)
		if (!pending) {
			pending = this.limit(async () => {
				try {
					await access(file)
					return true
				} catch {
					return false
				}
			})
			this.existsMemo.set(file, pending)
		}
		return pending
	}
}

export function normalizeModuleId(id: string, root: string, ownDir = OWN_DIR): string {
	if (id.startsWith('\0')) return `virtual:${id.slice(1)}`
	if (isWithin(ownDir, id))
		return `glimpse:${toPosix(path.relative(ownDir, id)).replace(/\.ts$/, '.js')}`
	const posix = toPosix(id)
	const nm = posix.lastIndexOf('/node_modules/')
	if (nm !== -1) return posix.slice(nm + 1)
	if (isWithin(root, id)) return toPosix(path.relative(root, id))
	return posix
}

export async function createRecord(
	unit: Unit,
	out: UnitOutput,
	root: string,
	hasher: FileHasher,
	consumed: ReadonlyMap<string, string>,
	guardedFiles: ReadonlySet<string>,
): Promise<UnitRecord> {
	const graph: GraphEntry[] = []
	const seen = new Set<string>()
	for (const id of out.graph) {
		if (seen.has(id) || id.startsWith(INTERNAL_PREFIX)) continue
		seen.add(id)
		const key = normalizeModuleId(id, root)
		if (id.startsWith('\0')) {
			graph.push({ key, hash: sha256(out.virtual[id] ?? '') })
			continue
		}
		const file = id.replace(/[?#].*$/, '')
		const guarded = guardedFiles.has(file)
		const hash = consumed.get(file) ?? (await hasher.hash(file, guarded)) ?? 'missing'
		graph.push({ key, hash, path: file, ...(guarded ? { guarded: true as const } : {}) })
	}
	const sorted = graph.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
	const transformedParts = Object.entries(out.transformed)
		.map(([id, hash]) => `${normalizeModuleId(id, root)}\0${hash}`)
		.toSorted()
	return {
		graphHash: graphHash(unit.key, sorted),
		outputHash: sha256(`${out.cssHash}\n${transformedParts.join('\n')}`),
		graph: sorted,
		entry: out.entry,
		css: out.css,
		files: out.files,
		chunks: out.chunks,
		...(out.externals ? { externals: out.externals } : {}),
		...(out.playground ? { playground: out.playground } : {}),
	}
}

const BUNDLER_INTERNAL = /^virtual:(?:glimpse-internal:|rolldown\/)/
const NON_SINGLETON_ASSET_RE =
	/\.(?:css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i

export function sharedModuleKeys(record: UnitRecord): string[] {
	return record.graph
		.filter(
			g =>
				!g.key.startsWith('glimpse:') &&
				!BUNDLER_INTERNAL.test(g.key) &&
				!(g.guarded === true && NON_SINGLETON_ASSET_RE.test(g.key)),
		)
		.map(g => g.key)
}

function graphHash(unitKey: string, graph: GraphEntry[]): string {
	return sha256(`${unitKey}\n${graph.map(g => `${g.key}\0${g.hash}`).join('\n')}`)
}

export async function isFresh(
	unitKey: string,
	record: UnitRecord,
	hasher: FileHasher,
	filesDir: string,
): Promise<boolean> {
	if (graphHash(unitKey, record.graph) !== record.graphHash) return false
	const fileChecks = await Promise.all(record.files.map(f => hasher.exists(path.join(filesDir, f))))
	if (fileChecks.some(ok => !ok)) return false
	const checks = await Promise.all(
		record.graph
			.filter((entry): entry is GraphEntry & { path: string } => entry.path !== undefined)
			.map(async entry => (await hasher.hash(entry.path, entry.guarded)) === entry.hash),
	)
	return checks.every(Boolean)
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)
const isString = (v: unknown): v is string => typeof v === 'string'

const isDevExternal = (v: unknown): v is DevExternal =>
	isObject(v) &&
	isString(v['entry']) &&
	!v['entry'].split('/').includes('..') &&
	(v['format'] === 'es' || v['format'] === 'cjs')

const isPlaygroundVariantRecord = (v: unknown): v is PlaygroundVariantRecord =>
	isObject(v) &&
	isSafeChunkPath(v['renderer']) &&
	isObject(v['imports']) &&
	Object.values(v['imports']).every(isSafeChunkPath)

const isGraphEntry = (g: unknown): g is GraphEntry =>
	isObject(g) &&
	isString(g['key']) &&
	isString(g['hash']) &&
	(g['path'] === undefined || isString(g['path'])) &&
	(g['guarded'] === undefined || g['guarded'] === true)

function isSerializedUnitRecord(v: unknown, moduleCount: number): v is SerializedUnitRecord {
	if (
		!isObject(v) ||
		!isString(v['graphHash']) ||
		!isString(v['outputHash']) ||
		!isString(v['entry'])
	)
		return false
	if (v['css'] !== null && !isString(v['css'])) return false
	if (
		v['externals'] !== undefined &&
		(!isObject(v['externals']) || !Object.values(v['externals']).every(isDevExternal))
	)
		return false
	if (v['playground'] !== undefined && !isPlaygroundVariantRecord(v['playground'])) return false
	if (
		v['chunks'] !== undefined &&
		(!Array.isArray(v['chunks']) ||
			!v['chunks'].every(f => isString(f) && !f.split('/').includes('..')))
	)
		return false
	const { graph, files } = v
	return (
		Array.isArray(files) &&
		files.every(f => isString(f) && !f.split('/').includes('..')) &&
		Array.isArray(graph) &&
		graph.every(
			idx => typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < moduleCount,
		)
	)
}

export class BuildCache {
	readonly filesDir: string
	private readonly indexFile: string

	private constructor(
		dir: string,
		private readonly key: string,
		readonly units: Record<string, UnitRecord>,
	) {
		this.filesDir = path.join(dir, 'files')
		this.indexFile = path.join(dir, 'index.json')
	}

	static async open(dir: string, key: string): Promise<BuildCache> {
		let parsed: unknown
		try {
			parsed = JSON.parse(await readFile(path.join(dir, 'index.json'), 'utf8'))
		} catch {}
		const units: Record<string, UnitRecord> = {}
		if (
			isObject(parsed) &&
			parsed['version'] === 4 &&
			parsed['key'] === key &&
			Array.isArray(parsed['modules']) &&
			parsed['modules'].every(isGraphEntry) &&
			isObject(parsed['units'])
		) {
			const modules = parsed['modules']
			for (const [unit, record] of Object.entries(parsed['units'])) {
				if (!isSerializedUnitRecord(record, modules.length)) continue
				const graph: GraphEntry[] = []
				for (const idx of record.graph) {
					const entry = modules[idx]
					if (entry) graph.push(entry)
				}
				if (graph.length !== record.graph.length) continue
				units[unit] = { ...record, graph }
			}
		}
		return new BuildCache(dir, key, units)
	}

	async save(units: Map<string, UnitRecord>): Promise<void> {
		const modules: GraphEntry[] = []
		const moduleIndex = new Map<string, number>()
		const indexOf = (entry: GraphEntry): number => {
			const dedupKey = `${entry.key}\0${entry.hash}\0${entry.path ?? ''}\0${entry.guarded ? '1' : '0'}`
			let idx = moduleIndex.get(dedupKey)
			if (idx === undefined) {
				idx = modules.length
				modules.push(entry)
				moduleIndex.set(dedupKey, idx)
			}
			return idx
		}
		const serializedUnits: Record<string, SerializedUnitRecord> = {}
		for (const [unit, record] of units) {
			serializedUnits[unit] = {
				...record,
				graph: record.graph.map(indexOf),
			}
		}
		const index: CacheIndex = {
			version: 4,
			key: this.key,
			modules,
			units: serializedUnits,
		}
		await mkdir(path.dirname(this.indexFile), { recursive: true })
		const tmp = `${this.indexFile}.${process.pid}.${randomUUID()}.tmp`
		try {
			await writeFile(tmp, JSON.stringify(index))
			await renameWithRetry(tmp, this.indexFile)
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => {})
			throw error
		}
		const keep = new Set([...units.values()].flatMap(u => u.files))
		const stored = await readdir(this.filesDir, { recursive: true, withFileTypes: true }).catch(
			() => [],
		)
		await Promise.all(
			stored
				.filter(d => d.isFile())
				.map(d => path.join(d.parentPath, d.name))
				.filter(f => !keep.has(toPosix(path.relative(this.filesDir, f))))
				.map(f => rm(f, { force: true })),
		)
	}
}
