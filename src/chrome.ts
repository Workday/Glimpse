import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { type Server, createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { onAbort } from './cdp.js'
import { GlimpseError, abortError, sanitizeMessage } from './errors.js'
import { assertSafeArg } from './paths.js'

export interface ChromeBinary {
	path: string
	pinned: boolean
}

export interface Chrome {
	wsUrl: string
	close(): Promise<void>
}

export interface LaunchChromeOptions {
	allowHostPort?: string | undefined
	signal?: AbortSignal | undefined
}

const execFileAsync = promisify(execFile)
const POSIX = process.platform !== 'win32'
export const KILL_GRACE_MS = 2_000
export const POST_KILL_TIMEOUT_MS = 5_000
const GROUP_POLL_MS = 25
const LAUNCH_TIMEOUT_MS = 30_000
const MAX_STDERR = 64 * 1024
const DEVTOOLS_URL =
	/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)\s*$/
const ALLOWED_ENV = new Set([
	'PATH',
	'HOME',
	'TMPDIR',
	'TMP',
	'TEMP',
	'LANG',
	'LC_ALL',
	'LC_CTYPE',
	'DISPLAY',
	'XDG_RUNTIME_DIR',
	'DBUS_SESSION_BUS_ADDRESS',
	'USER',
	'LOGNAME',
	'SYSTEMROOT',
	'WINDIR',
	'LOCALAPPDATA',
	'APPDATA',
	'SSL_CERT_FILE',
])

export const CHROME_FLAGS = [
	'--headless=new',
	'--remote-debugging-port=0',
	'--disable-gpu',
	'--no-first-run',
	'--no-default-browser-check',
	'--disable-extensions',
	'--disable-background-networking',
	'--disable-background-timer-throttling',
	'--disable-backgrounding-occluded-windows',
	'--disable-renderer-backgrounding',
	'--disable-component-update',
	'--disable-sync',
	'--metrics-recording-only',
	'--mute-audio',
	'--hide-scrollbars',
	'--force-color-profile=srgb',
	'--font-render-hinting=none',
]

const PLATFORM_BINARIES: Partial<Record<NodeJS.Platform, string[]>> = {
	darwin: [
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Chromium.app/Contents/MacOS/Chromium',
	],
	win32: [
		'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
		'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
	],
}
const PATH_NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']
const WINDOWS_EXECUTABLE = /\.(?:exe|com)$/i

export function chromeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(([name]) => ALLOWED_ENV.has(name.toUpperCase())),
	)
}

async function isExecutable(file: string): Promise<boolean> {
	if (!POSIX && !WINDOWS_EXECUTABLE.test(file)) return false
	try {
		if (!(await stat(file)).isFile()) return false
		await access(file, constants.X_OK)
		return true
	} catch {
		return false
	}
}

async function requireExecutable(file: string, label: string): Promise<string> {
	assertSafeArg(file, label)
	const resolved = path.resolve(file)
	if (!(await isExecutable(resolved)))
		throw new GlimpseError(`${label} is not an executable file: ${JSON.stringify(file)}`)
	return resolved
}

export async function findChrome(explicit: string | undefined): Promise<ChromeBinary | null> {
	if (explicit !== undefined)
		return { path: await requireExecutable(explicit, '--chrome'), pinned: true }
	const { env } = process
	const pinned = env['GLIMPSE_CHROME_PINNED'] === '1'
	const fromEnv = env['GLIMPSE_CHROME']
	if (fromEnv) return { path: await requireExecutable(fromEnv, 'GLIMPSE_CHROME'), pinned }
	const dirs = (env['PATH'] ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir))
	const candidates = [
		...(PLATFORM_BINARIES[process.platform] ?? []),
		...dirs.flatMap(dir => PATH_NAMES.map(name => path.join(dir, name))),
	]
	for (const candidate of candidates) {
		if (await isExecutable(candidate)) return { path: candidate, pinned }
	}
	return null
}

function signalProcess(
	child: Pick<ChildProcess, 'pid' | 'kill'>,
	sig: NodeJS.Signals,
	processGroup: boolean,
	posix: boolean,
): void {
	const { pid } = child
	if (pid !== undefined && processGroup && posix) {
		try {
			process.kill(-pid, sig)
			return
		} catch {}
	}
	try {
		child.kill(sig)
	} catch {}
}

function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0)
		return true
	} catch (error) {
		return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM'
	}
}

export interface TerminateOptions {
	processGroup?: boolean
	platform?: NodeJS.Platform
	runCommand?: (
		file: string,
		args: readonly string[],
		options: { timeout: number },
	) => Promise<unknown>
}

export interface TerminatableChild {
	readonly pid?: number | undefined
	readonly exitCode: number | null
	readonly signalCode: NodeJS.Signals | null
	kill(signal?: NodeJS.Signals | number): boolean
	once(event: 'exit', listener: () => void): unknown
	off(event: 'exit', listener: () => void): unknown
}

export function terminate(child: TerminatableChild, options: TerminateOptions = {}): Promise<void> {
	const { pid } = child
	const platform = options.platform ?? process.platform
	const posix = platform !== 'win32'
	const processGroup = Boolean(options.processGroup && posix)
	const childDone = child.exitCode !== null || child.signalCode !== null
	if (pid === undefined || (childDone && (!processGroup || !groupAlive(pid)))) {
		return Promise.resolve()
	}
	if (!posix) {
		const runCommand = options.runCommand ?? execFileAsync
		return new Promise(resolve => {
			let settled = false
			let exited = childDone
			let taskkillDone = false
			let fallbackSent = false
			let hardTimer: NodeJS.Timeout | undefined
			const killFallback = () => {
				if (exited || fallbackSent) return
				fallbackSent = true
				try {
					child.kill('SIGKILL')
				} catch {}
			}
			const finish = () => {
				if (settled) return
				settled = true
				if (hardTimer) clearTimeout(hardTimer)
				child.off('exit', onExit)
				resolve()
			}
			const check = () => {
				if (exited && taskkillDone) finish()
			}
			const onExit = () => {
				exited = true
				check()
			}
			child.once('exit', onExit)
			hardTimer = setTimeout(() => {
				killFallback()
				finish()
			}, POST_KILL_TIMEOUT_MS)
			hardTimer.unref()
			void (async () => {
				try {
					await runCommand('taskkill', ['/T', '/F', '/PID', String(pid)], {
						timeout: Math.max(1, POST_KILL_TIMEOUT_MS - 500),
					})
					taskkillDone = true
					check()
				} catch {
					taskkillDone = true
					if (!settled) killFallback()
					check()
				}
			})()
		})
	}
	return new Promise(resolve => {
		let exited = childDone
		let settled = false
		let poll: NodeJS.Timeout | undefined
		let hardTimer: NodeJS.Timeout | undefined
		const finish = () => {
			if (settled) return
			settled = true
			clearTimeout(graceTimer)
			if (hardTimer) clearTimeout(hardTimer)
			if (poll) clearInterval(poll)
			child.off('exit', onExit)
			resolve()
		}
		const checkGroup = () => {
			if (exited && (!processGroup || !groupAlive(pid))) finish()
		}
		const startPolling = () => {
			if (!settled && processGroup && !poll) {
				poll = setInterval(checkGroup, GROUP_POLL_MS)
				poll.unref()
			}
		}
		const onExit = () => {
			exited = true
			checkGroup()
			startPolling()
		}
		const graceTimer = setTimeout(() => {
			if (settled) return
			signalProcess(child, 'SIGKILL', processGroup, posix)
			hardTimer = setTimeout(finish, POST_KILL_TIMEOUT_MS)
			hardTimer.unref()
			checkGroup()
			startPolling()
		}, KILL_GRACE_MS)
		graceTimer.unref()
		if (!exited) child.once('exit', onExit)
		signalProcess(child, 'SIGTERM', processGroup, posix)
		if (exited) onExit()
	})
}

async function startBlackholeProxy(): Promise<{ port: number; close(): Promise<void> }> {
	const server: Server = createServer(socket => socket.destroy())
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject)
			resolve()
		})
	})
	const address = server.address()
	if (address === null || typeof address === 'string') {
		server.close()
		throw new Error('Blackhole proxy has no TCP address')
	}
	return {
		port: address.port,
		close: () =>
			new Promise<void>(resolve => {
				server.close(() => resolve())
			}),
	}
}

async function writeProfilePreferences(userDataDir: string): Promise<void> {
	const profileDir = path.join(userDataDir, 'Default')
	await mkdir(profileDir, { recursive: true })
	// Chromium enforces WebRTC non-proxied UDP disabling via profile preferences in addition to CLI flags.
	await writeFile(
		path.join(profileDir, 'Preferences'),
		JSON.stringify({ webrtc: { ip_handling_policy: 'disable_non_proxied_udp' } }),
	)
}

export async function launchChrome(
	binary: string,
	options: LaunchChromeOptions = {},
): Promise<Chrome> {
	const { allowHostPort, signal } = options
	if (signal?.aborted) throw abortError(signal)
	const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'glimpse-chrome-'))
	let proxy: { port: number; close(): Promise<void> } | undefined
	try {
		if (signal?.aborted) throw abortError(signal)
		if (allowHostPort) {
			await writeProfilePreferences(userDataDir)
			if (signal?.aborted) throw abortError(signal)
			proxy = await startBlackholeProxy()
		}
		if (signal?.aborted) throw abortError(signal)
	} catch (error) {
		await proxy?.close().catch(() => {})
		await rm(userDataDir, { recursive: true, force: true })
		throw error
	}
	const egressFlags =
		allowHostPort && proxy
			? [
					'--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
					'--disable-quic',
					`--proxy-server=http://127.0.0.1:${proxy.port}`,
					`--proxy-bypass-list=<-loopback>;${allowHostPort}`,
					'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
				]
			: []
	const sandboxFlags = process.env['GLIMPSE_CHROME_NO_SANDBOX'] === '1' ? ['--no-sandbox'] : []
	const child = spawn(
		binary,
		[
			...CHROME_FLAGS,
			...sandboxFlags,
			...egressFlags,
			`--user-data-dir=${userDataDir}`,
			'about:blank',
		],
		{
			stdio: ['ignore', 'ignore', 'pipe'],
			env: chromeEnv(process.env),
			detached: POSIX,
		},
	)
	let closing: Promise<void> | undefined
	const close = () =>
		(closing ??= (async () => {
			try {
				await terminate(child, { processGroup: POSIX })
			} finally {
				await proxy?.close().catch(() => {})
				await rm(userDataDir, { recursive: true, force: true, maxRetries: 3 })
			}
		})())
	try {
		const wsUrl = await devtoolsUrl(child, signal)
		return { wsUrl, close }
	} catch (error) {
		await close()
		throw error
	}
}

export interface DevtoolsSource {
	stderr: Readable | null
	once(
		event: 'exit',
		listener: (code: number | null, signal: NodeJS.Signals | null) => void,
	): unknown
	once(event: 'error', listener: (error: Error) => void): unknown
	off(
		event: 'exit',
		listener: (code: number | null, signal: NodeJS.Signals | null) => void,
	): unknown
	off(event: 'error', listener: (error: Error) => void): unknown
}

export function devtoolsUrl(child: DevtoolsSource, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) return Promise.reject(abortError(signal))
	return new Promise((resolve, reject) => {
		const decoder = new StringDecoder('utf8')
		let tail = ''
		let pendingLine = ''
		const settle = (error: Error | undefined, url = '') => {
			clearTimeout(timer)
			offAbort()
			child.off('exit', onExit)
			child.off('error', onError)
			child.stderr?.off('data', onData)
			child.stderr?.off('end', onEnd)
			child.stderr?.resume()
			if (error) reject(error)
			else resolve(url)
		}
		const detail = () => {
			const recent = sanitizeMessage(tail).trim().slice(-2000)
			return recent ? `:\n${recent}` : ''
		}
		const checkLine = (line: string): boolean => {
			const url = DEVTOOLS_URL.exec(line)?.[1]
			if (!url) return false
			settle(undefined, url)
			return true
		}
		const onData = (chunk: Buffer) => {
			const text = decoder.write(chunk)
			tail = (tail + text).slice(-MAX_STDERR)
			const lines = (pendingLine + text).split(/\r\n|\n|\r/)
			pendingLine = (lines.pop() ?? '').slice(-MAX_STDERR)
			for (const line of lines) {
				if (checkLine(line)) return
			}
		}
		const onEnd = () => {
			const rest = decoder.end()
			tail = (tail + rest).slice(-MAX_STDERR)
			checkLine(pendingLine + rest)
		}
		const onExit = (code: number | null, sig: NodeJS.Signals | null) =>
			settle(
				new GlimpseError(`Chrome exited before DevTools was ready (${sig ?? code})${detail()}`),
			)
		const onError = (error: Error) =>
			settle(new GlimpseError(`Could not start Chrome: ${sanitizeMessage(error.message)}`))
		const timer = setTimeout(
			() =>
				settle(
					new GlimpseError(
						`Chrome did not expose DevTools within ${LAUNCH_TIMEOUT_MS}ms${detail()}`,
					),
				),
			LAUNCH_TIMEOUT_MS,
		)
		const offAbort = onAbort(signal, settle)
		child.stderr?.on('data', onData)
		child.stderr?.once('end', onEnd)
		child.once('exit', onExit)
		child.once('error', onError)
	})
}
