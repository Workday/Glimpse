import { ariaKeyshortcuts, registerShortcut } from '@ui-sdk/web'
import { describeStep } from '../../runtime/interact.js'
import { type Inspection, decodeStep } from '../../runtime/protocol.js'
import type { Ctx } from '../context.js'
import { h, icon } from '../dom.js'
import {
	section,
	swapDirection,
	animateDirectionalSwap,
	createSpecimenHeader,
	emptyState,
} from './shared.js'

function axTree(inspection: Inspection | null): HTMLElement {
	if (!inspection) return emptyState('Run a state or inspect to see the accessibility tree')
	const rows = inspection.nodes.map(n =>
		h(
			'li',
			{ style: `--depth:${n.depth}` },
			h('span', { class: 'ax-role' }, n.role),
			n.name ? h('span', { class: 'ax-name' }, ` "${n.name}"`) : null,
			n.states.length > 0 ? h('span', { class: 'ax-states' }, ` [${n.states.join(', ')}]`) : null,
		),
	)
	return h(
		'div',
		{ class: 'ax' },
		h(
			'dl',
			{ class: 'ax-summary' },
			h('dt', null, 'Focus'),
			h(
				'dd',
				{ class: 'mono' },
				inspection.focus
					? `${inspection.focus.role}${inspection.focus.name ? ` "${inspection.focus.name}"` : ''}`
					: 'none',
			),
			h('dt', null, 'Nodes'),
			h('dd', { class: 'mono' }, `${inspection.nodes.length}${inspection.truncated ? '+' : ''}`),
		),
		rows.length > 0 ? h('ul', { class: 'ax-tree mono', role: 'list' }, rows) : null,
	)
}

export function interactionsPanel(
	ctx: Ctx,
	cleanups: (() => void)[],
	isEngaged: () => boolean,
): HTMLElement {
	const header = createSpecimenHeader(ctx, 'interactions', 'States')
	const content = h('div', { class: 'panel-body' })
	const panel = h('div', { class: 'panel' }, header.el, content)
	const selectedByExample = new Map<string, string>()
	let renderedExample: string | null = null
	let stateButtons: HTMLButtonElement[] = []
	cleanups.push(
		...Array.from({ length: 9 }, (_, i) =>
			registerShortcut(String(i + 1), () => stateButtons[i]?.click(), {
				description: `Select state ${i + 1}`,
				when: () =>
					ctx.store.get().drawer === 'interactions' &&
					ctx.store.get().singleKeys !== false &&
					isEngaged() &&
					stateButtons[i]?.disabled === false,
			}),
		),
	)
	const render = () => {
		const active = document.activeElement
		const focused =
			active instanceof HTMLButtonElement && content.contains(active) ? active.dataset : null
		stateButtons = []
		const specimen = ctx.active()
		const nextExample = specimen?.example.id ?? null
		const direction = swapDirection(ctx, renderedExample, nextExample)
		renderedExample = nextExample
		header.update(specimen, direction)
		const commit = (...nodes: (Node | string)[]) => {
			content.replaceChildren(...nodes)
			if (focused?.['stateName']) {
				stateButtons.find(b => b.dataset['stateName'] === focused['stateName'])?.focus()
			} else if (focused?.['action']) {
				content
					.querySelector<HTMLButtonElement>(`[data-action="${focused['action']}"]`)
					?.focus({ preventScroll: true })
			}
			if (direction !== 0) {
				const scroller = panel.closest<HTMLElement>('.drawer-panel')
				if (scroller) scroller.scrollTop = 0
				if (ctx.store.get().drawer === 'interactions') animateDirectionalSwap(content, 6, direction)
			}
		}
		if (!specimen) {
			commit(emptyState('No example selected'))
			return
		}
		const live = specimen.iframe !== null
		const { states } = specimen.example
		if (states.length === 0) {
			commit(
				emptyState(
					'No interaction states',
					'Add ',
					h('code', null, 'states'),
					" to the example's glimpse block.",
				),
				section('Accessibility', axTree(ctx.inspection)),
				inspectButton(live),
			)
			return
		}
		const saved = selectedByExample.get(specimen.example.id)
		const selected = saved && states.some(s => s.name === saved) ? saved : (states[0]?.name ?? null)
		if (selected) selectedByExample.set(specimen.example.id, selected)
		const run =
			ctx.interaction?.example === specimen.example.id &&
			(ctx.interaction.generation === specimen.generation || ctx.interaction.error !== null)
				? ctx.interaction
				: null
		const list = h(
			'ol',
			{ class: 'stepper', role: 'list' },
			states.map((state, i) => {
				const isSelected = state.name === selected
				const isRun = run?.state === state.name
				const failed = isRun && run.results.some(r => !r.ok)
				const passed = isRun && !run.running && !failed && run.results.length === state.steps.length
				const marker = passed ? icon('check') : String(i + 1)
				const steps = isSelected
					? h(
							'ol',
							{ class: 'steps', role: 'list' },
							state.steps.map((raw, index) => {
								const step = decodeStep(raw)
								const result = isRun ? run.results.find(r => r.index === index) : undefined
								return h(
									'li',
									{
										class: 'step',
										'data-status': !step
											? 'invalid'
											: result
												? result.ok
													? 'ok'
													: 'failed'
												: isRun && run.cursor === index
													? 'next'
													: 'idle',
									},
									h('span', { class: 'mono' }, step ? describeStep(step) : 'unsupported step'),
									result?.error ? h('span', { class: 'step-error' }, result.error) : null,
								)
							}),
						)
					: null
				const button = h(
					'button',
					{
						type: 'button',
						class: 'stepper-button',
						'data-state-name': state.name,
						'aria-pressed': String(isSelected),
						'aria-keyshortcuts':
							ctx.store.get().singleKeys !== false && i < 9
								? ariaKeyshortcuts(String(i + 1))
								: null,
					},
					h(
						'span',
						{
							class: 'stepper-marker',
							'data-status': failed
								? 'failed'
								: passed
									? 'passed'
									: isRun && run.running
										? 'running'
										: 'idle',
						},
						marker,
					),
					h('span', { class: 'stepper-name' }, state.name),
				)
				button.addEventListener('click', () => {
					selectedByExample.set(specimen.example.id, state.name)
					render()
				})
				stateButtons.push(button)
				return h(
					'li',
					{ class: 'stepper-item', 'data-selected': String(isSelected) },
					button,
					steps,
				)
			}),
		)
		const busy = run?.running ?? false
		const action = { type: 'button', disabled: !live, 'aria-disabled': String(!live || busy) }
		const play = h(
			'button',
			{ ...action, class: 'button primary', 'data-action': 'play' },
			icon('play'),
			h('span', null, 'Play'),
		)
		const step = h(
			'button',
			{ ...action, class: 'button', 'data-action': 'step' },
			icon('step'),
			h('span', null, 'Step'),
		)
		const reset = h(
			'button',
			{ ...action, class: 'button ghost', 'data-action': 'reset' },
			icon('reset'),
			h('span', null, 'Reset'),
		)
		const name = selected ?? ''
		if (!busy) {
			play.addEventListener(
				'click',
				() => void ctx.runState(specimen.example.id, name).catch(() => {}),
			)
			step.addEventListener(
				'click',
				() => void ctx.runState(specimen.example.id, name, { single: true }).catch(() => {}),
			)
			reset.addEventListener('click', () => void ctx.resetInteraction(specimen.example.id))
		}
		const failure = run?.error ?? null
		commit(
			list,
			h('div', { class: 'panel-actions' }, play, step, reset),
			failure ? h('p', { class: 'panel-error', role: 'alert' }, failure) : '',
			section('Accessibility', axTree(ctx.inspection)),
			inspectButton(live),
		)
	}
	const inspectButton = (live: boolean) => {
		const button = h(
			'button',
			{ type: 'button', class: 'button ghost small', disabled: !live, 'data-action': 'inspect' },
			h('span', null, 'Inspect now'),
		)
		button.addEventListener('click', () => {
			const iframe = ctx.active()?.iframe
			if (!iframe) return
			void (async () => {
				ctx.inspection = await ctx.bridge.inspect(iframe)
				ctx.emit('inspection')
			})().catch((error: unknown) => {
				ctx.interaction = {
					example: ctx.active()?.example.id ?? '',
					state: '',
					generation: ctx.active()?.generation ?? 0,
					cursor: 0,
					results: [],
					running: false,
					error: error instanceof Error ? error.message : String(error),
				}
				ctx.emit('interaction')
			})
		})
		return h('div', { class: 'panel-actions' }, button)
	}
	cleanups.push(
		ctx.store.subscribe((state, prev) => {
			if (state.singleKeys !== prev.singleKeys) render()
		}),
	)
	for (const event of ['active', 'interaction', 'inspection'] as const) ctx.on(event, render)
	render()
	return panel
}
