import type { Ctx, DevFeature, DiffScope, Specimen } from '../context.js'
import {
	type DiffEntry,
	type DiffReport,
	type ImpactTier,
	analyzeEntryImpact,
	summarize,
} from '../diff.js'
import { frameworkLabel, h, segmented } from '../dom.js'
import { createLiveDiffPanel } from '../live-diff.js'
import { section, panelHeader, emptyState } from './shared.js'

const diffKey = (entry: DiffEntry) => `${entry.example}\0${entry.framework}\0${entry.environment}`

const TIER_ORDER: readonly Exclude<ImpactTier, 'unchanged'>[] = [
	'breaking',
	'behavior',
	'visual',
	'added',
]
const TIER_HEADINGS: Record<Exclude<ImpactTier, 'unchanged'>, string> = {
	breaking: 'Can break tests',
	behavior: 'Behavior changed',
	visual: 'Looks different',
	added: 'New',
}

export function diffPanel(
	ctx: Ctx,
	copyPrompt: (target: Specimen) => HTMLButtonElement,
	devFeature?: DevFeature,
): HTMLElement {
	const body = h('div', { class: 'panel' })
	let showUnchanged = false
	let renderedLoaded = false
	let renderedReport: DiffReport | null = null
	let renderedShowUnchanged = false
	let renderedScope: DiffScope = ctx.diff.scope
	let renderedMode = ctx.diff.mode
	let renderedLiveCount = 0
	let itemButtons = new Map<string, HTMLButtonElement>()
	let toggleButton: HTMLButtonElement | null = null
	let restoreModeFocus = false
	let pendingRender = true
	let pendingForce = false
	const liveDiffPanel = createLiveDiffPanel(ctx, force => render(force), copyPrompt, {
		allowSave: ctx.dev,
	})

	const syncSelection = () => {
		const selectedKey = ctx.diff.selected ? diffKey(ctx.diff.selected) : null
		for (const [key, button] of itemButtons) {
			if (key === selectedKey) button.setAttribute('aria-current', 'true')
			else button.removeAttribute('aria-current')
		}
	}

	const liveEditedSpecimens = (): Specimen[] => {
		const out: Specimen[] = []
		for (const specimen of ctx.specimens.values()) {
			const fw = specimen.liveFramework ?? specimen.framework
			if (specimen.ephemeral(fw) !== null) out.push(specimen)
		}
		return out
	}

	const render = (force = false) => {
		if (ctx.store.get().drawer !== 'diff') {
			pendingRender = true
			if (force) pendingForce = true
			return
		}
		pendingRender = false
		const effectiveForce = force || pendingForce
		pendingForce = false
		const shouldFocusMode = restoreModeFocus
		restoreModeFocus = false
		const { report, loaded, scope, mode } = ctx.diff
		const liveEdited = liveEditedSpecimens()
		const baselineChangedCount =
			report?.entries.filter(entry => entry.status !== 'unchanged').length ?? 0

		if (
			!effectiveForce &&
			mode === 'baseline' &&
			renderedMode === 'baseline' &&
			loaded &&
			renderedLoaded &&
			report === renderedReport &&
			showUnchanged === renderedShowUnchanged &&
			scope === renderedScope &&
			liveEdited.length === renderedLiveCount &&
			report !== null
		) {
			syncSelection()
			return
		}
		const active = document.activeElement
		const focusedKey =
			active instanceof HTMLButtonElement && body.contains(active)
				? (active.dataset['diffKey'] ?? null)
				: null
		const focusedToggle = active !== null && active === toggleButton
		const scroller = body.closest<HTMLElement>('.drawer-panel')
		const savedScroll = scroller?.scrollTop ?? 0

		renderedLoaded = loaded
		renderedReport = report
		renderedShowUnchanged = showUnchanged
		renderedScope = scope
		renderedMode = mode
		renderedLiveCount = liveEdited.length
		itemButtons = new Map()
		toggleButton = null

		const header = panelHeader('Diff', undefined)
		const modeToggle = segmented(
			'Diff mode',
			mode,
			[
				{ value: 'live', label: `Live edits (${liveEdited.length})` },
				{ value: 'baseline', label: `Baseline (${baselineChangedCount})` },
			],
			v => {
				restoreModeFocus = true
				ctx.setDiffMode(v === 'live' ? 'live' : 'baseline')
			},
			'small',
		)
		const modeBar = h('div', { class: 'panel-toolbar' }, modeToggle)

		const focusModeControl = () => {
			if (!shouldFocusMode) return
			modeToggle
				.querySelector<HTMLElement>(
					`ui-segmented-control-item[value="${mode}"] button, ui-segmented-control-item[value="${mode}"]`,
				)
				?.focus()
		}

		if (mode === 'live') {
			body.replaceChildren(...liveDiffPanel.render(header, modeBar, liveEdited))
			if (scroller) scroller.scrollTop = savedScroll
			if (shouldFocusMode) focusModeControl()
			else if (focusedKey) {
				const liveButtons = body.querySelectorAll<HTMLButtonElement>('.diff-item[data-diff-key]')
				const match = [...liveButtons].find(b => b.dataset['diffKey'] === focusedKey)
				;(match ?? liveButtons[0])?.focus()
			}
			return
		}

		if (!loaded) {
			body.replaceChildren(
				header,
				...(modeBar ? [modeBar] : []),
				emptyState('Loading diff report…'),
			)
			focusModeControl()
			return
		}
		if (!report) {
			body.replaceChildren(
				header,
				...(modeBar ? [modeBar] : []),
				emptyState(
					'No diff report',
					'Run ',
					h('code', null, 'glimpse diff'),
					' to compare against a baseline.',
				),
			)
			focusModeControl()
			return
		}
		const scoped = ctx.diffEntries()
		const counts = summarize({ ...report, entries: scoped })
		const totalChanged = baselineChangedCount
		const interesting = scoped.filter(e => e.status !== 'unchanged')
		const visible = showUnchanged ? scoped : interesting
		const scopeControl = ctx.doc
			? segmented(
					'Diff scope',
					scope,
					[
						{ value: 'doc', label: ctx.doc.title },
						{ value: 'all', label: `All (${totalChanged})` },
					],
					v => ctx.setDiffScope(v === 'all' ? 'all' : 'doc'),
					'small',
				)
			: null
		if (counts.unchanged > 0) {
			toggleButton = h(
				'button',
				{
					type: 'button',
					class: 'button small ghost diff-unchanged-toggle',
					'aria-pressed': String(showUnchanged),
				},
				showUnchanged
					? `Hide unchanged (${counts.unchanged})`
					: `Show unchanged (${counts.unchanged})`,
			)
			toggleButton.addEventListener('click', () => {
				showUnchanged = !showUnchanged
				render()
			})
		}
		const statusBanner = h('p', {
			class: 'panel-error',
			role: 'alert',
			hidden: true,
		})
		const acceptAllButton =
			devFeature && interesting.length > 1
				? devFeature.createBaselineAcceptAllButton({ ctx, entries: interesting, statusBanner })
				: null
		const listActions = [acceptAllButton, toggleButton].filter(
			(button): button is HTMLButtonElement => button !== null,
		)
		const isReleaseDiff = ctx.diff.releases !== null
		const renderItem = (entry: DiffEntry, tier?: ImpactTier, topFinding?: string) => {
			const key = diffKey(entry)
			const example = ctx.data.examples[entry.example]
			const docTitle = example ? (ctx.docOf(example.id)?.title ?? '') : ''
			const button = h(
				'button',
				{
					type: 'button',
					class: 'diff-item',
					'data-diff-key': key,
					'data-tier': tier && tier !== 'unchanged' ? tier : null,
					'aria-current': ctx.diff.selected === entry ? 'true' : null,
				},
				h(
					'span',
					{ class: 'diff-item-title' },
					example ? `${docTitle} / ${example.title}` : entry.example,
				),
				isReleaseDiff
					? null
					: h('span', { class: 'chip', 'data-status': entry.status }, entry.status),
				h(
					'span',
					{ class: 'subtle mono' },
					topFinding
						? `${entry.environment} · ${topFinding}`
						: `${frameworkLabel(entry.framework)} · ${entry.environment}`,
				),
			)
			button.addEventListener('click', () => ctx.selectDiff(entry))
			itemButtons.set(key, button)
			const accept =
				devFeature && entry.status !== 'unchanged'
					? devFeature.createBaselineAcceptItemButton({
							ctx,
							entry,
							exampleTitle: example ? example.title : entry.example,
							statusBanner,
						})
					: null
			return h('li', { class: accept ? 'diff-list-row' : null }, button, accept)
		}

		const renderGroupedList = () => {
			const buckets = new Map<
				Exclude<ImpactTier, 'unchanged'>,
				{ entry: DiffEntry; summary?: string }[]
			>()
			for (const entry of interesting) {
				const impact = analyzeEntryImpact(entry)
				const tier = impact.tier === 'unchanged' ? 'visual' : impact.tier
				const list = buckets.get(tier) ?? []
				list.push({ entry, summary: impact.findings[0]?.summary })
				buckets.set(tier, list)
			}
			const sections: HTMLElement[] = []
			for (const tier of TIER_ORDER) {
				const items = buckets.get(tier)
				if (!items || items.length === 0) continue
				sections.push(
					section(
						`${TIER_HEADINGS[tier]} (${items.length})`,
						h(
							'ul',
							{ class: 'diff-list', role: 'list' },
							items.map(({ entry, summary }) => renderItem(entry, tier, summary)),
						),
					),
				)
			}
			return sections
		}

		body.replaceChildren(
			header,
			...(modeBar ? [modeBar] : []),
			...(isReleaseDiff
				? []
				: [h('p', { class: 'mono subtle' }, `${report.base} → ${report.head}`)]),
			...(scopeControl ? [h('div', { class: 'panel-actions' }, scopeControl)] : []),
			statusBanner,
			...(isReleaseDiff
				? []
				: [
						h(
							'dl',
							{ class: 'diff-counts' },
							(['changed', 'added', 'removed', 'unchanged'] as const).map(status =>
								h(
									'div',
									{ 'data-status': status },
									h('dt', null, status),
									h('dd', null, String(counts[status])),
								),
							),
						),
					]),
			...(listActions.length > 0 ? [h('div', { class: 'panel-actions' }, ...listActions)] : []),
			...(visible.length === 0
				? [
						emptyState(
							scope === 'doc' && ctx.doc
								? `No visual or behavioural changes in ${ctx.doc.title}`
								: 'No visual or behavioural changes',
							...(scope === 'doc' && ctx.doc && totalChanged > 0
								? [`Switch to All (${totalChanged}) above to inspect other components.`]
								: []),
						),
					]
				: showUnchanged
					? [
							section(
								'All stories',
								h(
									'ul',
									{ class: 'diff-list', role: 'list' },
									visible.map(entry => renderItem(entry)),
								),
							),
						]
					: renderGroupedList()),
		)
		if (scroller) scroller.scrollTop = savedScroll
		if (shouldFocusMode) focusModeControl()
		else if (focusedToggle && toggleButton) toggleButton.focus()
		else if (focusedKey) itemButtons.get(focusedKey)?.focus()
	}
	ctx.on('diff', () => render())
	ctx.on('edit', () => {
		liveDiffPanel.clearFeedback()
		render(true)
	})
	ctx.on('active', () => {
		if (ctx.diff.mode === 'live') {
			liveDiffPanel.clearFeedback()
			render(true)
		}
	})
	ctx.store.subscribe(state => {
		if (state.drawer === 'diff' && pendingRender) render()
	})
	render()
	return body
}
