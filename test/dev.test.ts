import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { watch } from 'node:fs'
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { type Server, createServer, request } from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Plugin } from 'rolldown'
import { type TestContext, afterAll, describe, expect, it, vi } from 'vitest'
import { sha256 } from '../src/cache.js'
import { imagePath } from '../src/capture.js'
import { loadConfig } from '../src/config.js'
import {
	type DevServer,
	MAX_BASELINE_QUEUE_DEPTH,
	MAX_EPHEMERAL_BODY_BYTES,
	startDevServer,
	validateDevPostRequest,
} from '../src/dev.js'
import { DIFF_FILE } from '../src/diff-report.js'
import {
	MAX_ACCEPT_BASELINE_BATCH,
	SNAPSHOT_FILE,
	type acceptBaseline,
	decodeSnapshot,
	formatDiffReport,
} from '../src/snapshot.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

vi.mock('node:fs', async importOriginal => {
	const fs = await importOriginal<{ watch: typeof watch }>()
	return { ...fs, watch: vi.fn<typeof watch>(fs.watch) }
})

const acceptBaselineGates = new Map<string, () => Promise<void>>()

vi.mock('../src/snapshot.js', async importOriginal => {
	const snapshot = await importOriginal<{ acceptBaseline: typeof acceptBaseline }>()
	return {
		...snapshot,
		acceptBaseline: async (...args: Parameters<typeof acceptBaseline>) => {
			const gate = acceptBaselineGates.get(args[0].root)
			if (gate) {
				acceptBaselineGates.delete(args[0].root)
				await gate()
			}
			return snapshot.acceptBaseline(...args)
		},
	}
})

function waitForStatusCount(
	requests: readonly Promise<{ status: number; body: string }>[],
	status: number,
	expected: number,
): Promise<void> {
	let seen = 0
	const done = Promise.withResolvers<void>()
	for (const pending of requests) {
		void (async () => {
			const res = await pending
			if (res.status === status && ++seen === expected) done.resolve()
		})()
	}
	return done.promise
}

class TestWatcher extends EventEmitter {
	close = vi.fn<() => void>()
	ref() {
		return this
	}
	unref() {
		return this
	}
}

function failWatch(failure: string, error: Error, initial: TestWatcher[]) {
	return () => {
		if (failure === 'sync') throw error
		const watcher = new TestWatcher()
		initial.push(watcher)
		queueMicrotask(() => watcher.emit('error', error))
		return watcher
	}
}

function waitForSse(url: URL, events: string[]) {
	const reload = Promise.withResolvers<void>()
	const sse = request({
		host: url.hostname,
		port: url.port,
		path: '/__glimpse/events',
		method: 'GET',
		agent: false,
	})
	const connected = new Promise<void>(resolve => {
		sse.on('response', res => {
			res.setEncoding('utf8')
			res.on('data', (chunk: string) => {
				events.push(chunk)
				if (chunk.includes(': connected')) resolve()
				if (chunk.includes('event: reload')) reload.resolve()
			})
		})
	})
	sse.end()
	return { sse, connected, reload: reload.promise }
}

function sendChunkedPost(
	url: URL,
	rawPath: string,
	totalBytes: number,
	token: string,
): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path: rawPath,
				method: 'POST',
				headers: {
					Host: url.host,
					'Content-Type': 'application/json',
					'Transfer-Encoding': 'chunked',
					'X-Glimpse-Token': token,
				},
				agent: false,
			},
			res => {
				res.resume()
				res.on('end', () => resolve(res.statusCode ?? 0))
			},
		)
		req.on('error', reject)
		const chunk = 'a'.repeat(64 * 1024)
		const count = Math.ceil(totalBytes / chunk.length)
		for (let i = 0; i < count; i++) req.write(chunk)
		req.end()
	})
}

const run = promisify(execFile)

const openServers = new Set<DevServer>()
afterAll(() => Promise.all([...openServers].map(srv => srv.close())))

function trackServer(srv: DevServer, onFinished: TestContext['onTestFinished']): DevServer {
	openServers.add(srv)
	onFinished(async () => {
		if (!openServers.delete(srv)) return
		await srv.close()
	})
	return srv
}

async function closeTrackedServer(srv: DevServer): Promise<void> {
	openServers.delete(srv)
	await srv.close()
}

function extractPageJson(html: string): Record<string, unknown> {
	const match = /<script type="application\/json" id="glimpse-page">([\s\S]*?)<\/script>/.exec(html)
	if (!match?.[1]) throw new Error('Missing glimpse-page JSON script')
	return parseJsonRecord(match[1])
}

async function start(onFinished: TestContext['onTestFinished'], files = BUTTON_PROJECT) {
	const root = await createProject(files)
	const devServer = trackServer(
		await startDevServer({ config: await loadConfig({ root }), port: 0 }),
		onFinished,
	)
	const url = new URL(devServer.url)
	const previewUrl = new URL(devServer.previewUrl)
	const index = await rawGet(url, '/')
	const rawToken = extractPageJson(index.body)['devToken']
	const token = typeof rawToken === 'string' ? rawToken : ''
	return { root, url, previewUrl, token, server: devServer }
}

function rawGet(
	url: URL,
	rawPath: string,
	method = 'GET',
	headers?: Record<string, string>,
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: url.hostname, port: url.port, path: rawPath, method, headers, agent: false },
			res => {
				let body = ''
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => (body += chunk))
				res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
			},
		)
		req.on('error', reject)
		req.end()
	})
}

interface EventStream {
	next(text: string, from?: number): Promise<void>
	nextAfter(text: string, from?: number): Promise<number>
	mark(): number
}

function openEvents(url: URL): Promise<EventStream> {
	return new Promise((resolve, reject) => {
		let buffer = ''
		const waiters: { text: string; from: number; resolve: (end: number) => void }[] = []
		const req = request(
			{ host: url.hostname, port: url.port, path: '/__glimpse/events', agent: false },
			res => {
				if (res.headers['content-type'] !== 'text/event-stream') {
					reject(new Error('not an event stream'))
					return
				}
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => {
					buffer += chunk
					for (let i = waiters.length - 1; i >= 0; i--) {
						const waiter = waiters[i]
						if (!waiter) continue
						const idx = buffer.indexOf(waiter.text, waiter.from)
						if (idx !== -1) {
							waiters.splice(i, 1)
							waiter.resolve(idx + waiter.text.length)
						}
					}
				})
				const stream: EventStream = {
					next: (text, from = 0) => stream.nextAfter(text, from).then(() => undefined),
					nextAfter: (text, from = 0) =>
						new Promise<number>(done => {
							const idx = buffer.indexOf(text, from)
							if (idx !== -1) done(idx + text.length)
							else waiters.push({ text, from, resolve: done })
						}),
					mark: () => buffer.length,
				}
				if (process.platform === 'darwin') {
					setTimeout(() => resolve(stream), 150)
				} else {
					resolve(stream)
				}
			},
		)
		req.on('error', reject)
		req.end()
	})
}

async function waitForReload<T>(
	events: EventStream,
	from: number,
	read: () => Promise<T>,
	matches: (value: T) => boolean,
): Promise<T> {
	let cursor = from
	for (;;) {
		cursor = await events.nextAfter('event: reload', cursor)
		const value = await read()
		if (matches(value)) return value
	}
}

const portOf = (address: ReturnType<Server['address']>) =>
	typeof address === 'object' && address ? address.port : 0
const watchers = () => process.getActiveResourcesInfo().filter(r => r === 'FSEventWrap').length

const programmatic: Plugin = {
	name: 'programmatic',
	transform: code => code.replaceAll('plugin-marker-raw', 'plugin-marker-applied'),
}

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

describe('dev server', () => {
	it.concurrent(
		'serves the built site with no-store caching and isolated preview origin',
		async ({ onTestFinished }) => {
			const { root, url, previewUrl, token } = await start(onTestFinished)
			expect(previewUrl.origin).not.toBe(url.origin)
			expect(token).toMatch(/^[0-9a-f]{48}$/)

			const index = await rawGet(url, '/')
			expect(index.status).toBe(200)
			expect(index.headers).toMatchObject({
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff',
				'content-security-policy': "frame-ancestors 'self'",
			})
			expect(index.body).toContain('/__glimpse/events')
			expect(extractPageJson(index.body)).toMatchObject({
				dev: true,
				previewOrigin: previewUrl.origin,
				devToken: token,
			})
			// Session token is never written to disk in the dev cache site directory
			const diskIndex = await readFile(
				path.join(root, '.glimpse-cache/dev/site/index.html'),
				'utf8',
			)
			expect(diskIndex).not.toContain(token)

			const page = await rawGet(url, '/docs/docs-button.html')
			expect(page.body).toContain(
				`href="${previewUrl.origin}/canvas.html?id=docs-button--basic&amp;fw=react">Open example</a>`,
			)
			expect(page.body).toContain('/__glimpse/events')
			expect(extractPageJson(page.body)).toMatchObject({
				dev: true,
				previewOrigin: previewUrl.origin,
				devToken: token,
			})
			const [, shellSrc] = must(/src="\.\.\/(shell\/shell\.js\?v=\w+)"/.exec(page.body))
			const shell = await rawGet(url, `/${shellSrc}`)
			expect([shell.status, shell.headers['content-type']]).toEqual([
				200,
				'text/javascript; charset=utf-8',
			])
			const styles = await rawGet(url, '/shell/shell.css')
			expect([styles.status, styles.headers['content-type']]).toEqual([
				200,
				'text/css; charset=utf-8',
			])
			expect(JSON.parse((await rawGet(url, '/glimpse-data.json')).body)).toMatchObject({
				schema: 1,
				docs: [{ id: 'docs-button' }],
			})
			const manifest = await rawGet(url, '/glimpse-manifest.json')
			expect(manifest.headers['content-type']).toBe('application/json; charset=utf-8')
			const llms = await rawGet(url, '/llms.txt')
			expect([llms.status, llms.headers['content-type']]).toEqual([
				200,
				'text/plain; charset=utf-8',
			])
			expect(llms.body).toContain('- [Button](./docs/docs-button.md)')
			const docMd = await rawGet(url, '/docs/docs-button.md')
			expect([docMd.status, docMd.headers['content-type']]).toEqual([
				200,
				'text/markdown; charset=utf-8',
			])
			expect(docMd.body).toContain('# Button')
			expect(docMd.body).toContain('```tsx')

			// canvas.html is served from previewUrl (not shell url), with shellOrigin meta and no token/SSE
			expect((await rawGet(url, '/canvas.html')).status).toBe(404)
			expect((await rawGet(url, '/Canvas.html')).status).toBe(404)
			const canvas = await rawGet(previewUrl, '/canvas.html')
			expect(canvas.status).toBe(200)
			expect(canvas.headers['content-security-policy']).toBe(`frame-ancestors ${url.origin}`)
			expect(canvas.body).toContain(`<meta name="glimpse-shell-origin" content="${url.origin}">`)
			expect(canvas.body).not.toContain(token)
			expect(canvas.body).not.toContain('/__glimpse/events')
			expect((await rawGet(previewUrl, '/canvas.html', 'HEAD')).body).toBe('')

			// External dev source maps are served from previewUrl with application/json + no-store and isolated from shell url
			const runtimeEntry = must(/"runtime":\s*\{\s*"entry":\s*"([^"]+)"/.exec(manifest.body)?.[1])
			const mapPath = `/${runtimeEntry}.map`
			expect((await rawGet(url, mapPath)).status).toBe(404)
			const mapRes = await rawGet(previewUrl, mapPath)
			expect(mapRes.status).toBe(200)
			expect(mapRes.headers['content-type']).toBe('application/json; charset=utf-8')
			expect(mapRes.headers['cache-control']).toBe('no-store')
			expect(JSON.parse(mapRes.body)).toMatchObject({ version: 3 })

			// Lazy per-doc source chunks are served from shell url and blocked on previewUrl
			const srcRes = await rawGet(url, '/sources/docs-button.json')
			expect(srcRes.status).toBe(200)
			expect(srcRes.headers['content-type']).toBe('application/json; charset=utf-8')
			expect(srcRes.headers['cache-control']).toBe('no-store')
			expect(JSON.parse(srcRes.body)).toMatchObject({
				'docs-button--basic': {
					vue: '<template><button>{{ label }}</button></template>\n',
				},
			})
			expect((await rawGet(previewUrl, '/sources/docs-button.json')).status).toBe(404)
		},
	)

	it.concurrent(
		'streams empty static files cleanly without range errors',
		async ({ onTestFinished }) => {
			const { root, url } = await start(onTestFinished)
			await writeProject(root, { '.glimpse-cache/dev/site/empty.txt': '' })
			const res = await rawGet(url, '/empty.txt')
			expect(res.status).toBe(200)
			expect(res.headers['content-length']).toBe('0')
			expect(res.body).toBe('')
		},
	)

	it.concurrent('contains file serving to the site directory', async ({ onTestFinished }) => {
		const { root, url } = await start(onTestFinished)
		const outside = await createProject({ 'secret.txt': 'top secret' })
		await symlink(
			path.join(outside, 'secret.txt'),
			path.join(root, '.glimpse-cache/dev/site/leak.txt'),
		)
		for (const probe of [
			'/../../package.json',
			'/%2e%2e/%2e%2e/package.json',
			'/..%2f..%2fpackage.json',
			'/leak.txt',
			'/chunks',
		]) {
			const res = await rawGet(url, probe)
			expect([probe, res.status, res.body]).toEqual([probe, 404, 'Not found'])
		}
		expect((await rawGet(url, '/%E0%A4%A')).status).toBe(400)
		expect((await rawGet(url, '/%00')).status).toBe(400)
		expect((await rawGet(url, '/', 'POST')).status).toBe(405)
	})

	it.skipIf(process.platform === 'win32')('refuses to serve FIFOs', async ({ onTestFinished }) => {
		const { root, url } = await start(onTestFinished)
		await run('mkfifo', [path.join(root, '.glimpse-cache/dev/site/pipe.txt')])
		const res = await rawGet(url, '/pipe.txt')
		expect([res.status, res.body]).toEqual([404, 'Not found'])
	})

	it('rebuilds on change and tells open pages to reload over SSE', async ({ onTestFinished }) => {
		const { root, url } = await start(onTestFinished)
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, {
			'docs/button.glimpse.md': '# Renamed button\n\n```glimpse\nsrc: ./examples/Basic\n```\n',
		})
		const html = await waitForReload(
			events,
			mark,
			() => rawGet(url, '/docs/docs-button.html'),
			res => res.body.includes('Renamed button'),
		)
		expect(html.body).toContain('Renamed button')
		expect((await rawGet(url, '/llms.txt')).body).toContain(
			'- [Renamed button](./docs/docs-button.md)',
		)
		expect((await rawGet(url, '/docs/docs-button.md')).body).toContain('# Renamed button')
	})

	it.for([
		{ kind: 'sync', count: 0 },
		{ kind: 'async', count: 2 },
	])(
		'recovers live reload after $kind EMFILE and releases watchers and polling',
		async ({ kind, count }, { onTestFinished }) => {
			const root = await createProject(BUTTON_PROJECT)
			const logs: string[] = []
			const before = watchers()
			const error = Object.assign(new Error('too many open files'), { code: 'EMFILE' })
			const initial: TestWatcher[] = []
			const mockWatch = vi.mocked(watch).mockClear()
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			onTestFinished(() => {
				mockWatch.mockReset()
				vi.useRealTimers()
			})
			mockWatch.mockImplementation(failWatch(kind, error, initial))
			const server = trackServer(
				await startDevServer({
					config: await loadConfig({ root }),
					port: 0,
					log: line => logs.push(line),
				}),
				onTestFinished,
			)
			const url = new URL(server.url)
			const events = waitForSse(url, [])
			await events.connected
			expect(initial).toHaveLength(count)
			for (const watcher of initial) expect(watcher.close).toHaveBeenCalledOnce()
			expect(logs.filter(line => line.includes('EMFILE'))).toEqual([
				expect.stringContaining(
					'warning: fs.watch failed (EMFILE) for ' +
						root +
						'. Switching live reload to bounded polling',
				),
			])
			await writeProject(root, {
				'docs/node_modules/ignored/index.js': 'ignored',
				'dist/ignored.js': 'ignored',
				'.glimpse-snapshots/ignored.json': '{}',
			})
			await vi.advanceTimersByTimeAsync(250)
			expect(vi.getTimerCount()).toBe(1)
			expect(mockWatch).toHaveBeenCalledTimes(2)
			const rootWatcher = new TestWatcher()
			const docsWatcher = new TestWatcher()
			const retried = Promise.withResolvers<void>()
			mockWatch
				.mockImplementationOnce(() => rootWatcher)
				.mockImplementationOnce(() => {
					retried.resolve()
					return docsWatcher
				})
			await writeProject(root, { 'docs/button.glimpse.md': '# Polling works\n' })
			await vi.advanceTimersByTimeAsync(300)
			await Promise.all([events.reload, retried.promise])
			expect((await rawGet(url, '/docs/docs-button.html')).body).toContain('Polling works')
			await vi.advanceTimersByTimeAsync(250)
			expect(vi.getTimerCount()).toBe(0)
			docsWatcher.emit('error', error)
			await Promise.resolve()
			expect(vi.getTimerCount()).toBe(1)
			expect(logs.filter(line => line.includes('EMFILE'))).toHaveLength(1)
			await closeTrackedServer(server)
			expect(vi.getTimerCount()).toBe(0)
			expect(docsWatcher.close).toHaveBeenCalledOnce()
			expect(rootWatcher.close).toHaveBeenCalledOnce()
			expect(watchers()).toBe(before)
		},
	)

	it.concurrent('shuts down on abort and refuses to start when already aborted', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const controller = new AbortController()
		const dev = await startDevServer({ config, port: 0, signal: controller.signal })
		const url = new URL(dev.url)
		const previewUrl = new URL(dev.previewUrl)
		expect((await rawGet(url, '/')).status).toBe(200)
		expect((await rawGet(previewUrl, '/canvas.html')).status).toBe(200)
		controller.abort()
		await dev.close()
		await expect(rawGet(url, '/')).rejects.toThrow(/ECONNREFUSED/)
		await expect(rawGet(previewUrl, '/canvas.html')).rejects.toThrow(/ECONNREFUSED/)
		await expect(startDevServer({ config, port: 0, signal: AbortSignal.abort() })).rejects.toThrow(
			/aborted/i,
		)
	})

	it('rejects on an occupied port without leaking watchers', async ({ onTestFinished }) => {
		const blocker = createServer()
		await new Promise<void>(resolve => {
			blocker.listen(0, '127.0.0.1', resolve)
		})
		onTestFinished(
			() =>
				new Promise<void>(resolve => {
					blocker.close(() => resolve())
				}),
		)
		const port = portOf(blocker.address())
		const config = await loadConfig({ root: await createProject(BUTTON_PROJECT) })
		const before = watchers()
		await expect(startDevServer({ config, port })).rejects.toThrow(/EADDRINUSE/)
		expect(watchers()).toBe(before)
	})
})

describe('dev config reload', () => {
	it('reloads glimpse.config on rebuild', async ({ onTestFinished }) => {
		const { root, url } = await start(onTestFinished, {
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { title: 'Before Title' }\n",
		})
		expect((await rawGet(url, '/')).body).toContain('Before Title')
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, { 'glimpse.config.mjs': "export default { title: 'After Title' }\n" })
		const res = await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('After Title'),
		)
		expect(res.body).toContain('After Title')
	})

	it('falls back to defaults when an auto-discovered config is deleted', async ({
		onTestFinished,
	}) => {
		const { root, url } = await start(onTestFinished, {
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { title: 'Disk Title' }\n",
		})
		expect((await rawGet(url, '/')).body).toContain('Disk Title')
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await rm(path.join(root, 'glimpse.config.mjs'))
		const body = (
			await waitForReload(
				events,
				mark,
				() => rawGet(url, '/'),
				r => r.body.includes('<title>Glimpse</title>'),
			)
		).body
		expect(body).toContain('<title>Glimpse</title>')
		expect(body).not.toContain('Disk Title')
	})

	it('live reloads when root index.glimpse.md is added, edited, and deleted', async ({
		onTestFinished,
	}) => {
		const { root, url, previewUrl } = await start(onTestFinished)
		const initial = (await rawGet(url, '/')).body
		expect(initial).toContain('"doc":null')

		const events = await openEvents(url)
		await events.next(': connected')

		const addMark = events.mark()
		await writeProject(root, {
			'index.glimpse.md': [
				'---',
				'title: Custom Home v1',
				'---',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Home Hero',
				'```',
				'',
			].join('\n'),
		})
		const added = (
			await waitForReload(
				events,
				addMark,
				() => rawGet(url, '/'),
				r => r.body.includes('Custom Home v1'),
			)
		).body
		expect(added).toContain('"doc":"index"')
		expect(added).toContain('Custom Home v1')
		expect(added).toContain(`href="${previewUrl.origin}/canvas.html?id=index--home-hero`)

		const editMark = events.mark()
		await writeProject(root, {
			'index.glimpse.md': '---\ntitle: Custom Home v2\n---\n\nUpdated body.\n',
		})
		const edited = (
			await waitForReload(
				events,
				editMark,
				() => rawGet(url, '/'),
				r => r.body.includes('Custom Home v2'),
			)
		).body
		expect(edited).toContain('Custom Home v2')
		expect(edited).toContain('Updated body.')

		const deleteMark = events.mark()
		await rm(path.join(root, 'index.glimpse.md'))
		const deleted = (
			await waitForReload(
				events,
				deleteMark,
				() => rawGet(url, '/'),
				r => r.body.includes('"doc":null'),
			)
		).body
		expect(deleted).toContain('"doc":null')
	})

	it('keeps programmatic overrides across rebuilds and config edits', async ({
		onTestFinished,
	}) => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { title: 'Disk Title' }\n",
		})
		const loaded = await loadConfig({ root })
		const server = trackServer(
			await startDevServer({ config: { ...loaded, title: 'Programmatic' }, port: 0 }),
			onTestFinished,
		)
		const url = new URL(server.url)
		const previewUrl = new URL(server.previewUrl)
		const events = await openEvents(url)
		await events.next(': connected')
		const docMark = events.mark()
		await writeProject(root, {
			'docs/button.glimpse.md': '# Edited\n\n```glimpse\nsrc: ./examples/Basic\n```\n',
		})
		await waitForReload(
			events,
			docMark,
			() => rawGet(url, '/docs/docs-button.html'),
			r => r.body.includes('Edited'),
		)
		expect((await rawGet(url, '/')).body).toContain('<title>Programmatic</title>')
		const configMark = events.mark()
		await writeProject(root, {
			'glimpse.config.mjs':
				'export default { title: \'Disk 2\', head: \'<meta name="v" content="2">\' }\n',
		})
		const canvas = (
			await waitForReload(
				events,
				configMark,
				() => rawGet(previewUrl, '/canvas.html'),
				r => r.body.includes('<meta name="v" content="2">'),
			)
		).body
		expect((await rawGet(url, '/')).body).toContain('<title>Programmatic</title>')
		expect(canvas).toContain('<meta name="v" content="2">')
	})

	it('reloads an explicitly named config passed via loadConfig({ configFile })', async ({
		onTestFinished,
	}) => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'custom.config.ts': "export default { title: 'Custom One' }\n",
		})
		const server = trackServer(
			await startDevServer({
				config: await loadConfig({ root, configFile: 'custom.config.ts' }),
				port: 0,
			}),
			onTestFinished,
		)
		const url = new URL(server.url)
		expect((await rawGet(url, '/')).body).toContain('<title>Custom One</title>')
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, { 'custom.config.ts': "export default { title: 'Custom Two' }\n" })
		const res = await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('<title>Custom Two</title>'),
		)
		expect(res.body).toContain('<title>Custom Two</title>')
	})

	it('follows a retargeted explicit config symlink on reload', async ({ onTestFinished }) => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'configs/a.mjs': "export default { title: 'Target A' }\n",
			'configs/b.mjs': "export default { title: 'Target B' }\n",
		})
		await symlink('configs/a.mjs', path.join(root, 'glimpse.custom.mjs'))
		const server = trackServer(
			await startDevServer({
				config: await loadConfig({ root, configFile: 'glimpse.custom.mjs' }),
				port: 0,
			}),
			onTestFinished,
		)
		const url = new URL(server.url)
		expect((await rawGet(url, '/')).body).toContain('<title>Target A</title>')
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await rm(path.join(root, 'glimpse.custom.mjs'))
		await symlink('configs/b.mjs', path.join(root, 'glimpse.custom.mjs'))
		const res = await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('<title>Target B</title>'),
		)
		expect(res.body).toContain('<title>Target B</title>')
	})

	it('keeps programmatic plugins after the config file changes', async ({ onTestFinished }) => {
		const root = await createProject({
			'docs/w.glimpse.md': '# W\n\n```glimpse\nsrc: ./examples/Basic.wc.ts\n```\n',
			'docs/examples/Basic.wc.ts': "export default () => 'plugin-marker-raw'\n",
			'glimpse.config.mjs': "export default { title: 'Disk' }\n",
		})
		const loaded = await loadConfig({ root })
		const server = trackServer(
			await startDevServer({
				config: { ...loaded, plugins: [...loaded.plugins, programmatic] },
				port: 0,
			}),
			onTestFinished,
		)
		const url = new URL(server.url)
		const previewUrl = new URL(server.previewUrl)
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, { 'glimpse.config.mjs': "export default { title: 'Disk 2' }\n" })
		await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('<title>Disk 2</title>'),
		)
		const canvas = (await rawGet(previewUrl, '/canvas.html')).body
		const [, entry] = must(/"entry":"(chunks\/[^"]*-wc-[^"]*)"/.exec(canvas))
		expect((await rawGet(previewUrl, `/${entry}`)).body).toContain('plugin-marker-applied')
		expect((await rawGet(url, '/')).body).toContain('<title>Disk 2</title>')
	})

	it('keeps programmatic plugin presets when disk config contains a false plugin entry', async ({
		onTestFinished,
	}) => {
		const root = await createProject({
			'docs/w.glimpse.md': '# W\n\n```glimpse\nsrc: ./examples/Basic.wc.ts\n```\n',
			'docs/examples/Basic.wc.ts': "export default () => 'plugin-marker-raw'\n",
			'glimpse.config.mjs': "export default { title: 'Disk', plugins: [false] }\n",
		})
		const loaded = await loadConfig({ root })
		const server = trackServer(
			await startDevServer({
				config: { ...loaded, plugins: [...loaded.plugins, [programmatic]] },
				port: 0,
			}),
			onTestFinished,
		)
		const url = new URL(server.url)
		const previewUrl = new URL(server.previewUrl)
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, {
			'glimpse.config.mjs': "export default { title: 'Disk 2', plugins: [false] }\n",
		})
		await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('<title>Disk 2</title>'),
		)
		const canvas = (await rawGet(previewUrl, '/canvas.html')).body
		const [, entry] = must(/"entry":"(chunks\/[^"]*-wc-[^"]*)"/.exec(canvas))
		expect((await rawGet(previewUrl, `/${entry}`)).body).toContain('plugin-marker-applied')
	})

	it('preserves extra plugins wrapped inside a nested preset alongside disk plugins', async ({
		onTestFinished,
	}) => {
		const root = await createProject({
			'docs/w.glimpse.md': '# W\n\n```glimpse\nsrc: ./examples/Basic.wc.ts\n```\n',
			'docs/examples/Basic.wc.ts': "export default () => 'plugin-marker-raw'\n",
			'glimpse.config.mjs': "export default { title: 'Disk', plugins: [{ name: 'disk-noop' }] }\n",
		})
		const loaded = await loadConfig({ root })
		const server = trackServer(
			await startDevServer({
				config: { ...loaded, plugins: [[...loaded.plugins, programmatic]] },
				port: 0,
			}),
			onTestFinished,
		)
		const url = new URL(server.url)
		const previewUrl = new URL(server.previewUrl)
		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, {
			'glimpse.config.mjs':
				"export default { title: 'Disk 2', plugins: [{ name: 'disk-noop' }] }\n",
		})
		await waitForReload(
			events,
			mark,
			() => rawGet(url, '/'),
			r => r.body.includes('<title>Disk 2</title>'),
		)
		const canvas = (await rawGet(previewUrl, '/canvas.html')).body
		const [, entry] = must(/"entry":"(chunks\/[^"]*-wc-[^"]*)"/.exec(canvas))
		expect((await rawGet(previewUrl, `/${entry}`)).body).toContain('plugin-marker-applied')
		expect((await rawGet(url, '/')).body).toContain('<title>Disk 2</title>')
	})

	it('rebuilds and reloads when the configured preview wrapper module is edited', async ({
		onTestFinished,
	}) => {
		const { root, url, previewUrl } = await start(onTestFinished, {
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { preview: './glimpse/preview.ts' }\n",
			'glimpse/preview.ts':
				"export function setup({ container }: { container: HTMLElement }) { container.dataset.preview = 'v1' }\n",
		})
		const initialCanvas = (await rawGet(previewUrl, '/canvas.html')).body
		const [, initialRuntime] = must(/src="(chunks\/glimpse-runtime-[^"]+)"/.exec(initialCanvas))
		expect((await rawGet(previewUrl, `/${initialRuntime}`)).body).toContain('v1')

		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, {
			'glimpse/preview.ts':
				"export function setup({ container }: { container: HTMLElement }) { container.dataset.preview = 'v2' }\n",
		})
		const runtimeBody = await waitForReload(
			events,
			mark,
			async () => {
				const updatedCanvas = (await rawGet(previewUrl, '/canvas.html')).body
				const [, updatedRuntime] = must(/src="(chunks\/glimpse-runtime-[^"]+)"/.exec(updatedCanvas))
				return (await rawGet(previewUrl, `/${updatedRuntime}`)).body
			},
			body => body.includes('v2'),
		)
		expect(runtimeBody).toContain('v2')
	})

	it('refuses to serve files if the built dev site root or an ancestor is replaced with an outside symlink', async ({
		onTestFinished,
	}) => {
		const { root, url } = await start(onTestFinished)
		const outside = await createProject({
			'index.html': 'outside-secret',
			'site/index.html': 'outside-ancestor-secret',
		})
		const devDir = path.join(root, '.glimpse-cache/dev')
		const siteDir = path.join(devDir, 'site')

		expect((await rawGet(url, '/')).status).toBe(200)

		await rm(siteDir, { recursive: true, force: true })
		await symlink(outside, siteDir)

		const swapped = await rawGet(url, '/')
		expect(swapped.status).toBe(404)
		expect(swapped.body).not.toContain('outside-secret')

		await rm(devDir, { recursive: true, force: true })
		await symlink(outside, devDir)

		const swappedAncestor = await rawGet(url, '/')
		expect(swappedAncestor.status).toBe(404)
		expect(swappedAncestor.body).not.toContain('outside-ancestor-secret')
	})
})

function rawPost(
	url: URL,
	rawPath: string,
	body: string,
	headers: Record<string, string> = {},
	options: { chunked?: boolean } = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path: rawPath,
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(options.chunked
						? { 'Transfer-Encoding': 'chunked' }
						: { 'Content-Length': String(Buffer.byteLength(body, 'utf8')) }),
					Origin: `http://${url.host}`,
					'Sec-Fetch-Site': 'same-origin',
					...headers,
				},
				agent: false,
			},
			res => {
				let responseBody = ''
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => (responseBody += chunk))
				res.on('end', () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: responseBody }),
				)
			},
		)
		req.on('error', reject)
		req.end(body)
	})
}

function customRendererSource(marker: string): string {
	return [
		'export default {',
		"  id: 'react',",
		"  extensions: ['.tsx'],",
		`  mount(container, mod) { container.textContent = ${JSON.stringify(marker)} + ':' + typeof mod.default; return container },`,
		'  update() {},',
		'  unmount(container) { container.textContent = "" },',
		'}',
	].join('\n')
}

function parseJsonRecord(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(text)
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('Expected JSON object')
	}
	return Object.fromEntries(Object.entries(value))
}

function findAsset(names: readonly string[], prefix: string, suffix: string): string {
	return must(names.find(name => name.startsWith(prefix) && name.endsWith(suffix)))
}

async function reserveAdjacentPorts(): Promise<number> {
	// Probe below OS ephemeral port ranges (Linux 32768+, macOS 49152+) so concurrent listen(0)
	// tests never steal candidate + 1 between probing and startDevServer().
	for (let attempt = 0; attempt < 40; attempt++) {
		const candidate = 20_000 + Math.floor(Math.random() * 11_000)
		const probeA = createServer()
		const firstFree = await new Promise<boolean>(resolve => {
			probeA.once('error', () => resolve(false))
			probeA.listen(candidate, '127.0.0.1', () => resolve(true))
		})
		if (!firstFree) continue
		const probeB = createServer()
		const nextFree = await new Promise<boolean>(resolve => {
			probeB.once('error', () => resolve(false))
			probeB.listen(candidate + 1, '127.0.0.1', () => resolve(true))
		})
		await new Promise<void>(resolve => {
			probeA.close(() => resolve())
		})
		if (nextFree) {
			await new Promise<void>(resolve => {
				probeB.close(() => resolve())
			})
			return candidate
		}
	}
	throw new Error('Could not reserve an adjacent pair of free loopback ports')
}

function readFirstSseSnapshot(
	target: URL,
): Promise<{ raw: string; payload: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		let raw = ''
		const req = request(
			{ host: target.hostname, port: target.port, path: '/__glimpse/events', agent: false },
			res => {
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => {
					raw += chunk
					const match = /event: snapshot\ndata: (.+)\n\n/.exec(raw)
					if (match?.[1]) {
						req.destroy()
						resolve({ raw, payload: parseJsonRecord(match[1]) })
					}
				})
			},
		)
		req.on('error', reject)
		req.end()
	})
}

describe.concurrent('dev server playground and baseline endpoints', () => {
	it('compiles ephemeral variants in memory, serves JS and CSS only from preview origin, and saves source to disk', async ({
		onTestFinished,
	}) => {
		const { root, url, previewUrl, token } = await start(onTestFinished)
		const auth = { 'X-Glimpse-Token': token }
		const edited =
			'export default function Basic({ label = "Live Edit" }: { label?: string }) { return <button>{label}</button> }\n'
		const compiled = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({
				exampleId: 'docs-button--basic',
				framework: 'react',
				source: edited,
				css: '.live-override { opacity: 0.8; }',
			}),
			auth,
		)
		expect(compiled.status).toBe(200)
		const data = parseJsonRecord(compiled.body)
		const entryUrl = String(data['entryUrl'])
		const cssUrl = String(data['cssUrl'])
		expect(entryUrl).toMatch(/^\/__glimpse\/ephemeral\/[0-9a-f]{24}\.js$/)
		expect(cssUrl).toMatch(/^\/__glimpse\/ephemeral\/[0-9a-f]{24}\.css$/)
		expect(data['controls']).toEqual([{ name: 'label', type: 'string', default: 'Live Edit' }])

		// Ephemeral bundles are served on previewUrl and blocked on the shell origin
		expect((await rawGet(url, entryUrl)).status).toBe(404)
		expect((await rawGet(url, cssUrl)).status).toBe(404)

		const jsRes = await rawGet(previewUrl, entryUrl)
		expect(jsRes.status).toBe(200)
		expect(jsRes.headers['cache-control']).toBe('no-store')
		expect(jsRes.body).toContain('Live Edit')
		const chunkImports = [...jsRes.body.matchAll(/from\s+"(\/chunks\/[^"]+\.js)"/g)].map(m =>
			must(m[1]),
		)
		expect(chunkImports.length).toBeGreaterThanOrEqual(2)
		for (const chunkPath of chunkImports) {
			const chunkRes = await rawGet(previewUrl, chunkPath)
			expect(chunkRes.status).toBe(200)
			expect(chunkRes.headers['content-type']).toBe('text/javascript; charset=utf-8')
		}

		const cssRes = await rawGet(previewUrl, cssUrl)
		expect(cssRes.status).toBe(200)
		expect(cssRes.body).toContain('.live-override')

		// Syntax error returns 400 JSON
		const bad = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({
				exampleId: 'docs-button--basic',
				framework: 'react',
				source: 'export default function Broken( { return <div /> }',
			}),
			auth,
		)
		expect(bad.status).toBe(400)
		expect(parseJsonRecord(bad.body)['error']).toMatch(/\n[\s\S]*Broken/)

		// Save writes atomically to disk
		const saved = await rawPost(
			url,
			'/__glimpse/save-source',
			JSON.stringify({ exampleId: 'docs-button--basic', framework: 'react', source: edited }),
			auth,
		)
		expect(saved.status).toBe(200)
		expect(await readFile(path.join(root, 'docs/examples/Basic.tsx'), 'utf8')).toBe(edited)
	})

	it('rejects stale saves against the current file and accepts the matching SHA-256', async ({
		onTestFinished,
	}) => {
		const { root, url, token } = await start(onTestFinished)
		const file = path.join(root, 'docs/examples/Basic.tsx')
		const original = await readFile(file, 'utf8')
		const external = original.replace('Press me', 'Café').replaceAll('\n', '\r\n')
		const source = original.replace('Press me', 'Edited')
		const save = (expectedBaseHash: string) =>
			rawPost(
				url,
				'/__glimpse/save-source',
				JSON.stringify({
					exampleId: 'docs-button--basic',
					framework: 'react',
					source,
					expectedBaseHash,
				}),
				{ 'X-Glimpse-Token': token },
			)
		await writeFile(file, external)
		const stale = await save(sha256(original))
		expect(stale.status).toBe(409)
		expect(parseJsonRecord(stale.body)['error']).toBe(
			'File changed on disk since this edit began; reload before saving',
		)
		expect(await readFile(file, 'utf8')).toBe(external)
		expect((await save(sha256(external))).status).toBe(200)
		expect(await readFile(file, 'utf8')).toBe(source)
	})

	it('isolates the preview origin to read-only preview assets and rejects workbench routes and POSTs', async ({
		onTestFinished,
	}) => {
		const { url, previewUrl, token } = await start(onTestFinished)
		const auth = { 'X-Glimpse-Token': token }
		const body = JSON.stringify({
			exampleId: 'docs-button--basic',
			framework: 'react',
			source: 'export default () => <button />',
		})

		// Preview origin rejects all write POST endpoints with 405
		for (const endpoint of [
			'/__glimpse/ephemeral',
			'/__glimpse/save-source',
			'/__glimpse/accept-baseline',
		]) {
			const postRes = await rawPost(previewUrl, endpoint, body, auth)
			expect([endpoint, postRes.status]).toEqual([endpoint, 405])
		}

		// Preview origin rejects SSE and workbench shell routes with 404
		for (const forbidden of [
			'/__glimpse/events',
			'/__glimpse/save-source',
			'/__glimpse/accept-baseline',
			'/',
			'/index.html',
			'/docs/docs-button.html',
			'/glimpse-data.json',
			'/shell/shell.js',
		]) {
			const res = await rawGet(previewUrl, forbidden)
			expect([forbidden, res.status]).toEqual([forbidden, 404])
		}

		// Preview origin enforces loopback Host check
		const badHostPreview = await rawGet(previewUrl, '/canvas.html', 'GET', {
			Host: `evil.test:${previewUrl.port}`,
		})
		expect(badHostPreview.status).toBe(403)

		// Shell origin blocks preview-only routes
		for (const previewOnly of [
			'/canvas.html',
			'/Canvas.html',
			'/__glimpse/ephemeral/0123456789abcdef01234567.js',
		]) {
			expect((await rawGet(url, previewOnly)).status).toBe(404)
		}
	})

	it('blocks preview-bundled /assets/ (including SVGs) on the workbench while serving markdown images and preview assets', async ({
		onTestFinished,
	}) => {
		const { root, url, previewUrl } = await start(onTestFinished, {
			...BUTTON_PROJECT,
			'docs/pic.png': 'PNGDATA',
			'docs/button.glimpse.md': `${BUTTON_PROJECT['docs/button.glimpse.md']}\n![Pic](./pic.png)\n`,
		})
		const assetNames = await readdir(path.join(root, '.glimpse-cache/dev/site/assets'))
		const iconSvg = findAsset(assetNames, 'icon-', '.svg')
		const bgSvg = findAsset(assetNames, 'bg-', '.svg')
		const previewCss = findAsset(assetNames, '', '.css')
		const docImg = findAsset(assetNames, 'md-pic-', '.png')

		// Workbench blocks all preview-bundled /assets/ (case-insensitive)
		for (const blocked of [
			`/assets/${iconSvg}`,
			`/Assets/${iconSvg}`,
			`/assets/${bgSvg}`,
			`/assets/${previewCss}`,
		]) {
			expect([blocked, (await rawGet(url, blocked)).status]).toEqual([blocked, 404])
		}

		// Preview server serves preview-bundled /assets/
		const previewSvgRes = await rawGet(previewUrl, `/assets/${iconSvg}`)
		expect([previewSvgRes.status, previewSvgRes.headers['content-type']]).toEqual([
			200,
			'image/svg+xml',
		])
		const previewStyle = await rawGet(previewUrl, `/assets/${previewCss}`)
		expect(previewStyle.status).toBe(200)
		expect(previewStyle.headers['access-control-allow-origin']).toBe(url.origin)
		expect(previewSvgRes.headers['access-control-allow-origin']).toBeUndefined()

		// Workbench still serves markdown doc images under /assets/ with a sandboxed CSP
		const docImgRes = await rawGet(url, `/assets/${docImg}`)
		expect(docImgRes.status).toBe(200)
		expect(docImgRes.headers['content-type']).toBe('image/png')
		expect(docImgRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
	})

	it('redirects loopback Host aliases on HTML routes to the canonical shell origin', async ({
		onTestFinished,
	}) => {
		const { url } = await start(onTestFinished)
		const localhostHost = `localhost:${url.port}`

		const rootRes = await rawGet(url, '/', 'GET', { Host: localhostHost })
		expect(rootRes.status).toBe(302)
		expect(rootRes.headers['location']).toBe(`${url.origin}/`)
		expect(rootRes.headers['cache-control']).toBe('no-store')

		const docRes = await rawGet(url, '/docs/docs-button.html?foo=1&bar=2', 'GET', {
			Host: localhostHost,
		})
		expect(docRes.status).toBe(302)
		expect(docRes.headers['location']).toBe(`${url.origin}/docs/docs-button.html?foo=1&bar=2`)

		// Non-HTML static routes and SSE still succeed without redirecting
		expect((await rawGet(url, '/glimpse-data.json', 'GET', { Host: localhostHost })).status).toBe(
			200,
		)
		// Non-loopback Host is still rejected with 403
		expect((await rawGet(url, '/', 'GET', { Host: `evil.test:${url.port}` })).status).toBe(403)
	})

	it('assigns predictable preview port boundPort + 1, falls back if occupied, and honors previewPort', async ({
		onTestFinished,
	}) => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const basePort = await reserveAdjacentPorts()

		const firstServer = trackServer(
			await startDevServer({ config, port: basePort }),
			onTestFinished,
		)
		expect(Number(new URL(firstServer.url).port)).toBe(basePort)
		expect(Number(new URL(firstServer.previewUrl).port)).toBe(basePort + 1)
		await closeTrackedServer(firstServer)

		// Occupy basePort + 1 and verify automatic fallback to an ephemeral port
		const blocker = createServer()
		await new Promise<void>(resolve => {
			blocker.listen(basePort + 1, '127.0.0.1', resolve)
		})
		onTestFinished(
			() =>
				new Promise<void>(resolve => {
					blocker.close(() => resolve())
				}),
		)
		const secondServer = trackServer(
			await startDevServer({ config, port: basePort }),
			onTestFinished,
		)
		const fallbackPreviewPort = Number(new URL(secondServer.previewUrl).port)
		expect(fallbackPreviewPort).not.toBe(basePort)
		expect(fallbackPreviewPort).not.toBe(basePort + 1)
		await closeTrackedServer(secondServer)

		// Explicit previewPort binds the requested preview port
		const thirdServer = trackServer(
			await startDevServer({ config, port: 0, previewPort: basePort }),
			onTestFinished,
		)
		expect(Number(new URL(thirdServer.previewUrl).port)).toBe(basePort)
	})

	it('serves previews same-origin without previewOrigin or devToken when bound to non-loopback 0.0.0.0', async ({
		onTestFinished,
	}) => {
		const root = await createProject(BUTTON_PROJECT)
		const server = trackServer(
			await startDevServer({
				config: await loadConfig({ root }),
				host: '0.0.0.0',
				port: 0,
			}),
			onTestFinished,
		)
		expect(server.previewUrl).toBe(server.url)
		const port = new URL(server.url).port
		const localUrl = new URL(`http://127.0.0.1:${port}/`)

		const index = await rawGet(localUrl, '/')
		expect(index.status).toBe(200)
		const indexMeta = extractPageJson(index.body)
		expect(indexMeta['dev']).toBe(true)
		expect(indexMeta['previewOrigin']).toBeUndefined()
		expect(indexMeta['devToken']).toBeUndefined()

		const page = await rawGet(localUrl, '/docs/docs-button.html')
		expect(page.status).toBe(200)
		expect(page.body).toContain(
			'href="../canvas.html?id=docs-button--basic&amp;fw=react">Open example</a>',
		)

		const canvas = await rawGet(localUrl, '/canvas.html')
		expect(canvas.status).toBe(200)
		expect(canvas.headers['content-security-policy']).toBe("frame-ancestors 'self'")
		expect(canvas.body).not.toContain('glimpse-shell-origin')

		const [, entry] = must(/"entry":"(chunks\/[^"]+)"/.exec(canvas.body))
		expect((await rawGet(localUrl, `/${entry}`)).status).toBe(200)

		const assetNames = await readdir(path.join(root, '.glimpse-cache/dev/site/assets'))
		const iconSvg = findAsset(assetNames, 'icon-', '.svg')
		expect((await rawGet(localUrl, `/assets/${iconSvg}`)).status).toBe(200)

		// Write endpoints remain rejected on non-loopback binds
		const postRes = await rawPost(
			localUrl,
			'/__glimpse/ephemeral',
			JSON.stringify({
				exampleId: 'docs-button--basic',
				framework: 'react',
				source: 'export default () => <button />',
			}),
		)
		expect(postRes.status).toBe(403)
	})

	it('includes a non-secret sessionId in SSE snapshot that changes across dev server restarts', async ({
		onTestFinished,
	}) => {
		const first = await start(onTestFinished)
		const snap1 = await readFirstSseSnapshot(first.url)
		expect(snap1.payload['kind']).toBe('snapshot')
		expect(snap1.payload['sessionId']).toMatch(/^[0-9a-f]{32}$/)
		expect(snap1.payload['sessionId']).not.toBe(first.token)
		expect(snap1.raw).not.toContain(first.token)
		await closeTrackedServer(first.server)

		const second = await start(onTestFinished)
		const snap2 = await readFirstSseSnapshot(second.url)
		expect(snap2.payload['sessionId']).toMatch(/^[0-9a-f]{32}$/)
		expect(snap2.payload['sessionId']).not.toBe(snap1.payload['sessionId'])
		expect(snap2.raw).not.toContain(second.token)
	})

	it('broadcasts ephemeral apply and reset over SSE and replays active edits to new clients', async ({
		onTestFinished,
	}) => {
		const { url, token } = await start(onTestFinished)
		const auth = { 'X-Glimpse-Token': token }
		const first = await openEvents(url)
		await first.next(': connected')

		const edited =
			'export default function Basic({ label = "Broadcast" }: { label?: string }) { return <button>{label}</button> }\n'
		const applyEvent = first.next('event: ephemeral', first.mark())
		const compiled = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({
				exampleId: 'docs-button--basic',
				framework: 'react',
				source: edited,
			}),
			auth,
		)
		expect(compiled.status).toBe(200)
		await applyEvent

		// A newly connected SSE client immediately receives the active ephemeral snapshot
		const late = await openEvents(url)
		await late.next('event: snapshot')
		await late.next('"kind":"apply"')

		// Reset broadcasts kind: "reset" and subsequent clients receive an empty snapshot
		const resetEvent = first.next('"kind":"reset"', first.mark())
		const resetRes = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({ exampleId: 'docs-button--basic', framework: 'react', reset: true }),
			auth,
		)
		expect(resetRes.status).toBe(200)
		await resetEvent

		const afterReset = await openEvents(url)
		await afterReset.next('"active":[]')
	})

	it('enforces loopback Host, Sec-Fetch-Site, /img/ containment, and CSP frame-ancestors on GET routes', async ({
		onTestFinished,
	}) => {
		const { url, previewUrl } = await start(onTestFinished)
		const port = new URL(url).port

		// DNS-rebinding Host rejected on SSE and preview ephemeral routes
		const badHostEvents = await rawGet(url, '/__glimpse/events', 'GET', {
			Host: `evil.test:${port}`,
		})
		expect(badHostEvents.status).toBe(403)

		const crossSiteEvents = await rawGet(url, '/__glimpse/events', 'GET', {
			'Sec-Fetch-Site': 'cross-site',
		})
		expect(crossSiteEvents.status).toBe(403)

		const crossOriginEvents = await rawGet(url, '/__glimpse/events', 'GET', {
			Origin: previewUrl.origin,
		})
		expect(crossOriginEvents.status).toBe(403)

		const badHostEphemeral = await rawGet(
			previewUrl,
			'/__glimpse/ephemeral/0123456789abcdef01234567.js',
			'GET',
			{
				Host: `evil.test:${previewUrl.port}`,
			},
		)
		expect(badHostEphemeral.status).toBe(403)

		// /img/ traversal cannot escape to outDir HTML
		const imgTraversal = await rawGet(url, '/img/..%2Findex.html')
		expect(imgTraversal.status).toBe(404)

		// Dev shell HTML sets frame-ancestors 'self' while preview canvas.html allows only shellOrigin
		const pageRes = await rawGet(url, '/docs/docs-button.html')
		expect(pageRes.status).toBe(200)
		expect(pageRes.headers['content-security-policy']).toBe("frame-ancestors 'self'")

		const canvasRes = await rawGet(previewUrl, '/canvas.html')
		expect(canvasRes.status).toBe(200)
		expect(canvasRes.headers['content-security-policy']).toBe(`frame-ancestors ${url.origin}`)
	})

	it('enforces Origin, Host, Sec-Fetch-Site, X-Glimpse-Token, Content-Type, and body size caps on POST endpoints', async ({
		onTestFinished,
	}) => {
		const { url, previewUrl, token } = await start(onTestFinished)
		const auth = { 'X-Glimpse-Token': token }
		const body = JSON.stringify({
			exampleId: 'docs-button--basic',
			framework: 'react',
			source: 'export default () => <button />',
		})

		// Missing or wrong X-Glimpse-Token rejected across all write POST endpoints
		for (const endpoint of [
			'/__glimpse/ephemeral',
			'/__glimpse/save-source',
			'/__glimpse/accept-baseline',
		]) {
			const missing = await rawPost(url, endpoint, body)
			expect([endpoint, 'missing', missing.status]).toEqual([endpoint, 'missing', 403])
			const wrong = await rawPost(url, endpoint, body, { 'X-Glimpse-Token': '0'.repeat(48) })
			expect([endpoint, 'wrong', wrong.status]).toEqual([endpoint, 'wrong', 403])
		}

		// Cross-origin from previewOrigin or evil origin rejected even with token
		const fromPreviewOrigin = await rawPost(url, '/__glimpse/ephemeral', body, {
			...auth,
			Origin: previewUrl.origin,
		})
		expect(fromPreviewOrigin.status).toBe(403)

		const crossOrigin = await rawPost(url, '/__glimpse/ephemeral', body, {
			...auth,
			Origin: 'http://evil.test:4173',
		})
		expect(crossOrigin.status).toBe(403)

		const crossSite = await rawPost(url, '/__glimpse/ephemeral', body, {
			...auth,
			'Sec-Fetch-Site': 'cross-site',
		})
		expect(crossSite.status).toBe(403)

		const badContentType = await rawPost(url, '/__glimpse/ephemeral', body, {
			...auth,
			'Content-Type': 'text/plain',
		})
		expect(badContentType.status).toBe(415)

		const oversizedPayload = JSON.stringify({
			exampleId: 'docs-button--basic',
			framework: 'react',
			source: 'x'.repeat(MAX_EPHEMERAL_BODY_BYTES + 1024),
		})
		const oversized = await rawPost(url, '/__glimpse/ephemeral', oversizedPayload, auth)
		expect(oversized.status).toBe(413)

		const oversizedChunked = await rawPost(url, '/__glimpse/ephemeral', oversizedPayload, auth, {
			chunked: true,
		})
		expect(oversizedChunked.status).toBe(413)
	})

	it('accepts a diff baseline over POST /__glimpse/accept-baseline and updates snapshot + diff files', async ({
		onTestFinished,
	}) => {
		const { root, url, token } = await start(onTestFinished)
		const baselineDir = path.join(root, '.glimpse-snapshots')
		const siteDir = path.join(root, '.glimpse-cache/dev/site')
		const oldImg = Buffer.from('RIFF\0\0\0\0WEBPbefore')
		const newImg = Buffer.from('RIFF\0\0\0\0WEBPafter')
		const oldHash = sha256(oldImg)
		const newHash = sha256(newImg)
		const oldPath = imagePath(oldHash)
		const newPath = imagePath(newHash)

		await mkdir(path.dirname(path.join(baselineDir, oldPath)), { recursive: true })
		await writeFile(path.join(baselineDir, oldPath), oldImg)
		await writeFile(
			path.join(baselineDir, SNAPSHOT_FILE),
			JSON.stringify({
				schema: 1,
				chrome: 'HeadlessChrome/1.0',
				entries: [
					{
						example: 'docs-button--basic',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha256('m1'),
						visual: { hash: oldHash, path: oldPath },
						behavior: { hash: sha256('old'), text: 'old' },
					},
				],
			}),
		)
		await mkdir(path.dirname(path.join(siteDir, newPath)), { recursive: true })
		await writeFile(path.join(siteDir, newPath), newImg)
		await writeFile(
			path.join(siteDir, DIFF_FILE),
			formatDiffReport({
				base: 'baseline',
				head: 'current',
				entries: [
					{
						example: 'docs-button--basic',
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed',
						visual: { before: oldPath, after: newPath },
						behavior: { before: 'old', after: 'new' },
					},
				],
			}),
		)

		const res = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({ id: 'docs-button--basic::react::light-ltr' }),
			{ 'X-Glimpse-Token': token },
		)
		expect(res.status).toBe(200)
		expect(JSON.parse(res.body)).toMatchObject({
			accepted: { status: 'unchanged' },
			counts: { changed: 0, added: 0, removed: 0, unchanged: 1 },
		})
		const snap = must(
			decodeSnapshot(JSON.parse(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8'))),
		)
		expect(snap.entries[0]?.visual.hash).toBe(newHash)
		expect(await readFile(path.join(baselineDir, newPath))).toEqual(newImg)
	})

	it('accepts batched baselines over POST /__glimpse/accept-baseline, validates batch inputs, and enforces queue depth cap', async ({
		onTestFinished,
	}) => {
		const { root, url, token } = await start(onTestFinished)
		const auth = { 'X-Glimpse-Token': token }
		const baselineDir = path.join(root, '.glimpse-snapshots')
		const siteDir = path.join(root, '.glimpse-cache/dev/site')
		const oldImg = Buffer.from('RIFF\0\0\0\0WEBPbefore-batch')
		const newImg1 = Buffer.from('RIFF\0\0\0\0WEBPafter-batch-1')
		const newImg2 = Buffer.from('RIFF\0\0\0\0WEBPafter-batch-2')
		const oldHash = sha256(oldImg)
		const newHash1 = sha256(newImg1)
		const newHash2 = sha256(newImg2)
		const oldPath = imagePath(oldHash)
		const newPath1 = imagePath(newHash1)
		const newPath2 = imagePath(newHash2)

		await mkdir(path.dirname(path.join(baselineDir, oldPath)), { recursive: true })
		await writeFile(path.join(baselineDir, oldPath), oldImg)
		await writeFile(
			path.join(baselineDir, SNAPSHOT_FILE),
			JSON.stringify({
				schema: 1,
				chrome: 'HeadlessChrome/1.0',
				entries: [
					{
						example: 'docs-button--basic',
						framework: 'react',
						environment: 'light-ltr',
						manifestHash: sha256('m1'),
						visual: { hash: oldHash, path: oldPath },
						behavior: { hash: sha256('old'), text: 'old' },
					},
					{
						example: 'docs-button--basic',
						framework: 'wc',
						environment: 'dark-ltr',
						manifestHash: sha256('m2'),
						visual: { hash: oldHash, path: oldPath },
						behavior: { hash: sha256('removed'), text: 'removed' },
					},
				],
			}),
		)
		await mkdir(path.dirname(path.join(siteDir, newPath1)), { recursive: true })
		await mkdir(path.dirname(path.join(siteDir, newPath2)), { recursive: true })
		await writeFile(path.join(siteDir, newPath1), newImg1)
		await writeFile(path.join(siteDir, newPath2), newImg2)
		await writeFile(
			path.join(siteDir, DIFF_FILE),
			formatDiffReport({
				base: 'baseline',
				head: 'current',
				entries: [
					{
						example: 'docs-button--basic',
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed',
						visual: { before: oldPath, after: newPath1 },
						behavior: { before: 'old', after: 'new-1' },
					},
					{
						example: 'docs-button--basic',
						framework: 'react',
						environment: 'dark-ltr',
						status: 'added',
						visual: { before: null, after: newPath2 },
						behavior: { before: '', after: 'new-2' },
					},
					{
						example: 'docs-button--basic',
						framework: 'wc',
						environment: 'dark-ltr',
						status: 'removed',
						visual: { before: oldPath, after: null },
						behavior: { before: 'removed', after: '' },
					},
				],
			}),
		)

		const emptyBatch = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({ ids: [] }),
			auth,
		)
		expect(emptyBatch.status).toBe(400)

		const bothFields = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({
				id: 'docs-button--basic::react::light-ltr',
				ids: ['docs-button--basic::react::light-ltr'],
			}),
			auth,
		)
		expect(bothFields.status).toBe(400)

		const badIdInBatch = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({ ids: ['docs-button--basic::react::light-ltr', '../bad::react::light-ltr'] }),
			auth,
		)
		expect(badIdInBatch.status).toBe(400)

		const oversizedBatch = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({
				ids: Array.from(
					{ length: MAX_ACCEPT_BASELINE_BATCH + 1 },
					() => 'docs-button--basic::react::light-ltr',
				),
			}),
			auth,
		)
		expect(oversizedBatch.status).toBe(400)

		const batchRes = await rawPost(
			url,
			'/__glimpse/accept-baseline',
			JSON.stringify({
				ids: [
					'docs-button--basic::react::light-ltr',
					'docs-button--basic::react::dark-ltr',
					'docs-button--basic::wc::dark-ltr',
				],
			}),
			auth,
		)
		expect(batchRes.status).toBe(200)
		expect(JSON.parse(batchRes.body)).toMatchObject({
			acceptedIds: [
				'docs-button--basic::react::light-ltr',
				'docs-button--basic::react::dark-ltr',
				'docs-button--basic::wc::dark-ltr',
			],
			counts: { changed: 0, added: 0, removed: 0, unchanged: 2 },
		})

		const snap = must(
			decodeSnapshot(JSON.parse(await readFile(path.join(baselineDir, SNAPSHOT_FILE), 'utf8'))),
		)
		expect(snap.entries).toHaveLength(2)
		expect(await readFile(path.join(baselineDir, newPath1))).toEqual(newImg1)
		expect(await readFile(path.join(baselineDir, newPath2))).toEqual(newImg2)

		// Flooding more than MAX_BASELINE_QUEUE_DEPTH simultaneous requests accepts exactly the cap and rejects overflow with 429
		const overflow = 4
		const payload = JSON.stringify({ id: 'docs-button--basic::react::light-ltr' })
		const firstStarted = Promise.withResolvers<void>()
		const releaseFirst = Promise.withResolvers<void>()
		onTestFinished(() => {
			acceptBaselineGates.delete(root)
			releaseFirst.resolve()
		})
		acceptBaselineGates.set(root, async () => {
			firstStarted.resolve()
			await releaseFirst.promise
		})

		const holder = rawPost(url, '/__glimpse/accept-baseline', payload, auth)
		await firstStarted.promise

		const rest = Array.from({ length: MAX_BASELINE_QUEUE_DEPTH - 1 + overflow }, () =>
			rawPost(url, '/__glimpse/accept-baseline', payload, auth),
		)
		try {
			await waitForStatusCount(rest, 429, overflow)
		} finally {
			releaseFirst.resolve()
		}
		const burst = [await holder, ...(await Promise.all(rest))]
		const queued = burst.filter(r => r.status === 400)
		const throttled = burst.filter(r => r.status === 429)
		expect(queued).toHaveLength(MAX_BASELINE_QUEUE_DEPTH)
		expect(throttled).toHaveLength(overflow)
		for (const res of throttled) {
			expect(JSON.parse(res.body)).toEqual({
				error: 'Too many baseline accept requests queued; try again shortly',
			})
		}
		const afterDrain = await rawPost(url, '/__glimpse/accept-baseline', payload, auth)
		expect(afterDrain.status).toBe(400)
	})

	it('does not trigger a live-reload when the baseline directory is written', async ({
		onTestFinished,
	}) => {
		const { root, url } = await start(onTestFinished)
		const events: string[] = []
		const { sse, connected } = waitForSse(url, events)
		await connected

		const baselineDir = path.join(root, '.glimpse-snapshots')
		await mkdir(baselineDir, { recursive: true })
		await writeFile(path.join(baselineDir, 'probe.txt'), 'updated baseline')
		await new Promise<void>(resolve => {
			setTimeout(resolve, 350)
		})
		sse.destroy()
		expect(events.join('')).not.toContain('event: reload')
	})

	it('returns 413 cleanly on oversized chunked POST bodies without destroying the socket', async ({
		onTestFinished,
	}) => {
		const { url, token } = await start(onTestFinished)
		const status = await sendChunkedPost(
			url,
			'/__glimpse/ephemeral',
			MAX_EPHEMERAL_BODY_BYTES + 128 * 1024,
			token,
		)
		expect(status).toBe(413)
	})

	it('updates externalized chunk URLs and evicts stale ephemeral builds after rebuild()', async ({
		onTestFinished,
	}) => {
		const { root, url, previewUrl, token } = await start(onTestFinished, {
			...BUTTON_PROJECT,
			'glimpse.config.mjs':
				"export default { renderers: [{ id: 'react', extensions: ['.tsx'], module: './glimpse/custom-renderer.ts' }] }\n",
			'glimpse/custom-renderer.ts': customRendererSource('renderer-v1'),
		})
		const auth = { 'X-Glimpse-Token': token }

		const edited = 'export default function Basic() { return <button>Live</button> }\n'
		const firstCompile = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({ exampleId: 'docs-button--basic', framework: 'react', source: edited }),
			auth,
		)
		expect(firstCompile.status).toBe(200)
		const firstEntryUrl = String(parseJsonRecord(firstCompile.body)['entryUrl'])
		const firstJs = (await rawGet(previewUrl, firstEntryUrl)).body
		const firstRendererChunk = must(
			must(/from\s+"(\/chunks\/custom-renderer-[^"]+\.js)"/.exec(firstJs))[1],
		)
		expect((await rawGet(previewUrl, firstRendererChunk)).body).toContain('renderer-v1')

		const events = await openEvents(url)
		await events.next(': connected')
		const mark = events.mark()
		await writeProject(root, { 'glimpse/custom-renderer.ts': customRendererSource('renderer-v2') })
		// Old ephemeral build referencing the vanished renderer chunk must be evicted.
		const evicted = await waitForReload(
			events,
			mark,
			() => rawGet(previewUrl, firstEntryUrl),
			res => res.status === 404,
		)
		expect(evicted.status).toBe(404)
		const afterReload = await openEvents(url)
		await afterReload.next('"active":[]')

		// Subsequent ephemeral compile uses the freshly rebuilt renderer chunk.
		const secondCompile = await rawPost(
			url,
			'/__glimpse/ephemeral',
			JSON.stringify({ exampleId: 'docs-button--basic', framework: 'react', source: edited }),
			auth,
		)
		expect(secondCompile.status).toBe(200)
		const secondEntryUrl = String(parseJsonRecord(secondCompile.body)['entryUrl'])
		const secondJs = (await rawGet(previewUrl, secondEntryUrl)).body
		const secondRendererChunk = must(
			must(/from\s+"(\/chunks\/custom-renderer-[^"]+\.js)"/.exec(secondJs))[1],
		)
		expect(secondRendererChunk).not.toBe(firstRendererChunk)
		expect((await rawGet(previewUrl, secondRendererChunk)).body).toContain('renderer-v2')
	})
})

const TEST_TOKEN = 'a'.repeat(48)

describe('validateDevPostRequest', () => {
	it('allows loopback same-origin JSON requests with valid workbench token when bound to loopback', () => {
		expect(
			validateDevPostRequest(
				{
					host: '127.0.0.1:4173',
					origin: 'http://127.0.0.1:4173',
					'sec-fetch-site': 'same-origin',
					'x-glimpse-token': TEST_TOKEN,
					'content-type': 'application/json; charset=utf-8',
				},
				'127.0.0.1',
				4173,
				TEST_TOKEN,
			),
		).toBeNull()
		expect(
			validateDevPostRequest(
				{
					host: 'localhost:4173',
					'x-glimpse-token': TEST_TOKEN,
					'content-type': 'application/json',
				},
				'127.0.0.1',
				4173,
				TEST_TOKEN,
			),
		).toBeNull()
	})

	it('rejects all POST writes when bound to a non-loopback address such as 0.0.0.0', () => {
		const problem = validateDevPostRequest(
			{
				host: 'localhost:4173',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			'0.0.0.0',
			4173,
			TEST_TOKEN,
		)
		expect(problem?.status).toBe(403)
	})

	it.each([
		['missing Host', { 'x-glimpse-token': TEST_TOKEN, 'content-type': 'application/json' }, 403],
		[
			'wrong port',
			{
				host: '127.0.0.1:9999',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			403,
		],
		[
			'DNS rebinding Host',
			{
				host: 'evil.test:4173',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			403,
		],
		[
			'cross-origin Origin',
			{
				host: '127.0.0.1:4173',
				origin: 'http://evil.test:4173',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			403,
		],
		[
			'null Origin',
			{
				host: '127.0.0.1:4173',
				origin: 'null',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			403,
		],
		[
			'cross-site Sec-Fetch-Site',
			{
				host: '127.0.0.1:4173',
				'sec-fetch-site': 'cross-site',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'application/json',
			},
			403,
		],
		[
			'missing X-Glimpse-Token',
			{ host: '127.0.0.1:4173', 'content-type': 'application/json' },
			403,
		],
		[
			'wrong X-Glimpse-Token',
			{
				host: '127.0.0.1:4173',
				'x-glimpse-token': 'b'.repeat(48),
				'content-type': 'application/json',
			},
			403,
		],
		[
			'text/plain Content-Type',
			{
				host: '127.0.0.1:4173',
				'x-glimpse-token': TEST_TOKEN,
				'content-type': 'text/plain',
			},
			415,
		],
	])('rejects %s with %i', (_label, headers, expectedStatus) => {
		const problem = validateDevPostRequest(headers, '127.0.0.1', 4173, TEST_TOKEN)
		expect(problem?.status).toBe(expectedStatus)
	})
})
