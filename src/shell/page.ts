import { isObject } from '../util.js'
import { normalizeBasePath } from '../base-path.js'
import { isId } from '../ids.js'
import { isHttpOrigin } from '../runtime/protocol.js'
import {
	SKILLS_OVERVIEW_ID,
	type ShellData,
	type ShellPage,
	isHomePromptPreset,
} from '../shell-data.js'
import { isValidEditorRoot } from './editor.js'

const isSlug = isId
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const isOptionalText = (v: unknown) => v === null || typeof v === 'string'

function isMetadataEntries(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.every(
			entry =>
				Array.isArray(entry) &&
				entry.length === 2 &&
				typeof entry[0] === 'string' &&
				typeof entry[1] === 'string',
		)
	)
}

function isSkill(value: unknown): boolean {
	if (!isObject(value) || typeof value['name'] !== 'string' || !SKILL_NAME.test(value['name']))
		return false
	if (
		value['name'].length > 64 ||
		typeof value['source'] !== 'string' ||
		!isMetadataEntries(value['metadata'])
	)
		return false
	return ['install', 'license', 'compatibility', 'allowedTools'].every(key =>
		isOptionalText(value[key]),
	)
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function isSafeHomeActionHref(value: unknown): value is string {
	if (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARS.test(value)) return false
	if (value.startsWith('//')) return false
	if (value.startsWith('#')) return /^#[^\s#]+$/.test(value)
	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
		try {
			const parsed = new URL(value)
			return (
				(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
				parsed.username === '' &&
				parsed.password === ''
			)
		} catch {
			return false
		}
	}
	return true
}

function isHome(value: unknown): boolean {
	if (!isObject(value)) return false
	if (!isOptionalText(value['eyebrow']) || !isOptionalText(value['install'])) return false
	const heroLayout = value['heroLayout']
	if (heroLayout !== undefined && heroLayout !== 'split' && heroLayout !== 'stacked') return false
	const actions = value['actions']
	if (!Array.isArray(actions) || actions.length > 3) return false
	return actions.every(action => {
		if (!isObject(action)) return false
		if (typeof action['label'] !== 'string' || action['label'].trim() === '') return false
		const hasHref = action['href'] !== undefined
		const hasPrompt = action['prompt'] !== undefined
		if (hasHref === hasPrompt) return false
		return hasPrompt ? isHomePromptPreset(action['prompt']) : isSafeHomeActionHref(action['href'])
	})
}

const isRoot = (root: string) => /^(?:\.\.\/)*$/.test(root) || normalizeBasePath(root) === root
const DEV_TOKEN_RE = /^[0-9a-f]{32,128}$/

export function decodePage(value: unknown): ShellPage | null {
	if (!isObject(value)) return null
	const { doc, root, dataVersion, dev, devRoot, previewOrigin, devToken } = value
	if (doc !== null && !isSlug(doc)) return null
	if (typeof root !== 'string' || !isRoot(root)) return null
	if (typeof dataVersion !== 'string' || !/^[0-9a-f]{1,64}$/.test(dataVersion)) return null
	if (dev !== undefined && typeof dev !== 'boolean') return null
	if (devRoot !== undefined && (typeof devRoot !== 'string' || !isValidEditorRoot(devRoot))) {
		return null
	}
	if (previewOrigin !== undefined && (dev !== true || !isHttpOrigin(previewOrigin))) return null
	if (
		devToken !== undefined &&
		(dev !== true || typeof devToken !== 'string' || !DEV_TOKEN_RE.test(devToken))
	) {
		return null
	}
	return {
		doc,
		root,
		dataVersion,
		...(dev !== undefined ? { dev } : {}),
		...(devRoot !== undefined ? { devRoot } : {}),
		...(previewOrigin !== undefined ? { previewOrigin } : {}),
		...(devToken !== undefined ? { devToken } : {}),
	}
}

export function isShellData(value: unknown): value is ShellData {
	if (!isObject(value) || value['schema'] !== 1 || typeof value['title'] !== 'string') return false
	const { docs, examples } = value
	if (!Array.isArray(docs) || !isObject(examples)) return false
	for (const [id, example] of Object.entries(examples)) {
		if (!isSlug(id) || !isObject(example) || example['id'] !== id || !isSlug(example['doc']))
			return false
		if (example['links'] !== undefined && example['links'] !== 'simulate') return false
		if (example['wrap'] !== undefined && typeof example['wrap'] !== 'boolean') return false
		if (typeof example['title'] !== 'string' || !Array.isArray(example['variants'])) return false
		if (
			example['chrome'] !== undefined &&
			example['chrome'] !== 'default' &&
			example['chrome'] !== 'frameless'
		)
			return false
	}
	const docIds = new Set<string>()
	for (const doc of docs) {
		if (!isObject(doc) || !isSlug(doc['id']) || typeof doc['title'] !== 'string') return false
		if (doc['group'] !== undefined && typeof doc['group'] !== 'string') return false
		if (doc['package'] !== undefined && typeof doc['package'] !== 'string') return false
		const { category, tags } = doc
		if (category !== undefined && (typeof category !== 'string' || !category.trim())) return false
		if (
			tags !== undefined &&
			(!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string' && tag.trim()))
		)
			return false
		if (doc['kind'] === 'skill') {
			if (doc['id'] === SKILLS_OVERVIEW_ID) {
				if (doc['skill'] !== null) return false
				if (doc['skillsInstall'] !== undefined && !isOptionalText(doc['skillsInstall']))
					return false
			} else if (!isSkill(doc['skill'])) return false
		} else if (doc['kind'] === 'home') {
			if (!isHome(doc['home'])) return false
		} else if (doc['kind'] !== 'component') {
			return false
		}
		if (docIds.has(doc['id'])) return false
		docIds.add(doc['id'])
		const refs = doc['examples']
		if (!Array.isArray(refs) || !refs.every(ref => isSlug(ref) && Object.hasOwn(examples, ref)))
			return false
	}
	return Object.values(examples).every(e => isObject(e) && docIds.has(String(e['doc'])))
}
