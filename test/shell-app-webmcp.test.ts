// @vitest-environment happy-dom
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { formatShortcut } from '@ui-sdk/web'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { renderIndex } from '../src/html.js'
import { type HostMessage, MAX_FIT_HEIGHT, decodeHostMessage } from '../src/runtime/protocol.js'
import { frameworkLabel } from '../src/shell-data.js'
import { type App, type AppOptions } from '../src/shell/app.js'
import { boot } from '../src/shell/boot.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { buildCommands, runCommand } from '../src/shell/palette.js'
import { resolveCanvasUrl } from '../src/shell/specimen.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'
import {
	FLUID,
	ID,
	app,
	buildSite,
	captureClipboard,
	click,
	data,
	element,
	enter,
	fakeWindow,
	frame,
	fromCanvas,
	loaded,
	makeCrlfSourceFetch,
	makeDevToolsPostJson,
	makeDynamicJsonFetch,
	makeFailOnceSourceFetch,
	makeModelContextRecorder,
	makeStaticJsonFetch,
	mockChunkFetch,
	mockRect,
	must,
	open,
	openDev,
	type PostMessage,
	readSiteSourceJson,
	respondLikeCanvas,
	sendKey,
	setupShellApp,
	site,
	spyFrame,
	trackApp,
} from './shell-app-helpers.js'

setupShellApp()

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
		trackApp({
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
			trackApp({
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
		expect(document.querySelectorAll('.nav-doc')).toHaveLength(3)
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
		trackApp({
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
		trackApp({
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

		trackApp({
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
