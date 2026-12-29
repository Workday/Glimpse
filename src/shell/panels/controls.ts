import type { Control } from '../../controls.js'
import type { PropValue } from '../../runtime/protocol.js'
import type { Ctx } from '../context.js'
import { detailValue, h, icon, segmented } from '../dom.js'
import { setControlValue } from '../specimen.js'
import {
	swapDirection,
	animateDirectionalSwap,
	createSpecimenHeader,
	emptyState,
} from './shared.js'

function literal(value: PropValue | undefined): string {
	return typeof value === 'string' ? `'${value}'` : String(value)
}

function typeLabel(control: Control): string {
	if (control.type === 'select') return (control.options ?? []).map(o => literal(o)).join(' | ')
	return control.type
}

interface ControlField {
	el: HTMLElement
	apply(value: PropValue | undefined): void
}

interface FieldEntry {
	field: ControlField
	defaultValue: PropValue | undefined
	deferred: { value: PropValue | undefined } | null
}

const asText = (value: PropValue | undefined) =>
	value === undefined || value === null ? '' : String(value)

function controlInput(
	control: Control,
	value: PropValue | undefined,
	set: (value: PropValue) => void,
): ControlField {
	const label = control.name
	if (control.type === 'boolean') {
		const toggle = h(
			'ui-switch',
			{ class: 'switch', 'default-checked': value === true, 'aria-label': label },
			h('ui-switch-thumb'),
		)
		toggle.addEventListener('checkedchange', event => set(detailValue(event) === true))
		return { el: toggle, apply: next => setControlValue(toggle, next === true) }
	}
	if (control.type === 'number') {
		const input = h('input', { 'aria-label': label })
		const field = h(
			'ui-number-input',
			{ class: 'number', 'default-value': typeof value === 'number' ? value : null },
			h(
				'ui-number-input-group',
				null,
				h(
					'ui-number-input-decrement',
					null,
					h('button', { type: 'button', 'aria-label': `Decrease ${label}` }, '−'),
				),
				h('ui-number-input-control', null, input),
				h(
					'ui-number-input-increment',
					null,
					h('button', { type: 'button', 'aria-label': `Increase ${label}` }, '+'),
				),
			),
		)
		field.addEventListener('valuechange', event => {
			const next = detailValue(event)
			set(typeof next === 'number' && Number.isFinite(next) ? next : null)
		})
		const apply = (next: PropValue | undefined) => {
			if ('value' in field) Reflect.set(field, 'value', typeof next === 'number' ? next : null)
			else input.value = asText(next)
		}
		return { el: field, apply }
	}
	if (control.type === 'select') {
		const options = (control.options ?? []).map(o => ({ value: String(o), raw: o }))
		const current = asText(value)
		const pick = (v: string) => {
			const option = options.find(o => o.value === v)
			if (option) set(option.raw)
		}
		if (options.length <= 4 && options.every(o => o.value.length <= 12)) {
			const seg = segmented(
				label,
				current,
				options.map(o => ({ value: o.value, label: o.value })),
				pick,
				'small',
			)
			return { el: seg, apply: next => setControlValue(seg, asText(next)) }
		}
		const select = h(
			'select',
			{ class: 'select', 'aria-label': label },
			options.map(o => h('option', { value: o.value, selected: o.value === current }, o.value)),
		)
		select.addEventListener('change', () => pick(select.value))
		return {
			el: select,
			apply: next => {
				select.value = asText(next)
			},
		}
	}
	const input = h('input', { class: 'text-input', 'aria-label': label, spellcheck: 'false' })
	input.value = asText(value)
	input.addEventListener('input', () => set(input.value))
	return {
		el: h('ui-input', null, input),
		apply: next => {
			input.value = asText(next)
		},
	}
}

export function controlsPanel(ctx: Ctx): HTMLElement {
	const header = createSpecimenHeader(ctx, 'controls', 'Controls')
	const content = h('div', { class: 'panel-body' })
	const panel = h('div', { class: 'panel' }, header.el, content)
	let renderedFor = ''
	let renderedExample: string | null = null
	let fields = new Map<string, FieldEntry>()
	const modified = h('span', { class: 'chip focus-modified' })
	const syncModified = () => {
		const s = ctx.active()
		const props = s?.propOverrides() ?? {}
		const count =
			s
				?.liveVariant()
				?.controls.filter(c => Object.hasOwn(props, c.name) && props[c.name] !== c.default)
				.length ?? 0
		modified.setAttribute('aria-hidden', String(count === 0))
		modified.textContent = count + ' modified'
	}
	ctx.on('overrides', syncModified)
	let reconciling = false
	const render = (force = false) => {
		const specimen = ctx.active()
		const nextExample = specimen?.example.id ?? null
		const key = `${nextExample ?? ''}:${specimen?.liveFramework ?? ''}`
		if (!force && key === renderedFor) return
		const direction = swapDirection(ctx, renderedExample, nextExample)
		renderedFor = key
		renderedExample = nextExample
		header.update(specimen, direction)
		const commit = (...nodes: (Node | string)[]) => {
			content.replaceChildren(...nodes)
			if (direction !== 0) {
				const scroller = panel.closest<HTMLElement>('.drawer-panel')
				if (scroller) scroller.scrollTop = 0
				if (ctx.store.get().drawer === 'controls') animateDirectionalSwap(content, 6, direction)
			}
		}
		const variant = specimen?.liveVariant()
		const controls = variant?.controls ?? []
		if (!specimen) {
			commit(emptyState('No example selected'))
			return
		}
		if (!specimen.iframe) {
			commit(emptyState('This example has no live preview'))
			return
		}
		if (controls.length === 0) {
			commit(emptyState('No controls', 'Props with default values appear here.'))
			return
		}
		const props = {
			...Object.fromEntries(controls.map(c => [c.name, c.default ?? null])),
			...specimen.props(),
		}
		const problem = h('p', { class: 'panel-error', role: 'alert', hidden: true })
		const report = (error: unknown) => {
			problem.textContent = error instanceof Error ? error.message : String(error)
			problem.hidden = false
		}
		const set = (name: string) => (value: PropValue) => {
			if (reconciling) return
			const entry = fields.get(name)
			if (entry) entry.deferred = null
			problem.hidden = true
			void specimen.setProps({ [name]: value }).catch(report)
		}
		const reset = h(
			'button',
			{ type: 'button', class: 'button small' },
			icon('reset'),
			h('span', null, 'Reset'),
		)
		reset.addEventListener('click', () => {
			void (async () => {
				await specimen.resetProps()
			})().catch(report)
		})
		fields = new Map(
			controls.map(c => {
				const field = controlInput(c, props[c.name], set(c.name))
				const entry: FieldEntry = { field, defaultValue: c.default, deferred: null }
				field.el.addEventListener(
					'blur',
					event => {
						if (
							event instanceof FocusEvent &&
							event.relatedTarget instanceof Node &&
							field.el.contains(event.relatedTarget)
						)
							return
						if (!entry.deferred) return
						const { value } = entry.deferred
						entry.deferred = null
						reconciling = true
						try {
							entry.field.apply(value)
						} finally {
							reconciling = false
						}
					},
					true,
				)
				return [c.name, entry]
			}),
		)
		commit(
			h(
				'div',
				{ class: 'signature', role: 'group', 'aria-label': `${specimen.example.title} props` },
				h(
					'div',
					{ class: 'signature-line mono' },
					h('span', { class: 'sig-fn' }, specimen.example.title),
					'({',
				),
				controls.map(c =>
					h(
						'div',
						{ class: 'signature-row' },
						h(
							'span',
							{
								class: 'signature-name mono',
								title: c.description
									? `${c.name}: ${typeLabel(c)} — ${c.description}`
									: `${c.name}: ${typeLabel(c)}`,
							},
							h('span', { class: 'sig-prop' }, c.name),
							h('span', { class: 'sig-eq', 'aria-hidden': 'true' }, '='),
						),
						h('div', { class: 'signature-control' }, fields.get(c.name)?.field.el),
					),
				),
				h('div', { class: 'signature-line mono' }, '})'),
			),
			problem,
			h('div', { class: 'panel-actions' }, modified, reset),
		)
		syncModified()
	}
	const reconcile = () => {
		const specimen = ctx.active()
		const key = `${specimen?.example.id ?? ''}:${specimen?.liveFramework ?? ''}`
		if (!specimen || key !== renderedFor || fields.size === 0) {
			render(true)
			return
		}
		const props = specimen.props()
		const focused = document.activeElement
		reconciling = true
		try {
			for (const [name, entry] of fields) {
				const next = Object.hasOwn(props, name) ? props[name] : entry.defaultValue
				if (focused && entry.field.el.contains(focused)) {
					entry.deferred = { value: next }
					continue
				}
				entry.deferred = null
				entry.field.apply(next)
			}
		} finally {
			reconciling = false
		}
	}
	ctx.on('active', () => render())
	ctx.on('props', reconcile)
	ctx.on('controls', reconcile)
	ctx.on('edit', () => render(true))
	render(true)
	return panel
}
