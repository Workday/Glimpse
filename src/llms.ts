import type { ResolvedConfig } from './config.js'
import type { Control } from './controls.js'
import { siteUrl } from './html.js'
import { FENCE_CLOSE, FENCE_OPEN, type InteractionStep, parseLink } from './markdown.js'
import { MANIFEST_FILE } from './manifest.js'
import type { Doc, Example, Project, ResolvedCatalog } from './project.js'
import { boundControls } from './runtime/protocol.js'
import {
	type RelatedFile,
	codeFenceLang,
	docGrouping,
	docMarkdownPathOf,
	fencedBlock,
	frameworkLabel,
	inlineCode,
	isSkillsOverview,
	relatedMarkdown,
} from './shell-data.js'
import type { SpecDoc, SpecNode } from './spec-doc.js'
import type { YamlValue } from './yaml.js'

const H1_HEADING = /^ {0,3}#(?:[ \t]+.*)?$/

const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

const escapeLinkLabel = (text: string): string => singleLine(text).replace(/([[\]])/g, '\\$1')

const formatLinkDest = (url: string): string => (/[\s()]/.test(url) ? `<${url}>` : url)

function rootLink(config: ResolvedConfig, target: string): string {
	const url = siteUrl(config, 0, target)
	return config.basePath ? url : `./${url}`
}

function descriptionOf(doc: Doc): string | null {
	if (doc.skill) return singleLine(doc.skill.description) || null
	const value = doc.frontmatter['description']
	return typeof value === 'string' && singleLine(value) !== '' ? singleLine(value) : null
}

function metaValue(value: YamlValue): string | null {
	if (typeof value === 'string') return singleLine(value) || null
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string'))
		return value.map(singleLine).filter(Boolean).join(', ') || null
	return null
}

export function renderLlmsTxt(project: Project, config: ResolvedConfig): string {
	const title = singleLine(config.title)
	const home = project.docs.find(d => d.kind === 'home')
	const components = project.docs.filter(d => d.kind === 'component')
	const skills = project.docs.filter(d => d.kind === 'skill' && d.skill !== null)
	const skillsOverview = project.docs.find(d => isSkillsOverview(d))
	const summary =
		components.length > 0 && skills.length > 0
			? `Component documentation, live examples, behavioral specifications, and agent skills for ${title}.`
			: skills.length > 0
				? `Agent skills documentation for ${title}.`
				: `Component documentation, live examples, and behavioral specifications for ${title}.`

	const sections: string[] = [`# ${title}`, `> ${summary}`]

	if (home) {
		const desc = descriptionOf(home)
		const href = rootLink(config, docMarkdownPathOf(home))
		sections.push(`- [Home](${href})${desc ? `: ${desc}` : ''}`)
	}

	if (components.length > 0) {
		const items = components.map(doc => {
			const desc = descriptionOf(doc)
			const href = rootLink(config, docMarkdownPathOf(doc))
			return `- [${escapeLinkLabel(doc.title)}](${href})${desc ? `: ${desc}` : ''}`
		})
		sections.push(`## Components\n\n${items.join('\n')}`)
	}

	if (skills.length > 0 || skillsOverview) {
		const items = skills.map(doc => {
			const desc = descriptionOf(doc)
			const href = rootLink(config, docMarkdownPathOf(doc))
			return `- [${escapeLinkLabel(doc.title)}](${href})${desc ? `: ${desc}` : ''}`
		})
		if (skillsOverview) {
			const desc = descriptionOf(skillsOverview)
			const href = rootLink(config, docMarkdownPathOf(skillsOverview))
			const label = /\boverview$/i.test(skillsOverview.title.trim())
				? skillsOverview.title
				: `${skillsOverview.title} Overview`
			items.push(`- [${escapeLinkLabel(label)}](${href})${desc ? `: ${desc}` : ''}`)
		}
		sections.push(`## Skills\n\n${items.join('\n')}`)
	}

	const machineItems: string[] = [
		`- [Glimpse Manifest](${rootLink(config, MANIFEST_FILE)}): Machine-readable index of docs, examples, controls, and build hashes.`,
		'- Discover live examples with WebMCP `glimpse_list_components`. In the browser console, use `await window.$glimpse.call("glimpse_list_components")`. Run `glimpse skill` for the complete workflow.',
	]
	sections.push(`## Machine-readable\n\n${machineItems.join('\n')}`)

	return `${sections.join('\n\n')}\n`
}

function formatControl(control: Control): string {
	const kind =
		control.type === 'select' && control.options && control.options.length > 0
			? control.options.map(option => JSON.stringify(option)).join(' | ')
			: control.type
	const details: string[] = []
	if (control.default !== undefined) details.push(`default: ${JSON.stringify(control.default)}`)
	if (control.attribute) details.push('attribute')
	const suffix = details.length > 0 ? ` (${details.join(', ')})` : ''
	const desc = control.description ? ` — ${singleLine(control.description)}` : ''
	return `- ${inlineCode(control.name)}: ${inlineCode(kind)}${suffix}${desc}`
}

function formatStep(step: InteractionStep): string {
	if ('click' in step) return `click ${JSON.stringify(step.click)}`
	if ('drag' in step) return `drag ${JSON.stringify(step.drag)}`
	if ('press' in step) return `press ${JSON.stringify(step.press)}`
	if ('waitFor' in step) return `waitFor ${JSON.stringify(step.waitFor)}`
	if ('type' in step) {
		return step.type.into !== undefined
			? `type ${JSON.stringify(step.type.text)} into ${JSON.stringify(step.type.into)}`
			: `type ${JSON.stringify(step.type.text)}`
	}
	return `act ${JSON.stringify(step.act)}`
}

function renderExampleMarkdown(example: Example): string {
	const blocks: string[] = [`### Example: ${singleLine(example.title)}`]
	for (const variant of example.variants) {
		const lang = codeFenceLang(variant.framework, variant.relFile)
		const variantParts: string[] = [
			`#### ${frameworkLabel(variant.framework)} (${inlineCode(variant.relFile)})`,
			fencedBlock(variant.source, lang),
		]
		const controls = boundControls(variant.controls)
		if (controls.length > 0) {
			variantParts.push(`Controls:\n${controls.map(formatControl).join('\n')}`)
		}
		blocks.push(variantParts.join('\n\n'))
	}
	if (example.fence.states.length > 0) {
		const stateLines = example.fence.states.map(state => {
			const steps = state.steps.map(formatStep).join(' -> ')
			return `- **${singleLine(state.name)}**: ${steps}`
		})
		blocks.push(`Interaction states:\n${stateLines.join('\n')}`)
	}
	return blocks.join('\n\n')
}

function renderSpecNodes(nodes: readonly SpecNode[], depth = 0): string[] {
	const lines: string[] = []
	for (const node of nodes) {
		const tags: string[] = []
		if (node.each) tags.push('each')
		if (node.status === 'skip') tags.push('skip')
		else if (node.status === 'todo') tags.push('todo')
		const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
		lines.push(`${'  '.repeat(depth)}- ${singleLine(node.title)}${suffix}`)
		if (node.kind === 'suite' && node.children.length > 0) {
			lines.push(...renderSpecNodes(node.children, depth + 1))
		}
	}
	return lines
}

function renderSpecMarkdown(spec: SpecDoc): string {
	const count = `${spec.total} ${spec.total === 1 ? 'spec' : 'specs'}`
	const header = `### Specs: ${singleLine(spec.title)} (${inlineCode(spec.source)}) — ${count}`
	if (spec.nodes.length === 0) return `${header}\n\nNo specifications found.`
	return `${header}\n\n${renderSpecNodes(spec.nodes).join('\n')}`
}

function stripFrontmatterAndLeadingH1(source: string): { lines: string[]; firstLine: number } {
	const lines = source.replace(/\r\n?/g, '\n').split('\n')
	let start = 0
	if (lines[0]?.trimEnd() === '---') {
		const close = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line))
		if (close !== -1) start = close + 1
	}
	while (start < lines.length && (lines[start] ?? '').trim() === '') start++
	if (start < lines.length && H1_HEADING.test(lines[start] ?? '')) {
		start++
		while (start < lines.length && (lines[start] ?? '').trim() === '') start++
	}
	return { lines: lines.slice(start), firstLine: start + 1 }
}

function rewriteMarkdownTargets(
	text: string,
	links: ReadonlyMap<string, string>,
	images: ReadonlyMap<string, string>,
): string {
	if (links.size === 0 && images.size === 0) return text
	let out = ''
	let i = 0
	while (i < text.length) {
		const ch = text[i] ?? ''
		if (ch === '\\' && i + 1 < text.length) {
			out += text.slice(i, i + 2)
			i += 2
			continue
		}
		if (ch === '`') {
			const run = /^`+/.exec(text.slice(i))?.[0] ?? '`'
			const close = text.indexOf(run, i + run.length)
			if (close !== -1 && text[close + run.length] !== '`') {
				out += text.slice(i, close + run.length)
				i = close + run.length
				continue
			}
			out += run
			i += run.length
			continue
		}
		if (ch === '!' && text[i + 1] === '[') {
			const img = parseLink(text, i + 1)
			if (img) {
				const target = images.get(img.url)
				if (target !== undefined) {
					const title = img.title === undefined ? '' : ` "${img.title}"`
					out += `![${img.label}](${formatLinkDest(target)}${title})`
					i = img.end
					continue
				}
			}
		}
		if (ch === '[') {
			const link = parseLink(text, i)
			if (link) {
				const target = links.get(link.url)
				const label = rewriteMarkdownTargets(link.label, links, images)
				if (target !== undefined || label !== link.label) {
					const dest = formatLinkDest(target ?? link.url)
					const title = link.title === undefined ? '' : ` "${link.title}"`
					out += `[${label}](${dest}${title})`
					i = link.end
					continue
				}
			}
		}
		out += ch
		i++
	}
	return out
}

function renderCatalogMarkdown(
	catalog: ResolvedCatalog,
	config?: ResolvedConfig,
	depth = 0,
): string {
	if (catalog.docs.length === 0) {
		return `No ${catalog.kind === 'skill' ? 'skills' : 'components'} found.`
	}
	return catalog.docs
		.map(target => {
			const mdPath = docMarkdownPathOf(target)
			const href = config?.basePath
				? siteUrl(config, depth, mdPath)
				: depth === 0
					? `./${mdPath}`
					: `${'../'.repeat(depth)}${mdPath}`
			const desc = descriptionOf(target)
			return `- [${escapeLinkLabel(target.title)}](${href})${desc ? `: ${desc}` : ''}`
		})
		.join('\n')
}

export function renderDocMarkdown(
	doc: Doc,
	config?: ResolvedConfig,
	related?: ReadonlyMap<string, RelatedFile[]>,
): string {
	if (doc.skill) {
		const text = doc.skill.raw.toString('utf8').replace(/\r\n?/g, '\n')
		return text.endsWith('\n') ? text : `${text}\n`
	}

	const skillsOverview = isSkillsOverview(doc)
	const depth = doc.kind === 'home' ? 0 : 1
	const headerBlocks: string[] = [`# ${singleLine(doc.title)}`]
	const description = descriptionOf(doc)
	if (description) headerBlocks.push(`> ${description}`)

	const metaLines: string[] = []
	if (doc.home) {
		if (doc.home.eyebrow) metaLines.push(`- Eyebrow: ${singleLine(doc.home.eyebrow)}`)
		if (doc.home.install) metaLines.push(`- Install: ${inlineCode(doc.home.install)}`)
		const linkActions = doc.home.actions.filter(
			(action): action is Extract<(typeof doc.home.actions)[number], { href: string }> =>
				'href' in action,
		)
		if (linkActions.length > 0) {
			const links = linkActions.map(
				action => `[${escapeLinkLabel(action.label)}](${formatLinkDest(action.markdownHref)})`,
			)
			metaLines.push(`- Actions: ${links.join(' · ')}`)
		}
	} else if (skillsOverview) {
		if (doc.skillsInstall) metaLines.push(`- Install: ${inlineCode(doc.skillsInstall)}`)
	} else {
		const pkg = docGrouping(doc.frontmatter).package
		if (pkg) metaLines.push(`- Package: ${inlineCode(singleLine(pkg))}`)
		for (const [key, value] of Object.entries(doc.frontmatter)) {
			if (key === 'title' || key === 'description' || /^(package|pkg)$/i.test(key)) continue
			const formatted = metaValue(value)
			if (formatted) metaLines.push(`- ${key}: ${formatted}`)
		}
	}
	if (doc.relFile) metaLines.push(`- Source: ${inlineCode(doc.relFile)}`)
	if (metaLines.length > 0) headerBlocks.push(metaLines.join('\n'))

	const { lines: bodyLines, firstLine } = stripFrontmatterAndLeadingH1(doc.source)
	const examplesByLine = new Map(doc.examples.map(example => [example.fence.line, example]))
	const specsByLine = new Map(
		doc.specDocs.flatMap(spec => (spec.line === undefined ? [] : [[spec.line, spec] as const])),
	)
	const catalogsByLine = new Map(doc.catalogs.map(catalog => [catalog.line, catalog]))
	const usedExamples = new Set<Example>()
	const usedSpecs = new Set<SpecDoc>()
	const usedCatalogs = new Set<ResolvedCatalog>()
	const out: string[] = []
	let i = 0
	while (i < bodyLines.length) {
		const line = bodyLines[i] ?? ''
		const fence = FENCE_OPEN.exec(line)
		if (fence && !(fence[2]?.startsWith('`') && fence[3]?.includes('`'))) {
			const [, , marker = '', info = ''] = fence
			let j = i + 1
			for (; j < bodyLines.length; j++) {
				const close = FENCE_CLOSE.exec(bodyLines[j] ?? '')
				if (close?.[1] && close[1][0] === marker[0] && close[1].length >= marker.length) break
			}
			const lang = info.trim().split(/\s+/)[0] ?? ''
			const sourceLine = firstLine + i
			if (lang === 'glimpse') {
				const example = examplesByLine.get(sourceLine)
				if (example) {
					usedExamples.add(example)
					if (out.length > 0 && out.at(-1) !== '') out.push('')
					out.push(renderExampleMarkdown(example))
					if (j + 1 < bodyLines.length && (bodyLines[j + 1] ?? '').trim() !== '') out.push('')
				}
				i = j + 1
				continue
			}
			if (lang === 'glimpse-spec') {
				const spec = specsByLine.get(sourceLine)
				if (spec) {
					usedSpecs.add(spec)
					if (out.length > 0 && out.at(-1) !== '') out.push('')
					out.push(renderSpecMarkdown(spec))
					if (j + 1 < bodyLines.length && (bodyLines[j + 1] ?? '').trim() !== '') out.push('')
				}
				i = j + 1
				continue
			}
			if (lang === 'glimpse-catalog' && (doc.kind === 'home' || skillsOverview)) {
				const catalog = catalogsByLine.get(sourceLine)
				if (catalog) {
					usedCatalogs.add(catalog)
					if (out.length > 0 && out.at(-1) !== '') out.push('')
					out.push(renderCatalogMarkdown(catalog, config, depth))
					if (j + 1 < bodyLines.length && (bodyLines[j + 1] ?? '').trim() !== '') out.push('')
				}
				i = j + 1
				continue
			}
			for (let k = i; k <= Math.min(j, bodyLines.length - 1); k++) {
				out.push(bodyLines[k] ?? '')
			}
			i = j + 1
			continue
		}
		out.push(rewriteMarkdownTargets(line, doc.markdownLinks, doc.markdownImages))
		i++
	}

	for (const example of doc.examples) {
		if (usedExamples.has(example)) continue
		if (out.length > 0 && out.at(-1) !== '') out.push('')
		out.push(renderExampleMarkdown(example))
	}
	for (const spec of doc.specDocs) {
		if (usedSpecs.has(spec)) continue
		if (out.length > 0 && out.at(-1) !== '') out.push('')
		out.push(renderSpecMarkdown(spec))
	}
	for (const catalog of doc.catalogs) {
		if (usedCatalogs.has(catalog)) continue
		if (out.length > 0 && out.at(-1) !== '') out.push('')
		out.push(renderCatalogMarkdown(catalog, config, depth))
	}

	const body = out.join('\n').trim()
	const sections = body ? [...headerBlocks, body] : headerBlocks
	if (related) {
		const variants = doc.examples.flatMap(e =>
			e.variants.map(v => ({
				file: v.relFile,
				relatedFiles: related.get(v.relFile),
			})),
		)
		sections.push(...relatedMarkdown(variants))
	}
	return `${sections.join('\n\n')}\n`
}
