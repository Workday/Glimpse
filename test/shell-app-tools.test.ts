// @vitest-environment happy-dom
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { decodeHostMessage } from '../src/runtime/protocol.js'
import { type ShellData } from '../src/shell-data.js'
import { buildDocMarkdown } from '../src/shell/agent-rail.js'
import { BridgeTimeoutError, createBridge } from '../src/shell/bridge.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { buildCommands, runCommand } from '../src/shell/palette.js'
import { buildEditorUri } from '../src/shell/editor.js'
import { renderSpecDoc } from '../src/spec-doc.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'
import {
	ID,
	TABLE_SKILL,
	app,
	asArray,
	asRecord,
	buildSite,
	captureClipboard,
	data,
	fakeWindow,
	frame,
	fromCanvas,
	loaded,
	mockRect,
	modKeyFlags,
	must,
	nextFrame,
	open,
	readSiteSourceJson,
	rejectEverything,
	respondLikeCanvas,
	sendKey,
	sent,
	setActiveSite,
	setupShellApp,
	site,
	skillData,
	skillSite,
	spyFrame,
	trackApp,
} from './shell-app-helpers.js'

setupShellApp({ includeSkills: true })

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
		must(document.querySelector<HTMLDetailsElement>('.a11y-rule')).open = false
		must(document.querySelector<HTMLButtonElement>('[data-rerun]')).focus()
		await ctx.runA11y(ID)
		expect(document.activeElement).toBe(document.querySelector('[data-rerun]'))
		expect(document.querySelector('.drawer > [role="status"]:last-child')?.textContent).toContain(
			'Audit complete. Violations 1',
		)
		expect(must(document.querySelector<HTMLDetailsElement>('.a11y-rule')).open).toBe(false)
		must(document.querySelector<HTMLDetailsElement>('.a11y-rule')).open = true
		await ctx.runA11y(ID)
		expect(must(document.querySelector<HTMLDetailsElement>('.a11y-rule')).open).toBe(true)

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
		trackApp({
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
		trackApp({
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
		trackApp({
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
		trackApp({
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

const selectedState = () =>
	document.querySelector('.stepper-item[data-selected="true"] .stepper-name')?.textContent

function commandGroups(commands: ReturnType<typeof buildCommands>): Map<string, string[]> {
	const groups = new Map<string, string[]>()
	for (const c of commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c.value])
	return groups
}

describe('skill pages', () => {
	let componentSite = ''
	let componentData: ShellData
	let copied: string[]

	beforeAll(() => {
		componentSite = site
		componentData = data
		setActiveSite(skillSite, skillData)
	})

	afterAll(() => {
		setActiveSite(componentSite, componentData)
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
			['skills/overview', 'Overview'],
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
		expect(groups.get('Skills')).toEqual([
			'doc:skills--overview',
			'doc:skill-form-recipes',
			'doc:skill-table-recipes',
		])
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

	it('hydrates skills/index.html with skill catalog cards and Use these skills rail', async () => {
		const { ctx } = await open('skills/index.html')
		const header = must(document.querySelector('.doc-header'))
		expect(header.querySelector('.kind-badge')?.textContent).toBe('Agent Skills')
		expect(header.querySelector('.doc-eyebrow-name')?.textContent).toBe('2 skills')
		expect(header.querySelector('.doc-title')?.textContent).toBe('Skills')
		expect(header.querySelectorAll('.meta-strip dt')).toHaveLength(1)
		expect(header.querySelector('.meta-strip dt')?.textContent).toBe('raw')

		const cards = [...document.querySelectorAll('.glimpse-catalog .card')]
		expect(cards.map(card => card.querySelector('.card-title')?.textContent)).toEqual([
			'form-recipes',
			'Table recipes',
		])

		const rail = must(document.querySelector('.skill-rail'))
		expect(rail.getAttribute('aria-label')).toBe('Use these skills')
		expect(rail.querySelector('.agent-focus')?.textContent).toBe('2 skills')
		expect(rail.querySelector('a[data-doc-raw]')?.getAttribute('href')).toBe('../skills/index.md')

		must(rail.querySelector<HTMLButtonElement>('.agent-btn.primary')).click()
		await vi.waitFor(() => expect(copied.length).toBeGreaterThan(0))
		expect(copied.at(-1)).toContain('# Skills')
		expect(copied.at(-1)).toContain('Table recipes')

		runCommand(ctx, 'agent:prompt-use-skills')
		await Promise.resolve()
		const prompt = must(copied.at(-1))
		expect(prompt).toContain('glimpse_list_skills()')
		expect(prompt).toContain('`table-recipes`')
		expect(prompt).toContain('`form-recipes`')

		// WebMCP drawer prompt on Skills overview targets skill tools, not an empty component prompt
		ctx.openDrawer('webmcp')
		const webmcpPrompt = must(document.querySelector('.drawer .prompt-text')).textContent
		expect(webmcpPrompt).toContain('glimpse_list_skills()')
		expect(webmcpPrompt).toContain('glimpse_get_skill')
		expect(webmcpPrompt).not.toContain('Skills ()')
	})

	it('adds hoverable # heading anchor links on h2-h4 that update the hash and copy permalinks without polluting markdown', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/button.glimpse.md': [
				'# Button',
				'',
				'## Usage',
				'',
				'### Variants',
				'',
				'#### Ghost',
				'',
				'##### Fine print',
				'',
				'###### Footnote',
				'',
				'```glimpse',
				'src: ./examples/Basic',
				'title: Basic',
				'```',
			].join('\n'),
		})
		const [headingSite, headingData] = await buildSite(root)
		const prevSite = skillSite
		const prevData = skillData
		setActiveSite(headingSite, headingData)
		try {
			const { ctx } = await open('docs/docs-button.html')
			const article = must(document.querySelector<HTMLElement>('#glimpse-doc'))
			expect(document.querySelector('h1 .heading-anchor')).toBeNull()
			expect(article.querySelector('h2[id] .heading-anchor')).not.toBeNull()
			expect(article.querySelector('h3[id] .heading-anchor')).not.toBeNull()
			expect(article.querySelector('h4[id] .heading-anchor')).not.toBeNull()
			expect(article.querySelector('h5 .heading-anchor')).toBeNull()
			expect(article.querySelector('h6 .heading-anchor')).toBeNull()
			expect(document.querySelector('.specimen-title .heading-anchor')).toBeNull()

			const h2 = must(article.querySelector<HTMLElement>('h2[id]'))
			const anchor = must(h2.querySelector<HTMLAnchorElement>('.heading-anchor'))
			expect(anchor.getAttribute('href')).toBe(`#${encodeURIComponent(h2.id)}`)

			// Modified clicks should not intercept or copy
			anchor.dispatchEvent(
				new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }),
			)
			await Promise.resolve()
			expect(copied).toHaveLength(0)

			// Unmodified click updates URL hash, locks outline on section, copies permalink, and sets data-copied
			anchor.click()
			await vi.waitFor(() => expect(anchor.dataset['copied']).toBe('true'))
			expect(location.hash).toBe(`#${encodeURIComponent(h2.id)}`)
			expect(copied.at(-1)).toBe(new URL(`#${encodeURIComponent(h2.id)}`, location.href).href)
			expect(
				document
					.querySelector(`.doc-toc a[href="#${encodeURIComponent(h2.id)}"]`)
					?.getAttribute('aria-current'),
			).toBe('location')

			// Clicking a lower h3 heading also locks the outline to that heading
			const h3 = must(article.querySelector<HTMLElement>('h3[id]'))
			const h3Anchor = must(h3.querySelector<HTMLAnchorElement>('.heading-anchor'))
			h3Anchor.click()
			await vi.waitFor(() => expect(h3Anchor.dataset['copied']).toBe('true'))
			expect(
				document
					.querySelector(`.doc-toc a[href="#${encodeURIComponent(h3.id)}"]`)
					?.getAttribute('aria-current'),
			).toBe('location')

			// Fallback doc markdown builder never leaks '#' into headings
			const md = buildDocMarkdown(must(ctx.doc), article, ctx, { includeLive: false })
			expect(md).toContain('## Usage')
			expect(md).toContain('### Variants')
			expect(md).toContain('#### Ghost')
			expect(md).not.toMatch(/^#{2,4} .*#$/m)
		} finally {
			setActiveSite(prevSite, prevData)
		}
	})
})
