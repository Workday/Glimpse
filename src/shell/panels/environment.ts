import { formatShortcut } from '@ui-sdk/web'
import type { CanvasEnv } from '../../runtime/protocol.js'
import type { Ctx } from '../context.js'
import { detailValue, environmentSwitches, h, icon, segmented } from '../dom.js'
import { setControlValue } from '../specimen.js'
import { VIEWPORTS } from '../store.js'
import { createEditorSettings } from './editor-settings.js'
import { section, panelHeader } from './shared.js'

function switchRow(label: string, checked: boolean, onChange: (on: boolean) => void): HTMLElement {
	const toggle = h(
		'ui-switch',
		{ class: 'switch', 'default-checked': checked, 'aria-label': label },
		h('ui-switch-thumb'),
	)
	toggle.addEventListener('checkedchange', event => onChange(detailValue(event) === true))
	return h('label', { class: 'switch-row' }, h('span', null, label), toggle)
}

export function environmentPanel(ctx: Ctx): HTMLElement {
	const { store } = ctx
	const setEnv = (patch: Partial<CanvasEnv>) => store.set({ env: { ...store.get().env, ...patch } })
	const { env, viewport } = store.get()
	const { theme, dir } = environmentSwitches(store)
	const viewports = segmented(
		'Viewport',
		viewport,
		VIEWPORTS.map(v => ({
			value: v.id,
			label: v.width ? String(v.width) : v.label,
			title: v.label,
		})),
		v => {
			const preset = VIEWPORTS.find(p => p.id === v)
			if (preset) store.set({ viewport: preset.id })
		},
	)
	const grid = switchRow('Grid', env.grid, on => setEnv({ grid: on }))
	const outlines = switchRow('Outlines', env.outlines, on => setEnv({ outlines: on }))
	const motion = switchRow('Reduce motion', env.reduceMotion, on => setEnv({ reduceMotion: on }))

	const editorSettings = createEditorSettings(ctx)
	const editorExpander = h(
		'details',
		{ class: 'panel-expander', 'data-editor-expander': true },
		h(
			'summary',
			{ class: 'panel-expander-summary' },
			icon('chevron'),
			h('span', { class: 'panel-label' }, 'Editor'),
			editorSettings.badge,
		),
		h('div', { class: 'panel-expander-body' }, editorSettings.hint, editorSettings.fields),
	)

	ctx.on('editor-setup', () => {
		if (store.get().focus) return
		editorExpander.open = true
		editorSettings.sync()
		editorSettings.focusMissing()
	})

	store.subscribe(state => {
		setControlValue(theme, state.env.theme)
		setControlValue(dir, state.env.dir)
		setControlValue(viewports, state.viewport)
		for (const [row, on] of [
			[grid, state.env.grid],
			[outlines, state.env.outlines],
			[motion, state.env.reduceMotion],
		] as const) {
			const el = row.querySelector('ui-switch')
			if (el) setControlValue(el, on)
		}
	})
	const shortcuts: [string, string][] = [
		[formatShortcut('mod+k'), 'Commands'],
		[formatShortcut('mod+j'), 'Workbench'],
		[formatShortcut('mod+shift+f'), 'Focus mode'],
		['\\ or ' + formatShortcut('mod+b'), 'Navigation'],
		['/ or ' + formatShortcut('mod+/'), 'Filter docs'],
		['← / →', 'Fold / unfold group in navigation'],
		['.', 'Reveal current doc in navigation'],
		['PgUp / PgDn', 'Previous / next group in navigation'],
		['*', 'Unfold sibling groups in navigation'],
		[`[ ] or ${formatShortcut('alt+[')} / ${formatShortcut('alt+]')}`, 'Previous / next doc'],
		[
			`${formatShortcut('alt+arrowup')} / ${formatShortcut('alt+arrowdown')}`,
			'Previous / next section or specimen',
		],
		[formatShortcut('alt+o'), 'On this page'],
		[formatShortcut('alt+p'), 'Pin / unpin doc'],
		[formatShortcut('alt+escape'), 'Exit preview'],
		[`${formatShortcut('alt+1')}–${formatShortcut('9')}`, 'Open pin'],
		[`${formatShortcut('1')}–${formatShortcut('9')}`, 'Select state'],
	]
	const singleKeys = h('input', { type: 'checkbox', checked: store.get().singleKeys !== false })
	singleKeys.addEventListener('change', () => store.set({ singleKeys: singleKeys.checked }))
	const shortcutsExpander = h(
		'details',
		{ class: 'panel-expander', 'data-shortcuts-expander': true },
		h(
			'summary',
			{ class: 'panel-expander-summary' },
			icon('chevron'),
			h('span', { class: 'panel-label' }, 'Shortcuts'),
		),
		h(
			'div',
			{ class: 'panel-expander-body' },
			h('label', null, singleKeys, ' Enable single-key navigation'),
			h(
				'dl',
				{ class: 'shortcuts' },
				shortcuts.flatMap(([keys, label]) => [
					h('dt', null, label),
					h('dd', null, h('kbd', { class: 'kbd' }, keys)),
				]),
			),
		),
	)
	return h(
		'div',
		{ class: 'panel' },
		panelHeader('Environment', undefined),
		h(
			'div',
			{ class: 'field-grid' },
			h('span', { class: 'field-label' }, 'Theme'),
			theme,
			h('span', { class: 'field-label' }, 'Direction'),
			dir,
			h('span', { class: 'field-label' }, 'Viewport'),
			viewports,
		),
		section('Canvas', grid, outlines, motion),
		editorExpander,
		shortcutsExpander,
	)
}
