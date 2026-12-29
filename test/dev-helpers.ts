import { request } from 'node:http'
import { type TestContext, afterAll } from 'vitest'
import { loadConfig } from '../src/config.js'
import { type DevServer, startDevServer } from '../src/dev.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

const openServers = new Set<DevServer>()
afterAll(() => Promise.all([...openServers].map(srv => srv.close())))

export function parseJsonRecord(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(text)
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('Expected JSON object')
	}
	return Object.fromEntries(Object.entries(value))
}

export function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

export function trackServer(srv: DevServer, onFinished: TestContext['onTestFinished']): DevServer {
	openServers.add(srv)
	onFinished(async () => {
		openServers.delete(srv)
		await srv.close()
	})
	return srv
}

export async function closeTrackedServer(srv: DevServer): Promise<void> {
	openServers.delete(srv)
	await srv.close()
}

export function extractPageJson(html: string): Record<string, unknown> {
	const match = /<script type="application\/json" id="glimpse-page">([\s\S]*?)<\/script>/.exec(html)
	if (!match?.[1]) throw new Error('Missing glimpse-page JSON script')
	return parseJsonRecord(match[1])
}

export async function start(onFinished: TestContext['onTestFinished'], files = BUTTON_PROJECT) {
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

export function rawGet(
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

export interface EventStream {
	next(text: string, from?: number): Promise<void>
	nextAfter(text: string, from?: number): Promise<number>
	mark(): number
}

export function openEvents(url: URL): Promise<EventStream> {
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

export function waitForSse(url: URL, events: string[]) {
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

export async function waitForReload<T>(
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
