import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { watch } from 'node:fs'
import { readFile, rm, symlink } from 'node:fs/promises'
import { type Server, createServer } from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Plugin } from 'rolldown'
import { describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { startDevServer } from '../src/dev.js'
import { BUTTON_PROJECT } from './fixtures.js'
import {
	closeTrackedServer,
	extractPageJson,
	must,
	openEvents,
	rawGet,
	start,
	trackServer,
	waitForReload,
	waitForSse,
} from './dev-helpers.js'
import { createProject, writeProject } from './helpers.js'

const run = promisify(execFile)

vi.mock('node:fs', async importOriginal => {
	const fs = await importOriginal<{ watch: typeof watch }>()
	return { ...fs, watch: vi.fn<typeof watch>(fs.watch) }
})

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

const portOf = (address: ReturnType<Server['address']>) =>
	typeof address === 'object' && address ? address.port : 0
const watchers = () => process.getActiveResourcesInfo().filter(r => r === 'FSEventWrap').length

const programmatic: Plugin = {
	name: 'programmatic',
	transform: code => code.replaceAll('plugin-marker-raw', 'plugin-marker-applied'),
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
