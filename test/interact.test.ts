// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyEnv, envFromSearch, envToSearch } from '../src/runtime/env.js'
import { inspect, nameOf, roleOf } from '../src/runtime/inspect.js'
import { abortable, parseKey, resolveTarget, runStep } from '../src/runtime/interact.js'
import { DEFAULT_ENV, decodeInspection } from '../src/runtime/protocol.js'

let root: HTMLElement

beforeEach(() => {
	root = document.createElement('div')
	document.body.replaceChildren(root)
})

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}

function mount(markup: string): void {
	const template = document.createElement('template')
	template.innerHTML = markup
	root.replaceChildren(template.content.cloneNode(true))
}

describe('resolveTarget', () => {
	it('prefers interactive accessible names, then exact text, then selectors, then partial names', () => {
		mount(`
			<h2>Save</h2>
			<button id="save">Save</button>
			<label>Email <input id="email"></label>
			<p><span>Plain text</span></p>
			<button aria-label="Close dialog">×</button>
			<button hidden>Hidden</button>`)
		expect(resolveTarget(root, 'save')?.id).toBe('save')
		expect(resolveTarget(root, 'Email')?.id).toBe('email')
		expect(resolveTarget(root, 'Plain text')?.localName).toBe('span')
		expect(resolveTarget(root, '#email')?.id).toBe('email')
		expect(resolveTarget(root, 'Close')?.getAttribute('aria-label')).toBe('Close dialog')
		expect(resolveTarget(root, 'Hidden')).toBeNull()
		expect(resolveTarget(root, 'Nope')).toBeNull()
	})
})

describe('runStep', () => {
	it('clicks by accessible name and fails clearly on missing or disabled targets', async () => {
		mount('<button>Open</button><button disabled>Locked</button>')
		const onClick = vi.fn<() => void>()
		root.querySelector('button')?.addEventListener('click', onClick)
		await runStep({ click: 'Open' }, { root })
		expect(onClick).toHaveBeenCalledOnce()
		expect(document.activeElement?.textContent).toBe('Open')
		await expect(runStep({ click: 'Missing' }, { root })).rejects.toThrow(
			'No element matches "Missing"',
		)
		await expect(runStep({ click: 'Locked' }, { root })).rejects.toThrow('"Locked" is disabled')
	})

	it('drags backwards across a measured SVG with a held pointer and no click', async () => {
		mount('<svg aria-hidden="true"></svg>')
		const plot = must(root.querySelector('svg'))
		vi.spyOn(plot, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 100))
		const events: PointerEvent[] = []
		for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
			root.addEventListener(type, event => events.push(event))
		}
		const click = vi.fn<() => void>()
		root.addEventListener('click', click)
		await runStep({ drag: { target: 'svg', from: ['75%', '0%'], to: ['12.5%', '100%'] } }, { root })
		expect(click).not.toHaveBeenCalled()
		expect(events[0]).toMatchObject({ type: 'pointerdown', clientX: 310, clientY: 20, buttons: 1 })
		expect(events.at(-1)).toMatchObject({
			type: 'pointerup',
			clientX: 60,
			clientY: 120,
			buttons: 0,
		})
		expect(events.length).toBeGreaterThan(3)
		for (const [i, event] of events.slice(1, -1).entries()) {
			expect(event).toMatchObject({
				type: 'pointermove',
				pointerId: events[0]?.pointerId,
				buttons: 1,
			})
			expect(event.clientX).toBeLessThan(must(events[i]).clientX)
		}
	})

	it('cancels a pending drag on abort without releasing or clicking', async () => {
		mount('<button>Move</button>')
		const button = must(root.querySelector('button'))
		vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
		const controller = new AbortController()
		const events: string[] = []
		for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
			button.addEventListener(type, () => events.push(type))
		}
		button.addEventListener('pointermove', () => controller.abort(new Error('stopped')))
		await expect(
			runStep(
				{ drag: { target: 'Move', from: ['0%', '50%'], to: ['100%', '50%'] } },
				{ root, signal: controller.signal },
			),
		).rejects.toThrow('stopped')
		expect(events).toEqual(['pointerdown', 'pointermove', 'pointercancel'])
	})

	it('rejects disabled and unmeasurable drag targets before dispatch', async () => {
		mount('<button disabled>Locked</button><button>Flat</button>')
		const options = { root }
		const drag = (target: string) =>
			runStep({ drag: { target, from: ['0%', '0%'], to: ['50%', '0%'] } }, options)
		await expect(drag('Locked')).rejects.toThrow('disabled')
		must(root.lastElementChild).getBoundingClientRect = () => new DOMRect()
		await expect(drag('Flat')).rejects.toThrow('empty bounding box')
	})

	it('types into a named field (or the focused one) with input events per character', async () => {
		mount('<label for="n">Name</label><input id="n"><textarea aria-label="Notes"></textarea>')
		const input = vi.fn<() => void>()
		const field = root.querySelector('input')
		field?.addEventListener('input', input)
		await runStep({ type: { text: 'Ada', into: 'Name' } }, { root })
		expect(field?.value).toBe('Ada')
		expect(input).toHaveBeenCalledTimes(3)
		await runStep({ type: { text: '!' } }, { root })
		expect(field?.value).toBe('Ada!')
		await runStep({ click: 'Notes' }, { root })
		await runStep({ type: { text: 'hi' } }, { root })
		expect(root.querySelector('textarea')?.value).toBe('hi')
	})

	it('moves a native select across enabled options and respects cancellation and boundaries', async () => {
		mount(`<select aria-label="Destination">
			<option>Dublin</option><option disabled>Paris</option>
			<optgroup disabled><option>Boston</option></optgroup><option>London</option>
		</select>`)
		const select = must(root.querySelector('select'))
		const events: string[] = []
		for (const type of ['input', 'change']) {
			root.addEventListener(type, () => events.push(`${type}:${select.value}`))
		}
		await runStep({ click: 'Destination' }, { root })
		await runStep({ press: 'ArrowDown' }, { root })
		await runStep({ press: 'Enter' }, { root })
		expect(select.selectedIndex).toBe(3)
		await runStep({ press: 'ArrowDown' }, { root })
		select.addEventListener('keydown', event => event.preventDefault(), { once: true })
		await runStep({ press: 'ArrowUp' }, { root })
		expect(events).toEqual(['input:London', 'change:London'])
		await runStep({ press: 'ArrowUp' }, { root })
		expect(events.slice(2)).toEqual(['input:Dublin', 'change:Dublin'])
	})

	it('selects by label or value and reports missing and disabled options', async () => {
		mount(`<select aria-label="Destination">
			<option value="DUB">Dublin</option><option value="LHR" label="London">Heathrow</option>
			<option disabled>Paris</option>
		</select>`)
		const select = must(root.querySelector('select'))
		const change = vi.fn<() => void>()
		select.addEventListener('change', change)
		await runStep({ type: { into: 'Destination', text: 'London' } }, { root })
		expect(select.value).toBe('LHR')
		await runStep({ type: { text: 'DUB' } }, { root })
		expect(select.value).toBe('DUB')
		for (const text of ['Paris', 'Tokyo']) {
			await expect(runStep({ type: { text } }, { root })).rejects.toThrow(
				`No enabled option matches "${text}"`,
			)
		}
		expect(change).toHaveBeenCalledTimes(2)
	})

	it('replaces structured input values in one edit, bypassing instance value trackers', async () => {
		mount('<input type="date" aria-label="Departure" value="2026-01-01">')
		const field = must(root.querySelector('input'))
		const events: string[] = []
		const setter = vi.spyOn(field, 'value', 'set')
		for (const type of ['input', 'change']) {
			root.addEventListener(type, () => events.push(`${type}:${field.value}`))
		}
		await runStep({ type: { into: 'Departure', text: '2026-12-13' } }, { root })
		expect(setter).not.toHaveBeenCalled()
		expect(events).toEqual(['input:2026-12-13', 'change:2026-12-13'])
	})

	it('restores a date rejected by the browser without emitting events and allows clearing it', async () => {
		mount('<input type="date" aria-label="Departure" value="2026-01-01">')
		const field = must(root.querySelector('input'))
		const events: string[] = []
		for (const type of ['input', 'change']) {
			field.addEventListener(type, () => events.push(type))
		}
		await expect(
			runStep({ type: { into: 'Departure', text: '12/25/2026' } }, { root }),
		).rejects.toThrow('YYYY-MM-DD')
		expect(field.value).toBe('2026-01-01')
		expect(events).toEqual([])
		await runStep({ type: { into: 'Departure', text: '' } }, { root })
		expect(field.value).toBe('')
		expect(events).toEqual(['input', 'change'])
	})

	it('commits other structured values without intermediate edits or appending to defaults', async () => {
		const values = [
			['time', '15:25'],
			['datetime-local', '2026-01-01T12:45'],
			['month', '2026-02'],
			['week', '2026-W03'],
			['color', '#ABCDEF', '#abcdef'],
			['range', '150', '100'],
			['number', '-1.25'],
		] as const
		for (const [type, text, expected = text] of values) {
			const input = document.createElement('input')
			input.type = type
			root.replaceChildren(input)
			const edits: string[] = []
			input.addEventListener('input', () => edits.push(input.value))
			await runStep({ type: { into: 'input', text } }, { root })
			expect(edits).toEqual([expected])
		}
	})

	it('refuses to type with nothing focused or into non-editable targets', async () => {
		mount('<button>Go</button>')
		await expect(runStep({ type: { text: 'x' } }, { root })).rejects.toThrow('Nothing is focused')
		await expect(runStep({ type: { text: 'x', into: 'Go' } }, { root })).rejects.toThrow(
			'"Go" does not accept text',
		)
	})

	it('presses keys: Tab moves focus, Enter and Space activate buttons, handlers can cancel', async () => {
		mount('<button>One</button><a href="#x">Two</a><input aria-label="Three">')
		const [one] = root.querySelectorAll('button')
		const clicks = vi.fn<() => void>()
		one?.addEventListener('click', clicks)
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.textContent).toBe('One')
		await runStep({ press: 'Enter' }, { root })
		await runStep({ press: 'Space' }, { root })
		expect(clicks).toHaveBeenCalledTimes(2)
		await runStep({ press: 'Tab' }, { root })
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.getAttribute('aria-label')).toBe('Three')
		await runStep({ press: 'Shift+Tab' }, { root })
		expect(document.activeElement?.textContent).toBe('Two')

		one?.focus()
		one?.addEventListener('keydown', e => e.preventDefault())
		await runStep({ press: 'Enter' }, { root })
		expect(clicks).toHaveBeenCalledTimes(2)
	})

	it('waits for targets to appear and times out with the target name', async () => {
		const appear = runStep({ waitFor: 'Done' }, { root, timeoutMs: 1000 })
		const status = document.createElement('p')
		status.textContent = 'Done'
		root.append(status)
		await expect(appear).resolves.toBeUndefined()
		await expect(runStep({ waitFor: 'Never' }, { root, timeoutMs: 20 })).rejects.toThrow(
			'Timed out after 20ms waiting for "Never"',
		)
	})

	it('bridges act steps to a preview agent and reports its failures', async () => {
		const act = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue({ ok: true })
		await runStep({ act: 'Save' }, { root, agent: { act } })
		expect(act).toHaveBeenCalledWith({ steps: [{ ref: 'Save', action: 'press', args: [] }] })
		await runStep(
			{ act: { ref: 'Region', action: 'setValue', args: ['EU'] } },
			{ root, agent: { act } },
		)
		act.mockResolvedValueOnce({ ok: false, error: { message: 'Nothing named Bad' } })
		await expect(runStep({ act: 'Bad' }, { root, agent: { act } })).rejects.toThrow(
			'Nothing named Bad',
		)
		await expect(runStep({ act: 'Save' }, { root })).rejects.toThrow('window.glimpseAgent')
	})
})

describe('parseKey', () => {
	it('parses modifiers and aliases', () => {
		expect(parseKey('Ctrl+Shift+k')).toEqual({
			key: 'k',
			mods: { shiftKey: true, ctrlKey: true, altKey: false, metaKey: false },
		})
		expect(parseKey('esc').key).toBe('Escape')
		expect(parseKey('+').key).toBe('+')
		expect(() => parseKey('Hyper+a')).toThrow('Unknown modifier "hyper"')
	})
})

function mockBeforeStyle(target: Element, before: CSSStyleDeclaration) {
	const style = window.getComputedStyle.bind(window)
	return vi
		.spyOn(window, 'getComputedStyle')
		.mockImplementation((element, pseudo) =>
			element === target && pseudo === '::before' ? before : style(element, pseudo),
		)
}

describe('inspect', () => {
	it('summarises roles, names, states, nesting, and focus', () => {
		mount(`
			<nav aria-label="Main"><ul><li><a href="/">Home</a></li></ul></nav>
			<div role="presentation"><button aria-pressed="true" disabled>Bold</button></div>
			<input type="checkbox" aria-label="Agree" checked>
			<img src="x.png" alt="">
			<div aria-hidden="true"><button>Ghost</button></div>`)
		const checkbox = root.querySelector('input')
		checkbox?.focus()
		const { nodes, focus, truncated } = inspect(root)
		expect(truncated).toBe(false)
		expect(nodes.map(n => [n.role, n.name, n.depth])).toEqual([
			['navigation', 'Main', 0],
			['list', '', 1],
			['listitem', 'Home', 2],
			['link', 'Home', 3],
			['button', 'Bold', 0],
			['checkbox', 'Agree', 0],
		])
		expect(nodes[4]?.states).toEqual(['disabled', 'pressed'])
		expect(focus).toMatchObject({ role: 'checkbox', states: ['checked', 'focused'] })
	})

	it('uses CSS text alternatives for mobile cells and reports the active sort direction', () => {
		mount(
			'<table><thead><tr><th aria-sort="descending">Worker</th></tr></thead><tbody><tr><td>Maya</td></tr></tbody></table>',
		)
		const cell = must(root.querySelector('td'))
		const before = document.createElement('span').style
		const computed = mockBeforeStyle(cell, before)
		try {
			before.content = '"Worker" / ""'
			const { nodes } = inspect(root)
			expect(nodes.find(node => node.role === 'cell')?.name).toBe('Maya')
			expect(nodes.find(node => node.role === 'columnheader')?.states).toEqual(['descending'])
			before.content = '"ID / #" / "Employee "'
			expect(nameOf(cell)).toBe('Employee Maya')
			before.content = '"R / D "'
			expect(nameOf(cell)).toBe('R / D Maya')
		} finally {
			computed.mockRestore()
		}
	})

	it('caps large trees', () => {
		mount('<button>x</button>'.repeat(250))
		const { nodes, truncated } = inspect(root)
		expect(nodes).toHaveLength(200)
		expect(truncated).toBe(true)
	})

	it('derives implicit roles and names', () => {
		mount(
			'<input type="submit" value="Send"><span id="l">Label</span><div role="slider" aria-labelledby="l"></div>',
		)
		const submit = must(root.querySelector('input'))
		expect(roleOf(submit)).toBe('button')
		expect(nameOf(submit)).toBe('Send')
		expect(nameOf(must(root.querySelector('[role="slider"]')))).toBe('Label')
	})
})

describe('env', () => {
	it('round-trips through the canvas query string and applies only to its document', () => {
		const env = {
			theme: 'dark',
			dir: 'rtl',
			grid: true,
			outlines: false,
			reduceMotion: true,
		} as const
		const search = envToSearch(env)
		expect(search).toBe('theme=dark&dir=rtl&grid=1&motion=reduce')
		expect(envFromSearch(`?${search}`)).toEqual(env)
		expect(envToSearch(DEFAULT_ENV)).toBe('')
		applyEnv(document, env)
		const html = document.documentElement
		expect([html.dataset['theme'], html.dir, html.style.colorScheme]).toEqual([
			'dark',
			'rtl',
			'dark',
		])
		expect(html.hasAttribute('data-glimpse-grid')).toBe(true)
		expect(html.hasAttribute('data-glimpse-reduce-motion')).toBe(true)
		applyEnv(document, DEFAULT_ENV)
		expect(html.hasAttribute('data-glimpse-grid')).toBe(false)
		expect(document.querySelectorAll('#glimpse-env')).toHaveLength(1)
	})
})

describe('replay scope and visibility', () => {
	it('reaches portals rendered outside the example root and ignores Glimpse-internal nodes', async () => {
		mount('<button>Open</button>')
		const portal = document.createElement('div')
		portal.setAttribute('role', 'dialog')
		portal.setAttribute('aria-label', 'Confirm')
		const confirm = document.createElement('button')
		confirm.textContent = 'Delete'
		portal.append(confirm)
		const internal = document.createElement('div')
		internal.setAttribute('data-glimpse-internal', '')
		internal.innerHTML = '<button>Delete</button>'
		document.body.append(internal, portal)
		const onClick = vi.fn<() => void>()
		confirm.addEventListener('click', onClick)
		await runStep({ click: 'Delete' }, { root: document.body })
		expect(onClick).toHaveBeenCalledOnce()
		const { nodes, focus } = inspect(document.body)
		expect(nodes.map(n => n.name)).toEqual(['Open', 'Confirm', 'Delete'])
		expect(focus?.name).toBe('Delete')
	})

	it('never targets CSS-hidden elements and waits until they are rendered', async () => {
		mount('<button style="display:none">Ghost</button><p style="visibility:hidden">Faint</p>')
		expect(resolveTarget(root, 'Ghost')).toBeNull()
		expect(resolveTarget(root, 'Faint')).toBeNull()
		const appear = runStep({ waitFor: 'Ghost' }, { root, timeoutMs: 1000 })
		must(root.querySelector('button')).style.display = 'inline-block'
		await expect(appear).resolves.toBeUndefined()
	})

	it('finds targets that appear asynchronously inside open shadow roots', async () => {
		const host = document.createElement('div')
		const shadow = host.attachShadow({ mode: 'open' })
		root.append(host)
		const appear = runStep({ waitFor: 'Late' }, { root, timeoutMs: 2000 })
		const late = document.createElement('button')
		late.textContent = 'Late'
		shadow.append(late)
		await expect(appear).resolves.toBeUndefined()
	})
})

describe('step deadlines', () => {
	it('aborts waits and never-settling act calls as soon as the signal fires', async () => {
		const controller = new AbortController()
		const act = vi.fn<(input: unknown) => Promise<unknown>>(() => new Promise(() => {}))
		const stuck = runStep({ act: 'Save' }, { root, agent: { act }, signal: controller.signal })
		const waiting = runStep(
			{ waitFor: 'Never' },
			{ root, timeoutMs: 60_000, signal: controller.signal },
		)
		controller.abort(new Error('Timed out after 5ms'))
		await expect(stuck).rejects.toThrow('Timed out after 5ms')
		await expect(waiting).rejects.toThrow('Timed out after 5ms')
		await expect(runStep({ click: 'x' }, { root, signal: controller.signal })).rejects.toThrow(
			'Timed out after 5ms',
		)
		await expect(abortable(Promise.resolve(1), undefined)).resolves.toBe(1)
	})
})

describe('roles from untrusted markup', () => {
	it('never reads Object.prototype and bounds explicit roles', () => {
		mount(
			`<input type="constructor" aria-label="A"><input type="toString" aria-label="B"><div role="${'x'.repeat(500)}" aria-label="C"></div><div role="BUTTON">D</div>`,
		)
		const inspection = inspect(root)
		expect(inspection.nodes.map(n => n.role)).toEqual(['textbox', 'textbox', 'generic', 'button'])
		expect(decodeInspection(JSON.parse(JSON.stringify(inspection)))).toEqual(inspection)
	})
})

describe('CSS selectors across light DOM and open shadow roots', () => {
	it('matches selectors against rendered shadow-root candidates and treats invalid ones as text', async () => {
		const host = document.createElement('x-host')
		const shadow = host.attachShadow({ mode: 'open' })
		const inner = document.createElement('button')
		inner.id = 'inner'
		inner.textContent = 'Inner'
		const hidden = document.createElement('span')
		hidden.className = 'late'
		hidden.hidden = true
		shadow.append(inner, hidden)
		root.append(host)
		expect(resolveTarget(root, '#inner')).toBe(inner)
		expect(resolveTarget(root, 'button#inner')).toBe(inner)
		expect(resolveTarget(root, '.late')).toBeNull()
		expect(resolveTarget(root, 'Press [')).toBeNull()
		const appear = runStep({ waitFor: '.late' }, { root, timeoutMs: 2000 })
		hidden.hidden = false
		await expect(appear).resolves.toBeUndefined()
	})

	it('preserves :scope semantics relative to the replay root and queries open shadow roots', () => {
		mount('<div><button id="nested">Nested</button></div><button id="direct">Direct</button>')
		expect(resolveTarget(root, ':scope > button')?.id).toBe('direct')
		expect(resolveTarget(root, ':scope > div > button')?.id).toBe('nested')

		const host = document.createElement('x-scoped')
		const shadow = host.attachShadow({ mode: 'open' })
		const direct = document.createElement('span')
		direct.className = 'item'
		direct.id = 'shadow-direct'
		const wrap = document.createElement('div')
		const nested = document.createElement('span')
		nested.className = 'item'
		nested.id = 'shadow-nested'
		wrap.append(nested)
		shadow.append(direct, wrap)
		root.append(host)
		expect(resolveTarget(root, 'div > .item')?.id).toBe('shadow-nested')
	})
})

describe('AccName 1.2 and flattened Shadow DOM', () => {
	it('matches targets longer than 120 chars without truncation while clipping AxNode names', () => {
		const longName = `Confirm action ${'x'.repeat(160)}`
		mount(`<button>${longName}</button>`)
		expect(resolveTarget(root, longName)?.localName).toBe('button')
		const { nodes } = inspect(root)
		expect(nodes[0]?.name.length).toBe(120)
		expect(nodes[0]?.name.endsWith('…')).toBe(true)
	})

	it('traverses slotted shadow content, slot fallbacks, and ignores unslotted light DOM', () => {
		const host = document.createElement('x-card')
		const shadow = host.attachShadow({ mode: 'open' })
		shadow.innerHTML =
			'<div role="region" aria-label="Card"><slot name="header"></slot><slot name="missing"><button>Fallback</button></slot></div>'
		const slotted = document.createElement('button')
		slotted.slot = 'header'
		slotted.textContent = 'Slotted'
		const unslotted = document.createElement('button')
		unslotted.textContent = 'Unslotted'
		host.append(slotted, unslotted)
		root.append(host)

		const { nodes } = inspect(root)
		expect(nodes.map(n => [n.role, n.name, n.depth])).toEqual([
			['region', 'Card', 0],
			['button', 'Slotted', 1],
			['button', 'Fallback', 1],
		])
		expect(resolveTarget(root, 'Slotted')).toBe(slotted)
		expect(resolveTarget(root, 'Unslotted')).toBeNull()
	})

	it('handles aria-labelledby self-references, root scoping, hidden targets, and embedded controls', () => {
		mount(`
			<span id="shared">Light Label</span>
			<button id="del" aria-label="Delete" aria-labelledby="del item">x</button>
			<span id="item" hidden>Invoice <span aria-hidden="true">secret</span></span>
			<label for="a">First</label><label for="a">Second</label><input id="a" placeholder="Hint">
			<label>Timeout <input id="t" value="5"> seconds</label>
			<input id="tp" title="Title wins" placeholder="Placeholder loses">
			<input id="sub" type="submit">
			<input id="img-btn" type="image" alt="Go">
			<img id="dec" src="a.png" alt="" title="Should not leak">
			<img id="fallback" src="a.png" title="Tooltip img">
			<fieldset><legend>Shipping</legend><input aria-label="City"></fieldset>
			<table><caption>Q4 Results</caption></table>
			<svg id="logo"><title>Acme Logo</title></svg>`)

		expect(nameOf(must(root.querySelector('#del')))).toBe('Delete Invoice')
		expect(nameOf(must(root.querySelector('#a')))).toBe('First Second')
		expect(nameOf(must(root.querySelector('#t')))).toBe('Timeout seconds')
		expect(nameOf(must(root.querySelector('#tp')))).toBe('Title wins')
		expect(nameOf(must(root.querySelector('#sub')))).toBe('Submit')
		expect(nameOf(must(root.querySelector('#img-btn')))).toBe('Go')
		expect(nameOf(must(root.querySelector('#dec')))).toBe('')
		expect(nameOf(must(root.querySelector('#fallback')))).toBe('Tooltip img')
		expect(nameOf(must(root.querySelector('fieldset')))).toBe('Shipping')
		expect(nameOf(must(root.querySelector('table')))).toBe('Q4 Results')
		expect(nameOf(must(root.querySelector('#logo')))).toBe('Acme Logo')

		const host = document.createElement('x-isolated')
		const shadow = host.attachShadow({ mode: 'open' })
		shadow.innerHTML = '<button aria-labelledby="shared">Own</button>'
		root.append(host)
		expect(nameOf(must(shadow.querySelector('button')))).toBe('Own')
	})

	it('reads embedded control values inside parent labels', () => {
		mount(`
			<label for="cb">Allow <input value="10"> retries</label>
			<input id="cb" type="checkbox">`)
		expect(nameOf(must(root.querySelector('#cb')))).toBe('Allow 10 retries')
	})
})

describe('keyboard replay, visibility, inert, disabled, and tab order', () => {
	it('exposes visibility:visible children inside visibility:hidden parents', () => {
		mount(`
			<div style="visibility:hidden">
				<button id="hidden-btn">Hidden</button>
				<button id="shown-btn" style="visibility:visible">Shown</button>
			</div>`)
		expect(resolveTarget(root, 'Hidden')).toBeNull()
		expect(resolveTarget(root, 'Shown')?.id).toBe('shown-btn')
		expect(inspect(root).nodes.map(n => n.name)).toEqual(['Shown'])
	})

	it('waits for layout before tabbing and sending End, and times out without a Tab stop', async () => {
		const tab = runStep({ press: 'Tab' }, { root })
		const chart = document.createElement('button')
		const keys: string[] = []
		chart.addEventListener('keydown', e => keys.push(e.key))
		root.append(chart)
		await tab
		await runStep({ press: 'End' }, { root })
		expect(keys).toEqual(['End'])
		chart.remove()
		vi.useFakeTimers()
		try {
			await Promise.all([
				expect(runStep({ press: 'Tab' }, { root, timeoutMs: 50 })).rejects.toThrow('tabbable'),
				vi.advanceTimersByTimeAsync(50),
			])
		} finally {
			vi.useRealTimers()
		}
	})

	it('delivers Escape to document shortcuts without a focused control', async () => {
		const received: string[] = []
		document.addEventListener('keydown', event => received.push(event.key), { once: true })
		await runStep({ press: 'Escape' }, { root: document.body, timeoutMs: 0 })
		expect(received).toEqual(['Escape'])
	})

	it('keeps boxless roles, options and visually hidden native controls accessible', async () => {
		mount(`<div role="group" aria-label="Settings" style="display: contents">
			<input type="checkbox" aria-label="Notify" style="position:absolute;width:0;height:0;opacity:0">
			<select aria-label="Frequency"><option>Daily</option></select>
		</div>`)
		const checkbox = must(root.querySelector('input'))
		expect(checkbox.getBoundingClientRect()).toMatchObject({ width: 0, height: 0 })
		expect(inspect(root).nodes.map(n => n.role)).toEqual([
			'group',
			'checkbox',
			'combobox',
			'option',
		])
		await runStep({ press: 'Tab' }, { root })
		expect(inspect(root).focus?.name).toBe('Notify')
		await runStep({ press: 'Space' }, { root })
		expect(checkbox.checked).toBe(true)
	})

	it('skips hidden slots in inspection, targeting and Tab order', async () => {
		mount('<div><button>Slotted</button></div><button>Ready</button>')
		must(root.firstElementChild).attachShadow({ mode: 'open' }).innerHTML = '<slot hidden></slot>'
		expect(inspect(root).nodes.map(n => n.name)).toEqual(['Ready'])
		expect(resolveTarget(root, 'Slotted')).toBeNull()
		expect(resolveTarget(root, 'button')).toBe(root.lastElementChild)
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement).toBe(root.lastElementChild)
	})

	it('restricts focus, clicks and inspection to the modal dialog until it closes', async () => {
		mount('<button>Outside</button><dialog><button>Inside</button></dialog>')
		const dialog = must(root.querySelector('dialog'))
		dialog.showModal()
		// Happy DOM exposes only the open attribute for both show() and showModal().
		const matches = vi
			.spyOn(dialog, 'matches')
			.mockImplementation(selector => selector === ':modal')
		expect(resolveTarget(root, 'Outside')).toBeNull()
		expect(inspect(root).nodes.map(n => n.role)).toEqual(['dialog', 'button'])
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement).toBe(dialog.firstElementChild)
		dialog.close()
		matches.mockRestore()
		expect(resolveTarget(root, 'Outside')).toBe(root.firstElementChild)
	})
	it('excludes inert subtrees from inspect, target resolution, and tabbing', async () => {
		mount(`
			<div inert><button id="blocked">Blocked</button></div>
			<button id="ok">Ready</button>`)
		expect(resolveTarget(root, 'Blocked')).toBeNull()
		expect(inspect(root).nodes.map(n => n.name)).toEqual(['Ready'])
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.id).toBe('ok')
	})

	it('does not hide aria-hidden focusable controls from physical Tab order', async () => {
		mount(
			'<div aria-hidden="true"><button id="trap">Trap</button></div><button id="ok">Ok</button>',
		)
		expect(inspect(root).nodes.map(n => n.name)).toEqual(['Ok'])
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.id).toBe('trap')
	})

	it('honors fieldset[disabled] except inside its first legend and ignores disabled on div', async () => {
		mount(`
			<fieldset disabled>
				<legend><input id="in-legend" aria-label="Enable"></legend>
				<legend><input id="second-legend" aria-label="Second"></legend>
				<button id="inside">Inside</button>
			</fieldset>
			<div role="button" disabled tabindex="0" id="div-btn">DivBtn</div>
			<button aria-disabled="true" id="aria-dis">AriaDis</button>`)
		const { nodes } = inspect(root)
		const byName = new Map(nodes.map(n => [n.name, n.states]))
		expect(byName.get('Enable')).not.toContain('disabled')
		expect(byName.get('Second')).toContain('disabled')
		expect(byName.get('Inside')).toContain('disabled')
		expect(byName.get('DivBtn')).not.toContain('disabled')
		expect(byName.get('AriaDis')).toContain('disabled')

		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.id).toBe('in-legend')
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.id).toBe('div-btn')
		await runStep({ press: 'Tab' }, { root })
		expect(document.activeElement?.id).toBe('aria-dis')
	})

	it('does not synthesize keyboard activation on custom ARIA roles without key handlers', async () => {
		mount('<div role="button" tabindex="0" id="fake">Fake</div>')
		const fake = must(root.querySelector<HTMLElement>('#fake'))
		const clicks = vi.fn<() => void>()
		fake.addEventListener('click', clicks)
		fake.focus()
		await runStep({ press: 'Enter' }, { root })
		await runStep({ press: 'Space' }, { root })
		expect(clicks).not.toHaveBeenCalled()
	})

	it('activates native buttons on Space keyup only when keydown is not canceled', async () => {
		mount('<button id="b">Go</button>')
		const btn = must(root.querySelector<HTMLButtonElement>('#b'))
		const order: string[] = []
		btn.addEventListener('keydown', () => order.push('keydown'))
		btn.addEventListener('keyup', () => order.push('keyup'))
		btn.addEventListener('click', () => order.push('click'))
		btn.focus()
		await runStep({ press: 'Space' }, { root })
		expect(order).toEqual(['keydown', 'keyup', 'click'])

		order.length = 0
		btn.addEventListener('keydown', e => e.preventDefault(), { once: true })
		await runStep({ press: 'Space' }, { root })
		expect(order).toEqual(['keydown', 'keyup'])

		order.length = 0
		btn.addEventListener('keyup', e => e.preventDefault(), { once: true })
		await runStep({ press: 'Space' }, { root })
		expect(order).toEqual(['keydown', 'keyup'])
	})

	it('orders positive tabindex first, collapses radio groups, and includes details summary', async () => {
		mount(`
			<button id="zero">Zero</button>
			<input type="radio" name="g" id="r1" aria-label="R1">
			<input type="radio" name="g" id="r2" aria-label="R2" checked>
			<details><summary id="sum">More</summary><button id="closed-btn">Closed</button></details>
			<button id="pos2" tabindex="2">Two</button>
			<button id="pos1" tabindex="1">One</button>`)
		const visited: string[] = []
		for (let i = 0; i < 5; i++) {
			await runStep({ press: 'Tab' }, { root })
			visited.push(must(document.activeElement).id)
		}
		expect(visited).toEqual(['pos1', 'pos2', 'zero', 'r2', 'sum'])
	})
})

describe('ARIA role and state fidelity', () => {
	it('handles role fallback tokens, presentational conflicts, contextual landmarks, and states', () => {
		mount(`
			<table><tr><th scope="row">Row</th><th>Column</th></tr></table><div id="r1" role="unknown button">Act</div>
			<button id="r2" role="presentation">Keep</button>
			<div id="r3" role="none" aria-label="Named">Keep2</div>
			<section id="s1"><p>Unnamed</p></section>
			<section id="s2" aria-label="Named section"></section>
			<form id="f1"></form>
			<form id="f2" aria-label="Search form"></form>
			<header id="h1"></header>
			<article><header id="h2"></header><footer id="ft2"></footer></article>
			<footer id="ft1"></footer>
			<select id="sel1" multiple><option selected>A</option><option>B</option></select>
			<input id="col" type="color">
			<input id="combo" list="opts" aria-label="Fruit"><datalist id="opts"><option value="Apple"></option></datalist>
			<input id="cb" type="checkbox" aria-label="Tri">
			<input id="ro" readonly aria-label="RO">
			<a id="cur" href="/" aria-current="page">Home</a>`)

		const cb = must(root.querySelector<HTMLInputElement>('#cb'))
		cb.indeterminate = true

		expect(
			inspect(root)
				.nodes.filter(n => n.tag === 'th')
				.map(n => n.role),
		).toEqual(['rowheader', 'columnheader'])
		expect(roleOf(must(root.querySelector('#r1')))).toBe('button')
		expect(roleOf(must(root.querySelector('#r2')))).toBe('button')
		expect(roleOf(must(root.querySelector('#r3')))).toBe('generic')
		expect(roleOf(must(root.querySelector('#s1')))).toBeNull()
		expect(roleOf(must(root.querySelector('#s2')))).toBe('region')
		expect(roleOf(must(root.querySelector('#f1')))).toBeNull()
		expect(roleOf(must(root.querySelector('#f2')))).toBe('form')
		expect(roleOf(must(root.querySelector('#h1')))).toBe('banner')
		expect(roleOf(must(root.querySelector('#h2')))).toBeNull()
		expect(roleOf(must(root.querySelector('#ft1')))).toBe('contentinfo')
		expect(roleOf(must(root.querySelector('#ft2')))).toBeNull()
		expect(roleOf(must(root.querySelector('#sel1')))).toBe('listbox')
		expect(roleOf(must(root.querySelector('#col')))).toBeNull()
		expect(roleOf(must(root.querySelector('#combo')))).toBe('combobox')

		const { nodes } = inspect(root)
		expect(nodes.find(n => n.name === 'Tri')?.states).toContain('mixed')
		expect(nodes.find(n => n.name === 'RO')?.states).toContain('readonly')
		expect(nodes.find(n => n.name === 'Home')?.states).toContain('current')
		expect(nodes.find(n => n.name === 'A')?.states).toContain('selected')

		mount(
			'<span id="empty"></span><button id="b" aria-labelledby="empty" aria-label="Fallback">Text</button><details><summary>Closed</summary></details><details open><summary>Open</summary></details>',
		)
		expect(nameOf(must(root.querySelector('#b')))).toBe('')
		const detailNodes = inspect(root).nodes
		expect(detailNodes.find(n => n.name === 'Closed')?.states).toContain('collapsed')
		expect(detailNodes.find(n => n.name === 'Open')?.states).toContain('expanded')
	})
})
