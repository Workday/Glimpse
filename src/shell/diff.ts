import { type DiffEntry, isRelativeUrl } from '../diff-report.js'

export type DiffViewMode = 'visual' | 'behavior'
export type DiffCompareMode = 'side' | 'swipe' | 'onion' | 'pixel'

export interface DiffPermalinkParams {
	active: boolean
	from: string | null
	entry: string | null
	env: string | null
	fw: string | null
	view: DiffViewMode | null
	mode: DiffCompareMode | null
	state: string | null
}

const DIFF_URL_PARAMS = ['diff', 'from', 'entry', 'env', 'fw', 'view', 'mode', 'state'] as const

function isCompareMode(value: string): value is DiffCompareMode {
	return value === 'side' || value === 'swipe' || value === 'onion' || value === 'pixel'
}

function nonEmptyParam(params: URLSearchParams, key: string): string | null {
	const value = params.get(key)?.trim() ?? ''
	return value.length > 0 ? value : null
}

export function parseDiffUrl(search: string | URLSearchParams): DiffPermalinkParams {
	const params = typeof search === 'string' ? new URLSearchParams(search) : search
	const rawView = nonEmptyParam(params, 'view')
	const rawMode = nonEmptyParam(params, 'mode')
	return {
		active: params.get('diff') === '1',
		from: nonEmptyParam(params, 'from'),
		entry: nonEmptyParam(params, 'entry'),
		env: nonEmptyParam(params, 'env'),
		fw: nonEmptyParam(params, 'fw'),
		view: rawView === 'visual' || rawView === 'behavior' ? rawView : null,
		mode: rawMode && isCompareMode(rawMode) ? rawMode : null,
		state: nonEmptyParam(params, 'state'),
	}
}

export function matchDiffLinkEntry(
	entries: readonly DiffEntry[],
	link: DiffPermalinkParams,
): DiffEntry | null {
	if (!link.entry) return null
	const sameExample = entries.filter(e => e.example === link.entry)
	if (sameExample.length === 0) return null
	if (link.env && link.fw) {
		const exact = sameExample.find(e => e.environment === link.env && e.framework === link.fw)
		if (exact) return exact
	}
	if (link.env) {
		const byEnv = sameExample.find(e => e.environment === link.env)
		if (byEnv) return byEnv
	}
	if (link.fw) {
		const byFw = sameExample.find(e => e.framework === link.fw)
		if (byFw) return byFw
	}
	return sameExample[0] ?? null
}

export function resolveDiffState(entry: DiffEntry | null, preferred?: string | null): string {
	if (!entry) return ''
	const states = entry.states ?? []
	const hasInitial = entry.visual !== null
	if (preferred !== undefined && preferred !== null) {
		if (preferred === '' && hasInitial) return ''
		if (preferred !== '' && states.some(s => s.name === preferred)) return preferred
	}
	if (!hasInitial || entry.visual?.before === entry.visual?.after) {
		const changed = states.find(
			s => s.status === 'failed' || s.visual.before !== s.visual.after,
		)?.name
		if (changed) return changed
		if (!hasInitial) return states[0]?.name ?? ''
	}
	return ''
}

export function buildDiffUrl(
	baseHref: string,
	state: {
		from?: string | null
		entry?: DiffEntry | null
		view?: DiffViewMode
		mode?: DiffCompareMode
		state?: string | null
	},
): string {
	const url = new URL(baseHref)
	url.hash = ''
	for (const key of DIFF_URL_PARAMS) url.searchParams.delete(key)
	url.searchParams.set('diff', '1')
	if (state.from) url.searchParams.set('from', state.from)
	if (state.entry) {
		url.searchParams.set('entry', state.entry.example)
		url.searchParams.set('env', state.entry.environment)
		url.searchParams.set('fw', state.entry.framework)
	}
	if (state.view === 'behavior') {
		url.searchParams.set('view', 'behavior')
	} else {
		if (state.mode) url.searchParams.set('mode', state.mode)
		if (state.state) url.searchParams.set('state', state.state)
	}
	return url.href
}

export function clearDiffUrl(baseHref: string, restoreHash = ''): string {
	const url = new URL(baseHref)
	for (const key of DIFF_URL_PARAMS) url.searchParams.delete(key)
	if (restoreHash) url.hash = restoreHash
	return url.href
}

export {
	DEFAULT_THRESHOLD,
	compareImages,
	pixelDiff,
	DIFF_FILE,
	RELEASES_FILE,
	type DiffEntry,
	type DiffReport,
	type DiffStatus,
	type ReleaseEntry,
	type ReleaseIndex,
	decodeDiffReport,
	decodeReleaseIndex,
	diffEntryId,
	isRelativeUrl,
	parseDiffEntryId,
	summarize,
} from '../diff-report.js'
export {
	type EntryImpact,
	type ExampleImpactGroup,
	type ImpactFinding,
	type ImpactTier,
	type ReleaseVerdict,
	analyzeEntryImpact,
	buildUpgradePrompt,
	groupExampleImpacts,
	summarizeReleaseVerdict,
} from '../diff-impact.js'

export function resolveSiteAsset(path: string, root: string, pageUrl: string): string | null {
	if (!isRelativeUrl(path)) return null
	try {
		const page = new URL(pageUrl)
		const siteRoot = new URL(root || '.', page)
		const url = new URL(path, siteRoot)
		if (url.origin !== page.origin || siteRoot.origin !== page.origin) return null
		return url.pathname.startsWith(siteRoot.pathname) ? url.href : null
	} catch {
		return null
	}
}

export function lineDiff(before: string, after: string): { kind: ' ' | '-' | '+'; text: string }[] {
	const a = before.split('\n')
	const b = after.split('\n')
	let prefix = 0
	const minLen = Math.min(a.length, b.length)
	while (prefix < minLen && a[prefix] === b[prefix]) prefix++
	let suffix = 0
	while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
		suffix++
	}
	const midA = a.slice(prefix, a.length - suffix)
	const midB = b.slice(prefix, b.length - suffix)
	const out: { kind: ' ' | '-' | '+'; text: string }[] = []
	for (let k = 0; k < prefix; k++) out.push({ kind: ' ', text: a[k] ?? '' })
	if (midA.length * midB.length > 4_000_000) {
		for (const text of midA) out.push({ kind: '-', text })
		for (const text of midB) out.push({ kind: '+', text })
	} else if (midA.length > 0 || midB.length > 0) {
		const table = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1))
		for (let i = midA.length - 1; i >= 0; i--) {
			for (let j = midB.length - 1; j >= 0; j--) {
				const row = table[i]
				const next = table[i + 1]
				if (!row || !next) continue
				row[j] =
					midA[i] === midB[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0)
			}
		}
		let i = 0
		let j = 0
		while (i < midA.length && j < midB.length) {
			if (midA[i] === midB[j]) {
				out.push({ kind: ' ', text: midA[i] ?? '' })
				i++
				j++
			} else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
				out.push({ kind: '-', text: midA[i++] ?? '' })
			} else {
				out.push({ kind: '+', text: midB[j++] ?? '' })
			}
		}
		while (i < midA.length) out.push({ kind: '-', text: midA[i++] ?? '' })
		while (j < midB.length) out.push({ kind: '+', text: midB[j++] ?? '' })
	}
	for (let k = a.length - suffix; k < a.length; k++) out.push({ kind: ' ', text: a[k] ?? '' })
	return out
}
