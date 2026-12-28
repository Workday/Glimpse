import { MAX_STATES_PER_EXAMPLE } from './runtime/protocol.js'

export const DIFF_FILE = 'glimpse-diff.json'
export const RELEASES_FILE = 'glimpse-releases.json'

export interface ReleaseEntry {
	version: string
	date?: string
	file: string
	changed: number
	added: number
	removed: number
}

export interface ReleaseIndex {
	schema: 1
	head: { version: string; date?: string }
	releases: ReleaseEntry[]
}

export type DiffStatus = 'changed' | 'unchanged' | 'added' | 'removed'
export type DiffFormat = 'json' | 'markdown'
export const DIFF_FORMATS: readonly DiffFormat[] = ['json', 'markdown']
const STATUSES: readonly DiffStatus[] = ['changed', 'unchanged', 'added', 'removed']
const isStatus = (v: unknown): v is DiffStatus => STATUSES.some(s => s === v)

export function isDiffFormat(value: unknown): value is DiffFormat {
	return typeof value === 'string' && (DIFF_FORMATS as readonly string[]).includes(value)
}

export interface StateDiff {
	name: string
	status: 'passed' | 'failed' | 'removed'
	visual: { before: string | null; after: string | null }
}

export interface DiffEntry {
	states?: StateDiff[]
	failed?: true
	example: string
	framework: string
	environment: string
	status: DiffStatus
	visual: { before: string | null; after: string | null } | null
	behavior: { before: string; after: string } | null
}

const ENTRY_ID_SEP = '::'
const ENTRY_FRAMEWORK = /^[a-z][a-z0-9-]{0,31}$/
const ENTRY_ENVIRONMENT = /^[a-z0-9][a-z0-9-]{0,63}$/
const ENTRY_EXAMPLE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]+(?:-[a-z0-9]+)*)?$/

export function diffEntryId(
	entry: Pick<DiffEntry, 'example' | 'framework' | 'environment'>,
): string {
	return `${entry.example}${ENTRY_ID_SEP}${entry.framework}${ENTRY_ID_SEP}${entry.environment}`
}

export function parseDiffEntryId(
	id: string,
): Pick<DiffEntry, 'example' | 'framework' | 'environment'> | null {
	const parts = id.split(ENTRY_ID_SEP)
	if (parts.length !== 3) return null
	const [example = '', framework = '', environment = ''] = parts
	if (
		!ENTRY_EXAMPLE.test(example) ||
		!ENTRY_FRAMEWORK.test(framework) ||
		!ENTRY_ENVIRONMENT.test(environment)
	) {
		return null
	}
	return { example, framework, environment }
}

export interface DiffReport {
	captureVersion?: string
	chrome?: string | null
	threshold?: number
	base: string
	head: string
	entries: DiffEntry[]
}

export const MAX_DIFF_ENTRIES = 10_000
export const MAX_BEHAVIOR_TEXT = 200_000

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)
export const isLabel = (v: unknown): v is string =>
	typeof v === 'string' && v.length > 0 && v.length <= 200

export function isRelativeUrl(v: unknown): v is string {
	if (typeof v !== 'string' || v.length === 0 || v.length > 1000 || v !== v.trim()) return false
	// oxlint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f\\?#]/.test(v) || /%(?:2e|2f|5c)/i.test(v)) return false
	if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('/')) return false
	return v.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

function decodeVisual(value: unknown) {
	if (!isObject(value)) return null
	const { before = null, after = null } = value
	if ((before !== null && !isRelativeUrl(before)) || (after !== null && !isRelativeUrl(after)))
		return null
	return { before, after }
}

function decodeEntry(value: unknown): DiffEntry | null {
	if (!isObject(value)) return null
	const { example, framework, environment, status, visual, behavior, states, failed } = value
	if (!isLabel(example) || !isLabel(framework) || !isLabel(environment)) return null
	if (!isStatus(status) || (failed !== undefined && failed !== true)) return null
	const decodedVisual = decodeVisual(visual)
	if (visual !== undefined && visual !== null && !decodedVisual) return null
	const decodedStates: StateDiff[] = []
	if (states !== undefined) {
		if (!Array.isArray(states) || states.length > 2 * MAX_STATES_PER_EXAMPLE) return null
		const names = new Set<string>()
		let candidates = 0
		for (const state of states) {
			if (!isObject(state)) return null
			const { name, status: result } = state
			const pair = decodeVisual(state['visual'])
			if (
				!isLabel(name) ||
				names.has(name) ||
				!pair ||
				(result !== 'passed' && result !== 'failed' && result !== 'removed') ||
				(result === 'passed' && pair.after === null) ||
				(result === 'removed' && pair.after !== null)
			)
				return null
			if (result !== 'removed' && ++candidates > MAX_STATES_PER_EXAMPLE) return null
			if (result === 'failed' && !failed) return null
			names.add(name)
			decodedStates.push({ name, status: result, visual: pair })
		}
	}
	let decodedBehavior: DiffEntry['behavior'] = null
	if (behavior !== undefined && behavior !== null) {
		if (!isObject(behavior)) return null
		const { before, after } = behavior
		if (typeof before !== 'string' || typeof after !== 'string') return null
		if (before.length > MAX_BEHAVIOR_TEXT || after.length > MAX_BEHAVIOR_TEXT) return null
		decodedBehavior = { before, after }
	}
	return {
		example,
		framework,
		environment,
		status,
		visual: decodedVisual,
		...(states ? { states: decodedStates } : {}),
		...(failed ? { failed } : {}),
		behavior: decodedBehavior,
	}
}

export function decodeDiffReport(value: unknown): DiffReport | null {
	if (!isObject(value) || value['schema'] !== 1) return null
	const { base, head, entries, threshold, captureVersion, chrome } = value
	if (captureVersion !== undefined && !isLabel(captureVersion)) return null
	if (chrome !== undefined && chrome !== null && !isLabel(chrome)) return null
	if (threshold !== undefined && !isThreshold(threshold)) return null
	if (
		!isLabel(base) ||
		!isLabel(head) ||
		!Array.isArray(entries) ||
		entries.length > MAX_DIFF_ENTRIES
	)
		return null
	const decoded: DiffEntry[] = []
	for (const entry of entries) {
		const e = decodeEntry(entry)
		if (!e) return null
		decoded.push(e)
	}
	return {
		base,
		head,
		entries: decoded,
		...(threshold === undefined ? {} : { threshold }),
		...(captureVersion === undefined ? {} : { captureVersion }),
		...(chrome === undefined ? {} : { chrome }),
	}
}

const isCount = (v: unknown): v is number =>
	typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_DIFF_ENTRIES

export function decodeReleaseIndex(value: unknown): ReleaseIndex | null {
	if (!isObject(value) || value['schema'] !== 1) return null
	const { head, releases } = value
	if (!isObject(head) || !isLabel(head['version'])) return null
	if (head['date'] !== undefined && !isLabel(head['date'])) return null
	if (!Array.isArray(releases) || releases.length === 0 || releases.length > 50) return null
	const decoded: ReleaseEntry[] = []
	const seen = new Set<string>()
	for (const item of releases) {
		if (!isObject(item)) return null
		const { version, date, file, changed, added, removed } = item
		if (
			!isLabel(version) ||
			seen.has(version) ||
			(date !== undefined && !isLabel(date)) ||
			!isRelativeUrl(file) ||
			!isCount(changed) ||
			!isCount(added) ||
			!isCount(removed)
		) {
			return null
		}
		seen.add(version)
		decoded.push({
			version,
			...(date !== undefined ? { date } : {}),
			file,
			changed,
			added,
			removed,
		})
	}
	return {
		schema: 1,
		head: {
			version: head['version'],
			...(typeof head['date'] === 'string' ? { date: head['date'] } : {}),
		},
		releases: decoded,
	}
}

export function summarize(report: DiffReport): Record<DiffStatus, number> {
	const counts: Record<DiffStatus, number> = { changed: 0, unchanged: 0, added: 0, removed: 0 }
	for (const entry of report.entries) counts[entry.status]++
	return counts
}

const STATUS_PRIORITY: Record<DiffStatus, number> = {
	changed: 0,
	added: 1,
	removed: 2,
	unchanged: 3,
}

// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

export function escapeMarkdownCell(text: string): string {
	return text.replace(CONTROL_CHARS_RE, ' ').replaceAll('|', '\\|').trim()
}

export function inlineMarkdownCode(text: string): string {
	const cleaned = escapeMarkdownCell(text)
	const ticks = Math.max(0, ...[...cleaned.matchAll(/`+/g)].map(m => m[0].length))
	const fence = '`'.repeat(ticks + 1)
	const pad = cleaned.startsWith('`') || cleaned.endsWith('`')
	return pad ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`
}

function visualSummary(entry: DiffEntry): string {
	if (entry.failed) return 'capture failed'
	const states = entry.states?.filter(s => s.visual.before !== s.visual.after)
	if (states?.length) return states.map(s => inlineMarkdownCode(s.name)).join(', ')
	if (!entry.visual) return '—'
	const { before, after } = entry.visual
	if (before === null && after !== null) return 'added'
	if (before !== null && after === null) return 'removed'
	return before === after ? '—' : 'changed'
}

function behaviorSummary(entry: DiffEntry): string {
	if (!entry.behavior) return '—'
	const { before, after } = entry.behavior
	if (before === '' && after !== '') return 'added'
	if (before !== '' && after === '') return 'removed'
	return before === after ? '—' : 'changed'
}

export function formatDiffMarkdown(report: DiffReport): string {
	const counts = summarize(report)
	const lines: string[] = [
		`## Glimpse Diff (${escapeMarkdownCell(report.base)} → ${escapeMarkdownCell(report.head)})`,
		'',
		`**${counts.changed} changed**, **${counts.added} added**, **${counts.removed} removed**, ${counts.unchanged} unchanged (${report.entries.length} total)`,
		'',
	]
	const active = report.entries
		.filter(entry => entry.status !== 'unchanged')
		.toSorted(
			(a, b) =>
				STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] ||
				a.example.localeCompare(b.example) ||
				a.framework.localeCompare(b.framework) ||
				a.environment.localeCompare(b.environment),
		)
	if (active.length === 0) {
		lines.push('No visual or behavioral changes detected.')
		return `${lines.join('\n')}\n`
	}
	lines.push(
		'| Status | Example | Framework | Environment | Visual | Behavior |',
		'| --- | --- | --- | --- | --- | --- |',
	)
	for (const entry of active) {
		lines.push(
			`| ${entry.status} | ${inlineMarkdownCode(entry.example)} | ${escapeMarkdownCell(entry.framework)} | ${escapeMarkdownCell(entry.environment)} | ${visualSummary(entry)} | ${behaviorSummary(entry)} |`,
		)
	}
	return `${lines.join('\n')}\n`
}

export const DEFAULT_THRESHOLD = 0.1
export const isThreshold = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1

export function pixelDiff(
	before: Uint8ClampedArray,
	after: Uint8ClampedArray,
	out: Uint8ClampedArray | null,
	threshold = DEFAULT_THRESHOLD,
	highlight: [number, number, number] = [232, 62, 140],
	onlyInOneImage?: (pixel: number) => boolean,
): number {
	const white = 255
	const yiq = (data: Uint8ClampedArray, index: number): [number, number, number] => {
		const alpha = data[index + 3] ?? 255
		const blend = (channel: number) => white + ((channel - white) * alpha) / white
		const r = blend(data[index] ?? 0)
		const g = blend(data[index + 1] ?? 0)
		const b = blend(data[index + 2] ?? 0)
		return [
			r * 0.29889531 + g * 0.58662247 + b * 0.11448223,
			r * 0.59597799 - g * 0.2741761 - b * 0.32180189,
			r * 0.21147017 - g * 0.52261711 + b * 0.31114694,
		]
	}

	if (before.length !== after.length || (out && out.length !== before.length))
		throw new Error('Images must be the same size')
	const limit = 35215 * threshold * threshold
	let changed = 0
	for (let i = 0; i < before.length; i += 4) {
		const resized = onlyInOneImage?.(i / 4)
		if (
			!out &&
			!resized &&
			before[i] === after[i] &&
			before[i + 1] === after[i + 1] &&
			before[i + 2] === after[i + 2] &&
			before[i + 3] === after[i + 3]
		)
			continue
		const [y1, i1, q1] = yiq(before, i)
		const [y2, i2, q2] = yiq(after, i)
		const delta = 0.5053 * (y1 - y2) ** 2 + 0.299 * (i1 - i2) ** 2 + 0.1957 * (q1 - q2) ** 2
		if (resized || delta > limit) {
			if (!out) return 1
			changed++
			out[i] = highlight[0]
			out[i + 1] = highlight[1]
			out[i + 2] = highlight[2]
			out[i + 3] = 255
		} else if (out) {
			const gray = 255 + (y2 - 255) * 0.15
			out[i] = gray
			out[i + 1] = gray
			out[i + 2] = gray
			out[i + 3] = 255
		}
	}
	return changed
}

// Both functions are also serialized into the capture page over CDP.
export async function compareImages(
	before: string,
	after: string,
	threshold: number,
	compare: typeof pixelDiff,
	render: boolean,
) {
	const [a, b] = await Promise.all(
		([before, after] as const).map(async src => {
			const image = new Image()
			image.src = src
			await image.decode()
			return image
		}),
	)
	if (!a || !b) throw new Error('Missing image')
	const width = Math.max(a.naturalWidth, b.naturalWidth)
	const height = Math.max(a.naturalHeight, b.naturalHeight)
	const canvas = document.createElement('canvas')
	canvas.width = width
	canvas.height = height
	const context = canvas.getContext('2d', { willReadFrequently: true })
	if (!context) throw new Error('Canvas is unavailable')
	const read = (image: HTMLImageElement) => {
		context.fillStyle = '#fff'
		context.fillRect(0, 0, width, height)
		context.drawImage(image, 0, 0)
		return context.getImageData(0, 0, width, height).data
	}
	const output = render ? context.createImageData(width, height) : null
	const resized = a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight
	const onlyInOneImage = (pixel: number) => {
		const x = pixel % width
		const y = Math.floor(pixel / width)
		return (
			(x < a.naturalWidth && y < a.naturalHeight) !== (x < b.naturalWidth && y < b.naturalHeight)
		)
	}
	const changed = compare(
		read(a),
		read(b),
		output?.data ?? null,
		threshold,
		undefined,
		resized ? onlyInOneImage : undefined,
	)
	if (output) context.putImageData(output, 0, 0)
	return { changed, canvas }
}
