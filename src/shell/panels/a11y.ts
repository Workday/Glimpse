import type { A11yViolation } from '../../runtime/protocol.js'
import type { Ctx } from '../context.js'
import { h, icon, segmented } from '../dom.js'
import {
	section,
	swapDirection,
	animateDirectionalSwap,
	createSpecimenHeader,
	emptyState,
} from './shared.js'

function safeExternalHref(url: string): string | null {
	try {
		const parsed = new URL(url)
		return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
	} catch {
		return null
	}
}

function formatA11yTag(tag: string): string {
	const level = /^wcag(\d)(\d)?(a{1,3})$/.exec(tag)
	if (level) {
		const [, major, minor, grade] = level
		const version = minor ? `${major}.${minor}` : `${major}.0`
		return `WCAG ${version} ${grade?.toUpperCase() ?? ''}`.trim()
	}
	const criterion = /^wcag(\d)(\d)(\d{1,2})$/.exec(tag)
	if (criterion) {
		const [, principle, guideline, sc] = criterion
		return `WCAG ${principle}.${guideline}.${sc}`
	}
	return tag
}

function sameTarget(a: string[] | null, b: string[] | null): boolean {
	return a !== null && b !== null && a.length === b.length && a.every((v, i) => v === b[i])
}

export function a11yPanel(ctx: Ctx): HTMLElement {
	const header = createSpecimenHeader(ctx, 'a11y', 'Accessibility')
	const content = h('div', { class: 'panel-body' })
	const body = h('div', { class: 'panel' }, header.el, content)
	let view: 'violations' | 'incomplete' = 'violations'
	let pinnedTarget: string[] | null = null
	const expanded = new Map<string, boolean>()
	let lastExampleId: string | null = null

	const setPinned = (target: string[] | null) => {
		pinnedTarget = target
		ctx.highlightA11y(target)
	}

	const ruleCard = (item: A11yViolation, openByDefault: boolean): HTMLElement => {
		const impact = item.impact ?? 'unknown'
		const helpHref = safeExternalHref(item.helpUrl)
		const wcagTags = item.tags.filter(tag => tag.startsWith('wcag'))
		const nodes = h(
			'ul',
			{ class: 'a11y-nodes', role: 'list' },
			item.nodes.map(node => {
				const selector = node.target.join(' › ')
				const button = h(
					'button',
					{
						type: 'button',
						class: 'a11y-node',
						'aria-pressed': String(sameTarget(pinnedTarget, node.target)),
					},
					h('code', { class: 'a11y-node-selector' }, selector),
					node.summary ? h('span', { class: 'a11y-node-summary' }, node.summary) : null,
					node.html ? h('code', { class: 'a11y-node-html' }, node.html) : null,
				)
				button.addEventListener('pointerenter', () => {
					if (!pinnedTarget) ctx.highlightA11y(node.target)
				})
				button.addEventListener('pointerleave', () => {
					if (!pinnedTarget) ctx.highlightA11y(null)
				})
				button.addEventListener('focus', () => {
					if (!pinnedTarget) ctx.highlightA11y(node.target)
				})
				button.addEventListener('blur', () => {
					if (!pinnedTarget) ctx.highlightA11y(null)
				})
				button.addEventListener('click', () => {
					const next = sameTarget(pinnedTarget, node.target) ? null : node.target
					setPinned(next)
					for (const el of content.querySelectorAll<HTMLButtonElement>('.a11y-node')) {
						el.setAttribute('aria-pressed', el === button && next !== null ? 'true' : 'false')
					}
				})
				return h('li', null, button)
			}),
		)
		const key = `${view}:${item.id}`
		return h(
			'details',
			{
				class: 'expandable-card a11y-rule',
				'data-rule': key,
				open: expanded.get(key) ?? openByDefault,
			},
			h(
				'summary',
				{ class: 'card-summary' },
				icon('chevron'),
				h('span', { class: 'a11y-impact', 'data-impact': impact }, impact),
				h('span', { class: 'card-title' }, item.help),
				h('span', { class: 'card-count mono' }, String(item.nodes.length)),
			),
			h(
				'div',
				{ class: 'card-body' },
				h(
					'div',
					{ class: 'a11y-rule-meta' },
					h('code', { class: 'a11y-rule-id' }, item.id),
					...wcagTags.slice(0, 4).map(tag => h('span', { class: 'chip' }, formatA11yTag(tag))),
					helpHref
						? h(
								'a',
								{
									class: 'a11y-rule-link',
									href: helpHref,
									target: '_blank',
									rel: 'noopener noreferrer',
								},
								'Rule docs ↗',
							)
						: null,
				),
				nodes,
			),
		)
	}

	let restoreToggleFocus = false
	const render = () => {
		const shouldFocusRerun = content.querySelector('[data-rerun]') === document.activeElement
		const shouldFocusToggle = restoreToggleFocus
		restoreToggleFocus = false
		const specimen = ctx.active()
		const nextId = specimen?.example.id ?? null
		const dir = nextId !== lastExampleId ? swapDirection(ctx, lastExampleId, nextId) : 0
		if (nextId !== lastExampleId) {
			pinnedTarget = null
			expanded.clear()
			lastExampleId = nextId
		} else {
			for (const rule of content.querySelectorAll<HTMLDetailsElement>('details[data-rule]')) {
				const key = rule.dataset['rule']
				if (key) expanded.set(key, rule.open)
			}
		}
		header.update(specimen, dir)

		const commit = (...children: (Node | string)[]) => {
			content.replaceChildren(...children)
			if (shouldFocusRerun)
				content.querySelector<HTMLElement>('[data-rerun]')?.focus({ preventScroll: true })
			animateDirectionalSwap(content, 10, dir)
		}

		if (!specimen) {
			commit(
				emptyState(
					'No example selected',
					'Scroll to a component example to audit its accessibility.',
				),
			)
			return
		}
		if (!specimen.example.primary) {
			commit(
				emptyState('No live preview', 'Accessibility audits run against live rendered examples.'),
			)
			return
		}

		const state = ctx.a11y?.example === specimen.example.id ? ctx.a11y : null
		const rerun = h(
			'button',
			{
				type: 'button',
				class: 'button small',
				'data-rerun': true,
				'aria-disabled': String(state?.running ?? false),
			},
			icon('refresh'),
			h('span', null, state?.running ? 'Auditing…' : 'Re-run'),
		)
		rerun.addEventListener('click', () => {
			if (state?.running) return
			setPinned(null)
			void ctx.runA11y(specimen.example.id).catch(() => {})
		})

		if (!state) {
			commit(
				emptyState('Accessibility audit ready', 'Run an axe-core check against this preview.'),
				h('div', { class: 'panel-actions' }, rerun),
			)
			return
		}
		if (state.running && !state.report) {
			commit(
				emptyState(
					'Running accessibility audit…',
					'Loading axe-core and checking WCAG conformance.',
				),
				rerun,
			)
			return
		}
		if (state.error) {
			commit(
				h('p', { class: 'panel-error', role: 'alert' }, state.error),
				h('div', { class: 'panel-actions' }, rerun),
			)
			return
		}

		const report = state.report
		if (!report) {
			commit(h('div', { class: 'panel-actions' }, rerun))
			return
		}
		if (!report.available) {
			commit(
				emptyState(
					'Accessibility audit unavailable',
					report.error ?? 'Install axe-core and rebuild to enable live accessibility audits.',
				),
				h('div', { class: 'panel-actions' }, rerun),
			)
			return
		}
		if (report.error) {
			commit(
				h('p', { class: 'panel-error', role: 'alert' }, report.error),
				h('div', { class: 'panel-actions' }, rerun),
			)
			return
		}

		const violationsCount = report.violations.length
		const incompleteCount = report.incomplete.length
		const items = view === 'violations' ? report.violations : report.incomplete
		const toggle = segmented(
			'Audit findings',
			view,
			[
				{ value: 'violations', label: `Violations (${violationsCount})` },
				{ value: 'incomplete', label: `Review (${incompleteCount})` },
			],
			v => {
				view = v === 'incomplete' ? 'incomplete' : 'violations'
				setPinned(null)
				restoreToggleFocus = true
				render()
			},
			'small',
		)
		const metaParts = [
			'axe-core',
			report.truncated ? 'truncated' : null,
			state.running ? 'updating…' : null,
		].filter((part): part is string => part !== null)

		commit(
			h(
				'dl',
				{ class: 'panel-counts' },
				h(
					'div',
					{ 'data-tone': violationsCount > 0 ? 'danger' : 'success' },
					h('dt', null, 'Violations'),
					h('dd', null, String(violationsCount)),
				),
				h(
					'div',
					{ 'data-tone': incompleteCount > 0 ? 'warning' : 'neutral' },
					h('dt', null, 'Review'),
					h('dd', null, String(incompleteCount)),
				),
				h(
					'div',
					{ 'data-tone': 'success' },
					h('dt', null, 'Passed'),
					h('dd', null, String(report.passes)),
				),
			),
			h('div', { class: 'panel-toolbar' }, toggle, rerun),
			h('p', { class: 'mono subtle a11y-meta' }, metaParts.join(' · ')),
			items.length === 0
				? emptyState(
						view === 'violations'
							? 'No accessibility violations'
							: 'No items needing manual review',
						view === 'violations'
							? `${report.passes} axe-core rules passed in the current preview state.`
							: 'All evaluated checks resolved cleanly without manual review.',
					)
				: section(
						view === 'violations' ? 'Violations' : 'Needs review',
						h(
							'div',
							{ class: 'panel-cards' },
							items.map((item, idx) => ruleCard(item, idx === 0 && items.length <= 3)),
						),
					),
		)
		if (shouldFocusToggle) {
			toggle
				.querySelector<HTMLElement>(
					`ui-segmented-control-item[value="${view}"] button, ui-segmented-control-item[value="${view}"]`,
				)
				?.focus()
		}
	}

	ctx.on('active', render)
	ctx.on('a11y', render)
	render()
	return body
}
