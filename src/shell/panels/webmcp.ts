import { isSkillsOverview } from '../../shell-data.js'
import {
	MCP_CONFIG,
	buildConnectMcpPrompt,
	buildWebMcpPrompt,
	liveSpecimen,
} from '../agent-rail.js'
import type { Ctx } from '../context.js'
import { type copyButtons, h, icon } from '../dom.js'
import { section, panelHeader } from './shared.js'

function agentPrompt(ctx: Ctx): string {
	const doc = ctx.doc
	const fallback = ctx.webmcp
		? ''
		: '\n\nInspect window.$glimpse.tools and run await window.$glimpse.call(tool, args) in the page.'
	if (doc && isSkillsOverview(doc)) {
		return (
			[
				`Explore the ${ctx.data.title} Agent Skills using Glimpse WebMCP tools:`,
				'- glimpse_list_skills() to discover all published skills, install commands, and raw SKILL.md URLs',
				'- glimpse_get_skill({ "skill": "<name>" }) to read a specific skill’s full metadata and verbatim SKILL.md',
			].join('\n') + fallback
		)
	}
	if (doc && !doc.skill) {
		return buildWebMcpPrompt(
			doc,
			liveSpecimen(ctx, ctx.active() ?? null),
			new URL(ctx.url(doc.page), location.href).href,
		)
	}
	if (doc?.skill) {
		return (
			[
				`Load the "${doc.skill.name}" Agent Skill using Glimpse WebMCP tools:`,
				`- glimpse_get_skill({ "skill": "${doc.skill.name}" }) for its metadata and verbatim SKILL.md`,
				`- glimpse_list_skills() to discover the other skills on this site`,
			].join('\n') + fallback
		)
	}
	return `Use glimpse_list_components() to explore the ${ctx.data.title} component catalog, then inspect live examples with glimpse_open_example, glimpse_get_source, and glimpse_inspect_ax.${fallback}`
}

export function webmcpPanel(
	ctx: Ctx,
	makeCopyButton: ReturnType<typeof copyButtons>['makeCopyButton'],
): HTMLElement {
	const config = makeCopyButton('Copy MCP config', 'copy', 'button small', () => MCP_CONFIG)
	const setup = makeCopyButton('Copy setup prompt', 'copy', 'button small', () =>
		buildConnectMcpPrompt(ctx),
	)
	const promptText = h('pre', { class: 'prompt-text mono', tabindex: 0 })
	const { button: copyPromptButton } = makeCopyButton(
		'Copy prompt',
		'copy',
		'button small',
		() => promptText.textContent ?? '',
	)
	const syncPrompt = () => {
		promptText.textContent = agentPrompt(ctx)
	}
	const search = h('input', {
		type: 'search',
		class: 'text-input',
		placeholder: 'Search tools…',
		'aria-label': 'Search tools',
	})
	const description = h('p', { class: 'tool-description' })
	const schema = h('pre', { class: 'prompt-text mono', tabindex: 0 })
	const toolList = h('div', { class: 'tool-list', role: 'radiogroup', 'aria-label': 'Tools' })
	const count = h('span', { class: 'sr-only', role: 'status' })
	const args = h(
		'textarea',
		{ class: 'text-input mono', 'aria-label': 'Tool arguments', rows: 3 },
		'{}',
	)
	const output = h('pre', { class: 'prompt-text mono', role: 'status', hidden: true })
	const run = h('button', { type: 'button', class: 'button small primary' }, 'Run tool')
	let selected: string | undefined
	let running = false
	const syncRun = () => {
		run.disabled = running || !selected
	}
	run.addEventListener('click', () => {
		const name = selected
		if (!name || running) return
		let input: unknown
		try {
			input = JSON.parse(args.value)
		} catch {
			output.hidden = false
			output.textContent = 'Enter valid JSON'
			return
		}
		running = true
		syncRun()
		const execute = async () => {
			try {
				const { result } = await ctx.callTool(name, input)
				output.textContent = JSON.stringify(result, null, 2)
			} catch {
				output.textContent = 'Tool failed'
			} finally {
				output.hidden = selected !== name
				running = false
				syncRun()
			}
		}
		void execute()
	})
	const renderTools = () => {
		const query = search.value.trim().toLowerCase()
		const tools = ctx.tools.filter(t =>
			(t.name + ' ' + t.description).toLowerCase().includes(query),
		)
		count.textContent = tools.length + ' tools'
		const select = (index: number, focus = true) => {
			const tool = tools[index]
			buttons.forEach((button, i) => {
				button.tabIndex = i === index ? 0 : -1
				button.setAttribute('aria-checked', String(i === index))
			})
			if (focus) buttons[index]?.focus()
			if (selected !== tool?.name) output.hidden = true
			selected = tool?.name
			syncRun()
			description.textContent = tool?.description ?? 'No matching tools'
			schema.textContent = tool ? JSON.stringify(tool.inputSchema, null, 2) : ''
		}
		const buttons = tools.map((tool, i) => {
			const button = h(
				'button',
				{
					type: 'button',
					class: 'tool mono',
					role: 'radio',
					'data-tool-name': tool.name,
					onclick: () => select(i),
				},
				tool.name,
			)
			button.addEventListener('keydown', event => {
				const last = tools.length - 1
				const next: Record<string, number> = {
					Home: 0,
					End: last,
					ArrowDown: i + 1,
					ArrowRight: i + 1,
					ArrowUp: i - 1,
					ArrowLeft: i - 1,
				}
				const index = next[event.key]
				if (index === undefined) return
				event.preventDefault()
				select((index + tools.length) % tools.length)
			})
			return button
		})
		toolList.replaceChildren(...buttons)
		const index = tools.findIndex(tool => tool.name === selected)
		select(index < 0 ? 0 : index, false)
	}
	ctx.on('tools', renderTools)
	search.addEventListener('input', renderTools)
	renderTools()
	const log = h('ol', { class: 'call-log', role: 'list' })
	const renderLog = () => {
		log.replaceChildren(
			...ctx.calls
				.slice(0, 5)
				.map(call =>
					h(
						'li',
						{ 'data-status': call.ok ? 'ok' : 'error' },
						h('span', { class: 'mono' }, call.tool),
						h('span', { class: 'subtle' }, call.source === 'agent' ? 'agent' : 'workbench'),
						h('span', { class: 'subtle mono' }, `${call.ms.toFixed(1)} ms`),
					),
				),
		)
		if (ctx.calls.length === 0) log.append(h('li', { class: 'subtle' }, 'No calls yet'))
	}
	ctx.on('calls', renderLog)
	ctx.on('active', syncPrompt)
	ctx.on('edit', syncPrompt)
	syncPrompt()
	renderLog()
	return h(
		'div',
		{ class: 'panel' },
		panelHeader('WebMCP', undefined),
		section('Recent activity', log),
		h(
			'p',
			{ class: 'status-line', 'data-status': ctx.webmcp ? 'ok' : 'off' },
			h('span', { class: 'status-dot' }),
			ctx.webmcp
				? 'Registered with this browser'
				: "This browser doesn't expose WebMCP (document.modelContext or navigator.modelContext). Agents can still use window.$glimpse.call(tool, args).",
		),
		h(
			'details',
			{ class: 'panel-expander' },
			h('summary', { class: 'panel-expander-summary' }, icon('chevron'), 'Generated prompt'),
			promptText,
			h('div', { class: 'panel-actions' }, copyPromptButton),
		),
		h(
			'details',
			{ class: 'panel-expander', open: !ctx.webmcp },
			h('summary', { class: 'panel-expander-summary' }, icon('chevron'), 'Connect to your agent'),
			h(
				'div',
				{ class: 'panel-expander-body' },
				h(
					'p',
					{ class: 'tool-description' },
					'Connect Cursor, Claude, Codex or another MCP client to these docs with ',
					h('code', null, 'chrome-devtools-mcp'),
					', or use ',
					h('code', null, 'window.$glimpse.call(tool, args)'),
					' without browser flags.',
				),
				h('pre', { class: 'prompt-text mono mcp-config', tabindex: 0 }, MCP_CONFIG),
				h('div', { class: 'panel-actions' }, config.button, setup.button),
			),
		),
		section('Tools', search, count, toolList, description),
		h(
			'div',
			{ class: 'focus-runner' },
			section(
				'Tool runner',
				args,
				run,
				output,
				h('small', { class: 'subtle' }, 'Only agent changes show the live remix banner.'),
			),
		),
		h(
			'details',
			{ class: 'panel-expander' },
			h('summary', { class: 'panel-expander-summary' }, icon('chevron'), 'Input schema'),
			schema,
		),
	)
}
