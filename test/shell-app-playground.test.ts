// @vitest-environment happy-dom
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { sha256 } from '../src/cache.js'
import { loadConfig } from '../src/config.js'
import { renderIndex } from '../src/html.js'
import { type CanvasMessage, decodeHostMessage } from '../src/runtime/protocol.js'
import { type AppOptions } from '../src/shell/app.js'
import { createDevFeature } from '../src/shell/dev.js'
import { decodePage } from '../src/shell/page.js'
import { runCommand } from '../src/shell/palette.js'
import {
	ID,
	app,
	asRecord,
	attachDeferredMountCanvas,
	captureClipboard,
	clearApp,
	data,
	fakeWindow,
	frame,
	loaded,
	makeCrlfSourceFetch,
	makeDeferredPlaygroundFetch,
	makeDevToolsPostJson,
	makeDiffAndSourceFetch,
	makePlaygroundPostJson,
	mockNarrowMedia,
	mockRect,
	must,
	open,
	openDev,
	readSiteSourceJson,
	respondLikeCanvas,
	sent,
	setupShellApp,
	site,
	spyFrame,
	trackApp,
} from './shell-app-helpers.js'

setupShellApp()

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
		clearApp()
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
		clearApp()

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
		expect(
			must(document.querySelector<HTMLInputElement>('.signature input.text-input')).value,
		).toBe('Press me')

		// Set an override again, then reset via glimpse_reset_controls
		await ctx.callTool('glimpse_set_controls', {
			example: ID,
			props: { label: 'Temporary' },
		})
		expect(
			must(document.querySelector<HTMLInputElement>('.signature input.text-input')).value,
		).toBe('Temporary')
		win.postMessage.mockClear()
		const resetToolRes = await ctx.callTool('glimpse_reset_controls', { example: ID })
		expect(resetToolRes.ok).toBe(true)
		expect(resetToolRes.result).toEqual({
			example: ID,
			props: { label: 'Press me', size: 'md', disabled: false },
		})
		expect(sent().map(m => m.type)).toContain('glimpse:reset-props')
		expect(
			must(document.querySelector<HTMLInputElement>('.signature input.text-input')).value,
		).toBe('Press me')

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
		clearApp()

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
			trackApp({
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
