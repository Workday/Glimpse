import type { Ctx } from '../context.js'
import { type copyButtons, h, icon } from '../dom.js'
import { editorActionTitle } from '../editor.js'
import { createEditorSettings } from './editor-settings.js'

export function codePanel(
	ctx: Ctx,
	makeCopyButton: ReturnType<typeof copyButtons>['makeCopyButton'],
) {
	const files = h('select', { class: 'select mono', 'aria-label': 'Source file' })
	const code = h('code')
	const copy = makeCopyButton(
		'Copy',
		'copy',
		'button small',
		() => code.textContent ?? '',
		'Copy source',
	).button
	const openLabel = h('span')
	const open = h(
		'button',
		{
			type: 'button',
			class: 'button small',
			'data-open-editor': true,
			disabled: true,
		},
		icon('isolate'),
		openLabel,
	)
	const hideSetup = (restoreFocus = false) => {
		const hadFocus = restoreFocus && setup.contains(document.activeElement)
		setup.hidden = true
		if (hadFocus) open.focus()
	}
	const editorSettings = createEditorSettings(ctx, {
		onOpenPending: () => hideSetup(true),
	})
	const closeSetup = h(
		'button',
		{
			type: 'button',
			class: 'icon-button',
			'aria-label': 'Close editor settings',
			title: 'Close',
			onclick: () => {
				ctx.pendingEditorFile = null
				hideSetup(true)
			},
		},
		icon('close'),
	)
	const setup = h(
		'div',
		{ class: 'focus-editor-setup', hidden: true, 'data-focus-editor-setup': true },
		h(
			'div',
			{ class: 'focus-editor-setup-head' },
			h('span', { class: 'panel-label' }, 'Editor'),
			editorSettings.badge,
			closeSetup,
		),
		editorSettings.hint,
		editorSettings.fields,
	)
	const syncOpen = () => {
		const state = ctx.store.get()
		const title = editorActionTitle(state.editor, state.editorTemplate, ctx.editorRoot())
		open.title = title
		openLabel.textContent = title.startsWith('Open in ') ? title : 'Open in editor'
	}
	open.addEventListener('click', () => {
		const file = files.value
		if (!file) return
		if (ctx.openSource(file)) {
			editorSettings.sync()
			hideSetup()
		}
	})
	const body = h(
		'div',
		{ class: 'panel focus-source' },
		h('div', { class: 'panel-actions' }, files, open, copy),
		setup,
		h('pre', { tabindex: 0 }, code),
	)
	let sequence = 0
	let sources: string[] = []
	const show = () => {
		code.textContent = sources[files.selectedIndex] ?? ''
		open.disabled = !files.value
	}
	files.addEventListener('change', () => {
		show()
		if (!setup.hidden && files.value) {
			ctx.pendingEditorFile = files.value
			editorSettings.sync()
		}
	})
	const render = () => {
		const s = ctx.active()
		const token = ++sequence
		if (!s || ctx.store.get().drawer !== 'code') return
		files.replaceChildren()
		copy.disabled = true
		open.disabled = true
		code.textContent = 'Loading source…'
		const load = async () => {
			await s.ensureSource()
			if (token !== sequence) return
			const variant = s.variant()
			if (!variant || !variant.source) {
				code.textContent = 'Could not load source'
				return
			}
			const list = [{ path: variant.file, source: variant.source }, ...(variant.relatedFiles ?? [])]
			files.replaceChildren(...list.map(f => h('option', { value: f.path }, f.path)))
			sources = list.map(f => f.source)
			show()
			copy.disabled = false
		}
		void load()
	}
	ctx.on('active', render)
	ctx.on('edit', render)
	ctx.on('editor-setup', () => {
		if (!ctx.store.get().focus) return
		setup.hidden = false
		editorSettings.sync()
		editorSettings.focusMissing()
	})
	ctx.store.subscribe((state, prev) => {
		syncOpen()
		if (!state.focus && prev.focus) hideSetup()
		if (state.drawer !== prev.drawer) render()
	})
	syncOpen()
	render()
	return body
}
