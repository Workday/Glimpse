import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { Window as HappyWindow } from 'happy-dom'
import { inspect } from '../src/runtime/inspect.js'
import { decodeInspection } from '../src/runtime/protocol.js'

type Action = { op: 'label'; section: 'a' | 'b'; by: 'a' | 'b' }

const preview = host({
	open() {
		const dom = new HappyWindow()
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Happy DOM declares its own DOM interfaces.
		const root = dom.document.body as unknown as HTMLElement
		root.innerHTML = '<section id="a">One</section><section id="b">Two</section>'
		return { dom, root }
	},
	act({ root }, { section, by }: Action) {
		root.querySelector(`#${section}`)?.setAttribute('aria-labelledby', by)
	},
	observe({ root }) {
		try {
			return decodeInspection(inspect(root)) ? 'ok' : 'invalid'
		} catch (error) {
			return String(error)
		}
	},
	close: ({ dom }) => dom.happyDOM.close(),
})

export default test<Action, undefined, { preview: typeof preview }>({
	id: 'inspection-labels',
	maxSteps: 10,
	concurrency: 2,
	hosts: { preview },
	choices: () => [
		choice({ op: 'label', section: 'a', by: 'a' }),
		choice({ op: 'label', section: 'a', by: 'b' }),
		choice({ op: 'label', section: 'b', by: 'a' }),
		choice({ op: 'label', section: 'b', by: 'b' }),
	],
	act(w, action) {
		w.hosts.preview.send(action)
	},
	check({ snapshots }) {
		expect(snapshots.preview, 'inspect-labelled-sections').toEqual('ok')
	},
})
