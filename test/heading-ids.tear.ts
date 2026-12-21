import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { parseMarkdown } from '../src/markdown.js'

type Action = { op: 'append'; heading: string }

const document = host({
	open: () => [] as string[],
	act(lines, { heading }: Action) {
		lines.push(`## ${heading}`)
	},
	observe: lines => parseMarkdown(lines.join('\n')).headings.map(h => h.id),
})

export default test<Action, undefined, { document: typeof document }>({
	id: 'heading-ids',
	maxSteps: 10,
	concurrency: 2,
	hosts: { document },
	choices: () => [
		choice({ op: 'append', heading: 'Usage' }),
		choice({ op: 'append', heading: 'Usage 1' }),
		choice({ op: 'append', heading: 'Usage!' }),
	],
	act(w, action) {
		w.hosts.document.send(action)
	},
	check({ snapshots: { document: ids } }) {
		expect(new Set(ids).size, 'unique-heading-ids').toEqual(ids.length)
	},
})
