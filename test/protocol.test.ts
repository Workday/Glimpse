import { runInNewContext } from 'node:vm'
import { assert, describe, expect, it } from 'vitest'
import { buildSandboxSrcdoc } from '../src/shell/sandbox.js'
import {
	MAX_ERROR_LENGTH,
	MAX_JSON_NODES,
	MAX_JSON_PAYLOAD,
	MAX_PROPS,
	boundControls,
	checkProps,
	decodeA11yReport,
	decodeA11yRuntimeConfig,
	decodeProps,
	decodeCanvasMessage,
	decodeControlSpecs,
	decodeHostMessage,
	decodeJson,
	decodeStep,
	toControlSpecs,
} from '../src/runtime/protocol.js'

describe('decodeHostMessage', () => {
	it('accepts the core host messages exactly', () => {
		expect(decodeHostMessage({ type: 'glimpse:mount', id: 'button--basic' })).toEqual({
			type: 'glimpse:mount',
			id: 'button--basic',
		})
		expect(
			decodeHostMessage({ type: 'glimpse:mount', id: 'button--basic', framework: 'wc' }),
		).toEqual({
			type: 'glimpse:mount',
			id: 'button--basic',
			framework: 'wc',
		})
		expect(
			decodeHostMessage({
				type: 'glimpse:set-props',
				props: { label: 'Hi', size: 2, on: true, x: null },
			}),
		).toEqual({
			type: 'glimpse:set-props',
			props: { label: 'Hi', size: 2, on: true, x: null },
		})
		expect(decodeHostMessage({ type: 'glimpse:get-state' })).toEqual({ type: 'glimpse:get-state' })
	})

	it.each([
		['non-objects', 'glimpse:get-state'],
		['arrays', [{ type: 'glimpse:get-state' }]],
		['unknown types', { type: 'glimpse:eval', code: '1' }],
		['extra keys', { type: 'glimpse:get-state', extra: 1 }],
		['bad ids', { type: 'glimpse:mount', id: '../x' }],
		['bad frameworks', { type: 'glimpse:mount', id: 'a', framework: 'React' }],
		['object prop values', { type: 'glimpse:set-props', props: { a: { b: 1 } } }],
		['non-finite numbers', { type: 'glimpse:set-props', props: { a: Number.NaN } }],
		[
			'prototype keys',
			{ type: 'glimpse:set-props', props: JSON.parse('{"__proto__": 1}') as unknown },
		],
		['bad prop names', { type: 'glimpse:set-props', props: { 'a b': 1 } }],
		['oversized strings', { type: 'glimpse:set-props', props: { a: 'x'.repeat(10_001) } }],
		[
			'too many props',
			{
				type: 'glimpse:set-props',
				props: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, i])),
			},
		],
		['class instances', { type: 'glimpse:set-props', props: new Map() }],
	])('rejects %s', (_name, data) => {
		expect(decodeHostMessage(data)).toBeNull()
	})
})

describe('decodeHostMessage (workbench extensions)', () => {
	it('accepts reset, inspect, env, and step runs exactly', () => {
		expect(decodeHostMessage({ type: 'glimpse:reset-props' })).toEqual({
			type: 'glimpse:reset-props',
		})
		expect(decodeHostMessage({ type: 'glimpse:inspect' })).toEqual({ type: 'glimpse:inspect' })
		expect(
			decodeHostMessage({ type: 'glimpse:set-env', env: { dir: 'rtl', reduceMotion: true } }),
		).toEqual({ type: 'glimpse:set-env', env: { dir: 'rtl', reduceMotion: true } })
		expect(
			decodeHostMessage({
				type: 'glimpse:run-steps',
				runId: 'r-1',
				steps: [
					{ click: 'Open' },
					{ type: { text: 'hi', into: 'Name' } },
					{ press: 'Shift+Tab' },
					{ waitFor: 'Dialog' },
					{ act: 'Save' },
					{ act: { ref: 'Region', action: 'setValue', args: ['EU'] } },
				],
			}),
		).toEqual({
			type: 'glimpse:run-steps',
			runId: 'r-1',
			steps: [
				{ click: 'Open' },
				{ type: { text: 'hi', into: 'Name' } },
				{ press: 'Shift+Tab' },
				{ waitFor: 'Dialog' },
				{ act: 'Save' },
				{ act: { ref: 'Region', action: 'setValue', args: ['EU'] } },
			],
		})
		expect(
			decodeHostMessage({
				type: 'glimpse:run-steps',
				runId: 'r-min',
				steps: [{ click: 'Open' }],
				timeoutMs: 50,
			}),
		).toEqual({
			type: 'glimpse:run-steps',
			runId: 'r-min',
			steps: [{ click: 'Open' }],
			timeoutMs: 50,
		})
		expect(
			decodeHostMessage({
				type: 'glimpse:run-steps',
				runId: 'r-max',
				steps: [{ click: 'Open' }],
				timeoutMs: 15_000,
			}),
		).toEqual({
			type: 'glimpse:run-steps',
			runId: 'r-max',
			steps: [{ click: 'Open' }],
			timeoutMs: 15_000,
		})
	})

	it.each([
		['extra env keys', { type: 'glimpse:set-env', env: { theme: 'dark', zoom: 2 } }],
		['bad themes', { type: 'glimpse:set-env', env: { theme: 'sepia' } }],
		['non-boolean flags', { type: 'glimpse:set-env', env: { grid: 'yes' } }],
		['missing run ids', { type: 'glimpse:run-steps', steps: [{ click: 'a' }] }],
		['bad run ids', { type: 'glimpse:run-steps', runId: 'a b', steps: [{ click: 'a' }] }],
		['empty step lists', { type: 'glimpse:run-steps', runId: 'r', steps: [] }],
		[
			'step timeout below minimum',
			{ type: 'glimpse:run-steps', runId: 'r', steps: [{ click: 'a' }], timeoutMs: 49 },
		],
		[
			'step timeout above maximum',
			{ type: 'glimpse:run-steps', runId: 'r', steps: [{ click: 'a' }], timeoutMs: 15_001 },
		],
		[
			'non-integer step timeout',
			{ type: 'glimpse:run-steps', runId: 'r', steps: [{ click: 'a' }], timeoutMs: 1500.5 },
		],
		['unknown step kinds', { type: 'glimpse:run-steps', runId: 'r', steps: [{ hover: 'a' }] }],
		[
			'multi-kind steps',
			{ type: 'glimpse:run-steps', runId: 'r', steps: [{ click: 'a', press: 'b' }] },
		],
		['blank targets', { type: 'glimpse:run-steps', runId: 'r', steps: [{ click: '  ' }] }],
		[
			'act mappings with extra keys',
			{ type: 'glimpse:run-steps', runId: 'r', steps: [{ act: { ref: 'a', action: 'b', x: 1 } }] },
		],
		[
			'too many steps',
			{
				type: 'glimpse:run-steps',
				runId: 'r',
				steps: Array.from({ length: 65 }, () => ({ click: 'a' })),
			},
		],
		['extra keys on inspect', { type: 'glimpse:inspect', all: true }],
	])('rejects %s', (_name, data) => {
		expect(decodeHostMessage(data)).toBeNull()
	})
})

describe('decodeCanvasMessage', () => {
	const inspection = {
		focus: { role: 'button', name: 'Save', tag: 'button', depth: 0, states: ['focused'] },
		nodes: [{ role: 'button', name: 'Save', tag: 'button', depth: 0, states: ['focused'] }],
		truncated: false,
	}

	it('requires a boolean agent flag only on ready messages', () => {
		const ready = { type: 'glimpse:ready', id: 'a', framework: 'react', props: {}, requestId: null }
		for (const agent of [true, false]) {
			expect(decodeCanvasMessage({ ...ready, agent })).toEqual({ ...ready, agent })
		}
		expect(decodeCanvasMessage(ready)).toBeNull()
		expect(decodeCanvasMessage({ ...ready, agent: 'true' })).toBeNull()
		expect(decodeCanvasMessage({ ...ready, type: 'glimpse:state', agent: true })).toBeNull()
	})

	it('accepts every canvas message exactly', () => {
		for (const message of [
			{
				type: 'glimpse:ready',
				id: 'a--b',
				framework: 'react',
				props: { label: 'x' },
				requestId: 'r1',
				agent: false,
			},
			{ type: 'glimpse:state', id: null, framework: null, props: {}, requestId: null },
			{ type: 'glimpse:error', message: 'boom', requestId: 'r2' },
			{ type: 'glimpse:height', height: 240 },
			{ type: 'glimpse:exit-preview' },
			{ type: 'glimpse:simulated-link', name: 'My Tasks', href: '/tasks' },
			{ type: 'glimpse:step', runId: 'r', index: 2, ok: false, error: 'No element' },
			{ type: 'glimpse:run-complete', runId: 'r', ok: true, inspection, tainted: false },
			{ type: 'glimpse:inspection', inspection, requestId: null },
		]) {
			expect(decodeCanvasMessage(message)).toEqual(message)
		}
	})

	it.each([
		[
			'ready without an id',
			{ type: 'glimpse:ready', id: null, framework: 'react', props: {}, requestId: null },
		],
		[
			'ready without a request id field',
			{ type: 'glimpse:ready', id: 'a', framework: 'react', props: {} },
		],
		['malformed request ids', { type: 'glimpse:error', message: 'x', requestId: 'a b' }],
		['oversized link', { type: 'glimpse:simulated-link', name: 'Tasks', href: 'a'.repeat(2049) }],
		['invalid link name', { type: 'glimpse:simulated-link', name: {}, href: '/tasks' }],
		['fractional heights', { type: 'glimpse:height', height: 1.5 }],
		['exit-preview with extra keys', { type: 'glimpse:exit-preview', extra: true }],
		[
			'negative step indexes',
			{ type: 'glimpse:step', runId: 'r', index: -1, ok: true, error: null },
		],
		[
			'malformed inspections',
			{
				type: 'glimpse:inspection',
				inspection: { ...inspection, nodes: [{ role: 1 }] },
				requestId: null,
			},
		],
		['extra keys', { type: 'glimpse:error', message: 'x', requestId: null, stack: 'y' }],
		[
			'invalid error codes',
			{ type: 'glimpse:error', message: 'x', requestId: null, code: 'other' },
		],
		['unknown types', { type: 'glimpse:navigate', url: 'https://evil.test' }],
	])('rejects %s', (_name, data) => {
		expect(decodeCanvasMessage(data)).toBeNull()
	})

	it('receives a decodable error over the sandbox port when boot throws before loading the runtime', async () => {
		const { port1, port2 } = new MessageChannel()
		try {
			const window = Object.assign(new EventTarget(), { parent: null })
			const script = /<script>([\s\S]*?)<\/script>/.exec(buildSandboxSrcdoc('test'))?.[1]
			assert.isDefined(script)
			runInNewContext(script, {
				window,
				Blob,
				Error,
				URL: {
					createObjectURL() {
						throw new Error('x'.repeat(MAX_ERROR_LENGTH + 2))
					},
				},
			})
			const next = () =>
				new Promise<unknown>(resolve => {
					port1.addEventListener('message', event => resolve(event.data), { once: true })
				})
			port1.start()
			const ack = next()
			window.dispatchEvent(
				new MessageEvent('message', {
					data: { type: 'glimpse:sandbox-init', nonce: 'test' },
					ports: [port2],
				}),
			)
			expect(await ack).toEqual({ type: 'glimpse:sandbox-ack', nonce: 'test' })
			const received = next()
			port1.postMessage({ type: 'glimpse:sandbox-boot', userCode: '' })
			expect(decodeCanvasMessage(await received)).toEqual({
				type: 'glimpse:error',
				requestId: null,
				code: 'render',
				message: 'x'.repeat(MAX_ERROR_LENGTH - 1) + '…',
			})
		} finally {
			port1.close()
			port2.close()
		}
	})

	it('accepts errors up to the wire limit and rejects oversized messages', () => {
		const error = { type: 'glimpse:error', requestId: null, message: 'x'.repeat(MAX_ERROR_LENGTH) }
		expect(decodeCanvasMessage(error)).toEqual(error)
		expect(decodeCanvasMessage({ ...error, message: error.message + 'xy' })).toBeNull()
	})

	it('decodes optional structured error codes on glimpse:error messages', () => {
		const preserved = {
			type: 'glimpse:error',
			message: 'Import failed',
			requestId: 'r1',
			code: 'preserved',
		}
		expect(decodeCanvasMessage(preserved)).toEqual(preserved)
		expect(
			decodeCanvasMessage({
				type: 'glimpse:error',
				message: 'Failed to load stylesheet',
				requestId: 'm0',
				code: 'stylesheet',
			}),
		).toEqual({
			type: 'glimpse:error',
			message: 'Failed to load stylesheet',
			requestId: 'm0',
			code: 'stylesheet',
		})
		expect(
			decodeCanvasMessage({
				type: 'glimpse:error',
				message: 'Component crashed',
				requestId: null,
				code: 'render',
			}),
		).toEqual({
			type: 'glimpse:error',
			message: 'Component crashed',
			requestId: null,
			code: 'render',
		})
	})
})

describe('decodeStep', () => {
	it('normalises fence steps and refuses unrunnable act mappings', () => {
		expect(decodeStep({ act: { ref: 'Save', action: 'press' } })).toEqual({
			act: { ref: 'Save', action: 'press', args: [] },
		})
		expect(decodeStep({ act: { dialog: { open: true } } })).toBeNull()
		expect(decodeStep({ type: { text: '' } })).toEqual({ type: { text: '' } })
	})

	it('limits drag steps to a target and two bounded percentage pairs', () => {
		const drag = { target: 'Plot', from: ['0%', '50%'], to: ['100%', '25.5%'] }
		expect(decodeStep({ drag })).toEqual({ drag })
		for (const invalid of [
			{ target: ' ' },
			{ target: 'x'.repeat(501) },
			{ steps: 10000 },
			{ from: [] },
			{ from: Array(2) },
			{ from: ['10%', '20%', '30%'] },
			{ to: [1, 2] },
			{ to: ['0%', '100.1%'] },
			{ to: ['-1%', '10%'] },
			{ to: ['NaN%', '10%'] },
			{ from: ['20px', '0%'] },
		])
			expect(decodeStep({ drag: { ...drag, ...invalid } })).toBeNull()
	})
})

describe('control schema', () => {
	const controls = toControlSpecs([
		{ name: 'label', type: 'string' },
		{ name: 'count', type: 'number' },
		{ name: 'size', type: 'select', options: ['sm', 'lg'] },
		{ name: 'constructor', type: 'string' },
		{ name: 'empty', type: 'select', options: [] },
	])

	it('keeps only satisfiable specs', () => {
		expect(controls.map(c => c.name)).toEqual(['label', 'count', 'size'])
		expect(decodeControlSpecs(JSON.parse(JSON.stringify(controls)))).toEqual(controls)
		expect(decodeControlSpecs([{ name: 'a', type: 'function' }])).toBeNull()
		expect(decodeControlSpecs([{ name: 'a', type: 'string', options: ['x'] }])).toBeNull()
	})

	it('accepts declared props of the right type and refuses everything else', () => {
		expect(checkProps(controls, { label: 'Hi', count: 2, size: 'lg' })).toBeNull()
		expect(checkProps(controls, { count: null })).toBeNull()
		expect(checkProps(controls, { onclick: 'alert(1)' })).toBe(
			'"onclick" is not a declared control',
		)
		expect(checkProps(controls, { count: '2' })).toBe('"count" must be number')
		expect(checkProps(controls, { size: 'xl' })).toBe('"size" must be "sm" | "lg"')
	})
})

describe('agent calls', () => {
	it('decodes correlated agent calls and results with plain, bounded JSON', () => {
		const call = {
			type: 'glimpse:agent-call',
			requestId: 'r1',
			tool: 'act',
			input: { steps: [{ ref: 'Save', action: 'press' }] },
		}
		expect(decodeHostMessage(call)).toEqual(call)
		const result = {
			type: 'glimpse:agent-result',
			requestId: 'r1',
			ok: true,
			result: [{ ref: 'c1' }],
			error: null,
			tainted: false,
		}
		expect(decodeCanvasMessage(result)).toEqual(result)
		const { tainted: _omitted, ...withoutTaint } = result
		expect(decodeCanvasMessage(withoutTaint)).toBeNull()
		expect(decodeHostMessage({ ...call, tool: 'eval' })).toBeNull()
		expect(decodeHostMessage({ ...call, requestId: undefined })).toBeNull()
		expect(decodeCanvasMessage({ ...result, result: { a: Number.NaN } })).toBeNull()
	})

	it('accepts only plain JSON and optionally omits undefined object fields', () => {
		let deep: unknown = 1
		for (let i = 0; i < 20; i++) deep = [deep]
		expect(decodeJson({ a: [1, 'x', null, true, { b: {} }] })).toEqual({
			a: [1, 'x', null, true, { b: {} }],
		})
		expect(decodeJson(deep)).toBeUndefined()
		expect(decodeJson(JSON.parse('{"__proto__": {"x": 1}}'))).toBeUndefined()
		expect(decodeJson(new Date())).toBeUndefined()
		expect(decodeJson(Number.POSITIVE_INFINITY)).toBeUndefined()
		expect(decodeJson({ label: undefined, checked: true })).toBeUndefined()
		expect(decodeJson({ label: undefined, checked: true }, { omitUndefined: true })).toEqual({
			checked: true,
		})
		expect(decodeJson({ fn: () => {} }, { omitUndefined: true })).toBeUndefined()
		expect(decodeJson({ sym: Symbol('x') }, { omitUndefined: true })).toBeUndefined()
		expect(decodeJson({ big: 1n }, { omitUndefined: true })).toBeUndefined()
		expect(decodeJson({ n: Number.NaN }, { omitUndefined: true })).toBeUndefined()
	})
})

describe('JSON budget', () => {
	it('charges shared references on every visit, so compact DAGs cannot explode traversal', () => {
		let dag: unknown = 'leaf'
		for (let i = 0; i < 16; i++) dag = [dag, dag]
		expect(decodeJson(dag)).toBeUndefined()
		expect(
			decodeHostMessage({ type: 'glimpse:agent-call', requestId: 'r', tool: 'act', input: dag }),
		).toBeNull()
	})

	it('caps total nodes and UTF-8 payload bytes, stopping property traversal once exceeded', () => {
		expect(decodeJson(Array.from({ length: MAX_JSON_NODES }, () => 0))).toBeUndefined()
		expect(decodeJson(Array.from({ length: MAX_JSON_NODES - 1 }, () => 0))).toHaveLength(
			MAX_JSON_NODES - 1,
		)
		expect(decodeJson('x'.repeat(MAX_JSON_PAYLOAD))).toBeUndefined()
		expect(decodeJson('€'.repeat(50_000))).toBeUndefined()
		expect(decodeJson({ ['k'.repeat(150)]: 'v'.repeat(1000) })).toBeDefined()

		let reads = 0
		const huge: Record<string, unknown> = {}
		for (let i = 0; i < MAX_JSON_NODES + 500; i++) {
			Object.defineProperty(huge, `k${i}`, {
				enumerable: true,
				get() {
					reads++
					return i
				},
			})
		}
		expect(decodeJson(huge)).toBeUndefined()
		expect(reads).toBeLessThan(MAX_JSON_NODES + 10)
	})
})

describe('one bounded control list', () => {
	it('derives defaults, choices, and schema from the same normalized capped list', () => {
		const options = Array.from({ length: 65 }, (_, i) => `opt-${i}`)
		const controls: { name: string; type: string; options?: string[]; default?: unknown }[] = [
			{ name: 'constructor', type: 'string', default: 'x' },
			{ name: 'empty', type: 'select', options: [] },
			{ name: 'extra', type: 'string' },
			{ name: 'choice', type: 'select', options, default: 'opt-64' },
			{ name: 'badDefault', type: 'number', default: 'not-a-number' },
			...Array.from({ length: 70 }, (_, i) => ({ name: `p${i}`, type: 'number', default: i })),
		]
		const bounded = boundControls(controls)
		expect(bounded).toHaveLength(MAX_PROPS)
		expect(bounded[0]?.name).toBe('extra')
		const choice = bounded.find(c => c.name === 'choice')
		expect(choice?.options).toHaveLength(MAX_PROPS)
		expect(choice?.options).not.toContain('opt-64')
		expect(choice).not.toHaveProperty('default')
		expect(bounded.find(c => c.name === 'badDefault')).not.toHaveProperty('default')
		const specs = toControlSpecs(controls)
		expect(specs.map(c => c.name)).toEqual(bounded.map(c => c.name))
		expect(specs.find(c => c.name === 'choice')?.options).toEqual(choice?.options)
		const defaults = Object.fromEntries(
			bounded.filter(c => 'default' in c).map(c => [c.name, c.default]),
		)
		const acknowledged = { ...defaults, extra: 'edited' }
		expect(checkProps(specs, { extra: 'edited' })).toBeNull()
		expect(Object.keys(acknowledged)).toHaveLength(MAX_PROPS - 2)
		expect(decodeProps(acknowledged)).not.toBeNull()
		expect(
			decodeCanvasMessage({
				type: 'glimpse:state',
				id: 'a',
				framework: 'react',
				props: acknowledged,
				requestId: 'r',
			}),
		).not.toBeNull()
	})

	it('decodes a11y host, canvas, and runtime config payloads strictly', () => {
		expect(decodeHostMessage({ type: 'glimpse:audit', requestId: 'a1' })).toEqual({
			type: 'glimpse:audit',
			requestId: 'a1',
		})
		expect(decodeHostMessage({ type: 'glimpse:highlight', target: ['#btn'] })).toEqual({
			type: 'glimpse:highlight',
			target: ['#btn'],
		})
		expect(decodeHostMessage({ type: 'glimpse:highlight', target: null })).toEqual({
			type: 'glimpse:highlight',
			target: null,
		})
		expect(decodeHostMessage({ type: 'glimpse:highlight', target: [''] })).toBeNull()

		const report = {
			available: true,
			violations: [
				{
					id: 'button-name',
					impact: 'critical' as const,
					help: 'Buttons must have discernible text',
					helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
					tags: ['wcag2a', 'wcag412'],
					nodes: [
						{
							target: ['button.icon'],
							html: '<button class="icon"></button>',
							summary: 'Element does not have inner text',
						},
					],
				},
			],
			incomplete: [],
			passes: 14,
			truncated: false,
			error: null,
		}
		expect(decodeA11yReport(report)).toEqual(report)
		expect(decodeCanvasMessage({ type: 'glimpse:audit-result', report, requestId: 'a1' })).toEqual({
			type: 'glimpse:audit-result',
			report,
			requestId: 'a1',
		})
		expect(decodeA11yReport({ ...report, passes: -1 })).toBeNull()
		const nullImpactReport = {
			...report,
			incomplete: [
				{
					id: 'color-contrast',
					impact: null,
					help: 'Needs review',
					helpUrl: 'https://example.com/contrast',
					tags: ['wcag2aa'],
					nodes: [{ target: ['#a'], html: '<a>x</a>', summary: 'Check contrast' }],
				},
			],
		}
		expect(decodeA11yReport(nullImpactReport)).toEqual(nullImpactReport)
		expect(
			decodeA11yRuntimeConfig({
				entry: 'a11y/glimpse-a11y-abc.js',
				tags: ['wcag2a', 'wcag2aa'],
				disabledRules: ['region'],
			}),
		).toEqual({
			entry: 'a11y/glimpse-a11y-abc.js',
			tags: ['wcag2a', 'wcag2aa'],
			disabledRules: ['region'],
		})
		expect(decodeA11yRuntimeConfig({ entry: '', tags: [], disabledRules: [] })).toBeNull()
	})
})

describe('glimpse:mount-ephemeral', () => {
	const validEphemeral = {
		type: 'glimpse:mount-ephemeral',
		id: 'docs-button--basic',
		framework: 'react',
		entryUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js',
		cssUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.css',
		controls: [{ name: 'label', type: 'string' }],
		props: { label: 'Updated' },
		requestId: 'e1',
	}

	it('decodes valid ephemeral mount messages with or without cssUrl', () => {
		expect(decodeHostMessage(validEphemeral)).toEqual(validEphemeral)
		expect(decodeHostMessage({ ...validEphemeral, cssUrl: null })).toEqual({
			...validEphemeral,
			cssUrl: null,
		})
	})

	it.each([
		['external entryUrl', { ...validEphemeral, entryUrl: 'https://evil.test/x.js' }],
		['path traversal entryUrl', { ...validEphemeral, entryUrl: '/__glimpse/ephemeral/../a.js' }],
		['short hex token', { ...validEphemeral, entryUrl: '/__glimpse/ephemeral/abc.js' }],
		[
			'wrong extension on cssUrl',
			{ ...validEphemeral, cssUrl: '/__glimpse/ephemeral/0123456789abcdef01234567.js' },
		],
		['invalid controls', { ...validEphemeral, controls: [{ name: 'a', type: 'function' }] }],
		['props failing control schema', { ...validEphemeral, props: { unknown: 'x' } }],
		['extra keys', { ...validEphemeral, extra: true }],
	])('rejects %s', (_name, message) => {
		expect(decodeHostMessage(message)).toBeNull()
	})
})

describe('glimpse:snapshot-html & glimpse:html-snapshot', () => {
	it('decodes valid snapshot requests and responses and rejects invalid fields', () => {
		expect(decodeHostMessage({ type: 'glimpse:snapshot-html', requestId: 's1' })).toEqual({
			type: 'glimpse:snapshot-html',
			requestId: 's1',
		})
		expect(decodeHostMessage({ type: 'glimpse:snapshot-html', extra: 1 })).toBeNull()

		const valid = {
			type: 'glimpse:html-snapshot',
			html: '<button>Press me</button>',
			css: 'button { color: blue; }',
			width: 120,
			height: 40,
			truncated: false,
			requestId: 's1',
		}
		expect(decodeCanvasMessage(valid)).toEqual(valid)
		expect(decodeCanvasMessage({ ...valid, width: -1 })).toBeNull()
		expect(decodeCanvasMessage({ ...valid, height: 12.5 })).toBeNull()
		expect(decodeCanvasMessage({ ...valid, truncated: 'no' })).toBeNull()
	})
})
