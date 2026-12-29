import { createLinkStatus } from '../runtime/link-status.js'
import {
	type CanvasEnv,
	MAX_FIT_HEIGHT,
	type PropsPayload,
	toControlSpecs,
} from '../runtime/protocol.js'
import type { Ctx, DevDiffViewHost, DevLiveDiffPanel, Specimen } from './context.js'
import { frameworkLabel, h, icon, segmented } from './dom.js'
import { type EphemeralEdit, formatUnifiedDiff } from './playground.js'
import { createSandboxFrame } from './sandbox.js'
import { resolveCanvasUrl } from './specimen.js'

const MAX_DIFF_DISPLAY_LINES = 400
const MIN_LIVE_DIFF_HEIGHT = 240

type LiveMode = 'side' | 'swipe' | 'onion'
type LiveView = 'visual' | 'code'

const LIVE_MODES: { value: LiveMode; label: string }[] = [
	{ value: 'side', label: 'Split' },
	{ value: 'swipe', label: 'Swipe' },
	{ value: 'onion', label: 'Overlay' },
]

const section = (title: string, ...children: (Node | null)[]) =>
	h('section', { class: 'panel-section' }, h('h2', { class: 'panel-label' }, title), ...children)

const emptyState = (title: string, ...detail: (Node | string)[]) =>
	h(
		'div',
		{ class: 'empty' },
		h('p', { class: 'empty-title' }, title),
		detail.length > 0 ? h('p', null, ...detail) : null,
	)

function countUnifiedDiffLines(unified: string): { added: number; removed: number } {
	let added = 0
	let removed = 0
	for (const line of unified.split('\n')) {
		if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue
		if (line.startsWith('+')) added++
		else if (line.startsWith('-')) removed++
	}
	return { added, removed }
}

function renderUnifiedPre(unified: string): HTMLElement {
	const allLines = unified.split('\n')
	const truncated = allLines.length > MAX_DIFF_DISPLAY_LINES
	const visible = truncated ? allLines.slice(0, MAX_DIFF_DISPLAY_LINES) : allLines
	const nodes = visible.map(line => {
		const kind =
			line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
				? 'meta'
				: line.startsWith('+')
					? '+'
					: line.startsWith('-')
						? '-'
						: ' '
		return h('span', { class: 'line', 'data-kind': kind }, `${line}\n`)
	})
	if (truncated) {
		nodes.push(
			h(
				'span',
				{ class: 'line', 'data-kind': 'meta' },
				`… ${allLines.length - MAX_DIFF_DISPLAY_LINES} more lines truncated\n`,
			),
		)
	}
	return h(
		'pre',
		{ class: 'line-diff mono playground-diff', tabindex: 0, 'data-playground-diff': '' },
		nodes,
	)
}

export function createLiveDiffPanel(
	ctx: Ctx,
	rerender: (force?: boolean) => void,
	copyPrompt: (target: Specimen) => HTMLButtonElement,
	options: { allowSave: boolean },
): DevLiveDiffPanel {
	let liveFeedback: string | null = null
	let liveError: string | null = null
	let liveBusy = false

	return {
		clearFeedback() {
			liveFeedback = null
			liveError = null
		},

		render(header, modeBar, liveEdited) {
			const activeSpecimen = ctx.active()
			const target =
				(activeSpecimen &&
				activeSpecimen.ephemeral(activeSpecimen.liveFramework ?? activeSpecimen.framework) !== null
					? activeSpecimen
					: liveEdited[0]) ?? activeSpecimen
			const fw = target ? (target.liveFramework ?? target.framework) : ''
			const variant = target ? (target.liveVariant() ?? target.variant()) : undefined
			const edit = target ? target.ephemeral(fw) : null
			const baseSource = target ? target.baseSource(fw) : ''
			const unified =
				edit && variant ? formatUnifiedDiff(variant.file, baseSource, edit.source) : null
			const { added, removed } = unified ? countUnifiedDiffLines(unified) : { added: 0, removed: 0 }
			const trimmedCss = edit?.css.trim() ?? ''
			const cssLines = trimmedCss === '' ? 0 : trimmedCss.split('\n').length
			const sourceChanged = edit !== null && edit.source !== baseSource
			const dirty = edit !== null && (sourceChanged || cssLines > 0)

			const copyPromptButton = target ? copyPrompt(target) : null

			const resetButton = target
				? h(
						'button',
						{
							type: 'button',
							class: 'button ghost small',
							disabled: !dirty || liveBusy,
							'data-playground-reset': '',
						},
						icon('reset'),
						h('span', null, 'Reset'),
					)
				: null
			resetButton?.addEventListener('click', () => {
				if (!target || liveBusy) return
				liveBusy = true
				liveError = null
				liveFeedback = 'Resetting…'
				rerender(true)
				void (async () => {
					try {
						await ctx.resetEdit(target.example.id)
						liveFeedback = 'Reset'
					} catch (error: unknown) {
						liveError = error instanceof Error ? error.message : String(error)
						liveFeedback = null
					} finally {
						liveBusy = false
						rerender(true)
					}
				})()
			})

			const saveButton =
				options.allowSave && target
					? h(
							'button',
							{
								type: 'button',
								class: 'button primary small',
								disabled: !sourceChanged || liveBusy,
								'data-playground-save': '',
							},
							h('span', null, 'Save source'),
						)
					: null
			saveButton?.addEventListener('click', () => {
				if (!target || liveBusy) return
				liveBusy = true
				liveError = null
				liveFeedback = 'Saving…'
				rerender(true)
				void (async () => {
					try {
						const saved = await ctx.saveEdit(target.example.id)
						liveFeedback = `Saved ${saved.file}`
					} catch (error: unknown) {
						liveError = error instanceof Error ? error.message : String(error)
						liveFeedback = null
					} finally {
						liveBusy = false
						rerender(true)
					}
				})()
			})

			const cards: HTMLElement[] = []
			if (unified && variant) {
				cards.push(
					h(
						'details',
						{ class: 'expandable-card', open: true },
						h(
							'summary',
							{ class: 'card-summary' },
							icon('chevron'),
							h('span', { class: 'chip' }, 'Source'),
							h('span', { class: 'card-title mono' }, variant.file),
							h('span', { class: 'card-count mono' }, `+${added} -${removed}`),
						),
						h('div', { class: 'card-body' }, renderUnifiedPre(unified)),
					),
				)
			}
			if (trimmedCss !== '') {
				cards.push(
					h(
						'details',
						{ class: 'expandable-card', open: true },
						h(
							'summary',
							{ class: 'card-summary' },
							icon('chevron'),
							h('span', { class: 'chip' }, 'CSS'),
							h('span', { class: 'card-title' }, 'Ephemeral CSS'),
							h('span', { class: 'card-count mono' }, `${cssLines}L`),
						),
						h(
							'div',
							{ class: 'card-body' },
							h(
								'pre',
								{ class: 'line-diff mono playground-diff', tabindex: 0 },
								trimmedCss
									.split('\n')
									.map(line => h('span', { class: 'line', 'data-kind': '+' }, `+ ${line}\n`)),
							),
						),
					),
				)
			}

			const switcherSection =
				liveEdited.length > 1
					? section(
							'Modified examples',
							h(
								'ul',
								{ class: 'diff-list', role: 'list' },
								liveEdited.map(specimen =>
									h(
										'li',
										null,
										h(
											'button',
											{
												type: 'button',
												class: 'diff-item',
												'data-diff-key': specimen.example.id,
												'aria-current': target === specimen ? 'true' : null,
												onclick: () => ctx.setActive(specimen.example.id),
											},
											h('span', { class: 'diff-item-title' }, specimen.example.title),
											h('span', { class: 'chip', 'data-status': 'changed' }, 'live'),
										),
									),
								),
							),
						)
					: null

			const statusText =
				liveFeedback ??
				(dirty
					? options.allowSave
						? 'Live edit (in memory)'
						: 'Live edit (ephemeral sandbox)'
					: options.allowSave
						? 'In sync with disk'
						: 'Original source')

			return [
				header,
				...(modeBar ? [modeBar] : []),
				h(
					'dl',
					{ class: 'panel-counts' },
					h(
						'div',
						{ 'data-tone': added > 0 ? 'success' : 'neutral' },
						h('dt', null, 'Added'),
						h('dd', null, `+${added}`),
					),
					h(
						'div',
						{ 'data-tone': removed > 0 ? 'danger' : 'neutral' },
						h('dt', null, 'Removed'),
						h('dd', null, `-${removed}`),
					),
					h(
						'div',
						{ 'data-tone': cssLines > 0 ? 'warning' : 'neutral' },
						h('dt', null, 'CSS'),
						h('dd', null, cssLines > 0 ? `${cssLines}L` : '0'),
					),
				),
				...(variant
					? [
							h(
								'div',
								{ class: 'playground-meta' },
								h('span', { class: 'mono subtle' }, variant.file),
								h(
									'span',
									{
										class: 'playground-status mono subtle',
										role: 'status',
										'aria-live': 'polite',
									},
									statusText,
								),
							),
						]
					: []),
				...(liveError
					? [
							h(
								'p',
								{ class: 'panel-error', role: 'alert', 'data-playground-error': '' },
								liveError,
							),
						]
					: []),
				...(copyPromptButton || resetButton || saveButton
					? [h('div', { class: 'panel-actions' }, copyPromptButton, resetButton, saveButton)]
					: []),
				...(options.allowSave && cssLines
					? [h('p', { class: 'subtle' }, 'CSS overrides remain temporary after saving source.')]
					: []),
				...(switcherSection ? [switcherSection] : []),
				cards.length > 0
					? section('Code changes', h('div', { class: 'panel-cards' }, ...cards))
					: emptyState(
							target ? 'No live code changes' : 'No example selected',
							...(target
								? [
										'Agent edits via ',
										h('code', null, 'glimpse_edit_example'),
										' appear here with visual and code diffs.',
									]
								: []),
						),
			]
		},
	}
}

function unifiedCodeDiff(file: string, before: string, after: string, css: string): HTMLElement {
	const unified = formatUnifiedDiff(file, before, after)
	const trimmedCss = css.trim()
	const nodes: HTMLElement[] = []
	if (unified) {
		const allLines = unified.split('\n')
		const truncated = allLines.length > MAX_DIFF_DISPLAY_LINES
		const visible = truncated ? allLines.slice(0, MAX_DIFF_DISPLAY_LINES) : allLines
		const lineNodes = visible.map(line => {
			const kind =
				line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
					? 'meta'
					: line.startsWith('+')
						? '+'
						: line.startsWith('-')
							? '-'
							: ' '
			return h('span', { class: 'line', 'data-kind': kind }, `${line}\n`)
		})
		if (truncated) {
			lineNodes.push(
				h(
					'span',
					{ class: 'line', 'data-kind': 'meta' },
					`… ${allLines.length - MAX_DIFF_DISPLAY_LINES} more lines truncated\n`,
				),
			)
		}
		nodes.push(h('pre', { class: 'line-diff mono', tabindex: 0 }, lineNodes))
	}
	if (trimmedCss !== '') {
		const allCssLines = trimmedCss.split('\n')
		const cssTruncated = allCssLines.length > MAX_DIFF_DISPLAY_LINES
		const visibleCss = cssTruncated ? allCssLines.slice(0, MAX_DIFF_DISPLAY_LINES) : allCssLines
		const cssNodes = visibleCss.map(line =>
			h('span', { class: 'line', 'data-kind': '+' }, `+ ${line}\n`),
		)
		if (cssTruncated) {
			cssNodes.push(
				h(
					'span',
					{ class: 'line', 'data-kind': 'meta' },
					`… ${allCssLines.length - MAX_DIFF_DISPLAY_LINES} more lines truncated\n`,
				),
			)
		}
		nodes.push(
			h(
				'section',
				{ class: 'panel-section' },
				h('h2', { class: 'panel-label' }, 'Ephemeral CSS'),
				h('pre', { class: 'line-diff mono', tabindex: 0 }, cssNodes),
			),
		)
	}
	if (nodes.length === 0) {
		return h('p', { class: 'empty' }, 'No code or CSS differences.')
	}
	return h('div', { class: 'diff-code-stack' }, ...nodes)
}

function declaredDefaults(edit: EphemeralEdit): PropsPayload {
	const defaults: PropsPayload = {}
	for (const c of edit.controls) {
		if (c.default !== undefined) defaults[c.name] = c.default
	}
	return defaults
}

function findLiveTarget(
	ctx: Ctx,
): { specimen: Specimen; framework: string; edit: EphemeralEdit } | null {
	const active = ctx.active()
	if (active) {
		const fw = active.liveFramework ?? active.framework
		const edit = active.ephemeral(fw)
		if (edit) return { specimen: active, framework: fw, edit }
	}
	for (const specimen of ctx.specimens.values()) {
		const fw = specimen.liveFramework ?? specimen.framework
		const edit = specimen.ephemeral(fw)
		if (edit) return { specimen, framework: fw, edit }
	}
	return null
}

export interface LiveDiffStageController {
	renderLive(refocusList: boolean): void
	cleanup(): void
	syncProps(): void
	syncTheme(theme: CanvasEnv['theme']): void
}

export function createLiveDiffStageController(host: DevDiffViewHost): LiveDiffStageController {
	const { ctx, el, header, body, metaRow, breadcrumb, titleEl, statusChip, metaText } = host
	let liveMode: LiveMode = 'swipe'
	let liveView: LiveView = 'visual'

	const mountError = h('p', { class: 'panel-error', role: 'alert', hidden: true })
	metaRow.after(mountError)

	const liveViewSwitch = segmented(
		'Live comparison',
		liveView,
		[
			{ value: 'visual', label: 'Visual' },
			{ value: 'code', label: 'Code' },
		],
		v => {
			liveView = v === 'code' ? 'code' : 'visual'
			host.rerender()
		},
	)
	const liveModeSwitch = segmented('Live diff mode', liveMode, LIVE_MODES, v => {
		liveMode = LIVE_MODES.find(m => m.value === v)?.value ?? 'side'
		host.rerender()
	})

	let liveVisualState: {
		key: string
		entryUrl: string
		cssUrl: string | null
		sandboxed: boolean
		mountGen: number
		frames: [HTMLIFrameElement, HTMLIFrameElement]
		beforeFrame: HTMLIFrameElement
		afterFrame: HTMLIFrameElement
		afterSlot: HTMLElement
		heights: [number, number]
		stageEl: HTMLElement
		applyMode: () => void
		specimen: Specimen
		framework: string
		abortSandbox: (() => void) | null
	} | null = null

	const linkStatus = createLinkStatus(document)
	const cleanupLiveFrames = () => {
		linkStatus.clear()
		mountError.hidden = true
		if (!liveVisualState) return
		liveVisualState.mountGen += 1
		liveVisualState.abortSandbox?.()
		for (const frame of liveVisualState.frames) ctx.bridge.detach(frame)
		liveVisualState.stageEl.remove()
		liveVisualState = null
	}

	const canvasSrcFor = (specimen: Specimen, framework: string): string | null => {
		const params = new URLSearchParams({ id: specimen.example.id, fw: framework, fit: '1' })
		return resolveCanvasUrl(ctx, params, ctx.store.get().env)
	}

	const syncHeights = (state: NonNullable<typeof liveVisualState>) => {
		const synced = Math.max(state.heights[0], state.heights[1])
		state.beforeFrame.style.height = `${synced}px`
		state.afterFrame.style.height = `${synced}px`
	}

	const mountSandboxAfter = (
		state: NonNullable<typeof liveVisualState>,
		edit: EphemeralEdit,
		replaceExisting: boolean,
	) => {
		const bundle = edit.sandbox
		if (!bundle) return
		mountError.hidden = true
		state.mountGen += 1
		const myGen = state.mountGen
		state.abortSandbox?.()
		state.abortSandbox = null

		const oldAfter = state.afterFrame
		const prepared = createSandboxFrame({
			className: 'diff-live-frame',
			title: `${state.specimen.example.title} — Live edit (sandbox)`,
			theme: ctx.store.get().env.theme,
			height: `${Math.max(state.heights[0], state.heights[1])}px`,
		})
		state.abortSandbox = prepared.abort
		if (replaceExisting) {
			ctx.bridge.detach(oldAfter)
			oldAfter.replaceWith(prepared.iframe)
			state.afterFrame = prepared.iframe
			state.frames = [state.beforeFrame, prepared.iframe]
		} else {
			state.afterFrame = prepared.iframe
			state.frames = [state.beforeFrame, prepared.iframe]
		}
		ctx.bridge.attachPort(prepared.iframe, state.specimen.example.id, prepared.port)
		ctx.bridge.listen(prepared.iframe, message => {
			if (message.type === 'glimpse:simulated-link') linkStatus.show(message)
			if (message.type === 'glimpse:height') {
				state.heights[1] = Math.min(MAX_FIT_HEIGHT, Math.max(MIN_LIVE_DIFF_HEIGHT, message.height))
				syncHeights(state)
			}
		})
		void (async () => {
			try {
				await prepared.startBoot({
					bundle,
					props: declaredDefaults(edit),
					env: ctx.store.get().env,
					fit: true,
					simulateLinks: state.specimen.example.links === 'simulate',
					...(state.specimen.example.wrap === false ? { wrap: false } : {}),
				})
				await ctx.bridge.whenReady(prepared.iframe)
				if (liveVisualState !== state || state.mountGen !== myGen) return
				const props = state.specimen.propOverrides(state.framework)
				if (Object.keys(props).length > 0) {
					ctx.bridge.send(prepared.iframe, { type: 'glimpse:set-props', props })
				}
			} catch (error) {
				if (liveVisualState !== state || state.mountGen !== myGen) return
				mountError.textContent = `Live preview failed to mount: ${error instanceof Error ? error.message : String(error)}`
				mountError.hidden = false
			}
		})()
	}

	const mountAfterFrame = (state: NonNullable<typeof liveVisualState>, edit: EphemeralEdit) => {
		if (edit.sandbox) {
			mountSandboxAfter(state, edit, true)
			return
		}
		mountError.hidden = true
		state.mountGen += 1
		const myGen = state.mountGen
		void (async () => {
			try {
				await ctx.bridge.mountEphemeral(state.afterFrame, {
					example: state.specimen.example.id,
					framework: state.framework,
					entryUrl: edit.entryUrl,
					cssUrl: edit.cssUrl,
					controls: toControlSpecs(edit.controls),
					props: declaredDefaults(edit),
				})
				if (liveVisualState !== state || state.mountGen !== myGen) return
				const props = state.specimen.propOverrides(state.framework)
				if (Object.keys(props).length > 0) {
					ctx.bridge.send(state.afterFrame, { type: 'glimpse:set-props', props })
				}
			} catch (error) {
				if (liveVisualState !== state || state.mountGen !== myGen) return
				mountError.textContent = `Live preview failed to mount: ${error instanceof Error ? error.message : String(error)}`
				mountError.hidden = false
			}
		})()
	}

	const liveVisual = (
		specimen: Specimen,
		framework: string,
		edit: EphemeralEdit,
	): HTMLElement | null => {
		const isSandboxed = Boolean(edit.sandbox)
		const key = `${specimen.example.id}\0${framework}\0${isSandboxed ? 'sandbox' : 'dev'}`
		if (liveVisualState && liveVisualState.key === key) {
			liveVisualState.applyMode()
			if (liveVisualState.entryUrl !== edit.entryUrl || liveVisualState.cssUrl !== edit.cssUrl) {
				liveVisualState.entryUrl = edit.entryUrl
				liveVisualState.cssUrl = edit.cssUrl
				mountAfterFrame(liveVisualState, edit)
			}
			return null
		}
		cleanupLiveFrames()
		const src = canvasSrcFor(specimen, framework)
		if (!src) {
			return h('p', { class: 'empty' }, 'Could not resolve preview canvas URL.')
		}
		const theme = ctx.store.get().env.theme
		const heights: [number, number] = [MIN_LIVE_DIFF_HEIGHT, MIN_LIVE_DIFF_HEIGHT]
		let stateRef: NonNullable<typeof liveVisualState> | null = null

		const makeCanvasFrame = (label: string, ephemeral: boolean): HTMLIFrameElement => {
			const frame = h('iframe', {
				class: 'diff-live-frame',
				title: `${specimen.example.title} — ${label}`,
				'aria-description': 'Press Alt+. to exit preview',
				src,
			})
			frame.style.colorScheme = theme
			frame.style.height = `${MIN_LIVE_DIFF_HEIGHT}px`
			let mountedEphemeral = false
			ctx.bridge.attach(frame, specimen.example.id)
			ctx.bridge.listen(frame, message => {
				if (message.type === 'glimpse:ready') {
					ctx.bridge.send(frame, { type: 'glimpse:set-env', env: ctx.store.get().env })
					if (ephemeral && !mountedEphemeral) {
						mountedEphemeral = true
						const latest = specimen.ephemeral(framework) ?? edit
						if (stateRef) mountAfterFrame(stateRef, latest)
					} else if (!ephemeral) {
						const props = specimen.propOverrides(framework)
						if (Object.keys(props).length > 0) {
							ctx.bridge.send(frame, { type: 'glimpse:set-props', props })
						}
					}
				} else if (message.type === 'glimpse:simulated-link') {
					linkStatus.show(message)
				} else if (message.type === 'glimpse:height') {
					heights[ephemeral ? 1 : 0] = Math.min(
						MAX_FIT_HEIGHT,
						Math.max(MIN_LIVE_DIFF_HEIGHT, message.height),
					)
					if (stateRef) syncHeights(stateRef)
				}
			})
			return frame
		}

		const beforeLabel = isSandboxed ? 'Original' : 'Original (disk)'
		const afterLabel = isSandboxed ? 'Live edit (sandbox)' : 'Live edit (in memory)'
		const beforeFrame = makeCanvasFrame(beforeLabel, false)
		let afterFrame: HTMLIFrameElement
		let initialSandboxBoot: (() => void) | null = null

		if (isSandboxed && edit.sandbox) {
			const placeholder = h('iframe', {
				class: 'diff-live-frame',
				title: `${specimen.example.title} — ${afterLabel}`,
				sandbox: 'allow-scripts',
				referrerpolicy: 'no-referrer',
			})
			placeholder.style.colorScheme = theme
			placeholder.style.height = `${MIN_LIVE_DIFF_HEIGHT}px`
			afterFrame = placeholder
			initialSandboxBoot = () => {
				if (stateRef) mountSandboxAfter(stateRef, edit, true)
			}
		} else {
			afterFrame = makeCanvasFrame(afterLabel, true)
		}

		const beforeSlot = h(
			'figure',
			{ class: 'diff-figure diff-live-slot diff-live-before' },
			beforeFrame,
			h('figcaption', { class: 'mono subtle' }, beforeLabel),
		)
		const afterSlot = h(
			'figure',
			{ class: 'diff-figure diff-live-slot diff-live-after' },
			afterFrame,
			h('figcaption', { class: 'mono subtle' }, afterLabel),
		)
		const stageEl = h(
			'div',
			{ class: 'diff-live-stage', 'data-mode': liveMode, 'data-live-diff': '' },
			beforeSlot,
			afterSlot,
		)
		const setMode = host.comparison(stageEl, afterSlot, isSandboxed ? 'Original' : 'Disk', 'Live')
		const applyMode = () => {
			setMode(liveMode)
			if (liveMode !== 'side') body.scrollLeft = 0
		}
		applyMode()
		stateRef = {
			key,
			entryUrl: edit.entryUrl,
			cssUrl: edit.cssUrl,
			sandboxed: isSandboxed,
			mountGen: 0,
			frames: [beforeFrame, afterFrame],
			beforeFrame,
			afterFrame,
			afterSlot,
			heights,
			stageEl,
			applyMode,
			specimen,
			framework,
			abortSandbox: null,
		}
		liveVisualState = stateRef
		if (initialSandboxBoot) queueMicrotask(initialSandboxBoot)
		return stageEl
	}

	return {
		renderLive(refocusList) {
			const target = findLiveTarget(ctx)
			if (!target) {
				cleanupLiveFrames()
				host.setShowingEntry(false)
				el.replaceChildren(
					h(
						'div',
						{ class: 'diff-empty' },
						h('h1', null, 'No live edits'),
						h(
							'p',
							null,
							'Ask an agent to edit an example with ',
							h('code', null, 'glimpse_edit_example'),
							' to compare the original and live preview here.',
						),
						host.makeEmptyActions(),
					),
				)
				if (refocusList) el.querySelector<HTMLElement>('[data-diff-list]')?.focus()
				return
			}
			const { specimen, framework, edit } = target
			const doc = ctx.docOf(specimen.example.id)
			const variant = specimen.example.variants.find(v => v.framework === framework)
			const file = variant?.file ?? specimen.example.id

			breadcrumb.textContent = edit.sandbox
				? 'original → live edit (sandbox)'
				: 'disk → live edit (in memory)'
			titleEl.textContent = doc
				? `${doc.title} / ${specimen.example.title}`
				: specimen.example.title
			statusChip.dataset['status'] = 'changed'
			statusChip.textContent = 'live edit'
			metaText.textContent = `${frameworkLabel(framework)} · ${file}`

			const showModes = liveView === 'visual'
			const showSlider = showModes && (liveMode === 'swipe' || liveMode === 'onion')
			host.syncToolbar(liveViewSwitch, showModes ? liveModeSwitch : null, showSlider)

			if (liveView === 'visual') {
				if (ctx.store.get().stage === 'diff') {
					const next = liveVisual(specimen, framework, edit)
					if (next)
						body.replaceChildren(
							next,
							...(specimen.example.links === 'simulate' ? [linkStatus.el] : []),
						)
				}
			} else {
				cleanupLiveFrames()
				body.replaceChildren(
					unifiedCodeDiff(file, specimen.baseSource(framework), edit.source, edit.css),
				)
			}

			if (!host.isShowingEntry()) {
				el.replaceChildren(header, body)
				host.setShowingEntry(true)
			}
			if (refocusList) el.querySelector<HTMLElement>('[data-diff-list]')?.focus()
		},

		cleanup: cleanupLiveFrames,

		syncProps() {
			if (!liveVisualState) return
			const props = liveVisualState.specimen.propOverrides(liveVisualState.framework)
			const message =
				Object.keys(props).length > 0
					? ({ type: 'glimpse:set-props', props } as const)
					: ({ type: 'glimpse:reset-props' } as const)
			ctx.bridge.send(liveVisualState.beforeFrame, message)
			ctx.bridge.send(liveVisualState.afterFrame, message)
		},

		syncTheme(theme) {
			if (!liveVisualState) return
			for (const frame of liveVisualState.frames) frame.style.colorScheme = theme
		},
	}
}
