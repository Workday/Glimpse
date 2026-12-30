import { execFile } from 'node:child_process'
import path from 'node:path'
import { GlimpseError, throwIfAborted } from './errors.js'
import { readRegularFileInside } from './paths.js'
import type { YamlValue } from './yaml.js'

export interface Skill {
	name: string
	description: string
	license: string | null
	compatibility: string | null
	allowedTools: string | null
	metadata: Record<string, string>
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_NAME = 64
const MAX_DESCRIPTION = 1024
const MAX_COMPATIBILITY = 500
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024

const invalid = (message: string) => new GlimpseError(`Invalid skill frontmatter: ${message}`)

function optionalString(value: YamlValue | undefined, key: string, max = Infinity): string | null {
	if (value === undefined || value === null) return null
	if (typeof value !== 'string' || value.trim() === '')
		throw invalid(`"${key}" must be a non-empty string`)
	if (value.length > max) throw invalid(`"${key}" must be at most ${max} characters`)
	return value.trim()
}

export function parseSkill(frontmatter: { [key: string]: YamlValue }, dirName: string): Skill {
	const { name, description, metadata } = frontmatter
	if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME || !NAME.test(name))
		throw invalid(
			`"name" must be 1-${MAX_NAME} lowercase letters, digits, and single hyphens, e.g. "pdf-processing"`,
		)
	if (name !== dirName)
		throw invalid(`"name" must match its parent directory "${dirName}" (got "${name}")`)
	if (typeof description !== 'string' || description.trim() === '')
		throw invalid('"description" is required and must be a non-empty string')
	if (description.length > MAX_DESCRIPTION)
		throw invalid(`"description" must be at most ${MAX_DESCRIPTION} characters`)
	const map: Record<string, string> = {}
	if (metadata !== undefined && metadata !== null) {
		if (typeof metadata !== 'object' || Array.isArray(metadata))
			throw invalid('"metadata" must map string keys to string values')
		for (const [key, value] of Object.entries(metadata)) {
			if (typeof value !== 'string')
				throw invalid(`"metadata.${key}" must be a string (quote it, e.g. ${key}: "1.0")`)
			map[key] = value
		}
	}
	return {
		name,
		description: description.trim(),
		license: optionalString(frontmatter['license'], 'license'),
		compatibility: optionalString(frontmatter['compatibility'], 'compatibility', MAX_COMPATIBILITY),
		allowedTools: optionalString(frontmatter['allowed-tools'], 'allowed-tools'),
		metadata: map,
	}
}

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/

/** `owner/repo` when `spec` cleanly names a github.com repository, otherwise `null`. */
export function githubRepo(spec: string): string | null {
	const text = spec.trim()
	let tail: string
	const prefixed = /^github:(\S+)$/.exec(text) ?? /^git@github\.com:(\S+)$/i.exec(text)
	if (prefixed?.[1]) tail = prefixed[1]
	else if (/^[^:/\s]+\/[^:/\s]+$/.test(text)) tail = text
	else {
		let url: URL
		try {
			url = new URL(text.replace(/^git\+/, ''))
		} catch {
			return null
		}
		const host = url.hostname.toLowerCase()
		if (
			!['https:', 'http:', 'git:', 'ssh:'].includes(url.protocol) ||
			(host !== 'github.com' && host !== 'www.github.com') ||
			url.port ||
			url.search ||
			url.hash
		)
			return null
		tail = url.pathname.slice(1)
	}
	const [owner = '', repo = '', ...rest] = tail
		.replace(/\/$/, '')
		.replace(/\.git$/, '')
		.split('/')
	if (rest.length > 0 || !GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo)) return null
	if (repo === '.' || repo === '..') return null
	return `${owner}/${repo}`
}

async function packageRepository(root: string): Promise<string | null> {
	const data = await readRegularFileInside(
		root,
		path.join(root, 'package.json'),
		MAX_PACKAGE_JSON_BYTES,
	)
	if (!data) return null
	try {
		const json: unknown = JSON.parse(data.toString('utf8'))
		const repository: unknown =
			typeof json === 'object' && json !== null ? Reflect.get(json, 'repository') : undefined
		if (typeof repository === 'string') return repository
		const url: unknown =
			typeof repository === 'object' && repository !== null
				? Reflect.get(repository, 'url')
				: undefined
		return typeof url === 'string' ? url : null
	} catch {
		return null
	}
}

const GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'XDG_CONFIG_HOME']

function gitOrigin(root: string, signal: AbortSignal | undefined): Promise<string | null> {
	const env = Object.fromEntries(
		GIT_ENV_KEYS.flatMap(key => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
	)
	return new Promise(resolve => {
		execFile(
			'git',
			['remote', 'get-url', 'origin'],
			{
				cwd: root,
				env,
				timeout: 5000,
				killSignal: 'SIGKILL',
				maxBuffer: 64 * 1024,
				windowsHide: true,
				...(signal ? { signal } : {}),
			},
			(error, stdout) => resolve(error ? null : stdout.trim() || null),
		)
	})
}

/** The `owner/repo` that `npx skills add` can install from, or `null` when not on github.com. */
export async function skillSource(root: string, signal?: AbortSignal): Promise<string | null> {
	throwIfAborted(signal)
	const declared = await packageRepository(root)
	if (declared !== null) return githubRepo(declared)
	const origin = await gitOrigin(root, signal)
	throwIfAborted(signal)
	return origin === null ? null : githubRepo(origin)
}

export function installCommand(skill: Skill, source: string | null): string | null {
	const declared = skill.metadata['install']?.trim()
	if (declared) return declared
	return source === null ? null : `npx skills add ${source} --skill ${skill.name}`
}

export function repoInstallCommand(source: string | null): string | null {
	return source === null ? null : `npx skills add ${source}`
}
