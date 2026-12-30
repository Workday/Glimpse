import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { CACHE_DIR, type ResolvedConfig } from './config.js'
import { GlimpseError, throwIfAborted } from './errors.js'
import { isWithin, toPosix } from './paths.js'
import { CODE_ONLY_FRAMEWORKS, type ResolvedRenderer } from './renderers/index.js'

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git'])
const MAX_DEPTH = 64
export const SKILLS_DIR = 'skills'
export const SKILL_FILE = 'SKILL.md'
export const HOME_FILE = 'index.glimpse.md'
export const SKILLS_HOME_FILE = 'skills/index.glimpse.md'

export const isSkillPath = (rel: string) => rel === SKILL_FILE || rel.endsWith('/' + SKILL_FILE)
export const isHomePath = (rel: string) => rel === HOME_FILE
export const isSkillsHomePath = (rel: string) => rel === SKILLS_HOME_FILE

const skillsEnabled = (config: ResolvedConfig) =>
	Boolean(config.skills && (config.skills === true || config.skills.length > 0))

async function walk(
	config: ResolvedConfig,
	start: string,
	skipDir: (name: string) => boolean,
	signal: AbortSignal | undefined,
	keep: (rel: string, name: string) => boolean,
): Promise<string[]> {
	const skipDirs = new Set([config.outDir, config.cacheDir, path.join(config.root, CACHE_DIR)])
	const found: string[] = []
	const stack: [string, number][] = [[start, 0]]
	while (stack.length > 0) {
		throwIfAborted(signal)
		const [dir, depth] = stack.pop() ?? [start, 0]
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (!skipDir(entry.name) && !skipDirs.has(full) && depth < MAX_DEPTH)
					stack.push([full, depth + 1])
			} else if (entry.isFile() && keep(toPosix(path.relative(config.root, full)), entry.name)) {
				found.push(full)
			}
		}
	}
	return found.toSorted()
}

export async function discoverDocs(
	config: ResolvedConfig,
	signal?: AbortSignal,
): Promise<string[]> {
	const include = config.include.map(globToRegExp)
	const exclude = config.exclude.map(globToRegExp)
	const hasSkills = skillsEnabled(config)
	return walk(
		config,
		config.root,
		name => IGNORED_DIRS.has(name),
		signal,
		rel =>
			!isHomePath(rel) &&
			!(hasSkills && isSkillsHomePath(rel)) &&
			!isSkillPath(rel) &&
			include.some(r => r.test(rel)) &&
			!exclude.some(r => r.test(rel)),
	)
}

export async function discoverHome(
	config: ResolvedConfig,
	signal?: AbortSignal,
): Promise<string | null> {
	throwIfAborted(signal)
	const exclude = config.exclude.map(globToRegExp)
	if (exclude.some(r => r.test(HOME_FILE))) return null
	const file = path.join(config.root, HOME_FILE)
	if (!(await lstat(file).catch(() => null))?.isFile()) return null
	return file
}

export async function discoverSkillsHome(
	config: ResolvedConfig,
	signal?: AbortSignal,
): Promise<string | null> {
	throwIfAborted(signal)
	if (!skillsEnabled(config)) return null
	const exclude = config.exclude.map(globToRegExp)
	if (exclude.some(r => r.test(SKILLS_HOME_FILE))) return null
	const file = path.join(config.root, SKILLS_HOME_FILE)
	if (!(await lstat(file).catch(() => null))?.isFile()) return null
	return file
}

export async function discoverSkills(
	config: ResolvedConfig,
	signal?: AbortSignal,
): Promise<string[]> {
	const { skills } = config
	if (!skills || (skills !== true && skills.length === 0)) return []
	const defaults = skills === true
	const dir = defaults ? path.join(config.root, SKILLS_DIR) : config.root
	if (defaults && !(await lstat(dir).catch(() => null))?.isDirectory()) return []
	const patterns = defaults ? ['skills/*/SKILL.md'] : typeof skills === 'string' ? [skills] : skills
	const include = patterns.map(globToRegExp)
	const exclude = config.exclude.map(globToRegExp)
	return walk(
		config,
		dir,
		name => IGNORED_DIRS.has(name) || name.startsWith('.'),
		signal,
		(rel, name) =>
			name === SKILL_FILE && include.some(r => r.test(rel)) && !exclude.some(r => r.test(rel)),
	)
}

function globToRegExp(glob: string): RegExp {
	let re = ''
	let braces = 0
	glob = glob.replaceAll('\\', '/').replace(/^\.\//, '')
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] ?? ''
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				const slash = glob[i + 2] === '/'
				re += slash ? '(?:.*/)?' : '.*'
				i += slash ? 2 : 1
			} else {
				re += '[^/]*'
			}
		} else if (ch === '?') re += '[^/]'
		else if (ch === '{') {
			braces++
			re += '(?:'
		} else if (ch === '}' && braces > 0) {
			braces--
			re += ')'
		} else if (ch === ',' && braces > 0) re += '|'
		else re += ch.replace(/[.+^$()|[\]\\]/g, '\\$&')
	}
	if (braces > 0) throw new GlimpseError(`Unbalanced "{" in glob ${JSON.stringify(glob)}`)
	return new RegExp(`^${re}$`)
}

export interface Variant {
	framework: string
	file: string
	relFile: string
	renderer?: ResolvedRenderer
}

interface Suffix {
	suffix: string
	framework: string
	renderer?: ResolvedRenderer
}

function suffixTable(renderers: ResolvedRenderer[]): Suffix[] {
	const table: Suffix[] = []
	for (const renderer of renderers.toReversed()) {
		for (const suffix of renderer.extensions)
			table.push({ suffix, framework: renderer.id, renderer })
	}
	for (const fw of CODE_ONLY_FRAMEWORKS) {
		for (const suffix of fw.extensions) table.push({ suffix, framework: fw.id })
	}
	return table.toSorted((a, b) => b.suffix.length - a.suffix.length)
}

export function matchFramework(
	fileName: string,
	stem: string,
	renderers: ResolvedRenderer[],
): Suffix | undefined {
	if (!fileName.startsWith(stem)) return undefined
	const rest = fileName.slice(stem.length)
	return suffixTable(renderers).find(s => s.suffix === rest)
}

export async function discoverVariants(src: string, config: ResolvedConfig): Promise<Variant[]> {
	const info = await stat(src).catch(() => undefined)
	const candidates: { file: string; match: Suffix }[] = []
	const consider = (file: string, stem: string) => {
		const match = matchFramework(path.basename(file), stem, config.renderers)
		if (match) candidates.push({ file, match })
	}

	if (info?.isFile()) {
		const name = path.basename(src)
		const match = suffixTable(config.renderers).find(
			s => name.endsWith(s.suffix) && name.length > s.suffix.length,
		)
		if (!match)
			throw new GlimpseError(
				`No renderer or known framework for ${toPosix(path.relative(config.root, src))}`,
			)
		candidates.push({ file: src, match })
	} else {
		const dir = path.dirname(src)
		const stem = path.basename(src)
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			if (entry.isFile() || entry.isSymbolicLink()) consider(path.join(dir, entry.name), stem)
		}
		if (info?.isDirectory()) {
			for (const entry of await readdir(src, { withFileTypes: true })) {
				if (entry.isFile() || entry.isSymbolicLink()) consider(path.join(src, entry.name), 'index')
			}
		}
		const frameworks: { id: string; extensions: readonly string[]; renderer?: ResolvedRenderer }[] =
			[
				...config.renderers.map(renderer => ({
					id: renderer.id,
					extensions: renderer.extensions,
					renderer,
				})),
				...CODE_ONLY_FRAMEWORKS.filter(fw => !config.renderers.some(r => r.id === fw.id)),
			]
		for (const fw of frameworks) {
			const fwDir = path.join(dir, fw.id)
			for (const entry of await readdir(fwDir, { withFileTypes: true }).catch(() => [])) {
				if (!entry.isFile() && !entry.isSymbolicLink()) continue
				const plain = fw.extensions.map(ext => ext.replace(`.${fw.id}.`, '.'))
				const suffix = [...new Set([...fw.extensions, ...plain])]
					.filter(ext => entry.name === stem + ext)
					.toSorted((x, y) => y.length - x.length)[0]
				if (suffix) {
					const match = {
						suffix,
						framework: fw.id,
						...(fw.renderer ? { renderer: fw.renderer } : {}),
					}
					candidates.push({ file: path.join(fwDir, entry.name), match })
				}
			}
		}
	}

	const byFramework = new Map<string, Variant>()
	for (const { file, match } of candidates) {
		const real = await realpath(file)
		const relFile = toPosix(path.relative(config.root, real))
		if (!isWithin(config.root, real))
			throw new GlimpseError(`Example resolves outside the project root: ${relFile}`)
		if (!(await stat(real)).isFile()) continue
		const existing = byFramework.get(match.framework)
		if (existing) {
			throw new GlimpseError(
				`Ambiguous ${match.framework} variants: ${existing.relFile} and ${relFile} (rename or point src at one file)`,
			)
		}
		byFramework.set(match.framework, {
			framework: match.framework,
			file: real,
			relFile,
			...(match.renderer ? { renderer: match.renderer } : {}),
		})
	}
	if (byFramework.size === 0) {
		throw new GlimpseError(
			`No example files found for src ${toPosix(path.relative(config.root, src))}`,
		)
	}
	const order = [...config.renderers.map(r => r.id), ...CODE_ONLY_FRAMEWORKS.map(f => f.id)]
	return [...byFramework.values()].toSorted(
		(a, b) =>
			Number(!!b.renderer) - Number(!!a.renderer) ||
			order.indexOf(a.framework) - order.indexOf(b.framework),
	)
}
