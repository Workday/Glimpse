// @vitest-environment happy-dom
/* oxlint-disable import/no-unassigned-import */
import '@ui-sdk/web/command'
import '@ui-sdk/web/dialog'
/* oxlint-enable import/no-unassigned-import */
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import {
	type ShellData,
	type ShellDoc,
	extractComponentNames,
	serializeShellData,
} from '../src/shell-data.js'
import { type App, createApp } from '../src/shell/app.js'
import { isShellData } from '../src/shell/page.js'
import { buildCommands } from '../src/shell/palette.js'
import {
	kinds,
	parsePaletteQuery,
	rankPaletteHistory,
	readPaletteHistory,
	recordPaletteVisit,
	scorePaletteQuery,
	searchCatalog,
	searchDocs,
	suggestDidYouMean,
	suggestPaletteFilters,
} from '../src/shell/palette-query.js'

function site(): ShellData {
	const doc: ShellDoc = {
		id: 'form',
		kind: 'component',
		title: 'Money, duration and dates',
		file: 'form.md',
		page: 'docs/form.html',
		description: 'Precise amounts',
		headings: [{ depth: 2, text: 'Localized expenses', id: 'expenses' }],
		package: '@acme/ui/form',
		meta: [],
		examples: ['expense', 'picker'],
		skill: null,
	}
	return {
		schema: 1,
		title: 'Test',
		docs: [
			doc,
			{
				...doc,
				id: 'button',
				page: 'docs/button.html',
				title: 'Button',
				package: '@acme/ui/button',
				description: null,
				headings: [],
				examples: [],
			},
		],
		examples: {
			expense: {
				id: 'expense',
				doc: 'form',
				title: 'Expense',
				primary: 'react',
				height: null,
				states: ['Disabled', 'Confirm cancel', 'Click: OK'].map(name => ({ name, steps: [] })),
				variants: [
					{
						framework: 'react',
						source: '<MoneyInput /><Button />',
						file: 'expense.tsx',
						controls: [],
						live: true,
					},
				],
			},
			picker: {
				id: 'picker',
				doc: 'form',
				title: 'Picker',
				primary: 'vue',
				height: null,
				states: [{ name: 'Liftoff', steps: [] }],
				variants: ['vue', 'wc'].map(framework => ({
					framework,
					source: '<date-picker />',
					file: 'picker.js',
					controls: [],
					live: true,
				})),
			},
		},
	}
}

function serializedSite(): ShellData {
	const full = site()
	for (const example of Object.values(full.examples)) {
		const components = extractComponentNames(example.variants.map(v => v.source))
		if (components.length > 0) example.components = components
	}
	const parsed: unknown = JSON.parse(serializeShellData(full))
	if (!isShellData(parsed)) throw new Error('Expected valid serialized ShellData')
	return parsed
}

let app: App | undefined
function mount(storage: Storage | null = localStorage, data = site()) {
	const root = document.createElement('div')
	document.body.append(root)
	app = createApp({
		mount: root,
		data,
		page: { doc: null, root: './', dataVersion: 'test' },
		storage,
	})
	return app.ctx
}
afterEach(() => {
	app?.dispose()
	app = undefined
	document.body.replaceChildren()
	localStorage.clear()
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe('palette query', () => {
	it('preserves token ranges, aliases, unknown fields and unfinished values', () => {
		const input = '🙂 "hotel stay" PaCkAge:form FRAMEWORK:WC foo:bar type: state:"Confirm can'
		const tokens = parsePaletteQuery(input)
		expect(tokens.map(t => [t.key, t.value, input.slice(t.start, t.end)])).toEqual([
			[undefined, '🙂', '🙂'],
			[undefined, 'hotel stay', '"hotel stay"'],
			['pkg', 'form', 'PaCkAge:form'],
			['fw', 'WC', 'FRAMEWORK:WC'],
			[undefined, 'foo:bar', 'foo:bar'],
			['type', '', 'type:'],
			['state', 'Confirm can', 'state:"Confirm can'],
		])
	})

	it('completes partial keywords and replaces full values at the caret, escaping state names', () => {
		const catalog = {
			types: kinds,
			states: ['Confirm cancel', 'Say "ok"'],
			packages: ['form', 'charts'],
			frameworks: ['vue', 'wc'],
		}
		const complete = (input: string, caret = input.length) =>
			suggestPaletteFilters(input, caret, catalog)
		expect(complete('money typ').map(s => s.text)).toEqual(['type:'])
		expect(complete('type:').map(s => s.text)).toEqual([
			'component',
			'example',
			'state',
			'skill',
			'agent',
			'workbench',
			'env',
		])
		expect(complete('package:or').map(s => s.text)).toEqual(['form'])
		expect(complete('framework:V').map(s => s.text)).toEqual(['vue'])
		expect(complete('state:"Con')).toEqual([
			{ start: 6, end: 10, label: 'Confirm cancel', text: '"Confirm cancel"' },
		])
		expect(complete('state:Say')).toEqual([
			{ start: 6, end: 9, label: 'Say "ok"', text: '"Say \\"ok\\""' },
		])
		expect(parsePaletteQuery('state:"Say \\"ok\\""')[0]?.value).toBe('Say "ok"')
		expect(complete('fw:wrong picker', 4)).toEqual([{ start: 3, end: 8, label: 'wc', text: 'wc' }])
		expect(complete('picker ')).toEqual([])
		expect(complete('type:example', 2)).toEqual([])
		expect(complete('p').map(s => s.text)).toEqual(['pkg:'])
		expect(complete('f').map(s => s.text)).toEqual(['fw:'])
		expect(complete('pa').map(s => s.text)).toEqual(['package:'])
	})

	it('combines free text and structured filters using only the matching variants and states', () => {
		const commands = buildCommands(mount())
		const find = (input: string) => {
			const tokens = parsePaletteQuery(input)
			return commands.filter(c => scorePaletteQuery(c, tokens)).map(c => c.value)
		}
		expect(find('money')).toEqual(expect.arrayContaining(['doc:form', 'example:expense']))
		expect(find('type:component localized "precise amounts"')).toEqual(['doc:form'])
		expect(find('type:example MoneyInput')).toEqual(['example:expense'])
		expect(find('type:example picker')).toEqual(['example:picker'])
		expect(find('kind:example picker')).toEqual(find('type:example picker'))
		expect(find('state:disabled')).toEqual(['example:expense', 'state:expense:Disabled'])
		expect(find('type:state state:"Confirm cancel"')).toEqual(['state:expense:Confirm cancel'])
		expect(find('PKG:form fw:vue')).toEqual(['doc:form', 'example:picker', 'state:picker:Liftoff'])
		expect(find('package:button')).toEqual(['doc:button'])
		expect(find('framework:wc type:example')).toEqual(['example:picker'])
		expect(find('fw:react state:liftoff')).toEqual([])
		expect(find('type:env')).toContain('theme')
		expect(find('type:workbench')).toEqual([
			'tab:environment',
			'tab:diff',
			'tab:webmcp',
			'workbench',
		])
		expect(find('type:')).toHaveLength(commands.length)
	})

	it('matches scoped aliases, folded tags and title transpositions on docs, examples and states', () => {
		const data = site()
		const [doc] = data.docs
		assert.isDefined(doc)
		Object.assign(doc, {
			group: 'Édit fields',
			category: 'Date & time',
			tags: ['Calendár'],
		})
		const commands = buildCommands(mount(localStorage, data))
		const matches = (input: string) =>
			commands.filter(c => scorePaletteQuery(c, parsePaletteQuery(input))).map(c => c.value)
		expect(matches('group:edit-fields category:date-time tag:calendar')).toEqual(
			matches('family:edit-fields cat:"Date & time"'),
		)
		expect(matches('family:edit-fields tag:calendar')).toEqual(
			expect.arrayContaining(['doc:form', 'example:picker', 'state:picker:Liftoff']),
		)
		expect(matches('type:component monez')).toEqual(['doc:form'])
		expect(matches('type:component butotn')).toEqual(['doc:button'])
		expect(matches('family:edit-fields tag:missing')).toEqual([])
	})

	it('ranks a document title above scraped example names and supports accent-folded subsequences', () => {
		const commands = buildCommands(mount())
		const scores = (text: string) =>
			Object.fromEntries(
				commands.map(command => [
					command.value,
					scorePaletteQuery(command, parsePaletteQuery(text)),
				]),
			)
		const matches = scores('button')
		expect(matches['doc:form']).toBeGreaterThan(0)
		expect(matches['doc:button']).toBeGreaterThan(Number(matches['doc:form']))
		expect(scores('btn')['doc:button']).toBeGreaterThan(0)
		expect(scores('mdate')['doc:form']).toBe(0)
		expect(scores('moneyduration')['doc:form']).toBeGreaterThan(0)
		expect(scores('búttön')['doc:button']).toBe(matches['doc:button'])
	})

	it('searches by pre-extracted component tags when variant source is omitted from serialized glimpse-data.json', () => {
		const serialized = serializedSite()
		for (const example of Object.values(serialized.examples)) {
			for (const variant of example.variants) expect(variant).not.toHaveProperty('source')
		}

		// Both command palette (via createApp) and direct searchCatalog/searchDocs (used by glimpse_list_components) match JSX & custom element tags
		const commands = buildCommands(mount(localStorage, serialized))
		const find = (input: string) => {
			const tokens = parsePaletteQuery(input)
			return commands.filter(c => scorePaletteQuery(c, tokens)).map(c => c.value)
		}
		expect(find('type:example MoneyInput')).toEqual(['example:expense'])
		expect(find('type:example date-picker')).toEqual(['example:picker'])
		expect(find('MoneyInput')).toEqual(expect.arrayContaining(['doc:form', 'example:expense']))

		const catalog = searchCatalog(serialized)
		const hits = searchDocs(catalog, parsePaletteQuery('MoneyInput'))
		expect(hits.map(h => h.doc.id)).toEqual(['form'])
		expect(hits[0]?.matches.map(m => m.example.id)).toEqual(['expense'])
	})
})

describe('palette history', () => {
	it('decays older visits and keeps only the 24 most recently used destinations', () => {
		const day = 86_400_000
		recordPaletteVisit(localStorage, 'doc:a', day)
		recordPaletteVisit(localStorage, 'doc:a', day)
		recordPaletteVisit(localStorage, 'example:b', 2 * day)
		recordPaletteVisit(localStorage, 'state:c:Done', 20 * day)
		recordPaletteVisit(localStorage, 'theme', 20 * day)
		expect(
			rankPaletteHistory(readPaletteHistory(localStorage), 20 * day).map(([key]) => key),
		).toEqual(['state:c:Done', 'doc:a', 'example:b'])
		for (let i = 0; i < 23; i++) recordPaletteVisit(localStorage, 'doc:' + i, 21 * day + i)
		const history = readPaletteHistory(localStorage)
		expect(Object.keys(history)).toHaveLength(24)
		expect(history['state:c:Done']).toEqual({ count: 1, lastUsed: 20 * day })
		expect(history['doc:a']).toBeUndefined()
	})

	it('ignores malformed records and unavailable storage', () => {
		const key = 'glimpse:palette:history:v1'
		localStorage.setItem(key, '{')
		expect(readPaletteHistory(localStorage)).toEqual({})
		localStorage.setItem(
			key,
			'{"doc:a":{"count":"1","lastUsed":1},"theme":{"count":3,"lastUsed":0},"__proto__":{},"example:b":null}',
		)
		expect(readPaletteHistory(localStorage)).toEqual({})
		const fail = (): never => {
			throw new Error(key)
		}
		const denied = { getItem: fail, setItem: fail }
		expect(readPaletteHistory(denied)).toEqual({})
		expect(() => recordPaletteVisit(denied, 'doc:a')).not.toThrow()
	})
})

function element(selector: string) {
	const el = document.querySelector<HTMLElement>(selector)
	if (!el) throw new Error('Missing ' + selector)
	return el
}

const settleCommands = () =>
	new Promise<void>(resolve => {
		queueMicrotask(resolve)
	})

const itemLabels = () =>
	[...document.querySelectorAll('.palette-item')].map(item => item.textContent)

async function openPalette() {
	await Promise.resolve()
	element('.dock ui-dialog-trigger button').click()
	await Promise.resolve()
	const input = document.querySelector<HTMLInputElement>('.palette-search input')
	const command = document.querySelector('ui-command')
	if (!input || !command) throw new Error('Missing command palette')
	const type = (value: string) => {
		input.value = value
		input.setSelectionRange(value.length, value.length)
		input.dispatchEvent(new Event('input', { bubbles: true }))
	}
	const press = (key: string) => {
		const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
		input.dispatchEvent(event)
		return event.defaultPrevented
	}
	return { input, command, type, press }
}

function chartCatalog() {
	const data = site()
	const [base] = data.docs
	assert(base)
	const add = (id: string, title: string, category: string, tags: string[] = []) =>
		data.docs.push({
			...base,
			id,
			title,
			category,
			tags,
			group: 'Charts',
			description: null,
			package: undefined,
			headings: [],
			examples: [],
		})
	add('gantt', 'Gantt chart', 'Trend', ['timeline'])
	add('candles', 'Candlestick chart', 'Trend')
	add('treemap', 'Treemap', 'Part-to-whole')
	add('histogram', 'Histogram', 'Distribution')
	return searchCatalog(data)
}
const suggest = (query: string) =>
	suggestDidYouMean(chartCatalog(), query).map(s => s.doc?.id ?? s.query)

describe('did you mean', () => {
	it.each([
		['several edits in a title', 'candelstik', ['candles']],
		['several edits in a tag', 'tmielnie', ['gantt']],
		['a mistyped filter', 'family:chartz', ['family:charts']],
		[
			'an unfinished filter beside a good one',
			'family:charts cat:distr',
			['family:charts cat:distribution'],
		],
		['a term nothing contains', 'histogram zzzz', ['histogram']],
		['terms that never meet', 'gantt treemap', ['treemap', 'gantt']],
		['a document path', 'charts/gantt-chrat', ['gantt', 'candles']],
		['nothing similar', 'zzzz', []],
	])('repairs %s', (_, query, expected) => {
		expect(searchDocs(chartCatalog(), parsePaletteQuery(query))).toEqual([])
		expect(suggest(query)).toEqual(expected)
	})

	it('only suggests queries with results, within the limit', () => {
		const index = chartCatalog()
		const found = suggestDidYouMean(index, 'family:chartz tremap ganttt', 2)
		expect(found).toHaveLength(2)
		for (const { query } of found)
			expect(searchDocs(index, parsePaletteQuery(query)).length).toBeGreaterThan(0)
	})
})

describe('palette controls', () => {
	it('opens the global palette from the rail and a focused sidebar search', async () => {
		mount()
		await settleCommands()
		element('[aria-label="Collapse navigation"]').click()
		const railSearch = element('.nav-rail [aria-label="Search commands"]')
		expect(railSearch.closest('ui-dialog-trigger')?.getAttribute('for')).toBe('glimpse-palette')
		expect(element('ui-dialog-content').getAttribute('initial-focus')).toBeNull()
		railSearch.click()
		await settleCommands()
		expect(element('ui-dialog-content').hidden).toBe(false)
		expect(document.activeElement).toBe(element('.palette-search input'))
		element('.palette-search input').dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
		)
		await settleCommands()
		expect(element('ui-dialog-content').hidden).toBe(true)

		// Touch taps focus the dialog surface rather than the input so mobile keyboards do not hijack scrolling
		for (const trigger of [railSearch, element('.dock [aria-label="Open command palette"]')]) {
			const down = new Event('touchstart', { bubbles: true, cancelable: true })
			Object.defineProperty(down, 'isTrusted', { value: true })
			trigger.dispatchEvent(down)
			const click = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
			Object.defineProperty(click, 'isTrusted', { value: true })
			trigger.dispatchEvent(click)
			await settleCommands()
			await new Promise<void>(resolve => {
				requestAnimationFrame(() => resolve())
			})
			expect(element('ui-dialog-content').hidden).toBe(false)
			expect(document.activeElement).toBe(element('ui-dialog-content'))
			element('ui-dialog-content').dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
			)
			await settleCommands()
			expect(element('ui-dialog-content').hidden).toBe(true)
		}

		element('[aria-label="Expand navigation"]').click()
		const filter = element('.nav-filter input')
		filter.focus()
		const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform)
		filter.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'k',
				code: 'KeyK',
				ctrlKey: !mac,
				metaKey: mac,
				bubbles: true,
				cancelable: true,
			}),
		)
		await settleCommands()
		expect(element('ui-dialog-content').hidden).toBe(false)
		expect(document.activeElement).toBe(element('.palette-search input'))
	})

	it('uses site completions, preserves surrounding terms and removes a filter', async () => {
		mount()
		const { input, type, press, command } = await openPalette()
		type('type:example')
		input.setSelectionRange(2, 2)
		expect(press('Tab')).toBe(false)
		type('')
		element('.palette-chip').click()
		expect(input.value).toBe('type:example ')
		type('expense state:Con')
		expect(element('#' + input.getAttribute('aria-describedby')).textContent).toContain(
			'Confirm cancel',
		)
		expect(press('Tab')).toBe(true)
		expect(input.value).toBe('expense state:"Confirm cancel" ')
		expect(command.query).toBe(input.value)
		element('.palette-chip[data-mode="active"]').click()
		expect(input.value).toBe('expense ')
		type('pkg:fo picker')
		input.setSelectionRange(6, 6)
		input.dispatchEvent(new Event('selectionchange'))
		element('.palette-chip[data-mode="suggestion"]').click()
		expect(input.value).toBe('pkg:form picker')
		expect(input.selectionStart).toBe(8)
	})

	it('navigates only matching commands, clears with Escape and records the Enter selection', async () => {
		const ctx = mount()
		const open = vi
			.spyOn(ctx, 'openExample')
			.mockResolvedValue({ example: 'picker', framework: null, navigating: true })
		const { command, type, press, input } = await openPalette()
		type('type:example')
		await Promise.resolve()
		expect(command.value).toBe('example:expense')
		press('ArrowDown')
		expect(command.value).toBe('example:picker')
		press('ArrowUp')
		expect(command.value).toBe('example:expense')
		press('Escape')
		expect(input.value).toBe('')
		expect(
			[...document.querySelectorAll('.palette-chip[data-mode="starter"]')].map(
				chip => chip.textContent,
			),
		).toEqual(['type:example', 'type:state', 'pkg:'])
		type('type:example fw:vue picker')
		await settleCommands()
		expect(command.value).toBe('example:picker')
		vi.useFakeTimers()
		press('Enter')
		await vi.advanceTimersByTimeAsync(0)
		expect(open).toHaveBeenCalledWith('picker')
		expect(readPaletteHistory(localStorage)['example:picker']?.count).toBe(1)
	})

	it('selects the best matching document on Enter without saving history when storage is disabled', async () => {
		mount(null)
		const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
		const { type, command, press } = await openPalette()
		type('button')
		await settleCommands()
		expect(command.value).toBe('doc:button')
		expect(element('.palette-item').getAttribute('value')).toBe('doc:button')
		vi.useFakeTimers()
		press('Enter')
		await vi.advanceTimersByTimeAsync(0)
		expect(assign).toHaveBeenCalledWith('./docs/button.html')
		expect(readPaletteHistory(localStorage)).toEqual({})
	})

	it('promotes known destinations without duplicates and restores their normal groups when searching', async () => {
		recordPaletteVisit(localStorage, 'doc:removed')
		recordPaletteVisit(localStorage, 'example:picker')
		mount()
		const { type, press, command } = await openPalette()
		await settleCommands()
		expect(command.value).toBe('example:picker')
		expect(element('.palette-group').textContent).toBe('Recent & Frequent')
		expect(element('.palette-visits').getAttribute('aria-label')).toBe('1 visit')
		expect(element('.palette-item').getAttribute('value')).toBe('example:picker')
		expect(document.querySelectorAll('.palette-item[value="example:picker"]')).toHaveLength(1)
		type('type:example picker')
		await settleCommands()
		expect(command.value).toBe('example:picker')
		expect(
			element('.palette-item[value="example:picker"]').parentElement?.querySelector(
				'.palette-group',
			)?.textContent,
		).toBe('Examples')
		type('zzzz')
		await Promise.resolve()
		expect(command.value).toBeNull()
		press('Escape')
		await settleCommands()
		expect(command.value).toBe('example:picker')
		expect(element('.palette-group').textContent).toBe('Recent & Frequent')
		expect(element('.palette-visits').getAttribute('aria-label')).toBe('1 visit')
	})

	it('recovers from a query without matches and reopens the normal list', async () => {
		mount()
		const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
		const { type, press, command, input } = await openPalette()
		type('pkg:from')
		await settleCommands()
		expect(element('.palette-group').textContent).toBe('Did you mean')
		expect(itemLabels()).toEqual(['pkg:form'])
		press('Enter')
		await settleCommands()
		expect(element('ui-dialog-content').hidden).toBe(false)
		expect(input.value).toBe('pkg:form')
		expect(command.value).toBe('doc:form')
		expect(document.querySelector('.palette-item[value^="suggest:"]')).toBeNull()
		type('moneey durtaoin')
		await settleCommands()
		expect(itemLabels()).toEqual(['Money, duration and dates'])
		vi.useFakeTimers()
		press('Enter')
		await vi.advanceTimersByTimeAsync(0)
		expect(assign).toHaveBeenCalledWith('./docs/form.html')
	})

	it('combines family and package starter chips and exposes type:agent for Use with agents actions', async () => {
		const data = site()
		data.docs = [
			...data.docs,
			{
				id: 'charts-bar',
				kind: 'component',
				title: 'Bar Chart',
				description: 'Compare categories.',
				file: 'docs/charts/Bar.glimpse.md',
				page: 'docs/charts-bar.html',
				group: 'Charts',
				package: '@acme/charts',
				headings: [],
				meta: [],
				examples: [],
				skill: null,
			},
			{
				id: 'charts-line',
				kind: 'component',
				title: 'Line Chart',
				description: 'Track trends.',
				file: 'docs/charts/Line.glimpse.md',
				page: 'docs/charts-line.html',
				group: 'Charts',
				package: '@acme/charts',
				headings: [],
				meta: [],
				examples: [],
				skill: null,
			},
			{
				id: 'animation',
				kind: 'component',
				title: 'Animation',
				description: 'Motion helpers.',
				file: 'docs/Animation.glimpse.md',
				page: 'docs/animation.html',
				package: '@acme/animation',
				headings: [],
				meta: [],
				examples: [],
				skill: null,
			},
		]
		const root = document.createElement('div')
		document.body.append(root)
		app = createApp({
			mount: root,
			data,
			page: { doc: 'form', root: './', dataVersion: 'test' },
			storage: null,
		})
		const { input, type } = await openPalette()
		const starters = [...document.querySelectorAll('.palette-chip[data-mode="starter"]')].map(
			chip => chip.textContent,
		)
		expect(starters[0]).toBe('type:example')
		expect(starters[1]).toBe('type:agent')
		expect(starters).toContain('family:')
		expect(starters).not.toContain('pkg:')

		const agentChip = [...document.querySelectorAll<HTMLButtonElement>('.palette-chip')].find(
			chip => chip.textContent === 'type:agent',
		)
		agentChip?.click()
		expect(input.value).toBe('type:agent ')
		await settleCommands()
		const agentValues = [...document.querySelectorAll('.palette-item')].map(el =>
			el.getAttribute('value'),
		)
		expect(agentValues.length).toBeGreaterThan(0)
		expect(agentValues.every(v => v?.startsWith('agent:'))).toBe(true)

		type('family:animation')
		await settleCommands()
		expect(
			[...document.querySelectorAll('.palette-item')].map(el => el.getAttribute('value')),
		).toEqual(['doc:animation'])
	})
})
