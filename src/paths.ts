import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { type FileHandle, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GlimpseError, throwIfAborted } from './errors.js'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(SRC_DIR, '..')
export const SHELL_DIR = path.join(PACKAGE_ROOT, 'dist', 'shell')
export const BUNDLED_SKILLS = ['glimpse', 'glimpse-migrate-storybook'].map(name => ({
	name,
	file: path.join(PACKAGE_ROOT, 'skills', name, 'SKILL.md'),
}))

export function ownModule(relativeWithoutExtension: string): string {
	const js = path.join(SRC_DIR, `${relativeWithoutExtension}.js`)
	return existsSync(js) ? js : path.join(SRC_DIR, `${relativeWithoutExtension}.ts`)
}

export function toPosix(p: string): string {
	return p.split(path.sep).join('/')
}

export function isWithin(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate)
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

export function assertSafeArg(value: string, label: string): void {
	if (value.length === 0 || value.startsWith('-') || value.includes('\0')) {
		throw new GlimpseError(`Invalid ${label}: ${JSON.stringify(value)}`)
	}
}

async function realpathLenient(target: string): Promise<string> {
	const missing: string[] = []
	let current = target
	for (;;) {
		try {
			return path.join(await realpath(current), ...missing.toReversed())
		} catch {
			const parent = path.dirname(current)
			if (parent === current) return target
			missing.push(path.basename(current))
			current = parent
		}
	}
}

export async function resolveInside(
	root: string,
	base: string,
	target: string,
	label: string,
): Promise<string> {
	assertSafeArg(target, label)
	const resolved = path.resolve(base, target)
	if (!isWithin(root, resolved)) {
		throw new GlimpseError(`${label} escapes the project root: ${JSON.stringify(target)}`)
	}
	const real = await realpathLenient(resolved)
	if (!isWithin(root, real)) {
		throw new GlimpseError(`${label} resolves outside the project root: ${JSON.stringify(target)}`)
	}
	return real
}

export const MAX_SOURCE_BYTES = 1024 * 1024
export const MAX_TEXT_BYTES = 5 * 1024 * 1024
export const MAX_ASSET_BYTES = 25 * 1024 * 1024

export const byteLimit = (file: string) =>
	/\.(?:css|html?)$/i.test(file) ? MAX_TEXT_BYTES : MAX_ASSET_BYTES

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0
const READ_FLAGS = constants.O_RDONLY | NONBLOCK
const READ_NOFOLLOW_FLAGS = constants.O_RDONLY | NOFOLLOW | NONBLOCK
const TMP_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW | NONBLOCK
const READ_CHUNK_BYTES = 64 * 1024

export async function readHandleBounded(fh: FileHandle, maxBytes: number): Promise<Buffer | null> {
	const chunks: Buffer[] = []
	let total = 0
	for (;;) {
		const size = Math.min(READ_CHUNK_BYTES, maxBytes - total + 1)
		const buf = Buffer.allocUnsafe(size)
		const { bytesRead } = await fh.read(buf, 0, size, null)
		if (bytesRead === 0) break
		total += bytesRead
		if (total > maxBytes) return null
		chunks.push(bytesRead === size ? buf : buf.subarray(0, bytesRead))
	}
	return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, total)
}

export async function readRegularFile(
	file: string,
	maxBytes = MAX_ASSET_BYTES,
): Promise<Buffer | null> {
	let fh: FileHandle | undefined
	try {
		fh = await open(file, READ_FLAGS)
		const info = await fh.stat()
		if (!info.isFile() || info.size > maxBytes) return null
		return await readHandleBounded(fh, maxBytes)
	} catch {
		return null
	} finally {
		await fh?.close().catch(() => {})
	}
}

export type GuardedRead = (file: string, maxBytes: number) => Promise<Buffer | null>

export function guardedReader(root: string): GuardedRead {
	const rawBases = [root]
	const nodeModulesDirs: string[] = []
	for (let dir = root; ; dir = path.dirname(dir)) {
		const nm = path.join(dir, 'node_modules')
		rawBases.push(nm)
		nodeModulesDirs.push(nm)
		if (path.dirname(dir) === dir) break
	}
	let resolvedBases: Promise<string[]> | null = null
	const getBases = () =>
		(resolvedBases ??= Promise.all(
			rawBases.map(async base => {
				try {
					return await realpath(base)
				} catch {
					return base
				}
			}),
		))
	const verifiedPackages = new Map<string, Promise<boolean>>()
	const isLinkedPackage = (real: string): Promise<boolean> => {
		const parts = real.split(path.sep)
		const nmIdx = parts.lastIndexOf('node_modules')
		if (nmIdx < 0 || nmIdx + 1 >= parts.length) return Promise.resolve(false)
		const first = parts[nmIdx + 1] ?? ''
		const pkgSegments = first.startsWith('@') ? parts.slice(nmIdx + 1, nmIdx + 3) : [first]
		if (pkgSegments.length === 0 || pkgSegments.some(s => s === '' || s === '.' || s === '..'))
			return Promise.resolve(false)
		const pkgRealDir = parts.slice(0, nmIdx + 1 + pkgSegments.length).join(path.sep)
		const cached = verifiedPackages.get(pkgRealDir)
		if (cached) return cached
		const check = (async () => {
			for (const nm of nodeModulesDirs) {
				try {
					const target = await realpath(path.join(nm, ...pkgSegments))
					if (target === pkgRealDir) return true
				} catch {
					// Package not installed at this ancestor node_modules
				}
			}
			return false
		})()
		verifiedPackages.set(pkgRealDir, check)
		return check
	}
	return async (file, maxBytes) => {
		const label = toPosix(path.relative(root, file))
		let real: string
		try {
			real = await realpath(file)
		} catch {
			return null
		}
		const bases = await getBases()
		if (!bases.some(base => isWithin(base, real)) && !(await isLinkedPackage(real))) {
			throw new GlimpseError(`Refusing to bundle ${label}: it resolves outside the project`)
		}
		let fh: FileHandle | undefined
		try {
			fh = await open(real, READ_FLAGS)
			const info = await fh.stat()
			if (!info.isFile()) throw new GlimpseError(`Refusing to bundle ${label}: not a regular file`)
			if (info.size > maxBytes) {
				throw new GlimpseError(`Refusing to bundle ${label}: larger than ${maxBytes} bytes`)
			}
			const data = await readHandleBounded(fh, maxBytes)
			if (data === null) {
				throw new GlimpseError(`Refusing to bundle ${label}: larger than ${maxBytes} bytes`)
			}
			return data
		} finally {
			await fh?.close().catch(() => {})
		}
	}
}

function errorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
	return typeof error.code === 'string' ? error.code : undefined
}

async function writeChunks(
	fh: FileHandle,
	data: string | Buffer | Iterable<string | Buffer>,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (typeof data === 'string' || Buffer.isBuffer(data)) {
		throwIfAborted(signal)
		await fh.writeFile(data)
		return
	}
	for (const chunk of data) {
		throwIfAborted(signal)
		const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
		let written = 0
		while (written < buf.length) {
			const { bytesWritten } = await fh.write(buf, written, buf.length - written)
			written += bytesWritten
		}
	}
}

const tempFilePath = (dir: string) => path.join(dir, `.glimpse-${process.pid}-${randomUUID()}.tmp`)

const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function renameWithRetry(from: string, to: string): Promise<void> {
	const maxAttempts = process.platform === 'win32' ? 6 : 1
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			await rename(from, to)
			return
		} catch (error) {
			const code = errorCode(error)
			if (attempt >= maxAttempts || !code || !WINDOWS_RENAME_RETRY_CODES.has(code)) {
				throw error
			}
			await new Promise<void>(resolve => {
				setTimeout(resolve, attempt * 15)
			})
		}
	}
}

export interface WriteAtomicOptions {
	signal?: AbortSignal | undefined
}

export async function writeFileAtomicInside(
	root: string,
	file: string,
	data: string | Buffer | Iterable<string | Buffer>,
	options: WriteAtomicOptions = {},
): Promise<void> {
	const { signal } = options
	throwIfAborted(signal)
	const rootPath = path.resolve(root)
	const rootInfo = await lstat(rootPath).catch(() => null)
	if (rootInfo && (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())) {
		throw new GlimpseError(`Refusing to write through ${root}: not a real directory`)
	}
	if (!rootInfo) {
		if ((await realpathLenient(rootPath)) !== rootPath) {
			throw new GlimpseError(`Refusing to write through ${root}: not a real directory`)
		}
		await mkdir(rootPath, { recursive: true })
	}
	const rootReal = await realpath(rootPath)
	if (rootReal !== rootPath) {
		throw new GlimpseError(`Refusing to write through ${root}: not a real directory`)
	}
	const target = path.resolve(file)
	if (!isWithin(rootReal, target)) {
		throw new GlimpseError(`Refusing to write outside ${rootReal}`)
	}
	const parentDir = path.dirname(target)
	const parentReal = await realpathLenient(parentDir)
	if (!isWithin(rootReal, parentReal)) {
		throw new GlimpseError(`Refusing to write outside ${rootReal}`)
	}
	await mkdir(parentReal, { recursive: true })
	const targetPath = path.join(parentReal, path.basename(target))
	const targetInfo = await lstat(targetPath).catch((error: unknown) => {
		if (errorCode(error) === 'ENOENT') return null
		throw error
	})
	if (targetInfo && (targetInfo.isSymbolicLink() || !targetInfo.isFile())) {
		throw new GlimpseError(
			`Refusing to overwrite ${toPosix(path.relative(rootReal, target))}: not a regular file`,
		)
	}
	throwIfAborted(signal)

	const tmp = tempFilePath(parentReal)
	let renamed = false
	let fh: FileHandle | undefined
	try {
		fh = await open(tmp, TMP_FLAGS, 0o666)
		await writeChunks(fh, data, signal)
		throwIfAborted(signal)
		if (process.platform === 'win32') {
			await fh.close()
			fh = undefined
		}
		await renameWithRetry(tmp, targetPath)
		renamed = true
	} finally {
		await fh?.close().catch(() => {})
		if (!renamed) await rm(tmp, { force: true }).catch(() => {})
	}
}

export interface OpenedRegularFile {
	handle: FileHandle
	path: string
	size: number
}

export async function openRegularFileInside(
	root: string,
	file: string,
	maxBytes = MAX_ASSET_BYTES,
): Promise<OpenedRegularFile | null> {
	const rootPath = path.resolve(root)
	let rootReal: string
	try {
		const rootInfo = await lstat(rootPath)
		if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null
		rootReal = await realpath(rootPath)
	} catch {
		return null
	}
	if (rootReal !== rootPath) return null
	const candidate = path.resolve(file)
	if (!isWithin(rootPath, candidate)) return null
	let fh: FileHandle | undefined
	try {
		fh = await open(candidate, READ_NOFOLLOW_FLAGS)
		const st = await fh.stat()
		if (!st.isFile() || st.size > maxBytes) {
			await fh.close().catch(() => {})
			return null
		}
		const resolved = await realpath(candidate)
		if (!isWithin(rootReal, resolved)) {
			await fh.close().catch(() => {})
			return null
		}
		return { handle: fh, path: resolved, size: st.size }
	} catch {
		await fh?.close().catch(() => {})
		return null
	}
}

export async function readRegularFileInside(
	root: string,
	file: string,
	maxBytes = MAX_ASSET_BYTES,
): Promise<Buffer | null> {
	const opened = await openRegularFileInside(root, file, maxBytes)
	if (!opened) return null
	try {
		return await readHandleBounded(opened.handle, maxBytes)
	} catch {
		return null
	} finally {
		await opened.handle.close().catch(() => {})
	}
}

export async function realFileInside(root: string, file: string): Promise<string | null> {
	const opened = await openRegularFileInside(root, file, Number.MAX_SAFE_INTEGER)
	if (!opened) return null
	await opened.handle.close().catch(() => {})
	return opened.path
}

export async function readFileInside(
	root: string,
	file: string,
	maxBytes = MAX_SOURCE_BYTES,
): Promise<string> {
	return (await readBytesInside(root, file, maxBytes)).toString('utf8')
}

export async function readBytesInside(
	root: string,
	file: string,
	maxBytes = MAX_SOURCE_BYTES,
): Promise<Buffer> {
	const real = await realpath(file)
	if (!isWithin(root, real)) throw new GlimpseError(`Refusing to read outside the project: ${file}`)
	let fh: FileHandle | undefined
	try {
		fh = await open(real, READ_FLAGS)
		const info = await fh.stat()
		if (!info.isFile()) throw new GlimpseError(`Not a file: ${file}`)
		if (info.size > maxBytes) throw new GlimpseError(`File too large (${info.size} bytes): ${file}`)
		const data = await readHandleBounded(fh, maxBytes)
		if (data === null) throw new GlimpseError(`File too large (> ${maxBytes} bytes): ${file}`)
		return data
	} finally {
		await fh?.close().catch(() => {})
	}
}
