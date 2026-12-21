import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { Window as HappyWindow } from 'happy-dom'
import renderer from '../src/renderers/html.js'
import { createCanvas } from '../src/runtime/canvas.js'

type Action = { op: 'mount'; cleanup: 'normal' | 'throw' | 'reject' }

const preview = host({
	open() {
		const dom = new HappyWindow()
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
		const window = dom as unknown as Window
		const root = window.document.body
		const failure = new Error('Preview cleanup failed')
		const calls: number[] = []
		const canvas = createCanvas({
			window,
			root,
			routes: {},
			preview: {
				setup({ exampleId }) {
					const index = calls.length
					calls.push(0)
					return () => {
						calls[index] = (calls[index] ?? 0) + 1
						if (exampleId === 'throw') throw failure
						if (exampleId === 'reject') return Promise.reject(failure)
						return undefined
					}
				},
			},
		})
		return { dom, root, canvas, calls, failure }
	},
	async act({ canvas, failure }, { cleanup }: Action) {
		try {
			await canvas.mountSandbox({
				id: cleanup,
				framework: renderer.id,
				renderer,
				module: { default: '<p>Mounted</p>' },
				props: {},
				controls: [],
			})
			return 'mounted'
		} catch (error) {
			if (error !== failure) throw error
			return 'cleanup failed'
		}
	},
	observe: ({ root, calls }) => ({ mounted: root.hasChildNodes(), calls: [...calls] }),
	async close({ canvas, dom, failure }) {
		try {
			await canvas.dispose()
		} catch (error) {
			if (error !== failure) throw error
		} finally {
			await dom.happyDOM.close()
		}
	},
})

export default test<Action, undefined, { preview: typeof preview }>({
	id: 'canvas-cleanup',
	maxSteps: 10,
	concurrency: 2,
	hosts: { preview },
	choices: () => [
		choice({ op: 'mount', cleanup: 'normal' }),
		choice({ op: 'mount', cleanup: 'throw' }),
		choice({ op: 'mount', cleanup: 'reject' }),
	],
	act: (w, action) => {
		w.hosts.preview.send(action)
	},
	check({ snapshots }) {
		const { mounted, calls } = snapshots.preview
		expect(calls, 'cleanup-once-per-unmounted-preview').toEqual(
			calls.map((_, index) => (mounted && index === calls.length - 1 ? 0 : 1)),
		)
	},
})
