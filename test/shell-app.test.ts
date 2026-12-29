// @vitest-environment happy-dom
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { type CanvasMessage, MAX_FIT_HEIGHT } from '../src/runtime/protocol.js'
import { type AppOptions } from '../src/shell/app.js'
import { BridgeTimeoutError, createBridge } from '../src/shell/bridge.js'
import { decodePage } from '../src/shell/page.js'
import { buildCommands, runCommand } from '../src/shell/palette.js'
import type { Window as HappyWindow } from 'happy-dom'
declare const window: typeof globalThis.window & Pick<HappyWindow, 'happyDOM'>
import {
	EVIL,
	FLUID,
	ID,
	app,
	captureClipboard,
	click,
	collectStyleRules,
	data,
	drawerTabButton,
	element,
	fakeWindow,
	frame,
	fromCanvas,
	loaded,
	makeDiffAndSourceFetch,
	makeModelContextRecorder,
	makePlaygroundPostJson,
	mediaBlocks,
	mockColorSchemeMedia,
	mockNarrowMedia,
	mockRect,
	modKeyFlags,
	must,
	nextFrame,
	open,
	openDev,
	pauseRunCanvas,
	playButton,
	readSiteSourceJson,
	requestIdOf,
	respondLikeCanvas,
	sendKey,
	sent,
	setupShellApp,
	site,
	specimenWorkbenchButton,
	spyFrame,
	taintAgentCalls,
	toggleWorkbench,
	trackApp,
} from './shell-app-helpers.js'

setupShellApp()

const ssrViewTransitionName = (root: HTMLElement, selector: string) =>
	getComputedStyle(must(root.querySelector<HTMLElement>(selector))).getPropertyValue(
		'view-transition-name',
	)

const signatureLabelInput = () =>
	must(document.querySelector<HTMLInputElement>('.signature input.text-input'))

const selectedToolName = () => element('.tool-list [aria-checked="true"]').dataset['toolName']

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
		trackApp({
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
			const closedSsr = ssrRoot()
			try {
				expect(ssrViewTransitionName(closedSsr, '.drawer')).toBe('none')
				expect(ssrViewTransitionName(closedSsr, '.shell-backdrop')).toBe('none')
			} finally {
				closedSsr.remove()
			}

			document.documentElement.dataset['glimpseDrawer'] = 'controls'
			const restoredSsr = ssrRoot()
			try {
				expect(ssrViewTransitionName(restoredSsr, '.drawer')).toBe('glimpse-drawer')
				expect(ssrViewTransitionName(restoredSsr, '.shell-backdrop')).toBe('glimpse-backdrop')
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
					expect(ssrViewTransitionName(focusSsr, selector)).toBe('none')
			} finally {
				delete document.documentElement.dataset['glimpseFocus']
				focusSsr.remove()
			}

			// Persisted Glimpse Reduce motion suppresses all named route snapshots
			document.documentElement.dataset['glimpseReduceMotion'] = 'true'
			const reducedSsr = ssrRoot()
			try {
				expect(ssrViewTransitionName(reducedSsr, '.nav')).toBe('none')
				expect(ssrViewTransitionName(reducedSsr, '.dock')).toBe('none')
				expect(ssrViewTransitionName(reducedSsr, '.drawer')).toBe('none')
				expect(ssrViewTransitionName(reducedSsr, '.shell-backdrop')).toBe('none')
				expect(ssrViewTransitionName(reducedSsr, '.doc-main')).toBe('none')
				expect(ssrViewTransitionName(reducedSsr, '.doc-aside')).toBe('none')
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
		const args = must(document.querySelector<HTMLTextAreaElement>('.focus-runner textarea'))
		const run = must(document.querySelector<HTMLButtonElement>('.focus-runner button'))
		const output = element('.focus-runner [role="status"]')
		const input = JSON.stringify({ example: ID, state: 'Pressed', resetControls: true })
		args.value = input
		run.click()
		await nextFrame()
		expect(pendingRuns).toHaveLength(1)
		expect(document.querySelector('[data-tool-name="snapshot"]')).toBeNull()
		expect(selectedToolName()).toBe('glimpse_run_state')
		expect(run.disabled).toBe(true)
		loaded(win, 'react', true)
		expect(selectedToolName()).toBe('glimpse_run_state')
		expect(run.disabled).toBe(true)
		must(pendingRuns.shift())()
		await nextFrame()
		expect(run.disabled).toBe(false)
		loaded(win)
		expect(selectedToolName()).toBe('glimpse_run_state')
		expect(args.value).toBe(input)
		expect(output.hidden).toBe(false)
		expect(JSON.parse(output.textContent)).toMatchObject({ example: ID, state: 'Pressed' })

		loaded(win, 'react', true)
		click('[data-tool-name="snapshot"]')
		loaded(win)
		expect(selectedToolName()).toBe(ctx.tools[0]?.name)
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
		await specimen.setProps({ label: 'Saved' })
		await specimen.setFramework('wc')
		expect(signatureLabelInput().value).toBe('')
		await specimen.setFramework('react')
		await vi.waitFor(() => expect(signatureLabelInput().value).toBe('Saved'))

		canvas.emptyOnReset = true
		await specimen.resetProps()
		await vi.waitFor(() => expect(signatureLabelInput().value).toBe('Press me'))

		signatureLabelInput().focus()
		signatureLabelInput().value = 'typing'
		await specimen.setProps({ label: 'Remote' }, { external: true })
		expect(signatureLabelInput().value).toBe('typing')
		expect(document.activeElement).toBe(signatureLabelInput())
		signatureLabelInput().blur()
		expect(signatureLabelInput().value).toBe('Remote')

		signatureLabelInput().focus()
		await specimen.setProps({ label: 'Stale' }, { external: true })
		signatureLabelInput().value = 'Newer'
		signatureLabelInput().dispatchEvent(new Event('input', { bubbles: true }))
		signatureLabelInput().blur()
		expect(signatureLabelInput().value).toBe('Newer')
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
			trackApp({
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
		expect(signatureLabelInput().value).toBe('Saved')
		await specimen.resetProps()
		expect(signatureLabelInput().value).toBe('Press me')

		win.postMessage.mockClear()
		loaded(win)
		expect(sent().filter(m => m.type === 'glimpse:set-props')).toEqual([])
	})
})
