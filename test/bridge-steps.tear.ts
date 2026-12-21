import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { Window as HappyWindow } from 'happy-dom'
import renderer from '../src/renderers/html.js'
import { createCanvas } from '../src/runtime/canvas.js'
import { createBridge } from '../src/shell/bridge.js'

type Action = { op: 'run'; length: number }

const workbench = host({
	async open() {
		const dom = new HappyWindow()
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
		const window = dom as unknown as Window
		const frame = window.document.createElement('iframe')
		const { port1, port2 } = new MessageChannel()
		const bridge = createBridge(window)
		bridge.attachPort(frame, 'basic', port1)
		const canvas = createCanvas({ window, root: window.document.body, routes: {}, port: port2 })
		await canvas.mountSandbox({
			id: 'basic',
			framework: renderer.id,
			renderer,
			module: { default: '<button>Save</button>' },
			props: {},
			controls: [],
		})
		Reflect.set(window, 'glimpseAgent', {
			act({ steps }: { steps: [{ args: [number] }] }) {
				throw new Error('x'.repeat(steps[0].args[0]))
			},
		})
		return { dom, canvas, bridge, frame }
	},
	async act({ bridge, frame }, { length }: Action) {
		const result = await bridge.run(frame, [
			{ act: { ref: 'button', action: 'press', args: [length] } },
		])
		return { ok: result.ok, steps: result.steps.map(step => step.ok) }
	},
	observe: () => null,
	async close({ dom, canvas, bridge }) {
		bridge.dispose()
		await canvas.dispose()
		await dom.happyDOM.close()
	},
})

export default test<Action, undefined, { workbench: typeof workbench }>({
	id: 'bridge-steps',
	maxSteps: 10,
	concurrency: 2,
	hosts: { workbench },
	choices: () => [
		choice({ op: 'run', length: 20 }),
		choice({ op: 'run', length: 10_000 }),
		choice({ op: 'run', length: 10_001 }),
	],
	act(w, action) {
		w.hosts.workbench.send(action)
	},
	reply(_w, _sent, result) {
		expect(result, 'failed-run-includes-failed-step').toEqual({ ok: false, steps: [false] })
	},
})
