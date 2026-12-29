import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Window as HappyWindow } from 'happy-dom'
import { afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { type HostMessage, type PropsPayload, decodeHostMessage } from '../src/runtime/protocol.js'
import { type ShellData, isDocSources } from '../src/shell-data.js'
import { type App, type AppOptions, createApp } from '../src/shell/app.js'
import type { BridgeOptions } from '../src/shell/bridge.js'
import { createDevFeature } from '../src/shell/dev.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

declare const window: typeof globalThis.window & Pick<HappyWindow, 'happyDOM'>

export const ID = 'docs-button--basic'
export const EVIL = '</h1><img src=x onerror=alert(1)>'
export const FLUID = 'docs-button--fluid'
export const TABLE_SKILL = `---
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

export let site = ''
export let data!: ShellData
export let skillSite = ''
export let skillData!: ShellData
let currentApp: App | undefined
export let app!: App

export function trackApp(options: AppOptions): App {
	currentApp = createApp(options)
	app = currentApp
	return currentApp
}

export function clearApp(): void {
	currentApp = undefined
}

export function setActiveSite(nextSite: string, nextData: ShellData): void {
	site = nextSite
	data = nextData
}

export function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}

export function mediaBlocks(css: string, feature: string): string {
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

export function collectStyleRules(rules: CSSRuleList, out: CSSStyleRule[] = []): CSSStyleRule[] {
	for (const rule of rules) {
		if (rule instanceof CSSStyleRule) out.push(rule)
		if (rule instanceof CSSGroupingRule) collectStyleRules(rule.cssRules, out)
	}
	return out
}

export function mockRect(top: number, height: number): DOMRect {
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

export function nextFrame(): Promise<void> {
	return new Promise(resolve => {
		requestAnimationFrame(() => resolve())
	})
}
export function setupShellApp(options: { includeSkills?: boolean } = {}): void {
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
		if (options.includeSkills) {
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
		}
	}, 60_000)

	beforeEach(() => {
		vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')))
	})

	afterEach(() => {
		currentApp?.dispose()
		currentApp = undefined
		vi.unstubAllGlobals()
		Reflect.deleteProperty(navigator, 'clipboard')
		Reflect.deleteProperty(document, 'modelContext')
		document.documentElement.removeAttribute('dir')
		document.documentElement.dataset['theme'] = 'light'
		history.replaceState(null, '', location.pathname)
	})
}

export async function buildSite(root: string): Promise<[string, ShellData]> {
	const { outDir } = await build(await loadConfig({ root }))
	const json: unknown = JSON.parse(await readFile(path.join(outDir, 'glimpse-data.json'), 'utf8'))
	if (!isShellData(json)) throw new Error('glimpse-data.json is not shell data')
	return [outDir, json]
}

export function captureClipboard(onWrite?: () => void) {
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

export async function readSiteSourceJson(url: string): Promise<unknown> {
	const match = /(?:^|\/)(sources\/[a-z0-9-]+\.json)(?:\?.*)?$/.exec(url)
	if (!match?.[1]) return null
	try {
		return JSON.parse(await readFile(path.join(site, match[1]), 'utf8')) as unknown
	} catch {
		return null
	}
}

export function makeFailOnceSourceFetch(
	requestedUrls: string[],
): (url: string) => Promise<unknown> {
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

export async function open(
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
	return trackApp({
		page,
		data: catalogue,
		storage: null,
		mount: must(document.getElementById('glimpse-app')),
		fetchJson,
		bridgeOptions,
	})
}

export function makeDiffAndSourceFetch(report: unknown): (url: string) => Promise<unknown> {
	return url =>
		url.includes('glimpse-diff.json') ? Promise.resolve(report) : readSiteSourceJson(url)
}

export function makeCrlfSourceFetch(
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

export async function openDev(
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
	return trackApp({
		page: { ...decoded, dev: true },
		data: options.catalogue ?? data,
		storage: null,
		mount: must(document.getElementById('glimpse-app')),
		devFeature: createDevFeature(),
		fetchJson: options.fetchJson ?? readSiteSourceJson,
		...(options.postJson ? { postJson: options.postJson } : {}),
		...(options.bridgeOptions ? { bridgeOptions: options.bridgeOptions } : {}),
	})
}

export const frame = () => must(document.querySelector<HTMLIFrameElement>(`#${ID} iframe`))

export type PostMessage = (message: unknown, targetOrigin: string) => void

export function fakeWindow(iframe: HTMLIFrameElement) {
	const fake = { postMessage: vi.fn<PostMessage>() }
	Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fake })
	return fake
}

export let preview: ReturnType<typeof fakeWindow>

export function spyFrame() {
	preview = fakeWindow(frame())
	return preview
}

export const sent = (): HostMessage[] =>
	preview.postMessage.mock.calls.map(([message]) => must(decodeHostMessage(message)))

export interface FakeCanvas {
	framework: string
	props: Record<string, string | number | boolean | null>
	failMount: boolean
	hangRuns: boolean
	taintRuns: boolean
	emptyOnReset: boolean
}

export function respondLikeCanvas(win: ReturnType<typeof fakeWindow>, exampleId = ID): FakeCanvas {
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

export const playButton = () =>
	must(
		[...document.querySelectorAll<HTMLButtonElement>('.panel-actions .button')].find(
			b => b.textContent === 'Play',
		),
	)

export const requestIdOf = (message: unknown): string | null => {
	const m = decodeHostMessage(message)
	return m && 'requestId' in m ? (m.requestId ?? null) : null
}

export function rejectEverything(win: ReturnType<typeof fakeWindow>, error: string) {
	win.postMessage.mockImplementation(message => {
		const requestId = requestIdOf(message)
		queueMicrotask(() => fromCanvas(win, { type: 'glimpse:error', message: error, requestId }))
	})
}

export function taintAgentCalls(win: ReturnType<typeof fakeWindow>) {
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

export function pauseRunCanvas(win: ReturnType<typeof fakeWindow>) {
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

export const loaded = (win: unknown, framework = 'react', agent = false, id = ID) =>
	fromCanvas(win, {
		type: 'glimpse:ready',
		id,
		framework,
		props: { label: 'Press me', size: 'md', disabled: false },
		requestId: null,
		agent,
	})

export function fromCanvas(source: unknown, message: unknown, origin = window.location.origin) {
	const event = new MessageEvent('message', { data: message, origin })
	Object.defineProperty(event, 'source', { value: source })
	window.dispatchEvent(event)
}

export function drawerTabButton(tab: string): HTMLButtonElement {
	return must(document.querySelector<HTMLButtonElement>(`ui-tabs-tab[value="${tab}"] button`))
}

export function toggleWorkbench() {
	return document.body.dispatchEvent(
		new KeyboardEvent('keydown', {
			key: 'j',
			code: 'KeyJ',
			bubbles: true,
			cancelable: true,
			...modKeyFlags(),
		}),
	)
}

export function specimenWorkbenchButton(id: string): HTMLButtonElement {
	return must(
		[...document.querySelectorAll<HTMLButtonElement>(`#${id} .specimen-actions button`)].find(
			b => b.textContent === 'Workbench',
		),
	)
}

export function mockColorSchemeMedia(initialDark: boolean) {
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

export function mockNarrowMedia(initialNarrow: boolean) {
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

export function attachDeferredMountCanvas(win: ReturnType<typeof fakeWindow>) {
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

export const element = (selector: string) => must(document.querySelector<HTMLElement>(selector))
export const click = (selector: string) => element(selector).click()
export const enter = (id = ID) => click('#' + id + ' .specimen-focus')
export const tabs = () =>
	[...document.querySelectorAll('.drawer-tablist ui-tabs-tab')].map(el => el.getAttribute('value'))

export const sendAlt = (key: string, code = key) => {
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

export const sendKey = (key: string, target: EventTarget = document.body) =>
	target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

export const modKeyFlags = (): KeyboardEventInit =>
	typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform)
		? { metaKey: true }
		: { ctrlKey: true }

export function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		throw new Error('Expected object')
	return Object.fromEntries(Object.entries(value))
}

export function asArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error('Expected array')
	return value
}

export function makePlaygroundPostJson(): NonNullable<AppOptions['postJson']> {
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

export function makeDevToolsPostJson(): NonNullable<AppOptions['postJson']> {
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

export function makeModelContextRecorder() {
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

export const mockChunkFetch: typeof fetch = () =>
	Promise.resolve(
		new Response('export default {}', {
			status: 200,
			headers: { 'Content-Type': 'text/javascript' },
		}),
	)

export function makeStaticJsonFetch(responses: Map<string, unknown>) {
	return (url: string): Promise<unknown> => Promise.resolve(responses.get(url) ?? null)
}

export function makeDynamicJsonFetch(responses: Map<string, () => Promise<unknown>>) {
	return (url: string): Promise<unknown> => responses.get(url)?.() ?? Promise.resolve(null)
}

export function makeDeferredPlaygroundFetch() {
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
