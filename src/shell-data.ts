import type { ResolvedConfig } from './config.js'
import type { Control } from './controls.js'
import type { Heading, InteractionState } from './markdown.js'
import type { Manifest } from './manifest.js'
import type { Project } from './project.js'
import { boundControls } from './runtime/protocol.js'
import { isObject } from './util.js'
import type { YamlValue } from './yaml.js'

export const SHELL_DATA_FILE = 'glimpse-data.json'
export const MANIFEST_FILE = 'glimpse-manifest.json'
export const LLMS_FILE = 'llms.txt'
export const HOME_PAGE = 'index.html'
export const HOME_MARKDOWN_PATH = 'index.md'
export const SKILLS_OVERVIEW_ID = 'skills--overview'
export const SKILLS_PAGE = 'skills/index.html'
export const SKILLS_MARKDOWN_PATH = 'skills/index.md'

export const isSkillsOverview = (doc: { id: string; kind: DocKind }) =>
	doc.kind === 'skill' && doc.id === SKILLS_OVERVIEW_ID

export const docPage = (docId: string) => `docs/${docId}.html`
export const docMarkdownPath = (docId: string) => `docs/${docId}.md`
export const docSourcePath = (docId: string) => `sources/${docId}.json`
export const docPageOf = (doc: { id: string; kind: DocKind }) =>
	doc.kind === 'home' ? HOME_PAGE : isSkillsOverview(doc) ? SKILLS_PAGE : docPage(doc.id)
export const docMarkdownPathOf = (doc: { id: string; kind: DocKind }) =>
	doc.kind === 'home'
		? HOME_MARKDOWN_PATH
		: isSkillsOverview(doc)
			? SKILLS_MARKDOWN_PATH
			: docMarkdownPath(doc.id)
export const skillRawPath = (name: string) => `skills/${name}/SKILL.md`
export const SHELL_DATA_SCHEMA = 1

export interface RelatedFile {
	path: string
	source: string
}

type VariantSource = string | { source: string; relatedFiles: RelatedFile[] }
export type DocSources = Record<string, Record<string, VariantSource>>

export const FRAMEWORK_LABELS: Record<string, string> = {
	react: 'React',
	wc: 'Web Components',
	html: 'HTML',
	vue: 'Vue',
	angular: 'Angular',
}

export const frameworkLabel = (framework: string) =>
	Object.hasOwn(FRAMEWORK_LABELS, framework)
		? (FRAMEWORK_LABELS[framework] ?? framework)
		: framework

export function formatComponentCardMeta(
	exampleCount: number,
	frameworks: readonly string[],
): string {
	const count = `${exampleCount} example${exampleCount === 1 ? '' : 's'}`
	const unique = [...new Set(frameworks)]
	return unique.length > 0 ? `${count} · ${unique.map(frameworkLabel).join(' · ')}` : count
}

export const skillBadgeText = (install: string | null) => (install ? 'Installable' : 'SKILL.md')

export function inlineCode(text: string): string {
	const ticks = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length))
	const fence = '`'.repeat(ticks + 1)
	const pad =
		text.startsWith('`') ||
		text.endsWith('`') ||
		(text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text))
	return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}

export type DocKind = 'component' | 'skill' | 'home'

/** Sidebar, overview, and palette order. */
export const DOC_SECTIONS = [
	{ kind: 'component', label: 'Components' },
	{ kind: 'skill', label: 'Skills' },
] as const satisfies readonly { kind: Exclude<DocKind, 'home'>; label: string }[]

export const HOME_PROMPT_PRESETS = ['overview', 'choose', 'webmcp'] as const
export type HomePromptPreset = (typeof HOME_PROMPT_PRESETS)[number]

export function isHomePromptPreset(value: unknown): value is HomePromptPreset {
	return typeof value === 'string' && (HOME_PROMPT_PRESETS as readonly string[]).includes(value)
}

export type HomeAction =
	| {
			label: string
			href: string
	  }
	| {
			label: string
			prompt: HomePromptPreset
	  }

export interface ShellHome {
	eyebrow: string | null
	install: string | null
	heroLayout?: 'split' | 'stacked'
	actions: HomeAction[]
}

export const docSectionId = (kind: DocKind): string => (kind === 'skill' ? 'skills' : 'components')

export function monogram(title: string): string {
	const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
	const [first = title, second] = words.map(word => Array.from(word))
	if (second) return `${first[0] ?? ''}${second[0] ?? ''}`.toUpperCase()
	const [initial = '', next = ''] = first
	return initial.toUpperCase() + next.toLowerCase()
}

export interface ShellSkill {
	name: string
	install: string | null
	license: string | null
	compatibility: string | null
	allowedTools: string | null
	/** Author-supplied `metadata` entries beyond `install`. */
	metadata: [string, string][]
	/** Verbatim `SKILL.md`, frontmatter included. */
	source: string
}

export interface ShellDoc {
	id: string
	kind: DocKind
	title: string
	description: string | null
	file: string
	page: string
	headings: Heading[]
	group?: string
	category?: string
	tags?: string[]
	package?: string
	meta: [string, string][]
	examples: string[]
	skill: ShellSkill | null
	skillsInstall?: string | null
	home?: ShellHome | null
}

export interface ShellVariant {
	framework: string
	file: string
	live: boolean
	source: string
	relatedFiles?: RelatedFile[]
	controls: Control[]
	css?: string | null
}

export interface ShellExample {
	id: string
	doc: string
	title: string
	height: string | null
	links?: 'simulate'
	chrome?: 'default' | 'frameless'
	wrap?: boolean
	primary: string | null
	states: InteractionState[]
	components?: string[]
	variants: ShellVariant[]
}

const COMPONENT_TAG_RE = /<([A-Z][\w.]*|[a-z][\w-]*-[\w-]+)/g

export function extractComponentNames(sources: Iterable<string>): string[] {
	const names = new Set<string>()
	for (const source of sources) {
		for (const match of source.matchAll(COMPONENT_TAG_RE)) {
			if (match[1]) names.add(match[1])
		}
	}
	return [...names]
}

export interface ShellData {
	schema: typeof SHELL_DATA_SCHEMA
	title: string
	docs: ShellDoc[]
	examples: Record<string, ShellExample>
}

export interface ShellPage {
	doc: string | null
	root: string
	dataVersion: string
	dev?: boolean
	devRoot?: string
	previewOrigin?: string
	devToken?: string
}

const MAX_META = 6
const MAX_META_VALUE = 120

function metaValue(value: YamlValue): string | null {
	if (typeof value === 'string') return value.trim() || null
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string'))
		return value.join(', ')
	return null
}

export function extractDocDescription(frontmatter: { [key: string]: YamlValue }): string | null {
	const { description } = frontmatter
	return typeof description === 'string' && description.trim() ? description.trim() : null
}

export function docGrouping(frontmatter: Record<string, YamlValue>) {
	const fields: Pick<ShellDoc, 'group' | 'package' | 'category' | 'tags'> = {}
	for (const [key, value] of Object.entries(frontmatter)) {
		if (
			key.toLowerCase() === 'tags' &&
			Array.isArray(value) &&
			value.every(tag => typeof tag === 'string')
		) {
			fields.tags = [...new Set(value.map(tag => tag.trim()).filter(Boolean))]
		}
		if (typeof value !== 'string' || !value.trim()) continue
		switch (key.toLowerCase()) {
			case 'category':
				fields.category = value.trim()
				break
			case 'group':
				fields.group = value.trim()
				break
			case 'package':
				fields.package = value.trim()
				break
			case 'pkg':
				fields.package ??= value.trim()
				break
		}
	}
	return fields
}

export function extractDocMeta(
	frontmatter: { [key: string]: YamlValue },
	isSkill: boolean,
): [string, string][] {
	if (isSkill) return []
	const meta: [string, string][] = []
	for (const [key, value] of Object.entries(frontmatter)) {
		if (
			['title', 'description', 'group', 'category', 'tags'].includes(key.toLowerCase()) ||
			meta.length >= MAX_META
		)
			continue
		const text = metaValue(value)
		if (text) meta.push([key, text.slice(0, MAX_META_VALUE)])
	}
	return meta
}

export function createShellData(
	project: Project,
	manifest: Manifest,
	config: ResolvedConfig,
): ShellData {
	const docs = project.docs.map((doc): ShellDoc => {
		const { skill, home } = doc
		return {
			id: doc.id,
			kind: doc.kind,
			title: doc.title,
			description: extractDocDescription(doc.frontmatter),
			file: doc.relFile,
			page: docPageOf(doc),
			headings: doc.headings,
			...docGrouping(doc.frontmatter),
			meta: extractDocMeta(doc.frontmatter, Boolean(skill || home || isSkillsOverview(doc))),
			examples: doc.examples.map(e => e.id),
			skill: skill && {
				name: skill.name,
				install: skill.install,
				license: skill.license,
				compatibility: skill.compatibility,
				allowedTools: skill.allowedTools,
				metadata: Object.entries(skill.metadata)
					.filter(([key, value]) => key !== 'install' && value.trim() !== '')
					.map(([key, value]): [string, string] => [key, value.trim()]),
				source: skill.raw.toString('utf8'),
			},
			...(doc.skillsInstall !== undefined ? { skillsInstall: doc.skillsInstall } : {}),
			...(home
				? {
						home: {
							eyebrow: home.eyebrow,
							install: home.install,
							...(home.heroLayout !== 'split' ? { heroLayout: home.heroLayout } : {}),
							actions: home.actions.map(action =>
								'prompt' in action
									? { label: action.label, prompt: action.prompt }
									: { label: action.label, href: action.href },
							),
						},
					}
				: {}),
		}
	})
	const examples: Record<string, ShellExample> = {}
	for (const example of project.examples) {
		const built = manifest.examples[example.id]
		const components = extractComponentNames(example.variants.map(v => v.source))
		examples[example.id] = {
			id: example.id,
			doc: example.docId,
			title: example.title,
			height: example.fence.height ?? null,
			links: example.fence.links,
			...(example.fence.chrome === 'frameless' ? { chrome: 'frameless' } : {}),
			...(example.fence.wrap === false ? { wrap: false } : {}),
			primary: example.primary ?? null,
			states: example.fence.states,
			...(components.length > 0 ? { components } : {}),
			variants: example.variants.map(v => {
				const variantCss = built?.variants[v.framework]?.css ?? null
				return {
					framework: v.framework,
					file: v.relFile,
					live: built?.variants[v.framework]?.live ?? false,
					source: v.source,
					controls: boundControls(v.controls),
					...(variantCss ? { css: variantCss } : {}),
				}
			}),
		}
	}
	return { schema: SHELL_DATA_SCHEMA, title: config.title, docs, examples }
}

export function serializeShellData(data: ShellData): string {
	const examples: Record<
		string,
		Omit<ShellExample, 'variants'> & { variants: Omit<ShellVariant, 'source' | 'relatedFiles'>[] }
	> = {}
	for (const [id, example] of Object.entries(data.examples)) {
		examples[id] = {
			...example,
			variants: example.variants.map(
				({ source: _source, relatedFiles: _related, ...rest }) => rest,
			),
		}
	}
	return `${JSON.stringify({ ...data, examples })}\n`
}

export function createDocSources(
	project: Project,
	related: ReadonlyMap<string, RelatedFile[]>,
): Map<string, DocSources> {
	const byDoc = new Map<string, DocSources>()
	for (const doc of project.docs) {
		if (doc.examples.length === 0) continue
		const sources: DocSources = {}
		for (const example of doc.examples) {
			sources[example.id] = Object.fromEntries(
				example.variants.map(v => {
					const relatedFiles = related.get(v.relFile)
					return [v.framework, relatedFiles?.length ? { source: v.source, relatedFiles } : v.source]
				}),
			)
		}
		byDoc.set(doc.id, sources)
	}
	return byDoc
}

function isRelatedFile(value: unknown): value is RelatedFile {
	return isObject(value) && typeof value['path'] === 'string' && typeof value['source'] === 'string'
}

function isVariantSource(value: unknown): value is VariantSource {
	return (
		typeof value === 'string' ||
		(isObject(value) &&
			typeof value['source'] === 'string' &&
			Array.isArray(value['relatedFiles']) &&
			value['relatedFiles'].every(isRelatedFile))
	)
}

export function isDocSources(value: unknown): value is DocSources {
	return (
		isObject(value) &&
		Object.values(value).every(
			entry => isObject(entry) && Object.values(entry).every(isVariantSource),
		)
	)
}

export function fencedBlock(text: string, lang: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`{3,}/g)].map(m => m[0].length))
	const fence = '`'.repeat(Math.max(3, longest + 1))
	return `${fence}${lang}\n${text.trimEnd()}\n${fence}`
}

export function codeFenceLang(framework: string, file: string): string {
	const lower = file.toLowerCase()
	if (lower.endsWith('.tsx')) return 'tsx'
	if (/\.[mc]?ts$/.test(lower)) return 'ts'
	if (lower.endsWith('.jsx')) return 'jsx'
	if (/\.[mc]?js$/.test(lower)) return 'js'
	if (lower.endsWith('.vue')) return 'vue'
	if (lower.endsWith('.svelte')) return 'svelte'
	if (lower.endsWith('.html')) return 'html'
	if (lower.endsWith('.css')) return 'css'
	if (framework === 'react') return 'tsx'
	if (framework === 'wc') return 'ts'
	return framework || 'txt'
}

export function relatedMarkdown(
	variants: { file: string; relatedFiles?: RelatedFile[] }[],
): string[] {
	const included = new Set(variants.map(v => v.file))
	const blocks: string[] = []
	for (const variant of variants) {
		for (const { path, source } of variant.relatedFiles ?? []) {
			if (included.has(path)) continue
			included.add(path)
			blocks.push('### ' + inlineCode(path), fencedBlock(source, codeFenceLang('', path)))
		}
	}
	return blocks.length ? ['## Related files', ...blocks] : []
}
