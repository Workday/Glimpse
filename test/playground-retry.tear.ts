import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { createStaticPlaygroundCompiler } from '../src/shell/playground-static.js'

type Action = { op: 'compile'; response: 'invalid' | 'offline' | 'valid' }

const playground = host({
	open() {
		const server = { response: 'valid' as Action['response'] }
		const compiler = createStaticPlaygroundCompiler({
			fetchManifest: async () => {
				if (server.response === 'offline') throw new Error('Offline')
				if (server.response === 'invalid') return { schema: 0 }
				return {
					schema: 1,
					runtime: 'chunks/runtime.js',
					css: [],
					a11y: null,
					variants: { basic: { html: { renderer: 'chunks/html.js', css: null, imports: {} } } },
				}
			},
			fetchText: async () => 'export default {}',
		})
		return { server, compiler }
	},
	async act({ server, compiler }, { response }: Action) {
		server.response = response
		try {
			await compiler.compile({
				exampleId: 'basic',
				framework: 'html',
				file: 'Basic.html',
				source: '<button>Save</button>',
				css: '',
				baseControls: [],
			})
			return 'compiled'
		} catch (error) {
			return String(error)
		}
	},
	observe: () => null,
})

export default test<Action, undefined, { playground: typeof playground }>({
	id: 'playground-retry',
	maxSteps: 10,
	concurrency: 2,
	hosts: { playground },
	choices: ({ step }) =>
		step <= 1
			? [
					choice({ op: 'compile', response: 'offline' }),
					choice({ op: 'compile', response: 'invalid' }),
				]
			: [choice({ op: 'compile', response: 'valid' })],
	act(w, action) {
		w.hosts.playground.send(action)
	},
	reply(_w, sent, result) {
		if (sent.action.response === 'valid') {
			expect(result, 'compile-after-manifest-recovery').toEqual('compiled')
		}
	},
})
