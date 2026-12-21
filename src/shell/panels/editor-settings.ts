import type { Ctx } from '../context.js'
import { h } from '../dom.js'
import {
	EDITORS,
	buildEditorUri,
	editorLabel,
	isEditorId,
	isValidEditorRoot,
	isValidEditorTemplate,
} from '../editor.js'

export interface EditorSettingsOptions {
	onOpenPending?: () => void
}

export interface EditorSettings {
	badge: HTMLElement
	hint: HTMLElement
	fields: HTMLElement
	sync(): void
	focusMissing(): void
}

export function createEditorSettings(
	ctx: Ctx,
	options: EditorSettingsOptions = {},
): EditorSettings {
	const { store } = ctx
	const badge = h('span', { class: 'panel-expander-value mono' })
	const editorSelect = h(
		'select',
		{ class: 'select', 'aria-label': 'Local editor', 'data-editor-select': true },
		h('option', { value: '' }, 'Not set'),
		EDITORS.map(item => h('option', { value: item.id }, item.label)),
	)
	const templateInput = h('input', {
		class: 'text-input',
		type: 'text',
		placeholder: 'editor://file/{path}',
		spellcheck: 'false',
		'aria-label': 'Editor URI template',
		'data-editor-template': true,
	})
	const templateError = h('span', {
		class: 'panel-hint error',
		role: 'alert',
		hidden: true,
	})
	const templateField = h(
		'label',
		{ class: 'editor-field', hidden: true, 'data-editor-template-field': true },
		h('span', { class: 'field-label' }, 'URI template'),
		templateInput,
		templateError,
	)
	const rootInput = h('input', {
		class: 'text-input',
		type: 'text',
		placeholder: ctx.page.devRoot ?? '/path/to/repo',
		spellcheck: 'false',
		'aria-label': 'Local repo path',
		'data-editor-root': true,
	})
	const rootError = h('span', {
		class: 'panel-hint error',
		role: 'alert',
		hidden: true,
	})
	const rootField = h(
		'label',
		{ class: 'editor-field' },
		h('span', { class: 'field-label' }, 'Local path'),
		rootInput,
		rootError,
	)
	const hintText = h('span', { class: 'mono' })
	const openPendingButton = h(
		'button',
		{
			type: 'button',
			class: 'button small',
			hidden: true,
			onclick: () => {
				const pending = ctx.pendingEditorFile
				if (pending && ctx.openSource(pending)) {
					sync()
					options.onOpenPending?.()
				}
			},
		},
		'Open file',
	)
	const hint = h(
		'div',
		{ class: 'editor-hint', hidden: true, 'data-editor-hint': true },
		hintText,
		openPendingButton,
	)
	const fields = h(
		'div',
		{ class: 'editor-fields' },
		h('label', { class: 'editor-field' }, h('span', { class: 'field-label' }, 'App'), editorSelect),
		templateField,
		rootField,
	)

	const sync = () => {
		const state = store.get()
		const effectiveRoot = ctx.editorRoot()
		badge.textContent = state.editor === 'custom' ? 'Custom' : editorLabel(state.editor)
		editorSelect.value = state.editor ?? ''
		templateField.hidden = state.editor !== 'custom'
		if (templateInput.value !== state.editorTemplate) templateInput.value = state.editorTemplate
		if (document.activeElement !== rootInput && rootInput.value !== effectiveRoot) {
			rootInput.value = effectiveRoot
		}
		const badTemplate =
			state.editor === 'custom' &&
			state.editorTemplate.trim().length > 0 &&
			!isValidEditorTemplate(state.editorTemplate)
		templateError.hidden = !badTemplate
		templateError.textContent = badTemplate
			? 'Use a local app URI scheme with {path} (e.g. subl://open?url=file://{path}).'
			: ''
		const badRoot = effectiveRoot.trim().length > 0 && !isValidEditorRoot(effectiveRoot)
		rootError.hidden = !badRoot
		rootError.textContent = badRoot
			? 'Enter an absolute path (e.g. /Users/you/code/repo or C:\\code\\repo).'
			: ''
		const pending = ctx.pendingEditorFile
		if (!pending) {
			hint.hidden = true
			return
		}
		const readyUri = buildEditorUri({
			editor: state.editor,
			template: state.editorTemplate,
			root: effectiveRoot,
			file: pending,
		})
		hint.hidden = false
		if (readyUri) {
			hintText.textContent = `Ready: ${pending}`
			openPendingButton.hidden = false
		} else {
			openPendingButton.hidden = true
			if (!state.editor) hintText.textContent = `Choose an editor to open ${pending}`
			else if (state.editor === 'custom' && !isValidEditorTemplate(state.editorTemplate))
				hintText.textContent = `Enter a URI template to open ${pending}`
			else hintText.textContent = `Set the local repo path to open ${pending}`
		}
	}

	const focusMissing = () => {
		const state = store.get()
		if (!state.editor) editorSelect.focus()
		else if (state.editor === 'custom' && !isValidEditorTemplate(state.editorTemplate))
			templateInput.focus()
		else rootInput.focus()
	}

	editorSelect.addEventListener('change', () => {
		const next = isEditorId(editorSelect.value) ? editorSelect.value : null
		store.set({ editor: next })
	})
	templateInput.addEventListener('input', () => {
		store.set({ editorTemplate: templateInput.value })
	})
	rootInput.addEventListener('input', () => {
		const nextRoots = { ...store.get().editorRoots }
		const value = rootInput.value.trim()
		if (value) nextRoots[ctx.editorScope] = value
		else delete nextRoots[ctx.editorScope]
		store.set({ editorRoots: nextRoots })
	})

	store.subscribe(sync)
	sync()
	return { badge, hint, fields, sync, focusMissing }
}
