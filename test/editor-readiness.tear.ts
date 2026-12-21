import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { buildEditorUri, editorActionTitle, type EditorId } from '../src/shell/editor.js'
import { createStore, DEFAULT_PREFERENCES } from '../src/shell/store.js'

type Action = { op: 'editor'; editor: EditorId | null } | { op: 'root'; root: string }

const settings = host({
	open: () =>
		createStore({
			...DEFAULT_PREFERENCES,
			active: null,
			filter: '',
			stage: 'docs',
		}),
	act(store, action: Action) {
		if (action.op === 'editor') store.set({ editor: action.editor })
		else store.set({ editorRoots: { '/docs/': action.root } })
	},
	observe(store) {
		const { editor, editorTemplate: template, editorRoots } = store.get()
		const root = editorRoots['/docs/'] ?? ''
		return {
			title: editorActionTitle(editor, template, root),
			uri: buildEditorUri({ editor, template, root, file: 'src/Button.tsx' }),
		}
	},
})

export default test<Action, undefined, { settings: typeof settings }>({
	id: 'editor-readiness',
	maxSteps: 10,
	hosts: { settings },
	choices: () => [
		choice({ op: 'editor', editor: 'cursor' }),
		choice({ op: 'editor', editor: null }),
		choice({ op: 'root', root: '/repo' }),
		choice({ op: 'root', root: '/' }),
	],
	act: (w, action) => {
		w.hosts.settings.send(action)
	},
	check({ snapshots }) {
		const { title, uri } = snapshots.settings
		expect(title.startsWith('Open in '), 'editor-action-matches-uri').toEqual(uri !== null)
	},
})
