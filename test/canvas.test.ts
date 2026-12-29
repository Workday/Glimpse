// @vitest-environment happy-dom
import { readFile } from 'node:fs/promises'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createElement, useState } from 'react'
import reactRenderer from '../src/renderers/react.js'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { type Renderer } from '../src/renderers/contract.js'
import {
	TAINTED_MESSAGE,
	type Canvas,
	type Routes,
	createCanvas,
	decodeRoutes,
} from '../src/runtime/canvas.js'
import {
	type CanvasMessage,
	DEFAULT_ENV,
	MAX_ERROR_LENGTH,
	MAX_FIT_HEIGHT,
	MAX_HEIGHT,
	decodeCanvasMessage,
} from '../src/runtime/protocol.js'
import { requestPathname, serveStatic } from '../src/static.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

const ID = 'docs-button--basic'

class HostRecorder {
	readonly received: { message: CanvasMessage; targetOrigin: string }[] = []
	private waiters: { type: CanvasMessage['type']; resolve: (m: CanvasMessage) => void }[] = []

	postMessage(message: CanvasMessage, targetOrigin: string): void {
		this.received.push({ message, targetOrigin })
		const waiter = this.waiters.find(w => w.type === message.type)
		if (waiter) {
			this.waiters = this.waiters.filter(w => w !== waiter)
			waiter.resolve(message)
		}
	}

	next(type: CanvasMessage['type']): Promise<CanvasMessage> {
		return new Promise(resolve => {
			this.waiters.push({ type, resolve })
		})
	}

	send(
		data: unknown,
		{ origin = window.location.origin, source = this }: { origin?: string; source?: unknown } = {},
	): void {
		const event = new MessageEvent('message', { data, origin })
		Object.defineProperty(event, 'source', { value: source })
		window.dispatchEvent(event)
	}
}

let siteDir = ''
let siteServer: Server | undefined
let prevCssLoading: { disable: boolean; enable: boolean } | undefined
let routes: Routes = {}
let canvas: Canvas | undefined

beforeAll(async () => {
	const root = await createProject({
		...BUTTON_PROJECT,
		'docs/links.glimpse.md': '# Links\n\n```glimpse\nsrc: ./examples/Tasks\nlinks: simulate\n```\n',
		'docs/examples/Tasks.html': '<a href="/tasks" aria-label="My Tasks"><span>3</span></a>',
	})
	const { outDir } = await build(await loadConfig({ root }))
	siteDir = outDir
	siteServer = createServer((req, res) => {
		const pathname = requestPathname(req) ?? '/'
		void serveStatic(req, res, outDir, pathname)
	})
	await new Promise<void>(done => {
		siteServer?.listen(0, '127.0.0.1', done)
	})
	const addr = siteServer.address()
	if (addr === null || typeof addr === 'string') throw new Error('Expected TCP address')
	const siteOrigin = `http://127.0.0.1:${addr.port}`
	prevCssLoading = setCssLoading(false, true)
	const html = await readFile(path.join(outDir, 'canvas.html'), 'utf8')
	const decoded = decodeRoutes(
		JSON.parse(
			/<script type="application\/json" id="glimpse-routes">(.*?)<\/script>/.exec(html)?.[1] ?? '',
		),
	)
	routes = Object.fromEntries(
		Object.entries(decoded).map(([id, entry]) => [
			id,
			{
				...entry,
				variants: Object.fromEntries(
					Object.entries(entry.variants).map(([fw, variant]) => [
						fw,
						{
							...variant,
							css: variant.css ? `${siteOrigin}/${variant.css.replace(/^\/+/, '')}` : null,
						},
					]),
				),
			},
		]),
	)
}, 60_000)

afterAll(async () => {
	if (prevCssLoading) setCssLoading(prevCssLoading.disable, prevCssLoading.enable)
	siteServer?.closeAllConnections()
	await new Promise<void>(done => {
		if (!siteServer) {
			done()
			return
		}
		siteServer.close(() => done())
	})
})

afterEach(async () => {
	vi.useRealTimers()
	await canvas?.dispose()
	canvas = undefined
	document.head.querySelectorAll('link').forEach(l => l.remove())
})

function gatedLoader(needle: string, gate: Promise<void>): (url: string) => Promise<unknown> {
	return async url => {
		if (url.includes(needle)) await gate
		return (await import(pathToFileURL(path.join(siteDir, new URL(url).pathname)).href)) as unknown
	}
}

function start(host: HostRecorder, extra: Partial<Parameters<typeof createCanvas>[0]> = {}) {
	const root = document.createElement('div')
	document.body.replaceChildren(root)
	canvas = createCanvas({
		routes,
		root,
		window,
		parent: host,
		load: url => import(pathToFileURL(path.join(siteDir, new URL(url).pathname)).href),
		...extra,
	})
	return { root, canvas }
}

function Broken() {
	const [crash, setCrash] = useState(false)
	if (crash) throw new Error('Crashed on click')
	return createElement('button', { onClick: () => setCrash(true) }, 'Crash')
}

describe('canvas runtime', () => {
	it('simulates only opted-in links, including icon children and links in portals', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount('docs-links--tasks')
		const icon = root.querySelector('a span')
		icon?.addEventListener('click', event => event.stopPropagation())
		expect(icon?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(
			false,
		)
		expect(root.querySelector('[role="status"]')).toBeNull()

		const portal = document.createElement('a')
		portal.href = '#logout'
		portal.textContent = 'Sign Out'
		document.body.append(portal)
		onTestFinished(() => portal.remove())
		expect(
			portal.dispatchEvent(
				new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }),
			),
		).toBe(false)
		const cancelled = new MouseEvent('click', { bubbles: true, cancelable: true })
		cancelled.preventDefault()
		portal.dispatchEvent(cancelled)
		await c.mount(ID)
		let prevented: boolean | undefined
		portal.addEventListener('click', event => {
			prevented = event.defaultPrevented
			event.preventDefault()
		})
		portal.click()
		expect(prevented).toBe(false)
		expect(
			host.received.map(r => r.message).filter(m => m.type === 'glimpse:simulated-link'),
		).toEqual([
			{ type: 'glimpse:simulated-link', name: 'My Tasks', href: '/tasks' },
			{ type: 'glimpse:simulated-link', name: 'Sign Out', href: '#logout' },
		])
	})

	it('announces repeated links in the focused document without moving focus or leaving stale messages', async () => {
		const { root, canvas: c } = start(new HostRecorder())
		await c.mount('docs-links--tasks')
		const link = root.querySelector('a')
		const region = document.querySelector('[role="status"]')
		expect(region?.getAttribute('aria-live')).toBe('polite')
		expect(region?.getAttribute('aria-atomic')).toBe('true')
		expect(region?.textContent).toBe('')
		expect(root.contains(region)).toBe(false)
		link?.focus()
		vi.useFakeTimers()
		link?.click()
		vi.advanceTimersByTime(100)
		expect(region?.textContent).toContain('My Tasks')
		link?.click()
		expect(region?.textContent).toBe('')
		vi.advanceTimersByTime(100)
		expect(region?.textContent).toContain('My Tasks')
		expect(document.activeElement).toBe(link)
		link?.click()
		link?.setAttribute('aria-label', 'Inbox')
		link?.click()
		vi.advanceTimersByTime(100)
		expect(region?.textContent).toContain('Inbox')
		vi.advanceTimersByTime(4900)
		expect(region?.textContent).toBe('')
		link?.click()
		await c.dispose()
		vi.advanceTimersByTime(100)
		expect(region?.isConnected).toBe(false)
		expect(region?.textContent).toBe('')
	})

	it('keeps isolated demo feedback outside the example and removes it on remount', async () => {
		const { root, canvas: c } = start(new HostRecorder(), { parent: undefined })
		await c.mount('docs-links--tasks')
		root.querySelector('a')?.click()
		const status = document.querySelector('.glimpse-link-status')
		expect(status?.textContent).toContain('My Tasks')
		expect(status?.getAttribute('aria-hidden')).toBe('true')
		expect(document.querySelectorAll('[role="status"]')).toHaveLength(1)
		expect(root.contains(status)).toBe(false)
		await c.mount(ID)
		expect(status?.isConnected).toBe(false)
	})

	it('mounts the primary React variant with extracted default props and its CSS', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		const ready = host.next('glimpse:ready')
		await c.mount(ID)
		expect(await ready).toEqual({
			type: 'glimpse:ready',
			id: ID,
			framework: 'react',
			agent: false,
			props: { label: 'Press me', size: 'md', disabled: false },
			requestId: null,
		})
		expect(host.received[0]?.targetOrigin).toBe(window.location.origin)
		const button = root.querySelector('button')
		expect(button?.className).toBe('md')
		expect(button?.textContent).toBe('Press me 0')
		expect([...document.head.querySelectorAll('link')].map(l => l.getAttribute('href'))).toEqual([
			expect.stringMatching(/assets\/docs-examples-Basic-react-[\w-]+\.css$/),
		])
	})

	it('applies live control updates from the host and reports state', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const state = host.next('glimpse:state')
		host.send({
			type: 'glimpse:set-props',
			props: { label: 'Saved', size: 'lg' },
			requestId: 'set-1',
		})
		expect(await state).toEqual({
			type: 'glimpse:state',
			id: ID,
			framework: 'react',
			props: { label: 'Saved', size: 'lg', disabled: false },
			requestId: 'set-1',
		})
		expect(root.querySelector('button')?.className).toBe('lg')
		expect(root.querySelector('button')?.textContent).toBe('Saved 0')
	})

	it('ignores messages from other origins or windows and rejects malformed ones', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		host.send(
			{ type: 'glimpse:set-props', props: { label: 'evil' } },
			{ origin: 'https://evil.test' },
		)
		host.send({ type: 'glimpse:set-props', props: { label: 'evil' } }, { source: {} })
		const error = host.next('glimpse:error')
		host.send({ type: 'glimpse:set-props', props: { label: { toString: 'x' } } })
		expect(await error).toEqual({
			type: 'glimpse:error',
			message: 'Rejected malformed message',
			requestId: null,
			code: 'render',
		})
		const state = host.next('glimpse:state')
		host.send({ type: 'glimpse:get-state' })
		expect(await state).toMatchObject({ props: { label: 'Press me' } })
		expect(root.querySelector('button')?.textContent).toBe('Press me 0')
	})

	it('posts to and accepts messages only from configured shellOrigin in cross-origin mode', async () => {
		const shellOrigin = 'http://127.0.0.1:4173'
		const host = new HostRecorder()
		const { root, canvas: c } = start(host, { shellOrigin })
		const ready = host.next('glimpse:ready')
		await c.mount(ID)
		await ready
		expect(host.received[0]?.targetOrigin).toBe(shellOrigin)

		// Messages from preview's own origin or another origin are ignored
		host.send(
			{ type: 'glimpse:set-props', props: { label: 'same-origin-spoof' } },
			{ origin: window.location.origin },
		)
		host.send(
			{ type: 'glimpse:set-props', props: { label: 'evil-origin' } },
			{ origin: 'http://127.0.0.1:9999' },
		)

		// Messages from configured shellOrigin are processed and answered with targetOrigin = shellOrigin
		const state = host.next('glimpse:state')
		host.send(
			{ type: 'glimpse:set-props', props: { label: 'Trusted shell' }, requestId: 'xo-1' },
			{ origin: shellOrigin },
		)
		expect(await state).toMatchObject({
			props: { label: 'Trusted shell' },
			requestId: 'xo-1',
		})
		expect(host.received.at(-1)?.targetOrigin).toBe(shellOrigin)
		expect(root.querySelector('button')?.textContent).toBe('Trusted shell 0')

		// Invalid shellOrigin fails closed
		for (const bad of ['*', 'null', 'http://127.0.0.1:4173/path', 'javascript:alert(1)']) {
			expect(() => start(new HostRecorder(), { shellOrigin: bad })).toThrow(/Invalid shellOrigin/)
		}
	})

	it('swaps frameworks in place: unmounts React, drops its CSS, mounts the custom element', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const ready = host.next('glimpse:ready')
		host.send({ type: 'glimpse:mount', id: ID, framework: 'wc' })
		expect(await ready).toMatchObject({ framework: 'wc', props: {} })
		expect(root.querySelector('button')).toBeNull()
		expect(document.head.querySelectorAll('link')).toHaveLength(0)
		const element = root.firstElementChild
		expect(element?.tagName.toLowerCase()).toBe('glimpse-button')
		expect(element?.textContent).toBe('Press me')

		const state = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-props', props: { label: 'Hola' } })
		await state
		expect(element?.getAttribute('label')).toBe('Hola')
		expect(element?.textContent).toBe('Hola')
	})

	it('keeps the previous variant rendered until the next framework chunk finishes loading', async () => {
		const host = new HostRecorder()
		let releaseWc: (() => void) | undefined
		const wcGate = new Promise<void>(resolve => {
			releaseWc = resolve
		})
		const { root, canvas: c } = start(host, {
			load: gatedLoader('-wc-', wcGate),
		})
		await c.mount(ID)
		expect(root.querySelector('button')?.textContent).toBe('Press me 0')

		const swap = c.mount(ID, 'wc')
		await Promise.resolve()
		expect(root.querySelector('button')?.textContent).toBe('Press me 0')

		releaseWc?.()
		await swap
		expect(root.querySelector('button')).toBeNull()
		expect(root.firstElementChild?.tagName.toLowerCase()).toBe('glimpse-button')
	})

	it('falls back to the primary live variant for code-only frameworks and errors for unknown ids', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		const ready = host.next('glimpse:ready')
		await c.mount(ID, 'vue')
		expect(await ready).toMatchObject({ framework: 'react' })
		const error = host.next('glimpse:error')
		await expect(c.mount('nope')).rejects.toThrow('Unknown example "nope"')
		expect(await error).toEqual({
			type: 'glimpse:error',
			message: 'Unknown example "nope"',
			requestId: null,
			code: 'render',
		})
	})
})

describe('canvas workbench messages', () => {
	it('resets props to the extracted defaults', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const edited = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-props', props: { label: 'Edited' } })
		await edited
		const reset = host.next('glimpse:state')
		host.send({ type: 'glimpse:reset-props' })
		expect(await reset).toMatchObject({ props: { label: 'Press me', size: 'md', disabled: false } })
		expect(root.querySelector('button')?.textContent).toBe('Press me 0')
	})

	it('applies the environment inside the canvas document only', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		expect(root.hasAttribute('data-glimpse-root')).toBe(true)
		expect(document.documentElement.hasAttribute('data-glimpse-embedded')).toBe(true)
		const state = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-env', env: { theme: 'dark', dir: 'rtl', outlines: true } })
		host.send({ type: 'glimpse:get-state' })
		await state
		const html = document.documentElement
		expect([html.dataset['theme'], html.dir]).toEqual(['dark', 'rtl'])
		expect(html.hasAttribute('data-glimpse-outlines')).toBe(true)
		const restored = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-env', env: { dir: 'ltr' } })
		host.send({ type: 'glimpse:get-state' })
		await restored
		expect([html.dataset['theme'], html.dir]).toEqual(['dark', 'ltr'])
	})

	it('applies and clears environment styles inside nested open shadow roots', async () => {
		const host = new HostRecorder()
		const { root } = start(host, { env: { ...DEFAULT_ENV, reduceMotion: true } })
		const component = document.createElement('section')
		const shadow = component.attachShadow({ mode: 'open' })
		const nested = document.createElement('div')
		shadow.append(nested)
		const inner = nested.attachShadow({ mode: 'open' })
		const button = document.createElement('button')
		button.style.animationDuration = '2s'
		inner.append(button)
		root.append(component)
		const state = host.next('glimpse:state')
		host.send({ type: 'glimpse:get-state' })
		await state
		expect(getComputedStyle(button).animationDuration).toBe('0s')
		const updated = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-env', env: { outlines: true, grid: true } })
		host.send({ type: 'glimpse:get-state' })
		await updated
		expect(inner.querySelectorAll('style[data-glimpse-env]')).toHaveLength(1)
		expect(getComputedStyle(button).outlineStyle).toBe('solid')
		expect(getComputedStyle(document.body).backgroundSize).toBe('8px 8px')
		expect(getComputedStyle(component).backgroundImage).not.toContain('linear-gradient')
		expect(getComputedStyle(nested).backgroundImage).not.toContain('linear-gradient')
		expect(getComputedStyle(button).animationDuration).toBe('0s')
		const reset = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-env', env: { outlines: false, reduceMotion: false } })
		host.send({ type: 'glimpse:get-state' })
		await reset
		expect(getComputedStyle(document.body).backgroundSize).toBe('8px 8px')
		expect(shadow.querySelector('[data-glimpse-env]')).toBeNull()
		expect(inner.querySelector('[data-glimpse-env]')).toBeNull()
		expect(getComputedStyle(button).animationDuration).toBe('2s')
	})

	it('delivers oversized mount failures as decodable errors with the request id', async () => {
		const host = new HostRecorder()
		const message = 'x'.repeat(MAX_ERROR_LENGTH + 2)
		start(host, {
			load: async () => {
				throw new Error(message)
			},
		})
		const error = host.next('glimpse:error')
		host.send({ type: 'glimpse:mount', id: ID, requestId: 'mount-failed' })
		expect(decodeCanvasMessage(await error)).toEqual({
			type: 'glimpse:error',
			requestId: 'mount-failed',
			code: 'render',
			message: message.slice(0, MAX_ERROR_LENGTH - 1) + '…',
		})
	})

	it('runs declarative steps, reporting each step and a final inspection', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const complete = host.next('glimpse:run-complete')
		host.send({
			type: 'glimpse:run-steps',
			runId: 'run-1',
			steps: [{ click: 'Press me 0' }, { waitFor: 'Press me 1' }, { press: 'Enter' }],
		})
		expect(await complete).toMatchObject({
			type: 'glimpse:run-complete',
			runId: 'run-1',
			ok: true,
			inspection: {
				focus: { role: 'button', name: 'Press me 2', states: ['focused'] },
				nodes: [{ role: 'button', name: 'Press me 2' }],
			},
		})
		const steps = host.received.filter(r => r.message.type === 'glimpse:step').map(r => r.message)
		expect(steps).toEqual(
			[0, 1, 2].map(index => ({
				type: 'glimpse:step',
				runId: 'run-1',
				index,
				ok: true,
				error: null,
			})),
		)
		expect(root.querySelector('button')?.textContent).toBe('Press me 2')
	})

	it('keeps window errors local to replay and ignores ResizeObserver notifications', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const run = (runId: string) => {
			const complete = host.next('glimpse:run-complete')
			host.send({ type: 'glimpse:run-steps', runId, steps: [{ click: 'button' }] })
			return complete
		}
		window.dispatchEvent(new ErrorEvent('error', { message: 'Caught by application boundary' }))
		window.dispatchEvent(
			Object.assign(new Event('unhandledrejection'), { reason: new Error('Playback interrupted') }),
		)
		root.addEventListener(
			'click',
			() => {
				window.dispatchEvent(
					new ErrorEvent('error', {
						message: 'ResizeObserver loop completed with undelivered notifications.',
					}),
				)
			},
			{ once: true },
		)
		expect(await run('warning')).toMatchObject({ ok: true })
		root.addEventListener(
			'click',
			() => {
				window.dispatchEvent(new ErrorEvent('error', { message: 'Handler failed' }))
			},
			{ once: true },
		)
		expect(await run('failed')).toMatchObject({ ok: false, tainted: false })
		expect(await run('retry')).toMatchObject({ ok: true })
		expect(host.received.some(({ message }) => message.type === 'glimpse:error')).toBe(false)
		await expect(c.audit()).resolves.toBeDefined()
	})

	it('reports a post-mount React crash and fails the triggering replay step', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mountSandbox({
			id: ID,
			framework: 'react',
			renderer: reactRenderer,
			module: { default: Broken },
			controls: [],
			props: {},
		})
		const complete = host.next('glimpse:run-complete')
		const error = host.next('glimpse:error')
		host.send({ type: 'glimpse:run-steps', runId: 'crash', steps: [{ click: 'Crash' }] })
		expect(await complete).toMatchObject({ ok: false })
		expect(await error).toMatchObject({ message: 'Crashed on click' })
		expect(host.received.map(r => r.message)).toContainEqual({
			type: 'glimpse:step',
			runId: 'crash',
			index: 0,
			ok: false,
			error: 'Crashed on click',
		})
	})

	it('stops at the first failing step', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		const complete = host.next('glimpse:run-complete')
		host.send({
			type: 'glimpse:run-steps',
			runId: 'run-2',
			steps: [{ click: 'Nope' }, { click: 'Press me 0' }],
		})
		expect(await complete).toMatchObject({ ok: false })
		const steps = host.received.filter(r => r.message.type === 'glimpse:step').map(r => r.message)
		expect(steps).toEqual([
			{
				type: 'glimpse:step',
				runId: 'run-2',
				index: 0,
				ok: false,
				error: 'No element matches "Nope"',
			},
		])
	})

	it('answers inspect requests', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		const inspection = host.next('glimpse:inspection')
		host.send({ type: 'glimpse:inspect' })
		expect(await inspection).toMatchObject({
			inspection: {
				focus: null,
				nodes: [{ role: 'button', name: 'Press me 0' }],
				truncated: false,
			},
		})
	})
})

describe('canvas run deadline', () => {
	it('times out a stuck act, taints the canvas, and refuses later requests', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host, { runTimeoutMs: 40 })
		await c.mount(ID)
		Reflect.set(window, 'glimpseAgent', { act: () => new Promise(() => {}) })
		try {
			const complete = host.next('glimpse:run-complete')
			host.send({
				type: 'glimpse:run-steps',
				runId: 'stuck',
				steps: [{ act: 'Save' }, { click: 'Press me 0' }],
			})
			expect(await complete).toMatchObject({ runId: 'stuck', ok: false, tainted: true })
			expect(host.received.map(r => r.message).filter(m => m.type === 'glimpse:step')).toEqual([
				{
					type: 'glimpse:step',
					runId: 'stuck',
					index: 0,
					ok: false,
					error: 'Timed out after 40ms',
				},
			])
			const refused = host.next('glimpse:error')
			host.send({ type: 'glimpse:get-state', requestId: 'later' })
			expect(await refused).toEqual({
				type: 'glimpse:error',
				message: TAINTED_MESSAGE,
				requestId: 'later',
				code: 'render',
			})
			const rerun = host.next('glimpse:run-complete')
			host.send({ type: 'glimpse:run-steps', runId: 'again', steps: [{ click: 'Press me 0' }] })
			expect(await rerun).toMatchObject({ runId: 'again', ok: false, tainted: true })
		} finally {
			Reflect.deleteProperty(window, 'glimpseAgent')
		}
	})
})

describe('canvas prop boundary', () => {
	it('refuses undeclared or mistyped props, leaving the example untouched', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		for (const props of [{ onclick: 'alert(1)' }, { size: 'xl' }, { disabled: 'yes' }]) {
			const error = host.next('glimpse:error')
			host.send({ type: 'glimpse:set-props', props })
			expect((await error).type).toBe('glimpse:error')
		}
		expect(
			host.received.filter(r => r.message.type === 'glimpse:error').map(r => r.message),
		).toEqual([
			{
				type: 'glimpse:error',
				message: 'Rejected props: "onclick" is not a declared control',
				requestId: null,
				code: 'render',
			},
			{
				type: 'glimpse:error',
				message: 'Rejected props: "size" must be "sm" | "md" | "lg"',
				requestId: null,
				code: 'render',
			},
			{
				type: 'glimpse:error',
				message: 'Rejected props: "disabled" must be boolean',
				requestId: null,
				code: 'render',
			},
		])
		expect(root.querySelector('button')?.className).toBe('md')
		expect(root.querySelector('button')?.getAttribute('onclick')).toBeNull()
	})

	it('route tables must carry each variant’s control schema', () => {
		expect(() =>
			decodeRoutes({
				a: { primary: 'wc', variants: { wc: { entry: 'x.js', css: null, props: {} } } },
			}),
		).toThrow('Invalid route "a" (wc)')
	})
})

describe('preview agent calls', () => {
	it('forwards snapshot/query/act to window.glimpseAgent and answers with correlated JSON', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host, { agentTimeoutMs: 40 })
		await c.mount(ID)
		const missing = host.next('glimpse:agent-result')
		host.send({ type: 'glimpse:agent-call', requestId: 'a0', tool: 'snapshot', input: {} })
		expect(await missing).toMatchObject({
			ok: false,
			tainted: false,
			error: 'This preview exposes no agent with "snapshot" (window.glimpseAgent)',
		})
		const calls: unknown[] = []
		Reflect.set(window, 'glimpseAgent', {
			snapshot: () => [{ ref: 'c1', component: 'button', label: 'Press me', actions: ['press'] }],
			query: (input: unknown) => {
				calls.push(input)
				return Promise.resolve([])
			},
			act: () => new Promise(() => {}),
		})
		try {
			const snapshot = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'a1', tool: 'snapshot', input: {} })
			expect(await snapshot).toEqual({
				type: 'glimpse:agent-result',
				requestId: 'a1',
				ok: true,
				result: [{ ref: 'c1', component: 'button', label: 'Press me', actions: ['press'] }],
				error: null,
				tainted: false,
			})
			const query = host.next('glimpse:agent-result')
			host.send({
				type: 'glimpse:agent-call',
				requestId: 'a2',
				tool: 'query',
				input: { text: 'Press' },
			})
			await query
			expect(calls).toEqual([{ text: 'Press' }])
			const stuck = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'a3', tool: 'act', input: { steps: [] } })
			expect(await stuck).toMatchObject({
				requestId: 'a3',
				ok: false,
				tainted: true,
				error: 'Agent act timed out after 40ms',
			})
		} finally {
			Reflect.deleteProperty(window, 'glimpseAgent')
		}
	})

	it('omits undefined object properties in agent results while still rejecting non-JSON values', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		Reflect.set(window, 'glimpseAgent', {
			act: () => ({ ok: true, results: [{ ref: 'sw1', label: undefined, checked: true }] }),
			snapshot: () => ({ ok: true, bad: Number.NaN }),
			query: () => undefined,
		})
		try {
			const actResult = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'u1', tool: 'act', input: { steps: [] } })
			expect(await actResult).toEqual({
				type: 'glimpse:agent-result',
				requestId: 'u1',
				ok: true,
				result: { ok: true, results: [{ ref: 'sw1', checked: true }] },
				error: null,
				tainted: false,
			})
			const badResult = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'u2', tool: 'snapshot', input: {} })
			expect(await badResult).toMatchObject({
				requestId: 'u2',
				ok: false,
				error: 'Agent snapshot returned an unsupported or oversized value',
			})
			const undefinedResult = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'u3', tool: 'query', input: {} })
			expect(await undefinedResult).toMatchObject({
				requestId: 'u3',
				ok: false,
				error: 'Agent query returned an unsupported or oversized value',
			})
		} finally {
			Reflect.deleteProperty(window, 'glimpseAgent')
		}
	})
})

describe('fit mode', () => {
	it('marks fit documents and reports a content height right after mounting', async () => {
		const host = new HostRecorder()
		const height = host.next('glimpse:height')
		const { canvas: c } = start(host, { fit: true })
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(true)
		await c.mount(ID)
		expect(JSON.stringify(await height)).toMatch(/^\{"type":"glimpse:height","height":\d+\}$/)
		await c.dispose()
		document.documentElement.removeAttribute('data-glimpse-fit')
		start(new HostRecorder())
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(false)
	})
})

describe('agent result budget', () => {
	it('refuses DAG-shaped agent results instead of expanding them', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		let dag: unknown = { ref: 'c1' }
		for (let i = 0; i < 14; i++) dag = { a: dag, b: dag }
		Reflect.set(window, 'glimpseAgent', { snapshot: () => dag })
		try {
			const result = host.next('glimpse:agent-result')
			host.send({ type: 'glimpse:agent-call', requestId: 'dag', tool: 'snapshot', input: {} })
			expect(await result).toMatchObject({
				ok: false,
				error: 'Agent snapshot returned an unsupported or oversized value',
			})
		} finally {
			Reflect.deleteProperty(window, 'glimpseAgent')
		}
	})
})

function chunk(onLoad: () => void, onUnmount?: () => void) {
	const renderer = {
		mount: (container: HTMLElement) => {
			container.textContent = 'x'
			return container
		},
		update: () => {},
		unmount: (container: HTMLElement) => {
			container.replaceChildren()
			onUnmount?.()
		},
	}
	return () => {
		onLoad()
		return Promise.resolve({ default: { renderer, module: {} } })
	}
}

const failingFor =
	(marker: string, load: () => Promise<unknown>) =>
	(url: string): Promise<unknown> =>
		url.includes(marker) ? Promise.reject(new Error('Chunk failed')) : load()

const routeLoader =
	(marker: string, onMatch: () => Promise<unknown>, fallback: () => Promise<unknown>) =>
	(url: string): Promise<unknown> =>
		url.includes(marker) ? onMatch() : fallback()

function once(effect: () => void): () => void {
	let done = false
	return () => {
		if (!done) effect()
		done = true
	}
}

describe('per-variant agents', () => {
	it('never lets one variant’s agent survive into another variant or a failed mount', async () => {
		const host = new HostRecorder()
		const agent = { snapshot: () => [] }
		let loads = 0
		const load = chunk(() => {
			loads++
		})
		const { canvas: c } = start(host, {
			load: failingFor('-wc-', load),
		})
		await c.mount(ID)
		Reflect.set(window, 'glimpseAgent', agent)
		await expect(c.mount(ID, 'wc')).rejects.toThrow('Chunk failed')
		expect(Reflect.get(window, 'glimpseAgent')).toBeUndefined()
		await c.mount(ID)
		expect(loads).toBe(2)
		const result = host.next('glimpse:agent-result')
		host.send({ type: 'glimpse:agent-call', requestId: 's', tool: 'snapshot', input: {} })
		await expect(result).resolves.toMatchObject({
			ok: false,
			error: 'This preview exposes no agent with "snapshot" (window.glimpseAgent)',
		})
	})

	it('clears window.glimpseAgent after teardown so unmount hooks cannot leak into the next variant', async () => {
		const host = new HostRecorder()
		const leaked = { snapshot: () => [{ ref: 'leaked' }] }
		const reactLoad = chunk(
			() => {},
			() => {
				Reflect.set(window, 'glimpseAgent', leaked)
			},
		)
		const wcLoad = chunk(() => {})
		const { canvas: c } = start(host, {
			load: routeLoader('-wc-', wcLoad, reactLoad),
		})
		await c.mount(ID, 'react')
		await c.mount(ID, 'wc')
		expect(Reflect.get(window, 'glimpseAgent')).toBeUndefined()
		const result = host.next('glimpse:agent-result')
		host.send({
			type: 'glimpse:agent-call',
			requestId: 'after-teardown',
			tool: 'snapshot',
			input: {},
		})
		await expect(result).resolves.toMatchObject({
			ok: false,
			error: 'This preview exposes no agent with "snapshot" (window.glimpseAgent)',
		})
	})

	it('re-exposes an agent a module registered once at evaluation time', async () => {
		const host = new HostRecorder()
		const agent = { snapshot: () => [{ ref: 'module' }] }
		const { canvas: c } = start(host, {
			load: chunk(once(() => Reflect.set(window, 'glimpseAgent', agent))),
		})
		await c.mount(ID)
		await c.mount(ID)
		expect(Reflect.get(window, 'glimpseAgent')).toBe(agent)
		await c.dispose()
		expect(Reflect.get(window, 'glimpseAgent')).toBeUndefined()
	})
})

describe('fit cap', () => {
	it('restores scrolling instead of clipping when content outgrows the host cap', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host, { fit: true })
		let contentHeight = MAX_FIT_HEIGHT + 400
		Object.defineProperty(root, 'scrollHeight', { configurable: true, get: () => contentHeight })
		const tall = host.next('glimpse:height')
		await c.mount(ID)
		expect(await tall).toEqual({ type: 'glimpse:height', height: MAX_FIT_HEIGHT + 400 })
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(false)
		contentHeight = 300
		const short = host.next('glimpse:height')
		await c.mount(ID)
		expect(await short).toEqual({ type: 'glimpse:height', height: 300 })
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(true)
		await c.dispose()
		document.documentElement.removeAttribute('data-glimpse-fit')
	})

	it('shrinks to the padded mount height even with a fixed footer at the old viewport edge', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host, { fit: true })
		let height = 348
		Object.defineProperty(root, 'scrollHeight', { get: () => height })
		root.getBoundingClientRect = () => new DOMRect(0, 0, 300, height)
		const grown = host.next('glimpse:height')
		await c.mount(ID)
		expect(await grown).toEqual({ type: 'glimpse:height', height: 348 })
		const footer = document.createElement('footer')
		footer.style.position = 'fixed'
		footer.getBoundingClientRect = () => new DOMRect(0, 318, 300, 30)
		const shrunk = host.next('glimpse:height')
		document.body.append(footer)
		height = 78
		root.style.height = '78px'
		expect(await shrunk).toEqual({ type: 'glimpse:height', height: 78 })
		await c.dispose()
		document.documentElement.removeAttribute('data-glimpse-fit')
	})

	it('clamps extreme heights to MAX_HEIGHT and remeasures when an overlay opens after mount', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host, { fit: true })
		let contentHeight = 200
		Object.defineProperty(root, 'scrollHeight', { configurable: true, get: () => contentHeight })
		const initial = host.next('glimpse:height')
		await c.mount(ID)
		expect(await initial).toEqual({ type: 'glimpse:height', height: 200 })
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(true)

		const overlay = document.createElement('div')
		overlay.getBoundingClientRect = () => ({
			top: 0,
			left: 0,
			right: 200,
			bottom: MAX_HEIGHT + 50_000,
			width: 200,
			height: MAX_HEIGHT + 50_000,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		})
		const grown = host.next('glimpse:height')
		document.body.append(overlay)
		expect(await grown).toEqual({ type: 'glimpse:height', height: MAX_HEIGHT })
		expect(document.documentElement.hasAttribute('data-glimpse-fit')).toBe(false)

		overlay.remove()
		await c.dispose()
		document.documentElement.removeAttribute('data-glimpse-fit')
	})
})

function readMessage(value: unknown): string {
	return typeof value === 'object' && value !== null && 'message' in value
		? String(value.message)
		: ''
}

function setCssLoading(disable: boolean, enable: boolean): { disable: boolean; enable: boolean } {
	const happy: unknown = Reflect.get(window, 'happyDOM')
	if (typeof happy !== 'object' || happy === null) return { disable: true, enable: false }
	const settings: unknown = Reflect.get(happy, 'settings')
	if (typeof settings !== 'object' || settings === null) return { disable: true, enable: false }
	const prev = {
		disable: Reflect.get(settings, 'disableCSSFileLoading') === true,
		enable: Reflect.get(settings, 'enableCSSFileLoading') === true,
	}
	Reflect.set(settings, 'disableCSSFileLoading', disable)
	Reflect.set(settings, 'enableCSSFileLoading', enable)
	return prev
}

async function startCssServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
	const server = createServer(handler)
	await new Promise<void>(done => {
		server.listen(0, '127.0.0.1', done)
	})
	onTestFinished(() => {
		server.closeAllConnections()
		return new Promise<void>(done => {
			server.close(() => done())
		})
	})
	const addr = server.address()
	if (addr === null || typeof addr === 'string') throw new Error('Expected TCP address')
	return `http://127.0.0.1:${addr.port}/variant.css`
}

function routesWithCss(cssUrl: string): Routes {
	return {
		[ID]: {
			primary: 'react',
			variants: {
				react: {
					entry: '/assets/entry.js',
					css: cssUrl,
					props: {},
					controls: [],
				},
			},
		},
	}
}

describe('variant stylesheet loading', () => {
	it('waits for variant CSS to load before calling renderer.mount', async () => {
		const { promise: requested, resolve: onRequest } = Promise.withResolvers<void>()
		const { promise: release, resolve: allowCss } = Promise.withResolvers<void>()
		const cssUrl = await startCssServer((_req, res) => {
			onRequest()
			void release.then(() => {
				res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
				res.end('.styled { color: rgb(220, 38, 38); }')
				return undefined
			})
		})
		const prev = setCssLoading(false, true)
		try {
			const host = new HostRecorder()
			const order: string[] = []
			const renderer = {
				mount: (container: HTMLElement) => {
					order.push('renderer-mount')
					container.textContent = 'mounted'
					return container
				},
				update: () => {},
				unmount: (container: HTMLElement) => container.replaceChildren(),
			}
			const { canvas: c } = start(host, {
				routes: routesWithCss(cssUrl),
				load: () => Promise.resolve({ default: { renderer, module: {} } }),
			})
			const ready = host.next('glimpse:ready')
			const mounting = c.mount(ID)
			await requested
			expect(document.head.querySelector('link')).not.toBeNull()
			expect(order).toEqual([])
			order.push('css-loaded')
			allowCss()
			await mounting
			await ready
			order.push('glimpse:ready')
			expect(order).toEqual(['css-loaded', 'renderer-mount', 'glimpse:ready'])
		} finally {
			allowCss()
			setCssLoading(prev.disable, prev.enable)
		}
	})

	it('fails mount and emits glimpse:error without mounting when variant CSS errors', async () => {
		const cssUrl = await startCssServer((_req, res) => {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
			res.end('Not found')
		})
		const prev = setCssLoading(false, true)
		try {
			const host = new HostRecorder()
			const mountSpy = vi.fn<() => void>()
			const renderer = { mount: mountSpy, update: () => {}, unmount: () => {} }
			const { canvas: c } = start(host, {
				routes: routesWithCss(cssUrl),
				load: () => Promise.resolve({ default: { renderer, module: {} } }),
			})
			const error = host.next('glimpse:error')
			await expect(c.mount(ID)).rejects.toThrow(/Failed to load stylesheet/)
			const message = await error
			expect(message).toMatchObject({ type: 'glimpse:error', code: 'stylesheet' })
			expect(readMessage(message)).toMatch(/Failed to load stylesheet/)
			expect(mountSpy).not.toHaveBeenCalled()
			expect(document.head.querySelectorAll('link')).toHaveLength(0)
			expect(host.received.some(r => r.message.type === 'glimpse:ready')).toBe(false)
		} finally {
			setCssLoading(prev.disable, prev.enable)
		}
	})

	it('fails mount and emits glimpse:error when variant CSS times out', async () => {
		const { promise: requested, resolve: onRequest } = Promise.withResolvers<void>()
		const cssUrl = await startCssServer(() => {
			onRequest()
		})
		const prev = setCssLoading(false, true)
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const host = new HostRecorder()
			const mountSpy = vi.fn<() => void>()
			const renderer = { mount: mountSpy, update: () => {}, unmount: () => {} }
			const { canvas: c } = start(host, {
				routes: routesWithCss(cssUrl),
				load: () => Promise.resolve({ default: { renderer, module: {} } }),
			})
			const error = host.next('glimpse:error')
			const outcome = c.mount(ID).then(
				() => null,
				(e: unknown) => e,
			)
			await requested
			expect(document.head.querySelector('link')).not.toBeNull()
			vi.advanceTimersByTime(10_000)
			const rejected = await outcome
			expect(rejected).toBeInstanceOf(Error)
			expect(readMessage(rejected)).toMatch(/Timed out after \d+ms loading stylesheet/)
			const message = await error
			expect(message).toMatchObject({ type: 'glimpse:error', code: 'stylesheet' })
			expect(readMessage(message)).toMatch(/Timed out after \d+ms loading stylesheet/)
			expect(mountSpy).not.toHaveBeenCalled()
			expect(document.head.querySelectorAll('link')).toHaveLength(0)
		} finally {
			setCssLoading(prev.disable, prev.enable)
		}
	})

	it('lazy-loads the a11y runner only when audited, caches it, and highlights elements cleanly', async () => {
		const host = new HostRecorder()
		const runA11yAudit = vi.fn<() => Promise<unknown>>(() =>
			Promise.resolve({
				available: true,
				violations: [
					{
						id: 'button-name',
						impact: 'critical',
						help: 'Buttons must have discernible text',
						helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
						tags: ['wcag2a'],
						nodes: [
							{
								target: ['#target-btn'],
								html: '<button id="target-btn"></button>',
								summary: 'Element has no accessible name',
							},
						],
					},
				],
				incomplete: [],
				passes: 12,
				truncated: false,
				error: null,
			}),
		)
		const loadA11y = vi.fn<() => Promise<unknown>>(() => Promise.resolve({ runA11yAudit }))
		const renderer = {
			mount(container: HTMLElement) {
				const btn = document.createElement('button')
				btn.id = 'target-btn'
				btn.getBoundingClientRect = () => ({
					top: 10,
					left: 20,
					width: 100,
					height: 32,
					right: 120,
					bottom: 42,
					x: 20,
					y: 10,
					toJSON: () => ({}),
				})
				container.append(btn)
			},
			update: () => {},
			unmount() {
				document.getElementById('target-btn')?.remove()
			},
		}
		const { canvas: c } = start(host, {
			load: () => Promise.resolve({ default: { renderer, module: {} } }),
			a11y: { entry: 'a11y/glimpse-a11y-test.js', tags: ['wcag2a'], disabledRules: ['region'] },
			loadA11y,
		})
		await c.mount(ID)
		expect(loadA11y).not.toHaveBeenCalled()

		const firstResult = host.next('glimpse:audit-result')
		host.send({ type: 'glimpse:audit', requestId: 'a1' })
		const msg1 = await firstResult
		expect(msg1).toMatchObject({
			type: 'glimpse:audit-result',
			requestId: 'a1',
			report: { available: true, passes: 12 },
		})
		expect(loadA11y).toHaveBeenCalledTimes(1)
		expect(runA11yAudit).toHaveBeenCalledTimes(1)

		const secondResult = host.next('glimpse:audit-result')
		host.send({ type: 'glimpse:audit', requestId: 'a2' })
		await secondResult
		expect(loadA11y).toHaveBeenCalledTimes(1)
		expect(runA11yAudit).toHaveBeenCalledTimes(2)

		host.send({ type: 'glimpse:highlight', target: ['#target-btn'] })
		await vi.waitFor(() => expect(document.querySelector('[data-glimpse-internal]')).not.toBeNull())
		host.send({ type: 'glimpse:highlight', target: null })
		await vi.waitFor(() => expect(document.querySelector('[data-glimpse-internal]')).toBeNull())

		await c.dispose()
	})

	it('returns unavailable report without loading anything when a11y is not configured', async () => {
		const host = new HostRecorder()
		const loadA11y = vi.fn<() => Promise<unknown>>()
		const { canvas: c } = start(host, { a11y: null, loadA11y })
		await c.mount(ID)
		const result = host.next('glimpse:audit-result')
		host.send({ type: 'glimpse:audit', requestId: 'a3' })
		expect(await result).toMatchObject({
			type: 'glimpse:audit-result',
			requestId: 'a3',
			report: { available: false, violations: [], incomplete: [], passes: 0 },
		})
		expect(loadA11y).not.toHaveBeenCalled()
		await c.dispose()
	})
})

function titleText(props: Record<string, unknown>): string {
	const value = props['title']
	return typeof value === 'string' ? value : 'default'
}

function makeEphemeralRenderer() {
	return {
		mount(container: HTMLElement, _mod: unknown, props: Record<string, unknown>) {
			const btn = document.createElement('button')
			btn.textContent = titleText(props)
			container.replaceChildren(btn)
			return container
		},
		update(container: HTMLElement, props: Record<string, unknown>) {
			const btn = container.querySelector('button')
			if (btn) btn.textContent = titleText(props)
		},
		unmount(container: HTMLElement) {
			container.replaceChildren()
		},
	}
}

function expectHtmlSnapshot(msg: CanvasMessage) {
	if (msg.type !== 'glimpse:html-snapshot') {
		throw new Error(`Expected glimpse:html-snapshot, got ${msg.type}`)
	}
	return msg
}

function expectTokensMessage(msg: CanvasMessage) {
	if (msg.type !== 'glimpse:tokens') {
		throw new Error(`Expected glimpse:tokens, got ${msg.type}`)
	}
	return msg
}

function makeCountingSandboxRenderer() {
	let mountCount = 0
	let unmountCount = 0
	const renderer = {
		id: 'react',
		extensions: ['.tsx'],
		mount(container: HTMLElement, _mod: unknown, props: Record<string, unknown>) {
			mountCount++
			const btn = document.createElement('button')
			btn.textContent = `${titleText(props)} #${mountCount}`
			container.replaceChildren(btn)
			return container
		},
		update(container: HTMLElement, props: Record<string, unknown>) {
			const btn = container.querySelector('button')
			if (btn) btn.textContent = `${titleText(props)} #${mountCount}`
		},
		unmount(container: HTMLElement) {
			unmountCount++
			container.replaceChildren()
		},
	}
	return {
		renderer,
		get mountCount() {
			return mountCount
		},
		get unmountCount() {
			return unmountCount
		},
	}
}

describe('ephemeral variant hot-swap', () => {
	it('preserves the preview and agent on import failure only for the same framework', async () => {
		const host = new HostRecorder()
		const { canvas: c, root } = start(host, {
			load: failingFor(
				'/ephemeral/',
				chunk(() => {}),
			),
		})
		await c.mount(ID)
		const agent = { snapshot: () => [] }
		Reflect.set(window, 'glimpseAgent', agent)
		const attempt = (framework: string) => {
			const failure = host.next('glimpse:error')
			host.send({
				type: 'glimpse:mount-ephemeral',
				id: ID,
				framework,
				entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
				cssUrl: null,
				controls: [],
				props: {},
				requestId: framework,
			})
			return failure
		}
		expect(await attempt('react')).toMatchObject({ code: 'preserved', message: 'Chunk failed' })
		expect(root.textContent).toBe('x')
		expect(Reflect.get(window, 'glimpseAgent')).toBe(agent)
		expect(await attempt('wc')).toMatchObject({ code: 'render', message: 'Chunk failed' })
		expect(root.hasChildNodes()).toBe(false)
		expect(Reflect.get(window, 'glimpseAgent')).toBeUndefined()
	})

	it('hot-swaps an ephemeral variant module, controls, and props via glimpse:mount-ephemeral', async () => {
		const host = new HostRecorder()
		const renderer = makeEphemeralRenderer()
		const loadedUrls: string[] = []
		const { root, canvas: c } = start(host, {
			load: url => {
				loadedUrls.push(url)
				Reflect.set(window, 'glimpseAgent', { snapshot: () => [] })
				return Promise.resolve({ default: { renderer, module: {} } })
			},
		})
		await c.mount(ID)
		const ready = host.next('glimpse:ready')
		host.send({
			type: 'glimpse:mount-ephemeral',
			id: ID,
			framework: 'react',
			entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
			cssUrl: null,
			controls: [{ name: 'title', type: 'string' }],
			props: { title: 'Hot swapped' },
			requestId: 'eph-1',
		})
		expect(await ready).toEqual({
			type: 'glimpse:ready',
			id: ID,
			framework: 'react',
			props: { title: 'Hot swapped' },
			agent: true,
			requestId: 'eph-1',
		})
		expect(loadedUrls.at(-1)).toMatch(/\/__glimpse\/ephemeral\/0123456789abcdef01234567\.js$/)
		expect(root.querySelector('button')?.textContent).toBe('Hot swapped')

		const updated = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-props', props: { title: 'Live control' }, requestId: 'eph-2' })
		expect(await updated).toMatchObject({ props: { title: 'Live control' }, requestId: 'eph-2' })
		expect(root.querySelector('button')?.textContent).toBe('Live control')
		await c.dispose()
	})

	it('captures sanitized HTML and CSS on glimpse:snapshot-html', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		await c.mount(ID)
		const style = document.createElement('style')
		style.textContent = '.snap-marker { color: rebeccapurple; }'
		document.head.append(style)
		const script = document.createElement('script')
		script.textContent = 'window.__xss = 1'
		const badImg = document.createElement('img')
		badImg.setAttribute('src', 'x')
		badImg.setAttribute('onerror', 'window.__xss = 2')
		const badLink = document.createElement('a')
		badLink.setAttribute('href', 'javascript:alert(1)')
		badLink.textContent = 'click'
		const badFrame = document.createElement('iframe')
		badFrame.setAttribute('srcdoc', '<script>alert(1)</script>')
		root.append(script, badImg, badLink, badFrame)

		const snapped = host.next('glimpse:html-snapshot')
		host.send({ type: 'glimpse:snapshot-html', requestId: 'snap-1' })
		const snap = expectHtmlSnapshot(await snapped)
		expect(snap.requestId).toBe('snap-1')
		expect(snap.truncated).toBe(false)
		expect(snap.html).toContain('button')
		expect(snap.html).not.toContain('<script')
		expect(snap.html).not.toContain('<iframe')
		expect(snap.html).not.toContain('onerror')
		expect(snap.html).not.toContain('javascript:')
		expect(snap.css).toContain('snap-marker')
		expect(snap.width).toBeGreaterThanOrEqual(0)
		expect(snap.height).toBeGreaterThanOrEqual(0)
		style.remove()
		await c.dispose()
	})

	it('exports live form state and body portals without modifying the preview or including harness nodes', async () => {
		const host = new HostRecorder()
		const { root } = start(host)
		const select = document.createElement('select')
		select.innerHTML = '<option selected>Dublin</option><option>London</option>'
		select.selectedIndex = 1
		const name = document.createElement('input')
		name.defaultValue = 'original'
		name.value = 'A & B'
		const checked = document.createElement('input')
		checked.type = 'checkbox'
		checked.checked = true
		const unchecked = document.createElement('input')
		unchecked.type = 'checkbox'
		unchecked.defaultChecked = true
		unchecked.checked = false
		const notes = document.createElement('textarea')
		notes.defaultValue = 'old'
		notes.value = 'new <notes>'
		const password = document.createElement('input')
		password.type = 'password'
		password.value = 'private'
		root.append(select, name, checked, unchecked, notes, password)
		const portal = document.createElement('aside')
		portal.innerHTML = '<div role="dialog" onclick="bad()">Profile</div>'
		const harness = document.createElement('div')
		harness.setAttribute('data-glimpse-internal', '')
		harness.textContent = 'highlight'
		const style = document.createElement('style')
		style.textContent = '.portal {color:red}'
		document.body.append(portal, harness, style)
		const result = host.next('glimpse:html-snapshot')
		host.send({ type: 'glimpse:snapshot-html', requestId: 'live' })
		const { html } = expectHtmlSnapshot(await result)
		const parsed = document.createElement('template')
		parsed.innerHTML = html
		const content = parsed.content
		expect(content.querySelector('option[selected]')?.textContent).toBe('London')
		expect(content.querySelector('input')?.getAttribute('value')).toBe('A & B')
		expect(
			[...content.querySelectorAll('input[type=checkbox]')].map(el => el.hasAttribute('checked')),
		).toEqual([true, false])
		expect(content.querySelector('textarea')?.textContent).toBe('new <notes>')
		expect(content.querySelector('[role=dialog]')?.textContent).toBe('Profile')
		expect(html).not.toMatch(/onclick|highlight|private|<style/)
		expect(select.querySelector('option[selected]')?.textContent).toBe('Dublin')
		expect(name.defaultValue).toBe('original')
	})

	it('exports nested open roots with scoped adopted CSS and sanitizes shadow and template content', async () => {
		const host = new HostRecorder()
		const { root } = start(host, { env: { ...DEFAULT_ENV, outlines: true } })
		const outer = document.createElement('article')
		const shadow = outer.attachShadow({ mode: 'open' })
		const inner = document.createElement('section')
		shadow.append(inner)
		const nested = inner.attachShadow({ mode: 'open' })
		nested.innerHTML =
			'<button onclick="bad()">Open</button><template><script>bad()</script></template>'
		const sheet = new CSSStyleSheet()
		sheet.replaceSync('.shadow-marker {color: red}')
		nested.adoptedStyleSheets = [sheet]
		root.append(outer)
		const result = host.next('glimpse:html-snapshot')
		host.send({ type: 'glimpse:snapshot-html', requestId: 'shadow' })
		const { html, css } = expectHtmlSnapshot(await result)
		expect(html.match(/<template shadowrootmode="open">/g)).toHaveLength(2)
		expect(html).toContain('<button>Open</button>')
		expect(html).toContain('shadow-marker')
		expect(css).toContain('shadow-marker')
		expect(html).not.toMatch(/data-glimpse-env|onclick|<script/)
	})

	it('updates ephemeral CSS in-place via glimpse:set-css and remounts sandbox components via glimpse:remount', async () => {
		const host = new HostRecorder()
		const tracked = makeCountingSandboxRenderer()
		const { root, canvas: c } = start(host)
		const initialReady = host.next('glimpse:ready')
		const agent = { snapshot: () => [] }
		Reflect.set(window, 'glimpseAgent', agent)
		await c.mountSandbox({
			id: ID,
			framework: 'react',
			renderer: tracked.renderer,
			module: {},
			props: { title: 'Sandbox' },
			controls: [{ name: 'title', type: 'string' }],
		})
		expect(await initialReady).toMatchObject({ agent: true })
		expect(Reflect.get(window, 'glimpseAgent')).toBe(agent)
		expect(root.querySelector('button')?.textContent).toBe('Sandbox #1')

		// glimpse:set-css creates/updates <style data-glimpse-ephemeral-css> in-place
		const cssAck1 = host.next('glimpse:state')
		host.send({
			type: 'glimpse:set-css',
			css: 'button { background: magenta; }',
			requestId: 'css-1',
		})
		expect(await cssAck1).toMatchObject({ type: 'glimpse:state', requestId: 'css-1' })
		const styleEl = document.head.querySelector('style[data-glimpse-ephemeral-css]')
		expect(styleEl?.textContent).toBe('button { background: magenta; }')
		expect(tracked.mountCount).toBe(1)

		// Updating CSS replaces text in the same style tag without remounting
		const cssAck2 = host.next('glimpse:state')
		host.send({
			type: 'glimpse:set-css',
			css: 'button { background: purple; }',
			requestId: 'css-2',
		})
		await cssAck2
		expect(document.head.querySelectorAll('style[data-glimpse-ephemeral-css]')).toHaveLength(1)
		expect(document.head.querySelector('style[data-glimpse-ephemeral-css]')?.textContent).toBe(
			'button { background: purple; }',
		)
		expect(tracked.mountCount).toBe(1)

		// glimpse:remount cleanly unmounts & remounts with fresh state while keeping ephemeral CSS
		const propAck = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-props', props: { title: 'Dirty' }, requestId: 'p-1' })
		await propAck
		expect(root.querySelector('button')?.textContent).toBe('Dirty #1')

		const remountReady = host.next('glimpse:ready')
		host.send({ type: 'glimpse:remount', requestId: 'rm-1' })
		expect(await remountReady).toEqual({
			type: 'glimpse:ready',
			id: ID,
			framework: 'react',
			props: { title: 'Sandbox' },
			requestId: 'rm-1',
			agent: true,
		})
		expect(tracked.unmountCount).toBe(1)
		expect(tracked.mountCount).toBe(2)
		expect(root.querySelector('button')?.textContent).toBe('Sandbox #2')
		expect(document.head.querySelector('style[data-glimpse-ephemeral-css]')?.textContent).toBe(
			'button { background: purple; }',
		)

		// Empty CSS removes the ephemeral style tag
		const cssClear = host.next('glimpse:state')
		host.send({ type: 'glimpse:set-css', css: '   ', requestId: 'css-3' })
		await cssClear
		expect(document.head.querySelector('style[data-glimpse-ephemeral-css]')).toBeNull()
		await c.dispose()
	})

	it('collects and filters CSS custom properties on glimpse:list-tokens', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		const style = document.createElement('style')
		style.textContent = [
			':root { --cnvs-brand-action: #0875e1; --cnvs-base-magenta-500: #d91f7a; --cnvs-space-x4: 16px; }',
			'[data-theme="dark"] { --cnvs-brand-action: #4da3ff; }',
			'.btn { --btn-radius: 999px; }',
		].join('\n')
		const internalStyle = document.createElement('style')
		internalStyle.id = 'glimpse-canvas-base'
		internalStyle.textContent = ':root { --glimpse-internal-hidden: 1px; }'
		document.head.append(style, internalStyle)
		try {
			const allMsg = host.next('glimpse:tokens')
			host.send({ type: 'glimpse:list-tokens', requestId: 'tok-1' })
			const allRes = expectTokensMessage(await allMsg)
			expect(allRes.requestId).toBe('tok-1')
			expect(allRes.tokens).toEqual(
				expect.arrayContaining([
					{ name: '--btn-radius', value: '999px' },
					{ name: '--cnvs-base-magenta-500', value: '#d91f7a' },
					{ name: '--cnvs-brand-action', value: '#0875e1' },
					{ name: '--cnvs-space-x4', value: '16px' },
				]),
			)
			expect(allRes.tokens.map(t => t.name)).not.toContain('--glimpse-internal-hidden')

			// Query filtering (case-insensitive) + limit
			const magMsg = host.next('glimpse:tokens')
			host.send({ type: 'glimpse:list-tokens', query: 'MAGENTA', limit: 1, requestId: 'tok-2' })
			expect(await magMsg).toEqual({
				type: 'glimpse:tokens',
				total: 1,
				returned: 1,
				tokens: [{ name: '--cnvs-base-magenta-500', value: '#d91f7a' }],
				requestId: 'tok-2',
			})
		} finally {
			style.remove()
			internalStyle.remove()
			await c.dispose()
		}
	})

	it('skips non-matching @media rules when collecting CSS tokens', async () => {
		const host = new HostRecorder()
		const { canvas: c } = start(host)
		await c.mount(ID)
		const style = document.createElement('style')
		style.textContent = [
			':root { --surface-bg: #ffffff; }',
			'@media (prefers-color-scheme: dark) { :root { --surface-bg: #10100f; --dark-only: #ff9061; } }',
			'@media (min-width: 1px) { :root { --active-media: 12px; } }',
		].join('\n')
		document.head.append(style)
		const matchSpy = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
			matches: query.includes('min-width: 1px'),
			media: query,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		}))
		try {
			const msg = host.next('glimpse:tokens')
			host.send({ type: 'glimpse:list-tokens', requestId: 'tok-media' })
			const res = expectTokensMessage(await msg)
			expect(res.tokens).toEqual(
				expect.arrayContaining([
					{ name: '--surface-bg', value: '#ffffff' },
					{ name: '--active-media', value: '12px' },
				]),
			)
			expect(res.tokens.map(t => t.name)).not.toContain('--dark-only')
		} finally {
			matchSpy.mockRestore()
			style.remove()
			await c.dispose()
		}
	})

	it('skips preview setup and wrapper when a route sets wrap: false', async () => {
		const host = new HostRecorder()
		const setup = vi.fn<() => () => void>(() => () => {})
		const wrap = vi.fn<(node: unknown) => unknown>(node => node)
		const seenPreviews: unknown[] = []
		const spyRenderer: Renderer = {
			id: 'react',
			extensions: ['.tsx'],
			mount(container, _mod, _props, context) {
				seenPreviews.push(context?.preview)
				container.textContent = 'mounted'
				return {}
			},
			update(_handle, _props, context) {
				seenPreviews.push(context?.preview)
			},
			unmount() {},
		}
		const wrapRoutes: Routes = {
			wrapped: {
				primary: 'react',
				variants: { react: { entry: '/wrapped.js', css: null, props: {}, controls: [] } },
			},
			unwrapped: {
				primary: 'react',
				wrap: false,
				variants: { react: { entry: '/unwrapped.js', css: null, props: {}, controls: [] } },
			},
		}
		const root = document.createElement('div')
		document.body.append(root)
		const c = createCanvas({
			routes: wrapRoutes,
			root,
			window,
			parent: host,
			preview: { setup, wrap },
			load: () => Promise.resolve({ default: { renderer: spyRenderer, module: {} } }),
		})
		try {
			await c.mount('unwrapped')
			expect(setup).not.toHaveBeenCalled()
			expect(seenPreviews.at(-1)).toBeUndefined()
			host.send({ type: 'glimpse:set-props', props: {}, requestId: 'p1' })
			await host.next('glimpse:state')
			expect(seenPreviews.at(-1)).toBeUndefined()

			await c.mount('wrapped')
			expect(setup).toHaveBeenCalledTimes(1)
			expect(seenPreviews.at(-1)).toEqual({ setup, wrap })
		} finally {
			await c.dispose()
			root.remove()
		}
	})

	it('inspects matching light and shadow DOM elements via glimpse:inspect-element', async () => {
		const host = new HostRecorder()
		const { canvas: c, root } = start(host)
		await c.mount(ID)
		const shadowHost = document.createElement('div')
		const shadow = shadowHost.attachShadow({ mode: 'open' })
		const shadowBtn = document.createElement('button')
		shadowBtn.className = 'shadow-cta'
		shadowBtn.setAttribute('aria-label', 'Shadow Action')
		shadowBtn.textContent = 'Shadow'
		shadow.append(shadowBtn)
		const secret = document.createElement('input')
		secret.type = 'password'
		secret.setAttribute('value', 'top-secret')
		secret.className = 'pw-field'
		const internal = document.createElement('div')
		internal.setAttribute('data-glimpse-internal', '')
		internal.className = 'internal-only'
		root.append(shadowHost, secret, internal)
		try {
			const hitMsg = host.next('glimpse:element-inspection')
			host.send({
				type: 'glimpse:inspect-element',
				selector: 'button',
				styles: ['display', 'cursor'],
				requestId: 'el-1',
			})
			expect(await hitMsg).toMatchObject({
				type: 'glimpse:element-inspection',
				requestId: 'el-1',
				inspection: {
					selector: 'button',
					found: true,
					tag: 'button',
					role: 'button',
					matchCount: 2,
				},
			})

			const shadowMsg = host.next('glimpse:element-inspection')
			host.send({
				type: 'glimpse:inspect-element',
				selector: '.shadow-cta',
				styles: ['backgroundColor'],
				requestId: 'el-2',
			})
			expect(await shadowMsg).toMatchObject({
				type: 'glimpse:element-inspection',
				requestId: 'el-2',
				inspection: {
					found: true,
					matchCount: 1,
					tag: 'button',
					classes: ['shadow-cta'],
					name: 'Shadow Action',
				},
			})

			const crossShadowMiss = host.next('glimpse:element-inspection')
			host.send({
				type: 'glimpse:inspect-element',
				selector: 'div .missing-in-shadow',
				requestId: 'el-2b',
			})
			const crossShadowRes = expectElementInspectionMessage(await crossShadowMiss)
			expect(crossShadowRes).toMatchObject({
				type: 'glimpse:element-inspection',
				requestId: 'el-2b',
				inspection: {
					found: false,
					matchCount: 0,
				},
			})
			expect(crossShadowRes.inspection.hint).toContain('shadow roots')

			const pwMsg = host.next('glimpse:element-inspection')
			host.send({
				type: 'glimpse:inspect-element',
				selector: '.pw-field',
				requestId: 'el-3',
			})
			const pwRes = expectElementInspectionMessage(await pwMsg)
			expect(pwRes).toMatchObject({
				type: 'glimpse:element-inspection',
				requestId: 'el-3',
				inspection: { found: true, tag: 'input' },
			})
			expect(pwRes.inspection.attributes?.['value']).toBeUndefined()

			const internalMsg = host.next('glimpse:element-inspection')
			host.send({
				type: 'glimpse:inspect-element',
				selector: '.internal-only',
				requestId: 'el-4',
			})
			expect(await internalMsg).toEqual({
				type: 'glimpse:element-inspection',
				requestId: 'el-4',
				inspection: { selector: '.internal-only', found: false, matchCount: 0 },
			})

			const invalidMsg = host.next('glimpse:error')
			host.send({
				type: 'glimpse:inspect-element',
				selector: '[invalid',
				requestId: 'el-5',
			})
			const invalidRes = await invalidMsg
			expect(invalidRes.type).toBe('glimpse:error')
			expect(invalidRes).toMatchObject({ requestId: 'el-5' })
			expect(JSON.stringify(invalidRes)).toContain('Invalid CSS selector')
		} finally {
			await c.dispose()
		}
	})

	it('posts glimpse:exit-preview on unhandled Alt+. when embedded and cleans up on dispose', async () => {
		const host = new HostRecorder()
		const { root, canvas: c } = start(host)
		try {
			await c.mount(ID)
			const input = document.createElement('input')
			root.append(input)
			input.focus()

			// Bare Period, Alt+Escape, AltGr (Ctrl+Alt+.), extra modifiers, repeat, and composing do not exit preview
			for (const init of [
				{ key: '.', code: 'Period' },
				{ key: 'Escape', code: 'Escape', altKey: true },
				{ key: '.', code: 'Period', altKey: true, shiftKey: true },
				{ key: '.', code: 'Period', altKey: true, ctrlKey: true },
				{ key: '.', code: 'Period', altKey: true, metaKey: true },
				{ key: '.', code: 'Period', altKey: true, repeat: true },
				{ key: '.', code: 'Period', altKey: true, isComposing: true },
			]) {
				const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
				input.dispatchEvent(ev)
				expect(ev.defaultPrevented).toBe(false)
			}
			expect(host.received.filter(r => r.message.type === 'glimpse:exit-preview')).toEqual([])

			// Components calling stopPropagation() on keydown cannot trap Alt+. (captured on window)
			input.addEventListener('keydown', e => e.stopPropagation(), { once: true })
			const stopped = new KeyboardEvent('keydown', {
				key: '.',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
			input.dispatchEvent(stopped)
			expect(stopped.defaultPrevented).toBe(true)
			expect(
				host.received.map(r => r.message).filter(m => m.type === 'glimpse:exit-preview'),
			).toEqual([{ type: 'glimpse:exit-preview' }])

			// Already-prevented events are ignored
			const prevented = new KeyboardEvent('keydown', {
				key: '.',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
			prevented.preventDefault()
			input.dispatchEvent(prevented)
			expect(host.received.filter(r => r.message.type === 'glimpse:exit-preview')).toHaveLength(1)

			// Unhandled Alt+. (including macOS Option+. producing "≥") posts glimpse:exit-preview even from an editable control
			const exit = new KeyboardEvent('keydown', {
				key: '≥',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
			input.dispatchEvent(exit)
			expect(exit.defaultPrevented).toBe(true)
			expect(host.received.filter(r => r.message.type === 'glimpse:exit-preview')).toHaveLength(2)

			// Replayed interaction steps pressing Alt+. do not trigger a host preview exit
			const done = host.next('glimpse:run-complete')
			host.send({
				type: 'glimpse:run-steps',
				runId: 'alt-dot-step',
				steps: [{ press: 'Alt+.' }],
			})
			await done
			expect(
				host.received.map(r => r.message).filter(m => m.type === 'glimpse:exit-preview'),
			).toHaveLength(2)
		} finally {
			await c.dispose()
		}

		// Listener is removed after dispose
		const afterDispose = new KeyboardEvent('keydown', {
			key: '.',
			code: 'Period',
			altKey: true,
			bubbles: true,
			cancelable: true,
		})
		window.dispatchEvent(afterDispose)
		expect(afterDispose.defaultPrevented).toBe(false)
		expect(host.received.filter(r => r.message.type === 'glimpse:exit-preview')).toHaveLength(2)
	})

	it('does not intercept Alt+. in standalone mode and posts over MessagePort in sandbox mode', async () => {
		const standaloneRoot = document.createElement('div')
		document.body.append(standaloneRoot)
		onTestFinished(() => standaloneRoot.remove())
		const standalone = createCanvas({
			routes,
			root: standaloneRoot,
			window,
		})
		try {
			const ev = new KeyboardEvent('keydown', {
				key: '.',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
			window.dispatchEvent(ev)
			expect(ev.defaultPrevented).toBe(false)
		} finally {
			await standalone.dispose()
		}

		const channel = new MessageChannel()
		const received: (CanvasMessage | null)[] = []
		channel.port1.addEventListener('message', event => {
			received.push(decodeCanvasMessage(event.data))
		})
		channel.port1.start()
		onTestFinished(() => channel.port1.close())
		const portRoot = document.createElement('div')
		document.body.append(portRoot)
		onTestFinished(() => portRoot.remove())
		const sandboxed = createCanvas({
			routes,
			root: portRoot,
			window,
			port: channel.port2,
		})
		try {
			const ev = new KeyboardEvent('keydown', {
				key: '≥',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			})
			window.dispatchEvent(ev)
			expect(ev.defaultPrevented).toBe(true)
			await vi.waitFor(() => expect(received).toContainEqual({ type: 'glimpse:exit-preview' }))
		} finally {
			await sandboxed.dispose()
		}
	})
})

function expectElementInspectionMessage(msg: CanvasMessage) {
	if (msg.type !== 'glimpse:element-inspection') {
		throw new Error(`Expected glimpse:element-inspection, got ${msg.type}`)
	}
	return msg
}
