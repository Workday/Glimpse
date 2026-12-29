// @vitest-environment happy-dom
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/web'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { SHELL_DIR } from '../src/paths.js'
import { type ShellData } from '../src/shell-data.js'
import { type AppOptions } from '../src/shell/app.js'
import { createBridge } from '../src/shell/bridge.js'
import { KEY_HINT_DELAY_MS } from '../src/shell/key-hints.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { buildCommands, runCommand } from '../src/shell/palette.js'
import { BUTTON_PROJECT } from './fixtures.js'
import type { Window as HappyWindow } from 'happy-dom'
declare const window: typeof globalThis.window & Pick<HappyWindow, 'happyDOM'>
import {
	FLUID,
	ID,
	app,
	captureClipboard,
	click,
	data,
	drawerTabButton,
	element,
	enter,
	fakeWindow,
	frame,
	loaded,
	makeDevToolsPostJson,
	makeDiffAndSourceFetch,
	mockNarrowMedia,
	mockRect,
	modKeyFlags,
	must,
	nextFrame,
	open,
	openDev,
	readSiteSourceJson,
	respondLikeCanvas,
	sendAlt,
	sendKey,
	sent,
	setupShellApp,
	site,
	specimenWorkbenchButton,
	spyFrame,
	tabs,
	toggleWorkbench,
	trackApp,
} from './shell-app-helpers.js'

setupShellApp()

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
		const tabButtons = [...document.querySelectorAll('.drawer-tablist button')]
		for (const tab of tabButtons) {
			const svg = must(tab.querySelector('svg'))
			expect(svg.getAttribute('viewBox')).toBe('0 0 16 16')
			expect(svg.getAttribute('aria-hidden')).toBe('true')
			expect(svg.childElementCount).toBeGreaterThan(0)
			expect(tab.querySelector('.drawer-tab-label')).not.toBeNull()
		}
		expect(tabButtons[2]?.querySelector('svg path[fill="currentColor"]')).not.toBeNull()
		expect(tabButtons[3]?.querySelector('svg circle[fill="currentColor"]')).not.toBeNull()
		expect(tabButtons.map(t => t.getAttribute('aria-label'))).toEqual([
			'Environment',
			'Controls',
			'States',
			'A11y (Accessibility)',
			'Diff',
			'WebMCP',
		])
		expect(tabButtons.map(t => t.textContent)).toEqual([
			'Env',
			'Controls',
			'States',
			'A11y',
			'Diff',
			'WebMCP',
		])
		expect(
			tabButtons.every(tab =>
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
		trackApp({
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
		trackApp({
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
			trackApp({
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

	trackApp({
		page: { doc: 'charts', root: '../', dataVersion: 'test' },
		data: dedupData,
		storage: null,
		mount,
		fetchText: () => Promise.reject(new Error('offline')),
	})
	return app
}

const currentTocAnchor = () => element('.doc-toc a[aria-current="location"]').getAttribute('href')

const currentTocLocation = () => element('.doc-toc [aria-current="location"]').getAttribute('href')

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
	return { ctx, scroll, current: currentTocAnchor }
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

		trackApp({
			page: { doc: 'guide', root: '../', dataVersion: 'test' },
			data: guideData,
			storage: null,
			mount,
		})

		const stage = must(document.querySelector<HTMLElement>('.stage'))
		const tocList = element('.doc-toc ol')
		const links = [...document.querySelectorAll<HTMLAnchorElement>('.doc-toc a')]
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
		expect(currentTocLocation()).toBe('#api')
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
		expect(currentTocLocation()).toBe('#events')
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
		expect(currentTocLocation()).toBe('#overview')
		expect(tocList.style.getPropertyValue('--toc-bar-y')).toBe('0px')
		expect(tocList.style.getPropertyValue('--toc-bar-h')).toBe('28px')
		expect(tocList.style.getPropertyValue('--toc-dot-y')).toBe('9px')
		expect(tocList.dataset['step']).toBe('b')

		must(overviewLink).click()
		expect(must(overviewLink).getAttribute('aria-current')).toBe('location')
		expect(currentTocLocation()).toBe('#overview')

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
		expect(currentTocLocation()).toBe('#overview')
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
		trackApp({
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
