import { realpathSync } from 'node:fs'
import path from 'node:path'
import { sha256 } from './cache.js'
import type { ResolvedConfig } from './config.js'
import {
	type Control,
	type ControlImportResolver,
	createProjectTypeResolver,
	extractControls,
} from './controls.js'
import {
	type Variant,
	discoverDocs,
	discoverHome,
	discoverSkills,
	discoverSkillsHome,
	discoverVariants,
} from './discover.js'
import { GlimpseError, throwIfAborted } from './errors.js'
import { siteUrl } from './html.js'
import { boundId } from './ids.js'
import {
	type CatalogFence,
	type CatalogKind,
	type CatalogLayout,
	type GlimpseFence,
	type Heading,
	type LinkResolver,
	type LinkTarget,
	isMap,
	parseMarkdown,
	safeUrl,
	slugify,
} from './markdown.js'
import {
	MAX_ASSET_BYTES,
	isWithin,
	readBytesInside,
	readFileInside,
	readRegularFileInside,
	resolveInside,
	toPosix,
} from './paths.js'
import {
	type DocKind,
	HOME_PROMPT_PRESETS,
	type HomePromptPreset,
	LLMS_FILE,
	SKILLS_OVERVIEW_ID,
	SKILLS_PAGE,
	docMarkdownPathOf,
	docPageOf,
	isHomePromptPreset,
} from './shell-data.js'
import { type Skill, installCommand, parseSkill, repoInstallCommand, skillSource } from './skill.js'
import { type SpecDoc, extractSpecDoc } from './spec-doc.js'
import type { YamlValue } from './yaml.js'

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico'])

export const MAX_TOTAL_DOC_ASSET_BYTES = 100 * 1024 * 1024

export interface DocAsset {
	file: string
	output: string
	hash: string
	size: number
}

export interface ExampleVariant extends Variant {
	source: string
	controls: Control[]
}

export interface Example {
	id: string
	docId: string
	title: string
	fence: GlimpseFence
	src: string
	variants: ExampleVariant[]
	primary: string | undefined
}

export interface SkillDoc extends Skill {
	install: string | null
	/** The exact bytes of `SKILL.md`, emitted unmodified. */
	raw: Buffer
}

export type ResolvedHomeAction =
	| {
			label: string
			href: string
			markdownHref: string
	  }
	| {
			label: string
			prompt: HomePromptPreset
	  }

export type HeroLayout = 'split' | 'stacked'

export interface HomeDoc {
	eyebrow: string | null
	install: string | null
	heroLayout: HeroLayout
	actions: ResolvedHomeAction[]
}

export interface ResolvedCatalog {
	line: number
	kind: CatalogKind
	layout: CatalogLayout
	docs: Doc[]
}

export interface Doc {
	id: string
	kind: DocKind
	file: string
	relFile: string
	title: string
	frontmatter: { [key: string]: YamlValue }
	source: string
	html: string
	headings: Heading[]
	examples: Example[]
	specDocs: SpecDoc[]
	catalogs: ResolvedCatalog[]
	assets: DocAsset[]
	markdownLinks: ReadonlyMap<string, string>
	markdownImages: ReadonlyMap<string, string>
	dependencies: string[]
	skill: SkillDoc | null
	skillsInstall?: string | null
	home: HomeDoc | null
}

export interface Project {
	/** Components in path order, then skills by title, matching the sidebar. */
	docs: Doc[]
	examples: Example[]
	dependencies: string[]
	/** Broken links tolerated because `strictLinks` was off. */
	warnings: string[]
}

export interface LoadProjectOptions {
	signal?: AbortSignal | undefined
	/** Fail on links that escape the project or miss their target (default `true`). */
	strictLinks?: boolean
}

interface PageRef {
	id: string
	kind: DocKind
}

const componentId = (relFile: string) =>
	boundId(slugify(relFile.replace(/\.glimpse\.md$|\.md$/, '')) || 'doc', relFile)
const skillId = (file: string) => `skill-${path.basename(path.dirname(file))}`

export async function loadProject(
	config: ResolvedConfig,
	{ signal, strictLinks = true }: LoadProjectOptions = {},
): Promise<Project> {
	const [componentFiles, skillFiles, homeFile, skillsHomeFile] = await Promise.all([
		discoverDocs(config, signal),
		discoverSkills(config, signal),
		discoverHome(config, signal),
		discoverSkillsHome(config, signal),
	])
	const pages = new Map<string, PageRef>([
		...componentFiles.map((f): [string, PageRef] => [
			f,
			{ id: componentId(relOf(config, f)), kind: 'component' },
		]),
		...skillFiles.map((f): [string, PageRef] => [f, { id: skillId(f), kind: 'skill' }]),
		...(skillsHomeFile
			? [[skillsHomeFile, { id: SKILLS_OVERVIEW_ID, kind: 'skill' }] as [string, PageRef]]
			: []),
		...(homeFile
			? [
					[homeFile, { id: componentId(relOf(config, homeFile)), kind: 'home' }] as [
						string,
						PageRef,
					],
				]
			: []),
	])
	const problems: string[] = []
	const fragments = new Map<string, { id: string; anchor: string }>()
	let source: Promise<string | null> | undefined
	const skillContext: SkillContext = {
		source: () => (source ??= skillSource(config.root, signal)),
	}
	const resolveImport = createProjectTypeResolver(config.root)
	const hasSkillsOverview = Boolean(skillsHomeFile || skillFiles.length > 0)
	const load = (
		file: string,
		kind: DocKind,
		catalogDocs?: readonly Doc[],
		skillsOverview = false,
	) => {
		const markdownLinks = new Map<string, string>()
		const pageRef = pages.get(file)
		const resolveLink = linkResolver(
			config,
			file,
			kind,
			pageRef?.id ?? (skillsOverview ? SKILLS_OVERVIEW_ID : componentId(relOf(config, file))),
			pages,
			fragments,
			problems,
			strictLinks,
			markdownLinks,
			skillsOverview,
			hasSkillsOverview,
		)
		return loadDoc(
			file,
			config,
			kind,
			resolveLink,
			markdownLinks,
			skillContext,
			pages,
			resolveImport,
			catalogDocs,
			skillsOverview,
		)
	}
	const [components, skills] = await Promise.all([
		Promise.all(componentFiles.map(file => load(file, 'component'))),
		Promise.all(skillFiles.map(file => load(file, 'skill'))),
	])
	throwIfAborted(signal)
	const names = new Map<string, string>()
	for (const doc of skills) {
		const name = doc.skill?.name ?? ''
		const other = names.get(name)
		if (other)
			throw new GlimpseError(`Skills ${other} and ${doc.relFile} both use the name "${name}"`)
		names.set(name, doc.relFile)
	}
	const sortedSkills = skills.toSorted(
		(a, b) =>
			a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) ||
			a.id.localeCompare(b.id, 'en'),
	)
	const catalogDocs = [...components, ...sortedSkills]
	const skillsOverview = skillsHomeFile
		? await load(skillsHomeFile, 'skill', catalogDocs, true)
		: sortedSkills.length > 0
			? createSkillsOverviewDoc(config, sortedSkills, await skillContext.source())
			: null
	throwIfAborted(signal)
	const homeCatalogDocs = [...catalogDocs, ...(skillsOverview ? [skillsOverview] : [])]
	const home = homeFile ? await load(homeFile, 'home', homeCatalogDocs) : null
	throwIfAborted(signal)
	const docs = [
		...(home ? [home] : []),
		...components,
		...sortedSkills,
		...(skillsOverview ? [skillsOverview] : []),
	]
	const byId = new Map<string, Doc>()
	for (const doc of docs) {
		const other = byId.get(doc.id)?.relFile
		if (other) throw new GlimpseError(`Docs ${other} and ${doc.relFile} both map to id "${doc.id}"`)
		byId.set(doc.id, doc)
	}
	for (const [label, { id, anchor }] of fragments) {
		const target = byId.get(id)
		if (
			!target?.headings.some(h => h.id === anchor) &&
			!target?.examples.some(e => e.id === anchor)
		)
			problems.push(label + ' points to a missing fragment')
	}
	if (strictLinks && problems.length > 0) {
		const count = `${problems.length} broken link${problems.length === 1 ? '' : 's'}`
		throw new GlimpseError(`${count}:\n${problems.map(p => `  ${p}`).join('\n')}`)
	}
	const dependencies = [...new Set(docs.flatMap(d => d.dependencies))].toSorted()
	return { docs, examples: docs.flatMap(d => d.examples), dependencies, warnings: problems }
}

const relOf = (config: ResolvedConfig, file: string) => toPosix(path.relative(config.root, file))

function createSkillsOverviewDoc(
	config: ResolvedConfig,
	skills: Doc[],
	sourceRepo: string | null,
): Doc {
	const count = `${skills.length} Agent ${skills.length === 1 ? 'Skill' : 'Skills'}`
	const description = `${count} for ${config.title} — installable workflows and guidelines for AI coding agents.`
	const source = '# Skills\n\n```glimpse-catalog\nkind: skill\nlayout: grid\n```\n'
	return {
		id: SKILLS_OVERVIEW_ID,
		kind: 'skill',
		file: '',
		relFile: '',
		title: 'Skills',
		frontmatter: { title: 'Skills', description },
		source,
		html: '<div class="glimpse-catalog-slot" data-glimpse-catalog="0"></div>\n',
		headings: [],
		examples: [],
		specDocs: [],
		catalogs: [{ line: 3, kind: 'skill', layout: 'grid', docs: skills }],
		assets: [],
		markdownLinks: new Map(),
		markdownImages: new Map(),
		dependencies: [],
		skill: null,
		skillsInstall: repoInstallCommand(sourceRepo),
		home: null,
	}
}

function linkResolver(
	config: ResolvedConfig,
	file: string,
	kind: DocKind,
	currentId: string,
	pages: ReadonlyMap<string, PageRef>,
	fragments: Map<string, { id: string; anchor: string }>,
	problems: string[],
	strict: boolean,
	markdownLinks: Map<string, string>,
	isSkillsOverviewDoc = false,
	hasSkillsOverview = false,
): LinkResolver {
	const docDir = path.dirname(file)
	const relFile = relOf(config, file)
	const depth = kind === 'home' ? 0 : 1
	const isRawSkill = kind === 'skill' && !isSkillsOverviewDoc
	const currentMdDir = path.posix.dirname(docMarkdownPathOf({ id: currentId, kind }))
	const fail = (url: string, reason: string): LinkTarget | null => {
		problems.push(`${relFile}: ${JSON.stringify(url)} ${reason}`)
		return strict ? null : { broken: `Broken link: ${reason}` }
	}
	const pageHref = (rawUrl: string, target: PageRef, suffix: string) => {
		const hash = suffix.indexOf('#')
		const fragment = hash === -1 ? '' : suffix.slice(hash)
		if (fragment.length > 1 && (kind === 'component' || isSkillsOverviewDoc)) {
			try {
				fragments.set(relFile + ': ' + JSON.stringify(rawUrl), {
					id: target.id,
					anchor: decodeURIComponent(fragment.slice(1)),
				})
			} catch {
				return fail(rawUrl, 'is not a valid fragment')
			}
		}
		if (rawUrl.startsWith('#') || rawUrl.startsWith('?')) return { href: rawUrl }
		const targetMd = docMarkdownPathOf(target)
		const relMd = path.posix.relative(currentMdDir, targetMd)
		const mdTarget = config.basePath
			? siteUrl(config, depth, targetMd)
			: relMd.startsWith('.')
				? relMd
				: `./${relMd}`
		markdownLinks.set(rawUrl, `${mdTarget}${suffix}`)
		return { href: `${siteUrl(config, depth, docPageOf(target))}${suffix}` }
	}
	return url => {
		const href = safeUrl(url)
		if (href === null) return null
		if (href === '' || /^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(href)) return { href }
		const cut = url.search(/[?#]/)
		const suffix = cut === -1 ? '' : url.slice(cut)
		let decoded: string
		try {
			decoded = decodeURIComponent(cut === -1 ? url : url.slice(0, cut))
		} catch {
			return fail(url, 'is not a valid URL')
		}
		if (decoded === '') {
			const current = pages.get(file)
			return current && suffix ? pageHref(url, current, suffix) : { href }
		}
		if (
			!isRawSkill &&
			(decoded === '../index.html' || (decoded === './index.html' && kind === 'home'))
		)
			return { href }
		if (
			!isRawSkill &&
			hasSkillsOverview &&
			(decoded === '../skills/index.html' ||
				decoded === '../skills/' ||
				(kind === 'home' &&
					(decoded === './skills/index.html' ||
						decoded === 'skills/index.html' ||
						decoded === './skills/' ||
						decoded === 'skills/')))
		)
			return pageHref(url, { id: SKILLS_OVERVIEW_ID, kind: 'skill' }, suffix)
		const target = decoded.startsWith('/')
			? path.join(config.root, decoded)
			: path.resolve(docDir, decoded)
		if (decoded.includes('\0') || !isWithin(config.root, target))
			return fail(url, 'escapes the project root')
		const direct = pages.get(target)
		if (direct) return pageHref(url, direct, suffix)
		let real: string
		try {
			real = realpathSync(target)
		} catch {
			return fail(url, 'points to a missing file')
		}
		if (!isWithin(config.root, real)) return fail(url, 'resolves outside the project root')
		const linked = pages.get(real)
		if (linked) return pageHref(url, linked, suffix)
		return isRawSkill ? { file: relOf(config, real) } : { href }
	}
}

interface SkillContext {
	source(): Promise<string | null>
}

const HOME_FRONTMATTER_KEYS = new Set([
	'title',
	'description',
	'eyebrow',
	'actions',
	'install',
	'heroLayout',
])
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/

function failHomeFrontmatter(message: string): never {
	throw new GlimpseError(`Invalid home frontmatter: ${message}`)
}

function validateHomeFrontmatter(
	frontmatter: { [key: string]: YamlValue },
	config: ResolvedConfig,
	pages: ReadonlyMap<string, PageRef>,
	catalogDocs: readonly Doc[],
): HomeDoc {
	for (const key of Object.keys(frontmatter)) {
		if (!HOME_FRONTMATTER_KEYS.has(key)) failHomeFrontmatter(`unknown key "${key}"`)
	}
	const singleLineField = (key: 'title' | 'eyebrow' | 'install'): string | null => {
		const value = frontmatter[key]
		if (value === undefined) return null
		if (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARS.test(value.trim())) {
			return failHomeFrontmatter(`"${key}" must be a non-empty single-line string`)
		}
		return value.trim()
	}
	singleLineField('title')
	const eyebrow = singleLineField('eyebrow')
	const install = singleLineField('install')

	const rawDescription = frontmatter['description']
	if (rawDescription !== undefined) {
		if (
			typeof rawDescription !== 'string' ||
			rawDescription.trim() === '' ||
			NON_NEWLINE_CONTROL_CHARS.test(rawDescription)
		) {
			failHomeFrontmatter('"description" must be a non-empty string')
		}
	}

	const rawActions = frontmatter['actions']
	const actions: ResolvedHomeAction[] = []
	if (rawActions !== undefined) {
		if (!Array.isArray(rawActions) || rawActions.length < 1 || rawActions.length > 3) {
			return failHomeFrontmatter(
				'"actions" must be a list of 1 to 3 { label, href } or { label, prompt } items',
			)
		}
		const docsByPage = new Map(catalogDocs.map(doc => [docPageOf(doc), doc]))
		for (let i = 0; i < rawActions.length; i++) {
			const item = rawActions[i]
			if (!isMap(item))
				return failHomeFrontmatter(
					`actions[${i}] must be a { label, href } or { label, prompt } mapping`,
				)
			for (const key of Object.keys(item)) {
				if (key !== 'label' && key !== 'href' && key !== 'prompt') {
					return failHomeFrontmatter(`actions[${i}] has unknown key "${key}"`)
				}
			}
			const label = item['label']
			const rawHref = item['href']
			const rawPrompt = item['prompt']
			if (typeof label !== 'string' || label.trim() === '' || CONTROL_CHARS.test(label.trim())) {
				return failHomeFrontmatter(`actions[${i}].label must be a non-empty single-line string`)
			}
			if (rawHref !== undefined && rawPrompt !== undefined) {
				return failHomeFrontmatter(`actions[${i}] cannot specify both "href" and "prompt"`)
			}
			if (rawPrompt !== undefined) {
				if (!isHomePromptPreset(rawPrompt)) {
					return failHomeFrontmatter(
						`actions[${i}].prompt must be one of ${HOME_PROMPT_PRESETS.map(p => `"${p}"`).join(', ')}`,
					)
				}
				actions.push({ label: label.trim(), prompt: rawPrompt })
				continue
			}
			if (typeof rawHref !== 'string' || rawHref.trim() === '' || CONTROL_CHARS.test(rawHref)) {
				return failHomeFrontmatter(
					`actions[${i}].href must be a non-empty URL without control characters`,
				)
			}
			const resolved = resolveHomeActionHref(rawHref.trim(), config, pages, docsByPage, msg =>
				failHomeFrontmatter(`actions[${i}].href ${msg}`),
			)
			actions.push({ label: label.trim(), ...resolved })
		}
	}

	const rawHeroLayout = frontmatter['heroLayout']
	let heroLayout: HeroLayout = 'split'
	if (rawHeroLayout !== undefined) {
		if (rawHeroLayout !== 'split' && rawHeroLayout !== 'stacked') {
			return failHomeFrontmatter('"heroLayout" must be "split" or "stacked"')
		}
		heroLayout = rawHeroLayout
	}

	return { eyebrow, install, heroLayout, actions }
}

function resolveHomeActionHref(
	href: string,
	config: ResolvedConfig,
	pages: ReadonlyMap<string, PageRef>,
	docsByPage: ReadonlyMap<string, Doc>,
	fail: (message: string) => never,
): { href: string; markdownHref: string } {
	if (href.startsWith('//')) return fail('protocol-relative URLs ("//") are not allowed')
	if (href.startsWith('#')) {
		if (!/^#[^\s#]+$/.test(href)) return fail(`invalid fragment ${JSON.stringify(href)}`)
		return { href, markdownHref: href }
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
		let parsed: URL
		try {
			parsed = new URL(href)
		} catch {
			return fail(`is not a valid URL (${JSON.stringify(href)})`)
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return fail(`scheme "${parsed.protocol}" is not allowed (only http: and https:)`)
		}
		if (parsed.username !== '' || parsed.password !== '') {
			return fail('URLs with embedded credentials are not allowed')
		}
		return { href, markdownHref: href }
	}
	if (href.startsWith('/')) {
		return fail(
			`must be a #fragment, relative doc/llms.txt path, or http(s) URL (got ${JSON.stringify(href)})`,
		)
	}
	const hash = href.indexOf('#')
	const fragment = hash === -1 ? '' : href.slice(hash)
	if (fragment !== '' && !/^#[^\s#]+$/.test(fragment)) {
		return fail(`invalid fragment in ${JSON.stringify(href)}`)
	}
	const withoutHash = hash === -1 ? href : href.slice(0, hash)
	if (withoutHash.includes('?')) {
		return fail(`query strings are not allowed on relative action hrefs (${JSON.stringify(href)})`)
	}
	let decoded: string
	try {
		decoded = decodeURIComponent(withoutHash)
	} catch {
		return fail(`is not a valid URL (${JSON.stringify(href)})`)
	}
	if (decoded === '' || decoded.includes('\0')) {
		return fail(`is not a valid relative path (${JSON.stringify(href)})`)
	}
	const normalized = decoded.replace(/^\.\//, '')
	if (normalized === LLMS_FILE) {
		return {
			href: `${siteUrl(config, 0, LLMS_FILE)}${fragment}`,
			markdownHref: `${config.basePath ? siteUrl(config, 0, LLMS_FILE) : `./${LLMS_FILE}`}${fragment}`,
		}
	}
	const byPage =
		docsByPage.get(normalized) ??
		(normalized === 'skills' || normalized === 'skills/' ? docsByPage.get(SKILLS_PAGE) : undefined)
	if (byPage) {
		return {
			href: `${siteUrl(config, 0, docPageOf(byPage))}${fragment}`,
			markdownHref: `${config.basePath ? siteUrl(config, 0, docMarkdownPathOf(byPage)) : `./${docMarkdownPathOf(byPage)}`}${fragment}`,
		}
	}
	const target = path.resolve(config.root, decoded)
	if (!isWithin(config.root, target)) {
		return fail(`escapes the project root (${JSON.stringify(href)})`)
	}
	let ref = pages.get(target)
	if (!ref) {
		try {
			const real = realpathSync(target)
			if (isWithin(config.root, real)) ref = pages.get(real)
		} catch {}
	}
	if (ref && ref.kind !== 'home') {
		return {
			href: `${siteUrl(config, 0, docPageOf(ref))}${fragment}`,
			markdownHref: `${config.basePath ? siteUrl(config, 0, docMarkdownPathOf(ref)) : `./${docMarkdownPathOf(ref)}`}${fragment}`,
		}
	}
	return fail(`must point to a known doc or ${LLMS_FILE} (got ${JSON.stringify(href)})`)
}

function resolveCatalogs(
	fences: readonly CatalogFence[],
	catalogDocs: readonly Doc[],
): ResolvedCatalog[] {
	const byRelFile = new Map(catalogDocs.filter(doc => doc.relFile).map(doc => [doc.relFile, doc]))
	return fences.map(fence => {
		if (!fence.include) {
			return {
				line: fence.line,
				kind: fence.kind,
				layout: fence.layout,
				docs: catalogDocs.filter(
					doc => doc.kind === fence.kind && (fence.kind !== 'skill' || doc.skill !== null),
				),
			}
		}
		const docs: Doc[] = []
		for (const rel of fence.include) {
			const target = byRelFile.get(rel)
			if (!target) {
				throw new GlimpseError(
					`Invalid glimpse-catalog block at line ${fence.line}: unknown doc "${rel}"`,
				)
			}
			if (target.kind !== fence.kind || (fence.kind === 'skill' && target.skill === null)) {
				throw new GlimpseError(
					`Invalid glimpse-catalog block at line ${fence.line}: "${rel}" is a ${target.kind}, expected ${fence.kind}`,
				)
			}
			docs.push(target)
		}
		return { line: fence.line, kind: fence.kind, layout: fence.layout, docs }
	})
}

async function resolveDocImages(
	images: readonly string[],
	docDir: string,
	config: ResolvedConfig,
	depth: number,
): Promise<{ rewritten: Map<string, string>; assets: DocAsset[] }> {
	const rewritten = new Map<string, string>()
	const byOutput = new Map<string, DocAsset>()
	for (const url of new Set(images)) {
		const href = safeUrl(url)
		if (href === null || href === '' || /^(?:\/|#|[a-z][a-z0-9+.-]*:)/i.test(href)) continue
		const cut = href.search(/[?#]/)
		const rawPath = cut === -1 ? href : href.slice(0, cut)
		const suffix = cut === -1 ? '' : href.slice(cut)
		if (rawPath === '') continue
		let decoded: string
		try {
			decoded = decodeURIComponent(rawPath)
		} catch {
			throw new GlimpseError(`Invalid image URL: ${JSON.stringify(url)}`)
		}
		const absPath = await resolveInside(config.root, docDir, decoded, `image "${url}"`)
		const ext = path.extname(absPath).toLowerCase()
		if (!IMAGE_EXTENSIONS.has(ext)) {
			throw new GlimpseError(`Unsupported image type for ${JSON.stringify(url)}`)
		}
		const data = await readRegularFileInside(config.root, absPath, MAX_ASSET_BYTES)
		if (!data) {
			throw new GlimpseError(`Image not found or exceeds size limit: ${JSON.stringify(url)}`)
		}
		const hash = sha256(data)
		const stem = slugify(path.basename(absPath, ext)) || 'image'
		const output = `assets/md-${stem}-${hash.slice(0, 16)}${ext}`
		const existing = byOutput.get(output)
		if (existing && existing.hash !== hash) {
			throw new GlimpseError(`Image output collision at ${output}`)
		}
		if (!existing) byOutput.set(output, { file: absPath, output, hash, size: data.byteLength })
		rewritten.set(url, `${siteUrl(config, depth, output)}${suffix}`)
	}
	return { rewritten, assets: [...byOutput.values()] }
}

async function loadDoc(
	file: string,
	config: ResolvedConfig,
	kind: DocKind,
	resolveLink: LinkResolver,
	markdownLinks: Map<string, string>,
	skillContext: SkillContext,
	pages: ReadonlyMap<string, PageRef>,
	resolveImport: ControlImportResolver,
	catalogDocs: readonly Doc[] = [],
	isSkillsOverviewDoc = false,
): Promise<Doc> {
	const relFile = relOf(config, file)
	const depth = kind === 'home' ? 0 : 1
	try {
		const raw = await readBytesInside(config.root, file)
		const markdown = raw.toString('utf8')
		const docDir = path.dirname(file)
		const parseOpts = {
			glimpseFences: kind === 'component' || kind === 'home' || isSkillsOverviewDoc,
			catalogFences: kind === 'home' || isSkillsOverviewDoc,
			resolveLink,
		}
		let parsed = parseMarkdown(markdown, parseOpts)
		const { rewritten, assets } =
			parsed.images.length > 0
				? await resolveDocImages(parsed.images, docDir, config, depth)
				: { rewritten: new Map<string, string>(), assets: [] }
		if (rewritten.size > 0) {
			parsed = parseMarkdown(markdown, {
				...parseOpts,
				resolveImage: url => rewritten.get(url) ?? safeUrl(url),
			})
		}
		if (kind === 'skill' && !isSkillsOverviewDoc) {
			const skill = parseSkill(parsed.frontmatter, path.basename(path.dirname(file)))
			const install = installCommand(
				skill,
				skill.metadata['install']?.trim() ? null : await skillContext.source(),
			)
			return {
				id: skillId(file),
				kind,
				file,
				relFile,
				title: parsed.title ?? skill.name,
				frontmatter: parsed.frontmatter,
				source: markdown,
				html: parsed.html,
				headings: parsed.headings,
				examples: [],
				specDocs: [],
				catalogs: [],
				assets,
				markdownLinks,
				markdownImages: rewritten,
				dependencies: [...new Set(assets.map(a => a.file))].toSorted(),
				skill: { ...skill, install, raw },
				home: null,
			}
		}
		const home =
			kind === 'home'
				? validateHomeFrontmatter(parsed.frontmatter, config, pages, catalogDocs)
				: null
		const catalogs =
			kind === 'home' || isSkillsOverviewDoc
				? resolveCatalogs(parsed.catalogFences, catalogDocs)
				: []
		const id = isSkillsOverviewDoc ? SKILLS_OVERVIEW_ID : componentId(relFile)
		let skillsInstall: string | null | undefined
		if (isSkillsOverviewDoc) {
			const rawInstall = parsed.frontmatter['install']
			if (rawInstall !== undefined) {
				if (typeof rawInstall !== 'string' || CONTROL_CHARS.test(rawInstall.trim())) {
					throw new GlimpseError(
						'Invalid skills overview frontmatter: "install" must be a single-line string',
					)
				}
				skillsInstall = rawInstall.trim() || null
			} else {
				skillsInstall = repoInstallCommand(await skillContext.source())
			}
		}
		const usedIds = new Set<string>()
		const [examples, specDocs] = await Promise.all([
			Promise.all(
				parsed.fences.map(async fence => {
					const srcAbs = await resolveInside(config.root, docDir, fence.src, `src "${fence.src}"`)
					const variants = await discoverVariants(srcAbs, config)
					const name = fence.title ?? path.basename(fence.src).replace(/\..*$/, '')
					return {
						fence,
						src: toPosix(path.relative(config.root, srcAbs)),
						title: name,
						slug: slugify(name) || 'example',
						variants: await Promise.all(
							variants.map(async v => {
								const source = await readFileInside(config.root, v.file)
								return {
									...v,
									source,
									controls: extractControls(source, v.file, { resolveImport }),
								}
							}),
						),
					}
				}),
			),
			Promise.all(
				parsed.specFences.map(async fence => ({
					...(await extractSpecDoc({
						root: config.root,
						docDir,
						from: fence.from,
						...(fence.title !== undefined ? { title: fence.title } : {}),
						...(fence.filter !== undefined ? { filter: fence.filter } : {}),
					})),
					line: fence.line,
				})),
			),
		])
		const dependencies = [
			...new Set([...specDocs.flatMap(s => s.files), ...assets.map(a => a.file)]),
		].toSorted()
		return {
			id,
			kind,
			file,
			relFile,
			title:
				(kind === 'home'
					? parsed.title?.trim() || config.title
					: isSkillsOverviewDoc
						? parsed.title?.trim() || 'Skills'
						: parsed.title) ?? id,
			frontmatter: parsed.frontmatter,
			source: markdown,
			html: parsed.html,
			headings: parsed.headings,
			examples: examples.map(({ slug, ...example }) => {
				const seed = `${relFile}#${example.fence.line}`
				const base = boundId(`${id}--${slug}`, seed)
				let exampleId = base
				for (let n = 2; usedIds.has(exampleId); n++)
					exampleId = boundId(`${base}-${n}`, `${seed}#${n}`)
				usedIds.add(exampleId)
				return {
					...example,
					id: exampleId,
					docId: id,
					primary: example.variants.find(v => v.renderer)?.framework,
				}
			}),
			specDocs,
			catalogs,
			assets,
			markdownLinks,
			markdownImages: rewritten,
			dependencies,
			skill: null,
			...(skillsInstall !== undefined ? { skillsInstall } : {}),
			home,
		}
	} catch (error) {
		if (error instanceof GlimpseError) throw new GlimpseError(`${relFile}: ${error.message}`)
		throw error
	}
}
