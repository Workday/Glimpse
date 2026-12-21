import { type ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { PassThrough, type Readable } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
	KILL_GRACE_MS,
	POST_KILL_TIMEOUT_MS,
	devtoolsUrl,
	findChrome,
	launchChrome,
	terminate,
} from '../src/chrome.js'
import { captureTargets } from '../src/capture.js'
import { ENVIRONMENTS } from '../src/manifest.js'
import { createProject } from './helpers.js'

type FakeMode = 'ready' | 'fail' | 'silent' | 'split-url' | 'noisy-stderr' | 'wrapper'

function fakeChromeScript(port: number, mode: FakeMode): string {
	return `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { connect } from 'node:net'

const mode = ${JSON.stringify(mode)}
let childPid = null
if (mode === 'wrapper') {
	const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
	childPid = child.pid ?? null
}
const report = JSON.stringify({
	pid: process.pid,
	childPid,
	argv: process.argv.slice(2),
	env: Object.keys(process.env),
})
const socket = connect(${port}, '127.0.0.1', () => {
	if (mode === 'split-url') {
		socket.write(report + '\\n')
		process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-', () => {
			socket.write('PART1\\n')
		})
		return
	}
	socket.end(report)
})
if (mode === 'split-url') {
	socket.setEncoding('utf8')
	let reply = ''
	socket.on('data', chunk => {
		reply += chunk
		if (reply.includes('GO\\n')) {
			process.stderr.write('123\\n')
			socket.end()
		}
	})
}
socket.on('close', () => {
	if (mode === 'fail') {
		process.stderr.write('boom \\u001b[31mred\\u001b[0m\\n')
		process.exit(3)
	}
	if (mode === 'split-url') return
	if (mode === 'noisy-stderr') {
		const line = '[0101/000000:WARNING] ' + 'x'.repeat(1000) + '\\n'
		for (let i = 0; i < 80; i++) process.stderr.write(line)
		process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/after-noise\\n')
		return
	}
	if (mode !== 'silent') {
		process.stderr.write('[0101/000000:ERROR] noise\\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-123\\n')
	}
})
setInterval(() => {}, 1000)
`
}

interface Launch {
	pid: number
	childPid: number | null
	argv: string[]
	env: string[]
}

const isStringArray = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every(item => typeof item === 'string')

function decodeLaunch(raw: unknown): Launch {
	if (typeof raw !== 'object' || raw === null) throw new Error('expected launch payload')
	const pid: unknown = Reflect.get(raw, 'pid')
	const childPid: unknown = Reflect.get(raw, 'childPid')
	const argv: unknown = Reflect.get(raw, 'argv')
	const env: unknown = Reflect.get(raw, 'env')
	if (
		typeof pid !== 'number' ||
		(childPid !== null && typeof childPid !== 'number') ||
		!isStringArray(argv) ||
		!isStringArray(env)
	)
		throw new Error('malformed launch payload')
	return { pid, childPid, argv, env }
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllEnvs()
})

async function fakeChrome(mode: FakeMode = 'ready') {
	const launches: Launch[] = []
	const waiters: (() => void)[] = []
	const server = createServer(socket => {
		let data = ''
		let recorded = false
		socket.setEncoding('utf8')
		const record = (raw: string) => {
			if (recorded) return
			recorded = true
			launches.push(decodeLaunch(JSON.parse(raw)))
			for (const wake of waiters.splice(0)) wake()
		}
		socket.on('data', (chunk: string) => {
			data += chunk
			if (mode === 'split-url' && data.includes('PART1\n')) {
				const [firstLine = ''] = data.split('\n')
				record(firstLine)
				socket.write('GO\n')
			}
		})
		socket.on('end', () => record(data.split('\n')[0] ?? data))
	})
	await new Promise<void>(resolve => {
		server.listen(0, '127.0.0.1', resolve)
	})
	onTestFinished(
		() =>
			new Promise<void>(resolve => {
				server.close(() => resolve())
			}),
	)
	const address = server.address()
	const port = typeof address === 'object' && address ? address.port : 0
	const root = await createProject({
		'chrome.mjs': fakeChromeScript(port, mode),
		'plain.txt': 'not a binary\n',
	})
	const binary = path.join(root, 'chrome.mjs')
	await chmod(binary, 0o755)
	const launched = async (): Promise<Launch> => {
		while (launches.length === 0)
			await new Promise<void>(resolve => {
				waiters.push(resolve)
			})
		return launches[0] ?? { pid: 0, childPid: null, argv: [], env: [] }
	}
	return { root, binary, launched, launches }
}

const userDataDir = (argv: string[]) =>
	argv.find(a => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? ''

function output(stream: Readable | null, text: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let seen = ''
		stream?.on('data', (chunk: Buffer) => {
			seen += chunk.toString('utf8')
			if (seen.includes(text)) resolve()
		})
		stream?.once('end', () => reject(new Error(`stream ended before ${JSON.stringify(text)}`)))
	})
}

function spawnNode(script: string): ChildProcess {
	const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
	onTestFinished(() => {
		child.kill('SIGKILL')
	})
	return child
}

const exitSignal = (child: ChildProcess) =>
	new Promise<NodeJS.Signals | null>(resolve => {
		child.once('exit', (_code, signal) => resolve(signal))
	})

function stubProcessGroupAlive(pid: number) {
	const realKill = process.kill.bind(process)
	const spy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
		if (target === -pid && signal === 0) return true
		return realKill(target, signal)
	})
	return {
		restore() {
			spy.mockRestore()
			try {
				realKill(-pid, 'SIGKILL')
			} catch {}
		},
	}
}

const IS_WIN32 = process.platform === 'win32'
const executableTarget = (fake: string) => (IS_WIN32 ? process.execPath : fake)

describe('findChrome', () => {
	it('validates explicit and environment-provided executables', async () => {
		const { root, binary: fakeBinary } = await fakeChrome()
		const binary = executableTarget(fakeBinary)
		await expect(findChrome('--remote-debugging-port=1')).rejects.toThrow('Invalid --chrome')
		await expect(findChrome(path.join(root, 'plain.txt'))).rejects.toThrow(
			'--chrome is not an executable file',
		)
		await expect(findChrome(root)).rejects.toThrow('--chrome is not an executable file')
		expect(await findChrome(binary)).toEqual({ path: binary, pinned: true })

		vi.stubEnv('GLIMPSE_CHROME', binary)
		vi.stubEnv('GLIMPSE_CHROME_PINNED', undefined)
		expect(await findChrome(undefined)).toEqual({ path: binary, pinned: false })
		vi.stubEnv('GLIMPSE_CHROME_PINNED', '1')
		expect(await findChrome(undefined)).toEqual({ path: binary, pinned: true })
		vi.stubEnv('GLIMPSE_CHROME', path.join(root, 'missing'))
		await expect(findChrome(undefined)).rejects.toThrow('GLIMPSE_CHROME is not an executable file')
	})
})

describe.skipIf(IS_WIN32)('local Chrome notice', () => {
	it('explains local rendering differences only when the CI opt-out is unset', async () => {
		const { binary, root } = await fakeChrome('fail')
		vi.stubEnv('GLIMPSE_CHROME', binary)
		const target = {
			example: 'button',
			framework: 'wc',
			environment: ENVIRONMENTS[0],
			manifestHash: 'hash',
			states: [],
		}
		const messages: string[] = []
		const capture = () =>
			captureTargets([target], {
				siteDir: root,
				basePath: '/',
				store: root,
				log: message => messages.push(message),
			})

		vi.stubEnv('GLIMPSE_CHROME_PINNED', undefined)
		await expect(capture()).rejects.toThrow('Chrome exited before DevTools was ready')
		expect(messages).toEqual([expect.stringMatching(/Chrome versions.*operating systems/)])
		expect(messages[0]).not.toMatch(/pinned|GLIMPSE_CHROME/i)

		vi.stubEnv('GLIMPSE_CHROME_PINNED', '1')
		messages.length = 0
		await expect(capture()).rejects.toThrow('Chrome exited before DevTools was ready')
		expect(messages).toEqual([])
	})
})

describe.skipIf(IS_WIN32)('launchChrome', () => {
	it('launches isolated headless Chrome with only allowlisted env vars and removes its profile on close', async () => {
		const { binary, launched } = await fakeChrome()
		for (const name of [
			'DATABASE_URL',
			'HTTP_PROXY',
			'API_TOKEN_FILE',
			'GITHUB_TOKEN',
			'GH_HOST',
			'NPM_CONFIG_REGISTRY',
			'AWS_PROFILE',
			'AUTHORIZATION',
			'COOKIE_JAR',
			'SERVICE_API_KEY',
			'DB_PASSWORD',
			'CLIENT_SECRET',
			'UNRELATED_CUSTOM_VAR',
		])
			vi.stubEnv(name, 'sensitive')
		vi.stubEnv('LANG', 'en_US.UTF-8')

		const chrome = await launchChrome(binary, { allowHostPort: '127.0.0.1:43210' })
		expect(chrome.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/abc-123')
		const { argv, env } = await launched()
		expect(argv).toEqual(
			expect.arrayContaining([
				'--headless=new',
				'--remote-debugging-port=0',
				'--disable-gpu',
				'--no-first-run',
				'--disable-extensions',
				'--disable-background-networking',
				'--hide-scrollbars',
				'--force-color-profile=srgb',
				'--font-render-hinting=none',
				'--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
				'--disable-quic',
				'--proxy-bypass-list=<-loopback>;127.0.0.1:43210',
				'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
			]),
		)
		expect(argv).not.toContain('--no-sandbox')
		expect(argv.some(a => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(a))).toBe(true)
		const profileDir = userDataDir(argv)
		expect((await stat(profileDir)).isDirectory()).toBe(true)
		expect(
			JSON.parse(await readFile(path.join(profileDir, 'Default', 'Preferences'), 'utf8')),
		).toEqual({
			webrtc: { ip_handling_policy: 'disable_non_proxied_udp' },
		})
		expect(env).toContain('PATH')
		expect(env).toContain('LANG')
		for (const leaked of [
			'DATABASE_URL',
			'HTTP_PROXY',
			'API_TOKEN_FILE',
			'GITHUB_TOKEN',
			'GH_HOST',
			'NPM_CONFIG_REGISTRY',
			'AWS_PROFILE',
			'AUTHORIZATION',
			'COOKIE_JAR',
			'SERVICE_API_KEY',
			'DB_PASSWORD',
			'CLIENT_SECRET',
			'UNRELATED_CUSTOM_VAR',
			'GLIMPSE_CHROME_NO_SANDBOX',
		]) {
			expect(env).not.toContain(leaked)
		}

		await chrome.close()
		await expect(stat(userDataDir(argv))).rejects.toThrow('ENOENT')
	})

	it('passes --no-sandbox only when GLIMPSE_CHROME_NO_SANDBOX=1 is set', async () => {
		const { binary, launched } = await fakeChrome()
		vi.stubEnv('GLIMPSE_CHROME_NO_SANDBOX', '1')
		const chrome = await launchChrome(binary)
		const { argv, env } = await launched()
		expect(argv).toContain('--no-sandbox')
		expect(env).not.toContain('GLIMPSE_CHROME_NO_SANDBOX')
		await chrome.close()
	})

	it('waits for complete lines when the DevTools URL spans stderr chunks', async () => {
		const stderr = new PassThrough()
		const fakeChild = Object.assign(new EventEmitter(), { stderr })
		let resolved: string | undefined
		const reading = devtoolsUrl(fakeChild).then(url => {
			resolved = url
			return url
		})
		stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-')
		await Promise.resolve()
		expect(resolved).toBeUndefined()
		stderr.write('123\n')
		await expect(reading).resolves.toBe('ws://127.0.0.1:9222/devtools/browser/abc-123')

		const { binary } = await fakeChrome('split-url')
		const chrome = await launchChrome(binary)
		try {
			expect(chrome.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/abc-123')
		} finally {
			await chrome.close()
		}
	})

	it('finds the DevTools URL after more than 64 KiB of startup stderr output', async () => {
		const { binary } = await fakeChrome('noisy-stderr')
		const chrome = await launchChrome(binary)
		try {
			expect(chrome.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/after-noise')
		} finally {
			await chrome.close()
		}
	})

	it('terminates wrapper descendants when closing Chrome', async () => {
		const { binary, launched } = await fakeChrome('wrapper')
		const chrome = await launchChrome(binary)
		const { pid, childPid, argv } = await launched()
		expect(childPid).toBeTypeOf('number')
		const descendant = Number(childPid)
		expect(() => process.kill(descendant, 0)).not.toThrow()

		await chrome.close()
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
		expect(() => process.kill(descendant, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
		await expect(stat(userDataDir(argv))).rejects.toThrow('ENOENT')
	})

	it('surfaces sanitized stderr when Chrome exits before DevTools is ready', async () => {
		const { binary, launched } = await fakeChrome('fail')
		await expect(launchChrome(binary)).rejects.toThrow(
			/^Chrome exited before DevTools was ready \(3\):\nboom red$/,
		)
		await expect(stat(userDataDir((await launched()).argv))).rejects.toThrow('ENOENT')
	})

	it('kills the child and removes its profile when aborted mid-launch', async () => {
		const { binary, launched, launches } = await fakeChrome('silent')
		const aborted = new AbortController()
		aborted.abort()
		await expect(launchChrome(binary, { signal: aborted.signal })).rejects.toThrow('aborted')
		expect(launches).toEqual([])

		const controller = new AbortController()
		const launching = launchChrome(binary, { signal: controller.signal })
		const { pid, argv } = await launched()
		controller.abort(new Error('stop'))
		await expect(launching).rejects.toThrow('stop')
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
		await expect(stat(userDataDir(argv))).rejects.toThrow('ENOENT')
	})
})

function fakeChildProcess(pid: number, exitOnKill = false) {
	const exitListeners = new Set<() => void>()
	const killed: (NodeJS.Signals | number | undefined)[] = []
	const emitExit = (code: number | null, sig: NodeJS.Signals | null) => {
		child.exitCode = code
		child.signalCode = sig
		const snapshot = [...exitListeners]
		exitListeners.clear()
		for (const listener of snapshot) listener()
	}
	const child = {
		pid,
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(sig?: NodeJS.Signals | number) {
			killed.push(sig)
			if (exitOnKill) emitExit(null, typeof sig === 'string' ? sig : 'SIGKILL')
			return true
		},
		once(_event: 'exit', listener: () => void) {
			exitListeners.add(listener)
		},
		off(_event: 'exit', listener: () => void) {
			exitListeners.delete(listener)
		},
	}
	return { child, killed, emitExit }
}

describe('terminate', () => {
	describe.skipIf(IS_WIN32)('POSIX signals and process groups', () => {
		it('stops a cooperative child with SIGTERM', async () => {
			const child = spawnNode("console.log('ready'); setInterval(() => {}, 1000)")
			await output(child.stdout, 'ready')
			const exited = exitSignal(child)
			await terminate(child)
			expect(await exited).toBe('SIGTERM')
		})

		it('escalates to SIGKILL after the grace window when SIGTERM is ignored', async () => {
			const child = spawnNode(
				"process.on('SIGTERM', () => console.log('ignored')); console.log('ready'); setInterval(() => {}, 1000)",
			)
			await output(child.stdout, 'ready')
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			const exited = exitSignal(child)
			const ignored = output(child.stdout, 'ignored')
			const stopping = terminate(child)
			await ignored
			expect(child.exitCode).toBeNull()
			vi.advanceTimersByTime(2_000)
			expect(await exited).toBe('SIGKILL')
			await stopping
		})

		it('bounds post-SIGKILL waiting and still cleans up profile and proxy if process group stays alive', async () => {
			const { binary, launched } = await fakeChrome()
			const chrome = await launchChrome(binary, { allowHostPort: '127.0.0.1:43210' })
			const { pid, argv } = await launched()
			const profileDir = userDataDir(argv)
			const stub = stubProcessGroupAlive(pid)
			vi.useFakeTimers({
				toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
			})
			try {
				let done = false
				const closing = (async () => {
					await chrome.close()
					done = true
				})()
				await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
				expect(done).toBe(false)
				await vi.advanceTimersByTimeAsync(POST_KILL_TIMEOUT_MS)
				await closing
				expect(done).toBe(true)
				await expect(stat(profileDir)).rejects.toThrow('ENOENT')
			} finally {
				stub.restore()
			}
		})
	})

	it('terminates the Windows process tree with taskkill directly without parent-only SIGTERM', async () => {
		const { child, killed, emitExit } = fakeChildProcess(4242)
		const commands: { file: string; args: readonly string[] }[] = []
		await terminate(child, {
			platform: 'win32',
			processGroup: true,
			runCommand: (file, args) => {
				commands.push({ file, args })
				emitExit(0, null)
				return Promise.resolve({ stdout: '', stderr: '' })
			},
		})
		expect(commands).toEqual([{ file: 'taskkill', args: ['/T', '/F', '/PID', '4242'] }])
		expect(killed).toEqual([])
	})

	it('falls back to SIGKILL on Windows only when taskkill fails', async () => {
		const { child, killed } = fakeChildProcess(5151, true)
		await terminate(child, {
			platform: 'win32',
			runCommand: () => Promise.reject(new Error('taskkill unavailable')),
		})
		expect(killed).toEqual(['SIGKILL'])
	})

	it('waits for taskkill to settle on Windows even when parent exit fires immediately', async () => {
		const { child, killed, emitExit } = fakeChildProcess(6161)
		const taskkill = Promise.withResolvers<void>()
		let resolved = false
		const stopping = (async () => {
			await terminate(child, {
				platform: 'win32',
				runCommand: () => {
					emitExit(0, null)
					return taskkill.promise
				},
			})
			resolved = true
		})()
		await Promise.resolve()
		expect(resolved).toBe(false)
		taskkill.resolve()
		await stopping
		expect(resolved).toBe(true)
		expect(killed).toEqual([])
	})

	it('triggers SIGKILL fallback on Windows before the watchdog when taskkill times out', async () => {
		const { child, killed } = fakeChildProcess(7171)
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		let resolved = false
		let commandTimeout: number | undefined
		const stopping = (async () => {
			await terminate(child, {
				platform: 'win32',
				runCommand: (_cmd, _args, opts) => {
					commandTimeout = opts.timeout
					return new Promise((_, reject) => {
						setTimeout(() => reject(new Error('taskkill timed out')), opts.timeout)
					})
				},
			})
			resolved = true
		})()
		expect(commandTimeout).toBeDefined()
		const timeout = Number(commandTimeout)
		expect(timeout).toBeLessThan(POST_KILL_TIMEOUT_MS)
		await vi.advanceTimersByTimeAsync(timeout - 1)
		expect(killed).toEqual([])
		expect(resolved).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(killed).toEqual(['SIGKILL'])
		expect(resolved).toBe(false)
		await vi.advanceTimersByTimeAsync(POST_KILL_TIMEOUT_MS - timeout - 1)
		expect(resolved).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await stopping
		expect(resolved).toBe(true)
		expect(killed).toEqual(['SIGKILL'])
	})
})
