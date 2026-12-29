import type { Ctx, DevFeature } from './context.js'
import {
	DEFAULT_THRESHOLD,
	type DiffCompareMode,
	type DiffEntry,
	type DiffStatus,
	type ImpactTier,
	analyzeEntryImpact,
	buildUpgradePrompt,
	compareImages,
	diffEntryId,
	groupExampleImpacts,
	lineDiff,
	pixelDiff,
	resolveDiffState,
	resolveSiteAsset,
	summarizeReleaseVerdict,
} from './diff.js'
import { copyButtons, copyText, frameworkLabel, h, icon, segmented } from './dom.js'
import { createLiveDiffStageController } from './live-diff.js'

const MODES: { value: DiffCompareMode; label: string }[] = [
	{ value: 'side', label: 'Split' },
	{ value: 'swipe', label: 'Swipe' },
	{ value: 'onion', label: 'Overlay' },
	{ value: 'pixel', label: 'Pixels' },
]

async function pixelHighlight(
	before: string,
	after: string,
	threshold: number,
): Promise<HTMLElement> {
	const { canvas, changed } = await compareImages(before, after, threshold, pixelDiff, true)
	canvas.className = 'diff-image'
	const { width, height } = canvas
	const share = width * height > 0 ? (changed / (width * height)) * 100 : 0
	return h(
		'figure',
		{ class: 'diff-figure' },
		canvas,
		h(
			'figcaption',
			{ class: 'mono subtle' },
			`${changed.toLocaleString()} px changed (${share.toFixed(2)}%)`,
		),
	)
}

const img = (src: string, label: string) =>
	h('img', { class: 'diff-image', src, alt: `${label} capture`, draggable: 'false' })

function behavior(entry: DiffEntry): HTMLElement {
	if (!entry.behavior) {
		return h(
			'p',
			{ class: 'empty' },
			entry.status === 'unchanged'
				? 'No accessibility changes recorded for this story.'
				: 'No behaviour capture for this story.',
		)
	}
	const lines = lineDiff(entry.behavior.before, entry.behavior.after)
	return h(
		'pre',
		{ class: 'line-diff mono', tabindex: 0 },
		lines.map(line =>
			h('span', { class: 'line', 'data-kind': line.kind }, `${line.kind} ${line.text}\n`),
		),
	)
}

function missingImageCaption(status: DiffStatus, hasBefore: boolean): string {
	if (!hasBefore) {
		return status === 'added'
			? 'New in candidate'
			: 'Baseline image unavailable — showing candidate'
	}
	return status === 'removed'
		? 'Removed in candidate'
		: 'Candidate image unavailable — showing baseline'
}

function formatStopDate(date: string): string {
	const match = /^\d{4}-(\d{2}-\d{2})$/.exec(date)
	return match?.[1] ?? date
}

export interface DiffView {
	el: HTMLElement
	leave(): void
}

export function createDiffView(
	ctx: Ctx,
	cleanups: (() => void)[] = [],
	devFeature?: DevFeature,
): DiffView {
	let position = 50
	let showingEntry = false
	let lastEntryId: string | null = null
	const el = h('div', { class: 'diff-view', 'aria-label': 'Diff', tabindex: -1 })
	const asset = (path: string | null) =>
		path ? resolveSiteAsset(path, ctx.page.root, location.href) : null
	let onSlide: (() => void) | null = null
	const slider = h('input', {
		type: 'range',
		min: 0,
		max: 100,
		value: position,
		class: 'diff-slider',
	})
	const readout = h('span', { class: 'diff-percent mono', 'aria-hidden': 'true' })
	const reset = h(
		'button',
		{ type: 'button', class: 'icon-button', title: 'Reset to 50%', 'aria-label': 'Reset to 50%' },
		icon('reset'),
	)
	const adjustment = h('div', { class: 'diff-adjustment' }, slider, readout, reset)
	const setPosition = (value: number) => {
		position = Math.max(0, Math.min(100, Math.round(value)))
		slider.value = String(position)
		onSlide?.()
	}
	slider.addEventListener('input', () => setPosition(Number(slider.value)))
	reset.addEventListener('click', () => setPosition(50))

	const comparison = (stage: HTMLElement, top: HTMLElement, before: string, after: string) => {
		const handle = h(
			'div',
			{ class: 'diff-handle', 'aria-hidden': 'true' },
			h('span', { class: 'diff-grip' }, icon('chevron'), icon('chevron')),
		)
		const labels = h(
			'div',
			{ class: 'diff-edges' },
			h('span', null, before),
			h('span', null, after),
		)
		stage.append(labels, handle)
		let pointer: number | null = null
		const move = (event: PointerEvent) => {
			if (event.pointerId !== pointer || stage.dataset['mode'] !== 'swipe') return
			const { left, width } = stage.getBoundingClientRect()
			if (width > 0) setPosition(((event.clientX - left) / width) * 100)
		}
		stage.addEventListener('pointerdown', event => {
			if (stage.dataset['mode'] !== 'swipe' || event.button !== 0 || pointer !== null) return
			event.preventDefault()
			pointer = event.pointerId
			stage.setPointerCapture?.(pointer)
			move(event)
		})
		stage.addEventListener('pointermove', move)
		const stop = (event: PointerEvent) => {
			if (event.pointerId === pointer) pointer = null
		}
		stage.addEventListener('pointerup', stop)
		stage.addEventListener('pointercancel', stop)
		stage.addEventListener('lostpointercapture', stop)

		return (value: 'swipe' | 'onion' | 'side') => {
			stage.dataset['mode'] = value
			const swipe = value === 'swipe'
			handle.hidden = !swipe
			labels.hidden = value === 'side'
			if (!swipe) pointer = null
			slider.setAttribute('aria-label', swipe ? 'Reveal position' : 'Overlay opacity')
			onSlide = () => {
				handle.style.left = `${position}%`
				top.style.clipPath = swipe ? `inset(0 0 0 ${position}%)` : ''
				top.style.opacity = value === 'onion' ? String(position / 100) : ''
				readout.textContent = `${position}%`
				slider.setAttribute(
					'aria-valuetext',
					swipe
						? `${position}% ${before}, ${100 - position}% ${after}`
						: `${position}% ${after} opacity`,
				)
			}
			onSlide()
		}
	}

	const listButton = h(
		'button',
		{ type: 'button', class: 'button small', 'data-diff-list': '' },
		'Diff list',
	)
	listButton.addEventListener('click', () => {
		if (ctx.store.get().drawer === 'diff') ctx.closeDrawer()
		else ctx.openDrawer('diff', listButton)
	})
	const copyCheck = icon('check')
	copyCheck.classList.add('copy-check')
	const copyLabel = h('span', null, 'Copy upgrade prompt')
	const copyUpgradeButton = h(
		'button',
		{ type: 'button', class: 'button primary small diff-copy-upgrade', hidden: true },
		icon('copy'),
		copyCheck,
		copyLabel,
	)
	let copyTimer: ReturnType<typeof setTimeout> | undefined
	cleanups.push(() => clearTimeout(copyTimer))
	copyUpgradeButton.addEventListener('click', () => {
		const report = ctx.diff.report
		if (!report) return
		const groups = groupExampleImpacts(report.entries)
		const promptText = buildUpgradePrompt({
			base: report.base,
			head: report.head,
			siteTitle: ctx.data.title,
			groups,
			exampleTitle: id => {
				const ex = ctx.data.examples[id]
				const docTitle = ex ? ctx.docOf(ex.id)?.title : undefined
				return ex ? (docTitle ? `${docTitle} / ${ex.title}` : ex.title) : id
			},
			examplePackage: id => ctx.docOf(id)?.package ?? undefined,
		})
		void (async () => {
			try {
				await copyText(promptText)
				if (!copyUpgradeButton.isConnected) return
				copyUpgradeButton.dataset['copied'] = 'true'
				copyLabel.textContent = 'Copied'
				clearTimeout(copyTimer)
				copyTimer = setTimeout(() => {
					delete copyUpgradeButton.dataset['copied']
					copyLabel.textContent = 'Copy upgrade prompt'
				}, 1800)
			} catch {
				if (!copyUpgradeButton.isConnected) return
				copyLabel.textContent = 'Copy failed'
				clearTimeout(copyTimer)
				copyTimer = setTimeout(() => {
					copyLabel.textContent = 'Copy upgrade prompt'
				}, 1800)
			}
		})()
	})
	const { makeCopyButton, status: copyLinkStatus } = copyButtons(cleanups, 'label')
	const copyLinkButton = makeCopyButton(
		'Copy link',
		'link',
		'button small diff-copy-link',
		() => ctx.diffPermalink(),
		'Copy link to this diff',
	).button
	copyLinkButton.hidden = true
	const docsButton = h('button', { type: 'button', class: 'button ghost small' }, 'Back to docs')
	docsButton.addEventListener('click', () => ctx.exitDiff())
	const syncListButton = () => {
		listButton.setAttribute('aria-expanded', String(ctx.store.get().drawer === 'diff'))
	}
	syncListButton()

	const makeEmptyActions = (showList = true) => {
		const emptyListButton = showList
			? h('button', { type: 'button', class: 'button small', 'data-diff-list': '' }, 'Diff list')
			: null
		emptyListButton?.addEventListener('click', () => ctx.openDrawer('diff', emptyListButton))
		return h(
			'div',
			{ class: 'diff-actions' },
			emptyListButton,
			h(
				'button',
				{
					type: 'button',
					class: showList ? 'button ghost small' : 'button small',
					onclick: () => ctx.exitDiff(),
				},
				'Back to docs',
			),
		)
	}

	const releaseBanner = h('section', {
		class: 'diff-release-banner',
		'aria-label': 'Release upgrade range',
		hidden: true,
	})
	const breadcrumb = h('p', { class: 'breadcrumb mono' })
	const titleEl = h('h1', { class: 'diff-title' })
	const statusChip = h('span', { class: 'chip' })
	const metaText = h('span', { class: 'mono subtle' })
	const metaRow = h('p', { class: 'diff-meta' }, statusChip, metaText)
	const actions = h(
		'div',
		{ class: 'diff-actions' },
		copyUpgradeButton,
		copyLinkButton,
		listButton,
		docsButton,
	)
	const viewSwitch = segmented(
		'Comparison',
		ctx.diff.view,
		[
			{ value: 'visual', label: 'Visual' },
			{ value: 'behavior', label: 'Accessibility' },
		],
		v => {
			ctx.setDiffView(v === 'behavior' ? 'behavior' : 'visual')
		},
	)
	const modeSwitch = segmented('Mode', ctx.diff.compareMode, MODES, v => {
		ctx.setDiffCompareMode(MODES.find(m => m.value === v)?.value ?? 'side')
	})
	const statePicker = h('select', { 'aria-label': 'Captured state' })
	statePicker.addEventListener('change', () => ctx.setDiffState(statePicker.value))
	const toolbar = h('div', { class: 'diff-toolbar' }, viewSwitch)
	const header = h(
		'header',
		{ class: 'diff-header' },
		h('div', { class: 'diff-topbar' }, breadcrumb, actions),
		titleEl,
		metaRow,
		toolbar,
		copyLinkStatus,
	)
	const body = h('div', { class: 'diff-body' })
	const impactSection = h('section', {
		class: 'diff-impact',
		'aria-label': 'What this means for your app',
		hidden: true,
	})

	const releaseEyebrow = h('span', { class: 'panel-label' }, 'Upgrading from')
	const timelineTrack = h('span', { class: 'diff-timeline-track', 'aria-hidden': 'true' })
	const timelineFill = h('span', { class: 'diff-timeline-fill', 'aria-hidden': 'true' })
	const timelineEl = h('div', {
		class: 'diff-timeline',
		role: 'group',
		'aria-label': 'Upgrading from version',
	})
	const verdictHeadline = h('p', { class: 'diff-verdict-headline' })
	const verdictSubline = h('p', { class: 'diff-verdict-subline subtle' })
	const verdictEl = h('div', { class: 'diff-verdict' }, verdictHeadline, verdictSubline)
	releaseBanner.replaceChildren(releaseEyebrow, timelineEl, verdictEl)
	let renderedReleasesKey = ''
	let stopButtons: { version: string; button: HTMLButtonElement }[] = []
	let headStop: HTMLElement | null = null

	const renderReleaseBanner = () => {
		const { releases, releaseVersion, loadingRelease, report } = ctx.diff
		if (!releases) {
			releaseBanner.hidden = true
			return
		}
		releaseBanner.hidden = false
		const ordered = [...releases.releases].toReversed()
		const key = `${releases.head.version}|${ordered.map(r => r.version).join(',')}`
		if (key !== renderedReleasesKey) {
			renderedReleasesKey = key
			const stopCount = ordered.length + 1
			timelineEl.style.setProperty('--stop-count', String(stopCount))
			stopButtons = ordered.map(rel => {
				const button = h(
					'button',
					{
						type: 'button',
						class: 'diff-stop',
						'aria-pressed': 'false',
						title: rel.date ? `${rel.version} (${rel.date})` : rel.version,
						onclick: () => void ctx.selectRelease(rel.version),
					},
					h('span', { class: 'diff-stop-dot', 'aria-hidden': 'true' }),
					h('span', { class: 'mono diff-stop-ver' }, rel.version),
					rel.date ? h('span', { class: 'mono diff-stop-date' }, formatStopDate(rel.date)) : null,
				)
				return { version: rel.version, button }
			})
			headStop = h(
				'span',
				{
					class: 'diff-stop diff-stop-head',
					'data-in-span': 'true',
					title: releases.head.date
						? `${releases.head.version} (${releases.head.date})`
						: releases.head.version,
				},
				h('span', { class: 'diff-stop-dot', 'aria-hidden': 'true' }),
				h('span', { class: 'mono diff-stop-ver' }, releases.head.version),
				h('span', { class: 'mono diff-stop-date' }, 'latest'),
			)
			timelineEl.replaceChildren(
				timelineTrack,
				timelineFill,
				...stopButtons.map(s => s.button),
				headStop,
			)
		}
		const activeIdx = ordered.findIndex(r => r.version === releaseVersion)
		const gaps = Math.max(1, ordered.length)
		const spanRatio = activeIdx >= 0 ? (ordered.length - activeIdx) / gaps : 0
		timelineFill.style.setProperty('--span-ratio', String(spanRatio))
		for (const [idx, item] of stopButtons.entries()) {
			const selected = item.version === releaseVersion
			const inSpan = activeIdx >= 0 && idx >= activeIdx
			item.button.setAttribute('aria-pressed', String(selected))
			if (inSpan) item.button.dataset['inSpan'] = 'true'
			else delete item.button.dataset['inSpan']
		}
		if (headStop) {
			if (activeIdx >= 0) headStop.dataset['inSpan'] = 'true'
			else delete headStop.dataset['inSpan']
		}
		const allGroups = report ? groupExampleImpacts(report.entries) : []
		const verdict = summarizeReleaseVerdict(
			allGroups,
			Object.keys(ctx.data.examples).length,
			releaseVersion ?? report?.base ?? 'baseline',
		)
		verdictHeadline.textContent = loadingRelease
			? `Loading changes since ${releaseVersion}…`
			: verdict.headline
		verdictSubline.textContent = verdict.subline
	}

	const renderImpactCard = (entry: DiffEntry) => {
		const report = ctx.diff.report
		if (!report || entry.status === 'unchanged') {
			impactSection.hidden = true
			impactSection.replaceChildren()
			return
		}
		const sameExampleEntries = report.entries.filter(e => e.example === entry.example)
		const grouped = groupExampleImpacts(sameExampleEntries)[0]
		const impact = grouped ?? {
			tier: analyzeEntryImpact(entry).tier,
			findings: analyzeEntryImpact(entry).findings,
		}
		const tierLabel: Record<ImpactTier, string> = {
			breaking: 'Can break tests',
			behavior: 'Behavior changed',
			visual: 'Visual only',
			added: 'New',
			unchanged: 'Unchanged',
		}
		const content =
			impact.tier === 'visual'
				? h(
						'p',
						{ class: 'diff-safe-note' },
						'Selector-safe — visual change only. Existing tests and accessibility queries are unaffected.',
					)
				: h(
						'ul',
						{ class: 'diff-finding-list', role: 'list' },
						...impact.findings.map(finding =>
							h(
								'li',
								{ class: 'diff-finding', 'data-tier': finding.tier },
								h('span', { class: 'diff-finding-summary' }, finding.summary),
								finding.detail
									? h('span', { class: 'diff-finding-detail subtle' }, finding.detail)
									: null,
								finding.selectorBefore || finding.selectorAfter
									? h(
											'code',
											{ class: 'diff-selector mono' },
											finding.selectorBefore && finding.selectorAfter
												? `${finding.selectorBefore} → ${finding.selectorAfter}`
												: (finding.selectorBefore ?? finding.selectorAfter ?? ''),
										)
									: null,
							),
						),
					)
		impactSection.hidden = false
		impactSection.dataset['tier'] = impact.tier
		impactSection.replaceChildren(
			h(
				'div',
				{ class: 'diff-impact-head' },
				h('h2', { class: 'diff-impact-title' }, 'What this means for your app'),
				h('span', { class: 'chip', 'data-tier': impact.tier }, tierLabel[impact.tier]),
			),
			content,
		)
	}

	const syncToolbar = (
		primary: HTMLElement,
		modes: HTMLElement | null,
		showSlider: boolean,
		showStates = false,
	) => {
		const desired: HTMLElement[] = [primary]
		if (showStates) desired.push(statePicker)
		if (modes) desired.push(modes)
		if (showSlider) desired.push(adjustment)
		for (const [i, node] of desired.entries()) {
			if (toolbar.children[i] !== node) toolbar.insertBefore(node, toolbar.children[i] ?? null)
		}
		while (toolbar.children.length > desired.length) toolbar.lastElementChild?.remove()
	}

	const diffHost = {
		ctx,
		el,
		header,
		body,
		actions,
		metaRow,
		breadcrumb,
		titleEl,
		statusChip,
		metaText,
		comparison,
		syncToolbar,
		makeEmptyActions,
		isShowingEntry: () => showingEntry,
		setShowingEntry: (showing: boolean) => {
			showingEntry = showing
		},
		rerender: () => render(),
	}
	const liveController = createLiveDiffStageController(diffHost)
	const devController = devFeature?.createDiffViewController(diffHost)
	cleanups.push(() => liveController.cleanup())

	const leave = () => {
		onSlide = null
		liveController.cleanup()
		showingEntry = false
	}

	cleanups.push(
		ctx.store.subscribe((state, previous) => {
			syncListButton()
			if (state.stage === 'diff' && previous.stage !== 'diff') {
				render()
			}
			if (previous.env.theme !== state.env.theme) {
				liveController.syncTheme(state.env.theme)
			}
		}),
	)

	const visual = (entry: DiffEntry): HTMLElement => {
		const before = asset(entry.visual?.before ?? null)
		const after = asset(entry.visual?.after ?? null)
		if (!before && !after) {
			return h(
				'p',
				{ class: 'empty' },
				entry.status === 'unchanged'
					? 'No visual changes recorded for this story.'
					: 'No captures for this story.',
			)
		}
		if (!before || !after) {
			const src = before ?? after ?? ''
			return h(
				'figure',
				{ class: 'diff-figure' },
				img(src, before ? 'Baseline' : 'Candidate'),
				h(
					'figcaption',
					{ class: 'mono subtle' },
					missingImageCaption(entry.status, Boolean(before)),
				),
			)
		}
		const mode = ctx.diff.compareMode
		if (mode === 'side') {
			return h(
				'div',
				{ class: 'diff-side' },
				h(
					'figure',
					{ class: 'diff-figure' },
					img(before, 'Baseline'),
					h('figcaption', { class: 'mono subtle' }, 'Baseline'),
				),
				h(
					'figure',
					{ class: 'diff-figure' },
					img(after, 'Candidate'),
					h('figcaption', { class: 'mono subtle' }, 'Candidate'),
				),
			)
		}
		if (mode === 'pixel') {
			const holder = h('div', { class: 'diff-stack' }, h('p', { class: 'subtle' }, 'Comparing…'))
			pixelHighlight(before, after, ctx.diff.report?.threshold ?? DEFAULT_THRESHOLD)
				.then(figure => holder.replaceChildren(figure))
				.catch((error: unknown) =>
					holder.replaceChildren(
						h('p', { class: 'empty' }, error instanceof Error ? error.message : String(error)),
					),
				)
			return holder
		}
		const top = img(after, 'Candidate')
		const stack = h(
			'div',
			{ class: 'diff-stack', 'data-mode': mode },
			img(before, 'Baseline'),
			h('div', { class: 'diff-top' }, top),
		)
		comparison(stack, top, 'Baseline', 'Candidate')(mode)
		return stack
	}

	const render = () => {
		if (ctx.store.get().stage !== 'diff') return
		onSlide = null
		const refocusList =
			document.activeElement instanceof Element &&
			el.contains(document.activeElement) &&
			document.activeElement.hasAttribute('data-diff-list')

		if (ctx.diff.mode === 'live') {
			copyUpgradeButton.hidden = true
			copyLinkButton.hidden = true
			releaseBanner.hidden = true
			impactSection.hidden = true
			devController?.updateBaselineAccept(null)
			liveController.renderLive(refocusList)
			return
		}

		liveController.cleanup()
		const { report, loaded, selected } = ctx.diff
		if (!loaded) {
			copyLinkButton.hidden = true
			showingEntry = false
			el.replaceChildren(
				h('div', { class: 'diff-empty' }, h('p', null, 'Loading diff report…'), makeEmptyActions()),
			)
			if (refocusList) el.querySelector<HTMLElement>('[data-diff-list]')?.focus()
			return
		}
		if (!report) {
			copyLinkButton.hidden = true
			showingEntry = false
			el.replaceChildren(
				h(
					'div',
					{ class: 'diff-empty' },
					h('h1', null, 'No diff report'),
					h('p', null, 'Run ', h('code', null, 'glimpse diff'), ' to compare against a baseline.'),
					makeEmptyActions(false),
				),
			)
			return
		}
		renderReleaseBanner()
		const scoped = ctx.diffEntries()
		const entry =
			(selected && scoped.includes(selected) ? selected : null) ??
			scoped.find(e => e.status !== 'unchanged') ??
			null
		const totalChanged = report.entries.filter(e => e.status !== 'unchanged').length
		copyUpgradeButton.hidden = totalChanged === 0
		copyLinkButton.hidden = entry === null
		if (!entry) {
			showingEntry = false
			devController?.updateBaselineAccept(null)
			const scopedEmpty = ctx.diff.scope === 'doc' && ctx.doc !== null && totalChanged > 0
			el.replaceChildren(
				...(ctx.diff.releases ? [releaseBanner] : []),
				h(
					'div',
					{ class: 'diff-empty' },
					h('h1', null, scopedEmpty && ctx.doc ? `No changes in ${ctx.doc.title}` : 'No changes'),
					h('p', { class: 'mono' }, `${report.base} → ${report.head}`),
					scopedEmpty
						? h(
								'div',
								{ class: 'diff-actions' },
								h(
									'button',
									{
										type: 'button',
										class: 'button primary small',
										onclick: () => ctx.setDiffScope('all'),
									},
									`View all changes (${totalChanged})`,
								),
								h(
									'button',
									{ type: 'button', class: 'button ghost small', onclick: () => ctx.exitDiff() },
									'Back to docs',
								),
							)
						: makeEmptyActions(),
				),
			)
			if (refocusList) el.querySelector<HTMLElement>('[data-diff-list]')?.focus()
			return
		}
		const example = ctx.data.examples[entry.example]
		const doc = example ? ctx.docOf(example.id) : undefined
		const previousId = lastEntryId
		const currentId = `${report.base}\0${report.head}\0${diffEntryId(entry)}`
		const view = ctx.diff.view
		const mode = ctx.diff.compareMode
		const states = entry.states ?? []
		const hasInitial = entry.visual !== null
		const selectedState = resolveDiffState(entry, ctx.diff.state)
		statePicker.replaceChildren(
			...(hasInitial ? [h('option', { value: '' }, 'Initial')] : []),
			...states.map(state =>
				h(
					'option',
					{ value: state.name },
					state.status === 'failed'
						? `${state.name} (failed)`
						: state.status === 'removed'
							? `${state.name} (removed)`
							: state.visual.before !== state.visual.after
								? `${state.name} (changed)`
								: state.name,
				),
			),
		)
		const state = states.find(s => s.name === selectedState)
		statePicker.value = state?.name ?? ''
		const image = state?.visual ?? entry.visual
		const hasTwoImages = Boolean(asset(image?.before ?? null) && asset(image?.after ?? null))
		const showModes = view === 'visual' && hasTwoImages
		const showSlider = showModes && (mode === 'swipe' || mode === 'onion')
		lastEntryId = currentId
		devController?.updateBaselineAccept(entry.failed ? null : entry)
		const scroller = el.closest<HTMLElement>('.stage')
		const savedScroll = scroller?.scrollTop ?? 0

		breadcrumb.textContent = `${report.base} → ${report.head}`
		titleEl.textContent = example ? `${doc?.title ?? ''} / ${example.title}` : entry.example
		statusChip.dataset['status'] = entry.status
		statusChip.textContent = entry.failed ? 'Capture failed' : entry.status
		metaText.textContent = `${frameworkLabel(entry.framework)} · ${entry.environment}`
		syncToolbar(
			viewSwitch,
			showModes ? modeSwitch : null,
			showSlider,
			view === 'visual' && (states.length > 1 || (states.length === 1 && hasInitial)),
		)
		body.replaceChildren(view === 'visual' ? visual({ ...entry, visual: image }) : behavior(entry))
		if (view === 'visual') renderImpactCard(entry)
		else {
			impactSection.hidden = true
			impactSection.replaceChildren()
		}
		if (!showingEntry) {
			el.replaceChildren(...(ctx.diff.releases ? [releaseBanner] : []), header, body, impactSection)
			showingEntry = true
		} else {
			if (ctx.diff.releases && releaseBanner.parentElement !== el) {
				el.prepend(releaseBanner)
			} else if (!ctx.diff.releases && releaseBanner.parentElement === el) {
				releaseBanner.remove()
			}
			if (impactSection.parentElement !== el) el.append(impactSection)
		}
		if (scroller && previousId === currentId) scroller.scrollTop = savedScroll
		if (refocusList) el.querySelector<HTMLElement>('[data-diff-list]')?.focus()
	}
	cleanups.push(
		ctx.on('diff', render),
		ctx.on('edit', () => {
			if (ctx.diff.mode === 'live') render()
		}),
		ctx.on('active', () => {
			if (ctx.diff.mode === 'live') render()
		}),
		ctx.on('props', () => {
			liveController.syncProps()
		}),
	)
	render()
	return { el, leave }
}
