// @vitest-environment happy-dom
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import type { Window as HappyWindow } from 'happy-dom'
import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from 'vitest'
import { build } from '../src/build.js'
import { sha256 } from '../src/cache.js'
import { loadConfig } from '../src/config.js'
import { renderIndex } from '../src/html.js'
import { SHELL_DIR } from '../src/paths.js'
import {
	type CanvasMessage,
	type HostMessage,
	MAX_FIT_HEIGHT,
	type PropsPayload,
	decodeHostMessage,
} from '../src/runtime/protocol.js'
import { type ShellData, frameworkLabel, isDocSources } from '../src/shell-data.js'
import { buildDocMarkdown } from '../src/shell/agent-rail.js'
import { type App, type AppOptions, createApp } from '../src/shell/app.js'
import { boot } from '../src/shell/boot.js'
import { type BridgeOptions, BridgeTimeoutError, createBridge } from '../src/shell/bridge.js'
import { createDevFeature } from '../src/shell/dev.js'
import { KEY_HINT_DELAY_MS } from '../src/shell/key-hints.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { buildCommands, runCommand } from '../src/shell/palette.js'
import { buildEditorUri } from '../src/shell/editor.js'
import { resolveCanvasUrl } from '../src/shell/specimen.js'
import { renderSpecDoc } from '../src/spec-doc.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

declare const window: typeof globalThis.window & Pick<HappyWindow, 'happyDOM'>

const ID = 'docs-button--basic'
const EVIL = '</h1><img src=x onerror=alert(1)>'
const FLUID = 'docs-button--fluid'
const TABLE_SKILL = `---
name: table-recipes
description: >-
  Build sortable data tables
  with Acme UI.
license: Apache-2.0
compatibility: Requires Node 20
allowed-tools: Read Bash(npm:*)
metadata:
  credit: https://github.com/example/skills/blob/main/table-recipes/SKILL.md
---

# Table recipes

Start from the [Button usage](../../docs/button.glimpse.md#usage) and read the [guide](./references/guide.md).

\`\`\`glimpse
src: ./examples/Basic
\`\`\`
`

let site = ''
let data: ShellData
let skillSite = ''
let skillData: ShellData
let app: App | undefined

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}

function mediaBlocks(css: string, feature: string): string {
	const normalized = css.replace(/\s*:\s*/g, ':').replace(/\s+/g, ' ')
	const marker = `@media (${feature.replace(/\s*:\s*/g, ':')})`
	const blocks: string[] = []
	let from = 0
	while (from < normalized.length) {
		const start = normalized.indexOf(marker, from)
		if (start === -1) break
		const openBrace = normalized.indexOf('{', start)
		if (openBrace === -1) break
		let depth = 0
		let end = openBrace
		for (let i = openBrace; i < normalized.length; i++) {
			if (normalized[i] === '{') depth++
			else if (normalized[i] === '}') {
				depth--
				if (depth === 0) {
					end = i
					break
				}
			}
		}
		blocks.push(normalized.slice(openBrace + 1, end))
		from = end + 1
	}
	return blocks.join('\n')
}

function collectStyleRules(rules: CSSRuleList, out: CSSStyleRule[] = []): CSSStyleRule[] {
	for (const rule of rules) {
		if (rule instanceof CSSStyleRule) out.push(rule)
		if (rule instanceof CSSGroupingRule) collectStyleRules(rule.cssRules, out)
	}
	return out
}

function mockRect(top: number, height: number): DOMRect {
	return {
		x: 0,
		y: top,
		top,
		bottom: top + height,
		left: 0,
		right: 200,
		width: 200,
		height,
		toJSON: () => ({}),
	}
}

function nextFrame(): Promise<void> {
	return new Promise(resolve => {
		requestAnimationFrame(() => resolve())
	})
}

beforeAll(async () => {
	if (!('attachInternals' in HTMLElement.prototype)) {
		Object.defineProperty(HTMLElement.prototype, 'attachInternals', {
			configurable: true,
			value: () => ({
				setFormValue: () => {},
				setValidity: () => {},
				checkValidity: () => true,
				reportValidity: () => true,
				states: new Set<string>(),
				form: null,
				labels: [],
				validity: {},
				validationMessage: '',
				willValidate: false,
			}),
		})
	}
	await Promise.all([
		import('@ui-sdk/web/command'),
		import('@ui-sdk/web/dialog'),
		import('@ui-sdk/web/input'),
		import('@ui-sdk/web/number-input'),
		import('@ui-sdk/web/segmented-control'),
		import('@ui-sdk/web/switch'),
		import('@ui-sdk/web/tabs'),
	])
	const root = await createProject({
		...BUTTON_PROJECT,
		'docs/button.glimpse.md': `---\ntitle: Button\ndescription: "${EVIL}"\nstatus: beta\n---\n\n# Button\n\n## Usage\n\nText.\n\n\`\`\`glimpse\nsrc: ./examples/Basic\ntitle: Basic\nheight: 120\nlinks: simulate\nstates:\n  Pressed:\n    - click: "Press me"\n  Sequence:\n    - click: "Press me"\n    - click: "Press me"\n\`\`\`\n\n\`\`\`glimpse\nsrc: ./examples/Basic\ntitle: Fluid\n\`\`\`\n`,
	})
	;[site, data] = await buildSite(root)
	;[skillSite, skillData] = await buildSite(
		await createProject({
			...BUTTON_PROJECT,
			'package.json': JSON.stringify({ name: 'ui', repository: 'github:acme/ui' }),
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			'skills/table-recipes/SKILL.md': TABLE_SKILL,
			'skills/table-recipes/references/guide.md': '# Guide\n',
			'skills/forms/form-recipes/SKILL.md':
				'---\nname: form-recipes\ndescription: Validate forms.\nmetadata:\n  install: npx skills add acme/forms\n---\n\nBody.\n',
		}),
	)
}, 60_000)

async function buildSite(root: string): Promise<[string, ShellData]> {
	const { outDir } = await build(await loadConfig({ root }))
	const json: unknown = JSON.parse(await readFile(path.join(outDir, 'glimpse-data.json'), 'utf8'))
	if (!isShellData(json)) throw new Error('glimpse-data.json is not shell data')
	return [outDir, json]
}

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')))
})

afterEach(() => {
	app?.dispose()
	app = undefined
	vi.unstubAllGlobals()
	Reflect.deleteProperty(navigator, 'clipboard')
	Reflect.deleteProperty(document, 'modelContext')
	document.documentElement.removeAttribute('dir')
	document.documentElement.dataset['theme'] = 'light'
	history.replaceState(null, '', location.pathname)
})

function captureClipboard(onWrite?: () => void) {
	const copied: string[] = []
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: {
			writeText: async (text: string) => {
				copied.push(text)
				onWrite?.()
			},
		},
	})
	return copied
}

async function readSiteSourceJson(url: string): Promise<unknown> {
	const match = /(?:^|\/)(sources\/[a-z0-9-]+\.json)(?:\?.*)?$/.exec(url)
	if (!match?.[1]) return null
	try {
		return JSON.parse(await readFile(path.join(site, match[1]), 'utf8')) as unknown
	} catch {
		return null
	}
}

function makeFailOnceSourceFetch(requestedUrls: string[]): (url: string) => Promise<unknown> {
	let failOnce = true
	return async url => {
		requestedUrls.push(url)
		if (!url.includes('sources/docs-button.json')) return null
		if (failOnce) {
			failOnce = false
			return null
		}
		return readSiteSourceJson(url)
	}
}

async function open(
	file: string,
	fetchJson: (url: string) => Promise<unknown> = readSiteSourceJson,
	bridgeOptions: BridgeOptions = {},
	catalogue: ShellData = data,
) {
	const html = await readFile(path.join(site, file), 'utf8')
	const parsed = new DOMParser().parseFromString(html, 'text/html')
	document.body.replaceChildren(
		...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
	)
	const page = must(
		decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
	)
	app = createApp({
		page,
		data: catalogue,
		storage: null,
		mount: must(document.getElementById('glimpse-app')),
		fetchJson,
		bridgeOptions,
	})
	return app
}

function makeDiffAndSourceFetch(report: unknown): (url: string) => Promise<unknown> {
	return url =>
		url.includes('glimpse-diff.json') ? Promise.resolve(report) : readSiteSourceJson(url)
}

function makeCrlfSourceFetch(
	requestedUrls: string[],
	crlfReactSource: string,
): (url: string) => Promise<unknown> {
	return async url => {
		requestedUrls.push(url)
		const real = await readSiteSourceJson(url)
		if (!isDocSources(real)) return real
		return {
			...real,
			[ID]: {
				...real[ID],
				react: crlfReactSource,
			},
		}
	}
}

async function openDev(
	file: string,
	options: {
		fetchJson?: (url: string) => Promise<unknown>
		postJson?: AppOptions['postJson']
		catalogue?: ShellData
		bridgeOptions?: BridgeOptions
	} = {},
) {
	const html = await readFile(path.join(site, file), 'utf8')
	const parsed = new DOMParser().parseFromString(html, 'text/html')
	document.body.replaceChildren(
		...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
	)
	const decoded = must(
		decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
	)
	app = createApp({
		page: { ...decoded, dev: true },
		data: options.catalogue ?? data,
		storage: null,
		mount: must(document.getElementById('glimpse-app')),
		devFeature: createDevFeature(),
		fetchJson: options.fetchJson ?? readSiteSourceJson,
		...(options.postJson ? { postJson: options.postJson } : {}),
		...(options.bridgeOptions ? { bridgeOptions: options.bridgeOptions } : {}),
	})
	return app
}

const frame = () => must(document.querySelector<HTMLIFrameElement>(`#${ID} iframe`))

type PostMessage = (message: unknown, targetOrigin: string) => void

function fakeWindow(iframe: HTMLIFrameElement) {
	const fake = { postMessage: vi.fn<PostMessage>() }
	Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fake })
	return fake
}

let preview: ReturnType<typeof fakeWindow>

function spyFrame() {
	preview = fakeWindow(frame())
	return preview
}

const sent = (): HostMessage[] =>
	preview.postMessage.mock.calls.map(([message]) => must(decodeHostMessage(message)))

interface FakeCanvas {
	framework: string
	props: Record<string, string | number | boolean | null>
	failMount: boolean
	hangRuns: boolean
	taintRuns: boolean
	emptyOnReset: boolean
}

function respondLikeCanvas(win: ReturnType<typeof fakeWindow>, exampleId = ID): FakeCanvas {
	let defaults: PropsPayload = { label: 'Press me', size: 'md', disabled: false }
	const canvas: FakeCanvas = {
		framework: 'react',
		props: { ...defaults },
		failMount: false,
		hangRuns: false,
		taintRuns: false,
		emptyOnReset: false,
	}
	const inspection = {
		focus: { role: 'button', name: 'Press me 1', tag: 'button', depth: 0, states: ['focused'] },
		nodes: [],
		truncated: false,
	}
	win.postMessage.mockImplementation(message => {
		const m = decodeHostMessage(message)
		const requestId = m && 'requestId' in m ? (m.requestId ?? null) : null
		const state = (type: 'glimpse:ready' | 'glimpse:state') => ({
			type,
			id: exampleId,
			framework: canvas.framework,
			props: { ...canvas.props },
			requestId,
			...(type === 'glimpse:ready' ? { agent: false } : {}),
		})
		queueMicrotask(() => {
			if (!m) return
			switch (m.type) {
				case 'glimpse:mount':
					if (canvas.failMount) {
						fromCanvas(win, {
							type: 'glimpse:error',
							message: 'Chunk failed to load',
							requestId,
						})
						return
					}
					canvas.framework = m.framework ?? 'react'
					defaults =
						canvas.framework === 'wc' ? {} : { label: 'Press me', size: 'md', disabled: false }
					canvas.props = { ...defaults }
					fromCanvas(win, state('glimpse:ready'))
					return
				case 'glimpse:mount-ephemeral':
					if (canvas.failMount) {
						fromCanvas(win, {
							type: 'glimpse:error',
							message: 'Ephemeral chunk failed to load',
							code: 'preserved',
							requestId,
						})
						return
					}
					canvas.framework = m.framework
					defaults = { ...m.props }
					canvas.props = { ...defaults }
					fromCanvas(win, state('glimpse:ready'))
					return
				case 'glimpse:set-props':
					canvas.props = { ...canvas.props, ...m.props }
					fromCanvas(win, state('glimpse:state'))
					return
				case 'glimpse:reset-props':
					canvas.props = canvas.emptyOnReset ? {} : { ...defaults }
					fromCanvas(win, state('glimpse:state'))
					return
				case 'glimpse:set-css':
					fromCanvas(win, state('glimpse:state'))
					return
				case 'glimpse:remount':
					canvas.props = { ...defaults }
					fromCanvas(win, state('glimpse:ready'))
					return
				case 'glimpse:list-tokens': {
					const all = [
						{ name: '--cnvs-brand-action', value: '#0875e1' },
						{ name: '--cnvs-base-magenta-500', value: '#d91f7a' },
						{ name: '--cnvs-space-x4', value: '16px' },
					]
					const q = m.query?.trim().toLowerCase() ?? ''
					const filtered = all.filter(
						t => q === '' || t.name.toLowerCase().includes(q) || t.value.toLowerCase().includes(q),
					)
					const slice = filtered.slice(0, m.limit ?? 50)
					fromCanvas(win, {
						type: 'glimpse:tokens',
						total: filtered.length,
						returned: slice.length,
						tokens: slice,
						requestId,
					})
					return
				}
				case 'glimpse:inspect':
					fromCanvas(win, { type: 'glimpse:inspection', inspection, requestId })
					return
				case 'glimpse:inspect-element':
					fromCanvas(win, {
						type: 'glimpse:element-inspection',
						inspection: {
							selector: m.selector,
							found: true,
							matchCount: 1,
							tag: 'button',
							id: null,
							classes: ['primary'],
							text: String(canvas.props['label'] ?? 'Press me'),
							role: 'button',
							name: String(canvas.props['label'] ?? 'Press me'),
							states: [],
							focused: false,
							rect: { x: 0, y: 0, width: 120, height: 36 },
							styles: { display: 'inline-flex' },
							attributes: { type: 'button' },
						},
						requestId,
					})
					return
				case 'glimpse:snapshot-html':
					fromCanvas(win, {
						type: 'glimpse:html-snapshot',
						html: `<button>${String(canvas.props['label'] ?? 'Press me')}</button>`,
						css: 'button { border-radius: 6px; }',
						width: 120,
						height: 36,
						truncated: false,
						requestId,
					})
					return
				case 'glimpse:audit':
					fromCanvas(win, {
						type: 'glimpse:audit-result',
						requestId,
						report: {
							available: true,
							violations: [
								{
									id: 'color-contrast',
									impact: 'serious',
									help: 'Elements must meet minimum color contrast ratio thresholds',
									helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/color-contrast',
									tags: ['wcag2aa', 'wcag143'],
									nodes: [
										{
											target: ['button.primary'],
											html: '<button class="primary">Press me</button>',
											summary: 'Element has insufficient color contrast',
										},
									],
								},
							],
							incomplete: [],
							passes: 18,
							truncated: false,
							error: null,
						},
					})
					return
				case 'glimpse:agent-call':
					fromCanvas(win, {
						type: 'glimpse:agent-result',
						requestId: m.requestId,
						ok: true,
						result: [{ ref: 'c1', component: 'button' }],
						error: null,
						tainted: false,
					})
					return
				case 'glimpse:run-steps':
					if (canvas.hangRuns) return
					for (let index = 0; index < m.steps.length; index++) {
						fromCanvas(win, {
							type: 'glimpse:step',
							runId: m.runId,
							index,
							ok: !canvas.taintRuns,
							error: canvas.taintRuns ? 'Timed out after 15000ms' : null,
						})
					}
					fromCanvas(win, {
						type: 'glimpse:run-complete',
						runId: m.runId,
						ok: !canvas.taintRuns,
						inspection,
						tainted: canvas.taintRuns,
					})
					return
				case 'glimpse:get-state':
				case 'glimpse:highlight':
				case 'glimpse:set-env':
					return
			}
		})
	})
	return canvas
}

const playButton = () =>
	must(
		[...document.querySelectorAll<HTMLButtonElement>('.panel-actions .button')].find(
			b => b.textContent === 'Play',
		),
	)

const requestIdOf = (message: unknown): string | null => {
	const m = decodeHostMessage(message)
	return m && 'requestId' in m ? (m.requestId ?? null) : null
}

function rejectEverything(win: ReturnType<typeof fakeWindow>, error: string) {
	win.postMessage.mockImplementation(message => {
		const requestId = requestIdOf(message)
		queueMicrotask(() => fromCanvas(win, { type: 'glimpse:error', message: error, requestId }))
	})
}

function taintAgentCalls(win: ReturnType<typeof fakeWindow>) {
	win.postMessage.mockImplementation(message => {
		const m = decodeHostMessage(message)
		queueMicrotask(() => {
			if (m?.type !== 'glimpse:agent-call') return
			fromCanvas(win, {
				type: 'glimpse:agent-result',
				requestId: m.requestId,
				ok: false,
				result: null,
				error: 'Agent act timed out after 10000ms',
				tainted: true,
			})
		})
	})
}

function pauseRunCanvas(win: ReturnType<typeof fakeWindow>) {
	const events: string[] = []
	const pendingRuns: (() => void)[] = []
	const inspection = { focus: null, nodes: [], truncated: false }
	win.postMessage.mockImplementation(message => {
		const m = decodeHostMessage(message)
		const requestId = requestIdOf(message)
		if (m?.type === 'glimpse:mount') {
			events.push('mount')
			queueMicrotask(() =>
				fromCanvas(win, {
					type: 'glimpse:ready',
					id: ID,
					framework: 'react',
					props: { label: 'Press me', size: 'md', disabled: false },
					requestId,
					agent: false,
				}),
			)
			return
		}
		if (m?.type === 'glimpse:run-steps') {
			events.push(`run:${m.steps.length}`)
			pendingRuns.push(() => {
				fromCanvas(win, { type: 'glimpse:step', runId: m.runId, index: 0, ok: true, error: null })
				fromCanvas(win, {
					type: 'glimpse:run-complete',
					runId: m.runId,
					ok: true,
					inspection,
					tainted: false,
				})
			})
		}
	})
	return { events, pendingRuns }
}

const loaded = (win: unknown, framework = 'react', agent = false, id = ID) =>
	fromCanvas(win, {
		type: 'glimpse:ready',
		id,
		framework,
		props: { label: 'Press me', size: 'md', disabled: false },
		requestId: null,
		agent,
	})

function fromCanvas(source: unknown, message: unknown, origin = window.location.origin) {
	const event = new MessageEvent('message', { data: message, origin })
	Object.defineProperty(event, 'source', { value: source })
	window.dispatchEvent(event)
}

function drawerTabButton(tab: string): HTMLButtonElement {
	return must(document.querySelector<HTMLButtonElement>(`ui-tabs-tab[value="${tab}"] button`))
}

function specimenWorkbenchButton(id: string): HTMLButtonElement {
	return must(
		[...document.querySelectorAll<HTMLButtonElement>(`#${id} .specimen-actions button`)].find(
			b => b.textContent === 'Workbench',
		),
	)
}

function mockColorSchemeMedia(initialDark: boolean) {
	let darkMatches = initialDark
	const listeners = new Set<() => void>()
	const original = window.matchMedia
	Object.defineProperty(window, 'matchMedia', {
		configurable: true,
		value: (query: string) => ({
			get matches() {
				return query === '(prefers-color-scheme: dark)' ? darkMatches : false
			},
			media: query,
			addEventListener: (_type: string, fn: () => void) => {
				if (query === '(prefers-color-scheme: dark)') listeners.add(fn)
			},
			removeEventListener: (_type: string, fn: () => void) => {
				if (query === '(prefers-color-scheme: dark)') listeners.delete(fn)
			},
		}),
	})
	return {
		setDark(value: boolean) {
			darkMatches = value
			for (const listener of listeners) listener()
		},
		restore() {
			Object.defineProperty(window, 'matchMedia', { configurable: true, value: original })
		},
	}
}

function mockNarrowMedia(initialNarrow: boolean) {
	let narrowMatches = initialNarrow
	const listeners = new Set<() => void>()
	const original = window.matchMedia
	Object.defineProperty(window, 'matchMedia', {
		configurable: true,
		value: (query: string) => ({
			get matches() {
				return query === '(max-width: 900px)' ? narrowMatches : false
			},
			media: query,
			addEventListener: (_type: string, fn: () => void) => {
				if (query === '(max-width: 900px)') listeners.add(fn)
			},
			removeEventListener: (_type: string, fn: () => void) => {
				if (query === '(max-width: 900px)') listeners.delete(fn)
			},
		}),
	})
	return {
		setNarrow(value: boolean) {
			narrowMatches = value
			for (const listener of listeners) listener()
		},
		restore() {
			Object.defineProperty(window, 'matchMedia', { configurable: true, value: original })
		},
	}
}

function attachDeferredMountCanvas(win: ReturnType<typeof fakeWindow>) {
	const pendingResolvers: Array<() => void> = []
	let mountCount = 0
	win.postMessage.mockImplementation(message => {
		const m = decodeHostMessage(message)
		if (!m) return
		const requestId = 'requestId' in m ? (m.requestId ?? null) : null
		if (m.type === 'glimpse:mount-ephemeral') {
			mountCount++
			pendingResolvers.push(() =>
				fromCanvas(win, {
					type: 'glimpse:ready',
					id: ID,
					framework: 'react',
					props: { label: 'Echo' },
					requestId,
					agent: false,
				}),
			)
		} else if (m.type === 'glimpse:mount') {
			fromCanvas(win, {
				type: 'glimpse:ready',
				id: ID,
				framework: 'react',
				props: { label: 'Press me' },
				requestId,
				agent: false,
			})
		}
	})
	return {
		get mountCount() {
			return mountCount
		},
		releaseNext() {
			must(pendingResolvers.shift())()
		},
	}
}

describe('workbench shell', () => {
	it('enhances the server-rendered doc into the workbench layout', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const root = must(document.querySelector('.app'))
		expect(root.getAttribute('data-drawer')).toBe('closed')
		expect(document.querySelector('.doc-title')?.textContent).toBe('Button')
		expect(document.querySelector('.doc-description')?.textContent).toBe(EVIL)
		expect(document.querySelectorAll('img[onerror]')).toHaveLength(0)
		expect([...document.querySelectorAll('.meta-strip dt')].map(d => d.textContent)).toEqual([
			'status',
			'source',
		])
		expect(
			[...document.querySelectorAll('.doc-aside .doc-toc .toc-text')].map(a => a.textContent),
		).toEqual(['Usage', 'Basic', 'Fluid'])
		expect(document.querySelector('.nav .nav-examples')).toBeNull()
		expect(document.querySelectorAll('.doc-toc')).toHaveLength(1)
		expect(document.querySelector('.doc-toc + .agent-rail')).not.toBeNull()
		expect(element('.doc-toc .toc-num').textContent).toBe('01')
		expect(document.querySelectorAll('.doc-toc [data-depth="3"] .toc-glyph')).toHaveLength(2)
		expect(element('.doc-toc [data-agent]').dataset['example']).toBe(ID)
		expect(document.querySelector('.nav-doc[aria-current="page"]')?.firstChild?.textContent).toBe(
			'Button',
		)

		expect(frame().getAttribute('src')).toBe(`../canvas.html#id=${ID}&fw=react`)
		expect(frame().style.height).toBe('120px')
		expect(
			[...document.querySelectorAll(`#${ID} [data-slot="segmented-control-item"]`)].map(
				i => i.textContent,
			),
		).toEqual(['React', 'Web Components', 'Vue'])
		expect(document.querySelector(`#${ID} .specimen-source code`)?.textContent).toContain(
			'export default function Basic',
		)
		expect(ctx.active()?.example.id).toBe(ID)
		expect(document.querySelectorAll('.drawer-tablist [data-slot="tabs-tab"]')).toHaveLength(6)
	})

	it('overlays the right preview without duplicating its live announcement and resets the timeout', async () => {
		await open('docs/docs-button.html')
		const win = spyFrame()
		const status = must(
			document.querySelector<HTMLElement>(`#${ID} .glimpse-link-status[aria-hidden="true"]`),
		)
		expect(document.querySelector(`#${FLUID} .glimpse-link-status`)).toBeNull()
		const action = { type: 'glimpse:simulated-link', name: 'My Tasks', href: '/tasks' }
		vi.useFakeTimers()
		try {
			fromCanvas(win, action, 'https://wrong.test')
			expect(status.textContent).toBe('')
			fromCanvas(win, action)
			expect(status.textContent).toContain('My Tasks')
			expect(status.title).toBe('/tasks')
			expect(status.hidden).toBe(false)
			vi.advanceTimersByTime(3000)
			fromCanvas(win, { ...action, name: EVIL, href: '/logout' })
			vi.advanceTimersByTime(2000)
			expect(status.textContent).toContain(EVIL)
			expect(status.children).toHaveLength(0)
			vi.advanceTimersByTime(3000)
			expect(status.textContent).toBe('')
			expect(status.hasAttribute('title')).toBe(false)
			expect(status.hidden).toBe(true)
			fromCanvas(win, { ...action, name: '' })
			expect(status.textContent).toContain('/tasks')
			loaded(win)
			expect(status.textContent).toBe('')
		} finally {
			vi.useRealTimers()
		}
	})

	it('renders the overview on the index page', async () => {
		await open('index.html')
		expect([...document.querySelectorAll('.card-title')].map(c => c.textContent)).toEqual([
			'Button',
		])
		expect(document.querySelector('.card')?.getAttribute('href')).toBe('docs/docs-button.html')
	})

	it('applies environment direction and theme to previews only, while shell chrome follows system preference', async () => {
		const media = mockColorSchemeMedia(false)
		try {
			const { ctx } = await open('docs/docs-button.html')
			const win = spyFrame()
			runCommand(ctx, 'dir')
			expect(ctx.store.get().env.dir).toBe('rtl')
			expect(document.documentElement.getAttribute('dir')).toBeNull()
			expect(sent().find(m => m.type === 'glimpse:set-env')).toMatchObject({ env: { dir: 'rtl' } })

			runCommand(ctx, 'theme')
			expect(ctx.store.get().env.theme).toBe('dark')
			expect(document.documentElement.dataset['theme']).toBe('light')
			expect(sent().at(-1)).toMatchObject({ type: 'glimpse:set-env', env: { theme: 'dark' } })
			expect(win.postMessage.mock.calls.at(-1)?.[1]).toBe(window.location.origin)

			media.setDark(true)
			expect(document.documentElement.dataset['theme']).toBe('dark')
			expect(document.documentElement.style.colorScheme).toBe('dark')
		} finally {
			media.restore()
		}
	})

	it('toggles the workbench drawer from specimen Workbench buttons', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const first = specimenWorkbenchButton(ID)
		const second = specimenWorkbenchButton(FLUID)

		expect(ctx.store.get().drawer).toBeNull()
		expect(first.getAttribute('aria-pressed')).toBe('false')

		first.click()
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(ctx.active()?.example.id).toBe(ID)
		expect(first.getAttribute('aria-pressed')).toBe('true')
		expect(second.getAttribute('aria-pressed')).toBe('false')

		second.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		second.click()
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(first.getAttribute('aria-pressed')).toBe('false')
		expect(second.getAttribute('aria-pressed')).toBe('true')

		second.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		second.click()
		expect(ctx.store.get().drawer).toBeNull()
		expect(second.getAttribute('aria-pressed')).toBe('false')

		const dockButtons = [...document.querySelectorAll<HTMLButtonElement>('.dock button')]
		expect(dockButtons).toHaveLength(2)
		const dockWorkbench = must(document.querySelector<HTMLButtonElement>('.dock .dock-primary'))
		expect(dockWorkbench.textContent).toContain('Workbench')
		expect(
			document.querySelector('.dock [aria-label="Open command palette"] svg + kbd'),
		).not.toBeNull()
		expect(dockWorkbench.querySelector('.dock-status-text')?.textContent).toBe(
			'Light · LTR · Fluid',
		)
		expect(dockWorkbench.querySelector('.key-hint[data-keys="mod"]')).not.toBeNull()
		dockWorkbench.click()
		expect(ctx.store.get().drawer).toBe('interactions')
		dockWorkbench.click()
		expect(ctx.store.get().drawer).toBeNull()
	})

	it('moves focus into the workbench on desktop opens and restores focus to the opener on close', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const first = specimenWorkbenchButton(ID)
		const second = specimenWorkbenchButton(FLUID)
		const closeBtn = must(
			document.querySelector<HTMLButtonElement>('.drawer button[aria-label="Close workbench"]'),
		)

		// Opening from a specimen Workbench button moves focus to the active tab
		first.click()
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(document.activeElement).toBe(drawerTabButton('interactions'))

		// Clicking another specimen's Workbench button while open refocuses the drawer and updates the opener
		second.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		second.click()
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(document.activeElement).toBe(drawerTabButton('interactions'))

		// Closing from inside the drawer restores focus to the latest specimen opener
		closeBtn.focus()
		closeBtn.click()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(second)

		// Opening from the dock Workbench button focuses the drawer and restores to the dock button on close
		const dockWorkbench = must(document.querySelector<HTMLButtonElement>('.dock .dock-primary'))
		dockWorkbench.click()
		expect(document.activeElement).toBe(drawerTabButton('interactions'))
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(dockWorkbench)

		// Mod+J from a non-button element in the doc moves focus into the drawer and restores back on Mod+J
		const specimenLink = must(document.querySelector<HTMLAnchorElement>(`#${ID} .specimen-title a`))
		specimenLink.focus()
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(document.activeElement).toBe(drawerTabButton('interactions'))
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(specimenLink)

		// Closing with Mod+J after moving focus back to the document leaves document focus intact
		first.click()
		expect(document.activeElement).toBe(drawerTabButton('interactions'))
		specimenLink.focus()
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(specimenLink)

		// Command palette tab command moves focus to the chosen tab even when another tab already has focus
		drawerTabButton('interactions').focus()
		runCommand(ctx, 'tab:controls')
		expect(ctx.store.get().drawer).toBe('controls')
		expect(document.activeElement).toBe(drawerTabButton('controls'))

		// Arrowing in the tablist onto Diff keeps focus on the Diff tab rather than jumping into the panel
		const a11yTab = drawerTabButton('a11y')
		const diffTab = drawerTabButton('diff')
		a11yTab.focus()
		a11yTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
		expect(ctx.store.get().drawer).toBe('diff')
		expect(document.activeElement).toBe(diffTab)

		// If a CSS-hidden opener refuses focus on close, fall back to the dock Workbench button
		ctx.exitDiff()
		first.click()
		expect(document.activeElement).toBe(drawerTabButton('interactions'))
		const focusSpy = vi.spyOn(first, 'focus').mockImplementation(() => {})
		try {
			toggleWorkbench()
			expect(ctx.store.get().drawer).toBeNull()
			expect(document.activeElement).toBe(dockWorkbench)
		} finally {
			focusSpy.mockRestore()
		}
	})

	it('preserves focus on live diff items when loadDiff resolves and rebuilds the panel', async () => {
		const pendingDiff = Promise.withResolvers<unknown>()
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makePlaygroundPostJson())
		const { ctx } = await openDev('docs/docs-button.html', {
			postJson,
			fetchJson: makeDiffAndSourceFetch(pendingDiff.promise),
		})
		for (const id of [ID, FLUID]) {
			const win = fakeWindow(must(ctx.specimens.get(id)?.iframe))
			respondLikeCanvas(win, id)
			loaded(win, 'react', false, id)
		}
		await ctx.editExample(ID, 'export default function Basic() { return <button>A</button> }')
		await ctx.editExample(FLUID, 'export default function Fluid() { return <button>B</button> }')
		ctx.setActive(ID)

		runCommand(ctx, 'tab:diff')
		const initialItem = must(
			document.querySelector<HTMLButtonElement>(`.diff-item[data-diff-key="${ID}"]`),
		)
		expect(document.activeElement).toBe(initialItem)

		pendingDiff.resolve(null)
		await ctx.loadDiff()
		const rebuiltItem = must(
			document.querySelector<HTMLButtonElement>(`.diff-item[data-diff-key="${ID}"]`),
		)
		expect(document.activeElement).toBe(rebuiltItem)
	})

	it('rescues focus on narrow screens when openExample switches panels while focus is in another panel', async () => {
		const media = mockNarrowMedia(true)
		try {
			const { ctx } = await open('docs/docs-button.html')
			const win = spyFrame()
			respondLikeCanvas(win)
			loaded(win)
			ctx.openDrawer('controls')
			const controlInput = must(
				document.querySelector<HTMLInputElement>('ui-tabs-panel[value="controls"] input'),
			)
			controlInput.focus()
			expect(document.activeElement).toBe(controlInput)
			await ctx.openExample(ID, undefined, 'Pressed')
			expect(ctx.store.get().drawer).toBe('interactions')
			expect(document.activeElement).toBe(drawerTabButton('interactions'))
		} finally {
			media.restore()
		}
	})

	it('does not steal desktop focus on saved-drawer boot or programmatic openExample state runs', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const page = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)
		app = createApp({
			page,
			data,
			storage: {
				getItem: () => JSON.stringify({ drawer: 'controls' }),
				setItem() {},
			},
			mount: must(document.getElementById('glimpse-app')),
			fetchJson: readSiteSourceJson,
		})
		const drawerEl = must(document.querySelector<HTMLElement>('.drawer'))
		expect(app.ctx.store.get().drawer).toBe('controls')
		expect(drawerEl.contains(document.activeElement)).toBe(false)

		app.ctx.closeDrawer()
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		const specimenLink = must(document.querySelector<HTMLAnchorElement>(`#${ID} .specimen-title a`))
		specimenLink.focus()
		await app.ctx.openExample(ID, undefined, 'Pressed')
		expect(app.ctx.store.get().drawer).toBe('interactions')
		expect(document.activeElement).toBe(specimenLink)
	})

	it('re-applies environment and control edits whenever a preview (re)mounts', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		await specimen.setProps({ label: 'Edited' })
		win.postMessage.mockClear()
		loaded(win)
		expect(sent()).toEqual([
			{ type: 'glimpse:set-env', env: ctx.store.get().env },
			{ type: 'glimpse:set-props', props: { label: 'Edited' } },
		])
		fromCanvas(win, { type: 'glimpse:height', height: 999 })
		expect(frame().style.height).toBe('120px')
	})

	it('ignores canvas messages from other origins or windows and malformed payloads', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const message: CanvasMessage = {
			type: 'glimpse:ready',
			id: ID,
			framework: 'wc',
			props: {},
			requestId: null,
			agent: false,
		}
		fromCanvas(win, message, 'https://evil.test')
		fromCanvas(window, message)
		fromCanvas(win, { ...message, extra: 1 })
		expect(ctx.bridge.info(frame())?.ready).toBe(false)
		fromCanvas(win, message)
		expect(ctx.bridge.info(frame())).toMatchObject({ ready: true, framework: 'wc' })
	})

	it('switches frameworks: live variants remount (acknowledged), source-only ones swap the source', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		await specimen.setFramework('wc')
		expect(canvas.framework).toBe('wc')
		expect(JSON.stringify(sent().find(m => m.type === 'glimpse:mount'))).toMatch(
			new RegExp(
				`^\\{"type":"glimpse:mount","id":"${ID}","framework":"wc","requestId":"r\\d+"\\}$`,
			),
		)
		await specimen.setFramework('vue')
		expect(specimen.liveFramework).toBe('wc')
		const note = must(specimen.el.querySelector<HTMLElement>('.specimen-source-note'))
		expect(note.textContent).toBe('Vue source only · Previewing Web Components')
		expect(document.querySelector(`#${ID} .specimen-file`)?.textContent).toBe(
			'docs/examples/Basic.vue',
		)
		expect(sent().filter(m => m.type === 'glimpse:mount')).toHaveLength(1)
		await specimen.setFramework('wc')
		expect(note.hidden).toBe(true)
	})

	it('hands a palette state to another page and replays it once the preview is ready', async () => {
		const catalogue = structuredClone(data)
		const state = must(catalogue.examples[ID]?.states[0])
		state.name = 'Press: A & B'
		const origin = await open('index.html', undefined, {}, catalogue)
		const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
		try {
			runCommand(origin.ctx, `state:${ID}:${state.name}`)
			const target = String(must(assign.mock.calls[0]?.[0]))
			expect(target).toBe(`docs/docs-button.html?state=Press%3A%20A%20%26%20B#${ID}`)
			history.replaceState(null, '', target.slice(target.indexOf('?')).replace('?', '?keep=1&'))
		} finally {
			assign.mockRestore()
			origin.dispose()
		}
		const { ctx } = await open('docs/docs-button.html', undefined, {}, catalogue)
		expect(location.search).toBe('?keep=1')
		expect(location.hash).toBe('#' + ID)
		expect(ctx.interaction).toBeNull()
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		await vi.waitFor(() => expect(ctx.interaction?.running).toBe(false))
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(ctx.interaction).toMatchObject({
			example: ID,
			state: state.name,
			results: [{ ok: true }],
		})
		expect(sent().filter(message => message.type === 'glimpse:run-steps')).toHaveLength(1)
	})

	it('runs interaction states over the bridge with per-step progress', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		win.postMessage.mockClear()
		const steps: number[] = []
		ctx.openDrawer('interactions')
		const play = must(document.querySelector<HTMLButtonElement>('[data-action="play"]'))
		play.focus()
		const result = await ctx.runState(ID, 'Pressed', { onStep: s => steps.push(s.index) })
		expect(document.activeElement).not.toBe(play)
		expect(document.activeElement?.getAttribute('data-action')).toBe('play')
		expect(result).toMatchObject({ ok: true, steps: [{ index: 0, ok: true }] })
		expect(steps).toEqual([0])
		expect(ctx.inspection?.focus?.name).toBe('Press me 1')
		expect(sent().map(m => m.type)).toEqual([
			'glimpse:mount',
			'glimpse:set-env',
			'glimpse:run-steps',
		])
		expect(document.querySelector('.stepper-marker')?.getAttribute('data-status')).toBe('passed')
		expect(document.querySelector('.drawer > [role="status"]:last-child')?.textContent).toBe(
			'Pressed replayed successfully',
		)
		for (const action of ['step', 'reset', 'inspect']) {
			const button = must(document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`))
			button.focus()
			ctx.emit('inspection')
			expect(document.activeElement).not.toBe(button)
			expect(document.activeElement?.getAttribute('data-action')).toBe(action)
		}
	})

	it('opens the Diff tab on the main stage, collapsing the nav and showing an honest empty state', async () => {
		const fetchJson = vi.fn<(url: string) => Promise<unknown>>(() => Promise.resolve(null))
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		const stageEl = must(document.querySelector<HTMLElement>('.stage'))
		ctx.openDrawer('controls')
		stageEl.scrollTop = 240
		ctx.openDrawer('diff')
		expect(must(stageEl.querySelector<HTMLElement>('.diff-view')).hidden).toBe(false)
		await ctx.loadDiff()
		const root = must(document.querySelector<HTMLElement>('.app'))
		expect(root.dataset['nav']).toBe('rail')
		expect(must(document.querySelector<HTMLElement>('.doc-view')).hidden).toBe(true)
		expect(document.querySelector('.diff-empty h1')?.textContent).toBe('No diff report')
		// No dead "Diff list" button when no baseline diff report exists
		expect(document.querySelector('.diff-empty [data-diff-list]')).toBeNull()
		expect(fetchJson).toHaveBeenCalledWith('../glimpse-diff.json')
		stageEl.scrollTop = 0
		ctx.exitDiff()
		expect(must(document.querySelector<HTMLElement>('.doc-view')).hidden).toBe(false)
		expect(stageEl.scrollTop).toBe(240)
		// Reopening workbench returns to the previous docs tab rather than trapping in Diff
		ctx.toggleDrawer()
		expect(ctx.store.get().drawer).toBe('controls')
		ctx.closeDrawer()
		expect(root.dataset['nav']).toBe('open')
	})

	it('scopes docs and diff swaps to the stage and restores scroll after the snapshot', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const docs = must(stage.querySelector<HTMLElement>('.doc-view'))
		const diff = must(stage.querySelector<HTMLElement>('.diff-view'))
		const transition = vi.fn<(update: () => void) => void>()
		Object.assign(stage, { startViewTransition: transition })

		stage.scrollTop = 240
		ctx.openDrawer('diff')
		ctx.closeDrawer()
		expect(transition).toHaveBeenCalledTimes(1)
		expect(docs.hidden).toBe(false)
		must(transition.mock.calls[0])[0]()
		expect(docs.hidden).toBe(true)
		expect(diff.hidden).toBe(false)

		stage.scrollTop = 0
		ctx.exitDiff()
		expect(transition).toHaveBeenCalledTimes(2)
		expect(stage.scrollTop).toBe(0)
		must(transition.mock.calls[1])[0]()
		expect(docs.hidden).toBe(false)
		expect(diff.hidden).toBe(true)
		expect(stage.scrollTop).toBe(240)

		ctx.openDrawer('diff')
		must(transition.mock.calls[2])[0]()
		const target = must(document.getElementById(ID))
		const scroll = vi.spyOn(target, 'scrollIntoView')
		history.replaceState(null, '', `#${ID}`)
		window.dispatchEvent(new HashChangeEvent('hashchange'))
		expect(scroll).not.toHaveBeenCalled()
		must(transition.mock.calls[3])[0]()
		expect(scroll).toHaveBeenCalledOnce()
		expect(docs.hidden).toBe(false)
	})

	it('keeps live diff comparison frames mounted until the scoped view transition callback runs', async () => {
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makePlaygroundPostJson())
		const { ctx } = await openDev('docs/docs-button.html', { postJson })
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		await ctx.editExample(
			ID,
			'export default function Basic({ label = "Edited label" }) { return <button>{label}</button> }',
		)
		ctx.openDrawer('diff')
		expect(document.querySelector('.diff-live-stage')).not.toBeNull()

		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const transition = vi.fn<(update: () => void) => void>()
		Object.assign(stage, { startViewTransition: transition })

		ctx.exitDiff()
		ctx.setActive(FLUID, { scroll: true })
		expect(transition).toHaveBeenCalledOnce()
		// Outgoing live diff snapshot still has its comparison frames mounted before the update callback runs
		expect(document.querySelector('.diff-live-stage')).not.toBeNull()

		must(transition.mock.calls[0])[0]()
		expect(document.querySelector('.diff-live-stage')).toBeNull()
	})

	it('swaps the stage synchronously and skips cross-document transitions for either reduced motion preference', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const docs = must(stage.querySelector<HTMLElement>('.doc-view'))
		const transition = vi.fn<(update: () => void) => void>()
		Object.assign(stage, { startViewTransition: transition })
		const env = ctx.store.get().env

		const dispatchPageSwap = () => {
			const skipTransition = vi.fn<() => void>()
			const event = new Event('pageswap')
			Object.defineProperty(event, 'viewTransition', { value: { skipTransition } })
			window.dispatchEvent(event)
			return skipTransition
		}

		expect(document.documentElement.dataset['glimpseReduceMotion']).toBeUndefined()
		expect(dispatchPageSwap()).not.toHaveBeenCalled()

		ctx.store.set({ env: { ...env, reduceMotion: true } })
		expect(document.documentElement.dataset['glimpseReduceMotion']).toBe('true')
		expect(dispatchPageSwap()).toHaveBeenCalledOnce()
		ctx.openDrawer('diff')
		expect(docs.hidden).toBe(true)

		ctx.store.set({ env })
		expect(document.documentElement.dataset['glimpseReduceMotion']).toBeUndefined()
		expect(dispatchPageSwap()).not.toHaveBeenCalled()

		const { device } = window.happyDOM.settings
		const original = device.prefersReducedMotion
		try {
			device.prefersReducedMotion = 'reduce'
			expect(dispatchPageSwap()).toHaveBeenCalledOnce()
			ctx.exitDiff()
			expect(docs.hidden).toBe(false)
			expect(transition).not.toHaveBeenCalled()
		} finally {
			device.prefersReducedMotion = original
		}
	})

	it('assigns unique route snapshots to the visible shell regions in the built stylesheet', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const style = document.createElement('style')
		const width = window.innerWidth
		const css = await readFile(path.join(site, 'shell/shell.css'), 'utf8')
		// happy-dom's CSSOM drops @view-transition at-rules, so inspect their @media blocks directly
		expect(mediaBlocks(css, 'prefers-reduced-motion: no-preference')).toMatch(
			/@view-transition\s*\{\s*navigation:auto\b/,
		)
		expect(mediaBlocks(css, 'prefers-reduced-motion: reduce')).toMatch(
			/@view-transition\s*\{\s*navigation:none\b/,
		)
		style.textContent = css
		document.head.append(style)
		try {
			const sheetRules = collectStyleRules(must(style.sheet).cssRules)
			const navGroupRule = must(
				sheetRules.find(r =>
					/data-nav=.*::view-transition-group\(glimpse-nav\)/.test(r.selectorText),
				),
			)
			expect(navGroupRule.style.zIndex).toBe('12')
			const shell = must(document.querySelector<HTMLElement>('.app'))
			const region = (selector: string) => must(shell.querySelector<HTMLElement>(selector))
			const styleOf = (selector: string) => getComputedStyle(region(selector))
			const name = (selector: string) => styleOf(selector).getPropertyValue('view-transition-name')
			expect(name('.nav')).toBe('glimpse-nav')
			expect(name('.dock')).toBe('glimpse-dock')
			expect(name('.drawer')).toBe('none')
			expect(name('.shell-backdrop')).toBe('none')
			expect(name('.doc-main')).toBe('glimpse-doc-main')
			expect(name('.doc-aside')).toBe('glimpse-doc-aside')
			expect(styleOf('.doc-aside').position).toBe('sticky')
			expect(styleOf('.doc-toc ol').overflowY).toBe('auto')
			expect(styleOf('.stage').overflow).toBe('auto')
			expect(styleOf('.palette-content').position).toBe('fixed')
			expect(styleOf('.palette-list').overscrollBehavior).toBe('contain')
			expect(styleOf('.focus-bar').overflowX).not.toBe('auto')
			expect(styleOf('.focus-tools').overflowX).toBe('auto')
			ctx.openDrawer('controls')
			expect(name('.drawer')).toBe('glimpse-drawer')
			const names = [...shell.querySelectorAll('.app > *, .doc-layout > *')]
				.map(el => getComputedStyle(el).getPropertyValue('view-transition-name'))
				.filter(value => value.startsWith('glimpse-'))
			expect(new Set(names).size).toBe(names.length)
			Object.defineProperty(region('.stage'), 'clientWidth', { configurable: true, value: 900 })
			ctx.setPreviewWidth(ID, 600)
			expect(name('.doc-aside')).toBe('none')
			expect(styleOf('.doc-outline-inline').display).toBe('block')
			expect(styleOf('.doc-outline-inline').position).toBe('relative')

			window.happyDOM.setInnerWidth(440)
			expect(styleOf('.focus-bar').overflowX).toBe('auto')
			expect(styleOf('.focus-tools').overflowX).toBe('visible')
			expect(styleOf('.focus-tools').flexShrink).toBe('0')
			const backdrop = Number(styleOf('.shell-backdrop').zIndex)
			expect(name('.shell-backdrop')).toBe('glimpse-backdrop')
			expect(name('.drawer')).toBe('glimpse-drawer')
			expect(styleOf('.drawer').position).toBe('fixed')
			expect(Number(styleOf('.drawer').zIndex)).toBeGreaterThan(backdrop)
			region('.nav-rail button').click()
			expect(styleOf('.nav-panel').position).toBe('fixed')
			expect(Number(styleOf('.nav').zIndex)).toBeGreaterThan(backdrop)

			// Restored SSR mobile drawer and backdrop stay promoted above named document content
			const ssrRoot = () => {
				const host = document.createElement('div')
				host.innerHTML = shell.outerHTML
				const clone = must(host.querySelector<HTMLElement>('.app'))
				delete clone.dataset['hydrated']
				clone.dataset['drawer'] = 'closed'
				must(clone.querySelector<HTMLElement>('.shell-backdrop')).hidden = true
				document.body.append(clone)
				return clone
			}
			const ssrName = (root: HTMLElement, selector: string) =>
				getComputedStyle(must(root.querySelector<HTMLElement>(selector))).getPropertyValue(
					'view-transition-name',
				)

			const closedSsr = ssrRoot()
			try {
				expect(ssrName(closedSsr, '.drawer')).toBe('none')
				expect(ssrName(closedSsr, '.shell-backdrop')).toBe('none')
			} finally {
				closedSsr.remove()
			}

			document.documentElement.dataset['glimpseDrawer'] = 'controls'
			const restoredSsr = ssrRoot()
			try {
				expect(ssrName(restoredSsr, '.drawer')).toBe('glimpse-drawer')
				expect(ssrName(restoredSsr, '.shell-backdrop')).toBe('glimpse-backdrop')
			} finally {
				restoredSsr.remove()
			}

			document.documentElement.dataset['glimpseFocus'] = '1'
			const focusSsr = ssrRoot()
			try {
				expect(getComputedStyle(focusSsr).visibility).toBe('hidden')
				for (const selector of [
					'.nav',
					'.dock',
					'.drawer',
					'.shell-backdrop',
					'.doc-main',
					'.doc-aside',
				])
					expect(ssrName(focusSsr, selector)).toBe('none')
			} finally {
				delete document.documentElement.dataset['glimpseFocus']
				focusSsr.remove()
			}

			// Persisted Glimpse Reduce motion suppresses all named route snapshots
			document.documentElement.dataset['glimpseReduceMotion'] = 'true'
			const reducedSsr = ssrRoot()
			try {
				expect(ssrName(reducedSsr, '.nav')).toBe('none')
				expect(ssrName(reducedSsr, '.dock')).toBe('none')
				expect(ssrName(reducedSsr, '.drawer')).toBe('none')
				expect(ssrName(reducedSsr, '.shell-backdrop')).toBe('none')
				expect(ssrName(reducedSsr, '.doc-main')).toBe('none')
				expect(ssrName(reducedSsr, '.doc-aside')).toBe('none')
			} finally {
				reducedSsr.remove()
			}
		} finally {
			delete document.documentElement.dataset['glimpseDrawer']
			delete document.documentElement.dataset['glimpseReduceMotion']
			style.remove()
			window.happyDOM.setInnerWidth(width)
		}
	})

	it('collapses navigation only while the drawer crowds the stage and restores the preferred layout', async () => {
		const width = window.innerWidth
		try {
			window.happyDOM.setInnerWidth(1400)
			const { ctx } = await open('docs/docs-button.html')
			ctx.openDrawer('controls')
			expect(ctx.store.get().nav).toBe(true)
			window.happyDOM.setInnerWidth(901)
			expect(ctx.store.get().nav).toBe(false)
			expect(document.querySelector('.stage[inert]')).toBeNull()
			ctx.openDrawer('interactions')
			ctx.closeDrawer()
			expect(ctx.store.get().nav).toBe(true)
			ctx.openDrawer('environment')
			expect(ctx.store.get().nav).toBe(false)
			window.happyDOM.setInnerWidth(1400)
			expect(ctx.store.get().nav).toBe(true)
			must(document.querySelector<HTMLButtonElement>('[aria-label="Collapse navigation"]')).click()
			window.happyDOM.setInnerWidth(1100)
			ctx.closeDrawer()
			expect(ctx.store.get().nav).toBe(false)
		} finally {
			window.happyDOM.setInnerWidth(width)
		}
	})

	it('keeps desktop docked drawer open on Escape, preserves nav in wide diff, and moves focus on mod+b from compact drawer', async () => {
		const width = window.innerWidth
		try {
			window.happyDOM.setInnerWidth(1400)
			const { ctx } = await open('docs/docs-button.html')
			ctx.openDrawer('controls')
			sendKey('Escape')
			expect(ctx.store.get().drawer).toBe('controls')

			// Wide diff stage collapses nav on entry, but keeps manually re-opened nav across Diff list toggles
			ctx.openDrawer('diff')
			expect(ctx.store.get().nav).toBe(false)
			must(document.querySelector<HTMLButtonElement>('[aria-label="Expand navigation"]')).click()
			expect(ctx.store.get().nav).toBe(true)
			ctx.closeDrawer()
			expect(ctx.store.get().nav).toBe(true)
			ctx.openDrawer('diff')
			expect(ctx.store.get().nav).toBe(true)

			// At compact width (1100px), pressing mod+b while focused inside the drawer moves focus to nav collapse instead of body
			ctx.exitDiff()
			window.happyDOM.setInnerWidth(1100)
			ctx.openDrawer('controls')
			const drawerClose = must(
				document.querySelector<HTMLButtonElement>('.drawer [aria-label="Close workbench"]'),
			)
			drawerClose.focus()
			drawerClose.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'b', ...modKeyFlags(), bubbles: true }),
			)
			expect(ctx.store.get().nav).toBe(true)
			expect(ctx.store.get().drawer).toBeNull()
			expect(document.activeElement).toBe(
				document.querySelector<HTMLButtonElement>('[aria-label="Collapse navigation"]'),
			)
		} finally {
			window.happyDOM.setInnerWidth(width)
		}
	})

	it('shows a real diff report with the first change selected', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'dark-rtl',
					status: 'changed',
					visual: { before: 'img/a.webp', after: 'img/b.webp' },
					behavior: { before: 'button "A"', after: 'button "B"' },
				},
			],
		}
		const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
		ctx.openDrawer('diff')
		await ctx.loadDiff()
		expect(document.querySelector('.diff-title')?.textContent).toBe('Button / Basic')
		expect(
			[...document.querySelectorAll('.diff-stack img')].map(i => i.getAttribute('src')),
		).toEqual([
			new URL('img/a.webp', location.href).href,
			new URL('img/b.webp', location.href).href,
		])
		expect(document.querySelector('.diff-counts [data-status="changed"] dd')?.textContent).toBe('1')
		const badge = must(document.querySelector<HTMLElement>('.diff-badge'))
		expect(badge.hidden).toBe(false)
		expect(badge.closest('button')?.getAttribute('aria-label')).toBe('Diff, 1 change')

		const stage = must(document.querySelector<HTMLElement>('.diff-stack'))
		const slider = must(document.querySelector<HTMLInputElement>('.diff-slider'))
		const grip = must(stage.querySelector<HTMLElement>('.diff-grip'))
		expect(grip.querySelectorAll('svg')).toHaveLength(2)
		vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(mockRect(0, 100))
		grip.dispatchEvent(
			new PointerEvent('pointerdown', { pointerId: 1, clientX: 100, bubbles: true }),
		)
		stage.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 150 }))
		expect(slider.value).toBe('75')
		expect(slider.getAttribute('aria-label')).toBe('Reveal position')
		expect(slider.getAttribute('aria-valuetext')).toBe('75% Baseline, 25% Candidate')
		expect(document.querySelector('.diff-percent')?.textContent).toBe('75%')
		expect(must(stage.querySelector<HTMLElement>('.diff-top img')).style.clipPath).toContain('75%')
		stage.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 250 }))
		expect(slider.value).toBe('100')
		stage.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }))
		stage.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 50 }))
		expect(slider.value).toBe('100')
		must(document.querySelector<HTMLButtonElement>('[aria-label="Reset to 50%"]')).click()
		expect(slider.value).toBe('50')
	})

	it('labels missing baseline and candidate images accurately by diff status', async () => {
		const entries = [
			{
				example: ID,
				framework: 'react',
				environment: 'light-ltr',
				status: 'added' as const,
				visual: { before: null, after: 'img/a.webp' },
				behavior: { before: '', after: 'button "A"' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'dark-ltr',
				status: 'removed' as const,
				visual: { before: 'img/b.webp', after: null },
				behavior: { before: 'button "B"', after: '' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'light-rtl',
				status: 'changed' as const,
				visual: { before: null, after: 'img/c.webp' },
				behavior: { before: 'button "Old"', after: 'button "New"' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'dark-rtl',
				status: 'changed' as const,
				visual: { before: 'img/d.webp', after: null },
				behavior: { before: 'button "Old"', after: 'button "New"' },
			},
		]
		const { ctx } = await open('docs/docs-button.html', () =>
			Promise.resolve({ schema: 1, base: 'main', head: 'feat', entries }),
		)
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		const captionFor = (index: number) => {
			ctx.selectDiff(must(ctx.diff.report?.entries[index]))
			return document.querySelector('.diff-figure figcaption')?.textContent
		}
		expect(captionFor(0)).toBe('New in candidate')
		expect(captionFor(1)).toBe('Removed in candidate')
		expect(captionFor(2)).toBe('Baseline image unavailable — showing candidate')
		expect(captionFor(3)).toBe('Candidate image unavailable — showing baseline')
	})

	it('omits two-image comparison controls and slider for single-sided entries and renders them when both images exist', async () => {
		const entries = [
			{
				example: ID,
				framework: 'react',
				environment: 'light-ltr',
				status: 'added' as const,
				visual: { before: null, after: 'img/a.webp' },
				behavior: { before: '', after: 'button "A"' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'dark-ltr',
				status: 'removed' as const,
				visual: { before: 'img/b.webp', after: null },
				behavior: { before: 'button "B"', after: '' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'light-rtl',
				status: 'changed' as const,
				visual: { before: null, after: 'img/c.webp' },
				behavior: { before: 'button "Old"', after: 'button "New"' },
			},
			{
				example: ID,
				framework: 'react',
				environment: 'dark-rtl',
				status: 'changed' as const,
				visual: { before: 'img/b.webp', after: 'img/a.webp' },
				behavior: { before: 'button "Old"', after: 'button "New"' },
			},
		]
		const { ctx } = await open('docs/docs-button.html', () =>
			Promise.resolve({ schema: 1, base: 'main', head: 'feat', entries }),
		)
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		for (const index of [0, 1, 2]) {
			ctx.selectDiff(must(ctx.diff.report?.entries[index]))
			expect(document.querySelector('ui-segmented-control[aria-label="Mode"]')).toBeNull()
			expect(document.querySelector('.diff-slider')).toBeNull()
		}

		ctx.selectDiff(must(ctx.diff.report?.entries[3]))
		expect(document.querySelector('ui-segmented-control[aria-label="Mode"]')).not.toBeNull()
		expect(document.querySelector('.diff-slider')).not.toBeNull()
	})

	it('allows toggling unchanged entries visible and inspecting them in Diff view', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed' as const,
					visual: { before: 'img/a.webp', after: 'img/b.webp' },
					behavior: { before: 'button "A"', after: 'button "B"' },
				},
				{
					example: ID,
					framework: 'wc',
					environment: 'dark-ltr',
					status: 'unchanged' as const,
					visual: null,
					behavior: null,
				},
			],
		}
		const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		expect(document.querySelectorAll('.diff-item')).toHaveLength(1)
		const toggle = must(document.querySelector<HTMLButtonElement>('.diff-unchanged-toggle'))
		expect(toggle.getAttribute('aria-pressed')).toBe('false')
		expect(toggle.textContent).toBe('Show unchanged (1)')

		toggle.click()
		expect(document.querySelectorAll('.diff-item')).toHaveLength(2)
		const updatedToggle = must(document.querySelector<HTMLButtonElement>('.diff-unchanged-toggle'))
		expect(updatedToggle.getAttribute('aria-pressed')).toBe('true')
		expect(updatedToggle.textContent).toBe('Hide unchanged (1)')

		const unchangedRow = must([...document.querySelectorAll<HTMLButtonElement>('.diff-item')][1])
		unchangedRow.click()
		expect(ctx.diff.selected?.status).toBe('unchanged')
		expect(document.querySelector('.diff-meta .chip')?.textContent).toBe('unchanged')
		expect(document.querySelector('ui-segmented-control[aria-label="Mode"]')).toBeNull()
		expect(document.querySelector('.diff-body .empty')?.textContent).toBe(
			'No visual changes recorded for this story.',
		)
	})

	it('preserves keyboard focus when switching diff mode radios and selecting diff rows', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed' as const,
					visual: { before: 'img/a.webp', after: 'img/b.webp' },
					behavior: { before: 'button "A"', after: 'button "B"' },
				},
				{
					example: ID,
					framework: 'react',
					environment: 'dark-ltr',
					status: 'changed' as const,
					visual: { before: 'img/c.webp', after: 'img/d.webp' },
					behavior: { before: 'button "C"', after: 'button "D"' },
				},
			],
		}
		const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		const rows = [...document.querySelectorAll<HTMLButtonElement>('.diff-item')]
		const secondRow = must(rows[1])
		secondRow.focus()
		expect(document.activeElement).toBe(secondRow)
		secondRow.click()
		expect(document.activeElement).toBe(secondRow)
		expect(secondRow.getAttribute('aria-current')).toBe('true')

		const modeControl = must(
			document.querySelector<HTMLElement>('ui-segmented-control[aria-label="Mode"]'),
		)
		const swipeRadio = must(
			modeControl.querySelector<HTMLElement>('ui-segmented-control-item[value="swipe"]'),
		)
		const onionRadio = must(
			modeControl.querySelector<HTMLElement>('ui-segmented-control-item[value="onion"]'),
		)
		swipeRadio.focus()
		swipeRadio.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
		expect(document.activeElement).toBe(onionRadio)
		expect(document.querySelector('.diff-stack')?.getAttribute('data-mode')).toBe('onion')
		const slider = must(document.querySelector<HTMLInputElement>('.diff-slider'))
		expect(slider.getAttribute('aria-label')).toBe('Overlay opacity')
		slider.value = '30'
		slider.dispatchEvent(new Event('input'))
		expect(slider.getAttribute('aria-valuetext')).toBe('30% Candidate opacity')
		expect(must(document.querySelector<HTMLElement>('.diff-top img')).style.opacity).toBe('0.3')
		expect(must(document.querySelector<HTMLElement>('.diff-handle')).hidden).toBe(true)
	})

	it('dismisses narrow overlays back to the opener, letting the filter consume Escape first', async () => {
		const media = mockNarrowMedia(true)
		try {
			const { ctx } = await open('docs/docs-button.html')
			const expand = must(
				document.querySelector<HTMLButtonElement>('[aria-label="Expand navigation"]'),
			)
			const dock = must(document.querySelector<HTMLElement>('.dock'))
			const backdrop = must(document.querySelector<HTMLElement>('.shell-backdrop'))
			const filter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
			expand.click()
			expect(backdrop.hidden).toBe(false)
			expect(dock.inert).toBe(true)
			expect(document.querySelector('.drawer[inert]')).not.toBeNull()
			filter.focus()
			filter.value = 'Button'
			sendKey('Escape', filter)
			expect(filter.value).toBe('')
			expect(ctx.store.get().nav).toBe(true)
			sendKey('Escape', filter)
			expect(document.activeElement).toBe(expand)
			expect(dock.inert).toBe(false)
			expect(backdrop.hidden).toBe(true)
			const opener = specimenWorkbenchButton(ID)
			opener.click()
			expect(backdrop.hidden).toBe(false)
			backdrop.click()
			expect(document.activeElement).toBe(opener)
			expect(ctx.store.get().drawer).toBeNull()
			opener.click()
			sendKey('Escape')
			expect(ctx.store.get().drawer).toBeNull()
			expect(document.activeElement).toBe(opener)
		} finally {
			media.restore()
		}
	})

	it('collapses the Diff overlay drawer on narrow viewports while keeping Diff active and marking background inert', async () => {
		const originalMatchMedia = window.matchMedia
		const listeners = new Set<() => void>()
		Object.defineProperty(window, 'matchMedia', {
			configurable: true,
			value: (query: string) => ({
				matches: query === '(max-width: 900px)',
				media: query,
				addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
				removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn),
			}),
		})
		try {
			const report = {
				schema: 1,
				base: 'main',
				head: 'feat',
				entries: [
					{
						example: ID,
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed' as const,
						visual: { before: 'img/a.webp', after: 'img/b.webp' },
						behavior: { before: 'button "A"', after: 'button "B"' },
					},
				],
			}
			const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
			const appEl = must(document.querySelector<HTMLElement>('.app'))
			const stageEl = must(document.querySelector<HTMLElement>('.stage'))
			const navEl = must(document.querySelector<HTMLElement>('.nav'))
			const docViewEl = must(document.querySelector<HTMLElement>('.doc-view'))
			const diffViewEl = must(document.querySelector<HTMLElement>('.diff-view'))

			expect(stageEl.hasAttribute('inert')).toBe(false)
			ctx.openDrawer('diff')
			await ctx.loadDiff()

			expect(appEl.dataset['drawer']).toBe('diff')
			expect(stageEl.hasAttribute('inert')).toBe(true)
			expect(navEl.hasAttribute('inert')).toBe(true)
			expect(docViewEl.hidden).toBe(true)
			expect(diffViewEl.hidden).toBe(false)

			const row = must(document.querySelector<HTMLButtonElement>('.diff-item'))
			row.click()
			expect(appEl.dataset['drawer']).toBe('closed')
			expect(docViewEl.hidden).toBe(true)
			expect(diffViewEl.hidden).toBe(false)
			expect(stageEl.hasAttribute('inert')).toBe(false)
			expect(navEl.hasAttribute('inert')).toBe(false)

			const listBtn = must(
				[...diffViewEl.querySelectorAll<HTMLButtonElement>('.diff-actions button')].find(
					b => b.textContent === 'Diff list',
				),
			)
			listBtn.focus()
			listBtn.click()
			expect(appEl.dataset['drawer']).toBe('diff')
			expect(stageEl.hasAttribute('inert')).toBe(true)
			const drawerEl = must(document.querySelector<HTMLElement>('.drawer'))
			expect(drawerEl.contains(document.activeElement)).toBe(true)
			expect(document.activeElement).toBe(row)

			const closeBtn = must(
				drawerEl.querySelector<HTMLButtonElement>('button[aria-label="Close workbench"]'),
			)
			closeBtn.focus()
			closeBtn.click()
			expect(appEl.dataset['drawer']).toBe('closed')
			expect(docViewEl.hidden).toBe(true)
			expect(diffViewEl.hidden).toBe(false)
			expect(stageEl.hasAttribute('inert')).toBe(false)
			expect(document.activeElement).toBe(listBtn)

			const docsBtn = must(
				[...diffViewEl.querySelectorAll<HTMLButtonElement>('.diff-actions button')].find(
					b => b.textContent === 'Back to docs',
				),
			)
			docsBtn.focus()
			docsBtn.click()
			expect(docViewEl.hidden).toBe(false)
			expect(diffViewEl.hidden).toBe(true)
			expect(document.activeElement).toBe(stageEl)
		} finally {
			Object.defineProperty(window, 'matchMedia', {
				configurable: true,
				value: originalMatchMedia,
			})
		}
	})

	it('restores focus to the Workbench dock button when closing the drawer in desktop Diff view and to stage on Back to docs', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed' as const,
					visual: { before: 'img/a.webp', after: 'img/b.webp' },
					behavior: { before: 'button "A"', after: 'button "B"' },
				},
			],
		}
		const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		const stageEl = must(document.querySelector<HTMLElement>('.stage'))
		const diffViewEl = must(document.querySelector<HTMLElement>('.diff-view'))
		const closeBtn = must(
			document.querySelector<HTMLButtonElement>('.drawer button[aria-label="Close workbench"]'),
		)
		const dockWorkbenchBtn = must(document.querySelector<HTMLButtonElement>('.dock-primary'))

		closeBtn.focus()
		closeBtn.click()
		expect(document.activeElement).toBe(dockWorkbenchBtn)

		const docsBtn = must(
			[...diffViewEl.querySelectorAll<HTMLButtonElement>('.diff-actions button')].find(
				b => b.textContent === 'Back to docs',
			),
		)
		docsBtn.focus()
		docsBtn.click()
		expect(document.activeElement).toBe(stageEl)
	})

	it('preserves Diff list focus across report load and keeps drawer tab focus on narrow screens', async () => {
		const originalMatchMedia = window.matchMedia
		Object.defineProperty(window, 'matchMedia', {
			configurable: true,
			value: (query: string) => ({
				matches: query === '(max-width: 900px)',
				media: query,
				addEventListener() {},
				removeEventListener() {},
			}),
		})
		try {
			const pending = Promise.withResolvers<{
				schema: 1
				base: string
				head: string
				entries: Array<{
					example: string
					framework: string
					environment: string
					status: 'changed'
					visual: { before: string; after: string }
					behavior: { before: string; after: string }
				}>
			}>()
			const { ctx } = await open('docs/docs-button.html', () => pending.promise)
			ctx.openDrawer('a11y')
			const tabButtons = [...document.querySelectorAll<HTMLButtonElement>('.drawer-tablist button')]
			const a11yTabBtn = must(
				tabButtons.find(b => b.getAttribute('aria-label') === 'A11y (Accessibility)'),
			)
			const diffTabBtn = must(tabButtons.find(b => b.textContent === 'Diff'))
			a11yTabBtn.focus()
			a11yTabBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
			expect(ctx.store.get().drawer).toBe('diff')
			expect(document.activeElement).toBe(diffTabBtn)

			const closeBtn = must(
				document.querySelector<HTMLButtonElement>('.drawer button[aria-label="Close workbench"]'),
			)
			closeBtn.focus()
			closeBtn.click()
			const diffViewEl = must(document.querySelector<HTMLElement>('.diff-view'))
			const loadingListBtn = must(diffViewEl.querySelector<HTMLButtonElement>('[data-diff-list]'))
			expect(document.activeElement).toBe(loadingListBtn)

			pending.resolve({
				schema: 1,
				base: 'main',
				head: 'feat',
				entries: [
					{
						example: ID,
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed',
						visual: { before: 'img/a.webp', after: 'img/b.webp' },
						behavior: { before: 'button "A"', after: 'button "B"' },
					},
				],
			})
			await ctx.loadDiff()
			const loadedListBtn = must(diffViewEl.querySelector<HTMLButtonElement>('[data-diff-list]'))
			expect(document.activeElement).toBe(loadedListBtn)

			loadedListBtn.click()
			const diffRow = must(document.querySelector<HTMLButtonElement>('.diff-item'))
			expect(document.activeElement).toBe(diffRow)

			ctx.openDrawer('environment')
			const envTabBtn = must(
				document.querySelector<HTMLButtonElement>('ui-tabs-tab[value="environment"] button'),
			)
			expect(document.activeElement).toBe(envTabBtn)
		} finally {
			Object.defineProperty(window, 'matchMedia', {
				configurable: true,
				value: originalMatchMedia,
			})
		}
	})

	it('lists palette commands for components, agents, examples, frameworks, environment, and tabs', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const commands = buildCommands(ctx)
		const values = commands.map(c => c.value)
		expect(Object.fromEntries(commands.map(c => [c.value, c.icon]))).toMatchObject({
			'doc:docs-button': 'doc',
			[`example:${ID}`]: 'example',
			dir: 'rtl',
			'toggle:grid': 'grid',
			'toggle:outlines': 'outlines',
			'toggle:reduceMotion': 'motion',
		})
		expect(values).toEqual(
			expect.arrayContaining([
				'doc:docs-button',
				`example:${ID}`,
				'framework:wc',
				'theme',
				'dir',
				'viewport:mobile',
				'toggle:grid',
				'tab:interactions',
				'workbench',
			]),
		)
		const agentCommands = commands.filter(c => c.group === 'Use with agents')
		expect(agentCommands.map(c => [c.value, c.label])).toEqual([
			['agent:prompt-use-app', 'Copy prompt: Use in my app'],
			['agent:copy-page', 'Copy page for agent'],
			['agent:prompt-remix', "Copy prompt: Remix to my app's taste"],
			['agent:prompt-webmcp', 'Copy prompt: Inspect via WebMCP'],
			['agent:prompt-a11y', 'Copy prompt: Audit & fix accessibility'],
			['agent:prompt-tests', 'Copy prompt: Write specs & tests'],
			['agent:copy-example', 'Copy focused example'],
			['agent:open-doc-markdown', 'Open raw Markdown'],
		])

		const written = Promise.withResolvers<void>()
		const copied = captureClipboard(written.resolve)
		must(document.querySelector<HTMLButtonElement>('.agent-btn.primary')).click()
		await written.promise
		runCommand(ctx, 'agent:prompt-use-app')
		runCommand(ctx, 'agent:copy-example')
		runCommand(ctx, 'agent:copy-page')
		expect(copied).toHaveLength(4)
		for (const text of copied) {
			expect(text).toContain('export default function Basic')
			expect(text).toContain('docs/examples/button.css')
			expect(text).toContain('docs/examples/tokens.css')
			expect(text.match(/--accent: rebeccapurple/g)).toHaveLength(1)
		}
		for (const text of copied.slice(0, 3)) expect(text).toContain('# Button — Basic')
		expect(copied[1]).toContain('Integrate Button')
		expect(copied[3]).toContain('### Example: Fluid')

		runCommand(ctx, 'viewport:mobile')
		expect(
			must(document.querySelector<HTMLElement>('.app')).style.getPropertyValue(
				'--glimpse-preview-width',
			),
		).toBe('375px')
		runCommand(ctx, 'tab:webmcp')
		expect(must(document.querySelector<HTMLElement>('.app')).dataset['drawer']).toBe('webmcp')
	})

	it('exposes preview tools only while the active preview reports an agent', async () => {
		const { registered, context } = makeModelContextRecorder()
		Object.defineProperty(document, 'modelContext', { configurable: true, value: context })
		const instance = await open('docs/docs-button.html')
		const { ctx } = instance
		expect(ctx.webmcp).toBe(true)
		expect(registered.map(t => t.name)).toEqual([
			'glimpse_list_components',
			'glimpse_open_doc',
			'glimpse_open_example',
			'glimpse_get_source',
			'glimpse_list_tokens',
			'glimpse_set_controls',
			'glimpse_reset_controls',
			'glimpse_set_env',
			'glimpse_run_state',
			'glimpse_inspect_ax',
			'glimpse_inspect_element',
			'glimpse_get_preview_html',
			'glimpse_audit_a11y',
			'glimpse_edit_example',
			'glimpse_reset_edit',
			'glimpse_get_prompt',
			'glimpse_get_diff',
			'glimpse_list_skills',
			'glimpse_get_skill',
			'glimpse_batch',
		])
		const list = must(registered.find(t => t.name === 'glimpse_list_components'))
		expect(await list.execute({})).toMatchObject({ components: [{ id: 'docs-button' }] })
		expect(ctx.calls[0]).toMatchObject({
			tool: 'glimpse_list_components',
			ok: true,
			source: 'agent',
		})
		ctx.openDrawer('webmcp')
		expect(document.querySelector('.status-line')?.getAttribute('data-status')).toBe('ok')
		expect(element('.mcp-config').closest('details')?.open).toBe(false)

		const win = spyFrame()
		respondLikeCanvas(win)
		const plain = fakeWindow(must(ctx.specimens.get(FLUID)?.iframe))
		fromCanvas(plain, {
			type: 'glimpse:ready',
			id: FLUID,
			framework: 'react',
			props: {},
			requestId: null,
			agent: false,
		})
		ctx.setActive(FLUID)
		const api = must(window.$glimpse)
		const base = registered.map(tool => tool.name)
		const withAgent = [...base, 'snapshot', 'query', 'act']
		const checkTools = (names: string[]) => {
			expect(registered.filter(tool => !tool.signal?.aborted).map(tool => tool.name)).toEqual(names)
			expect(ctx.tools.map(tool => tool.name)).toEqual(names)
			expect(api.tools.map(tool => tool.name)).toEqual(names)
			expect(
				[...document.querySelectorAll<HTMLElement>('[data-tool-name]')].map(
					button => button.dataset['toolName'],
				),
			).toEqual(names)
		}
		checkTools(base)
		expect(await api.call('snapshot')).toHaveProperty('error')
		expect(await api.call('glimpse_open_example', { example: FLUID })).toMatchObject({
			hasAgent: false,
		})
		const ready = {
			type: 'glimpse:ready',
			id: ID,
			framework: 'react',
			props: {},
			requestId: null,
			agent: true,
		}
		fromCanvas(win, ready)
		checkTools(base)
		expect(await api.call('glimpse_open_example', { example: ID })).toMatchObject({
			hasAgent: true,
		})
		checkTools(withAgent)
		expect(await api.call('glimpse_list_components', { detail: 'full' })).toMatchObject({
			components: [
				{
					examples: [
						{ id: ID, hasAgent: true },
						{ id: FLUID, hasAgent: false },
					],
				},
			],
		})
		const snapshot = must(registered.find(t => t.name === 'snapshot'))
		expect(await snapshot.execute({})).toEqual([{ ref: 'c1', component: 'button' }])
		expect(sent().filter(m => m.type === 'glimpse:agent-call')).toMatchObject([
			{ tool: 'snapshot', input: {} },
		])
		ctx.setActive(FLUID)
		checkTools(base)
		ctx.setActive(ID)
		checkTools(withAgent)
		fromCanvas(win, { ...ready, agent: false })
		checkTools(base)
		fromCanvas(win, ready)
		checkTools(withAgent)
		instance.dispose()
		expect(registered.every(tool => tool.signal?.aborted)).toBe(true)
		expect(ctx.tools.map(tool => tool.name)).toEqual(base)
	})

	it('keeps the WebMCP selection and runner state while a preview remounts', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const { pendingRuns } = pauseRunCanvas(win)
		loaded(win, 'react', true)
		ctx.openDrawer('webmcp')
		expect(document.querySelector('[data-tool-name="snapshot"]')).not.toBeNull()
		click('[data-tool-name="glimpse_run_state"]')
		const selected = () => element('.tool-list [aria-checked="true"]').dataset['toolName']
		const args = must(document.querySelector<HTMLTextAreaElement>('.focus-runner textarea'))
		const run = must(document.querySelector<HTMLButtonElement>('.focus-runner button'))
		const output = element('.focus-runner [role="status"]')
		const input = JSON.stringify({ example: ID, state: 'Pressed', resetControls: true })
		args.value = input
		run.click()
		await nextFrame()
		expect(pendingRuns).toHaveLength(1)
		expect(document.querySelector('[data-tool-name="snapshot"]')).toBeNull()
		expect(selected()).toBe('glimpse_run_state')
		expect(run.disabled).toBe(true)
		loaded(win, 'react', true)
		expect(selected()).toBe('glimpse_run_state')
		expect(run.disabled).toBe(true)
		must(pendingRuns.shift())()
		await nextFrame()
		expect(run.disabled).toBe(false)
		loaded(win)
		expect(selected()).toBe('glimpse_run_state')
		expect(args.value).toBe(input)
		expect(output.hidden).toBe(false)
		expect(JSON.parse(output.textContent)).toMatchObject({ example: ID, state: 'Pressed' })

		loaded(win, 'react', true)
		click('[data-tool-name="snapshot"]')
		loaded(win)
		expect(selected()).toBe(ctx.tools[0]?.name)
		expect(output.hidden).toBe(true)
	})

	it('omits preview tools when no live preview is active', async () => {
		const { ctx } = await open('index.html')
		expect(await ctx.callTool('snapshot', {})).toMatchObject({
			ok: false,
			result: { error: 'Unknown tool "snapshot"' },
		})
	})
})

describe('shell lifecycle hardening', () => {
	it('prevents one preview from failing another preview’s request', async () => {
		const bridge = createBridge(window, { requestTimeoutMs: 1000 })
		const [a, b] = [document.createElement('iframe'), document.createElement('iframe')]
		document.body.append(a, b)
		bridge.attach(a, ID)
		bridge.attach(b, ID)
		const [winA, winB] = [fakeWindow(a), fakeWindow(b)]
		loaded(winA)
		loaded(winB)
		const inspecting = bridge.inspect(a)
		await vi.waitFor(() => expect(winA.postMessage).toHaveBeenCalled())
		const requestId = requestIdOf(winA.postMessage.mock.calls[0]?.[0])
		fromCanvas(winB, { type: 'glimpse:error', message: 'forged', requestId })
		const inspection = { focus: null, nodes: [], truncated: false }
		fromCanvas(winA, { type: 'glimpse:inspection', inspection, requestId })
		await expect(inspecting).resolves.toEqual(inspection)
		bridge.dispose()
	})

	it('reconciles the drawer on framework switch and reset, deferring focused fields until blur', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		ctx.openDrawer('controls')
		const specimen = must(ctx.specimens.get(ID))
		const label = () =>
			must(document.querySelector<HTMLInputElement>('.signature input.text-input'))
		await specimen.setProps({ label: 'Saved' })
		await specimen.setFramework('wc')
		expect(label().value).toBe('')
		await specimen.setFramework('react')
		await vi.waitFor(() => expect(label().value).toBe('Saved'))

		canvas.emptyOnReset = true
		await specimen.resetProps()
		await vi.waitFor(() => expect(label().value).toBe('Press me'))

		label().focus()
		label().value = 'typing'
		await specimen.setProps({ label: 'Remote' }, { external: true })
		expect(label().value).toBe('typing')
		expect(document.activeElement).toBe(label())
		label().blur()
		expect(label().value).toBe('Remote')

		label().focus()
		await specimen.setProps({ label: 'Stale' }, { external: true })
		label().value = 'Newer'
		label().dispatchEvent(new Event('input', { bubbles: true }))
		label().blur()
		expect(label().value).toBe('Newer')
	})

	it('caps tall auto-height previews instead of sizing past the cap', async () => {
		await open('docs/docs-button.html')
		const fluid = must(document.querySelector<HTMLIFrameElement>(`#${FLUID} iframe`))
		const win = fakeWindow(fluid)
		fromCanvas(win, { type: 'glimpse:height', height: 2400 })
		expect(fluid.style.height).toBe(`${MAX_FIT_HEIGHT}px`)
		fromCanvas(win, { type: 'glimpse:height', height: 40 })
		expect(fluid.style.height).toBe('112px')
	})

	it('restores a shared specimen, its scalar overrides and environment despite saved Diff mode', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		await must(ctx.active()).setProps({ label: 'A & B', size: 'md', disabled: true })
		ctx.store.set({ env: { ...ctx.store.get().env, theme: 'dark', dir: 'rtl', grid: true } })
		const copied = captureClipboard()
		must(document.querySelector<HTMLButtonElement>('[aria-label="Copy link to Basic"]')).click()
		const link = new URL(must(copied[0]))
		expect(link.hash).toBe('#' + ID)
		expect(link.searchParams.get('fw')).toBe('react')
		expect(JSON.parse(must(link.searchParams.get('props')))).toEqual({
			label: 'A & B',
			disabled: true,
		})
		app?.dispose()
		history.replaceState(null, '', link.href)
		const mount = document.createElement('div')
		mount.innerHTML =
			'<h1 id="glimpse-doc">Collision</h1><article class="glimpse-doc"><div data-glimpse-example="' +
			FLUID +
			'"></div><div data-glimpse-example="' +
			ID +
			'"></div></article>'
		document.body.replaceChildren(mount)
		const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
		try {
			app = createApp({
				mount,
				data,
				page: { doc: 'docs-button', root: '../', dataVersion: 'test' },
				storage: {
					getItem: () => JSON.stringify({ drawer: 'diff', framework: 'wc' }),
					setItem: () => {},
				},
			})
			const { ctx: restored } = app
			expect(restored.store.get()).toMatchObject({
				drawer: null,
				stage: 'docs',
				active: ID,
				env: ctx.store.get().env,
			})
			expect(restored.active()?.framework).toBe('react')
			expect(restored.active()?.propOverrides()).toEqual({ label: 'A & B', disabled: true })
			expect(scroll.mock.instances).toContain(restored.active()?.el)
		} finally {
			scroll.mockRestore()
		}
	})

	it('navigates to a matching example or state when the filter submits', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const filter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
		const search = (query: string) => {
			filter.value = query
			filter.dispatchEvent(new Event('input', { bubbles: true }))
			sendKey('Enter', filter)
		}
		search('Fluid')
		expect(ctx.store.get().active).toBe(FLUID)
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		search('state:Pressed')
		await vi.waitFor(() => expect(ctx.interaction?.state).toBe('Pressed'))
		expect(ctx.store.get().active).toBe(ID)
	})

	it('records card selection by pointer in the fragment', async () => {
		const { ctx } = await open('docs/docs-button.html')
		must(document.getElementById(FLUID)).dispatchEvent(
			new PointerEvent('pointerdown', { bubbles: true }),
		)
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(location.hash).toBe(`#${FLUID}`)
	})

	it('shows preflight failures in the Interactions drawer', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('interactions')
		await expect(ctx.runState(ID, 'Hovered')).rejects.toThrow('Unknown state "Hovered"')
		expect(document.querySelector('.drawer .panel-error:not([hidden])')?.textContent).toBe(
			'Unknown state "Hovered"',
		)
	})
})

describe('tainted previews', () => {
	it('replaces the preview at once when a run reports it tainted', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		canvas.taintRuns = true
		const tainted = frame()
		await expect(ctx.runState(ID, 'Pressed')).resolves.toMatchObject({ ok: false, tainted: true })
		expect(frame()).not.toBe(tainted)
		expect(ctx.interaction).toMatchObject({ running: false, error: 'Timed out after 15000ms' })
	})

	it('replaces the preview when an agent call reports it tainted', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		fromCanvas(win, {
			type: 'glimpse:ready',
			id: ID,
			framework: 'react',
			agent: true,
			props: {},
			requestId: null,
		})
		taintAgentCalls(win)
		const tainted = frame()
		expect(await ctx.callTool('act', { steps: [{ ref: 'Save', action: 'press' }] })).toMatchObject({
			ok: false,
			result: { error: 'Agent act timed out after 10000ms' },
		})
		expect(frame()).not.toBe(tainted)
		expect(ctx.tools.some(tool => tool.name === 'act')).toBe(false)
	})
})

describe('bounded, acknowledged preview requests', () => {
	it('rejects the run on a failed mount, re-enables Play, and shows the error', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		ctx.openDrawer('interactions')
		canvas.failMount = true
		await expect(ctx.runState(ID, 'Pressed')).rejects.toThrow('Chunk failed to load')
		expect(ctx.interaction).toMatchObject({ running: false, error: 'Chunk failed to load' })
		expect(playButton().disabled).toBe(false)
		expect(document.querySelector('.drawer .panel-error:not([hidden])')?.textContent).toBe(
			'Chunk failed to load',
		)
		canvas.failMount = false
		await expect(ctx.runState(ID, 'Pressed')).resolves.toMatchObject({ ok: true })
		expect(document.querySelector('.drawer .panel-error:not([hidden])')).toBeNull()
	})

	it('replaces a preview that never answers a run with a fresh iframe', async () => {
		const { ctx } = await open('docs/docs-button.html', undefined, { runTimeoutMs: 40 })
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		canvas.hangRuns = true
		const wedged = frame()
		await expect(ctx.runState(ID, 'Pressed')).rejects.toBeInstanceOf(BridgeTimeoutError)
		expect(frame()).not.toBe(wedged)
		expect(frame().getAttribute('loading')).toBe('eager')
		expect(must(ctx.specimens.get(ID)).iframe).toBe(frame())
		expect(ctx.interaction?.running).toBe(false)
	})

	it('replaces the iframe on a lazy switch and only accepts ready from the requested framework', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const stale = spyFrame()
		const original = frame()
		let opened = false
		const opening = ctx.openExample(ID, 'wc').then(result => {
			opened = true
			return result
		})
		await vi.waitFor(() => expect(frame()).not.toBe(original))
		expect(frame().getAttribute('src')).toBe(`../canvas.html#id=${ID}&fw=wc`)
		expect(original.isConnected).toBe(false)
		loaded(stale, 'react')
		await Promise.resolve()
		expect(opened).toBe(false)
		expect(sent().filter(m => m.type === 'glimpse:mount')).toEqual([])
		loaded(spyFrame(), 'wc')
		await expect(opening).resolves.toEqual({ example: ID, framework: 'wc', navigating: false })
		expect(location.hash).toBe(`#${ID}`)
	})

	it('rejects a superseded lazy switch instead of resolving it with a later framework', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const original = frame()
		const first = ctx.openExample(ID, 'wc')
		await vi.waitFor(() => expect(frame()).not.toBe(original))
		const wcFrame = frame()
		const second = ctx.openExample(ID, 'react')
		await vi.waitFor(() => expect(frame()).not.toBe(wcFrame))
		loaded(spyFrame(), 'react')
		await expect(first).rejects.toThrow(/Preview (closed|switch was superseded)/)
		await expect(second).resolves.toEqual({ example: ID, framework: 'react', navigating: false })
	})

	it('refuses a ready event for a different framework than requested', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const original = frame()
		const opening = ctx.openExample(ID, 'wc')
		await vi.waitFor(() => expect(frame()).not.toBe(original))
		loaded(spyFrame(), 'react')
		await expect(opening).rejects.toThrow(`The preview mounted ${ID} (react), not ${ID} (wc)`)
	})

	it('serializes concurrent replay calls on the same specimen without interleaving', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const { events, pendingRuns } = pauseRunCanvas(win)
		loaded(win)
		const first = ctx.runState(ID, 'Sequence', { single: true })
		const second = ctx.runState(ID, 'Sequence', { single: true })
		await vi.waitFor(() => expect(pendingRuns).toHaveLength(1))
		expect(events).toEqual(['mount', 'run:1'])
		must(pendingRuns.shift())()
		await first
		await vi.waitFor(() => expect(pendingRuns).toHaveLength(1))
		expect(events).toEqual(['mount', 'run:1', 'run:1'])
		must(pendingRuns.shift())()
		await second
		expect(ctx.interaction?.cursor).toBe(2)
	})

	it('resets the interaction step cursor to 0 after switching frameworks or remounting', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		await ctx.runState(ID, 'Sequence', { single: true })
		expect(ctx.interaction?.cursor).toBe(1)

		await specimen.setFramework('wc')
		win.postMessage.mockClear()
		await ctx.runState(ID, 'Sequence', { single: true })
		expect(ctx.interaction?.cursor).toBe(1)
		expect(sent().map(m => m.type)).toContain('glimpse:mount')

		await specimen.remount()
		win.postMessage.mockClear()
		await ctx.runState(ID, 'Sequence', { single: true })
		expect(ctx.interaction?.cursor).toBe(1)
		expect(sent().map(m => m.type)).toContain('glimpse:mount')
	})

	it('resolves props with acknowledged state and never remembers rejected edits', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		await expect(specimen.setProps({ label: 'Saved' }, { external: true })).resolves.toEqual({
			label: 'Saved',
			size: 'md',
			disabled: false,
		})
		await expect(specimen.setProps({ size: 'xl' })).rejects.toThrow('"size" must be')
		await expect(specimen.setProps({ onclick: 'x' })).rejects.toThrow('not a declared control')
		expect(canvas.props).toMatchObject({ label: 'Saved', size: 'md' })

		ctx.openDrawer('controls')
		const labelInput = () =>
			must(document.querySelector<HTMLInputElement>('.signature input.text-input'))
		expect(labelInput().value).toBe('Saved')
		await specimen.resetProps()
		expect(labelInput().value).toBe('Press me')

		win.postMessage.mockClear()
		loaded(win)
		expect(sent().filter(m => m.type === 'glimpse:set-props')).toEqual([])
	})
})

describe('drawer and preview presentation', () => {
	it('hides only captions at 440px, keeping both counts visible on icon-only tabs', async () => {
		const width = window.innerWidth
		const style = document.createElement('style')
		style.textContent = await readFile(path.join(SHELL_DIR, 'shell.css'), 'utf8')
		try {
			window.happyDOM.setInnerWidth(440)
			const { ctx } = await open('docs/docs-button.html', () =>
				Promise.resolve({
					schema: 1,
					base: 'main',
					head: 'feat',
					entries: [
						{
							example: ID,
							framework: 'react',
							environment: 'light-ltr',
							status: 'added',
							visual: { before: null, after: 'img/b.webp' },
						},
					],
				}),
			)
			document.head.append(style)
			const win = spyFrame()
			respondLikeCanvas(win)
			loaded(win)
			ctx.openDrawer('a11y')
			await ctx.loadDiff()
			await vi.waitFor(() => expect(ctx.a11y?.report?.violations).toHaveLength(1))
			const badges = document.querySelectorAll('.drawer-tab-badge')
			expect(badges).toHaveLength(2)
			for (const badge of badges) {
				const tab = must(badge.closest('button'))
				expect(getComputedStyle(must(tab.querySelector('.drawer-tab-label'))).display).toBe('none')
				expect(getComputedStyle(badge).display).toBe('inline-flex')
				expect(getComputedStyle(tab).minWidth).toBe('40px')
			}
		} finally {
			style.remove()
			window.happyDOM.setInnerWidth(width)
		}
	})

	it('clears stale A11y badge when props change off the A11y tab and skips cross-origin env broadcast before load', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		ctx.openDrawer('a11y')
		await vi.waitFor(() => expect(ctx.a11y?.report?.violations).toHaveLength(1))
		const a11yBadge = must(
			document.querySelector<HTMLElement>('ui-tabs-tab[value="a11y"] .drawer-tab-badge'),
		)
		expect(a11yBadge.hidden).toBe(false)

		ctx.openDrawer('controls')
		await must(ctx.specimens.get(ID)).resetProps()
		expect(ctx.a11y).toBeNull()
		expect(a11yBadge.hidden).toBe(true)

		// Cross-origin bridge skips broadcastEnv for frames that have not loaded yet
		const crossOrigin = 'http://127.0.0.1:4184'
		const bridge = createBridge(window, { previewOrigin: crossOrigin })
		const unloaded = document.createElement('iframe')
		const unloadedWin = fakeWindow(unloaded)
		Object.defineProperty(unloaded, 'contentWindow', { value: unloadedWin, configurable: true })
		bridge.attach(unloaded, ID)
		bridge.broadcastEnv(ctx.store.get().env)
		expect(unloadedWin.postMessage).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it('shows short drawer tab captions whose accessible names satisfy Label in Name and WebMCP last', async () => {
		await open('docs/docs-button.html')
		const tabs = [...document.querySelectorAll('.drawer-tablist button')]
		for (const tab of tabs) {
			const svg = must(tab.querySelector('svg'))
			expect(svg.getAttribute('viewBox')).toBe('0 0 16 16')
			expect(svg.getAttribute('aria-hidden')).toBe('true')
			expect(svg.childElementCount).toBeGreaterThan(0)
			expect(tab.querySelector('.drawer-tab-label')).not.toBeNull()
		}
		expect(tabs[2]?.querySelector('svg path[fill="currentColor"]')).not.toBeNull()
		expect(tabs[3]?.querySelector('svg circle[fill="currentColor"]')).not.toBeNull()
		expect(tabs.map(t => t.getAttribute('aria-label'))).toEqual([
			'Environment',
			'Controls',
			'States',
			'A11y (Accessibility)',
			'Diff',
			'WebMCP',
		])
		expect(tabs.map(t => t.textContent)).toEqual([
			'Env',
			'Controls',
			'States',
			'A11y',
			'Diff',
			'WebMCP',
		])
		expect(
			tabs.every(tab =>
				must(tab.getAttribute('aria-label'))
					.trim()
					.toLowerCase()
					.startsWith(tab.textContent.trim().toLowerCase()),
			),
		).toBe(true)
	})

	it('scopes Diff to the current component by default and lets users switch to All changes', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'unchanged' as const,
					visual: { before: null, after: null },
					behavior: { before: '', after: '' },
				},
				{
					example: 'docs-other--demo',
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed' as const,
					visual: { before: 'img/a.webp', after: 'img/b.webp' },
					behavior: { before: 'a', after: 'b' },
				},
			],
		}
		const { ctx } = await open('docs/docs-button.html', () => Promise.resolve(report))
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		expect(ctx.diff.scope).toBe('doc')
		expect(document.querySelector('.diff-counts [data-status="changed"] dd')?.textContent).toBe('0')
		expect(document.querySelector('.diff-empty h1')?.textContent).toBe('No changes in Button')
		expect(document.querySelector('.diff-show-all')).toBeNull()

		const scopeControl = must(
			document.querySelector<HTMLElement>('ui-segmented-control[aria-label="Diff scope"]'),
		)
		const allOption = must(
			[...scopeControl.querySelectorAll<HTMLElement>('[role="radio"]')].find(el =>
				el.textContent?.includes('All'),
			),
		)
		allOption.click()
		expect(ctx.diff.scope).toBe('all')
		expect(document.querySelector('.diff-counts [data-status="changed"] dd')?.textContent).toBe('1')
		expect(document.querySelector('.diff-item-title')?.textContent).toBe('docs-other--demo')
	})

	it('offers a copyable MCP config and site-specific setup prompt without native WebMCP', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const copied = captureClipboard()
		ctx.openDrawer('webmcp')
		const config = element('pre.mcp-config')
		const setup = must(config.closest('details'))
		expect(setup.open).toBe(true)
		expect(setup.querySelector('summary')?.textContent).toBe('Connect to your agent')
		const buttons = [...setup.querySelectorAll('button')]
		must(buttons.find(button => button.textContent === 'Copy MCP config')).click()
		expect(copied[0]).toBe(config.textContent)
		expect(JSON.parse(must(copied[0]))).toEqual({
			mcpServers: {
				'chrome-devtools': {
					command: 'npx',
					args: [
						'-y',
						'chrome-devtools-mcp@latest',
						'--category-experimental-webmcp',
						'--chrome-arg=--enable-features=WebMCP',
						'--no-usage-statistics',
						'--no-performance-crux',
					],
				},
			},
		})
		must(buttons.find(button => button.textContent === 'Copy setup prompt')).click()
		const prompt = must(copied[1])
		expect(prompt).toContain(ctx.data.title)
		expect(prompt).toContain(new URL(ctx.url('index.html'), location.href).href)
		expect(prompt).toContain(must(copied[0]))
		expect(prompt).toContain('glimpse_list_components()')
		expect(prompt).toContain('window.$glimpse.call')
	})

	it('shares the WebMCP prompt between the palette and drawer as the active example changes', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const copied = captureClipboard()
		ctx.openDrawer('webmcp')
		const prompt = must(document.querySelector<HTMLElement>('.prompt-text'))
		expect(prompt.closest('details')?.open).toBe(false)
		runCommand(ctx, 'agent:prompt-webmcp')
		expect(copied.at(-1)).toBe(prompt.textContent)
		expect(prompt.textContent).toContain('await window.$glimpse.call(tool, args)')
		expect(prompt.textContent).toContain('window.$glimpse.tools')
		expect(prompt.textContent).toContain(
			'glimpse_set_controls({ example, props, env, state, audit: true, includeHtml: true })',
		)
		expect(prompt.textContent).not.toContain('snapshot()')
		expect(prompt.textContent).not.toContain('function Basic')

		ctx.setActive(FLUID)
		expect(prompt.textContent).toContain(FLUID)
		expect(prompt.textContent).not.toContain(ID)
	})

	it('copies immediately while the Markdown mirror loads, then reuses the published file verbatim', async () => {
		const published = await readFile(path.join(site, 'docs/docs-button.md'), 'utf8')
		const pending = Promise.withResolvers<string>()
		const fetchText = vi.fn<NonNullable<AppOptions['fetchText']>>(() => pending.promise)
		const mount = document.createElement('div')
		mount.innerHTML = '<article id="glimpse-doc"><p>Local fallback</p></article>'
		document.body.replaceChildren(mount)
		app = createApp({
			page: { doc: 'docs-button', root: '/guide/', dataVersion: 'test' },
			data,
			storage: null,
			mount,
			fetchText,
		})
		const copied = captureClipboard()
		const copy = must(mount.querySelector<HTMLButtonElement>('.agent-btn.primary'))
		const rawLink = must(mount.querySelector<HTMLAnchorElement>('[data-doc-raw]'))
		expect(rawLink.getAttribute('href')).toBe('/guide/docs/docs-button.md')
		expect(fetchText).toHaveBeenCalledWith('/guide/docs/docs-button.md')
		copy.click()
		expect(copied.at(-1)).toContain('Local fallback')
		await new Promise<void>(resolve => {
			setTimeout(resolve, 0)
		})
		expect(mount.querySelector('.agent-rail [role="status"]')?.textContent).toBe(
			'Copied fallback Markdown (raw .md still loading)',
		)
		pending.resolve(published)
		await pending.promise
		copy.click()
		runCommand(app.ctx, 'agent:copy-page')
		expect(copied.slice(1)).toEqual([published, published])
		expect(fetchText).toHaveBeenCalledTimes(1)
	})

	it('retries failed Markdown mirror prefetch, keeps fallback canonical, and uses published Markdown in example-less prompts', async () => {
		const published = '# Guide\n\n| Col | Val |\n| --- | --- |\n| A | B |\n'
		const responses: Array<() => Promise<string>> = [
			() => Promise.reject(new Error('transient offline')),
			() => Promise.resolve(published),
		]
		const fetchText = vi.fn<NonNullable<AppOptions['fetchText']>>(() => must(responses.shift())())
		const doclessData = structuredClone(data)
		const guideDoc = must(doclessData.docs.find(d => d.id === 'docs-button'))
		guideDoc.examples = []
		const mount = document.createElement('div')
		mount.innerHTML = '<article id="glimpse-doc"><p>Scraped prose</p></article>'
		document.body.replaceChildren(mount)
		app = createApp({
			page: { doc: 'docs-button', root: '/guide/', dataVersion: 'test' },
			data: doclessData,
			storage: null,
			mount,
			fetchText,
		})
		// Wait for initial failed prefetch to settle
		await new Promise<void>(resolve => {
			setTimeout(resolve, 0)
		})
		const copied = captureClipboard()
		const copy = must(mount.querySelector<HTMLButtonElement>('.agent-btn.primary'))
		copy.click()
		expect(copied.at(-1)).toContain('Scraped prose')
		await new Promise<void>(resolve => {
			setTimeout(resolve, 0)
		})
		expect(fetchText).toHaveBeenCalledTimes(2)
		expect(copy.textContent).toBe('Copied · Page')
		copy.click()
		expect(copied.at(-1)).toBe(published)
		// Prompts on example-less docs use canonical published Markdown (preserving tables)
		runCommand(app.ctx, 'agent:prompt-use-app')
		expect(copied.at(-1)).toContain('| Col | Val |')
	})

	it('scopes remix and audit to the live framework while keeping selected source and current props distinct', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		await specimen.setProps({ label: 'Confirm' })
		await specimen.setFramework('vue')
		const copied = captureClipboard()
		runCommand(ctx, 'agent:prompt-use-app')
		const useApp = must(copied.at(-1))
		expect(useApp).toContain('Selected source: Vue (source only)')
		expect(useApp).toContain('<template><button>{{ label }}</button></template>')
		expect(useApp).toMatch(/Live props \(React only\):\n- `label`.*current: "Confirm"/)
		runCommand(ctx, 'agent:prompt-remix')
		const remix = must(copied.at(-1))
		expect(remix).toContain(`glimpse_open_example({"example":"${ID}","framework":"react"})`)
		expect(remix).toContain(
			'glimpse_edit_example({ example, framework, css, audit: true, includeHtml: true })',
		)
		expect(remix).toContain('glimpse_get_prompt')
		runCommand(ctx, 'agent:prompt-a11y')
		const audit = must(copied.at(-1))
		expect(audit).toContain(`glimpse_audit_a11y({"example":"${ID}","framework":"react"})`)
		expect(audit).toContain('glimpse_inspect_ax')
	})

	it('targets the real doc for specs', async () => {
		const { ctx } = await open('docs/docs-button.html')
		await must(window.$glimpse).source(ID)
		const copied = captureClipboard()
		runCommand(ctx, 'agent:prompt-tests')
		const tests = must(copied.at(-1))
		expect(tests).toContain('`glimpse-spec` fence in `docs/button.glimpse.md` with `from:`')
	})

	it.each([
		{ examples: [], context: 'Usage notes', extraActions: [] as string[] },
		{ examples: [ID], context: 'Selected source: Vue', extraActions: ['copy-example'] },
	])(
		'omits live actions but retains $context when no preview exists',
		({ examples, context, extraActions }) => {
			const basic = must(data.examples[ID])
			const vue = must(basic.variants.find(variant => variant.framework === 'vue'))
			const copied = captureClipboard()
			const mount = document.createElement('div')
			const placeholders = examples.map(id => `<div data-glimpse-example="${id}"></div>`).join('')
			mount.innerHTML = `<article id="glimpse-doc"><p>Usage notes</p>${placeholders}</article>`
			document.body.replaceChildren(mount)
			const doc = { ...must(data.docs[0]), examples }
			app = createApp({
				page: { doc: doc.id, root: '../', dataVersion: 'test' },
				data: {
					...data,
					docs: [doc],
					examples: {
						[ID]: { ...basic, primary: null, variants: [{ ...vue, source: '<template/>' }] },
					},
				},
				storage: null,
				mount,
			})
			expect(mount.querySelector('[aria-label="Copy prompt: Inspect via WebMCP"]')).toBeNull()
			expect(app.ctx.agentActions().map(action => action.id)).toEqual([
				'prompt-use-app',
				'copy-page',
				'prompt-remix',
				'prompt-a11y',
				'prompt-tests',
				...extraActions,
				'open-doc-markdown',
			])
			for (const command of ['prompt-remix', 'prompt-a11y']) {
				runCommand(app.ctx, `agent:${command}`)
				expect(copied.at(-1)).toContain(context)
				expect(copied.at(-1)).not.toMatch(/glimpse_(edit_example|audit_a11y|open_example)/)
			}
		},
	)

	it('resizes previews with the grabber, drops the agent rail when space runs out, and resets on double-click or viewport change', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const stage = must(document.querySelector<HTMLElement>('.stage'))
		Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1200 })
		const docLayout = must(document.querySelector<HTMLElement>('.doc-layout'))
		const specimenStage = must(document.querySelector<HTMLElement>(`#${ID} .specimen-stage`))
		const grabber = must(document.querySelector<HTMLElement>(`#${ID} .specimen-grabber`))
		const badge = must(document.querySelector<HTMLElement>(`#${ID} .specimen-width`))

		grabber.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }),
		)
		expect(specimenStage.hasAttribute('data-resized')).toBe(true)
		expect(badge.hidden).toBe(false)
		expect(badge.textContent).toBe('940px')
		expect(docLayout.style.getPropertyValue('--glimpse-doc-w')).toBe('940px')
		expect(docLayout.dataset['aside']).toBe('dropped')

		grabber.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
		expect(specimenStage.hasAttribute('data-resized')).toBe(false)
		expect(badge.hidden).toBe(true)
		expect(docLayout.dataset['aside']).toBe('visible')

		ctx.openDrawer('controls')
		Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1000 })
		ctx.setPreviewWidth(ID, 600)
		expect(docLayout.dataset['aside']).toBe('visible')
		ctx.setPreviewWidth(ID, null)

		expect(frame().style.colorScheme).toBe('light')
		ctx.store.set({ env: { ...ctx.store.get().env, theme: 'dark' } })
		expect(frame().style.colorScheme).toBe('dark')

		grabber.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
		expect(specimenStage.hasAttribute('data-resized')).toBe(true)
		sendKey('Escape', grabber)
		expect(specimenStage.hasAttribute('data-resized')).toBe(false)
		expect(ctx.store.get().drawer).toBe('controls')
		sendKey('ArrowLeft', grabber)
		expect(specimenStage.hasAttribute('data-resized')).toBe(true)
		ctx.store.set({ viewport: 'mobile' })
		expect(specimenStage.hasAttribute('data-resized')).toBe(false)
	})

	it('renders control rows as "name =" without repeating union literals beside the control', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('controls')
		const rows = [...document.querySelectorAll('.signature-row .signature-name')]
		expect(rows.map(r => r.textContent)).toEqual(['label=', 'size=', 'disabled='])
		expect(document.querySelector('.signature')?.textContent).not.toContain("'sm' | 'md'")
		expect(rows[1]?.getAttribute('title')).toBe("size: 'sm' | 'md' | 'lg'")
	})

	it('requests fit mode for auto-height previews but not for fixed heights or standalone canvas URLs', async () => {
		await open('docs/docs-button.html')
		const fluid = must(document.querySelector<HTMLIFrameElement>(`#${FLUID} iframe`))
		expect(fluid.getAttribute('data-glimpse-lazy-src')).toBe(
			`../canvas.html#id=${FLUID}&fw=react&fit=1`,
		)
		expect(fluid.hasAttribute('data-fit')).toBe(true)
		expect(frame().hasAttribute('data-fit')).toBe(false)
		expect(app?.ctx.specimens.get(FLUID)?.canvasUrl()).toBe(`../canvas.html?id=${FLUID}&fw=react`)
	})
})

const element = (selector: string) => must(document.querySelector<HTMLElement>(selector))
const click = (selector: string) => element(selector).click()
const enter = (id = ID) => click('#' + id + ' .specimen-focus')
const tabs = () =>
	[...document.querySelectorAll('.drawer-tablist ui-tabs-tab')].map(el => el.getAttribute('value'))
const toggleWorkbench = () =>
	document.body.dispatchEvent(
		new KeyboardEvent('keydown', {
			key: 'j',
			code: 'KeyJ',
			bubbles: true,
			cancelable: true,
			...modKeyFlags(),
		}),
	)
const removesFrame = (record: MutationRecord) =>
	record.target === frame() || [...record.removedNodes].some(n => n.contains(frame()))

function mockTransition(update: () => void) {
	const { promise: finished, resolve: finish } = Promise.withResolvers<void>()
	return {
		update,
		ready: Promise.resolve(),
		finished,
		finish,
		skipTransition: vi.fn<() => void>(),
	}
}

function mockFocusTransitions() {
	const original = Object.getOwnPropertyDescriptor(document, 'startViewTransition')
	let current: ReturnType<typeof mockTransition> | undefined
	const start = vi.fn<typeof mockTransition>(update => {
		current = mockTransition(update)
		return current
	})
	Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
	onTestFinished(() => {
		if (original) Object.defineProperty(document, 'startViewTransition', original)
		else Reflect.deleteProperty(document, 'startViewTransition')
	})
	return { start, latest: () => must(current) }
}

function focusSnapshots(kind?: string, id?: string) {
	expect(document.documentElement.dataset['glimpseVt']).toBe(kind)
	// Happy DOM caches descendant selector matches across changes to root attributes.
	const shell = element('.app').cloneNode(true)
	if (!(shell instanceof HTMLElement)) throw new Error('Missing shell')
	for (const iframe of shell.querySelectorAll('iframe')) iframe.remove()
	document.body.append(shell)
	try {
		const names = new Map<string, Element>()
		for (const el of shell.querySelectorAll(
			'.app > *, .doc-layout > *, .focus-ruler, .focus-title, .specimen-resizable',
		)) {
			const name = getComputedStyle(el).getPropertyValue('view-transition-name')
			if (!name.startsWith('glimpse-')) continue
			expect(names.has(name)).toBe(false)
			names.set(name, el)
		}
		expect(names.get('glimpse-focus-specimen')?.closest('.specimen')?.id).toBe(id)
		expect([...names.keys()].some(name => name.startsWith('glimpse-focus-'))).toBe(!!kind)
		return names
	} finally {
		shell.remove()
	}
}

describe('Focus mode', () => {
	it('moves one frame between unique Docs and Focus snapshots and scrolls before exit capture', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const style = document.createElement('style')
		style.textContent = await readFile(path.join(site, 'shell/shell.css'), 'utf8')
		document.head.append(style)
		onTestFinished(() => style.remove())
		const { start, latest } = mockFocusTransitions()
		ctx.openDrawer('controls')
		focusSnapshots()
		enter(FLUID)
		expect(start).toHaveBeenCalledOnce()
		expect(focusSnapshots('enter-focus', FLUID).has('glimpse-doc-main')).toBe(true)
		expect(element('.app').dataset['mode']).toBe('docs')
		latest().update()
		expect(element('.app').dataset['mode']).toBe('focus')
		const focus = focusSnapshots('enter-focus', FLUID)
		expect(focus.has('glimpse-doc-main')).toBe(false)
		expect(focus.get('glimpse-focus-bar')?.matches('.focus-bar')).toBe(true)
		expect(focus.get('glimpse-focus-ruler')?.matches('.focus-ruler')).toBe(true)
		expect(focus.get('glimpse-focus-drawer')?.matches('.drawer')).toBe(true)
		latest().finish()
		await latest().finished
		focusSnapshots()

		click('[aria-label="Next specimen"]')
		expect(
			focusSnapshots('step-next', FLUID).get('glimpse-focus-title')?.matches('.focus-title'),
		).toBe(true)
		latest().update()
		focusSnapshots('step-next', ID)
		latest().finish()
		await latest().finished
		focusSnapshots()

		sendKey('[')
		focusSnapshots('step-prev', ID)
		latest().update()
		focusSnapshots('step-prev', FLUID)
		latest().finish()
		await latest().finished
		focusSnapshots()

		const scroll = vi.spyOn(element('#' + FLUID), 'scrollIntoView')
		click('.focus-docs')
		expect(start).toHaveBeenCalledTimes(4)
		focusSnapshots('exit-focus', FLUID)
		expect(scroll).not.toHaveBeenCalled()
		latest().update()
		expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' })
		expect(element('.app').dataset['mode']).toBe('docs')
		focusSnapshots('exit-focus', FLUID)
		latest().finish()
		await latest().finished
		focusSnapshots()
	})

	it('settles rapid steps and ignores stale callbacks after re-entry or disposal', async () => {
		const shell = await open('docs/docs-button.html')
		const { latest } = mockFocusTransitions()
		const root = document.documentElement
		enter()
		const first = latest()
		first.update()
		sendKey(']')
		const step = latest()
		expect(first.skipTransition).toHaveBeenCalledOnce()
		sendKey(']')
		expect(step.skipTransition).toHaveBeenCalledOnce()
		expect(shell.ctx.store.get().active).toBe(FLUID)
		latest().update()
		step.update()
		expect(shell.ctx.store.get().active).toBe(ID)
		click('.focus-docs')
		const exit = latest()
		exit.update()
		enter(FLUID)
		expect(exit.skipTransition).toHaveBeenCalledOnce()
		first.finish()
		step.finish()
		exit.finish()
		await exit.finished
		expect(root.dataset['glimpseVt']).toBe('enter-focus')
		const pending = latest()
		shell.dispose()
		expect(pending.skipTransition).toHaveBeenCalledOnce()
		expect(root.dataset['glimpseVt']).toBeUndefined()
		pending.update()
		pending.finish()
		await pending.finished
		expect(element('.app').dataset['mode']).toBe('docs')
		expect(root.dataset['glimpseVt']).toBeUndefined()
	})

	it('releases Focus snapshots before page swaps and scoped stage transitions', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const { latest } = mockFocusTransitions()
		const root = document.documentElement
		enter()
		const entry = latest()
		window.dispatchEvent(new Event('pageswap'))
		expect(entry.skipTransition).toHaveBeenCalledOnce()
		entry.update()
		expect(ctx.store.get().focus).toBeFalsy()
		expect(root.dataset['glimpseVt']).toBeUndefined()

		enter()
		latest().update()
		click('.focus-docs')
		const exit = latest()
		exit.update()
		const stageTransition = vi.fn<() => void>()
		Object.assign(element('.stage'), { startViewTransition: stageTransition })
		ctx.openDrawer('diff')
		expect(stageTransition).toHaveBeenCalledOnce()
		expect(exit.skipTransition).toHaveBeenCalledOnce()
		expect(root.dataset['glimpseVt']).toBeUndefined()
	})

	it('enters, steps and exits synchronously for either reduced motion preference', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const { start } = mockFocusTransitions()
		const { device } = window.happyDOM.settings
		const original = device.prefersReducedMotion
		onTestFinished(() => {
			device.prefersReducedMotion = original
		})
		const exercise = () => {
			enter()
			expect(element('.app').dataset['mode']).toBe('focus')
			sendKey(']')
			expect(ctx.store.get().active).toBe(FLUID)
			click('[aria-label="Previous specimen"]')
			expect(ctx.store.get().active).toBe(ID)
			click('.focus-docs')
			expect(element('.app').dataset['mode']).toBe('docs')
			expect(document.documentElement.dataset['glimpseVt']).toBeUndefined()
			expect(start).not.toHaveBeenCalled()
		}
		device.prefersReducedMotion = 'reduce'
		exercise()
		device.prefersReducedMotion = 'no-preference'
		ctx.store.set({ env: { ...ctx.store.get().env, reduceMotion: true } })
		exercise()
	})

	it('keeps the pager width fixed and ellipsizes before the title ending', async () => {
		const title = 'Monthly shipments against plan'
		const catalogue = structuredClone(data)
		must(catalogue.examples[FLUID]).title = title
		const width = window.innerWidth
		const style = document.createElement('style')
		style.textContent = await readFile(path.join(site, 'shell/shell.css'), 'utf8')
		document.head.append(style)
		onTestFinished(() => {
			style.remove()
			window.happyDOM.setInnerWidth(width)
		})
		window.happyDOM.setInnerWidth(1400)
		await open('docs/docs-button.html', readSiteSourceJson, {}, catalogue)
		enter()
		expect(sendAlt('o', 'KeyO')).toBe(false)
		expect(sendAlt('ArrowDown')).toBe(true)
		expect(sendAlt('ArrowUp')).toBe(true)
		expect(getComputedStyle(element('.doc-aside')).display).toBe('none')
		expect(getComputedStyle(element('.doc-outline-inline')).display).toBe('none')
		const jump = element('.focus-jump')
		expect(jump.title).toBe('Basic')
		expect(getComputedStyle(jump).width).toBe('248px')
		click('[aria-label="Next specimen"]')
		expect(getComputedStyle(jump).width).toBe('248px')
		expect(jump.title).toBe(title)
		expect(jump.getAttribute('aria-label')).toContain(title)
		const name = element('.focus-title')
		expect(name.textContent).toBe(title)
		expect(name.lastChild?.textContent).toBe(title.slice(-8))
		expect(getComputedStyle(element('.focus-title > span')).textOverflow).toBe('ellipsis')
		for (const selector of ['.nav', '.dock', '.doc-aside'])
			expect(getComputedStyle(element(selector)).getPropertyValue('view-transition-name')).toBe(
				'none',
			)
	})
	it('keeps the modified count in the Controls layout when a switch returns to its default', async () => {
		await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		enter()
		await nextFrame()
		const toggle = element('.signature ui-switch[aria-label="disabled"]')
		const modified = element('.focus-modified')
		expect(modified.getAttribute('aria-hidden')).toBe('true')
		toggle.click()
		await vi.waitFor(() => expect(modified.textContent).toBe('1 modified'))
		expect(modified.getAttribute('aria-hidden')).toBe('false')
		toggle.click()
		await vi.waitFor(() => expect(modified.getAttribute('aria-hidden')).toBe('true'))
		expect(modified.hidden).toBe(false)
		expect(element('.signature ui-switch[aria-label="disabled"]')).toBe(toggle)
	})
	it('keeps the live frame, controls and docs drawer across entry, history navigation and exit', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const before = frame()
		const parent = before.parentElement
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		await must(ctx.active()).setProps({ label: 'My button' })
		ctx.openDrawer('interactions')
		const generation = ctx.active()?.generation
		win.postMessage.mockClear()
		const observer = new MutationObserver(() => {})
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['src'],
		})
		enter()
		const url = new URL(location.href)
		expect(url.searchParams.get('focus')).toBe('1')
		expect(url.searchParams.get('fw')).toBe('react')
		expect(JSON.parse(must(url.searchParams.get('props')))).toEqual({ label: 'My button' })
		expect(url.hash).toBe('#' + ID)
		expect(element('.app').dataset['mode']).toBe('focus')
		expect(element('.app').dataset['dock']).toBe('bottom')
		expect(ctx.store.get().drawer).toBe('controls')
		expect(tabs()).toEqual(['controls', 'interactions', 'a11y', 'code', 'webmcp'])
		click('.focus-tools [aria-label="8px grid"]')
		const copied = captureClipboard()
		click('.focus-link')
		expect(copied[0]).toBe(location.href)
		expect(new URL(location.href).searchParams.get('grid')).toBe('1')
		const focusUrl = location.href
		click('.focus-docs')
		expect(element('.app').dataset['mode']).toBe('docs')
		expect(location.search).toBe('')
		expect(location.hash).toBe('#' + ID)
		expect(ctx.store.get().drawer).toBe('interactions')
		expect(tabs()).toEqual(['environment', 'controls', 'interactions', 'a11y', 'diff', 'webmcp'])
		const docsUrl = location.href
		for (const [href, mode] of [
			[focusUrl, 'focus'],
			[docsUrl, 'docs'],
		] as const) {
			history.replaceState(null, '', href)
			window.dispatchEvent(new PopStateEvent('popstate'))
			expect(element('.app').dataset['mode']).toBe(mode)
		}
		expect(frame()).toBe(before)
		expect(frame().parentElement).toBe(parent)
		expect(frame().contentWindow).toBe(win)
		expect(ctx.active()?.generation).toBe(generation)
		expect(ctx.active()?.props()['label']).toBe('My button')
		expect(sent().map(m => m.type)).toEqual(['glimpse:set-env'])
		expect(observer.takeRecords().some(removesFrame)).toBe(false)
		observer.disconnect()
	})
	it('recalculates Docs navigation when the viewport changes during Focus', async () => {
		const media = mockNarrowMedia(false)
		onTestFinished(() => media.restore())
		const { ctx } = await open('docs/docs-button.html')
		expect(ctx.store.get().nav).toBe(true)
		enter()
		media.setNarrow(true)
		click('.focus-docs')
		expect(ctx.store.get().nav).toBe(false)
		expect(element('.shell-backdrop').hidden).toBe(true)
		expect(element('.stage').hasAttribute('inert')).toBe(false)
		enter()
		media.setNarrow(false)
		click('.focus-docs')
		expect(ctx.store.get().nav).toBe(true)
	})
	it('keeps the workbench open and pager focused when navigating away from Diff', async () => {
		const { ctx } = await open(
			'docs/docs-button.html',
			makeDiffAndSourceFetch({
				schema: 1,
				base: 'main',
				head: 'feat',
				entries: [
					{
						example: ID,
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed',
						visual: null,
						behavior: { before: 'button "A"', after: 'button "B"' },
					},
				],
			}),
		)
		enter()
		await ctx.loadDiff()
		ctx.openDrawer('diff')
		expect(ctx.store.get().stage).toBe('diff')
		const next = element('[aria-label="Next specimen"]')
		next.focus()
		next.click()
		expect(ctx.store.get()).toMatchObject({ stage: 'docs', drawer: 'controls', active: FLUID })
		expect(document.activeElement).toBe(next)

		ctx.openDrawer('diff')
		next.focus()
		sendKey('[', next)
		expect(ctx.store.get()).toMatchObject({ stage: 'docs', drawer: 'controls', active: ID })
		expect(document.activeElement).toBe(next)

		ctx.openDrawer('diff')
		element('.focus-jump').focus()
		click('.focus-jump')
		await Promise.resolve()
		const search = must(document.querySelector<HTMLInputElement>('.palette-search input'))
		search.value = 'Fluid'
		search.dispatchEvent(new Event('input', { bubbles: true }))
		await Promise.resolve()
		sendKey('Enter', search)
		await vi.waitFor(() =>
			expect(ctx.store.get()).toMatchObject({ stage: 'docs', drawer: 'controls', active: FLUID }),
		)
		expect(document.activeElement).toBe(element('.focus-jump'))
	})
	it('moves focus into the workbench when expanding in Focus mode and restores on collapse', async () => {
		const { ctx } = await open('docs/docs-button.html')
		// Open workbench in Docs first to confirm entering Focus clears the Docs opener
		specimenWorkbenchButton(ID).click()
		enter()
		const jump = element('.focus-jump')
		const collapse = element('.focus-collapse')
		expect(document.activeElement).toBe(jump)

		// Collapsing from inside the Focus panel falls back to .focus-collapse instead of a stale Docs opener
		drawerTabButton('controls').focus()
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(collapse)

		// Re-expanding from the focus bar via Mod+J focuses the workbench, and collapsing restores to jump
		jump.focus()
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBe('controls')
		expect(document.activeElement).toBe(drawerTabButton('controls'))

		// Collapsing via Mod+J from inside the workbench restores focus back to the focus bar opener
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(jump)

		// Expanding and collapsing via the collapse button returns focus to .focus-collapse
		collapse.focus()
		collapse.click()
		expect(ctx.store.get().drawer).toBe('controls')
		expect(document.activeElement).toBe(drawerTabButton('controls'))
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		expect(document.activeElement).toBe(collapse)

		// Clicking a tab while collapsed opens it without hijacking focus away from that tab
		const codeTab = drawerTabButton('code')
		codeTab.focus()
		codeTab.click()
		expect(ctx.store.get().drawer).toBe('code')
		expect(document.activeElement).toBe(codeTab)

		// Stepping specimens when the active tab disappears falls back without stealing focus from pager
		const interactionsTab = drawerTabButton('interactions')
		interactionsTab.focus()
		interactionsTab.click()
		expect(ctx.store.get().drawer).toBe('interactions')
		const next = element('[aria-label="Next specimen"]')
		next.focus()
		next.click()
		expect(ctx.store.get().active).toBe(FLUID)
		expect(ctx.store.get().drawer).toBe('controls')
		expect(document.activeElement).toBe(next)

		// Stepping via Alt+ArrowDown while focused on a removed tab rescues focus to the fallback tab
		const prev = element('[aria-label="Previous specimen"]')
		prev.click()
		expect(ctx.store.get().active).toBe(ID)
		const activeInteractionsTab = drawerTabButton('interactions')
		activeInteractionsTab.focus()
		activeInteractionsTab.click()
		expect(document.activeElement).toBe(activeInteractionsTab)
		activeInteractionsTab.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }),
		)
		expect(ctx.store.get().active).toBe(FLUID)
		expect(ctx.store.get().drawer).toBe('controls')
		expect(document.activeElement).toBe(drawerTabButton('controls'))
	})

	it('rescues Focus mode drawer focus when Alt+ArrowDown leaves Diff from a focused diff item', async () => {
		const { ctx } = await open(
			'docs/docs-button.html',
			makeDiffAndSourceFetch({
				schema: 1,
				base: 'main',
				head: 'feat',
				entries: [
					{
						example: ID,
						framework: 'react',
						environment: 'light-ltr',
						status: 'changed',
						visual: null,
						behavior: { before: 'button "A"', after: 'button "B"' },
					},
				],
			}),
		)
		enter()
		await ctx.loadDiff()
		runCommand(ctx, 'tab:diff')
		const diffItem = must(
			document.querySelector<HTMLButtonElement>('.diff-item[aria-current="true"]'),
		)
		expect(document.activeElement).toBe(diffItem)

		diffItem.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }),
		)
		expect(ctx.store.get()).toMatchObject({ stage: 'docs', drawer: 'controls', active: FLUID })
		expect(document.activeElement).toBe(drawerTabButton('controls'))
	})
	it('opens a shared specimen directly, pages with buttons and keys and searches specimens', async () => {
		history.replaceState(
			null,
			'',
			'?focus=1&fw=react&dir=rtl&props=' +
				encodeURIComponent(JSON.stringify({ label: 'Shared' })) +
				'#' +
				FLUID,
		)
		document.documentElement.dataset['glimpseFocus'] = '1'
		const catalogue = structuredClone(data)
		const peerDoc = structuredClone(must(catalogue.docs[0]))
		const peerExId = 'docs-badge--basic'
		catalogue.examples[peerExId] = {
			...structuredClone(must(catalogue.examples[ID])),
			id: peerExId,
		}
		catalogue.docs.push({
			...peerDoc,
			id: 'docs-badge',
			title: 'Badge',
			page: 'docs/docs-badge.html',
			examples: [peerExId],
		})
		const { ctx } = await open('docs/docs-button.html', undefined, {}, catalogue)
		expect(document.documentElement.dataset['glimpseFocus']).toBeUndefined()
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(ctx.active()?.propOverrides()).toEqual({ label: 'Shared' })
		expect(ctx.store.get().env.dir).toBe('rtl')
		expect(element('.app').dataset['mode']).toBe('focus')
		expect(tabs()).not.toContain('interactions')
		click('[aria-label="Previous specimen"]')
		expect(location.hash).toBe('#' + ID)
		expect(location.search).not.toContain('props=')
		click('[aria-label="Next specimen"]')
		expect(ctx.active()?.example.id).toBe(FLUID)
		sendKey('[')
		expect(ctx.active()?.example.id).toBe(ID)
		sendKey(']')
		expect(ctx.active()?.example.id).toBe(FLUID)
		ctx.store.set({ singleKeys: false })
		sendKey('[')
		expect(ctx.active()?.example.id).toBe(FLUID)
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }),
		)
		expect(ctx.active()?.example.id).toBe(ID)
		const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
		try {
			document.body.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: '‘',
					code: 'BracketRight',
					altKey: true,
					bubbles: true,
				}),
			)
			expect(assign).toHaveBeenCalledWith(
				expect.stringContaining('docs/docs-badge.html?dir=rtl&focus=1&fw=react#docs-badge--basic'),
			)
		} finally {
			assign.mockRestore()
		}
		click('.focus-jump')
		await Promise.resolve()
		const search = must(document.querySelector<HTMLInputElement>('.palette-search input'))
		expect(document.activeElement).toBe(search)
		search.value = 'fluid'
		search.dispatchEvent(new Event('input', { bubbles: true }))
		await Promise.resolve()
		sendKey('Enter', search)
		await vi.waitFor(() => expect(ctx.active()?.example.id).toBe(FLUID))
		expect(element('ui-dialog-content').hidden).toBe(true)
		click('.focus-jump')
		await Promise.resolve()
		sendKey('Escape', search)
		await Promise.resolve()
		expect(element('.app').dataset['mode']).toBe('focus')
		expect(element('ui-dialog-content').hidden).toBe(true)
	})
	it('clamps both frame edges, resets a manual width and runs workbench tools without claiming an agent change', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		enter()
		const left = element('#' + ID + ' .focus-left')
		const right = element('#' + ID + ' .specimen-grabber:not(.focus-left)')
		for (let i = 0; i < 26; i++) sendKey('ArrowRight', left)
		expect(element('.focus-pixels').textContent).toBe('320 px · reflow min')
		sendKey('ArrowRight', right)
		expect(element('.focus-pixels').textContent).toBe('344 px')
		click('.focus-presets [title="Mobile"]')
		expect(ctx.store.get().viewport).toBe('mobile')
		expect(element('#' + ID + ' .specimen-stage').hasAttribute('data-resized')).toBe(false)
		ctx.openDrawer('webmcp')
		click('[data-tool-name="glimpse_set_controls"]')
		const args = must(document.querySelector<HTMLTextAreaElement>('.focus-runner textarea'))
		args.value = JSON.stringify({ example: ID, props: { label: 'Manual' } })
		click('.focus-runner button')
		await nextFrame()
		expect(ctx.calls[0]).toMatchObject({
			tool: 'glimpse_set_controls',
			source: 'workbench',
			ok: true,
		})
		expect(ctx.active()?.props()['label']).toBe('Manual')
		expect(element('.focus-remix').hidden).toBe(true)
		expect(JSON.parse(must(new URL(location.href).searchParams.get('props')))).toEqual({
			label: 'Manual',
		})
	})
	it('resizes and docks the shared workbench and loads Code and related files only on demand', async () => {
		const fetchJson = vi.fn<typeof readSiteSourceJson>(readSiteSourceJson)
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		enter()
		click('.focus-position')
		expect(element('.app').dataset['dock']).toBe('right')
		click('.focus-position')
		expect(element('.app').dataset['dock']).toBe('bottom')
		const split = element('.focus-split')
		sendKey('ArrowUp', split)
		expect(ctx.store.get().focusHeight).toBe(264)
		for (let i = 0; i < 10; i++) sendKey('ArrowDown', split)
		expect(ctx.store.get().focusHeight).toBe(160)
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBeNull()
		toggleWorkbench()
		expect(ctx.store.get().drawer).toBe('controls')
		expect(fetchJson.mock.calls.filter(([url]) => url.includes('sources/'))).toHaveLength(0)
		await nextFrame()
		click('ui-tabs-tab[value="code"] button')
		expect(ctx.store.get().drawer).toBe('code')
		await must(ctx.active()).ensureSource()
		const files = must(document.querySelector<HTMLSelectElement>('.focus-source select'))
		expect([...files.options].map(o => o.value)).toEqual([
			'docs/examples/Basic.tsx',
			'docs/examples/button.css',
			'docs/examples/tokens.css',
		])
		files.selectedIndex = 1
		files.dispatchEvent(new Event('change'))
		const copied = captureClipboard()
		click('[aria-label="Copy source"]')
		expect(copied[0]).toBe(BUTTON_PROJECT['docs/examples/button.css'])
		const copy = element('.focus-bar [aria-label="Copy for agent"]')
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		onTestFinished(() => {
			vi.useRealTimers()
		})
		copy.click()
		await vi.advanceTimersByTimeAsync(0)
		expect(copy.dataset['copied']).toBe('true')
		expect(copy.textContent).toBe('Copy for agent')
		expect(element('.focus-bar [role="status"]').textContent).toBe('Copied to clipboard')
		await vi.advanceTimersByTimeAsync(1400)
		expect(copy.dataset['copied']).toBeUndefined()
		expect(copy.textContent).toBe('Copy for agent')
		expect(copied[1]).toContain('## Related files')
		expect(copied[1]).toContain('docs/examples/tokens.css')
		expect(fetchJson.mock.calls.filter(([url]) => url.includes('sources/'))).toHaveLength(1)
	})
	it('identifies only agent changes and restores pre-agent controls and edits through the bridge', async () => {
		const { ctx } = await openDev('docs/docs-button.html', { postJson: makeDevToolsPostJson() })
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		enter()
		const pill = element('.focus-remix')
		const api = must(window.$glimpse)
		await ctx.callTool('glimpse_set_controls', { example: ID, props: { label: 'Manual' } })
		expect(pill.hidden).toBe(true)
		await api.call('glimpse_set_controls', { example: ID, props: { label: 'Agent' } })
		expect(pill.hidden).toBe(false)
		expect(canvas.props['label']).toBe('Agent')
		await api.call('glimpse_set_controls', { example: ID, props: { label: 'Agent again' } })
		expect(canvas.props['label']).toBe('Agent again')
		element('.focus-remix button:last-of-type').focus()
		click('.focus-remix button:last-of-type')
		await nextFrame()
		expect(document.activeElement).toBe(element('.stage'))
		expect(canvas.props['label']).toBe('Manual')
		expect(pill.hidden).toBe(true)
		await api.call('glimpse_set_controls', { example: ID, props: { label: 'Keep this' } })
		element('.focus-remix button:first-of-type').focus()
		click('.focus-remix button:first-of-type')
		expect(pill.hidden).toBe(true)
		expect(document.activeElement).toBe(element('.stage'))
		expect(canvas.props['label']).toBe('Keep this')
		await api.call('glimpse_set_controls', { example: ID, props: { label: 'Different' } })
		await api.call('glimpse_set_controls', { example: ID, props: { label: 'Keep this' } })
		expect(pill.hidden).toBe(true)
		await api.call('glimpse_edit_example', { example: ID, css: 'button{color:red}' })
		expect(pill.hidden).toBe(false)
		expect(tabs()).toContain('diff')
		expect(ctx.active()?.ephemeral()?.css).toBe('button{color:red}')
		element('.focus-remix button:last-of-type').focus()
		click('.focus-remix button:last-of-type')
		await nextFrame()
		expect(document.activeElement).toBe(element('.stage'))
		expect(pill.hidden).toBe(true)
		expect(ctx.active()?.ephemeral()).toBeNull()
		expect(canvas.props['label']).toBe('Keep this')
	})
	it('unifies the focus search bar with mod+k, pins specimens first in search, and keeps a11y feedback', async () => {
		const { ctx } = await open('docs/docs-button.html')
		enter()
		const shell = element('.app')
		const palette = element('ui-dialog.palette')
		expect(palette.parentElement).toBe(shell)
		expect(palette.closest('.dock')).toBeNull()
		expect(document.querySelector('.focus-palette')).toBeNull()
		const jump = element('.focus-jump')
		expect(jump.getAttribute('aria-keyshortcuts')).toBe(ariaKeyshortcuts('mod+k'))
		const descId = must(jump.getAttribute('aria-describedby'))
		expect(element('#' + descId).textContent).toContain('first in search')

		const pin = element('.focus-pin')
		expect(pin.getAttribute('aria-pressed')).toBe('false')
		pin.click()
		expect(pin.getAttribute('aria-pressed')).toBe('true')
		expect(jump.getAttribute('aria-label')).toContain('1 pinned first in search')
		expect(element('#' + descId).textContent).toContain('1 pinned item appears first in search')
		expect(element('.nav-status').textContent).toBe(
			`Pinned Button / Basic to ${formatShortcut('alt+1')}`,
		)

		click('[aria-label="Next specimen"]')
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(pin.getAttribute('aria-pressed')).toBe('false')

		const mod = ariaKeyshortcuts('mod')
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'k',
				code: 'KeyK',
				metaKey: mod === 'Meta',
				ctrlKey: mod === 'Control',
				bubbles: true,
				cancelable: true,
			}),
		)
		await Promise.resolve()
		const content = element('ui-dialog-content')
		expect(content.hidden).toBe(false)
		const input = must(document.querySelector<HTMLInputElement>('.palette-search input'))
		expect(document.activeElement).toBe(input)

		const commands = buildCommands(ctx)
		expect(commands[0]).toMatchObject({ value: 'pin:1', group: 'Pinned', label: 'Button / Basic' })
		const groups = [...new Set(commands.map(c => c.group))]
		expect(groups.slice(0, 2)).toEqual(['Pinned', 'This page'])
		const workbenchCommands = commands.filter(c => c.group === 'Workbench').map(c => c.value)
		expect(workbenchCommands).not.toContain('tab:environment')
		expect(workbenchCommands).toContain('tab:controls')
		expect(workbenchCommands).toContain('workbench')

		sendKey('Enter', input)
		await vi.waitFor(() => expect(ctx.active()?.example.id).toBe(ID))
		expect(content.hidden).toBe(true)
	})
	it('reveals modifier key hints and keeps Option overlay visible across alt+[ / alt+] stepping', async () => {
		await open('docs/docs-button.html')
		enter()
		const shell = element('.app')
		const hints = element('.nav-hints')
		const status = element('.nav-status')
		expect(hints.parentElement).toBe(shell)
		expect(hints.closest('.nav')).toBeNull()
		expect(status.parentElement).toBe(shell)
		expect(status.classList.contains('sr-only')).toBe(true)
		expect(status.closest('.nav')).toBeNull()

		expect(element('.focus-docs .key-hint[data-keys="mod"]').textContent).toBe(
			formatShortcut('mod+shift+f'),
		)
		expect(element('.focus-jump .kbd').textContent).toBe(formatShortcut('mod+k'))
		expect(element('.focus-collapse .key-hint[data-keys="mod"]').textContent).toBe(
			formatShortcut('mod+j'),
		)
		expect(element('.focus-pin .key-hint[data-keys="alt"]').textContent).toBe(
			formatShortcut('alt+p'),
		)
		expect(element('[aria-label="Previous specimen"] .key-hint[data-keys="alt"]').textContent).toBe(
			formatShortcut('alt+arrowup'),
		)
		expect(element('[aria-label="Next specimen"] .key-hint[data-keys="alt"]').textContent).toBe(
			formatShortcut('alt+arrowdown'),
		)
		expect(hints.textContent).toContain('Previous / next doc')
		expect(hints.textContent).toContain('Previous / next specimen')
		expect(hints.textContent).toContain('Pin / unpin specimen')

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const mod = ariaKeyshortcuts('mod')
		window.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: mod,
				metaKey: mod === 'Meta',
				ctrlKey: mod === 'Control',
				bubbles: true,
			}),
		)
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(shell.dataset['keys']).toBe('mod')
		window.dispatchEvent(new KeyboardEvent('keyup', { key: mod }))
		expect(shell.dataset['keys']).toBeUndefined()

		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }))
		vi.advanceTimersByTime(KEY_HINT_DELAY_MS)
		expect(shell.dataset['keys']).toBe('alt')
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }),
		)
		window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', altKey: true }))
		expect(shell.dataset['keys']).toBe('alt')
		window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }))
		expect(shell.dataset['keys']).toBeUndefined()

		click('.focus-docs')
		expect(hints.textContent).toContain('Previous / next doc')
		expect(hints.textContent).toContain('Pin / unpin doc')
	})
})

function openCharts() {
	const examples = structuredClone(data.examples)
	const basicExample = must(examples[ID])
	const fluidExample = must(examples[FLUID])
	for (const example of [basicExample, fluidExample]) {
		for (const variant of example.variants) variant.source = must(BUTTON_PROJECT[variant.file])
	}
	const mount = document.createElement('div')
	mount.id = 'glimpse-app'
	mount.innerHTML = `<article id="glimpse-doc"><h1>Charts</h1><h2 id="basic">Basic</h2><div data-glimpse-example="${ID}"></div><h2 id="fluid-temp">Fluid (temp)</h2><div data-glimpse-example="${FLUID}"></div></article>`
	document.body.replaceChildren(mount)

	const dedupData: ShellData = {
		...data,
		docs: [
			{
				id: 'charts',
				kind: 'component',
				skill: null,
				title: 'Charts',
				description: 'Chart components.',
				page: 'docs/charts.html',
				file: 'docs/charts.glimpse.md',
				package: '@acme/ui/charts',
				meta: [['package', '@acme/ui/charts']],
				headings: [
					{ depth: 2, id: 'basic', text: 'Basic' },
					{ depth: 2, id: 'fluid-temp', text: 'Fluid (temp)' },
				],
				examples: [ID, FLUID],
			},
		],
		examples: {
			[ID]: basicExample,
			[FLUID]: fluidExample,
		},
	}

	app = createApp({
		page: { doc: 'charts', root: '../', dataVersion: 'test' },
		data: dedupData,
		storage: null,
		mount,
		fetchText: () => Promise.reject(new Error('offline')),
	})
	return app
}

function setupChartScroll(gap = 45) {
	const { ctx } = openCharts()
	const stage = element('.stage')
	Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 1800 })
	Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 740 })
	vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(mockRect(50, 740))
	const place = (id: string, top: number, height: number) => {
		vi.spyOn(element('#' + id), 'getBoundingClientRect').mockImplementation(() =>
			mockRect(50 + top - stage.scrollTop, height),
		)
	}
	place('basic', 55, 32)
	place(ID, 140, 500)
	place('fluid-temp', 640 + gap, 32)
	place(FLUID, 725 + gap, 500)

	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	onTestFinished(() => {
		vi.useRealTimers()
	})
	const scroll = async (top: number) => {
		stage.scrollTop = top
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
	}
	const current = () => element('.doc-toc a[aria-current="location"]').getAttribute('href')
	return { ctx, scroll, current }
}

describe('catalogue and URL trust', () => {
	it('rejects catalogues whose ids could steer navigation, and malformed page descriptors', () => {
		expect(isShellData(data)).toBe(true)
		const doc = must(data.docs[0])
		const tamper = (patch: Record<string, unknown>) => ({ ...data, docs: [{ ...doc, ...patch }] })
		expect(isShellData(tamper({ id: '../../evil' }))).toBe(false)
		expect(isShellData(tamper({ group: [] }))).toBe(false)
		expect(isShellData(tamper({ package: 42 }))).toBe(false)
		expect(isShellData(tamper({ category: 12 }))).toBe(false)
		expect(isShellData(tamper({ tags: ['good', false] }))).toBe(false)
		expect(isShellData(tamper({ tags: 'text' }))).toBe(false)
		expect(isShellData(tamper({ examples: ['missing--example'] }))).toBe(false)
		expect(isShellData({ ...data, docs: [doc, doc] })).toBe(false)
		expect(decodePage({ doc: 'docs-button', root: '../', dataVersion: 'abc123' })).not.toBeNull()
		expect(decodePage({ doc: 'docs-button', root: '/acme/', dataVersion: 'abc123' })).not.toBeNull()
		for (const root of ['//evil.test/', 'https://evil.test/', 'javascript:', '..', '/a b/'])
			expect(decodePage({ doc: null, root, dataVersion: 'abc' })).toBeNull()
		expect(decodePage({ doc: 'a/b', root: '', dataVersion: 'abc' })).toBeNull()
	})

	it('derives navigation from doc ids, not from the catalogue page field', async () => {
		const tampered = {
			...data,
			docs: data.docs.map(d => ({ ...d, page: 'https://evil.test/' })),
		}
		await open('docs/docs-button.html', undefined, {}, tampered)
		expect(document.querySelector('.nav-doc')?.getAttribute('href')).toBe(
			'../docs/docs-button.html',
		)
		expect(document.querySelector('.rail-item[aria-label="Button"]')?.getAttribute('href')).toBe(
			'../docs/docs-button.html',
		)
		expect(document.querySelector('.nav-rail a')?.getAttribute('href')).toBe('../index.html')
	})

	it('survives malformed fragments and keeps the selected example in the URL', async () => {
		history.replaceState(null, '', '#%')
		const { ctx } = await open('docs/docs-button.html')
		expect(ctx.active()?.example.id).toBe(ID)
		history.replaceState(null, '', location.pathname)
		const workbench = must(
			[...document.querySelectorAll<HTMLButtonElement>(`#${ID} .specimen-actions button`)].find(
				b => b.textContent === 'Workbench',
			),
		)
		workbench.click()
		expect(location.hash).toBe(`#${ID}`)
		window.dispatchEvent(new HashChangeEvent('hashchange'))
		history.replaceState(null, '', '#%E0%A4%A')
		expect(() => window.dispatchEvent(new HashChangeEvent('hashchange'))).not.toThrow()
	})

	it('tracks section progress and locks the current heading while jumping', async () => {
		const mount = document.createElement('div')
		mount.id = 'glimpse-app'
		mount.innerHTML =
			'<article id="glimpse-doc"><h1>Guide</h1><h2 id="overview">Overview</h2><p>A</p><h2 id="api">API</h2><p>B</p><h3 id="events">Events</h3><p>C</p></article>'
		document.body.replaceChildren(mount)

		const guideData: ShellData = {
			...data,
			docs: [
				{
					id: 'guide',
					kind: 'component',
					skill: null,
					title: 'Guide',
					description: '',
					page: 'docs/guide.html',
					file: 'docs/guide.glimpse.md',
					meta: [],
					headings: [
						{ depth: 2, id: 'overview', text: 'Overview' },
						{ depth: 2, id: 'api', text: 'API' },
						{ depth: 3, id: 'events', text: 'Events' },
					],
					examples: [],
				},
			],
		}

		app = createApp({
			page: { doc: 'guide', root: '../', dataVersion: 'test' },
			data: guideData,
			storage: null,
			mount,
		})

		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const tocList = element('.doc-toc ol')
		const links = [...document.querySelectorAll<HTMLAnchorElement>('.doc-toc a')]
		const current = () => element('.doc-toc [aria-current="location"]').getAttribute('href')
		const [overviewLink, apiLink, eventsLink] = links
		const overviewH = must(document.getElementById('overview'))
		const apiH = must(document.getElementById('api'))
		const eventsH = must(document.getElementById('events'))

		let scrollTop = 0
		const scrollHeight = 2000
		const clientHeight = 600
		Object.defineProperty(stage, 'scrollTop', {
			configurable: true,
			get: () => scrollTop,
			set: (v: number) => {
				scrollTop = v
			},
		})
		Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: scrollHeight })
		Object.defineProperty(stage, 'clientHeight', { configurable: true, value: clientHeight })

		vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => mockRect(0, clientHeight))

		expect([...stage.querySelectorAll('.toc-num')].map(el => el.textContent)).toEqual(['01', '02'])
		expect(element('.toc-count').textContent).toBe('01 / 02')
		expect(tocList.dataset['indicator']).toBeUndefined()

		Object.defineProperty(tocList, 'scrollTop', { configurable: true, value: 10 })
		vi.spyOn(tocList, 'getBoundingClientRect').mockImplementation(() => mockRect(100, 200))
		vi.spyOn(must(must(overviewLink).parentElement), 'getBoundingClientRect').mockImplementation(
			() => mockRect(90, 28),
		)
		vi.spyOn(must(overviewLink), 'getBoundingClientRect').mockImplementation(() => mockRect(90, 28))
		vi.spyOn(must(must(apiLink).parentElement), 'getBoundingClientRect').mockImplementation(() =>
			mockRect(118, 31),
		)
		vi.spyOn(must(apiLink), 'getBoundingClientRect').mockImplementation(() => mockRect(121, 28))
		vi.spyOn(must(must(eventsLink).parentElement), 'getBoundingClientRect').mockImplementation(() =>
			mockRect(149, 24),
		)
		vi.spyOn(must(eventsLink), 'getBoundingClientRect').mockImplementation(() => mockRect(149, 24))

		const positions = { overview: 120, api: 700, events: 1800 }
		vi.spyOn(overviewH, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(positions.overview - scrollTop, 32),
		)
		vi.spyOn(apiH, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(positions.api - scrollTop, 32),
		)
		vi.spyOn(eventsH, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(positions.events - scrollTop, 32),
		)

		expect(must(overviewLink).getAttribute('aria-current')).toBe('location')

		scrollTop = 660
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(must(apiLink).getAttribute('aria-current')).toBe('location')
		expect(must(overviewLink).hasAttribute('aria-current')).toBe(false)
		expect(current()).toBe('#api')
		expect(tocList.dataset['indicator']).toBe('ready')
		expect(tocList.dataset['animated']).toBeUndefined()
		expect(tocList.dataset['step']).toBeUndefined()
		expect(tocList.style.getPropertyValue('--toc-bar-y')).toBe('28px')
		expect(tocList.style.getPropertyValue('--toc-bar-h')).toBe('55px')
		expect(tocList.style.getPropertyValue('--toc-dot-y')).toBe('40px')
		await nextFrame()
		await nextFrame()
		expect(tocList.dataset['animated']).toBe('true')

		scrollTop = scrollHeight - clientHeight
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(must(eventsLink).getAttribute('aria-current')).toBe('location')
		expect(current()).toBe('#events')
		expect(element('.toc-count').textContent).toBe('02 / 02')
		expect(element('.toc-title').textContent).toBe('API')
		expect(element('.toc-sub').textContent).toBe('Events')
		expect(stage.querySelectorAll('.doc-toc [data-in]')).toHaveLength(2)
		expect(element('.doc-toc [data-read] a')).toBe(overviewLink)
		expect(tocList.style.getPropertyValue('--toc-bar-y')).toBe('28px')
		expect(tocList.style.getPropertyValue('--toc-bar-h')).toBe('55px')
		expect(tocList.style.getPropertyValue('--toc-dot-y')).toBe('68px')
		expect(tocList.dataset['step']).toBe('a')

		positions.api = 200
		scrollTop = 5
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(current()).toBe('#overview')
		expect(tocList.style.getPropertyValue('--toc-bar-y')).toBe('0px')
		expect(tocList.style.getPropertyValue('--toc-bar-h')).toBe('28px')
		expect(tocList.style.getPropertyValue('--toc-dot-y')).toBe('9px')
		expect(tocList.dataset['step']).toBe('b')

		must(overviewLink).click()
		expect(must(overviewLink).getAttribute('aria-current')).toBe('location')
		expect(current()).toBe('#overview')

		scrollTop = 660
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(must(overviewLink).getAttribute('aria-current')).toBe('location')

		stage.dispatchEvent(new Event('scrollend'))
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(must(apiLink).getAttribute('aria-current')).toBe('location')

		must(overviewLink).click()
		stage.dispatchEvent(new Event('scrollend'))
		scrollTop = 110
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(current()).toBe('#overview')
	})

	it('focuses the index and steps between section heads with Alt shortcuts outside editors', () => {
		const { ctx } = openCharts()
		const first = element('.doc-toc [href="#basic"]')
		const second = element('.doc-toc [href="#fluid-temp"]')
		expect(sendAlt('ø', 'KeyO')).toBe(true)
		expect(document.activeElement).toBe(first)
		expect(sendAlt('ArrowDown')).toBe(true)
		expect(second.getAttribute('aria-current')).toBe('location')
		expect(element('.toc-count').textContent).toBe('02 / 02')
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(sendAlt('ArrowUp')).toBe(true)
		expect(first.getAttribute('aria-current')).toBe('location')
		ctx.setActive(FLUID)
		expect(element('.doc-toc [data-agent]')).toBe(second)
		expect(document.querySelector('.toc-agent')).toBeNull()
		expect(document.querySelector('.agent-rail .agent-focus')).toBeNull()
		const input = element('.nav-filter input')
		input.focus()
		expect(sendAlt('o', 'KeyO')).toBe(false)
		expect(sendAlt('ArrowDown')).toBe(false)
		expect(document.activeElement).toBe(input)
		expect(first.getAttribute('aria-current')).toBe('location')
	})

	it('updates active specimen and mod+shift+f target immediately on rail heading click and mid-scroll', () => {
		const examples = structuredClone(data.examples)
		const basicExample = must(examples[ID])
		const fluidExample = must(examples[FLUID])
		for (const example of [basicExample, fluidExample]) {
			for (const variant of example.variants) variant.source = must(BUTTON_PROJECT[variant.file])
		}
		const mount = document.createElement('div')
		mount.id = 'glimpse-app'
		mount.innerHTML =
			`<article id="glimpse-doc"><h1>Charts</h1>` +
			`<h2 id="section-one">Where are our employees?</h2><div data-glimpse-example="${ID}"></div>` +
			`<h2 id="section-two">What brought hiring back?</h2><div data-glimpse-example="${FLUID}"></div></article>`
		document.body.replaceChildren(mount)
		app = createApp({
			page: { doc: 'charts', root: '../', dataVersion: 'test' },
			data: {
				schema: 1,
				title: 'Test',
				docs: [
					{
						id: 'charts',
						kind: 'component',
						title: 'Charts',
						file: 'charts.md',
						page: 'docs/charts.html',
						description: null,
						headings: [
							{ depth: 2, text: 'Where are our employees?', id: 'section-one' },
							{ depth: 2, text: 'What brought hiring back?', id: 'section-two' },
						],
						meta: [],
						examples: [ID, FLUID],
						skill: null,
					},
				],
				examples,
			},
			storage: null,
			mount,
		})
		expect(app.ctx.active()?.example.id).toBe(ID)

		const secondHeading = element('.doc-toc [href="#section-two"]')
		expect(secondHeading.dataset['example']).toBeUndefined()
		secondHeading.click()
		expect(app.ctx.active()?.example.id).toBe(FLUID)

		document.body.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'f',
				code: 'KeyF',
				shiftKey: true,
				...modKeyFlags(),
				bubbles: true,
				cancelable: true,
			}),
		)
		expect(element('.app').dataset['mode']).toBe('focus')
		expect(app.ctx.active()?.example.id).toBe(FLUID)

		// Exit focus mode back to docs and verify mod+shift+f uses a pending scroll dwell target before 120ms
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'f',
				code: 'KeyF',
				shiftKey: true,
				...modKeyFlags(),
				bubbles: true,
				cancelable: true,
			}),
		)
		expect(element('.app').dataset['mode']).toBe('docs')
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
		})
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const stage = element('.stage')
		Object.defineProperty(stage, 'scrollTop', { value: 0, writable: true, configurable: true })
		Object.defineProperty(stage, 'scrollHeight', { value: 1000, configurable: true })
		Object.defineProperty(stage, 'clientHeight', { value: 500, configurable: true })
		stage.dispatchEvent(new Event('wheel'))
		stage.dispatchEvent(new Event('scroll'))
		vi.advanceTimersToNextFrame()
		expect(app.ctx.active()?.example.id).toBe(FLUID)
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'f',
				code: 'KeyF',
				shiftKey: true,
				...modKeyFlags(),
				bubbles: true,
				cancelable: true,
			}),
		)
		expect(element('.app').dataset['mode']).toBe('focus')
		expect(app.ctx.active()?.example.id).toBe(ID)
	})

	it('moves one index into the sticky section bar, jumps, dismisses and restores the rail', async () => {
		const { ctx, scroll } = setupChartScroll()
		const stage = element('.stage')
		const toc = element('.doc-aside .doc-toc')
		ctx.openDrawer('controls')
		Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 943 })
		ctx.setPreviewWidth(ID, 600)
		expect(element('.doc-layout').dataset['aside']).toBe('dropped')
		expect(element('.app > .doc-outline-inline .doc-toc')).toBe(toc)
		expect(document.querySelector('.stage .doc-outline-inline')).toBeNull()
		const bar = element('.doc-outline-inline')
		expect(bar.hasAttribute('data-dropped')).toBe(true)
		const trigger = element('.toc-trigger')
		const popover = element('.toc-popover')
		expect(popover.hidden).toBe(true)
		await scroll(530)
		expect(bar.hasAttribute('data-show')).toBe(true)
		expect(element('.toc-progress').style.transform).toBe('scaleX(0.5)')
		expect(element('.toc-number').textContent).toBe('§01')
		expect(element('.toc-of').textContent).toBe('01/02')
		trigger.click()
		expect(popover.hidden).toBe(false)
		expect(trigger.getAttribute('aria-expanded')).toBe('true')
		const first = element('.doc-toc [href="#basic"]')
		expect(document.activeElement).toBe(first)
		sendKey('Escape', first)
		expect(popover.hidden).toBe(true)
		expect(document.activeElement).toBe(trigger)
		expect(ctx.store.get().drawer).toBe('controls')
		sendAlt('o', 'KeyO')
		expect(popover.hidden).toBe(false)
		sendAlt('o', 'KeyO')
		expect(popover.hidden).toBe(true)
		trigger.click()
		const jump = vi.spyOn(element('#fluid-temp'), 'scrollIntoView')
		element('.doc-toc [href="#fluid-temp"]').click()
		expect(jump).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
		expect(popover.hidden).toBe(true)
		expect(trigger.getAttribute('aria-expanded')).toBe('false')
		expect(element('.toc-title').textContent).toBe('Fluid (temp)')
		expect(element('.toc-of').textContent).toBe('02/02')
		const prevBtn = element('[aria-label="Previous section"]')
		prevBtn.focus()
		prevBtn.click()
		expect(ctx.active()?.example.id).toBe(ID)
		expect(document.activeElement).toBe(trigger)
		const nextBtn = element('[aria-label="Next section"]')
		nextBtn.focus()
		nextBtn.click()
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(document.activeElement).toBe(trigger)
		trigger.click()
		expect(popover.hidden).toBe(false)
		window.dispatchEvent(new Event('blur'))
		expect(popover.hidden).toBe(true)
		trigger.click()
		Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 944 })
		ctx.setPreviewWidth(ID, null)
		expect(popover.hidden).toBe(true)
		expect(element('.doc-aside .doc-toc')).toBe(toc)
		expect(document.activeElement).toBe(element('.doc-toc [aria-current]'))
		expect(document.querySelectorAll('.doc-toc')).toHaveLength(1)
		expect(element('.doc-toc [aria-current]').getAttribute('href')).toBe('#fluid-temp')
	})

	it('deduplicates 1:1 heading/example pairs in the sticky outline, syncs agent rail focus, and copies agent payloads', async () => {
		const copied = captureClipboard()
		const { ctx } = openCharts()

		expect(document.querySelector('.nav .nav-examples')).toBeNull()
		const navLinks = [...document.querySelectorAll<HTMLAnchorElement>('.doc-aside .doc-toc a')]
		expect(navLinks.map(a => a.querySelector('.toc-text')?.textContent)).toEqual([
			'Basic',
			'Fluid (temp)',
		])
		expect(navLinks.map(a => a.getAttribute('href'))).toEqual(['#basic', '#fluid-temp'])
		expect(ctx.active()?.example.id).toBe(ID)

		const agentRail = must(
			document.querySelector<HTMLElement>('.agent-rail[aria-label="Copy for agent"]'),
		)
		expect(agentRail.textContent).not.toContain('@acme/ui/charts')
		expect(buildCommands(ctx)).toContainEqual(
			expect.objectContaining({
				value: 'agent:copy-package',
				label: 'Copy package name (@acme/ui/charts)',
			}),
		)
		runCommand(ctx, 'agent:copy-package')
		expect(copied.at(-1)).toBe('@acme/ui/charts')
		const toggle = must(agentRail.querySelector<HTMLButtonElement>('.agent-toggle'))
		const menu = must(agentRail.querySelector<HTMLElement>('#agent-options'))
		expect(menu.hidden).toBe(true)
		toggle.click()
		expect(menu.hidden).toBe(false)
		expect([...menu.querySelectorAll('button')].map(button => button.textContent)).toEqual([
			'Use in my app',
			"Remix to my app's taste",
			'Audit & fix accessibility',
			'Write specs & tests',
			'Copy focused example',
		])
		menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
		expect(menu.hidden).toBe(true)
		expect(document.activeElement).toBe(toggle)
		expect(agentRail.querySelector('.agent-focus')).toBeNull()

		expect(element('.doc-toc [data-agent]')).toBe(navLinks[0])
		must(navLinks[1]).click()
		expect(element('.doc-toc [data-agent]')).toBe(navLinks[1])
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(must(navLinks[1]).getAttribute('aria-current')).toBe('location')

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const primary = element('.agent-split .agent-btn.primary')
		primary.click()
		await vi.advanceTimersByTimeAsync(0)
		expect(primary.dataset['copied']).toBe('true')
		expect(primary.textContent).toBe('Copied · Example')
		expect(copied.at(-1)).toContain('# Charts — Fluid')
		expect(copied.at(-1)).toContain('@acme/ui/charts')
		expect(copied.at(-1)).toMatch(/^# Charts — Fluid/)
		await vi.advanceTimersByTimeAsync(1700)
		toggle.click()
		must(menu.querySelector<HTMLButtonElement>('[aria-label="Copy prompt: Use in my app"]')).click()
		expect(copied.at(-1)).toContain('real app state')
		expect(menu.hidden).toBe(true)
		await vi.advanceTimersByTimeAsync(1799)
		expect(primary.dataset['copied']).toBe('true')
		expect(primary.textContent).toBe('Copied · Use in app')
		expect(agentRail.querySelector('[role="status"]')?.textContent).toBe(
			'Use in my app prompt copied to clipboard',
		)
		await vi.advanceTimersByTimeAsync(1)
		expect(primary.dataset['copied']).toBeUndefined()
		expect(primary.textContent).toBe('Copy for agent')

		for (const [title, confirmation] of [
			["Remix to my app's taste", 'Remix'],
			['Audit & fix accessibility', 'A11y audit'],
			['Write specs & tests', 'Tests'],
			['Copy focused example', 'Example'],
		]) {
			toggle.click()
			must(
				[...menu.querySelectorAll('button')].find(button => button.textContent === title),
			).click()
			await vi.advanceTimersByTimeAsync(0)
			expect(menu.hidden).toBe(true)
			expect(primary.textContent).toBe('Copied · ' + confirmation)
		}
		runCommand(ctx, 'agent:copy-page')
		await vi.advanceTimersByTimeAsync(0)
		expect(primary.dataset['copied']).toBe('true')
		expect(primary.textContent).toBe('Copied · Full page')
		expect(copied.at(-1)).toContain('### Example: Basic')
		expect(copied.at(-1)).toContain('### Example: Fluid')

		must(agentRail.querySelector<HTMLButtonElement>('button.agent-link')).click()
		expect(ctx.store.get().drawer).toBe('webmcp')
	})

	it('follows the visible chart immediately in the outline and rail, then after dwell in the workbench', async () => {
		const { ctx, scroll, current } = setupChartScroll()
		ctx.openDrawer('controls')
		await scroll(570)
		expect(current()).toBe('#fluid-temp')
		expect(element('.doc-toc [data-agent]').dataset['example']).toBe(FLUID)
		vi.advanceTimersByTime(119)
		expect(ctx.active()?.example.id).toBe(ID)
		vi.advanceTimersByTime(1)
		expect(ctx.active()?.example.id).toBe(FLUID)

		await scroll(170)
		expect(current()).toBe('#basic')
		expect(element('.doc-toc [data-agent]').dataset['example']).toBe(ID)
		vi.advanceTimersByTime(120)
		expect(ctx.active()?.example.id).toBe(ID)
	})

	it('keeps the transition boundary stable across +-12px scroll reversals', async () => {
		const { scroll, current } = setupChartScroll()
		// Previous specimen has 220px still visible -> stays on Basic (no premature switch)
		await scroll(420)
		expect(current()).toBe('#basic')
		// Switches once previous specimen is nearly out of frame (<100px remaining) and next sits comfortably in view
		await scroll(535)
		expect(current()).toBe('#basic')
		await scroll(545)
		expect(current()).toBe('#fluid-temp')
		// +-12px wiggles around the 541px threshold stay rock-solid without flickering
		for (const pos of [533, 557, 533, 553, 529]) {
			await scroll(pos)
			expect(current()).toBe('#fluid-temp')
		}
		// Genuine reverse scroll back up restores Basic cleanly
		await scroll(505)
		expect(current()).toBe('#basic')
	})

	it('follows a prominent specimen across a wide gap before its heading reaches the reading band', async () => {
		const { scroll, current } = setupChartScroll(220)
		await scroll(535)
		expect(current()).toBe('#basic')
		await scroll(545)
		expect(current()).toBe('#fluid-temp')
		await scroll(533)
		expect(current()).toBe('#fluid-temp')
		await scroll(500)
		expect(current()).toBe('#basic')
	})

	it('waits for enough of the next specimen to enter the stage across a long gap', async () => {
		const { scroll, current } = setupChartScroll(560)
		await scroll(620)
		expect(current()).toBe('#basic')
		await scroll(770)
		expect(current()).toBe('#fluid-temp')
	})

	it('follows scroll in the workbench after dwell, caches inspections, and shows a hold chip while editing controls', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('controls')

		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const basicEl = must(document.getElementById(ID))
		const fluidEl = must(document.getElementById(FLUID))
		const usageEl = must(document.getElementById('usage'))

		let scrollTop = 0
		Object.defineProperty(stage, 'scrollTop', {
			configurable: true,
			get: () => scrollTop,
			set: (v: number) => {
				scrollTop = v
			},
		})
		Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 1800 })
		Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 })

		vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => mockRect(0, 600))
		vi.spyOn(usageEl, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(80 - scrollTop, 32),
		)
		vi.spyOn(basicEl, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(140 - scrollTop, 300),
		)
		vi.spyOn(fluidEl, 'getBoundingClientRect').mockImplementation(() =>
			mockRect(800 - scrollTop, 300),
		)

		const savedInspection = {
			focus: null,
			nodes: [{ role: 'button', name: 'Save', tag: 'button', depth: 0, states: [] }],
			truncated: false,
		}
		ctx.inspection = savedInspection
		ctx.emit('inspection')

		const controlsPanel = must(
			document.querySelector<HTMLElement>('ui-tabs-panel[value="controls"] .panel'),
		)
		const input = must(controlsPanel.querySelector<HTMLInputElement>('input'))
		input.focus()

		ctx.setActive(ID, { scroll: true })
		scrollTop = 760
		stage.dispatchEvent(new Event('scrollend'))
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(ctx.pendingActive).toBeNull()
		input.focus()
		stage.dispatchEvent(new Event('wheel'))
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(ctx.active()?.example.id).toBe(ID)
		const holdChip = must(controlsPanel.querySelector<HTMLButtonElement>('.panel-pending'))
		expect(holdChip.hidden).toBe(false)
		expect(holdChip.textContent).toBe('↓ Fluid')

		holdChip.click()
		expect(ctx.active()?.example.id).toBe(FLUID)
		expect(holdChip.hidden).toBe(true)
		expect(controlsPanel.querySelector('.panel-subtitle')?.textContent).toContain('Fluid')

		const editor = document.createElement('input')
		fluidEl.append(editor)
		editor.focus()
		sendKey('Home', editor)
		scrollTop = 0
		stage.dispatchEvent(new Event('scroll'))
		await nextFrame()
		expect(element('.doc-toc [data-agent]').dataset['example']).toBe(FLUID)

		const link = must(fluidEl.querySelector<HTMLAnchorElement>('.specimen-title a'))
		link.focus()
		sendKey('PageUp', link)
		stage.dispatchEvent(new Event('scroll'))
		await vi.waitFor(() => expect(ctx.active()?.example.id).toBe(ID))
		expect(ctx.inspection).toEqual(savedInspection)
		expect(location.hash).toBe('#' + FLUID)
	})
})

describe('bridge', () => {
	it('settles every pending request when a preview is detached or the bridge disposed', async () => {
		const bridge = createBridge(window)
		const iframe = document.createElement('iframe')
		document.body.append(iframe)
		bridge.attach(iframe, ID)
		const win = fakeWindow(iframe)
		const waiting = bridge.whenReady(iframe)
		const run = bridge.run(iframe, [{ click: 'x' }])
		await Promise.resolve()
		bridge.detach(iframe)
		await expect(waiting).rejects.toThrow(/Preview (closed|is not attached)/)
		await expect(run).rejects.toThrow(/Preview (closed|is not attached)/)
		expect(() => bridge.send(iframe, { type: 'glimpse:inspect' })).toThrow('not attached')

		const other = document.createElement('iframe')
		document.body.append(other)
		bridge.attach(other, ID)
		fakeWindow(other)
		const pending = bridge.whenReady(other)
		bridge.dispose()
		await expect(pending).rejects.toThrow('Workbench closed')
		await expect(bridge.inspect(other)).rejects.toThrow(/not attached|Workbench closed/)
		expect(win.postMessage).not.toHaveBeenCalled()
	})

	it('rejects both pending and late ready waiters on a fatal boot error and recovers on ready', async () => {
		const bridge = createBridge(window)
		const iframe = document.createElement('iframe')
		document.body.append(iframe)
		bridge.attach(iframe, ID)
		const win = fakeWindow(iframe)
		const pending = bridge.whenReady(iframe)
		await Promise.resolve()
		fromCanvas(win, {
			type: 'glimpse:error',
			message: 'Boot failed',
			requestId: null,
			code: 'render',
		})
		await expect(pending).rejects.toThrow('Boot failed')
		await expect(bridge.whenReady(iframe)).rejects.toThrow('Boot failed')
		loaded(win)
		expect((await bridge.whenReady(iframe)).ready).toBe(true)
		const canvas = respondLikeCanvas(win)
		canvas.failMount = true
		await expect(
			bridge.mountEphemeral(iframe, {
				example: ID,
				framework: 'react',
				entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
				cssUrl: null,
				props: {},
				controls: [],
			}),
		).rejects.toThrow('Ephemeral chunk failed')
		expect(await bridge.whenReady(iframe)).toMatchObject({ ready: true, framework: 'react' })
		bridge.dispose()
	})
	it('times out unanswered requests and fails correlated errors', async () => {
		const bridge = createBridge(window, { requestTimeoutMs: 30, loadTimeoutMs: 30 })
		const iframe = document.createElement('iframe')
		document.body.append(iframe)
		bridge.attach(iframe, ID)
		const win = fakeWindow(iframe)
		await expect(bridge.whenReady(iframe)).rejects.toBeInstanceOf(BridgeTimeoutError)
		loaded(win)
		await expect(bridge.inspect(iframe)).rejects.toThrow('did not answer within 30ms')
		rejectEverything(win, 'Rejected props: nope')
		await expect(bridge.setProps(iframe, { label: 'x' })).rejects.toThrow('Rejected props: nope')
		bridge.dispose()
	})
})

describe('a11y workbench tab', () => {
	it('refuses hidden and unreached audit states through both tool entry points', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		const api = must(window.$glimpse)
		expect(await api.a11y()).toMatchObject({
			available: false,
			error: expect.stringContaining('hidden') as unknown,
		})
		vi.spyOn(frame(), 'getBoundingClientRect').mockReturnValue(mockRect(0, 100))
		canvas.taintRuns = true
		expect(await api.call('glimpse_audit_a11y', { example: ID, state: 'Pressed' })).toMatchObject({
			available: false,
			error: expect.stringContaining('Timed out') as unknown,
		})
		expect(ctx.calls[0]).toMatchObject({ ok: false, source: 'agent' })
		expect(sent().some(m => m.type === 'glimpse:audit')).toBe(false)
	})
	it('does not run audits until the A11y tab opens, then renders findings and highlights elements', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		await vi.waitFor(() =>
			expect(ctx.active()?.props()).toEqual({ label: 'Press me', size: 'md', disabled: false }),
		)

		const posted = () => win.postMessage.mock.calls.map(([msg]) => decodeHostMessage(msg))
		expect(posted().some(m => m?.type === 'glimpse:audit')).toBe(false)

		ctx.openDrawer('a11y')
		await vi.waitFor(() => expect(ctx.a11y?.report?.violations).toHaveLength(1))
		expect(posted().some(m => m?.type === 'glimpse:audit')).toBe(true)

		const badge = must(document.querySelector<HTMLElement>('.drawer-tab-badge'))
		expect(badge.hidden).toBe(false)
		expect(badge.textContent).toBe('1')
		expect(badge.closest('button')?.getAttribute('aria-label')).toContain('1 violation')
		expect(document.querySelector('.a11y-rule .card-title')?.textContent).toContain(
			'color contrast',
		)
		const rule = () => must(document.querySelector<HTMLDetailsElement>('.a11y-rule'))
		rule().open = false
		must(document.querySelector<HTMLButtonElement>('[data-rerun]')).focus()
		await ctx.runA11y(ID)
		expect(document.activeElement).toBe(document.querySelector('[data-rerun]'))
		expect(document.querySelector('.drawer > [role="status"]:last-child')?.textContent).toContain(
			'Audit complete. Violations 1',
		)
		expect(rule().open).toBe(false)
		rule().open = true
		await ctx.runA11y(ID)
		expect(rule().open).toBe(true)

		const nodeBtn = must(document.querySelector<HTMLButtonElement>('.a11y-node'))
		nodeBtn.click()
		expect(posted()).toContainEqual({ type: 'glimpse:highlight', target: ['button.primary'] })

		ctx.closeDrawer()
		expect(posted().at(-1)).toEqual({ type: 'glimpse:highlight', target: null })
	})
})

async function readShellData(dir: string): Promise<ShellData> {
	const raw: unknown = JSON.parse(await readFile(path.join(dir, 'glimpse-data.json'), 'utf8'))
	if (!isShellData(raw)) throw new Error('glimpse-data.json is not shell data')
	return raw
}

function memoryStorage() {
	const items = new Map<string, string>()
	return {
		items,
		storage: {
			getItem: (k: string) => items.get(k) ?? null,
			setItem: (k: string, v: string) => void items.set(k, v),
		},
	}
}

describe('open in local editor', () => {
	it('defaults the Editor expander closed, opens and focuses the missing field on click, and opens editor URIs once configured', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/button.spec.ts': "describe('Button', () => {\n\tit('clicks', () => {})\n})\n",
			'docs/button.glimpse.md': `---\ntitle: Button\n---\n\n# Button\n\n\`\`\`glimpse\nsrc: ./examples/Basic\ntitle: Basic\n\`\`\`\n\n\`\`\`glimpse-spec\nfrom: ./button.spec.ts\n\`\`\`\n`,
		})
		const prodBuild = await build(await loadConfig({ root }))
		const prodHtml = await readFile(path.join(prodBuild.outDir, 'docs/docs-button.html'), 'utf8')
		const prodParsed = new DOMParser().parseFromString(prodHtml, 'text/html')
		const prodPage = must(
			decodePage(JSON.parse(must(prodParsed.getElementById('glimpse-page')?.textContent))),
		)
		expect(prodPage.devRoot).toBeUndefined()

		const prodData = await readShellData(prodBuild.outDir)
		document.body.replaceChildren(
			...[...prodParsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const { items, storage } = memoryStorage()
		const opened: string[] = []
		app = createApp({
			page: prodPage,
			data: prodData,
			storage,
			mount: must(document.getElementById('glimpse-app')),
			openUri: uri => opened.push(uri),
		})

		expect(app.ctx.store.get().drawer).toBeNull()
		app.ctx.openDrawer('environment')
		const expander = must(document.querySelector<HTMLDetailsElement>('[data-editor-expander]'))
		const editorSelect = must(document.querySelector<HTMLSelectElement>('[data-editor-select]'))
		const rootInput = must(document.querySelector<HTMLInputElement>('[data-editor-root]'))
		expect(expander.open).toBe(false)
		app.ctx.closeDrawer()
		expect(app.ctx.store.get().drawer).toBeNull()

		const specSource = must(document.querySelector<HTMLButtonElement>('.glimpse-spec-source'))
		expect(specSource.textContent).toBe('docs/button.spec.ts')
		specSource.click()

		expect(app.ctx.store.get().drawer).toBe('environment')
		expect(expander.open).toBe(true)
		expect(document.activeElement).toBe(editorSelect)
		expect(opened).toEqual([])

		editorSelect.value = 'cursor'
		editorSelect.dispatchEvent(new Event('change'))
		specSource.click()
		expect(document.activeElement).toBe(rootInput)
		expect(opened).toEqual([])

		rootInput.value = '/Users/dev/code/acme'
		rootInput.dispatchEvent(new Event('input'))
		specSource.click()
		expect(opened).toEqual(['cursor://file/Users/dev/code/acme/docs/button.spec.ts'])

		const docSource = must(document.querySelector<HTMLButtonElement>('.meta-strip .source-link'))
		docSource.click()
		expect(opened.at(-1)).toBe('cursor://file/Users/dev/code/acme/docs/button.glimpse.md')

		const specimenFile = must(document.querySelector<HTMLButtonElement>('.specimen-file'))
		specimenFile.click()
		expect(opened.at(-1)).toBe('cursor://file/Users/dev/code/acme/docs/examples/Basic.tsx')
		expect(items.get('glimpse:prefs')).toContain('/Users/dev/code/acme')
	})

	it('embeds devRoot only in dev builds so picking an editor works without typing a path', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const devBuild = await build(await loadConfig({ root }), { dev: true })
		const devHtml = await readFile(path.join(devBuild.outDir, 'docs/docs-button.html'), 'utf8')
		const devParsed = new DOMParser().parseFromString(devHtml, 'text/html')
		const devPage = must(
			decodePage(JSON.parse(must(devParsed.getElementById('glimpse-page')?.textContent))),
		)
		expect(devPage.devRoot).toBe(root)

		const devData = await readShellData(devBuild.outDir)
		document.body.replaceChildren(
			...[...devParsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const opened: string[] = []
		app = createApp({
			page: devPage,
			data: devData,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
			openUri: uri => opened.push(uri),
		})
		app.ctx.openDrawer('environment')
		const editorSelect = must(document.querySelector<HTMLSelectElement>('[data-editor-select]'))
		editorSelect.value = 'vscode'
		editorSelect.dispatchEvent(new Event('change'))

		const docSource = must(document.querySelector<HTMLButtonElement>('.meta-strip .source-link'))
		docSource.click()
		expect(opened).toEqual([
			buildEditorUri({ editor: 'vscode', template: '', root, file: 'docs/button.glimpse.md' }),
		])
	})

	it('opens the selected file in the configured editor from the Focus mode Code tab and offers inline setup when unconfigured', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const page = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)
		const opened: string[] = []
		app = createApp({
			page,
			data,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
			fetchJson: readSiteSourceJson,
			openUri: uri => opened.push(uri),
		})

		// Mount the Environment panel in Docs mode first to ensure it does not steal focus in Focus mode.
		app.ctx.openDrawer('environment')
		app.ctx.closeDrawer()

		app.ctx.enterFocus('docs-button--basic')
		app.ctx.openDrawer('code')
		await must(app.ctx.active()).ensureSource()
		await Promise.resolve()

		const panel = must(document.querySelector<HTMLElement>('.focus-source'))
		const files = must(panel.querySelector<HTMLSelectElement>('select[aria-label="Source file"]'))
		const openBtn = must(panel.querySelector<HTMLButtonElement>('[data-open-editor]'))
		const setup = must(panel.querySelector<HTMLElement>('[data-focus-editor-setup]'))

		expect(openBtn.disabled).toBe(false)
		expect(openBtn.textContent).toBe('Open in editor')
		expect(openBtn.title).toBe('Configure local editor')
		expect(setup.hidden).toBe(true)

		// Unconfigured click opens inline setup inside Code tab and focuses editor selector.
		openBtn.click()
		expect(app.ctx.store.get().drawer).toBe('code')
		expect(setup.hidden).toBe(false)
		const editorSelect = must(setup.querySelector<HTMLSelectElement>('[data-editor-select]'))
		const rootInput = must(setup.querySelector<HTMLInputElement>('[data-editor-root]'))
		const hint = must(setup.querySelector<HTMLElement>('[data-editor-hint]'))
		expect(document.activeElement).toBe(editorSelect)
		expect(hint.textContent).toContain('docs/examples/Basic.tsx')
		expect(opened).toEqual([])

		// Switching selected file while setup is open updates the pending file hint.
		files.selectedIndex = 1
		files.dispatchEvent(new Event('change'))
		expect(files.value).toBe('docs/examples/button.css')
		expect(hint.textContent).toContain('docs/examples/button.css')

		// Choosing editor without root still focuses root input on retry.
		editorSelect.value = 'cursor'
		editorSelect.dispatchEvent(new Event('change'))
		openBtn.click()
		expect(document.activeElement).toBe(rootInput)
		expect(opened).toEqual([])

		// Entering local repo root makes both the action button and inline Open file button ready.
		rootInput.value = '/Users/dev/code/acme'
		rootInput.dispatchEvent(new Event('input'))
		expect(openBtn.textContent).toBe('Open in Cursor')
		expect(openBtn.title).toBe('Open in Cursor')

		const openPending = must(hint.querySelector<HTMLButtonElement>('button'))
		expect(openPending.hidden).toBe(false)
		openPending.focus()
		openPending.click()
		expect(opened).toEqual(['cursor://file/Users/dev/code/acme/docs/examples/button.css'])
		expect(setup.hidden).toBe(true)
		expect(document.activeElement).toBe(openBtn)

		// Switching back to the primary example file opens it directly in Cursor.
		files.selectedIndex = 0
		files.dispatchEvent(new Event('change'))
		openBtn.click()
		expect(opened.at(-1)).toBe('cursor://file/Users/dev/code/acme/docs/examples/Basic.tsx')

		// Dismissing inline setup via close button hides setup and returns focus to the open button.
		app.ctx.store.set({ editor: null })
		openBtn.click()
		expect(setup.hidden).toBe(false)
		const closeBtn = must(
			setup.querySelector<HTMLButtonElement>('button[aria-label="Close editor settings"]'),
		)
		closeBtn.focus()
		closeBtn.click()
		expect(setup.hidden).toBe(true)
		expect(document.activeElement).toBe(openBtn)
	})

	it('shows source-load failure reason with a Retry button in Focus Mode Code tab', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const freshData = await readShellData(site)
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		for (const el of parsed.querySelectorAll('details.specimen-code')) el.remove()
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const page = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)
		const fetchJson = vi
			.fn<(url: string) => Promise<unknown>>()
			.mockRejectedValue(new Error('HTTP 503 Service Unavailable'))
		app = createApp({
			page,
			data: freshData,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
			fetchJson,
		})
		app.ctx.enterFocus('docs-button--basic')
		app.ctx.openDrawer('code')
		await must(app.ctx.active()).ensureSource()
		await nextFrame()
		const panel = must(document.querySelector<HTMLElement>('.focus-source'))
		const codeEl = must(panel.querySelector('pre code'))
		const retryBtn = must(
			[...panel.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Retry'),
		)
		expect(codeEl.textContent).toBe('Could not load source: HTTP 503 Service Unavailable')
		expect(retryBtn.hidden).toBe(false)

		fetchJson.mockImplementation(readSiteSourceJson)
		retryBtn.click()
		await must(app.ctx.active()).ensureSource()
		await nextFrame()
		expect(codeEl.textContent).toContain('export default function')
		expect(retryBtn.hidden).toBe(true)
	})

	it('serializes spec trees in agent page markdown', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const article = must(document.querySelector<HTMLElement>('#glimpse-doc'))
		const holder = document.createElement('div')
		holder.innerHTML =
			renderSpecDoc({
				title: 'Button Specs',
				source: 'spec/Button.spec.tsx',
				files: ['spec/Button.spec.tsx'],
				total: 3,
				nodes: [
					{
						kind: 'suite',
						title: 'Interactions',
						status: 'active',
						children: [
							{ kind: 'case', title: 'fires onPress', status: 'active' },
							{ kind: 'case', title: 'ignores disabled', status: 'skip', each: true },
						],
					},
					{ kind: 'case', title: 'supports keyboard', status: 'todo' },
				],
			}) +
			renderSpecDoc({
				title: 'Empty Specs',
				source: 'spec/Empty.spec.tsx',
				files: ['spec/Empty.spec.tsx'],
				total: 0,
				nodes: [],
			})
		article.append(...holder.children)

		const markdown = buildDocMarkdown(must(ctx.doc), article, ctx)
		expect(markdown).toContain('### Specs: Button Specs (`spec/Button.spec.tsx`) — 3 specs')
		expect(markdown).toContain(
			'- Interactions\n  - fires onPress\n  - ignores disabled (each, skip)\n- supports keyboard (todo)',
		)
		expect(markdown).toContain(
			'### Specs: Empty Specs (`spec/Empty.spec.tsx`) — 0 specs\n\nNo specifications found.',
		)
	})

	it('reserves physical Alt digits for explicit pins regardless of filter order', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
		try {
			expect(digit()).toBe(true)
			expect(assign).not.toHaveBeenCalled()
			ctx.store.set({
				navPins: { '2': { kind: 'doc', target: 'docs-button', label: 'Button' } },
			})
			expect(
				document.querySelector('.nav-pins [data-slot="2"]')?.getAttribute('aria-keyshortcuts'),
			).toBe('Alt+2')
			const filter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
			filter.value = 'unrelated'
			filter.dispatchEvent(new Event('input', { bubbles: true }))
			expect(digit()).toBe(true)
			expect(assign).not.toHaveBeenCalled()
			expect(document.querySelector('.nav-status')?.textContent).toBe('Already on Button')
			sendKey('/')
			expect(document.activeElement).toBe(filter)
			expect(digit()).toBe(false)
			expect(assign).not.toHaveBeenCalled()
		} finally {
			assign.mockRestore()
		}
	})

	it('selects Interactions states with 1..9 only while engaged and keeps Shortcuts behind an expander', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		ctx.openDrawer('environment')
		const shortcutsExpander = must(
			document.querySelector<HTMLDetailsElement>('[data-shortcuts-expander]'),
		)
		expect(shortcutsExpander.open).toBe(false)
		expect(shortcutsExpander.querySelector('.shortcuts')).not.toBeNull()

		ctx.openDrawer('interactions')
		ctx.store.set({ singleKeys: false })
		sendKey('2')
		expect(selectedState()).toBe('Pressed')
		ctx.store.set({ singleKeys: true })
		sendKey('2')
		expect(selectedState()).toBe('Sequence')

		win.postMessage.mockClear()
		sendKey('p')
		sendKey('s')
		sendKey('r')
		await Promise.resolve()
		expect(sent()).toEqual([])

		const stage = must(document.querySelector<HTMLElement>('.stage'))
		stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		sendKey('1')
		expect(selectedState()).toBe('Sequence')

		const drawer = must(document.querySelector<HTMLElement>('.drawer'))
		drawer.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		sendKey('g')
		sendKey('Control')
		sendKey('1')
		expect(selectedState()).toBe('Pressed')

		ctx.openDrawer('controls')
		sendKey('2')
		expect(selectedState()).toBe('Pressed')
	})

	it('renders error-only state in A11y panel when report.error is present even if available is true', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('a11y')
		ctx.a11y = {
			example: ID,
			framework: 'react',
			running: false,
			report: {
				available: true,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: 'axe.run crashed',
			},
			error: null,
		}
		ctx.emit('a11y')
		const alert = document.querySelector('ui-tabs-panel[value="a11y"] .panel-error[role="alert"]')
		expect(alert?.textContent).toBe('axe.run crashed')
		expect(document.querySelector('ui-tabs-panel[value="a11y"]')?.textContent).not.toContain(
			'No accessibility violations',
		)
	})

	it('supports optional single-key navigation, provides skip link, transfers nav toggle focus, and exposes separator ARIA values', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const filter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
		const skip = must(document.querySelector<HTMLAnchorElement>('.skip-link'))
		const stage = must(document.querySelector<HTMLElement>('#glimpse-stage'))

		skip.click()
		expect(document.activeElement).toBe(stage)

		sendKey('/')
		expect(document.activeElement).toBe(filter)
		ctx.openDrawer('environment')
		must(document.querySelector<HTMLInputElement>('[data-shortcuts-expander] input')).click()
		ctx.closeDrawer()
		stage.focus()
		sendKey('/')
		expect(document.activeElement).not.toBe(filter)

		document.body.dispatchEvent(
			new KeyboardEvent('keydown', { key: '/', bubbles: true, ...modKeyFlags() }),
		)
		expect(document.activeElement).toBe(filter)

		const collapse = must(
			document.querySelector<HTMLButtonElement>('button[aria-label="Collapse navigation"]'),
		)
		const expand = must(
			document.querySelector<HTMLButtonElement>('button[aria-label="Expand navigation"]'),
		)
		collapse.focus()
		collapse.click()
		expect(document.activeElement).toBe(expand)
		expand.click()
		expect(document.activeElement).toBe(collapse)

		const grabber = must(document.querySelector<HTMLElement>('.specimen-grabber'))
		expect(grabber.getAttribute('aria-valuemin')).toBe('320')
		expect(Number(grabber.getAttribute('aria-valuemax'))).toBeGreaterThanOrEqual(320)
		expect(Number(grabber.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(320)
		expect(grabber.getAttribute('aria-valuetext')).toContain('Auto')
	})

	it('supports roving tabindex and arrow keys in WebMCP tool radio group and retains state button focus', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('webmcp')
		const radios = [...document.querySelectorAll<HTMLButtonElement>('.tool-list [role="radio"]')]
		expect(radios.length).toBeGreaterThan(1)
		expect(radios.map(r => r.tabIndex)).toEqual([0, ...radios.slice(1).map(() => -1)])
		radios[0]?.focus()
		radios[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
		expect(document.activeElement).toBe(radios[1])
		expect(radios[1]?.getAttribute('aria-checked')).toBe('true')
		expect(radios[1]?.tabIndex).toBe(0)
		expect(radios[0]?.tabIndex).toBe(-1)
		const search = must(document.querySelector<HTMLInputElement>('[aria-label="Search tools"]'))
		search.value = 'glimpse_open_example'
		search.dispatchEvent(new Event('input'))
		expect(document.querySelector('.tool-list [aria-checked="true"]')?.textContent).toBe(
			search.value,
		)

		ctx.openDrawer('interactions')
		const second = must(document.querySelectorAll<HTMLButtonElement>('.stepper-button')[1])
		const stateName = second.dataset['stateName']
		second.focus()
		second.click()
		expect(document.activeElement?.getAttribute('data-state-name')).toBe(stateName)
	})
})

const digit = (shiftKey = false) => {
	const event = new KeyboardEvent('keydown', {
		key: '™',
		code: 'Digit2',
		altKey: true,
		shiftKey,
		bubbles: true,
		cancelable: true,
	})
	document.activeElement?.dispatchEvent(event)
	return event.defaultPrevented
}

const sendAlt = (key: string, code = key) => {
	const event = new KeyboardEvent('keydown', {
		key,
		code,
		bubbles: true,
		cancelable: true,
		altKey: true,
	})
	document.activeElement?.dispatchEvent(event)
	return event.defaultPrevented
}

const sendKey = (key: string, target: EventTarget = document.body) =>
	target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

const modKeyFlags = (): KeyboardEventInit =>
	typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform)
		? { metaKey: true }
		: { ctrlKey: true }

const selectedState = () =>
	document.querySelector('.stepper-item[data-selected="true"] .stepper-name')?.textContent

function commandGroups(commands: ReturnType<typeof buildCommands>): Map<string, string[]> {
	const groups = new Map<string, string[]>()
	for (const c of commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c.value])
	return groups
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		throw new Error('Expected object')
	return Object.fromEntries(Object.entries(value))
}

function asArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error('Expected array')
	return value
}

describe('skill pages', () => {
	let componentSite = ''
	let componentData: ShellData
	let copied: string[]

	beforeAll(() => {
		componentSite = site
		componentData = data
		site = skillSite
		data = skillData
	})

	afterAll(() => {
		site = componentSite
		data = componentData
	})

	beforeEach(() => {
		copied = captureClipboard()
	})

	it('groups the overview and sidebar into Components and Skills, filtering across both', async () => {
		await open('index.html')
		expect([...document.querySelectorAll('.overview-heading')].map(el => el.textContent)).toEqual([
			'Components',
			'Skills',
		])
		expect(must(document.querySelector<HTMLDetailsElement>('#components')).open).toBe(true)
		expect(must(document.querySelector<HTMLDetailsElement>('#skills')).open).toBe(true)
		const skillCards = [...document.querySelectorAll('#skills .card')]
		expect(skillCards.map(card => card.querySelector('.card-title')?.textContent)).toEqual([
			'form-recipes',
			'Table recipes',
		])
		expect(skillCards.map(card => card.querySelector('.card-badge')?.textContent)).toEqual([
			'Installable',
			'Installable',
		])
		expect(document.querySelector('#skills')?.textContent).not.toContain('example')

		expect(document.querySelector('aside.nav')?.getAttribute('aria-label')).toBe('Navigation')
		expect(
			[...document.querySelectorAll('.nav-doc')].map(item => [
				item.getAttribute('data-path'),
				item.querySelector('.nav-meta')?.textContent,
			]),
		).toEqual([
			['button', undefined],
			['skills/form-recipes', 'Skills'],
			['skills/table-recipes', 'Skills'],
		])
		const filter = must(document.querySelector<HTMLInputElement>('input[aria-label="Filter docs"]'))
		filter.value = 'form-rec'
		filter.dispatchEvent(new Event('input', { bubbles: true }))
		expect(document.querySelector('.nav-panel [role="status"]')?.textContent).toBe('1 result')
		expect(
			[...document.querySelectorAll('.nav-doc')].map(a => [
				a.firstChild?.textContent,
				a.getAttribute('aria-keyshortcuts'),
			]),
		).toEqual([['form-recipes', null]])
		filter.value = 'zzzzzz'
		filter.dispatchEvent(new Event('input', { bubbles: true }))
		expect(document.querySelectorAll('.nav-doc')).toHaveLength(0)
		expect(document.querySelector<HTMLElement>('.nav-empty')?.hidden).toBe(false)
		expect(document.querySelector('.nav-panel [role="status"]')?.textContent).toBe('0 results')
	})

	it('collapses other homepage sections when navigated via a section breadcrumb hash', async () => {
		history.replaceState(null, '', `${location.pathname}#skills`)
		await open('index.html')
		const components = must(document.querySelector<HTMLDetailsElement>('#components'))
		const skills = must(document.querySelector<HTMLDetailsElement>('#skills'))
		expect(components.open).toBe(false)
		expect(skills.open).toBe(true)

		history.replaceState(null, '', `${location.pathname}#components`)
		window.dispatchEvent(new Event('hashchange'))
		expect(components.open).toBe(true)
		expect(skills.open).toBe(false)

		history.replaceState(null, '', location.pathname)
		window.dispatchEvent(new Event('hashchange'))
		expect(components.open).toBe(true)
		expect(skills.open).toBe(true)
	})

	it('includes the Components middle crumb on component pages', async () => {
		await open('docs/docs-button.html')
		const crumb = must(document.querySelector('.breadcrumb a[href$="#components"]'))
		expect(crumb.textContent).toBe('Components')
	})

	it('renders a skill page with a skill header, resolved links, and plain glimpse fences', async () => {
		const { ctx } = await open('docs/skill-table-recipes.html')
		const header = must(document.querySelector('.doc-header'))
		expect(header.querySelector('.kind-badge')?.textContent).toBe('Agent Skill')
		expect([...document.querySelectorAll('ui-tabs-tab')].map(t => t.getAttribute('value'))).toEqual(
			['environment', 'diff', 'webmcp'],
		)
		expect(header.querySelector('.doc-eyebrow-name')?.textContent).toBe('table-recipes')
		expect(header.querySelector('.doc-title')?.textContent).toBe('Table recipes')
		expect(header.querySelector('.doc-title')?.id).toBe('table-recipes')
		expect(header.querySelector('.doc-description')?.textContent).toBe(
			'Build sortable data tables with Acme UI.',
		)
		expect(header.querySelector('.breadcrumb button:nth-of-type(2)')?.textContent).toBe('Skills')
		expect(header.querySelector('.doc-skill-install')?.textContent).toContain(
			'npx skills add acme/ui --skill table-recipes',
		)

		const article = must(document.querySelector<HTMLElement>('#glimpse-doc'))
		expect(article.querySelector('a[href="../docs/docs-button.html#usage"]')?.textContent).toBe(
			'Button usage',
		)
		const fileLink = must(article.querySelector<HTMLButtonElement>('button.source-link'))
		expect(fileLink.textContent).toBe('guide')
		expect(article.querySelector('.specimen')).toBeNull()
		expect(article.querySelector('pre code')?.textContent).toContain('src: ./examples/Basic')
		const copy = must(article.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]'))
		copy.click()
		await vi.waitFor(() => expect(copy.textContent).toBe('Copied'))
		expect(copied).toEqual(['src: ./examples/Basic\n'])
		expect(buildDocMarkdown(must(ctx.doc), article, ctx)).toContain(
			'```\nsrc: ./examples/Basic\n```',
		)
		expect(article.querySelector('[role="status"]')?.textContent).toBe('Code copied to clipboard')
	})

	it('offers install, verbatim SKILL.md, raw link, and a use-this-skill prompt in the skill rail and palette', async () => {
		const { ctx } = await open('docs/skill-table-recipes.html')
		const rail = must(document.querySelector('.skill-rail'))
		expect(document.querySelector('.agent-rail:not(.skill-rail)')).toBeNull()
		expect(rail.querySelector('.skill-install-command')?.textContent).toBe(
			'npx skills add acme/ui --skill table-recipes',
		)
		expect(rail.querySelector('.agent-focus')?.textContent).toMatch(/^SKILL\.md · ~\d+ tokens$/)
		expect(rail.querySelector('a[data-skill-raw]')?.getAttribute('href')).toBe(
			'../skills/table-recipes/SKILL.md',
		)
		expect(
			[...rail.querySelectorAll('.skill-meta > div')].map(row => [
				row.querySelector('dt')?.textContent,
				row.querySelector('dd')?.textContent,
			]),
		).toEqual([
			['name', 'table-recipes'],
			['license', 'Apache-2.0'],
			['compatibility', 'Requires Node 20'],
			['allowed tools', 'ReadBash(npm:*)'],
			['credit', 'github.com/example/skills/blob/main/table-recipes/SKILL.md'],
		])
		const creditLink = must(rail.querySelector<HTMLAnchorElement>('.skill-meta a.source-link'))
		expect(creditLink.getAttribute('href')).toBe(
			'https://github.com/example/skills/blob/main/table-recipes/SKILL.md',
		)
		expect(creditLink.getAttribute('rel')).toBe('noopener noreferrer')

		const groups = commandGroups(buildCommands(ctx))
		expect([...groups.keys()].slice(0, 3)).toEqual(['Components', 'Skills', 'Use this skill'])
		expect(groups.get('Skills')).toEqual(['doc:skill-form-recipes', 'doc:skill-table-recipes'])
		expect(groups.get('Use this skill')).toEqual([
			'agent:copy-skill',
			'agent:copy-install',
			'agent:open-skill-raw',
			'agent:prompt-use-skill',
		])

		must(rail.querySelector<HTMLButtonElement>('.agent-btn.primary')).click()
		await Promise.resolve()
		expect(copied.at(-1)).toBe(TABLE_SKILL)
		runCommand(ctx, 'agent:copy-install')
		await Promise.resolve()
		expect(copied.at(-1)).toBe('npx skills add acme/ui --skill table-recipes')
		runCommand(ctx, 'agent:prompt-use-skill')
		await Promise.resolve()
		const prompt = must(copied.at(-1))
		expect(prompt).toContain('Use the "table-recipes" Agent Skill for this task.')
		expect(prompt).toContain('Build sortable data tables with Acme UI.')
		expect(prompt).toContain('/skills/table-recipes/SKILL.md')
		expect(prompt).toContain('It expects these tools: Read Bash(npm:*)')
		expect(prompt).toContain(`\`\`\`\`markdown\n${TABLE_SKILL.trimEnd()}\n\`\`\`\``)
	})

	it('keeps skills out of glimpse_list_components and serves them through the skill tools', async () => {
		const { ctx } = await open('index.html')
		const components = asRecord((await ctx.callTool('glimpse_list_components', {})).result)
		expect(components).toMatchObject({ components: [{ id: 'docs-button' }] })
		expect(components['components']).toHaveLength(1)
		const skills = asRecord((await ctx.callTool('glimpse_list_skills', { query: 'table' })).result)
		const list = asArray(skills['skills'])
		expect(list).toHaveLength(1)
		const entry = asRecord(list[0])
		expect(entry['page']).toMatch(/\/docs\/skill-table-recipes\.html$/)
		expect(entry['rawUrl']).toMatch(/\/skills\/table-recipes\/SKILL\.md$/)
		expect(entry).toMatchObject({
			name: 'table-recipes',
			title: 'Table recipes',
			description: 'Build sortable data tables with Acme UI.',
			file: 'skills/table-recipes/SKILL.md',
			install: 'npx skills add acme/ui --skill table-recipes',
			license: 'Apache-2.0',
			compatibility: 'Requires Node 20',
			allowedTools: 'Read Bash(npm:*)',
			metadata: {
				credit: 'https://github.com/example/skills/blob/main/table-recipes/SKILL.md',
			},
		})
		const skill = asRecord(
			(await ctx.callTool('glimpse_get_skill', { skill: 'form-recipes' })).result,
		)
		expect(skill).toMatchObject({
			name: 'form-recipes',
			install: 'npx skills add acme/forms',
		})
		expect(skill['content']).toContain('metadata:\n  install: npx skills add acme/forms')
	})
})

function makePlaygroundPostJson(): NonNullable<AppOptions['postJson']> {
	return (url, body) => {
		const payload = asRecord(body)
		if (url === '/__glimpse/ephemeral') {
			if (String(payload['source']).includes('SYNTAX_ERROR')) {
				return Promise.resolve({ ok: false, status: 400, data: { error: 'Unexpected token' } })
			}
			return Promise.resolve({
				ok: true,
				status: 200,
				data: {
					entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
					cssUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.css',
					controls: [{ name: 'label', type: 'string', default: 'Edited label' }],
				},
			})
		}
		if (url === '/__glimpse/save-source') {
			return Promise.resolve({
				ok: true,
				status: 200,
				data: { ok: true, file: 'docs/examples/Basic.tsx' },
			})
		}
		return Promise.resolve({ ok: false, status: 404, data: { error: 'Not found' } })
	}
}

function makeDevToolsPostJson(): NonNullable<AppOptions['postJson']> {
	return (url, body) => {
		if (url === '/__glimpse/ephemeral') {
			return Promise.resolve({
				ok: true,
				status: 200,
				data: {
					entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
					cssUrl: null,
					controls: [{ name: 'label', type: 'string', default: 'Console' }],
				},
			})
		}
		if (url === '/__glimpse/save-source') {
			return Promise.resolve({
				ok: true,
				status: 200,
				data: { ok: true, file: 'docs/examples/Basic.tsx' },
			})
		}
		if (url === '/__glimpse/accept-baseline') {
			const acceptedId = String(asRecord(body)['id'])
			const [example = '', framework = '', environment = ''] = acceptedId.split('::')
			return Promise.resolve({
				ok: true,
				status: 200,
				data: {
					accepted: {
						example,
						framework,
						environment,
						status: 'unchanged',
						visual: null,
						behavior: null,
					},
					report: {
						schema: 1,
						base: 'main',
						head: 'feat',
						entries: [
							{
								example,
								framework,
								environment,
								status: 'unchanged',
								visual: null,
								behavior: null,
							},
						],
					},
					counts: { changed: 0, added: 0, removed: 0, unchanged: 1 },
				},
			})
		}
		return Promise.resolve({ ok: false, status: 404, data: {} })
	}
}

function makeBatchAcceptPostJson(): NonNullable<AppOptions['postJson']> {
	return (url, body) => {
		if (url !== '/__glimpse/accept-baseline') {
			return Promise.resolve({ ok: false, status: 404, data: {} })
		}
		const ids = asRecord(body)['ids']
		const list = Array.isArray(ids) ? ids.map(String) : []
		const accepted = list.map(entryId => {
			const [example = '', framework = '', environment = ''] = entryId.split('::')
			return {
				example,
				framework,
				environment,
				status: 'unchanged',
				visual: null,
				behavior: null,
			}
		})
		return Promise.resolve({
			ok: true,
			status: 200,
			data: {
				accepted,
				acceptedIds: list,
				report: {
					schema: 1,
					base: 'baseline',
					head: 'current',
					entries: [
						...accepted,
						{
							example: ID,
							framework: 'wc',
							environment: 'light-ltr',
							status: 'unchanged',
							visual: null,
							behavior: null,
						},
					],
				},
				counts: { changed: 0, added: 0, removed: 0, unchanged: 3 },
			},
		})
	}
}

describe('PR 4: live playground, window.$glimpse, and dev accept baseline', () => {
	it('hashes the original source for saves and keeps the edit after a 409 conflict', async () => {
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makePlaygroundPostJson())
		const original = 'export default () => <button>Café</button>\r\n'
		const { ctx } = await openDev('docs/docs-button.html', {
			postJson,
			fetchJson: makeCrlfSourceFetch([], original),
		})
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		expect(document.querySelector('.specimen .code-fence-actions')).toBeNull()
		const source = 'export default () => <button>Edited</button>'
		await ctx.editExample(ID, source)
		const specimen = must(ctx.specimens.get(ID))
		const variant = must(specimen.example.variants.find(v => v.framework === 'react'))
		expect(variant.source).toBe(original)
		variant.source = 'export default () => <button>Newer</button>'
		const error = 'File changed on disk since this edit began; reload before saving'
		postJson.mockResolvedValueOnce({ ok: false, status: 409, data: { error } })
		await expect(ctx.saveEdit(ID)).rejects.toThrow(error)
		expect(postJson).toHaveBeenLastCalledWith('/__glimpse/save-source', {
			exampleId: ID,
			framework: 'react',
			source,
			expectedBaseHash: sha256(original),
		})
		expect(specimen.ephemeral('react')?.source).toBe(source)
		expect(specimen.baseSource('react')).toBe(variant.source)
		variant.source = original
		await ctx.saveEdit(ID)
		expect(specimen.baseSource('react')).toBe(source)
		expect(specimen.ephemeral('react')).toBeNull()
	})

	it('supports live ephemeral editing, unified diff, copy prompt, reset, save, and error recovery in dev mode', async () => {
		const copied = captureClipboard()
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makePlaygroundPostJson())

		const { ctx } = await openDev('docs/docs-button.html', { postJson })
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// No human code-editor tab or textarea
		expect(document.querySelector('[data-playground-source]')).toBeNull()

		// Agent edits via editExample -> mounts ephemeral preview, updates Diff Live edits + visual diff
		await ctx.editExample(
			ID,
			'export default function Basic({ label = "Edited label" }) { return <button>{label}</button> }',
			{ css: 'button { border-radius: 999px; }' },
		)
		expect(sent().some(m => m.type === 'glimpse:mount-ephemeral')).toBe(true)
		expect(postJson).toHaveBeenCalledWith(
			'/__glimpse/ephemeral',
			expect.objectContaining({ exampleId: ID, framework: 'react' }),
		)

		ctx.openDrawer('diff')
		expect(ctx.diff.mode).toBe('live')
		expect(document.querySelector('[data-live-diff]')).not.toBeNull()
		expect(document.querySelector('[data-playground-diff]')?.textContent).toContain('--- a/')
		const livePanel = must(document.querySelector('ui-tabs-panel[value="diff"]'))
		expect(livePanel.querySelectorAll('.expandable-card summary svg')).toHaveLength(2)
		expect(livePanel.querySelector('.a11y-impact, .a11y-rule')).toBeNull()
		expect(livePanel.textContent).toContain('CSS overrides remain temporary')

		const saveBtn = must(document.querySelector<HTMLButtonElement>('[data-playground-save]'))
		const resetBtn = must(document.querySelector<HTMLButtonElement>('[data-playground-reset]'))
		const copyBtn = must(document.querySelector<HTMLButtonElement>('[data-playground-copy-prompt]'))
		expect(saveBtn.disabled).toBe(false)
		expect(saveBtn.textContent).toBe('Save source')
		expect(resetBtn.disabled).toBe(false)

		copyBtn.click()
		await ctx.loadDiff()
		expect(document.querySelector('[data-playground-copy-prompt]')).toBe(copyBtn)
		await vi.waitFor(() => expect(copyBtn.dataset['copied']).toBe('true'))
		expect(copied).toHaveLength(1)
		expect(copyBtn.querySelector('.copy-check')).not.toBeNull()
		expect(copied[0]).toContain('```diff')
		expect(copied[0]).toContain('```css')
		expect(copied[0]).toContain('docs/examples/Basic.tsx')

		runCommand(ctx, 'agent:prompt-use-app')
		expect(copied.at(-1)).toContain('function Basic({ label = "Edited label" })')
		expect(copied.at(-1)).toContain('```css\nbutton { border-radius: 999px; }\n```')

		// Reset clears ephemeral edit and broadcasts reset to dev server
		resetBtn.click()
		await vi.waitFor(() =>
			expect(postJson).toHaveBeenCalledWith(
				'/__glimpse/ephemeral',
				expect.objectContaining({ exampleId: ID, framework: 'react', reset: true }),
			),
		)
		await vi.waitFor(() =>
			expect(
				must(document.querySelector<HTMLButtonElement>('[data-playground-save]')).disabled,
			).toBe(true),
		)

		// Incoming SSE/BroadcastChannel ephemeral event hot-swaps another tab live
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'react',
					source:
						'export default function Basic({ label = "Synced label" }) { return <button>{label}</button> }',
					css: '',
					entryUrl: '/__glimpse/ephemeral/fedcba9876543210fedcba98.js',
					cssUrl: null,
					controls: [{ name: 'label', type: 'string', default: 'Synced label' }],
				},
			}),
		)
		await vi.waitFor(() =>
			expect(sent()).toContainEqual(
				expect.objectContaining({
					type: 'glimpse:mount-ephemeral',
					entryUrl: '/__glimpse/ephemeral/fedcba9876543210fedcba98.js',
				}),
			),
		)

		// Save to disk works from Diff Live edits
		const saveAfterSync = must(document.querySelector<HTMLButtonElement>('[data-playground-save]'))
		expect(saveAfterSync.disabled).toBe(false)
		saveAfterSync.click()
		await vi.waitFor(() =>
			expect(postJson).toHaveBeenCalledWith(
				'/__glimpse/save-source',
				expect.objectContaining({ exampleId: ID, framework: 'react' }),
			),
		)
		await vi.waitFor(() =>
			expect(
				must(document.querySelector<HTMLButtonElement>('[data-playground-save]')).disabled,
			).toBe(true),
		)
	})

	it('shows Live edits with Copy prompt and Reset without Save source or Accept baseline in static mode', async () => {
		const { ctx } = await open('docs/docs-button.html')
		ctx.openDrawer('diff')
		ctx.setDiffMode('live')
		expect(document.querySelector('[data-playground-save]')).toBeNull()
		expect(document.querySelector('[data-accept-baseline]')).toBeNull()
		expect(document.querySelector('[data-playground-reset]')).not.toBeNull()
		expect(document.querySelector('[data-playground-copy-prompt]')).not.toBeNull()
	})

	it('exposes window.$glimpse DevTools API with full workbench parity and cleans it up on dispose', async () => {
		const report = {
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/ab/1.webp', after: 'img/cd/2.webp' },
					behavior: { before: 'button "A"', after: 'button "B"' },
				},
			],
		}
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makeDevToolsPostJson())

		const instance = await openDev('docs/docs-button.html', {
			fetchJson: makeDiffAndSourceFetch(report),
			postJson,
		})
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		const api = must(window.$glimpse)
		const listed = await api.list('button')
		expect(listed.components[0]?.id).toBe('docs-button')

		const env = await api.env({ theme: 'dark', viewport: 'mobile' })
		expect(env).toMatchObject({ theme: 'dark', viewport: 'mobile' })

		const props = await api.props({ label: 'From console' })
		expect(props).toMatchObject({ label: 'From console' })

		const ax = await api.ax()
		expect(ax.focus?.name).toBe('Press me 1')

		vi.spyOn(frame(), 'getBoundingClientRect').mockReturnValue(mockRect(0, 100))
		const audit = await api.a11y()
		expect(audit.passes).toBe(18)

		const run = await api.state('Pressed')
		expect(run.ok).toBe(true)

		await api.edit('export default () => <button>Console</button>')
		const src = await api.source()
		expect(src.modified).toBe(true)
		expect(src.source).toBe('export default () => <button>Console</button>')

		const delta = await api.prompt()
		expect(delta.hasChanges).toBe(true)
		expect(delta.prompt).toContain('```diff')

		const saved = await must(api.saveEdit)()
		expect(saved).toEqual({ ok: true, file: 'docs/examples/Basic.tsx' })

		const diffBefore = await api.diff()
		expect(diffBefore.entries?.[0]?.id).toBe(`${ID}::react::light-ltr`)

		const accepted = await must(api.acceptBaseline)(`${ID}::react::light-ltr`)
		expect(accepted.counts).toEqual({ changed: 0, added: 0, removed: 0, unchanged: 1 })

		instance.dispose()
		app = undefined
		expect(window.$glimpse).toBeUndefined()
	})

	it('renders one-click Accept baseline in dev Diff view, updates in place, and hides it in static mode', async () => {
		const report = {
			schema: 1,
			base: 'baseline',
			head: 'current',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					states: [
						{
							name: 'Open',
							status: 'passed',
							visual: { before: 'img/ab/open.webp', after: 'img/cd/open.webp' },
						},
					],
					visual: { before: 'img/ab/1.webp', after: 'img/cd/2.webp' },
					behavior: { before: 'button "Old"', after: 'button "New"' },
				},
			],
		}
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(() =>
			Promise.resolve({
				ok: true,
				status: 200,
				data: {
					accepted: {
						example: ID,
						framework: 'react',
						environment: 'light-ltr',
						status: 'unchanged',
						visual: null,
						behavior: null,
					},
					report: {
						schema: 1,
						base: 'baseline',
						head: 'current',
						entries: [
							{
								example: ID,
								framework: 'react',
								environment: 'light-ltr',
								status: 'unchanged',
								visual: null,
								behavior: null,
							},
						],
					},
					counts: { changed: 0, added: 0, removed: 0, unchanged: 1 },
				},
			}),
		)

		// Static mode omits Accept baseline controls
		const staticApp = await open('docs/docs-button.html', () => Promise.resolve(report))
		staticApp.ctx.openDrawer('diff')
		await staticApp.ctx.loadDiff()
		const picker = must(
			document.querySelector<HTMLSelectElement>('select[aria-label="Captured state"]'),
		)
		picker.value = 'Open'
		picker.dispatchEvent(new Event('change'))
		expect(
			Array.from(
				document.querySelectorAll<HTMLImageElement>('.diff-body img'),
				img => new URL(img.src).pathname,
			),
		).toEqual(['/img/ab/open.webp', '/img/cd/open.webp'])
		expect(document.querySelector('[data-accept-baseline]')).toBeNull()
		expect(document.querySelector('[data-accept-baseline-item]')).toBeNull()
		expect(document.querySelector('[data-accept-baseline-all]')).toBeNull()
		staticApp.dispose()
		app = undefined

		// Dev mode shows Accept baseline and updates in place preserving selection
		const { ctx } = await openDev('docs/docs-button.html', {
			fetchJson: () => Promise.resolve(report),
			postJson,
		})
		ctx.openDrawer('diff')
		await ctx.loadDiff()
		const acceptBtn = must(document.querySelector<HTMLButtonElement>('[data-accept-baseline]'))
		expect(acceptBtn.hidden).toBe(false)
		expect(document.querySelector('[data-accept-baseline-item]')).not.toBeNull()

		acceptBtn.click()
		await vi.waitFor(() => expect(ctx.diff.selected?.status).toBe('unchanged'))
		expect(postJson).toHaveBeenCalledWith('/__glimpse/accept-baseline', {
			id: `${ID}::react::light-ltr`,
		})
		expect(acceptBtn.hidden).toBe(true)
		expect(document.querySelector('.diff-accept-feedback')?.textContent).toBe('Baseline accepted')
	})

	it('preserves control overrides on glimpse_run_state by default, clears them with resetControls: true, and resets via glimpse_reset_controls', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)
		const specimen = must(ctx.specimens.get(ID))
		ctx.openDrawer('controls')

		// Apply a control override via WebMCP
		const setRes = await ctx.callTool('glimpse_set_controls', {
			example: ID,
			props: { label: 'Custom' },
		})
		expect(setRes.ok).toBe(true)
		expect(canvas.props).toMatchObject({ label: 'Custom' })

		// Default glimpse_run_state preserves overrides across remount
		win.postMessage.mockClear()
		const keepRes = await ctx.callTool('glimpse_run_state', {
			example: ID,
			state: 'Pressed',
		})
		expect(keepRes.ok).toBe(true)
		expect(sent().map(m => m.type)).toContain('glimpse:mount')
		expect(sent()).toContainEqual({ type: 'glimpse:set-props', props: { label: 'Custom' } })
		expect(canvas.props).toMatchObject({ label: 'Custom' })

		// resetControls: true clears overrides before remounting and replaying
		win.postMessage.mockClear()
		const resetRunRes = await ctx.callTool('glimpse_run_state', {
			example: ID,
			state: 'Pressed',
			resetControls: true,
		})
		expect(resetRunRes.ok).toBe(true)
		expect(sent().map(m => m.type)).toContain('glimpse:mount')
		expect(sent().filter(m => m.type === 'glimpse:set-props')).toEqual([])
		expect(canvas.props).toMatchObject({ label: 'Press me' })
		const labelInput = () =>
			must(document.querySelector<HTMLInputElement>('.signature input.text-input'))
		expect(labelInput().value).toBe('Press me')

		// Set an override again, then reset via glimpse_reset_controls
		await ctx.callTool('glimpse_set_controls', {
			example: ID,
			props: { label: 'Temporary' },
		})
		expect(labelInput().value).toBe('Temporary')
		win.postMessage.mockClear()
		const resetToolRes = await ctx.callTool('glimpse_reset_controls', { example: ID })
		expect(resetToolRes.ok).toBe(true)
		expect(resetToolRes.result).toEqual({
			example: ID,
			props: { label: 'Press me', size: 'md', disabled: false },
		})
		expect(sent().map(m => m.type)).toContain('glimpse:reset-props')
		expect(labelInput().value).toBe('Press me')

		// Subsequent remount does not re-apply cleared overrides
		win.postMessage.mockClear()
		await specimen.remount()
		expect(sent().filter(m => m.type === 'glimpse:set-props')).toEqual([])
	})

	it('keeps declared defaults separate from overrides across ephemeral edits so reset restores declared defaults', async () => {
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(() =>
			Promise.resolve({
				ok: true,
				status: 200,
				data: {
					entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
					cssUrl: null,
					controls: [
						{ name: 'label', type: 'string', default: 'Declared' },
						{ name: 'hint', type: 'string' },
					],
				},
			}),
		)
		const { ctx } = await openDev('docs/docs-button.html', { postJson })
		const win = spyFrame()
		const canvas = respondLikeCanvas(win)
		loaded(win)

		// Apply an override before editing
		await ctx.callTool('glimpse_set_controls', { example: ID, props: { label: 'Override' } })
		expect(canvas.props).toMatchObject({ label: 'Override' })

		// Edit example: mount-ephemeral must receive ONLY declared defaults (no baked-in override, no null for hint)
		win.postMessage.mockClear()
		const edited = await ctx.editExample(ID, 'export default () => <button>Declared</button>')
		const mountMsg = sent().find(m => m.type === 'glimpse:mount-ephemeral')
		expect(mountMsg).toMatchObject({
			type: 'glimpse:mount-ephemeral',
			props: { label: 'Declared' },
		})
		expect(edited.props).toMatchObject({ label: 'Override' })

		// Reset must restore the declared default, NOT the override
		const reset = await ctx.callTool('glimpse_reset_controls', { example: ID })
		expect(reset.ok).toBe(true)
		expect(reset.result).toEqual({ example: ID, props: { label: 'Declared' } })
		expect(canvas.props).toEqual({ label: 'Declared' })
	})

	it('exposes sandboxed glimpse_edit_example while omitting dev-only tools on static builds, and omits persistence methods on static $glimpse', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		expect(ctx.tools.map(t => t.name)).toContain('glimpse_edit_example')
		expect(ctx.tools.map(t => t.name)).not.toContain('glimpse_accept_baseline')
		expect(ctx.tools.map(t => t.name)).toContain('glimpse_get_preview_html')

		const editTool = must(ctx.tools.find(t => t.name === 'glimpse_edit_example'))
		expect(editTool.description).toMatch(/sandbox|ephemeral/i)

		const api = must(window.$glimpse)
		expect(typeof api.edit).toBe('function')
		expect(typeof api.resetEdit).toBe('function')
		expect(typeof api.prompt).toBe('function')
		expect(typeof api.copyPrompt).toBe('function')
		expect('saveEdit' in api).toBe(false)
		expect('acceptBaseline' in api).toBe(false)
		expect('acceptBaselines' in api).toBe(false)

		const viaTool = await ctx.callTool('glimpse_get_preview_html', { example: ID })
		expect(viaTool.ok).toBe(true)
		expect(viaTool.result).not.toHaveProperty('css')
		expect(viaTool.result).not.toHaveProperty('document')
		expect(viaTool.result).toMatchObject({
			example: ID,
			framework: 'react',
			html: '<button>Press me</button>',
			width: 120,
			height: 36,
			truncated: false,
		})
		const viaApi = await must(window.$glimpse).previewHtml(ID)
		expect(viaApi.document).toContain('<!doctype html>')
		expect(viaApi.document).toContain('<div id="glimpse-root"><button>Press me</button></div>')
		expect(viaApi.document).toContain('button { border-radius: 6px; }')

		// Zero-flag WebMCP fallback on window.$glimpse
		const tools = must(window.$glimpse).tools
		expect(tools.map(t => t.name)).toContain('glimpse_batch')
		const batchViaWindow = await must(window.$glimpse).call('glimpse_batch', {
			steps: [{ tool: 'glimpse_list_components', args: {} }],
		})
		expect(ctx.calls[0]).toMatchObject({ tool: 'glimpse_batch', source: 'agent', ok: true })
		expect(batchViaWindow).toMatchObject({ ok: true, completed: 1, total: 1 })
		expect(await must(window.$glimpse).call('glimpse_nope')).toEqual({
			error: 'Unknown tool "glimpse_nope"; inspect window.$glimpse.tools',
		})
	})

	it('dedupes self-echo during in-flight editExample, honors reset mid-mount, reconciles snapshot, and rejects foreign URLs', async () => {
		const entryUrl = '/__glimpse/ephemeral/0123456789abcdef01234567.js'
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(() =>
			Promise.resolve({
				ok: true,
				status: 200,
				data: {
					entryUrl,
					cssUrl: null,
					controls: [{ name: 'label', type: 'string', default: 'Echo' }],
				},
			}),
		)
		const { ctx } = await openDev('docs/docs-button.html', { postJson })
		const win = spyFrame()
		const deferred = attachDeferredMountCanvas(win)
		loaded(win)

		// Start editExample and pause while mountEphemeral is in flight
		const pendingEdit = ctx.editExample(ID, 'export default () => <button>Echo</button>')
		await vi.waitFor(() => expect(deferred.mountCount).toBe(1))

		// Simulate SSE self-echo arriving mid-mount with the same entryUrl
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'react',
					source: 'export default () => <button>Echo</button>',
					css: '',
					entryUrl,
					cssUrl: null,
					controls: [{ name: 'label', type: 'string', default: 'Echo' }],
				},
			}),
		)
		expect(deferred.mountCount).toBe(1)
		deferred.releaseNext()
		const edited = await pendingEdit
		expect(edited.entryUrl).toBe(entryUrl)
		expect(deferred.mountCount).toBe(1)

		// Foreign and traversal entryUrls are silently rejected
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'react',
					source: 'evil',
					css: '',
					entryUrl: 'https://evil.test/x.js',
					cssUrl: null,
					controls: [],
				},
			}),
		)
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'react',
					source: 'evil',
					css: '',
					entryUrl: '/__glimpse/ephemeral/../x.js',
					cssUrl: null,
					controls: [],
				},
			}),
		)
		expect(deferred.mountCount).toBe(1)

		// Snapshot with empty active list reconciles and resets existing edit
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: { kind: 'snapshot', active: [] },
			}),
		)
		await vi.waitFor(() => expect(must(ctx.specimens.get(ID)).ephemeral('react')).toBeNull())

		// A reset arriving while a remote apply is still mounting cancels the in-flight mount
		const entryUrl2 = '/__glimpse/ephemeral/abcdef0123456789abcdef01.js'
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'react',
					source: 'export default () => <button>Racing</button>',
					css: '',
					entryUrl: entryUrl2,
					cssUrl: null,
					controls: [],
				},
			}),
		)
		await vi.waitFor(() => expect(deferred.mountCount).toBe(2))
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: { kind: 'reset', exampleId: ID, framework: 'react' },
			}),
		)
		deferred.releaseNext()
		await vi.waitFor(() => expect(must(ctx.specimens.get(ID)).ephemeral('react')).toBeNull())
	})

	it('marks dock inert when narrow drawer opens, closes nav on wide-to-narrow resize, and reuses live diff frames across modes', async () => {
		const media = mockNarrowMedia(false)
		try {
			const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makeDevToolsPostJson())
			const { ctx } = await openDev('docs/docs-button.html', { postJson })
			const win = spyFrame()
			respondLikeCanvas(win)
			loaded(win)

			// Start wide with both nav and drawer open, then resize to narrow -> nav closes and dock becomes inert
			ctx.store.set({ nav: true })
			ctx.openDrawer('controls')
			expect(ctx.store.get().nav).toBe(true)
			expect(ctx.store.get().drawer).toBe('controls')

			media.setNarrow(true)
			expect(ctx.store.get().nav).toBe(false)
			expect(must(document.querySelector<HTMLElement>('.dock')).inert).toBe(true)

			ctx.closeDrawer()
			expect(must(document.querySelector<HTMLElement>('.dock')).inert).toBe(false)

			// Switching between Split and Swipe in live diff reuses the same two iframes
			media.setNarrow(false)
			await ctx.editExample(ID, 'export default () => <button>Live reuse</button>')
			ctx.openDrawer('diff')
			const stage = must(document.querySelector<HTMLElement>('[data-live-diff]'))
			const style = document.createElement('style')
			style.textContent = await readFile(path.join(site, 'shell/shell.css'), 'utf8')
			document.head.append(style)
			onTestFinished(() => style.remove())
			ctx.store.set({ viewport: 'mobile' })
			expect(getComputedStyle(stage).width).toBe('375px')
			const framesBefore = Array.from(stage.querySelectorAll('iframe'))
			expect(framesBefore.length).toBe(2)
			const after = fakeWindow(must(framesBefore[1]))
			respondLikeCanvas(after).failMount = true
			loaded(after)
			await vi.waitFor(() =>
				expect(
					document.querySelector('.diff-header [role="alert"]:not([hidden])')?.textContent,
				).toContain('Ephemeral chunk failed to load'),
			)
			vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(mockRect(0, 100))
			stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, clientX: 50 }))
			stage.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }))
			expect(document.querySelector('.diff-slider')?.getAttribute('aria-valuetext')).toBe(
				'25% Disk, 75% Live',
			)
			must(
				document.querySelector<HTMLElement>(
					'.diff-toolbar ui-segmented-control-item[value="side"]',
				),
			).click()
			expect(stage.dataset['mode']).toBe('side')
			expect(getComputedStyle(stage).width).toBe('375px')
			const columns = () =>
				getComputedStyle(stage).getPropertyValue('grid-template-columns').replaceAll(' ', '')
			expect(columns()).toBe('repeat(2,375px)')
			must(
				document.querySelector<HTMLElement>(
					'.diff-toolbar ui-segmented-control-item[value="onion"]',
				),
			).click()
			expect(stage.dataset['mode']).toBe('onion')
			expect(getComputedStyle(stage).width).toBe('375px')
			ctx.store.set({ viewport: 'fluid' })
			must(
				document.querySelector<HTMLElement>(
					'.diff-toolbar ui-segmented-control-item[value="side"]',
				),
			).click()
			expect(columns()).toBe('repeat(2,minmax(0,1fr))')
			expect(document.querySelector('.diff-slider')).toBeNull()

			const swipeItem = must(
				document.querySelector<HTMLElement>(
					'.diff-toolbar ui-segmented-control-item[value="swipe"]',
				),
			)
			swipeItem.click()
			const framesAfter = Array.from(
				must(document.querySelector<HTMLElement>('[data-live-diff]')).querySelectorAll('iframe'),
			)
			expect(framesAfter.length).toBe(2)
			expect(framesAfter[0]).toBe(framesBefore[0])
			expect(framesAfter[1]).toBe(framesBefore[1])
		} finally {
			media.restore()
		}
	})

	it('renders Accept all (N) in dev Diff panel for multiple changed entries, sends one batched POST, and updates the UI', async () => {
		const report = {
			schema: 1,
			base: 'baseline',
			head: 'current',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/ab/1.webp', after: 'img/cd/2.webp' },
					behavior: { before: 'button "Old"', after: 'button "New"' },
				},
				{
					example: ID,
					framework: 'react',
					environment: 'dark-ltr',
					status: 'added',
					visual: { before: null, after: 'img/ef/3.webp' },
					behavior: { before: '', after: 'button "Dark"' },
				},
				{
					example: ID,
					framework: 'wc',
					environment: 'light-ltr',
					status: 'unchanged',
					visual: null,
					behavior: null,
				},
			],
		}
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makeBatchAcceptPostJson())
		postJson.mockResolvedValueOnce({ ok: false, status: 429, data: { error: 'Queue full' } })

		// Static mode omits Accept all even with multiple changed entries
		const staticApp = await open('docs/docs-button.html', () => Promise.resolve(report))
		staticApp.ctx.openDrawer('diff')
		await staticApp.ctx.loadDiff()
		expect(document.querySelector('[data-accept-baseline-all]')).toBeNull()
		await expect(staticApp.ctx.acceptBaselines([`${ID}::react::light-ltr`])).rejects.toThrow(
			/glimpse dev/,
		)
		staticApp.dispose()
		app = undefined

		// Dev mode shows Accept all (2) and recovers cleanly on error before succeeding on retry
		const { ctx } = await openDev('docs/docs-button.html', {
			fetchJson: () => Promise.resolve(report),
			postJson,
		})
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		const acceptAllBtn = must(
			document.querySelector<HTMLButtonElement>('[data-accept-baseline-all]'),
		)
		expect(acceptAllBtn.textContent).toContain('Accept all (2)')

		// First click fails with 429 -> alert shown and button re-enabled
		acceptAllBtn.click()
		await vi.waitFor(() => expect(acceptAllBtn.disabled).toBe(false))
		expect(document.querySelector('ui-tabs-panel[value="diff"] .panel-error')?.textContent).toBe(
			'Queue full',
		)

		// While an Accept all request is in flight across a diff re-render, the newly rendered button stays disabled
		let releaseRetry!: (res: { ok: boolean; status: number; data: unknown }) => void
		const batchHandler = makeBatchAcceptPostJson()
		postJson.mockClear()
		postJson.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseRetry = resolve
				}),
		)
		acceptAllBtn.click()
		expect(acceptAllBtn.disabled).toBe(true)
		ctx.setDiffScope('all')
		const rerenderedAcceptAllBtn = must(
			document.querySelector<HTMLButtonElement>('[data-accept-baseline-all]'),
		)
		expect(rerenderedAcceptAllBtn).not.toBe(acceptAllBtn)
		expect(rerenderedAcceptAllBtn.disabled).toBe(true)
		expect(rerenderedAcceptAllBtn.textContent).toContain('Accepting…')
		rerenderedAcceptAllBtn.click()
		expect(postJson).toHaveBeenCalledTimes(1)

		releaseRetry(
			await batchHandler('/__glimpse/accept-baseline', {
				ids: [`${ID}::react::light-ltr`, `${ID}::react::dark-ltr`],
			}),
		)
		await vi.waitFor(() => expect(document.querySelector('[data-accept-baseline-all]')).toBeNull())
		expect(postJson).toHaveBeenCalledTimes(1)
		expect(postJson).toHaveBeenCalledWith('/__glimpse/accept-baseline', {
			ids: [`${ID}::react::light-ltr`, `${ID}::react::dark-ltr`],
		})
		expect(document.querySelector('[data-accept-baseline-item]')).toBeNull()
		expect(ctx.diff.report?.entries.every(e => e.status === 'unchanged')).toBe(true)

		// $glimpse.acceptBaselines delegates to ctx.acceptBaselines
		postJson.mockClear()
		const viaApi = await must(must(window.$glimpse).acceptBaselines)([
			`${ID}::react::light-ltr`,
			`${ID}::react::dark-ltr`,
		])
		expect(viaApi.accepted).toHaveLength(2)
		expect(postJson).toHaveBeenCalledTimes(1)
	})
})

function makeIsolatedDevFetch(
	fetchCalls: { url: string; init: RequestInit | undefined }[],
): typeof fetch {
	return (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		fetchCalls.push({ url, init })
		if (url.endsWith('.css')) return Promise.resolve(new Response(url))
		if (url === '/__glimpse/ephemeral') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
						cssUrl: null,
						controls: [{ name: 'label', type: 'string', default: 'Isolated' }],
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			)
		}
		if (url === '/__glimpse/save-source') {
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, file: 'docs/examples/Basic.tsx' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
			)
		}
		if (url === '/__glimpse/accept-baseline') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						accepted: {
							example: ID,
							framework: 'react',
							environment: 'light-ltr',
							status: 'unchanged',
							visual: null,
							behavior: null,
						},
						report: {
							schema: 1,
							base: 'baseline',
							head: 'current',
							entries: [
								{
									example: ID,
									framework: 'react',
									environment: 'light-ltr',
									status: 'unchanged',
									visual: null,
									behavior: null,
								},
							],
						},
						counts: { changed: 0, added: 0, removed: 0, unchanged: 1 },
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			)
		}
		return Promise.resolve(new Response('Not found', { status: 404 }))
	}
}

function dispatchCanvasFrom(
	win: ReturnType<typeof fakeWindow>,
	origin: string,
	message: CanvasMessage,
) {
	const event = new MessageEvent('message', { data: message, origin })
	Object.defineProperty(event, 'source', { value: win })
	window.dispatchEvent(event)
}

function attachCrossOriginCanvas(win: ReturnType<typeof fakeWindow>, previewOrigin: string) {
	win.postMessage.mockImplementation((message, targetOrigin) => {
		expect(targetOrigin).toBe(previewOrigin)
		const m = decodeHostMessage(message)
		if (!m) return
		queueMicrotask(() => {
			if (m.type === 'glimpse:mount-ephemeral') {
				dispatchCanvasFrom(win, previewOrigin, {
					type: 'glimpse:ready',
					id: m.id,
					framework: m.framework,
					props: m.props,
					requestId: m.requestId ?? null,
					agent: false,
				})
			}
		})
	})
}

function createDevReloadHarness() {
	const sseListeners = new Map<string, ((event: { data: string }) => void)[]>()
	const closed = vi.fn<() => void>()
	class FakeEventSource {
		url: string
		constructor(url: string) {
			this.url = url
		}
		addEventListener(type: string, fn: (event: { data: string }) => void) {
			const list = sseListeners.get(type) ?? []
			list.push(fn)
			sseListeners.set(type, list)
		}
		close() {
			closed()
		}
	}
	const posted: unknown[] = []
	class FakeBroadcastChannel {
		name: string
		constructor(name: string) {
			this.name = name
		}
		addEventListener() {}
		postMessage(message: unknown) {
			posted.push(message)
		}
	}
	const reload = vi.fn<() => void>()
	const dispatched: unknown[] = []
	const sandbox: Record<string, unknown> = {
		BroadcastChannel: FakeBroadcastChannel,
		EventSource: FakeEventSource,
		CustomEvent,
		navigator: {},
		location: { reload },
		addEventListener: () => {},
		dispatchEvent: (event: Event) => {
			if (event instanceof CustomEvent) dispatched.push(event.detail)
			return true
		},
	}
	sandbox['self'] = sandbox
	sandbox['top'] = sandbox
	sandbox['window'] = sandbox
	return {
		sandbox,
		reload,
		closed,
		posted,
		dispatched,
		emitSnapshot(payload: Record<string, unknown>) {
			for (const listener of sseListeners.get('snapshot') ?? []) {
				listener({ data: JSON.stringify(payload) })
			}
		},
	}
}

describe('cross-origin preview isolation and dev token', () => {
	it('isolates dev previews onto previewOrigin, validates cross-origin postMessage, and sends X-Glimpse-Token on dev POSTs', async () => {
		const previewOrigin = 'http://127.0.0.1:54321'
		const devToken = 'b'.repeat(48)
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const decoded = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)

		const fetchCalls: { url: string; init: RequestInit | undefined }[] = []
		const originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn<typeof fetch>(makeIsolatedDevFetch(fetchCalls))
		try {
			app = createApp({
				page: { ...decoded, dev: true, previewOrigin, devToken },

				data,
				storage: null,
				mount: must(document.getElementById('glimpse-app')),
				devFeature: createDevFeature(),
				fetchJson: readSiteSourceJson,
			})
			const css = must(data.examples[ID]?.variants.find(v => v.framework === 'react')?.css)
			expect(
				await must(window.$glimpse).call('glimpse_get_source', { example: ID, includeCss: true }),
			).toMatchObject({ css: previewOrigin + '/' + css })
			const iframeEl = frame()
			expect(iframeEl.getAttribute('src')).toBe(`${previewOrigin}/canvas.html#id=${ID}&fw=react`)
			expect(app.ctx.specimens.get(ID)?.canvasUrl()).toBe(
				previewOrigin + '/canvas.html?id=' + ID + '&fw=react',
			)
			const win = spyFrame()

			// Messages from shell origin or foreign origin are ignored by bridge
			dispatchCanvasFrom(win, window.location.origin, {
				type: 'glimpse:ready',
				id: ID,
				framework: 'react',
				props: { label: 'Spoofed' },
				requestId: null,
				agent: false,
			})
			dispatchCanvasFrom(win, 'http://evil.test:54321', {
				type: 'glimpse:ready',
				id: ID,
				framework: 'react',
				props: { label: 'Evil' },
				requestId: null,
				agent: false,
			})
			expect(app.ctx.bridge.info(iframeEl)?.ready).toBe(false)

			// Messages from previewOrigin are accepted and outbound posts target previewOrigin
			attachCrossOriginCanvas(win, previewOrigin)
			dispatchCanvasFrom(win, previewOrigin, {
				type: 'glimpse:ready',
				id: ID,
				framework: 'react',
				props: { label: 'Press me', size: 'md', disabled: false },
				requestId: null,
				agent: false,
			})
			expect(app.ctx.bridge.info(iframeEl)?.ready).toBe(true)
			expect(win.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'glimpse:set-env' }),
				previewOrigin,
			)

			// Dev POST calls include X-Glimpse-Token header
			await app.ctx.editExample(ID, 'export default () => <button>Isolated</button>')

			// Live diff iframes also use previewOrigin
			app.ctx.openDrawer('diff')
			const liveFrames = Array.from(
				must(document.querySelector<HTMLElement>('[data-live-diff]')).querySelectorAll('iframe'),
			)
			expect(liveFrames.length).toBe(2)
			for (const liveFrame of liveFrames) {
				expect(liveFrame.getAttribute('src')).toMatch(
					new RegExp(`^${previewOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/canvas\\.html\\?`),
				)
			}

			await app.ctx.saveEdit(ID)
			await app.ctx.acceptBaseline(`${ID}::react::light-ltr`)
			const [mirror, style, ...posts] = fetchCalls
			expect(style?.url).toBe(previewOrigin + '/' + css)
			expect(new Headers(style?.init?.headers).has('x-glimpse-token')).toBe(false)
			expect(mirror?.url).toBe('../docs/docs-button.md')
			expect(new Headers(mirror?.init?.headers).has('x-glimpse-token')).toBe(false)
			expect(posts.map(c => c.url)).toEqual([
				'/__glimpse/ephemeral',
				'/__glimpse/save-source',
				'/__glimpse/accept-baseline',
			])
			for (const call of posts) {
				expect(new Headers(call.init?.headers).get('x-glimpse-token')).toBe(devToken)
			}
		} finally {
			globalThis.fetch = originalFetch
		}
	})

	it('reloads open dev tabs and broadcasts reload when SSE snapshot sessionId changes on server restart', async () => {
		const config = await loadConfig({ root: site })
		const html = renderIndex([], {
			config,
			dev: true,
			assets: { script: 'shell/shell.js', style: 'shell/shell.css', dataVersion: 'deadbeef' },
		})
		const reloadScript = must(
			/<script type="module">(if\(self===top\)[\s\S]*?)<\/script>/.exec(html)?.[1],
		)
		const harness = createDevReloadHarness()
		runInNewContext(reloadScript, harness.sandbox)

		// Initial snapshot records sessionId without reloading
		harness.emitSnapshot({ kind: 'snapshot', sessionId: 'aaaa1111', active: [] })
		expect(harness.reload).not.toHaveBeenCalled()
		expect(harness.dispatched).toHaveLength(1)

		// Reconnecting to the same dev server process does not reload
		harness.emitSnapshot({ kind: 'snapshot', sessionId: 'aaaa1111', active: [] })
		expect(harness.reload).not.toHaveBeenCalled()

		// A new sessionId after glimpse dev restarts triggers reload and notifies sibling tabs
		harness.emitSnapshot({ kind: 'snapshot', sessionId: 'bbbb2222', active: [] })
		expect(harness.reload).toHaveBeenCalledTimes(1)
		expect(harness.closed).toHaveBeenCalledTimes(1)
		expect(harness.posted).toContain('reload')
	})

	it('cancels an in-flight static edit when resetEdit is called during compilation', async () => {
		const originalFetch = globalThis.fetch
		const deferred = makeDeferredPlaygroundFetch()
		globalThis.fetch = deferred.fetch
		try {
			const { ctx } = await open('docs/docs-button.html', deferred.fetchJson)
			const win = spyFrame()
			respondLikeCanvas(win)
			loaded(win)

			const pendingEdit = ctx.editExample(ID, 'export default function Basic() { return null }')
			await vi.waitFor(() => expect(deferred.ready()).toBe(true))
			await ctx.resetEdit(ID)
			deferred.release({
				schema: 1,
				runtime: 'chunks/runtime.js',
				css: [],
				a11y: null,
				variants: {
					[ID]: {
						react: { renderer: 'chunks/react-renderer.js', css: null, imports: {} },
					},
				},
			})
			await expect(pendingEdit).rejects.toThrow('Preview update was superseded')
			expect(must(ctx.specimens.get(ID)).ephemeral('react')).toBeNull()
		} finally {
			globalThis.fetch = originalFetch
		}
	})
})

function isPortLike(
	value: unknown,
): value is Pick<MessagePort, 'addEventListener' | 'start' | 'postMessage'> {
	return (
		typeof value === 'object' &&
		value !== null &&
		'postMessage' in value &&
		typeof value.postMessage === 'function' &&
		'addEventListener' in value &&
		typeof value.addEventListener === 'function' &&
		'start' in value &&
		typeof value.start === 'function'
	)
}

function attachSandboxPortHarness(stageEl: Element) {
	const portMessages: HostMessage[] = []
	let sandboxMounts = 0
	const observer = new MutationObserver(() => {
		const currentFrame = frame()
		if (currentFrame.getAttribute('sandbox') !== 'allow-scripts') return
		if (Reflect.get(currentFrame, '__hooked')) return
		Reflect.set(currentFrame, '__hooked', true)
		sandboxMounts++
		const fakeWin = {
			postMessage(payload: unknown, _origin: string, transfer?: Transferable[]) {
				if (
					typeof payload !== 'object' ||
					payload === null ||
					!('type' in payload) ||
					payload.type !== 'glimpse:sandbox-init' ||
					!('nonce' in payload)
				) {
					return
				}
				const port = transfer?.[0]
				if (!isPortLike(port)) return
				port.addEventListener('message', (ev: MessageEvent) => {
					const raw: unknown = ev.data
					if (
						typeof raw === 'object' &&
						raw !== null &&
						'type' in raw &&
						raw.type === 'glimpse:sandbox-boot'
					) {
						port.postMessage({
							type: 'glimpse:ready',
							id: ID,
							framework: 'react',
							props: { label: 'Press me' },
							requestId: null,
							agent: false,
						})
						return
					}
					const decoded = decodeHostMessage(raw)
					if (!decoded) return
					portMessages.push(decoded)
					const requestId = 'requestId' in decoded ? (decoded.requestId ?? null) : null
					if (decoded.type === 'glimpse:set-css') {
						port.postMessage({
							type: 'glimpse:state',
							id: ID,
							framework: 'react',
							props: { label: 'Press me' },
							requestId,
						})
					} else if (decoded.type === 'glimpse:remount') {
						port.postMessage({
							type: 'glimpse:ready',
							id: ID,
							framework: 'react',
							props: { label: 'Press me' },
							requestId,
							agent: false,
						})
					} else if (decoded.type === 'glimpse:run-steps') {
						port.postMessage({
							type: 'glimpse:step',
							runId: decoded.runId,
							index: 0,
							ok: true,
							error: null,
						})
						port.postMessage({
							type: 'glimpse:run-complete',
							runId: decoded.runId,
							ok: true,
							inspection: { focus: null, nodes: [], truncated: false },
							tainted: false,
						})
					}
				})
				port.start()
				port.postMessage({ type: 'glimpse:sandbox-ack', nonce: payload.nonce })
			},
		}
		Object.defineProperty(currentFrame, 'contentWindow', { configurable: true, value: fakeWin })
		queueMicrotask(() => currentFrame.dispatchEvent(new Event('load')))
	})
	observer.observe(stageEl, { childList: true, subtree: true })
	return {
		portMessages,
		get sandboxMounts() {
			return sandboxMounts
		},
		disconnect: () => observer.disconnect(),
	}
}

function makePlaygroundJsonFetcher(manifest: unknown) {
	return (url: string): Promise<unknown> =>
		url.includes('glimpse-playground.json') ? Promise.resolve(manifest) : readSiteSourceJson(url)
}

function makeModelContextRecorder() {
	const registered: {
		name: string
		execute(input: unknown): Promise<unknown>
		signal?: AbortSignal
	}[] = []
	const context = {
		registerTool: (
			tool: { name: string; execute(input: unknown): Promise<unknown> },
			opts?: { signal?: AbortSignal },
		) => {
			registered.push({ ...tool, ...(opts?.signal ? { signal: opts.signal } : {}) })
			return Promise.resolve()
		},
	}
	return { registered, context }
}

describe('WebMCP ergonomics, token lookup, in-place sandbox updates, and eager boot', () => {
	it('targets the live Vue variant for audit, CSS-only edits and reset', async () => {
		const basic = must(data.examples[ID])
		const variants = structuredClone(basic.variants)
		const vue = must(variants.find(v => v.framework === 'vue'))
		vue.live = true
		const catalogue = { ...data, examples: { ...data.examples, [ID]: { ...basic, variants } } }
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>(makeDevToolsPostJson())
		await openDev('docs/docs-button.html', { catalogue, postJson })
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)
		const api = must(window.$glimpse)
		await api.open(ID, 'vue')
		vi.spyOn(frame(), 'getBoundingClientRect').mockReturnValue(mockRect(0, 100))
		expect(await api.call('glimpse_audit_a11y', { example: ID })).toMatchObject({
			framework: 'vue',
			passes: 18,
		})
		expect(await api.call('glimpse_edit_example', { example: ID, css: 'button{}' })).toMatchObject({
			framework: 'vue',
		})
		const vueSource = (await api.source(ID, 'vue')).source
		expect(vueSource).toContain('<template>')
		expect(postJson.mock.calls[0]?.[1]).toMatchObject({
			framework: 'vue',
			source: vueSource,
		})
		expect(await api.call('glimpse_reset_edit', { example: ID })).toEqual({ example: ID, ok: true })
		expect(postJson.mock.calls[1]?.[1]).toEqual({ exampleId: ID, framework: 'vue', reset: true })
		expect((await api.source(ID)).modified).toBe(false)
	})
	it('supports CSS-only glimpse_edit_example and $glimpse.edit in dev mode without source', async () => {
		const postedBodies: unknown[] = []
		const postJson = vi.fn<NonNullable<AppOptions['postJson']>>((_url, body) => {
			postedBodies.push(body)
			return Promise.resolve({
				ok: true,
				status: 200,
				data: {
					entryUrl: `/__glimpse/ephemeral/${String(postedBodies.length).padStart(24, 'a')}.js`,
					cssUrl: `/__glimpse/ephemeral/${String(postedBodies.length).padStart(24, 'b')}.css`,
					controls: [{ name: 'label', type: 'string', default: 'Press me' }],
				},
			})
		})
		const { ctx } = await openDev('docs/docs-button.html', { postJson })
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		const viaTool = await ctx.callTool('glimpse_edit_example', {
			example: ID,
			css: '.md { background: magenta; }',
		})
		expect(viaTool.ok).toBe(true)
		expect(postedBodies[0]).toMatchObject({
			exampleId: ID,
			framework: 'react',
			css: '.md { background: magenta; }',
			source: expect.stringContaining('Press me') as unknown,
		})

		// $glimpse.edit({ css }) and $glimpse.edit(undefined, { css }) also work without source
		const api = must(window.$glimpse)
		await api.edit({ css: '.md { background: purple; }' })
		expect(postedBodies[1]).toMatchObject({ css: '.md { background: purple; }' })

		await api.edit(undefined, { css: '.md { background: teal; }' })
		expect(postedBodies[2]).toMatchObject({ css: '.md { background: teal; }' })
	})

	it('updates sandbox CSS and remounts in-place over MessagePort without recreating the iframe', async () => {
		const playgroundManifest = {
			schema: 1,
			runtime: 'chunks/runtime.js',
			css: [],
			a11y: null,
			variants: {
				[ID]: {
					react: {
						renderer: 'chunks/react-renderer.js',
						css: null,
						imports: {
							react: 'chunks/pg-react.js',
							'react/jsx-runtime': 'chunks/pg-jsx.js',
							'./icon.svg': 'chunks/pg-icon.js',
						},
					},
				},
			},
		}
		const { ctx } = await open(
			'docs/docs-button.html',
			makePlaygroundJsonFetcher(playgroundManifest),
		)
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		const harness = attachSandboxPortHarness(must(document.querySelector(`#${ID} .specimen-stage`)))
		const originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn<typeof fetch>(mockChunkFetch)
		try {
			// First CSS-only edit mounts the sandbox iframe
			const first = await ctx.callTool('glimpse_edit_example', {
				example: ID,
				css: '.md { color: crimson; }',
			})
			expect(first.ok).toBe(true)
			const sandboxIframe = frame()
			expect(sandboxIframe.getAttribute('sandbox')).toBe('allow-scripts')
			expect(harness.sandboxMounts).toBe(1)

			// Second CSS-only edit updates CSS in-place over MessagePort without recreating the iframe
			const second = await ctx.callTool('glimpse_edit_example', {
				example: ID,
				css: '.md { color: magenta; }',
			})
			expect(second.ok).toBe(true)
			expect(frame()).toBe(sandboxIframe)
			expect(harness.sandboxMounts).toBe(1)
			expect(harness.portMessages.filter(m => m.type === 'glimpse:set-css')).toMatchObject([
				{ type: 'glimpse:set-css', css: '.md { color: magenta; }' },
			])

			// Running an interaction state remounts in-place via glimpse:remount without recreating the iframe
			const run = await ctx.callTool('glimpse_run_state', { example: ID, state: 'Pressed' })
			expect(run.ok).toBe(true)
			expect(frame()).toBe(sandboxIframe)
			expect(harness.sandboxMounts).toBe(1)
			expect(harness.portMessages.some(m => m.type === 'glimpse:remount')).toBe(true)
		} finally {
			harness.disconnect()
			globalThis.fetch = originalFetch
		}
	})

	it('fetches local variant CSS & tokensReferenced in glimpse_get_source, lists tokens, omits document in glimpse_get_preview_html, and shows $glimpse discoverability in WebMCP panel', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const page = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)
		app = createApp({
			page,
			data,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
			fetchJson: readSiteSourceJson,
			fetchText: () =>
				Promise.resolve(
					'.md { color: var(--cnvs-brand-action); padding: var(--cnvs-space-x4); border-color: var(--cnvs-brand-action); }',
				),
		})
		const { ctx } = app
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// glimpse_get_source with includeCss: true
		const src = await ctx.callTool('glimpse_get_source', { example: ID, includeCss: true })
		expect(src.ok).toBe(true)
		expect(src.result).toMatchObject({
			example: ID,
			framework: 'react',
			css: '.md { color: var(--cnvs-brand-action); padding: var(--cnvs-space-x4); border-color: var(--cnvs-brand-action); }',
			tokensReferenced: ['--cnvs-brand-action', '--cnvs-space-x4'],
		})

		// glimpse_list_tokens & $glimpse.tokens
		const tokTool = await ctx.callTool('glimpse_list_tokens', { query: 'magenta' })
		expect(tokTool.ok).toBe(true)
		expect(tokTool.result).toEqual({
			total: 1,
			returned: 1,
			tokens: [{ name: '--cnvs-base-magenta-500', value: '#d91f7a' }],
		})
		expect(await must(window.$glimpse).tokens('brand-action')).toEqual({
			total: 1,
			returned: 1,
			tokens: [{ name: '--cnvs-brand-action', value: '#0875e1' }],
		})

		// glimpse_get_preview_html with includeDocument: false
		const slim = await ctx.callTool('glimpse_get_preview_html', {
			example: ID,
			includeDocument: false,
		})
		expect(slim.ok).toBe(true)
		expect(slim.result).not.toHaveProperty('document')
		expect(slim.result).toMatchObject({
			example: ID,
			html: '<button>Press me</button>',
		})

		// WebMCP panel discoverability when navigator.modelContext is unavailable
		ctx.openDrawer('webmcp')
		expect(document.querySelector('.status-line')?.textContent).toBe(
			"This browser doesn't expose WebMCP (document.modelContext or navigator.modelContext). Agents can still use window.$glimpse.call(tool, args).",
		)
		expect(document.querySelector('.prompt-text')?.textContent).toContain('window.$glimpse')
		const copied = captureClipboard()
		await must(ctx.active()).setFramework('vue')
		runCommand(ctx, 'agent:prompt-webmcp')
		const prompt = must(copied.at(-1))
		expect(prompt).toBe(document.querySelector('.prompt-text')?.textContent)
		const batch: unknown = JSON.parse(must(/glimpse_batch\((.*)\)/.exec(prompt)?.[1]))
		expect(batch).toEqual({
			steps: [
				{ tool: 'glimpse_open_example', args: { example: ID, framework: 'react' } },
				{ tool: 'glimpse_get_source', args: { example: ID, framework: 'react', includeCss: true } },
				{ tool: 'glimpse_list_tokens', args: { example: ID } },
				{ tool: 'glimpse_inspect_ax', args: { example: ID } },
			],
		})
		expect((await ctx.callTool('glimpse_batch', batch)).result).toMatchObject({
			ok: true,
			completed: 4,
		})
	})

	it('eagerly registers WebMCP tools synchronously in boot() before glimpse-data.json resolves and awaits boot on tool execution', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		document.head.append(document.importNode(must(parsed.getElementById('glimpse-page')), true))

		const { registered, context } = makeModelContextRecorder()
		Object.defineProperty(document, 'modelContext', {
			configurable: true,
			value: context,
		})

		const { promise: dataResponse, resolve: resolveFetch } = Promise.withResolvers<Response>()
		const originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn<typeof fetch>(() => dataResponse)
		let bootedApp: App | null = null
		try {
			const booting = boot()
			// Synchronously registered BEFORE fetch resolves!
			expect(registered.map(t => t.name)).toContain('glimpse_list_components')
			expect(registered.map(t => t.name)).toContain('glimpse_list_tokens')
			expect(registered.map(t => t.name)).toContain('glimpse_edit_example')
			expect(registered.every(tool => tool.name.startsWith('glimpse_'))).toBe(true)

			// Execute an eagerly registered tool while glimpse-data.json is still in flight
			const eagerList = must(registered.find(t => t.name === 'glimpse_list_components'))
			let settled = false
			const pendingCall = eagerList.execute({}).then(result => {
				settled = true
				return result
			})
			await Promise.resolve()
			expect(settled).toBe(false)

			// Resolve glimpse-data.json fetch — boot completes and the queued tool call resolves!
			resolveFetch(
				new Response(JSON.stringify(data), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
			)
			bootedApp = await booting
			expect(document.documentElement.dataset['glimpseShell']).toBe('ready')
			expect(await pendingCall).toMatchObject({
				components: [{ id: 'docs-button' }],
			})
			expect(registered.filter(tool => tool.name === eagerList.name)).toHaveLength(1)
			expect(eagerList.signal?.aborted).toBe(false)
			bootedApp?.dispose()
			bootedApp = null
			expect(eagerList.signal?.aborted).toBe(true)
		} finally {
			bootedApp?.dispose()
			document.head.querySelector('#glimpse-page')?.remove()
			globalThis.fetch = originalFetch
		}
	})

	it('hydrates authored index.glimpse.md homepage with hero split, live specimens, brand aria-current, breadcrumb fallbacks, and cross-page navigation', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { title: 'Acme', skills: true }\n",
			'skills/guide/SKILL.md': '---\nname: guide\ndescription: Guide skill.\n---\n\n# Guide\n',
			'index.glimpse.md': [
				'---',
				'eyebrow: Design System',
				'title: Acme UI',
				'description: Build accessible apps fast.',
				'install: npm install @acme/ui',
				'actions:',
				'  - label: Components',
				"    href: '#components'",
				'  - label: External',
				'    href: https://example.com/acme',
				'  - label: Copy for agent',
				'    prompt: overview',
				'---',
				'',
				'# Promoted Heading',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Hero Button',
				'height: 140',
				'```',
				'',
				'## Components',
				'',
				'```glimpse-catalog',
				'kind: component',
				'```',
				'',
				'## Secondary',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Second Button',
				'```',
				'',
			].join('\n'),
		})
		const [homeSite, homeData] = await buildSite(root)

		const mountFile = async (rel: string, hash = '') => {
			app?.dispose()
			history.replaceState(null, '', `/${rel}${hash}`)
			const html = await readFile(path.join(homeSite, rel), 'utf8')
			const parsed = new DOMParser().parseFromString(html, 'text/html')
			document.body.replaceChildren(
				...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
			)
			const page = must(
				decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
			)
			app = createApp({
				page,
				data: homeData,
				storage: null,
				mount: must(document.getElementById('glimpse-app')),
			})
			return app
		}

		// 1. Authored Home renders editorial layout, hero split, brand aria-current, no agent rail, no duplicate Home nav item
		const homeApp = await mountFile('index.html', '#index--second-button')
		expect(document.querySelector('.doc-layout.home')).not.toBeNull()
		expect(document.querySelector('.agent-rail')).toBeNull()
		expect(document.querySelector('.brand')?.getAttribute('aria-current')).toBe('page')
		expect(document.querySelectorAll('.nav-doc')).toHaveLength(2)
		expect(document.querySelectorAll('.nav-home')).toHaveLength(1)
		expect(document.querySelector('.doc-aside, .doc-toc, .doc-outline-inline')).toBeNull()
		const firstNav = document.querySelector<HTMLAnchorElement>('.nav-doc')
		expect(firstNav?.hasAttribute('aria-keyshortcuts')).toBe(false)
		expect(firstNav?.textContent).toContain('Button')

		// Hero + leading specimen split active because first body block is a glimpse specimen
		const heroBand = must(document.querySelector('.home-hero-band'))
		expect(heroBand.getAttribute('data-split')).toBe('true')
		expect(heroBand.querySelector('.home-hero-specimen .specimen')?.id).toBe('index--hero-button')
		expect(document.querySelectorAll('.doc-view h1').length).toBe(1)
		expect(document.querySelector('.home-eyebrow')?.textContent).toBe('Design System')
		expect(document.querySelector('.home-title')?.textContent).toBe('Acme UI')
		expect(document.querySelector('.home-install .skill-install-command')?.textContent).toBe(
			'npm install @acme/ui',
		)
		const actions = [...document.querySelectorAll<HTMLAnchorElement>('a.home-action')]
		expect(actions).toHaveLength(2)
		expect(actions[0]?.classList.contains('primary')).toBe(true)
		expect(actions[0]?.getAttribute('href')).toBe('#components')
		expect(actions[1]?.classList.contains('primary')).toBe(false)
		expect(actions[1]?.getAttribute('rel')).toBe('noopener noreferrer')

		// Hero copy-agent split button copies scalable O(1) discovery prompt and offers site-level options
		const copied = captureClipboard()
		const heroSplit = must(document.querySelector<HTMLElement>('.home-agent-split'))
		const heroCopy = must(heroSplit.querySelector<HTMLButtonElement>('.agent-btn'))
		const heroToggle = must(heroSplit.querySelector<HTMLButtonElement>('.agent-toggle'))
		const heroMenu = must(heroSplit.querySelector<HTMLElement>('.agent-prompts'))
		expect(heroCopy.textContent).toBe('Copy for agent')
		expect(heroMenu.hidden).toBe(true)
		heroCopy.click()
		await vi.waitFor(() => expect(heroCopy.dataset['copied']).toBe('true'))
		expect(heroCopy.textContent).toBe('Copied · Overview')
		expect(copied.at(-1)).toContain('llms.txt')
		expect(copied.at(-1)).toContain('glimpse-manifest.json')
		expect(copied.at(-1)).toContain('glimpse_list_components()')
		expect(copied.at(-1)).toContain('glimpse_list_skills()')
		heroToggle.click()
		expect(heroMenu.hidden).toBe(false)
		expect(heroToggle.getAttribute('aria-expanded')).toBe('true')
		must(
			heroMenu.querySelector<HTMLButtonElement>('[aria-label="Copy prompt: Choose components"]'),
		).click()
		await vi.waitFor(() => expect(heroCopy.textContent).toBe('Copied · Choose'))
		expect(heroMenu.hidden).toBe(true)
		expect(copied.at(-1)).toContain('Acme')
		expect(copied.at(-1)).toContain('glimpse_list_components({ query })')
		expect(heroMenu.querySelector<HTMLAnchorElement>('a.agent-link')?.getAttribute('href')).toBe(
			'llms.txt',
		)
		heroToggle.click()
		expect(heroMenu.hidden).toBe(false)
		window.dispatchEvent(new Event('blur'))
		expect(heroMenu.hidden).toBe(true)
		heroToggle.click()
		must(heroMenu.querySelector<HTMLButtonElement>('button.agent-link')).click()
		expect(homeApp.ctx.store.get().drawer).toBe('webmcp')
		expect(buildCommands(homeApp.ctx).map(c => c.value)).toContain('agent:prompt-home-overview')
		expect(buildCommands(homeApp.ctx).map(c => c.value)).toContain('agent:open-llms-txt')

		// Deep link hash activates the targeted Home specimen & workbench controls work
		expect(homeApp.ctx.store.get().active).toBe('index--second-button')
		expect(homeApp.ctx.specimens.size).toBe(2)

		// 2. Component breadcrumb links to index.html#components (matching heading exists)
		const docApp = await mountFile('docs/docs-button.html')
		expect(document.querySelector('.brand')?.getAttribute('aria-current')).toBeNull()
		const compCrumbLinks = [...document.querySelectorAll<HTMLAnchorElement>('.breadcrumb a')]
		expect(compCrumbLinks[1]?.getAttribute('href')).toBe('../index.html#components')

		// Cross-page openExample to Home's example navigates to ../index.html#<exampleId>
		const assignSpy = vi.fn<(url: string) => void>()
		const originalAssign = location.assign.bind(location)
		Object.defineProperty(location, 'assign', { configurable: true, value: assignSpy })
		try {
			const navResult = await docApp.ctx.openExample('index--hero-button')
			expect(navResult.navigating).toBe(true)
			expect(assignSpy).toHaveBeenCalledWith('../index.html#index--hero-button')
		} finally {
			Object.defineProperty(location, 'assign', { configurable: true, value: originalAssign })
		}

		await mountFile('docs/skill-guide.html')
		must(document.querySelector<HTMLElement>('.breadcrumb button:nth-of-type(2)')).click()
		expect(document.querySelector<HTMLInputElement>('.nav-filter input')?.value).toBe(
			'family:skills',
		)

		// 4. Home without leading specimen does NOT activate split layout
		const nonSplitRoot = await createProject({
			...BUTTON_PROJECT,
			'index.glimpse.md': [
				'# Welcome',
				'',
				'Intro paragraph before the example.',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Inline Button',
				'```',
				'',
			].join('\n'),
		})
		const [nonSplitSite, nonSplitData] = await buildSite(nonSplitRoot)
		app?.dispose()
		const nonSplitHtml = await readFile(path.join(nonSplitSite, 'index.html'), 'utf8')
		const nonSplitParsed = new DOMParser().parseFromString(nonSplitHtml, 'text/html')
		document.body.replaceChildren(
			...[...nonSplitParsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const nonSplitPage = must(
			decodePage(JSON.parse(must(nonSplitParsed.getElementById('glimpse-page')?.textContent))),
		)
		app = createApp({
			page: nonSplitPage,
			data: nonSplitData,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
		})
		expect(document.querySelector('.home-hero-band')?.getAttribute('data-split')).toBeNull()
		expect(document.querySelector('.home-body .specimen')?.id).toBe('index--inline-button')

		// Home examples are discoverable through WebMCP, $glimpse.list(), and command palette
		const listedViaApi = await must(window.$glimpse).list()
		const homeEntry = must(listedViaApi.components.find(c => c.id === 'index'))
		expect(homeEntry.examples.map(e => e.id)).toContain('index--inline-button')
		const listedViaTool = await must(window.$glimpse).call('glimpse_list_components', {
			query: 'Inline Button',
			detail: 'full',
		})
		expect(JSON.stringify(listedViaTool)).toContain('"id":"index--inline-button"')
		const paletteValues = buildCommands(app.ctx).map(c => c.value)
		expect(paletteValues).toContain('doc:index')
		expect(paletteValues).toContain('example:index--inline-button')

		// 5. Stacked heroLayout + frameless chrome renders full-width hero without specimen header/code footer
		const stackedRoot = await createProject({
			...BUTTON_PROJECT,
			'index.glimpse.md': [
				'---',
				'title: Stacked Home',
				'heroLayout: stacked',
				'---',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Frameless Hero',
				'chrome: frameless',
				'```',
				'',
			].join('\n'),
		})
		const [stackedSite, stackedData] = await buildSite(stackedRoot)
		app?.dispose()
		const stackedHtml = await readFile(path.join(stackedSite, 'index.html'), 'utf8')
		const stackedParsed = new DOMParser().parseFromString(stackedHtml, 'text/html')
		document.body.replaceChildren(
			...[...stackedParsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const stackedPage = must(
			decodePage(JSON.parse(must(stackedParsed.getElementById('glimpse-page')?.textContent))),
		)
		app = createApp({
			page: stackedPage,
			data: stackedData,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
		})
		const stackedBand = must(document.querySelector('.home-hero-band'))
		expect(stackedBand.getAttribute('data-hero-layout')).toBe('stacked')
		expect(stackedBand.getAttribute('data-split')).toBeNull()
		const framelessSpec = must(document.querySelector('.specimen[data-chrome="frameless"]'))
		expect(framelessSpec.querySelector('.specimen-head')).toBeNull()
		expect(framelessSpec.querySelector('.specimen-code')).toBeNull()
		expect(framelessSpec.querySelector('.specimen-frameless-bar')).not.toBeNull()
		expect(framelessSpec.querySelector('iframe')?.getAttribute('src')).toContain('frameless=1')

		// 6. isShellData rejects unsafe home action URLs and invalid heroLayout/chrome at the host shell boundary
		const badData = structuredClone(homeData)
		const badHome = must(badData.docs.find(d => d.kind === 'home'))
		must(badHome.home).actions = [{ label: 'Bad', href: 'javascript:alert(1)' }]
		expect(isShellData(badData)).toBe(false)

		const badPromptData = structuredClone(homeData)
		Object.assign(must(badPromptData.docs.find(d => d.kind === 'home')?.home), {
			actions: [{ label: 'Bad', prompt: 'unknown' }],
		})
		expect(isShellData(badPromptData)).toBe(false)

		const badBothData = structuredClone(homeData)
		Object.assign(must(badBothData.docs.find(d => d.kind === 'home')?.home), {
			actions: [{ label: 'Both', href: '#a', prompt: 'overview' }],
		})
		expect(isShellData(badBothData)).toBe(false)

		const badLayoutData = structuredClone(homeData)
		Object.assign(must(badLayoutData.docs.find(d => d.kind === 'home')?.home), {
			heroLayout: 'wide',
		})
		expect(isShellData(badLayoutData)).toBe(false)

		const badChromeData = structuredClone(stackedData)
		Object.assign(must(Object.values(badChromeData.examples)[0]), { chrome: 'bare' })
		expect(isShellData(badChromeData)).toBe(false)
	})

	it('consumes prefetched window.__glimpseData in boot() without issuing a duplicate fetch and lazily mounts closed panels and palette items', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const pageEl = must(parsed.getElementById('glimpse-page'))
		const decoded = must(decodePage(JSON.parse(must(pageEl.textContent))))
		document.head.append(document.importNode(pageEl, true))

		const expectedUrl = `${decoded.root}glimpse-data.json?v=${encodeURIComponent(decoded.dataVersion)}`
		Reflect.set(window, '__glimpseData', [expectedUrl, Promise.resolve(data)])
		const originalFetch = globalThis.fetch
		const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response('# Button')))
		globalThis.fetch = fetchSpy
		let bootedApp: App | null = null
		try {
			bootedApp = await boot()
			expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining('glimpse-data.json'))
			expect(Reflect.get(window, '__glimpseData')).toBeUndefined()
			expect(document.documentElement.dataset['glimpseShell']).toBe('ready')

			// Closed drawer panels and closed command palette do not construct DOM on boot
			expect(document.querySelectorAll('.drawer-panel > .panel')).toHaveLength(0)
			expect(document.querySelectorAll('.palette-item')).toHaveLength(0)

			// First specimen starts eager while subsequent specimens remain lazy
			const frames = [...document.querySelectorAll<HTMLIFrameElement>('iframe.specimen-frame')]
			expect(frames[0]?.getAttribute('loading')).toBe('eager')
			expect(frames[1]?.getAttribute('loading')).toBe('lazy')

			// Opening a drawer tab mounts only that panel synchronously
			must(bootedApp).ctx.openDrawer('controls')
			expect(document.querySelectorAll('.drawer-panel > .panel')).toHaveLength(1)
			expect(document.querySelector('ui-tabs-panel[value="controls"] > .panel')).not.toBeNull()
		} finally {
			bootedApp?.dispose()
			Reflect.deleteProperty(window, '__glimpseData')
			document.head.querySelector('#glimpse-page')?.remove()
			globalThis.fetch = originalFetch
		}
	})

	it('preserves pre-hydration scroll, nav filter, open Code details, consecutive H1s, and compact mobile width', async () => {
		const html = await readFile(path.join(site, 'docs/docs-button.html'), 'utf8')
		const parsed = new DOMParser().parseFromString(html, 'text/html')
		document.body.replaceChildren(
			...[...parsed.body.childNodes].map(n => document.importNode(n, true)),
		)
		const page = must(
			decodePage(JSON.parse(must(parsed.getElementById('glimpse-page')?.textContent))),
		)
		// Simulate consecutive H1 after the SSR-hoisted title
		const ssrArticle = must(document.getElementById('glimpse-doc'))
		const secondH1 = document.createElement('h1')
		secondH1.id = 'second-heading'
		secondH1.textContent = 'Second Heading'
		ssrArticle.prepend(secondH1)

		// Simulate pre-hydration scroll, filter typing, and opening a specimen's Code details
		const ssrStage = must(document.querySelector<HTMLElement>('.stage'))
		const ssrIframe = must(
			document.querySelector<HTMLIFrameElement>(`#${ID} iframe.specimen-frame`),
		)
		const fakeEarlySource = { postMessage: vi.fn<PostMessage>() }
		Object.defineProperty(ssrIframe, 'contentWindow', {
			configurable: true,
			value: fakeEarlySource,
		})
		const drainEarly = vi.fn<() => unknown[]>(() => [
			[
				window.location.origin,
				fakeEarlySource,
				{
					type: 'glimpse:ready',
					id: ID,
					framework: 'react',
					props: { label: 'Early ready' },
					requestId: null,
					agent: false,
				},
			],
		])
		Reflect.set(window, '__glimpseEarly', { drain: drainEarly })
		ssrStage.scrollTop = 520
		const ssrFilter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
		ssrFilter.value = 'but'
		ssrFilter.focus()
		const ssrDetails = must(
			document.querySelector<HTMLDetailsElement>(`#${ID} details.specimen-code`),
		)
		ssrDetails.open = true

		app = createApp({
			page,
			data,
			storage: null,
			mount: must(document.getElementById('glimpse-app')),
			fetchJson: () => Promise.resolve(null),
		})

		// In-place hydration adopts the live SSR stage & iframe without detaching/reloading and replays buffered messages
		const hydratedStage = must(document.querySelector<HTMLElement>('.stage'))
		expect(hydratedStage).toBe(ssrStage)
		expect(document.querySelector(`#${ID} iframe.specimen-frame`)).toBe(ssrIframe)
		expect(drainEarly).toHaveBeenCalledTimes(1)
		expect(Reflect.get(window, '__glimpseEarly')).toBeUndefined()
		expect(app.ctx.specimens.get(ID)?.props()).toEqual({ label: 'Early ready' })

		// Consecutive H1 preserved and original title id kept
		expect(document.querySelector('.doc-header h1.doc-title')?.id).toBe('button')
		expect(document.querySelector('#glimpse-doc #second-heading')?.textContent).toBe(
			'Second Heading',
		)
		// Pre-hydration scroll, filter text, focus, and expanded code preserved
		expect(hydratedStage.scrollTop).toBe(520)
		const hydratedFilter = must(document.querySelector<HTMLInputElement>('.nav-filter input'))
		expect(hydratedFilter.value).toBe('but')
		expect(document.activeElement).toBe(hydratedFilter)
		expect(document.querySelector(`#${ID} .specimen-source`)?.hasAttribute('hidden')).toBe(false)

		// Compact mobile stage uses 32px horizontal padding (not 96px)
		Object.defineProperty(hydratedStage, 'clientWidth', { configurable: true, value: 319 })
		app.ctx.setPreviewWidth(ID, null)
		expect(
			must(document.querySelector<HTMLElement>('.doc-layout')).style.getPropertyValue(
				'--glimpse-doc-w',
			),
		).toBe('287px')
	})

	it('applies saved drawer/viewport prefs and survives malformed localStorage on narrow viewports in the inline boot script', async () => {
		const config = await loadConfig({ root: site })
		const html = renderIndex([], {
			config,
			dev: false,
			assets: { script: 'shell/shell.js', style: 'shell/shell.css', dataVersion: 'deadbeef' },
		})
		const bootScript = must(
			/<script>(\(function\(\)\{var r=document\.documentElement[\s\S]*?)<\/script>/.exec(html)?.[1],
		)

		// Malformed prefs on narrow mobile still collapse nav to rail
		const narrowBroken = runShellBootScript(bootScript, '{bad json', true)
		expect(narrowBroken.dataset['glimpseNav']).toBe('rail')
		expect(narrowBroken.dataset['glimpseDrawer']).toBeUndefined()
		expect(narrowBroken.dataset['glimpseFocus']).toBeUndefined()
		expect(
			runShellBootScript(bootScript, null, false, '?focus=10').dataset['glimpseFocus'],
		).toBeUndefined()
		const focus = runShellBootScript(bootScript, null, false, '?dir=rtl&focus=1&fw=react')
		expect(focus.dataset['glimpseFocus']).toBe('1')
		focus.emitScriptError()
		expect(focus.dataset['glimpseFocus']).toBeUndefined()

		// Saved drawer on narrow mobile reserves overlay drawer pre-hydration
		const narrowSaved = runShellBootScript(bootScript, JSON.stringify({ drawer: 'controls' }), true)
		expect(narrowSaved.dataset['glimpseNav']).toBe('rail')
		expect(narrowSaved.dataset['glimpseDrawer']).toBe('controls')

		// Saved drawer + fixed viewport + env dock label apply on desktop first paint and clear if shell.js fails to load
		const desktopSaved = runShellBootScript(
			bootScript,
			JSON.stringify({
				drawer: 'diff',
				viewport: 'mobile',
				env: { theme: 'dark', dir: 'rtl', grid: true },
			}),
			false,
		)
		expect(desktopSaved.dataset['glimpseDrawer']).toBe('diff')
		expect(desktopSaved.dataset['glimpseViewport']).toBe('mobile')
		expect(desktopSaved.dataset['glimpseReduceMotion']).toBeUndefined()
		expect(desktopSaved.emitPageReveal()).not.toHaveBeenCalled()
		expect(desktopSaved.props['--glimpse-preview-width']).toBe('375px')
		expect(desktopSaved.props['--glimpse-dock-label']).toBe('"Dark · RTL · 375 · grid"')
		desktopSaved.emitScriptError()
		expect(desktopSaved.dataset['glimpseDrawer']).toBeUndefined()
		expect(desktopSaved.dataset['glimpseViewport']).toBeUndefined()
		expect(desktopSaved.props['--glimpse-preview-width']).toBeUndefined()
		expect(desktopSaved.props['--glimpse-dock-label']).toBeUndefined()

		// Persisted Reduce motion flags the root before first paint and skips cross-document pagereveal transitions
		const reducedMotion = runShellBootScript(
			bootScript,
			JSON.stringify({ env: { reduceMotion: true } }),
			false,
		)
		expect(reducedMotion.dataset['glimpseReduceMotion']).toBe('true')
		expect(reducedMotion.emitPageReveal()).toHaveBeenCalledOnce()

		// Early message buffer validates origin/source/schema, ignores fractional heights, caps at MAX_FIT_HEIGHT, and never evicts valid glimpse:ready
		desktopSaved.sendValidReadyAndHeights()
		expect(desktopSaved.iframeStyle.height).toBe(`${MAX_FIT_HEIGHT}px`)
		const drained = desktopSaved.drain()
		expect(drained).toEqual([
			[
				'https://example.test',
				desktopSaved.frameWin,
				{
					type: 'glimpse:ready',
					id: 'a',
					framework: 'react',
					props: {},
					requestId: null,
					agent: false,
				},
			],
			['https://example.test', desktopSaved.frameWin, { type: 'glimpse:height', height: 1750 }],
		])

		// Explicit theme=light is included when OS chrome is dark so replacement iframes do not flash dark
		document.documentElement.dataset['theme'] = 'dark'
		try {
			const lightOnDark = resolveCanvasUrl(
				{
					page: { doc: 'docs-button', root: '../', dataVersion: '1' },
					url: target => `../${target}`,
				},
				new URLSearchParams({ id: ID, fw: 'react' }),
				{ theme: 'light', dir: 'ltr', grid: false, outlines: false, reduceMotion: false },
			)
			expect(lightOnDark).toBe(`../canvas.html?id=${ID}&fw=react&theme=light`)
		} finally {
			document.documentElement.dataset['theme'] = 'light'
		}

		// Prototype keys are not treated as framework labels
		expect(frameworkLabel('constructor')).toBe('constructor')
	})

	it('fetches per-doc source chunks lazily on demand, caches them per doc, and retries after transient failures', async () => {
		const requestedUrls: string[] = []
		const fetchJson = vi.fn<(url: string) => Promise<unknown>>(
			makeFailOnceSourceFetch(requestedUrls),
		)
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// Opening the page hydrates the primary variant from SSR without fetching sources/*.json
		expect(requestedUrls).toEqual([])
		expect(document.querySelector(`#${ID} .specimen-source code`)?.textContent).toContain(
			'export default function Basic',
		)

		// First attempt returns null (transient failure); next attempt retries and succeeds
		const specimen = must(ctx.specimens.get(ID))
		await specimen.setFramework('vue')
		expect(requestedUrls).toHaveLength(1)
		expect(requestedUrls[0]).toMatch(/^\.\.\/sources\/docs-button\.json\?v=/)

		const fetchedViaTool = await ctx.callTool('glimpse_get_source', {
			example: ID,
			framework: 'vue',
		})
		expect(fetchedViaTool.ok).toBe(true)
		expect(fetchedViaTool.result).toMatchObject({
			example: ID,
			framework: 'vue',
			source: '<template><button>{{ label }}</button></template>\n',
		})
		expect(requestedUrls).toHaveLength(2)
		expect(document.querySelector(`#${ID} .specimen-source code`)?.textContent).toBe(
			'<template><button>{{ label }}</button></template>\n',
		)

		// Subsequent switches, $glimpse.source, and glimpse_get_source reuse the in-memory cache (zero new fetches)
		await specimen.setFramework('wc')
		await specimen.setFramework('vue')
		const viaDevtools = await must(window.$glimpse).source(ID, 'vue')
		expect(viaDevtools.source).toBe('<template><button>{{ label }}</button></template>\n')
		const viaToolCached = await ctx.callTool('glimpse_get_source', {
			example: ID,
			framework: 'wc',
		})
		expect(viaToolCached.ok).toBe(true)
		expect(viaToolCached.result).not.toHaveProperty('relatedFiles')
		const react = await ctx.callTool('glimpse_get_source', { example: ID, framework: 'react' })
		expect(react.result).toMatchObject({
			source: BUTTON_PROJECT['docs/examples/Basic.tsx'],
			relatedFiles: ['docs/examples/button.css', 'docs/examples/tokens.css'].map(file => ({
				path: file,
				source: BUTTON_PROJECT[file],
			})),
		})
		const single = await ctx.callTool('glimpse_get_source', {
			example: ID,
			framework: 'react',
			includeRelated: false,
			includeCss: true,
		})
		expect(single.result).toHaveProperty('source', BUTTON_PROJECT['docs/examples/Basic.tsx'])
		expect(single.result).toHaveProperty('css')
		expect(single.result).not.toHaveProperty('relatedFiles')
		expect(requestedUrls).toHaveLength(2)
	})

	it('starts a clipboard write in the click gesture while related files are still loading', async () => {
		const chunk = Promise.withResolvers<unknown>()
		const { ctx } = await open('docs/docs-button.html', () => chunk.promise)
		const writes: Promise<Blob>[] = []
		vi.stubGlobal(
			'ClipboardItem',
			class {
				constructor(readonly formats: Record<string, Promise<Blob>>) {}
			},
		)
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				write: async (items: { formats: Record<string, Promise<Blob>> }[]) => {
					const blob = must(must(items[0]).formats['text/plain'])
					writes.push(blob)
					await blob
				},
			},
		})
		runCommand(ctx, 'agent:prompt-use-app')
		expect(writes).toHaveLength(1)
		enter()
		click('.focus-bar [aria-label="Copy for agent"]')
		expect(writes).toHaveLength(2)
		ctx.setActive(FLUID)
		chunk.resolve(await readSiteSourceJson('sources/docs-button.json'))
		for (const blob of await Promise.all(writes)) {
			const text = await blob.text()
			expect(text).toContain('# Button — Basic')
			expect(text).toContain('--accent: rebeccapurple')
		}
	})

	it('rejects cleanly from tools and $glimpse when lazy source fetch fails instead of returning empty source', async () => {
		const fetchJson = vi.fn<(url: string) => Promise<unknown>>(() =>
			Promise.reject(new Error('network down')),
		)
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		const srcTool = await ctx.callTool('glimpse_get_source', { example: ID, framework: 'react' })
		expect(srcTool.ok).toBe(false)
		expect(srcTool.result).toMatchObject({
			error: expect.stringContaining(`Could not load source for "${ID}" (react)`) as unknown,
		})

		const cssEditTool = await ctx.callTool('glimpse_edit_example', {
			example: ID,
			css: '.md { color: red; }',
		})
		expect(cssEditTool.ok).toBe(false)
		expect(cssEditTool.result).toMatchObject({
			error: expect.stringContaining(`Could not load source for "${ID}"`) as unknown,
		})

		const api = must(window.$glimpse)
		await expect(api.source(ID, 'react')).rejects.toThrow(
			`Could not load source for "${ID}" (react)`,
		)
		await expect(api.edit({ example: ID, css: '.md { color: red; }' })).rejects.toThrow(
			`Could not load source for "${ID}"`,
		)
		await expect(api.prompt(ID)).rejects.toThrow(`Could not load source for "${ID}"`)
	})

	it('uses SSR code for display only and fetches canonical CRLF source from sources/<docId>.json for tools and copy', async () => {
		const crlfReact =
			'export default function Basic() {\r\n\treturn <button>CRLF preserved</button>\r\n}\r\n'
		const requestedUrls: string[] = []
		const fetchJson = vi.fn<(url: string) => Promise<unknown>>(
			makeCrlfSourceFetch(requestedUrls, crlfReact),
		)
		await open('docs/docs-button.html', fetchJson)
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// Initial hydration displays SSR source without any network request
		expect(requestedUrls).toEqual([])
		expect(document.querySelector(`#${ID} .specimen-source code`)?.textContent).toContain(
			'export default function Basic',
		)

		// Clicking Copy fetches canonical source (preserving CRLF) instead of copying LF-normalized SSR DOM text
		const copied = captureClipboard()
		const copyBtn = must(
			document.querySelector<HTMLButtonElement>(`#${ID} .specimen-codebar button:last-of-type`),
		)
		copyBtn.click()
		await vi.waitFor(() => expect(copied).toEqual([crlfReact]))
		expect(requestedUrls).toHaveLength(1)

		// Subsequent $glimpse.source returns the exact canonical CRLF source from cache with zero additional fetches
		const viaApi = await must(window.$glimpse).source(ID, 'react')
		expect(viaApi.source).toBe(crlfReact)
		expect(requestedUrls).toHaveLength(1)
	})

	it('loads canonical base source when remote glimpse:dev-ephemeral switches to a non-primary framework', async () => {
		const requestedUrls: string[] = []
		const fetchJson = vi.fn<(url: string) => Promise<unknown>>(async url => {
			requestedUrls.push(url)
			return readSiteSourceJson(url)
		})
		const { ctx } = await openDev('docs/docs-button.html', { fetchJson })
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// Initially on primary (react) with zero source fetches
		expect(requestedUrls).toEqual([])
		const specimen = must(ctx.specimens.get(ID))
		expect(specimen.framework).toBe('react')

		// Remote SSE ephemeral edit arrives for non-primary live framework (wc)
		const editedWc = "export default () => '<button>Remote WC Edit</button>'\n"
		window.dispatchEvent(
			new CustomEvent('glimpse:dev-ephemeral', {
				detail: {
					kind: 'apply',
					exampleId: ID,
					framework: 'wc',
					source: editedWc,
					css: '',
					entryUrl: `/__glimpse/ephemeral/${'c'.repeat(24)}.js`,
					cssUrl: null,
					controls: [],
				},
			}),
		)

		await vi.waitFor(() => expect(specimen.ephemeral('wc')?.source).toBe(editedWc))
		expect(requestedUrls).toHaveLength(1)
		expect(requestedUrls[0]).toMatch(/^\.\.\/sources\/docs-button\.json\?v=/)
		expect(specimen.baseSource('wc')).toBe(must(BUTTON_PROJECT['docs/examples/Basic.wc.ts']))

		// Live Diff and synchronous buildPrompt diff against the canonical wc base source (not "")
		const prompt = ctx.buildPrompt(ID)
		expect(prompt.hasChanges).toBe(true)
		expect(prompt.prompt).toContain('-export class GlimpseButton extends HTMLElement {')
		expect(prompt.prompt).toContain("+export default () => '<button>Remote WC Edit</button>'")
	})

	it('renders multi-version release diffs with timeline switching, visual above impact, one-click upgrade prompt copy, and WebMCP from-version queries', async () => {
		const copied = captureClipboard()
		const releaseIndex = {
			schema: 1,
			head: { version: '0.47.1', date: '2026-12-16' },
			releases: [
				{
					version: '0.47.0',
					date: '2026-12-16',
					file: 'releases/0.47.0.json',
					changed: 1,
					added: 0,
					removed: 0,
				},
				{
					version: '0.46.0',
					date: '2026-12-15',
					file: 'releases/0.46.0.json',
					changed: 1,
					added: 1,
					removed: 0,
				},
			],
		}
		const report47 = {
			schema: 1,
			base: '0.47.0',
			head: '0.47.1',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/a/before.webp', after: 'img/b/after.webp' },
					behavior: {
						before: '# initial\nbutton "Save" focusable @0,0 60x32\n',
						after: '# initial\nbutton "Save changes" focusable @0,0 90x32\n',
					},
				},
			],
		}
		const report46 = {
			schema: 1,
			base: '0.46.0',
			head: '0.47.1',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/a/before.webp', after: 'img/b/after.webp' },
					behavior: null,
				},
				{
					example: FLUID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'added',
					visual: { before: null, after: 'img/c/fluid.webp' },
					behavior: null,
				},
			],
		}
		const fetchJson = makeStaticJsonFetch(
			new Map<string, unknown>([
				['../glimpse-releases.json', releaseIndex],
				['../releases/0.47.0.json', report47],
				['../releases/0.46.0.json', report46],
			]),
		)
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		ctx.openDrawer('diff')
		await ctx.loadDiff()

		const diffEl = must(document.querySelector<HTMLElement>('.diff-view'))
		expect(diffEl.querySelector('.diff-verdict-headline')?.textContent).toContain(
			'1 example can break existing tests or selectors',
		)
		// Visual diff card appears ABOVE "What this means for your app" impact card
		const bodyEl = must(diffEl.querySelector('.diff-body'))
		const impactEl = must(diffEl.querySelector('.diff-impact'))
		expect(bodyEl.compareDocumentPosition(impactEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(impactEl.textContent).toContain('button "Save" renamed to "Save changes"')
		expect(impactEl.textContent).toContain('getByRole("button", { name: "Save" })')
		expect(impactEl.querySelector('.diff-raw-ax')).toBeNull()

		// One-click Copy upgrade prompt copies actionable prompt and shows green confirmation
		const copyBtn = must(diffEl.querySelector<HTMLButtonElement>('.diff-copy-upgrade'))
		copyBtn.click()
		await vi.waitFor(() => expect(copyBtn.dataset['copied']).toBe('true'))
		expect(copied.at(-1)).toContain('from 0.47.0 to 0.47.1')
		expect(copied.at(-1)).toContain('getByRole("button", { name: "Save" })')

		// Clicking 0.46.0 on the release timeline loads and switches the upgrade diff
		const stop46 = must(
			[...diffEl.querySelectorAll<HTMLButtonElement>('.diff-stop')].find(btn =>
				btn.textContent?.includes('0.46.0'),
			),
		)
		stop46.click()
		await vi.waitFor(() => expect(ctx.diff.releaseVersion).toBe('0.46.0'))
		expect(diffEl.querySelector('.diff-verdict-headline')?.textContent).toContain('Selector-safe')
		expect(impactEl.textContent).toContain('Selector-safe')
		expect(impactEl.querySelector('.diff-raw-ax')).toBeNull()

		// WebMCP glimpse_get_diff supports from-version and returns verdict + availableReleases
		const viaTool = await ctx.callTool('glimpse_get_diff', { from: '0.47.0' })
		expect(viaTool.ok).toBe(true)
		expect(viaTool.result).toMatchObject({
			available: true,
			base: '0.47.0',
			head: '0.47.1',
			availableReleases: ['0.47.0', '0.46.0'],
			latestVersion: '0.47.1',
		})
	})

	it('handles release fetch rollback/retry, compact state-only release switches, full-release copy prompt, and Live->Baseline impact mount', async () => {
		const copied: string[] = []
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: (text: string) => {
					copied.push(text)
					return Promise.resolve()
				},
			},
		})
		const releaseIndex = {
			schema: 1,
			head: { version: '0.47.1', date: '2026-12-16' },
			releases: [
				{
					version: '0.47.0',
					file: 'releases/0.47.0.json',
					changed: 1,
					added: 0,
					removed: 0,
				},
				{
					version: '0.46.0',
					file: 'releases/0.46.0.json',
					changed: 1,
					added: 0,
					removed: 0,
				},
			],
		}
		const report47 = {
			schema: 1,
			base: '0.47.0',
			head: '0.47.1',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'added',
					visual: { before: null, after: 'img/b/after.webp' },
					behavior: null,
				},
				{
					example: FLUID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/a/before.webp', after: 'img/b/after.webp' },
					behavior: {
						before: '# initial\nbutton "Submit" focusable @0,0 60x32\n',
						after: '# initial\nbutton "Confirm" focusable @0,0 80x32\n',
					},
				},
			],
		}
		const report46 = {
			schema: 1,
			base: '0.46.0',
			head: '0.47.1',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: null,
					behavior: null,
					states: [
						{
							name: 'opened',
							status: 'passed',
							visual: { before: 'img/s/before.webp', after: 'img/s/after.webp' },
						},
					],
				},
			],
		}
		const responses = new Map<string, () => Promise<unknown>>([
			['../glimpse-releases.json', () => Promise.resolve(releaseIndex)],
			['../releases/0.47.0.json', () => Promise.resolve(report47)],
			['../releases/0.46.0.json', () => Promise.reject(new Error('network blip'))],
		])
		const fetchJson = makeDynamicJsonFetch(responses)

		// Open Diff while in Live mode first so liveController mounts header+body before Baseline ever renders
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		ctx.setDiffMode('live')
		ctx.openDrawer('diff')
		await ctx.loadDiff()
		ctx.setDiffMode('baseline')
		const diffEl = must(document.querySelector<HTMLElement>('.diff-view'))
		const impactEl = must(diffEl.querySelector<HTMLElement>('.diff-impact'))
		expect(impactEl.parentElement).toBe(diffEl)
		expect(impactEl.hidden).toBe(false)

		// Copy upgrade prompt covers full release (FLUID's breaking change) even while doc-scoped to docs-button (only ID added)
		expect(ctx.diff.scope).toBe('doc')
		const copyBtn = must(diffEl.querySelector<HTMLButtonElement>('.diff-copy-upgrade'))
		copyBtn.click()
		await vi.waitFor(() => expect(copied.length).toBeGreaterThan(0))
		expect(copied.at(-1)).toContain('button "Submit" renamed to "Confirm"')

		// Failed fetch for 0.46.0 rolls back releaseVersion to 0.47.0 so retrying succeeds
		expect(await ctx.selectRelease('0.46.0')).toBeNull()
		expect(ctx.diff.releaseVersion).toBe('0.47.0')
		responses.set('../releases/0.46.0.json', () => Promise.resolve(report46))
		const retried = await ctx.selectRelease('0.46.0')
		expect(retried?.base).toBe('0.46.0')
		expect(ctx.diff.releaseVersion).toBe('0.46.0')

		// Switching to compact report with visual: null + changed state renders the changed state, NOT "No captures"
		expect(diffEl.textContent).not.toContain('No captures')
		const imgEl = diffEl.querySelector<HTMLImageElement>('.diff-body img')
		expect(imgEl?.getAttribute('src')).toContain('img/s/')
	})

	it('supports direct-linking into a specific release, entry, env, mode, and state and keeps the URL synced', async () => {
		const copied: string[] = []
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: (text: string) => {
					copied.push(text)
					return Promise.resolve()
				},
			},
		})
		const releaseIndex = {
			schema: 1,
			head: { version: '0.47.1', date: '2026-12-16' },
			releases: [
				{
					version: '0.47.0',
					file: 'releases/0.47.0.json',
					changed: 1,
					added: 0,
					removed: 0,
				},
				{
					version: '0.45.1',
					file: 'releases/0.45.1.json',
					changed: 2,
					added: 0,
					removed: 0,
				},
			],
		}
		const report47 = {
			schema: 1,
			base: '0.47.0',
			head: '0.47.1',
			entries: [
				{
					example: ID,
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/a/before.webp', after: 'img/b/after.webp' },
					behavior: null,
				},
			],
		}
		const report45 = {
			schema: 1,
			base: '0.45.1',
			head: '0.47.1',
			entries: [
				{
					example: 'table--supplier-invoices',
					framework: 'react',
					environment: 'light-ltr',
					status: 'changed',
					visual: { before: 'img/l/before.webp', after: 'img/l/after.webp' },
					behavior: null,
				},
				{
					example: 'table--supplier-invoices',
					framework: 'react',
					environment: 'dark-ltr',
					status: 'changed',
					visual: { before: 'img/d/before.webp', after: 'img/d/after.webp' },
					behavior: null,
					states: [
						{
							name: 'filtered',
							status: 'passed',
							visual: { before: 'img/f/before.webp', after: 'img/f/after.webp' },
						},
					],
				},
			],
		}
		const requestedUrls: string[] = []
		const fetchMap = makeStaticJsonFetch(
			new Map<string, unknown>([
				['../glimpse-releases.json', releaseIndex],
				['../releases/0.47.0.json', report47],
				['../releases/0.45.1.json', report45],
			]),
		)
		const fetchJson = (url: string): Promise<unknown> => {
			requestedUrls.push(url)
			return fetchMap(url)
		}

		history.replaceState(
			null,
			'',
			'/docs/docs-button.html?keep=1&diff=1&from=0.45.1&entry=table--supplier-invoices&env=dark-ltr&mode=swipe&state=filtered',
		)
		const { ctx } = await open('docs/docs-button.html', fetchJson)
		await vi.waitFor(() => expect(ctx.diff.loaded).toBe(true))

		// Fetches requested release directly without wasting a fetch on 0.47.0
		expect(requestedUrls).toContain('../releases/0.45.1.json')
		expect(requestedUrls).not.toContain('../releases/0.47.0.json')
		expect(ctx.store.get().stage).toBe('diff')
		expect(ctx.diff.releaseVersion).toBe('0.45.1')
		expect(ctx.diff.scope).toBe('all')
		expect(ctx.diff.selected?.example).toBe('table--supplier-invoices')
		expect(ctx.diff.selected?.environment).toBe('dark-ltr')
		expect(ctx.diff.compareMode).toBe('swipe')
		expect(ctx.diff.state).toBe('filtered')

		const diffEl = must(document.querySelector<HTMLElement>('.diff-view'))
		expect(diffEl.querySelector('.diff-stack')?.getAttribute('data-mode')).toBe('swipe')
		expect(diffEl.querySelector<HTMLImageElement>('.diff-body img')?.getAttribute('src')).toContain(
			'img/f/',
		)

		// Copy link copies exact shareable URL and confirms
		const copyLinkBtn = must(diffEl.querySelector<HTMLButtonElement>('.diff-copy-link'))
		copyLinkBtn.click()
		await vi.waitFor(() => expect(copyLinkBtn.dataset['copied']).toBe('true'))
		const shared = new URL(must(copied.at(-1)))
		expect(shared.searchParams.get('diff')).toBe('1')
		expect(shared.searchParams.get('from')).toBe('0.45.1')
		expect(shared.searchParams.get('entry')).toBe('table--supplier-invoices')
		expect(shared.searchParams.get('env')).toBe('dark-ltr')
		expect(shared.searchParams.get('mode')).toBe('swipe')
		expect(shared.searchParams.get('state')).toBe('filtered')

		// Changing mode and view keeps location.href synced
		ctx.setDiffCompareMode('side')
		expect(new URL(location.href).searchParams.get('mode')).toBe('side')
		ctx.setDiffView('behavior')
		expect(new URL(location.href).searchParams.get('view')).toBe('behavior')
		expect(new URL(location.href).searchParams.get('mode')).toBeNull()

		// Exiting diff strips diff params while preserving unrelated query params
		ctx.exitDiff()
		const cleaned = new URL(location.href)
		expect(cleaned.searchParams.get('diff')).toBeNull()
		expect(cleaned.searchParams.get('from')).toBeNull()
		expect(cleaned.searchParams.get('entry')).toBeNull()
		expect(cleaned.searchParams.get('keep')).toBe('1')
	})

	it('exits a focused preview iframe on glimpse:exit-preview across docs, focus, and live diff modes and reveals nav on host Alt+.', async () => {
		const { ctx } = await open('docs/docs-button.html')
		const iframe = frame()
		const win = spyFrame()
		respondLikeCanvas(win)
		loaded(win)

		// Discoverability in aria-description, Alt overlay, and Environment -> Shortcuts
		expect(iframe.getAttribute('aria-description')).toBe('Press Alt+. to exit preview')
		expect(element('.nav-hints').textContent).toContain('Reveal in navigation / exit preview')
		ctx.openDrawer('environment')
		const shortcutsText = element('[data-shortcuts-expander] .shortcuts').textContent
		expect(shortcutsText).toContain('Reveal current doc / exit preview')
		expect(shortcutsText).toContain(formatShortcut('alt+.'))
		ctx.closeDrawer()

		// Host Alt+. works even with single-key navigation disabled
		ctx.store.set({ singleKeys: false })
		const specimenFocus = must(document.querySelector<HTMLElement>(`#${ID} .specimen-focus`))
		specimenFocus.focus()
		specimenFocus.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: '≥',
				code: 'Period',
				altKey: true,
				bubbles: true,
				cancelable: true,
			}),
		)
		expect(document.activeElement).toBe(element('.nav-scroll [aria-current="page"]'))
		ctx.store.set({ singleKeys: true })

		// Unfocused iframe cannot steal focus
		const navFilter = must(
			document.querySelector<HTMLInputElement>('input[aria-label="Filter docs"]'),
		)
		navFilter.focus()
		expect(document.activeElement).toBe(navFilter)
		fromCanvas(win, { type: 'glimpse:exit-preview' })
		expect(document.activeElement).toBe(navFilter)

		// Focused iframe in docs mode (nav open) jumps straight to the current doc in navigation and Esc returns to the originating specimen
		const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
		onTestFinished(() => focusSpy.mockRestore())
		iframe.focus()
		expect(document.activeElement).toBe(iframe)
		fromCanvas(win, { type: 'glimpse:exit-preview' })
		expect(focusSpy).toHaveBeenCalled()
		const openNavRow = element('.nav-scroll [aria-current="page"]')
		expect(document.activeElement).toBe(openNavRow)
		sendKey('Escape', openNavRow)
		expect(document.activeElement).toBe(specimenFocus)

		// Host capture fallback also exits when Alt+. lands directly on a focused iframe element
		iframe.focus()
		const hostExitEvent = new KeyboardEvent('keydown', {
			key: '.',
			code: 'Period',
			altKey: true,
			bubbles: true,
			cancelable: true,
		})
		iframe.dispatchEvent(hostExitEvent)
		expect(hostExitEvent.defaultPrevented).toBe(true)
		expect(document.activeElement).toBe(element('.nav-scroll [aria-current="page"]'))

		// Focused iframe in docs mode (nav collapsed) opens nav popover and Esc returns to specimen Focus button (not back to iframe)
		ctx.store.set({ nav: false })
		iframe.focus()
		expect(document.activeElement).toBe(iframe)
		fromCanvas(win, { type: 'glimpse:exit-preview' })
		expect(element('.nav-panel').hasAttribute('data-popover')).toBe(true)
		const popoverNavRow = element('.nav-scroll [aria-current="page"]')
		expect(document.activeElement).toBe(popoverNavRow)
		sendKey('Escape', popoverNavRow)
		expect(element('.nav-panel').hasAttribute('data-popover')).toBe(false)
		expect(document.activeElement).toBe(specimenFocus)

		// Focused iframe in Focus mode returns focus to .focus-jump and updates Alt overlay
		ctx.enterFocus(ID)
		expect(element('.nav-hints').textContent).toContain('Exit preview')
		iframe.focus()
		expect(document.activeElement).toBe(iframe)
		fromCanvas(win, { type: 'glimpse:exit-preview' })
		expect(document.activeElement).toBe(element('.focus-bar .focus-jump'))

		// Exit focus mode back to docs, then verify diff stage target and open-dialog/inert guards
		element('.focus-docs').click()
		ctx.store.set({ stage: 'diff' })
		const diffFrame = document.createElement('iframe')
		const diffWin = fakeWindow(diffFrame)
		element('.diff-view').append(diffFrame)
		onTestFinished(() => diffFrame.remove())
		ctx.bridge.attach(diffFrame, ID)
		diffFrame.focus()
		expect(document.activeElement).toBe(diffFrame)
		fromCanvas(diffWin, { type: 'glimpse:exit-preview' })
		const diffView = element('.diff-view')
		expect(diffView.contains(document.activeElement)).toBe(true)
		expect(document.activeElement).not.toBe(diffFrame)

		// Open modal dialog and inert stage both block preview exit from hijacking focus
		const dialog = must(document.querySelector<HTMLElement>('ui-dialog.palette'))
		dialog.setAttribute('open', '')
		onTestFinished(() => dialog.removeAttribute('open'))
		diffFrame.focus()
		fromCanvas(diffWin, { type: 'glimpse:exit-preview' })
		expect(document.activeElement).toBe(diffFrame)
		dialog.removeAttribute('open')

		const stage = element('.stage')
		stage.setAttribute('inert', '')
		onTestFinished(() => stage.removeAttribute('inert'))
		diffFrame.focus()
		fromCanvas(diffWin, { type: 'glimpse:exit-preview' })
		expect(document.activeElement).toBe(diffFrame)
		stage.removeAttribute('inert')
	})
})

function runShellBootScript(
	bootScript: string,
	rawPrefs: string | null,
	narrow: boolean,
	search = '',
) {
	const dataset: Record<string, string> = {}
	const props: Record<string, string> = {}
	const listeners = new Map<string, ((event: unknown) => void)[]>()
	const iframeStyle: Record<string, string> = {}
	const frameWin = {}
	const iframeEl = {
		contentWindow: frameWin,
		src: 'https://example.test/canvas.html?id=a&fw=react&fit=1',
		style: iframeStyle,
		hasAttribute: (name: string) => name === 'data-fit',
	}
	const winObj: Record<string, unknown> = {}
	const sandbox: Record<string, unknown> = {
		document: {
			documentElement: {
				dataset,
				style: {
					colorScheme: '',
					setProperty: (k: string, v: string) => {
						props[k] = v
					},
					removeProperty: (k: string) => {
						Reflect.deleteProperty(props, k)
					},
				},
			},
			querySelectorAll: () => [iframeEl],
		},
		location: new URL('https://example.test/docs/a.html' + search),
		URL,
		Map,
		Number,
		Array,
		Math,
		matchMedia: (q: string) => ({ matches: q.includes('900px') && narrow }),
		localStorage: { getItem: () => rawPrefs },
		fetch: () => Promise.resolve({ ok: false }),
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners.set(type, [...(listeners.get(type) ?? []), fn])
		},
		removeEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners.set(
				type,
				(listeners.get(type) ?? []).filter(item => item !== fn),
			)
		},
		window: winObj,
	}
	runInNewContext(bootScript, sandbox)
	const emit = (type: string, event: unknown) => {
		const snapshot = (listeners.get(type) ?? []).slice()
		for (const fn of snapshot) fn(event)
	}
	return {
		dataset,
		props,
		iframeStyle,
		frameWin,
		emitScriptError: () =>
			emit('error', {
				target: { tagName: 'SCRIPT', type: 'module', src: 'https://example.test/shell/shell.js' },
			}),
		emitPageReveal: () => {
			const skipTransition = vi.fn<() => void>()
			emit('pagereveal', { viewTransition: { skipTransition } })
			return skipTransition
		},
		sendValidReadyAndHeights: () => {
			// Valid ready for our frame
			emit('message', {
				origin: 'https://example.test',
				source: frameWin,
				data: {
					type: 'glimpse:ready',
					id: 'a',
					framework: 'react',
					props: {},
					requestId: null,
					agent: false,
				},
			})
			// Cross-origin & unknown-source spam cannot evict ready or resize iframe
			for (let i = 0; i < 250; i++) {
				emit('message', {
					origin: 'https://evil.test',
					source: frameWin,
					data: { type: 'glimpse:height', height: 200 },
				})
				emit('message', {
					origin: 'https://example.test',
					source: {},
					data: { type: 'glimpse:height', height: 300 },
				})
			}
			// Malformed same-frame ready and fractional/negative heights are rejected without overwriting valid ready
			emit('message', {
				origin: 'https://example.test',
				source: frameWin,
				data: { type: 'glimpse:ready', id: '', framework: 'react', props: null, requestId: null },
			})
			emit('message', {
				origin: 'https://example.test',
				source: frameWin,
				data: { type: 'glimpse:height', height: -50 },
			})
			emit('message', {
				origin: 'https://example.test',
				source: frameWin,
				data: { type: 'glimpse:height', height: 1750 },
			})
			emit('message', {
				origin: 'https://example.test',
				source: frameWin,
				data: { type: 'glimpse:height', height: 334.5 },
			})
		},
		drain: (): unknown => {
			const early = winObj['__glimpseEarly']
			if (typeof early !== 'object' || early === null || !('drain' in early)) return []
			const fn: unknown = early.drain
			return typeof fn === 'function' ? Reflect.apply(fn, undefined, []) : []
		},
	}
}

const mockChunkFetch: typeof fetch = () =>
	Promise.resolve(
		new Response('export default {}', {
			status: 200,
			headers: { 'Content-Type': 'text/javascript' },
		}),
	)

function makeStaticJsonFetch(responses: Map<string, unknown>) {
	return (url: string): Promise<unknown> => Promise.resolve(responses.get(url) ?? null)
}

function makeDynamicJsonFetch(responses: Map<string, () => Promise<unknown>>) {
	return (url: string): Promise<unknown> => responses.get(url)?.() ?? Promise.resolve(null)
}

function makeDeferredPlaygroundFetch() {
	let releaseManifest: ((manifest: unknown) => void) | null = null
	const fetchJson = (url: string): Promise<unknown> => {
		if (url.includes('glimpse-playground.json')) {
			return new Promise(resolve => {
				releaseManifest = resolve
			})
		}
		return Promise.resolve(null)
	}
	return {
		fetchJson,
		fetch: vi.fn<typeof fetch>(mockChunkFetch),
		ready: () => releaseManifest !== null,
		release: (manifest: unknown) => releaseManifest?.(manifest),
	}
}
