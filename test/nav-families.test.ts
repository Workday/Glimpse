// @vitest-environment happy-dom
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { navCatalog, outlineSections } from '../src/nav-groups.js'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import type { ShellData } from '../src/shell-data.js'
import { type App, createApp } from '../src/shell/app.js'
import { isShellData } from '../src/shell/page.js'
import { loadPreferences } from '../src/shell/store.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

const FILLER = ['Anchor', 'Badge', 'Crane', 'Dial', 'Easel', 'Flag', 'Globe']

let site: string
let data: ShellData
let app: App | undefined

beforeAll(async () => {
	const root = await createProject({
		...BUTTON_PROJECT,
		'docs/button.glimpse.md':
			'---\ntitle: Rich Input\none: a\ntwo: b\nthree: c\nfour: d\nfive: e\nsix: f\nPkg: ui/form\ncategory: Rich text\ntags: [people, search]\n---\n\n```glimpse\nsrc: ./examples/Basic\ntitle: People search\nstates:\n  Mention someone:\n    - click: button\n```\n',
		'docs/charts.glimpse.md': '---\ntitle: Charts\npackage: ui/charts\n---\n',
		'docs/controls.glimpse.md':
			'---\ntitle: Controls\npackage: ui/form\nGroup: "UI & tools"\n---\n',
		'docs/editors.glimpse.md': '---\ntitle: Editors\ncategory: Authoring\npackage: ui/form\n---\n',
		'docs/form.glimpse.md':
			'---\ntitle: Form\npackage: ui/form\n---\n\n## Validation\n\nCheck **input** before saving.\n\n### Constraints\n',
		'docs/tools.glimpse.md': '---\ntitle: Tools\ngroup: "UI & tools"\n---\n',
		...Object.fromEntries(
			FILLER.map(name => [
				`docs/${name.toLowerCase()}.glimpse.md`,
				`---\ntitle: ${name}\npackage: ui/${name.toLowerCase()}\n---\n`,
			]),
		),
		'glimpse.config.mjs': 'export default { skills: true }',
		'skills/people-search/SKILL.md':
			'---\nname: people-search\ndescription: Find people.\n---\n\n# People search\n\n## Usage\n\nFind people by name.\n',
	})
	const { outDir } = await build(await loadConfig({ root }))
	site = outDir
	const json: unknown = JSON.parse(await readFile(path.join(site, 'glimpse-data.json'), 'utf8'))
	if (!isShellData(json)) throw new Error('Invalid shell data')
	data = json
})

afterEach(() => {
	app?.dispose()
	app = undefined
	document.body.replaceChildren()
	localStorage.clear()
	sessionStorage.clear()
	vi.restoreAllMocks()
})

function find(selector: string) {
	const node = document.querySelector<HTMLElement>(selector)
	if (!node) throw new Error(`Missing ${selector}`)
	return node
}

async function page(id: string, catalogue = data) {
	app?.dispose()
	const html = await readFile(path.join(site, 'docs', `${id}.html`), 'utf8')
	document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
	return () => {
		app = createApp({
			mount: find('#glimpse-app'),
			data: catalogue,
			page: { doc: id, root: '../', dataVersion: 'test' },
			storage: localStorage,
			fetchJson: () => Promise.resolve(null),
			fetchText: () => readFile(path.join(site, 'docs', `${id}.md`), 'utf8'),
		})
	}
}

const press = (...keys: string[]) => {
	for (const key of keys)
		document.activeElement?.dispatchEvent(
			new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
		)
}
const row = (at: string) => find(`.nav-tree [data-path="${at}"]`)
const paths = () =>
	[...document.querySelectorAll<HTMLElement>('.nav-tree [role="treeitem"]')]
		.filter(item => !item.closest('[hidden]'))
		.map(item => item.dataset['path'])
const focused = () =>
	document.activeElement instanceof HTMLElement ? document.activeElement.dataset['path'] : undefined
const describeNav = () =>
	[...document.querySelectorAll<HTMLElement>('.nav-tree [role], .nav-rail [data-path]')]
		.filter(element => !element.closest('[hidden]'))
		.map(element => [
			...[
				'role',
				'class',
				'data-path',
				'href',
				'aria-level',
				'aria-owns',
				'id',
				'style',
				'title',
				'data-mark',
				'data-count',
			].map(name => element.getAttribute(name)),
			element.getAttribute('aria-current'),
			element.textContent,
		])
const openGroups = () =>
	[...document.querySelectorAll<HTMLElement>('.nav-tree [aria-expanded="true"]')].map(
		group => group.dataset['path'],
	)
const chord = (key: string, code: string) =>
	document.body.dispatchEvent(
		new KeyboardEvent('keydown', { key, code, altKey: true, bubbles: true }),
	)
const pressIn = (element: HTMLElement, ...keys: string[]) => {
	element.focus()
	press(...keys)
}
const filterInput = () => {
	const input = find('.nav-filter input')
	if (!(input instanceof HTMLInputElement)) throw new Error('Missing filter input')
	return input
}
const STANDALONE = ['charts', ...FILLER.map(name => name.toLowerCase())].toSorted()
const ROOTS = ['home', 'form', 'ui-tools', ...STANDALONE, 'skills']

const savedSlots = () => Object.keys(loadPreferences(localStorage, 'light').navPins ?? {})
const labels = (selector: string) =>
	[...document.querySelectorAll(selector)].map(el => el.firstChild?.textContent)
const filter = (value: string) => {
	const input = filterInput()
	input.value = value
	input.dispatchEvent(new Event('input', { bubbles: true }))
}

const checkFormNavigation = () => {
	expect(paths()).toEqual([
		'home',
		'form',
		'form/overview',
		'form/editors',
		'form/rich-input',
		'ui-tools',
		...STANDALONE,
		'skills',
	])
	expect(row('form').getAttribute('aria-expanded')).toBe('true')
	expect(row('form/editors').getAttribute('aria-level')).toBe('2')
	expect(row('skills').getAttribute('aria-expanded')).toBe('false')
	expect(find('[aria-label="Previous doc"]').getAttribute('href')).toBe('../index.html')
	expect(find('[aria-label="Next doc"]').getAttribute('href')).toBe('../docs/docs-editors.html')
	expect(find('.breadcrumb').textContent).toContain('(1/15)')
	expect(find('.doc-aside > nav.doc-toc').getAttribute('aria-label')).toBe('On this page')
	expect([...find('.doc-aside').children]).toEqual([find('.doc-toc'), find('.agent-rail')])
	expect(labels('.doc-toc .toc-text')).toEqual(['Validation', 'Constraints'])
	expect(find('.nav-doc[aria-current]').getAttribute('aria-label')).toBe('Form — Overview')
	expect(document.querySelector('.nav [data-section]')).toBeNull()
	expect(
		[...document.querySelectorAll('.doc-toc a')].map(link => [
			link.querySelector('.toc-text')?.textContent,
			link.getAttribute('href'),
			link.getAttribute('data-depth'),
		]),
	).toEqual([
		['Validation', '#validation', '2'],
		['Constraints', '#constraints', '3'],
	])
}

it('keeps SSR and hydrated family order, overview, active page and outline in sync', async () => {
	const hydrate = await page('docs-form')
	checkFormNavigation()
	const server = describeNav()
	hydrate()
	checkFormNavigation()
	expect(describeNav()).toEqual(server)
})

it('roves through a single tab stop without navigating until Enter', async () => {
	const hydrate = await page('docs-form')
	hydrate()
	const first = find('.doc-toc [href="#validation"]')
	const last = find('.doc-toc [href="#constraints"]')
	first.focus()
	press('ArrowDown')
	expect(document.activeElement).toBe(last)
	expect([first.tabIndex, last.tabIndex]).toEqual([-1, 0])
	expect(first.getAttribute('aria-current')).toBe('location')
	press('ArrowUp')
	expect(document.activeElement).toBe(first)
	press('End')
	expect(document.activeElement).toBe(last)
	press('Home')
	expect(document.activeElement).toBe(first)
	press('End')
	press('Enter')
	expect(last.getAttribute('aria-current')).toBe('location')
	expect(find('.toc-count').textContent).toBe('01 / 01')
	expect(find('.toc-sub').textContent).toBe('Constraints')
	history.replaceState(null, '', location.pathname)
})

it('renders example-only outlines and reads package aliases beyond the six display fields', async () => {
	const hydrate = await page('docs-button')
	const markdown = await readFile(path.join(site, 'docs', 'docs-button.md'), 'utf8')
	expect(markdown).toContain('- Package: `ui/form`')
	expect(markdown).not.toContain('- Pkg:')
	const expected = ['People search']
	const check = () => {
		expect(labels('.doc-toc .toc-text')).toEqual(expected)
		expect(find('.doc-toc [data-agent] .toc-num').textContent).toBe('01')
		expect(find('.doc-toc [data-agent]').getAttribute('href')).toBe('#docs-button--people-search')
	}
	check()
	expect(find('.agent-rail .agent-btn').textContent).toBe('Copy for agent')
	hydrate()
	check()
	expect(app?.ctx.agentActions()).toContainEqual(
		expect.objectContaining({ label: 'Copy package name (ui/form)' }),
	)
})

it('retains explicit single-document families without exposing a group pill', async () => {
	const hydrate = await page('docs-controls', {
		...data,
		docs: data.docs.filter(doc => doc.id !== 'docs-tools'),
	})
	expect(labels('.meta-strip dt')).toEqual(['package', 'source'])
	hydrate()
	expect(labels('.meta-strip dt')).toEqual(['package', 'source'])
	expect(find('.nav-doc').firstChild?.textContent).toBe('Controls')
})

it('filters in place, keeps groups around matches and opens the best match on Enter', async () => {
	const hydrate = await page('docs-charts')
	hydrate()
	const clicks: (string | undefined)[] = []
	find('.nav-tree').addEventListener('click', event => {
		event.preventDefault()
		clicks.push(find('.nav-tree [data-cursor]').dataset['path'])
	})
	filterInput().focus()
	press('Enter')
	expect(clicks).toEqual([])
	filter('people')
	expect(paths()).toEqual([
		'form',
		'form/rich-input',
		'form/rich-input#docs-button--people-search',
		'skills',
		'skills/people-search',
	])
	expect(row('form').textContent).toBe('Form1/3')
	expect(find('.nav-example').getAttribute('href')).toBe(
		'../docs/docs-button.html#docs-button--people-search',
	)
	press('Enter')
	expect(clicks).toEqual(['skills/people-search'])
	const toggle = find('[data-path="form/rich-input"] .nav-toggle')
	const toggleEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
	toggle.dispatchEvent(toggleEvent)
	expect(toggleEvent.defaultPrevented).toBe(true)
	expect(clicks).toEqual(['skills/people-search'])
	expect(row('form/rich-input').getAttribute('aria-expanded')).toBe('false')
	toggle.click()
	expect(row('form/rich-input').getAttribute('aria-expanded')).toBe('true')
	filter('Mention someone')
	expect(paths()).toEqual(['form', 'form/rich-input', 'form/rich-input#docs-button--people-search'])
	expect(find('.nav-example').getAttribute('href')).toBe(
		'../docs/docs-button.html?state=Mention%20someone#docs-button--people-search',
	)
	filter('family:form cat:rich-text')
	expect(filterInput().value).toBe('family:form cat:rich-text')
	expect(paths()).toEqual(['form', 'form/rich-input'])
	filter('family:form')
	press('Enter')
	expect(clicks.at(-1)).toBe('form/overview')
	filter('family:skills')
	press('Enter')
	expect(clicks.at(-1)).toBe('skills/overview')
	filter('kind:skill')
	expect(labels('.nav-doc')).toEqual(['Overview', 'People search'])
})

it('moves one cursor between the filter and the tree and unwinds one step per Escape', async () => {
	const hydrate = await page('docs-editors')
	hydrate()
	const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
	press('/')
	expect(document.activeElement).toBe(filterInput())
	press('ArrowDown')
	expect(focused()).toBe('form/editors')
	press('ArrowDown', 'ArrowDown')
	expect(focused()).toBe('ui-tools')
	press('ArrowRight')
	expect(paths()).toContain('ui-tools/tools')
	press('ArrowRight')
	expect(focused()).toBe('ui-tools/controls')
	press('ArrowLeft')
	expect(focused()).toBe('ui-tools')
	press('ArrowLeft')
	expect(paths()).not.toContain('ui-tools/controls')
	press('PageDown')
	expect(focused()).toBe('skills')
	press('PageUp', 'PageUp')
	expect(focused()).toBe('form')
	press('PageDown')
	expect(focused()).toBe('ui-tools')
	expect(document.querySelectorAll('.nav-tree [tabindex="0"]')).toHaveLength(1)
	press('*')
	expect(openGroups()).toEqual(['form', 'ui-tools', 'skills'])
	press('Home', 'ArrowUp')
	expect(document.activeElement).toBe(filterInput())
	press('ArrowDown')
	expect(focused()).toBe('home')

	press('e')
	expect(document.activeElement).toBe(filterInput())
	expect(filterInput().value).toBe('e')
	filter('editors')
	press('ArrowLeft')
	expect(row('form').getAttribute('aria-expanded')).toBe('true')
	press('ArrowDown', 'Backspace')
	expect(document.activeElement).toBe(filterInput())
	expect(filterInput().value).toBe('editor')

	press('Escape')
	expect(filterInput().value).toBe('')
	expect(find('.nav-row[data-cursor]').dataset['path']).toBe('form/editors')
	press('Escape')
	expect(find('.nav-row[data-cursor]').dataset['path']).toBe('form')
	expect(row('form').getAttribute('aria-expanded')).toBe('false')
	expect(row('skills').getAttribute('aria-expanded')).toBe('true')
	press('Escape')
	expect(document.querySelector('.nav-tree [aria-expanded="true"]')).toBeNull()
	expect(document.activeElement).toBe(filterInput())
	press('Escape')
	expect(document.activeElement).toBe(find('.stage'))
	press('.')
	expect(focused()).toBe('form/editors')
	expect(assign).not.toHaveBeenCalled()
})

it('keeps pins as the first group of the tree across reloads and hands focus on after an unpin', async () => {
	const hydrate = await page('docs-charts')
	hydrate()
	expect(document.querySelector('.nav-pins')).toBeNull()
	expect(find('.nav-rail [data-rail-pins]').hidden).toBe(true)
	find('.doc-header .nav-pin').click()
	expect(savedSlots()).toEqual(['1'])
	app?.ctx.store.set({
		navPins: {
			...app.ctx.store.get().navPins,
			3: { kind: 'family', target: 'form', label: 'Form' },
		},
	})
	const pinned = ['pinned', 'pinned/1', 'pinned/3']
	expect(paths()).toEqual([...pinned, ...ROOTS])
	const reload = await page('docs-charts')
	for (const script of document.querySelectorAll('aside.nav script'))
		runInNewContext(script.textContent, { localStorage, document, navigator })
	expect(find('.nav-rail [data-rail-pins]').hidden).toBe(false)
	expect(paths()).toEqual([...pinned, ...ROOTS])
	const restored = find('.nav-pins').textContent
	reload()
	expect(paths()).toEqual([...pinned, ...ROOTS])
	expect(find('.nav-pins').textContent.replace(/[\u2066\u2069]/g, '')).toBe(restored)
	expect(row('pinned/1').getAttribute('aria-keyshortcuts')).toBe('Alt+1')
	expect(
		row('pinned/1').querySelector('.nav-unpin .key-hint[data-keys="alt"]')?.textContent,
	).toContain('Alt+1')

	press('/', 'ArrowDown', 'Home')
	expect(focused()).toBe('pinned')
	press('ArrowDown', 'ArrowDown', 'ArrowDown')
	expect(focused()).toBe('home')
	press('ArrowUp', 'Enter')
	expect(focused()).toBe('form')
	expect(row('form').getAttribute('aria-expanded')).toBe('true')
	find('[data-unpin="1"]').focus()
	find('[data-unpin="1"]').click()
	expect(focused()).toBe('pinned/3')
	find('[data-unpin="3"]').focus()
	find('[data-unpin="3"]').click()
	expect(focused()).toBe('home')
	expect(document.querySelector('.nav-pins')).toBeNull()
})

it('peeks into the same tree from the collapsed spine without navigating', async () => {
	const hydrate = await page('docs-charts')
	hydrate()
	const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
	expect(
		[...document.querySelectorAll<HTMLElement>('.nav-rail [data-mark]')].map(
			mark => mark.dataset['mark'],
		),
	).toEqual([
		'Fo',
		'UT',
		...STANDALONE.map(name => name.charAt(0).toUpperCase() + name.charAt(1)),
		'Sk',
	])
	press('\\')
	expect(find('.app').dataset['nav']).toBe('rail')
	const button = find('.rail-item[data-path="form"]')
	button.click()
	expect(find('.app').dataset['nav']).toBe('rail')
	expect(find('.nav-panel[data-popover]')).toBeTruthy()
	expect(focused()).toBe('form')
	expect(paths()).toContain('form/editors')
	press('Escape')
	expect(paths()).not.toContain('form/editors')
	expect(find('.nav-panel[data-popover]')).toBeTruthy()
	press('Escape')
	expect(document.querySelector('[data-popover]')).toBeNull()
	expect(document.activeElement).toBe(button)
	button.click()
	find('.stage').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
	expect(document.querySelector('[data-popover]')).toBeNull()
	expect(assign).not.toHaveBeenCalled()

	find('.doc-header .nav-pin').click()
	find('.rail-item[data-rail-pins]').click()
	expect(focused()).toBe('pinned')
	const link = find('.nav-home')
	link.addEventListener('click', e => e.preventDefault())
	link.click()
	expect(document.querySelector('[data-popover]')).toBeNull()
	expect(find('.app').dataset['nav']).toBe('rail')
	press('\\')
	expect(find('.app').dataset['nav']).toBe('open')
})

it('offers selectable corrections when a filter matches nothing', async () => {
	const hydrate = await page('docs-charts')
	hydrate()
	press('/')
	filter('family:fromm')
	expect(find('.nav-empty').textContent).toContain('family:fromm')
	expect(labels('.nav-suggestion')).toEqual(['family:form'])
	press('Enter')
	expect(filterInput().value).toBe('family:form')
	expect(paths()).toContain('form/editors')
	expect(find('.nav-empty').hidden).toBe(true)
	filter('edtiros')
	press('ArrowDown')
	expect(document.activeElement?.getAttribute('href')).toBe('../docs/docs-editors.html')
	filter('qqqqqqq')
	expect(find('.nav-tree').hidden).toBe(true)
})

it('walks the whole catalog, keeps focus in the tree and leaves fields and the workbench alone', async () => {
	const hydrate = await page('docs-button')
	hydrate()
	const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
	press(']')
	expect(assign).toHaveBeenLastCalledWith('../docs/docs-controls.html')
	press('[')
	expect(assign).toHaveBeenLastCalledWith('../docs/docs-editors.html')
	chord('‘', 'BracketRight')
	expect(assign).toHaveBeenLastCalledWith('../docs/docs-controls.html')
	chord('“', 'BracketLeft')
	expect(assign).toHaveBeenLastCalledWith('../docs/docs-editors.html')
	chord('π', 'KeyP')
	expect(savedSlots()).toEqual(['1'])
	expect(find('.doc-header .nav-pin .key-hint').textContent).toContain('P')
	chord('π', 'KeyP')
	expect(savedSlots()).toEqual([])

	assign.mockClear()
	const keys = ['[', ']', '.', '\\', '/']
	filterInput().focus()
	press(...keys, '*')
	expect(document.activeElement).toBe(filterInput())
	app?.ctx.openDrawer('controls')
	const tab = find('.drawer button')
	tab.focus()
	press(...keys)
	expect(document.activeElement).toBe(tab)
	app?.ctx.closeDrawer()
	app?.ctx.store.set({ singleKeys: false })
	find('.stage').focus()
	press(...keys)
	expect(document.activeElement).toBe(find('.stage'))
	row('form/editors').focus()
	press('e', '*')
	expect(focused()).toBe('form/editors')
	expect(find('.app').dataset['nav']).toBe('open')
	expect(assign).not.toHaveBeenCalled()

	press('ArrowDown')
	window.dispatchEvent(new Event('pagehide'))
	const next = await page('docs-editors')
	next()
	expect(focused()).toBe('form/editors')

	app?.ctx.store.set({ singleKeys: true })
	press('\\')
	expect(find('.app').dataset['nav']).toBe('rail')
	const formRail = find('.nav-rail [data-path="form"]')
	formRail.focus()
	pressIn(formRail, 'ArrowRight')
	expect(find('.nav-panel').hasAttribute('data-popover')).toBe(true)
	pressIn(row('form/editors'), 'Enter')
	expect(find('.nav-panel').hasAttribute('data-popover')).toBe(false)
	expect(document.activeElement).toBe(formRail)
	pressIn(formRail, 'ArrowRight')
	window.dispatchEvent(new Event('pagehide'))
	const collapsed = await page('docs-form')
	collapsed()
	expect(find('.app').dataset['nav']).toBe('rail')
	expect(document.activeElement).toBe(find('.nav-rail [data-path="form"]'))
})

it('reveals breadcrumb groups in the tree and opens docs by path or section title', async () => {
	const hydrate = await page('docs-editors')
	hydrate()
	const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
	find('.breadcrumb button').click()
	expect(focused()).toBe('home')
	expect(paths()).toEqual(ROOTS)
	find('.breadcrumb button:nth-of-type(2)').click()
	expect(focused()).toBe('form')
	expect(paths()).toContain('form/editors')
	expect(await app?.ctx.callTool('glimpse_open_doc', { doc: 'form/editors' })).toMatchObject({
		ok: true,
		result: { doc: 'docs-editors', navigating: false },
	})
	expect(assign).not.toHaveBeenCalled()
	expect(
		await app?.ctx.callTool('glimpse_open_doc', { doc: 'form/overview', section: 'VALIDATION' }),
	).toMatchObject({ ok: true, result: { doc: 'docs-form', navigating: true } })
	expect(assign).toHaveBeenLastCalledWith('../docs/docs-form.html#validation')
})

const item = (id: string, pkg: string, category?: string) => ({
	id,
	title: id,
	kind: 'component' as const,
	package: pkg,
	category,
})

it('disambiguates package leaves, reserves home and keeps uncategorized docs last', () => {
	const docs = [
		item('A', 'x/café'),
		item('B', 'x/café', 'KPI & Status'),
		item('C', 'y/cafe'),
		item('D', 'y/cafe'),
		{ ...item('E', 'home'), group: 'Home' },
	]
	const { families } = navCatalog(docs)
	expect(families.map(f => f.familySlug)).toEqual(['cafe', 'cafe-2', 'home'])
	expect(families.map(f => f.chord)).toEqual(['c', 'a', 'o'])
	expect(families[0]?.categories.map(c => c.categorySlug)).toEqual(['kpi-status', 'uncategorized'])
})

const many = (count: number, pkg: string, categories: string[] = []) =>
	Array.from({ length: count }, (_, i) =>
		item(`${pkg} ${i}`, 'x/' + pkg, categories[i % categories.length]),
	)

it('scales nesting with catalog size and keeps paths unique', () => {
	const small = navCatalog([...many(11, 'grid'), item('Grid', 'y/solo')]).tree
	expect(small.flat).toBe(true)
	expect(small.roots.every(node => node.children.length === 0)).toBe(true)
	expect(small.roots.at(-1)?.path).toBe('grid-2')

	const split = ['Even', 'Odd']
	const medium = navCatalog([...many(13, 'big', split), ...many(12, 'small', split)]).tree
	expect(medium.flat).toBe(false)
	expect(medium.accordion).toBe(false)
	expect(medium.roots.map(node => node.children.map(child => child.kind)[0])).toEqual([
		undefined,
		'category',
		'doc',
	])
	expect(medium.byDoc.get('big 3')?.path).toBe('big/odd/big-3')
	expect(medium.byDoc.get('small 3')?.path).toBe('small/small-3')

	const twins = navCatalog([
		...many(12, 'kit'),
		{ ...item('t1', 'x/kit'), title: 'Same' },
		{ ...item('t2', 'x/kit'), title: 'Same' },
	]).tree
	expect(twins.byDoc.get('t2')?.path).toBe('kit/same-2')
	expect(twins.roots.map(node => node.path)).toEqual(['home', 'kit'])
	expect(navCatalog(many(120, 'huge')).tree.accordion).toBe(false)
	expect(navCatalog(many(121, 'huge')).tree.accordion).toBe(true)
})

it('folds sibling families when a large catalog opens one', async () => {
	const hydrate = await page('docs-charts', {
		...data,
		docs: [
			...data.docs,
			...[0, 1, 2].flatMap(group =>
				data.docs
					.flatMap(doc => [doc, doc, doc])
					.map((doc, i) => ({
						...doc,
						id: `extra-${group}-${i}`,
						kind: 'component' as const,
						title: `Extra ${i}`,
						group: 'Group ' + group,
						examples: [],
					})),
			),
		],
	})
	hydrate()
	expect(find('.nav').dataset['density']).toBe('compact')
	row('form').click()
	pressIn(row('group-1'), 'ArrowRight')
	expect(openGroups()).toEqual(['group-1'])
	press('*')
	expect(openGroups()).toEqual(['form', 'ui-tools', 'group-0', 'group-1', 'group-2', 'skills'])
})

it('defaults to skills and omits the switcher for one kind', async () => {
	const hydrate = await page('skill-people-search')
	expect(find('.doc-toc a').getAttribute('href')).toBe('#usage')
	expect(row('skills/people-search').getAttribute('aria-current')).toBe('page')
	hydrate()
	expect(find('.doc-toc + .skill-rail')).toBe(find('.skill-rail'))
	expect(find('.doc-toc a').getAttribute('href')).toBe('#usage')
	expect(row('skills/people-search').getAttribute('aria-current')).toBe('page')
	filter('charts')
	expect(labels('.nav-doc')).toEqual(['Charts'])
	filter('')
	expect(row('skills/people-search').getAttribute('aria-current')).toBe('page')
	const single = await page('docs-charts', {
		...data,
		docs: data.docs.filter(doc => doc.kind === 'component'),
	})
	expect(document.querySelector('.doc-toc')).toBeNull()
	single()
	expect(document.querySelector('.doc-toc, .doc-outline-inline')).toBeNull()
	expect(document.querySelector('.nav-kinds')).toBeNull()
})

it('promotes h3-only docs so each heading becomes a numbered top-level section', () => {
	const sections = outlineSections([
		{ id: 'props', text: 'Props', depth: 3, el: null },
		{ id: 'events', text: 'Events', depth: 3, el: null },
		{ id: 'slots', text: 'Slots', depth: 3, el: null },
	])
	expect(sections.map(({ id, depth, section }) => ({ id, depth, section }))).toEqual([
		{ id: 'props', depth: 2, section: 1 },
		{ id: 'events', depth: 2, section: 2 },
		{ id: 'slots', depth: 2, section: 3 },
	])
})

const checkSkillsNav = () => {
	expect(row('skills').getAttribute('aria-expanded')).toBe('true')
	expect(row('skills/overview').getAttribute('aria-current')).toBe('page')
	expect(row('skills/overview').getAttribute('aria-label')).toBe('Skills — Overview')
	expect(row('skills/overview').firstChild?.textContent).toBe('Overview')
	expect(paths()).toContain('skills/people-search')
}

it('gives the Skills family an Overview node at skills/overview matching component family parity', async () => {
	app?.dispose()
	const html = await readFile(path.join(site, 'skills', 'index.html'), 'utf8')
	document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
	checkSkillsNav()
	const server = describeNav()
	app = createApp({
		mount: find('#glimpse-app'),
		data,
		page: { doc: 'skills--overview', root: '../', dataVersion: 'test' },
		storage: localStorage,
		fetchJson: () => Promise.resolve(null),
		fetchText: () => readFile(path.join(site, 'skills', 'index.md'), 'utf8'),
	})
	checkSkillsNav()
	expect(describeNav()).toEqual(server)
	const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
	expect(await app.ctx.callTool('glimpse_open_doc', { doc: 'skills/overview' })).toMatchObject({
		ok: true,
		result: { doc: 'skills--overview', navigating: false },
	})
	expect(assign).not.toHaveBeenCalled()
})
