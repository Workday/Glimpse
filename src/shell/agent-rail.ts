import {
	HOME_PAGE,
	type HomePromptPreset,
	LLMS_FILE,
	MANIFEST_FILE,
	type ShellDoc,
	type ShellSkill,
	type ShellVariant,
	codeFenceLang,
	docMarkdownPathOf,
	fencedBlock,
	inlineCode,
	relatedMarkdown,
	skillRawPath,
} from '../shell-data.js'
import type { AgentAction, Ctx, Specimen } from './context.js'
import { type IconName, copyButtons, copyText, frameworkLabel, h, icon } from './dom.js'

export interface AgentRail {
	el: HTMLElement
	setFocusedExample: (exampleId: string | null) => void
	actions: () => AgentAction[]
}

function formatControlValue(value: unknown): string {
	return value === undefined ? 'undefined' : JSON.stringify(value)
}

function formatLiveProps(specimen: Specimen): string[] {
	const live = specimen.liveVariant()
	if (!live || live.controls.length === 0) return []
	const current = specimen.props()
	const lines: string[] = []
	for (const control of live.controls) {
		const value = Object.hasOwn(current, control.name) ? current[control.name] : control.default
		const defaultVal = control.default
		const changed = value !== undefined && JSON.stringify(value) !== JSON.stringify(defaultVal)
		const kind =
			control.type === 'select' && control.options && control.options.length > 0
				? control.options.map(option => JSON.stringify(option)).join(' | ')
				: control.type
		const suffix = changed
			? ` (current: ${formatControlValue(value)}, default: ${formatControlValue(defaultVal)})`
			: defaultVal !== undefined
				? ` (default: ${formatControlValue(defaultVal)})`
				: ''
		lines.push(`- \`${control.name}\`: \`${kind}\`${suffix}`)
	}
	return lines
}

function formatStates(specimen: Specimen): string[] {
	if (specimen.example.states.length === 0) return []
	return specimen.example.states.map(state => {
		const steps = state.steps.map(step => JSON.stringify(step)).join(' -> ')
		return `- **${state.name}**: ${steps}`
	})
}

const collapsedText = (el: Element | null | undefined): string =>
	el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

const headingText = (el: Element): string => {
	const clone = el.cloneNode(true)
	if (clone instanceof Element) {
		for (const anchor of clone.querySelectorAll('.heading-anchor')) anchor.remove()
	}
	return (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
}

const withSource = (title: string, source: string): string =>
	source ? `${title} (${inlineCode(source)})` : title

const pillList = (pills: Element[]): string =>
	pills.length > 0 ? ` (${pills.map(collapsedText).join(', ')})` : ''

function specItems(list: Element, depth: number): string[] {
	return [...list.querySelectorAll(':scope > li')].flatMap(item => {
		const label = item.classList.contains('glimpse-spec-case')
			? item.querySelector(':scope > .glimpse-spec-case-text')
			: item.querySelector(':scope > .glimpse-spec-suite-label > span:first-child')
		const pills = pillList([
			...item.querySelectorAll(
				':scope > .glimpse-spec-pills > .glimpse-spec-pill, :scope > .glimpse-spec-suite-label > .glimpse-spec-pills > .glimpse-spec-pill',
			),
		])
		const line = `${'  '.repeat(depth)}- ${collapsedText(label)}${pills}`
		const nested = item.querySelector(':scope > .glimpse-spec-list')
		return nested ? [line, ...specItems(nested, depth + 1)] : [line]
	})
}

function specMarkdown(section: Element): string[] {
	const title = collapsedText(section.querySelector('.glimpse-spec-title'))
	const source = collapsedText(section.querySelector('.glimpse-spec-source'))
	const count = collapsedText(section.querySelector('.glimpse-spec-count'))
	const lines = ['', `### Specs: ${withSource(title, source)}${count ? ` — ${count}` : ''}`]
	const tree = section.querySelector('.glimpse-spec-tree')
	if (tree) lines.push('', ...specItems(tree, 0))
	else {
		const empty = collapsedText(section.querySelector('.glimpse-spec-empty'))
		if (empty) lines.push('', empty)
	}
	return lines
}

function exampleDetails(
	specimen: Specimen,
	includeLive: boolean,
	variants: ShellVariant[],
): string[] {
	const variant = specimen.variant()
	const live = specimen.liveVariant()
	const lines: string[] = []
	if (variant) {
		variants.push(variant)
		const selected = frameworkLabel(variant.framework)
		const source = includeLive ? variant.source : specimen.baseSource(variant.framework)
		lines.push(
			`Selected source: ${selected}${variant.live ? '' : ' (source only)'} — ${inlineCode(variant.file)}`,
			'',
			fencedBlock(source, codeFenceLang(variant.framework, variant.file)),
		)
	}
	if (includeLive && live) {
		const edit = specimen.ephemeral(live.framework)
		const changed = edit && edit.source !== specimen.baseSource(live.framework)
		lines.push(
			'',
			`Live preview: ${frameworkLabel(live.framework)}${changed ? ' (edited source)' : ''}`,
		)
		if (changed && live.framework !== variant?.framework) {
			variants.push(live)
			lines.push(
				inlineCode(live.file),
				fencedBlock(live.source, codeFenceLang(live.framework, live.file)),
			)
		}
		if (edit?.css.trim()) lines.push('', 'Ephemeral CSS:', fencedBlock(edit.css, 'css'))
		const props = formatLiveProps(specimen)
		if (props.length > 0)
			lines.push('', `Live props (${frameworkLabel(live.framework)} only):`, ...props)
	}
	const states = formatStates(specimen)
	if (states.length > 0) lines.push('', 'Declared interaction states:', ...states)
	return lines
}

export function buildExampleMarkdown(doc: ShellDoc, specimen: Specimen): string {
	const pkg = doc.package
	const lines = [`# ${doc.title} — ${specimen.example.title}`]
	if (pkg) lines.push(`Package: ${inlineCode(pkg)}`)
	if (doc.description) lines.push('', doc.description)
	const variants: ShellVariant[] = []
	lines.push('', ...exampleDetails(specimen, true, variants))
	return [lines.join('\n'), ...relatedMarkdown(variants)].join('\n\n')
}

export function buildDocMarkdown(
	doc: ShellDoc,
	article: HTMLElement,
	ctx: Ctx,
	options: { includeLive?: boolean } = {},
): string {
	const includeLive = options.includeLive ?? true
	const variants: ShellVariant[] = []
	const pkg = doc.package
	const lines: string[] = [`# ${doc.title}`]
	if (pkg) lines.push(`Package: \`${pkg}\``)
	lines.push(`Source: \`${doc.file}\``)
	if (doc.description) lines.push('', doc.description)

	for (const child of article.children) {
		if (!(child instanceof HTMLElement)) continue
		if (child.classList.contains('specimen')) {
			const specimen = ctx.specimens.get(child.id)
			if (!specimen) continue
			lines.push(
				'',
				`### Example: ${specimen.example.title}`,
				...exampleDetails(specimen, includeLive, variants),
			)
			continue
		}
		if (child.classList.contains('glimpse-spec')) {
			lines.push(...specMarkdown(child))
			continue
		}
		const tag = child.tagName.toLowerCase()
		const text =
			tag === 'h2' || tag === 'h3' || tag === 'h4'
				? headingText(child)
				: (child.textContent?.replace(/\s+/g, ' ').trim() ?? '')
		if (!text) continue
		if (tag === 'h2') lines.push('', `## ${text}`)
		else if (tag === 'h3') lines.push('', `### ${text}`)
		else if (tag === 'h4') lines.push('', `#### ${text}`)
		else if (tag === 'p') lines.push('', text)
		else if (tag === 'ul' || tag === 'ol') {
			const items = [...child.querySelectorAll(':scope > li')].map(headingText).filter(Boolean)
			if (items.length > 0) lines.push('', ...items.map(item => `- ${item}`))
		} else if (tag === 'pre') {
			lines.push('', '```', child.textContent?.trimEnd() ?? '', '```')
		}
	}

	return [lines.join('\n'), ...relatedMarkdown(variants)].join('\n\n')
}

function buildUseInAppPrompt(doc: ShellDoc): string {
	return [
		`Integrate ${doc.title} into my app using the exact documented package and imports. Verify missing details in the codebase rather than guessing.`,
		'Start from the focused example when available. Use current live props only for the matching framework. Replace demo data and handlers with real app state and actions.',
		'Preserve accessible names, keyboard behavior and interaction states. Verify the result in the app.',
	].join('\n')
}

function liveTarget(specimen: Specimen | null) {
	const live = specimen?.liveVariant()
	return specimen && live?.live ? { example: specimen.example.id, framework: live.framework } : null
}

function buildRemixTastePrompt(doc: ShellDoc, specimen: Specimen | null, pageUrl: string): string {
	const target = liveTarget(specimen)
	const lines = [
		`Restyle ${doc.title} to fit my app. First inspect the app's tokens, :root variables and computed styles on nearby components: palette, typography, spacing, radii, borders, shadows and motion.`,
		'Write 3–6 concrete style rules with exact observed values and their sources. Apply them through supported tokens or styling hooks without changing behavior.',
	]
	if (target) {
		lines.push(
			`To try it live, open ${pageUrl} and use glimpse_open_example(${JSON.stringify(target)}). Use that example and framework for the preview only.`,
			'Inspect glimpse_get_source({ example, framework, includeCss: true }) and glimpse_list_tokens({ example }) before choosing selectors. Preview CSS only with glimpse_edit_example({ example, framework, css, audit: true, includeHtml: true }), then capture the changes with glimpse_get_prompt({ example }).',
		)
	}
	return [
		...lines,
		'Verify contrast, visible focus, keyboard access and reduced motion in the app.',
	].join('\n')
}

export function liveSpecimen(ctx: Ctx, preferred: Specimen | null): Specimen | null {
	if (preferred?.liveVariant()?.live) return preferred
	return [...ctx.specimens.values()].find(specimen => specimen.liveVariant()?.live) ?? null
}

export function buildWebMcpPrompt(
	doc: ShellDoc,
	specimen: Specimen | null,
	pageUrl: string,
): string {
	const target = liveTarget(specimen)
	if (!specimen || !target) {
		return `Open ${pageUrl} and review ${doc.title} (${doc.file}). There is no live example to inspect.`
	}
	const { example } = target
	const steps = [
		{ tool: 'glimpse_open_example', args: target },
		{ tool: 'glimpse_get_source', args: { ...target, includeCss: true } },
		{ tool: 'glimpse_list_tokens', args: { example } },
		{ tool: 'glimpse_inspect_ax', args: { example } },
	]
	const controls = specimen.liveVariant()?.controls.map(control => control.name) ?? []
	const states = specimen.example.states.map(state => state.name)
	const lines = [
		`Open ${pageUrl} and inspect ${doc.title} — ${specimen.example.title} (${frameworkLabel(target.framework)} live preview).`,
		'Use native WebMCP or, without browser flags, inspect window.$glimpse.tools and run await window.$glimpse.call(tool, args) in the page.',
		`Start with glimpse_batch(${JSON.stringify({ steps })})`,
	]
	if (controls.length) {
		lines.push(
			`Vary only declared props (${controls.join(', ')}) with glimpse_set_controls({ example, props, env, ${states.length ? 'state, ' : ''}audit: true, includeHtml: true }). Compare the resulting markup, focus and accessibility tree.`,
		)
	}
	if (states.length)
		lines.push(`Replay declared states with glimpse_run_state: ${states.join(', ')}.`)
	lines.push(
		'Report only observed evidence, citing source, token values and live results. Note anything unverified. Do not edit source or CSS.',
	)
	return lines.join('\n')
}

function buildAuditA11yPrompt(doc: ShellDoc, specimen: Specimen | null, pageUrl: string): string {
	const target = liveTarget(specimen)
	return [
		`Open ${pageUrl} and audit ${doc.title} against WCAG 2.2 AA.`,
		target
			? `Run glimpse_audit_a11y(${JSON.stringify(target)}) on the default preview, then repeat with state for each relevant declared state. Pair each run with glimpse_inspect_ax({ example }) and manual keyboard checks. Limit live findings to ${frameworkLabel(target.framework)}.`
			: 'No live preview is available. Inspect the implementation and run manual keyboard checks where it renders. Flag unverified behavior.',
		'Review in priority order:',
		'1. Accessible names: check labels and icon-only controls.',
		'2. Keyboard access: check tab order, activation and escape paths.',
		'3. Visible focus and dialogs: check obscured focus, modal containment and focus return.',
		'4. Native semantics: verify roles and exposed values match behavior.',
		'5. Forms and errors: associate instructions and validation messages with fields.',
		'6. Live announcements: announce important changes once without moving focus.',
		'7. Contrast and states: measure text and control contrast; avoid color-only cues.',
		'8. Reduced motion: respect user preferences and allow pausing moving content.',
		'Fix confirmed issues in the smallest owning layer, preferring native semantics over ARIA. Rerun the same checks and report before/after evidence and remaining gaps.',
	].join('\n')
}

function buildSpecsAndTestsPrompt(doc: ShellDoc): string {
	return [
		`Compare ${doc.title}'s documented behavior with existing tests. Identify uncovered user-observable contracts and failure cases, including keyboard and interaction states.`,
		'Extend existing tests first. Exercise the real component with real collaborators; never mock the subject or string-match static implementation text. Assert exact observable outcomes.',
		'Synchronize on events, promises or fake timers, never sleeps. Isolate mutable state per test and clean up after each run.',
		`Add or update a \`glimpse-spec\` fence in ${inlineCode(doc.file)} with \`from:\` pointing to the real test file relative to the doc. Run the tests and verify the rendered spec tree.`,
	].join('\n')
}

export function buildUseSkillPrompt(doc: ShellDoc, skill: ShellSkill, rawUrl: string): string {
	const lines = [`Use the "${skill.name}" Agent Skill for this task.`]
	if (doc.description) lines.push('', doc.description)
	lines.push(
		'',
		`Skill instructions: ${rawUrl}`,
		'Read the instructions below (or fetch them from that URL) and follow them while you work. The YAML frontmatter describes the skill; the Markdown body is what to do.',
	)
	if (skill.allowedTools) lines.push(`It expects these tools: ${skill.allowedTools}`)
	if (skill.install) lines.push(`To keep it installed for future sessions: \`${skill.install}\``)
	lines.push('', fencedBlock(skill.source, 'markdown'))
	return lines.join('\n')
}

export function skillFootprint(source: string): string {
	const tokens = Math.ceil(source.length / 4)
	const size = tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k` : `~${tokens}`
	return `SKILL.md · ${size} tokens`
}

export function createInstallBlock(
	install: string,
	className: string,
	cleanups: (() => void)[],
): { el: HTMLElement; run: () => void } {
	const { status, makeCopyButton } = copyButtons(cleanups)
	const copy = makeCopyButton(
		'Copy',
		'copy',
		'icon-button skill-install-copy',
		() => install,
		'Copy install command',
	)
	const el = h(
		'div',
		{ class: `skill-install ${className}`.trim() },
		icon('terminal'),
		h('code', { class: 'skill-install-command mono', title: install }, install),
		copy.button,
		status,
	)
	return { el, run: copy.run }
}

function formatSkillMetaValue(value: string): Node | string {
	if (/^https?:\/\//i.test(value)) {
		try {
			const url = new URL(value)
			if (url.protocol === 'https:' || url.protocol === 'http:') {
				const label = `${url.host}${url.pathname.replace(/\/$/, '')}`
				return h(
					'a',
					{
						class: 'source-link',
						href: url.href,
						target: '_blank',
						rel: 'noopener noreferrer',
						title: url.href,
					},
					label,
				)
			}
		} catch {
			return value
		}
	}
	return value
}

export function createSkillRail(
	ctx: Ctx,
	doc: ShellDoc,
	skill: ShellSkill,
	cleanups: (() => void)[],
): AgentRail {
	const { status, makeCopyButton } = copyButtons(cleanups)
	const rawHref = ctx.url(skillRawPath(skill.name))
	const rawUrl = () => new URL(rawHref, location.href).href

	const copySkill = makeCopyButton(
		'Copy SKILL.md',
		'copy',
		'button primary small agent-btn',
		() => skill.source,
	)
	const openRaw = h(
		'a',
		{
			class: 'button small agent-btn',
			href: rawHref,
			target: '_blank',
			rel: 'noopener',
			'data-skill-raw': true,
		},
		icon('isolate'),
		h('span', { class: 'agent-action-label' }, 'Open raw SKILL.md'),
	)
	const usePrompt = makeCopyButton('Use this skill', 'agent', 'agent-prompt-btn', () =>
		buildUseSkillPrompt(doc, skill, rawUrl()),
	)
	const { install } = skill
	const installBlock = install ? createInstallBlock(install, '', cleanups) : null

	const openWebMcp = h(
		'button',
		{ type: 'button', class: 'agent-link' },
		h('span', { class: 'status-dot', 'data-status': ctx.webmcp ? 'ok' : 'off' }),
		h('span', null, ctx.webmcp ? 'WebMCP connected' : 'Open WebMCP tools'),
	)
	openWebMcp.addEventListener('click', () => ctx.openDrawer('webmcp', openWebMcp))

	const metaRows: [string, Node | string][] = [['name', h('code', null, skill.name)]]
	if (skill.license) metaRows.push(['license', skill.license])
	if (skill.compatibility) metaRows.push(['compatibility', skill.compatibility])
	if (skill.allowedTools) {
		metaRows.push([
			'allowed tools',
			h(
				'span',
				{ class: 'skill-tools' },
				skill.allowedTools
					.split(/\s+/)
					.filter(Boolean)
					.map(tool => h('code', { class: 'skill-tool' }, tool)),
			),
		])
	}
	for (const [key, value] of skill.metadata) {
		metaRows.push([key, formatSkillMetaValue(value)])
	}

	const el = h(
		'aside',
		{ class: 'agent-rail skill-rail', 'aria-label': 'Use this skill' },
		h(
			'div',
			{ class: 'agent-card' },
			h(
				'div',
				{ class: 'agent-head' },
				h('h2', { class: 'panel-label', id: 'agent-rail-title' }, 'Use this skill'),
				h('div', { class: 'agent-focus mono' }, skillFootprint(skill.source)),
			),
			installBlock
				? h(
						'div',
						{ class: 'agent-section skill-install-section' },
						h('span', { class: 'agent-sublabel' }, 'Install'),
						installBlock.el,
					)
				: null,
			h('div', { class: 'agent-actions' }, copySkill.button, openRaw),
			h(
				'div',
				{ class: 'agent-section' },
				h('span', { class: 'agent-sublabel' }, 'Copy prompt'),
				h('div', { class: 'agent-prompts' }, usePrompt.button),
			),
			h(
				'div',
				{ class: 'agent-section' },
				h('span', { class: 'agent-sublabel' }, 'Metadata'),
				h(
					'dl',
					{ class: 'skill-meta' },
					metaRows.map(([key, value]) => h('div', null, h('dt', null, key), h('dd', null, value))),
				),
			),
			h('div', { class: 'agent-foot' }, openWebMcp),
			status,
		),
	)

	const actions = (): AgentAction[] => {
		const list: AgentAction[] = [
			{
				id: 'copy-skill',
				label: 'Copy SKILL.md',
				icon: 'copy',
				keywords: `agent skill markdown raw frontmatter ${skill.name} ${doc.title}`,
				run: copySkill.run,
			},
		]
		if (install && installBlock) {
			list.push({
				id: 'copy-install',
				label: `Copy install command (${install})`,
				icon: 'terminal',
				keywords: `agent skill install npx add ${skill.name}`,
				run: installBlock.run,
			})
		}
		list.push(
			{
				id: 'open-skill-raw',
				label: 'Open raw SKILL.md',
				icon: 'isolate',
				keywords: `agent skill raw file new tab ${skill.name}`,
				run: () => window.open(rawHref, '_blank', 'noopener'),
			},
			{
				id: 'prompt-use-skill',
				label: 'Copy prompt: Use this skill',
				icon: 'agent',
				keywords: `agent prompt skill use follow instructions ${skill.name} ${doc.title}`,
				run: usePrompt.run,
			},
		)
		return list
	}

	return { el, setFocusedExample: () => {}, actions }
}

export function buildUseSkillsPrompt(
	ctx: Ctx,
	doc: ShellDoc,
	skills: readonly (ShellDoc & { skill: ShellSkill })[],
	rawUrl: string,
): string {
	const lines = [`Explore and use the ${ctx.data.title} Agent Skills for this task.`]
	if (doc.description) lines.push('', doc.description)
	lines.push(
		'',
		`Skills index: ${rawUrl}`,
		'Start by calling glimpse_list_skills() (or reading the skills index above) and then load only the skill(s) relevant to the task with glimpse_get_skill({ skill }) or their raw SKILL.md URLs.',
	)
	if (doc.skillsInstall)
		lines.push(`To install all skills for future sessions: \`${doc.skillsInstall}\``)
	if (skills.length > 0) {
		lines.push(
			'',
			'Available skills:',
			...skills.map(entry => {
				const raw = new URL(ctx.url(skillRawPath(entry.skill.name)), location.href).href
				const desc = entry.description ? ` — ${entry.description}` : ''
				return `- \`${entry.skill.name}\`${desc} (${raw})`
			}),
		)
	}
	return lines.join('\n')
}

export function createSkillsOverviewRail(
	ctx: Ctx,
	doc: ShellDoc,
	cleanups: (() => void)[],
): AgentRail {
	const { status, makeCopyButton } = copyButtons(cleanups)
	const skills = ctx.data.docs.filter(
		(entry): entry is ShellDoc & { skill: ShellSkill } =>
			entry.kind === 'skill' && entry.skill !== null,
	)
	const rawHref = ctx.url(docMarkdownPathOf(doc))
	const rawUrl = () => new URL(rawHref, location.href).href
	const fallbackIndex = () => {
		const lines = [`# ${doc.title}`]
		if (doc.description) lines.push('', `> ${doc.description}`)
		if (doc.skillsInstall) lines.push('', `- Install: \`${doc.skillsInstall}\``)
		if (skills.length > 0) {
			lines.push(
				'',
				...skills.map(entry => {
					const desc = entry.description ? `: ${entry.description}` : ''
					return `- [${entry.title}](${new URL(ctx.url(skillRawPath(entry.skill.name)), location.href).href})${desc}`
				}),
			)
		}
		return `${lines.join('\n')}\n`
	}
	let published: string | null = null
	void (async () => {
		try {
			const text = await ctx.fetchText(rawHref)
			if (text.trim()) published = text
		} catch {}
	})()

	const copyIndex = makeCopyButton(
		'Copy skills index',
		'copy',
		'button primary small agent-btn',
		() => published ?? fallbackIndex(),
	)
	const openRaw = h(
		'a',
		{
			class: 'button small agent-btn',
			href: rawHref,
			target: '_blank',
			rel: 'noopener',
			'data-doc-raw': true,
		},
		icon('isolate'),
		h('span', { class: 'agent-action-label' }, 'Open raw Markdown'),
	)
	const usePrompt = makeCopyButton('Use these skills', 'agent', 'agent-prompt-btn', () =>
		buildUseSkillsPrompt(ctx, doc, skills, rawUrl()),
	)
	const install = doc.skillsInstall ?? null
	const installBlock = install ? createInstallBlock(install, '', cleanups) : null
	const openWebMcp = h(
		'button',
		{ type: 'button', class: 'agent-link' },
		h('span', { class: 'status-dot', 'data-status': ctx.webmcp ? 'ok' : 'off' }),
		h('span', null, ctx.webmcp ? 'WebMCP connected' : 'Open WebMCP tools'),
	)
	openWebMcp.addEventListener('click', () => ctx.openDrawer('webmcp', openWebMcp))

	const countLabel = `${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}`
	const el = h(
		'aside',
		{ class: 'agent-rail skill-rail', 'aria-label': 'Use these skills' },
		h(
			'div',
			{ class: 'agent-card' },
			h(
				'div',
				{ class: 'agent-head' },
				h('h2', { class: 'panel-label', id: 'agent-rail-title' }, 'Use these skills'),
				h('div', { class: 'agent-focus mono' }, countLabel),
			),
			installBlock
				? h(
						'div',
						{ class: 'agent-section skill-install-section' },
						h('span', { class: 'agent-sublabel' }, 'Install'),
						installBlock.el,
					)
				: null,
			h('div', { class: 'agent-actions' }, copyIndex.button, openRaw),
			h(
				'div',
				{ class: 'agent-section' },
				h('span', { class: 'agent-sublabel' }, 'Copy prompt'),
				h('div', { class: 'agent-prompts' }, usePrompt.button),
			),
			h('div', { class: 'agent-foot' }, openWebMcp),
			status,
		),
	)

	const actions = (): AgentAction[] => {
		const list: AgentAction[] = [
			{
				id: 'copy-skills-index',
				label: 'Copy skills index',
				icon: 'copy',
				keywords: 'agent skills markdown index overview',
				run: copyIndex.run,
			},
		]
		if (install && installBlock) {
			list.push({
				id: 'copy-skills-install',
				label: `Copy install command (${install})`,
				icon: 'terminal',
				keywords: 'agent skills install npx add',
				run: installBlock.run,
			})
		}
		list.push(
			{
				id: 'open-skills-markdown',
				label: 'Open raw Markdown',
				icon: 'isolate',
				keywords: 'agent skills markdown raw file new tab',
				run: () => window.open(rawHref, '_blank', 'noopener'),
			},
			{
				id: 'prompt-use-skills',
				label: 'Copy prompt: Use these skills',
				icon: 'agent',
				keywords: 'agent prompt skills use overview',
				run: usePrompt.run,
			},
		)
		return list
	}

	return { el, setFocusedExample: () => {}, actions }
}

export const MCP_CONFIG = `{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@latest",
        "--category-experimental-webmcp",
        "--chrome-arg=--enable-features=WebMCP",
        "--no-usage-statistics",
        "--no-performance-crux"
      ]
    }
  }
}`

export function buildConnectMcpPrompt(ctx: Ctx): string {
	const url = new URL(ctx.url(HOME_PAGE), location.href).href
	return [
		`Connect this project to the ${ctx.data.title} docs at ${url}.`,
		'Add chrome-devtools-mcp with WebMCP enabled to the project’s MCP configuration. Adapt the following settings to the client and preserve existing servers.',
		MCP_CONFIG,
		'Open the docs in Chrome and call glimpse_list_components() to verify the connection. If WebMCP is unavailable, run await window.$glimpse.call("glimpse_list_components", {}) in the page without browser flags.',
	].join('\n\n')
}

function catalogSummary(ctx: Ctx): { summary: string; hasSkills: boolean } {
	let components = 0
	let skills = 0
	for (const doc of ctx.data.docs) {
		if (doc.kind === 'component') components++
		else if (doc.kind === 'skill' && doc.skill !== null) skills++
	}
	const parts: string[] = []
	if (components > 0) parts.push(`${components} component${components === 1 ? '' : 's'}`)
	if (skills > 0) parts.push(`${skills} skill${skills === 1 ? '' : 's'}`)
	return { summary: parts.join(' and ') || 'documentation', hasSkills: skills > 0 }
}

export function buildHomePrompt(ctx: Ctx, preset: HomePromptPreset): string {
	const title = ctx.data.title
	const siteUrl = new URL(ctx.url(HOME_PAGE), location.href).href
	const llmsUrl = new URL(ctx.url(LLMS_FILE), location.href).href
	const manifestUrl = new URL(ctx.url(MANIFEST_FILE), location.href).href
	const { summary, hasSkills } = catalogSummary(ctx)
	const skillTool = hasSkills ? ' and glimpse_list_skills()' : ''
	if (preset === 'choose') {
		return [
			`Help me pick the right ${title} component(s) for my task using the docs at ${siteUrl} (${summary}).`,
			`First inspect the index at ${llmsUrl} (or call glimpse_list_components({ query }) via WebMCP or window.$glimpse.call) to find candidate components without guessing.`,
			'Then inspect only the best 1–3 candidates’ Markdown mirrors or live examples (glimpse_get_source, glimpse_inspect_ax) to compare props, states, and accessibility before recommending one.',
		].join('\n')
	}
	if (preset === 'webmcp') {
		return [
			`Open ${siteUrl} and explore ${title} live using Glimpse WebMCP tools.`,
			`Start with glimpse_list_components()${skillTool} to discover what is available, then inspect specific components with glimpse_open_example, glimpse_get_source, glimpse_list_tokens, and glimpse_inspect_ax.`,
			'If native WebMCP is unavailable, inspect window.$glimpse.tools and run await window.$glimpse.call(tool, args) in the page.',
		].join('\n')
	}
	return [
		`Explore the ${title} documentation at ${siteUrl} (${summary}) and explain what ${title} is and what it contains.`,
		`Start with the catalog index at ${llmsUrl} (or machine-readable ${manifestUrl}) instead of guessing.`,
		`If connected via WebMCP, call glimpse_list_components()${skillTool} to browse live examples, then inspect specific pages with glimpse_open_example and glimpse_get_source. Without browser flags, run await window.$glimpse.call("glimpse_list_components", {}) in the page.`,
		'Summarize the main areas, standout components, and how to get started.',
	].join('\n')
}

const HOME_PRESET_META: Record<
	HomePromptPreset,
	{ title: string; shortLabel: string; icon: IconName }
> = {
	overview: { title: 'Explain this library', shortLabel: 'Overview', icon: 'agent' },
	choose: { title: 'Choose components', shortLabel: 'Choose', icon: 'code' },
	webmcp: { title: 'Explore via WebMCP', shortLabel: 'WebMCP', icon: 'controls' },
}

export function createHomeAgentSplit(
	ctx: Ctx,
	buttonLabel: string,
	preset: HomePromptPreset,
	primaryStyle: boolean,
	menuId: string,
	cleanups: (() => void)[],
): { el: HTMLElement; actions: () => AgentAction[] } {
	const status = h('span', { class: 'sr-only', role: 'status' })
	const llmsHref = ctx.url(LLMS_FILE)
	const buttonClass = primaryStyle ? 'button primary home-action' : 'button home-action'
	const labelEl = h('span', { class: 'agent-action-label' }, buttonLabel)
	const check = icon('check')
	check.classList.add('copy-check')
	const primary = h(
		'button',
		{
			type: 'button',
			class: `${buttonClass} agent-btn`,
			'aria-label': buttonLabel,
		},
		icon('copy'),
		check,
		labelEl,
	)
	let copySeq = 0
	let resetTimer: ReturnType<typeof setTimeout> | undefined
	cleanups.push(() => clearTimeout(resetTimer))
	const resetCopy = () => {
		delete primary.dataset['copied']
		labelEl.textContent = buttonLabel
	}
	async function copyPrompt(text: () => string, shortLabel: string, description: string) {
		const seq = ++copySeq
		try {
			await copyText(text())
		} catch {
			if (seq !== copySeq) return
			clearTimeout(resetTimer)
			resetCopy()
			status.textContent = 'Could not copy to clipboard'
			return
		}
		if (seq !== copySeq || !primary.isConnected) return
		status.textContent = description + ' copied to clipboard'
		primary.dataset['copied'] = 'true'
		labelEl.textContent = 'Copied · ' + shortLabel
		clearTimeout(resetTimer)
		resetTimer = setTimeout(resetCopy, 1800)
	}
	const defaultMeta = HOME_PRESET_META[preset]
	primary.addEventListener('click', () => {
		void copyPrompt(
			() => buildHomePrompt(ctx, preset),
			defaultMeta.shortLabel,
			defaultMeta.title + ' prompt',
		)
	})

	const commands: AgentAction[] = []
	const option = (
		id: string,
		title: string,
		shortLabel: string,
		iconName: IconName,
		text: () => string,
	) => {
		const name = 'Copy prompt: ' + title
		const run = () => void copyPrompt(text, shortLabel, title + ' prompt')
		commands.push({
			id,
			label: name,
			icon: iconName,
			keywords: 'agent prompt overview ' + ctx.data.title,
			run,
		})
		return h(
			'button',
			{ type: 'button', class: 'agent-prompt-btn', 'aria-label': name, onclick: run },
			icon(iconName),
			h('span', { class: 'agent-action-label' }, title),
		)
	}
	const overviewBtn = option(
		'prompt-home-overview',
		HOME_PRESET_META.overview.title,
		HOME_PRESET_META.overview.shortLabel,
		HOME_PRESET_META.overview.icon,
		() => buildHomePrompt(ctx, 'overview'),
	)
	const chooseBtn = option(
		'prompt-home-choose',
		HOME_PRESET_META.choose.title,
		HOME_PRESET_META.choose.shortLabel,
		HOME_PRESET_META.choose.icon,
		() => buildHomePrompt(ctx, 'choose'),
	)
	const webmcpBtn = option(
		'prompt-home-webmcp',
		HOME_PRESET_META.webmcp.title,
		HOME_PRESET_META.webmcp.shortLabel,
		HOME_PRESET_META.webmcp.icon,
		() => buildHomePrompt(ctx, 'webmcp'),
	)
	const connectBtn = option(
		'prompt-home-connect',
		'Connect to your agent',
		'MCP setup',
		'terminal',
		() => buildConnectMcpPrompt(ctx),
	)
	const openLlms = h(
		'a',
		{ class: 'agent-link', href: llmsHref, target: '_blank', rel: 'noopener' },
		icon('isolate'),
		'Open llms.txt',
	)
	commands.push({
		id: 'open-llms-txt',
		label: 'Open llms.txt',
		icon: 'isolate',
		keywords: 'agent markdown catalog index llms',
		run: () => window.open(llmsHref, '_blank', 'noopener'),
	})
	const toolsBtn = h(
		'button',
		{ type: 'button', class: 'agent-link', onclick: () => ctx.openDrawer('webmcp', toolsBtn) },
		icon('agent'),
		'Agent tools',
	)

	const toggle = h(
		'button',
		{
			type: 'button',
			class: `${buttonClass} agent-toggle`,
			'aria-label': 'Copy prompt options',
			'aria-expanded': 'false',
			'aria-controls': menuId,
		},
		icon('chevron'),
	)
	const menu = h(
		'div',
		{ class: 'agent-prompts', id: menuId, hidden: true },
		h('span', { class: 'agent-sublabel' }, 'Copy prompt'),
		overviewBtn,
		chooseBtn,
		webmcpBtn,
		connectBtn,
		openLlms,
		toolsBtn,
	)
	const el = h('div', { class: 'agent-split home-agent-split' }, primary, toggle, menu, status)
	const setOpen = (open: boolean) => {
		menu.hidden = !open
		toggle.setAttribute('aria-expanded', String(open))
	}
	toggle.addEventListener('click', () => setOpen(Boolean(menu.hidden)))
	const dismiss = () => {
		setOpen(false)
		toggle.focus()
	}
	menu.addEventListener('click', event => {
		if (event.target instanceof Node && toolsBtn.contains(event.target)) {
			setOpen(false)
			return
		}
		dismiss()
	})
	el.addEventListener('keydown', event => {
		if (event.key === 'Escape' && !menu.hidden) {
			event.preventDefault()
			dismiss()
		}
	})
	const outside = (event: Event) => {
		if (!menu.hidden && event.target instanceof Node && !el.contains(event.target)) setOpen(false)
	}
	const onBlur = () => {
		if (!menu.hidden) setOpen(false)
	}
	document.addEventListener('pointerdown', outside)
	document.addEventListener('focusin', outside)
	window.addEventListener('blur', onBlur)
	cleanups.push(
		() => document.removeEventListener('pointerdown', outside),
		() => document.removeEventListener('focusin', outside),
		() => window.removeEventListener('blur', onBlur),
	)
	return { el, actions: () => commands }
}

export function createAgentRail(
	ctx: Ctx,
	doc: ShellDoc,
	article: HTMLElement,
	cleanups: (() => void)[],
	loadSources: () => Promise<boolean> | undefined,
): AgentRail {
	let focused: Specimen | null = null
	const resolve = () => focused ?? ctx.active() ?? null
	const status = h('span', { class: 'sr-only', role: 'status' })
	const pageUrl = new URL(ctx.url(doc.page), location.href).href
	const raw = ctx.url(docMarkdownPathOf(doc))

	// Clipboard writes must start in the click gesture, even while the mirror is loading.
	let published: string | null = null
	let loading = false
	async function prefetch() {
		loading = true
		try {
			const text = await ctx.fetchText(raw)
			if (text.trim()) published = text
		} catch {
		} finally {
			loading = false
		}
	}
	void prefetch()
	const page = () => {
		if (!published && !loading) void prefetch()
		return published ?? buildDocMarkdown(doc, article, ctx, { includeLive: false })
	}
	async function copyMarkdown(specimen: Specimen | null, prefix = '') {
		const markdown = () => prefix + (specimen ? buildExampleMarkdown(doc, specimen) : page())
		const pending = specimen || (!published && ctx.specimens.size > 0) ? loadSources() : undefined
		if (!pending) return copyText(markdown())
		const text = pending.then(loaded => {
			if (!loaded) throw new Error('Could not load example sources')
			return markdown()
		})
		return copyText(text)
	}

	const label = h('span', { class: 'agent-action-label' }, 'Copy for agent')
	const check = icon('check')
	check.classList.add('copy-check')
	const primary = h(
		'button',
		{ type: 'button', class: 'button primary small agent-btn', 'aria-label': 'Copy for agent' },
		icon('copy'),
		check,
		label,
	)
	let copySeq = 0
	let resetTimer: ReturnType<typeof setTimeout> | undefined
	cleanups.push(() => clearTimeout(resetTimer))
	const resetCopy = () => {
		delete primary.dataset['copied']
		label.textContent = 'Copy for agent'
	}

	async function copyForAgent(
		specimen: Specimen | null,
		shortLabel: string,
		prefix = '',
		description = shortLabel,
	) {
		const seq = ++copySeq
		const message =
			prefix || specimen || published
				? description + ' copied to clipboard'
				: loading
					? 'Copied fallback Markdown (raw .md still loading)'
					: 'Copied fallback Markdown (raw .md unavailable)'
		try {
			await copyMarkdown(specimen, prefix)
		} catch {
			if (seq !== copySeq) return
			clearTimeout(resetTimer)
			resetCopy()
			status.textContent = 'Could not copy to clipboard'
			return
		}
		if (seq !== copySeq || !primary.isConnected) return
		status.textContent = message
		primary.dataset['copied'] = 'true'
		label.textContent = 'Copied · ' + shortLabel
		clearTimeout(resetTimer)
		resetTimer = setTimeout(resetCopy, 1800)
	}
	const copyFocused = () => {
		const specimen = resolve()
		void copyForAgent(specimen, specimen ? 'Example' : 'Page')
	}
	primary.addEventListener('click', copyFocused)

	const commands: AgentAction[] = []
	const prompt = (
		id: string,
		title: string,
		shortLabel: string,
		iconName: IconName,
		text: () => string,
	) => {
		const name = 'Copy prompt: ' + title
		const run = () => void copyForAgent(resolve(), shortLabel, text() + '\n\n', title + ' prompt')
		commands.push({ id, label: name, icon: iconName, keywords: 'agent prompt ' + doc.title, run })
		return h(
			'button',
			{ type: 'button', class: 'agent-prompt-btn', 'aria-label': name, onclick: run },
			icon(iconName),
			h('span', { class: 'agent-action-label' }, title),
		)
	}
	const use = prompt('prompt-use-app', 'Use in my app', 'Use in app', 'code', () =>
		buildUseInAppPrompt(doc),
	)
	commands.push({
		id: 'copy-page',
		label: 'Copy page for agent',
		icon: 'copy',
		keywords: 'agent markdown context docs',
		run: () => void copyForAgent(null, 'Full page'),
	})
	const remix = prompt('prompt-remix', "Remix to my app's taste", 'Remix', 'controls', () =>
		buildRemixTastePrompt(doc, resolve(), pageUrl),
	)
	const live = liveSpecimen(ctx, null)
	if (live)
		commands.push({
			id: 'prompt-webmcp',
			label: 'Copy prompt: Inspect via WebMCP',
			icon: 'agent',
			keywords: 'agent tools live',
			run: () => void copy(copyText(buildWebMcpPrompt(doc, liveSpecimen(ctx, resolve()), pageUrl))),
		})
	const audit = prompt('prompt-a11y', 'Audit & fix accessibility', 'A11y audit', 'a11y', () =>
		buildAuditA11yPrompt(doc, resolve(), pageUrl),
	)
	const tests = prompt('prompt-tests', 'Write specs & tests', 'Tests', 'interact', () =>
		buildSpecsAndTestsPrompt(doc),
	)
	if (doc.examples.length)
		commands.push({
			id: 'copy-example',
			label: 'Copy focused example',
			icon: 'copy',
			keywords: 'agent example props source',
			run: copyFocused,
		})
	const openRaw = h(
		'a',
		{ class: 'agent-link', href: raw, target: '_blank', rel: 'noopener', 'data-doc-raw': true },
		icon('isolate'),
		'Open raw Markdown',
	)
	commands.push({
		id: 'open-doc-markdown',
		label: 'Open raw Markdown',
		icon: 'isolate',
		keywords: 'agent markdown source',
		run: () => window.open(raw, '_blank', 'noopener'),
	})
	const pkg = doc.package
	if (pkg)
		commands.push({
			id: 'copy-package',
			label: 'Copy package name (' + pkg + ')',
			icon: 'copy',
			keywords: 'agent package import install npm',
			run: () => void copy(copyText(pkg)),
		})
	async function copy(write: Promise<void>) {
		try {
			await write
			status.textContent = 'Copied to clipboard'
		} catch {
			status.textContent = 'Could not copy to clipboard'
		}
	}

	const toggle = h(
		'button',
		{
			type: 'button',
			class: 'button primary small agent-toggle',
			'aria-label': 'Copy prompt options',
			'aria-expanded': 'false',
			'aria-controls': 'agent-options',
		},
		icon('chevron'),
	)
	const menu = h(
		'div',
		{ class: 'agent-prompts', id: 'agent-options', hidden: true },
		h('span', { class: 'agent-sublabel' }, 'Copy prompt'),
		use,
		remix,
		audit,
		tests,
		doc.examples.length
			? h(
					'button',
					{ type: 'button', class: 'agent-prompt-btn', onclick: copyFocused },
					icon('copy'),
					'Copy focused example',
				)
			: null,
		openRaw,
	)
	const split = h('div', { class: 'agent-split' }, primary, toggle, menu)
	const setOpen = (open: boolean) => {
		menu.hidden = !open
		toggle.setAttribute('aria-expanded', String(open))
	}
	toggle.addEventListener('click', () => setOpen(Boolean(menu.hidden)))
	const dismiss = () => {
		setOpen(false)
		toggle.focus()
	}
	menu.addEventListener('click', dismiss)
	split.addEventListener('keydown', event => {
		if (event.key === 'Escape' && !menu.hidden) {
			event.preventDefault()
			dismiss()
		}
	})
	const outside = (event: Event) => {
		if (!menu.hidden && event.target instanceof Node && !split.contains(event.target))
			setOpen(false)
	}
	document.addEventListener('pointerdown', outside)
	document.addEventListener('focusin', outside)
	cleanups.push(
		() => document.removeEventListener('pointerdown', outside),
		() => document.removeEventListener('focusin', outside),
	)
	const tools = h(
		'button',
		{ type: 'button', class: 'agent-link', onclick: () => ctx.openDrawer('webmcp', tools) },
		icon('agent'),
		live ? 'Agent tools / Live remix' : 'Agent tools',
	)
	const el = h(
		'aside',
		{ class: 'agent-rail', 'aria-label': 'Copy for agent' },
		h(
			'div',
			{ class: 'agent-card compact' },
			split,
			tools,
			live
				? h('p', { class: 'agent-cue' }, 'Ask your AI agent to remix or test this live via WebMCP.')
				: null,
			status,
		),
	)
	return {
		el,
		actions: () => commands,
		setFocusedExample(id) {
			focused = id ? (ctx.specimens.get(id) ?? null) : null
		},
	}
}
