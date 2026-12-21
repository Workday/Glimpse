import type { Control } from '../controls.js'
import type { CanvasEnv, PropsPayload } from '../runtime/protocol.js'
import type { ShellExample } from '../shell-data.js'
import { lineDiff } from './diff.js'
import type { SandboxCompiledBundle } from './sandbox.js'
import type { Viewport } from './store.js'

export interface EphemeralEdit {
	framework: string
	source: string
	css: string
	entryUrl: string
	cssUrl: string | null
	controls: Control[]
	sandbox?: SandboxCompiledBundle
}

export interface DeltaPrompt {
	example: string
	framework: string
	file: string
	diff: string | null
	css: string | null
	props: PropsPayload
	env: CanvasEnv
	viewport: Viewport
	state: string | null
	hasChanges: boolean
	prompt: string
}

interface NumberedLine {
	kind: ' ' | '-' | '+'
	text: string
	oldLine: number
	newLine: number
}

const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, '\n')

const stripTrailingNewline = (text: string): string =>
	text.endsWith('\n') ? text.slice(0, -1) : text

function codeFence(content: string, lang: string): string[] {
	let longest = 2
	for (const match of content.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length
	}
	const fence = '`'.repeat(longest + 1)
	return [`${fence}${lang}`, content, fence]
}

const UNIFIED_DIFF_CACHE_MAX = 16
const unifiedDiffCache: Array<{
	filePath: string
	before: string
	after: string
	contextLines: number
	result: string | null
}> = []

export function formatUnifiedDiff(
	filePath: string,
	before: string,
	after: string,
	contextLines = 3,
): string | null {
	const cached = unifiedDiffCache.find(
		entry =>
			entry.filePath === filePath &&
			entry.before === before &&
			entry.after === after &&
			entry.contextLines === contextLines,
	)
	if (cached) return cached.result
	const normBefore = normalizeNewlines(before)
	const normAfter = normalizeNewlines(after)
	if (normBefore === normAfter) return null
	const ops = lineDiff(stripTrailingNewline(normBefore), stripTrailingNewline(normAfter))
	const numbered: NumberedLine[] = []
	let oldLine = 1
	let newLine = 1
	for (const op of ops) {
		if (op.kind === ' ') {
			numbered.push({ kind: ' ', text: op.text, oldLine: oldLine++, newLine: newLine++ })
		} else if (op.kind === '-') {
			numbered.push({ kind: '-', text: op.text, oldLine: oldLine++, newLine })
		} else {
			numbered.push({ kind: '+', text: op.text, oldLine, newLine: newLine++ })
		}
	}

	const changedIndices: number[] = []
	for (let i = 0; i < numbered.length; i++) {
		if (numbered[i]?.kind !== ' ') changedIndices.push(i)
	}
	if (changedIndices.length === 0) return null

	const ranges: [number, number][] = []
	for (const idx of changedIndices) {
		const start = Math.max(0, idx - contextLines)
		const end = Math.min(numbered.length - 1, idx + contextLines)
		const last = ranges.at(-1)
		if (last && start <= last[1] + 1) {
			last[1] = Math.max(last[1], end)
		} else {
			ranges.push([start, end])
		}
	}

	const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`]
	for (const [start, end] of ranges) {
		const slice = numbered.slice(start, end + 1)
		const first = slice[0]
		if (!first) continue
		let oldCount = 0
		let newCount = 0
		for (const line of slice) {
			if (line.kind !== '+') oldCount++
			if (line.kind !== '-') newCount++
		}
		const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine
		const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine
		out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
		for (const line of slice) out.push(`${line.kind}${line.text}`)
	}
	const result = out.join('\n')
	unifiedDiffCache.push({ filePath, before, after, contextLines, result })
	if (unifiedDiffCache.length > UNIFIED_DIFF_CACHE_MAX) unifiedDiffCache.shift()
	return result
}

export function nonDefaultProps(controls: Control[], props: PropsPayload): PropsPayload {
	const defaults = new Map(controls.map(c => [c.name, c.default ?? null]))
	const changed: PropsPayload = {}
	for (const [name, value] of Object.entries(props)) {
		const def = defaults.get(name)
		if (!defaults.has(name) || value !== def) {
			changed[name] = value
		}
	}
	return changed
}

export interface BuildDeltaPromptInput {
	example: ShellExample
	framework: string
	file: string
	originalSource: string
	editedSource: string
	css: string
	controls: Control[]
	props: PropsPayload
	env: CanvasEnv
	viewport: Viewport
	state: string | null
}

export function buildDeltaPrompt(input: BuildDeltaPromptInput): DeltaPrompt {
	const diff = formatUnifiedDiff(input.file, input.originalSource, input.editedSource)
	const css = input.css.trim() === '' ? null : input.css.trim()
	const changedProps = nonDefaultProps(input.controls, input.props)
	const hasPropChanges = Object.keys(changedProps).length > 0
	const hasChanges = diff !== null || css !== null || hasPropChanges || input.state !== null

	const envFlags = [
		`theme=${input.env.theme}`,
		`dir=${input.env.dir}`,
		`viewport=${input.viewport}`,
		...(input.env.grid ? ['grid=on'] : []),
		...(input.env.outlines ? ['outlines=on'] : []),
		...(input.env.reduceMotion ? ['reduceMotion=on'] : []),
	]

	const lines: string[] = [
		`Update the "${input.example.title}" example (\`${input.file}\`, example id \`${input.example.id}\`, framework \`${input.framework}\`).`,
		'',
		`- Environment: ${envFlags.join(', ')}`,
	]
	if (input.state) lines.push(`- Active state: \`${input.state}\``)
	if (hasPropChanges) lines.push(`- Props: \`${JSON.stringify(changedProps)}\``)
	if (diff) {
		lines.push('', 'Source changes:', ...codeFence(diff, 'diff'))
	}
	if (css) {
		lines.push('', 'Ephemeral CSS overrides:', ...codeFence(css, 'css'))
	}
	if (!diff && !css) {
		lines.push('', `No source diff yet; inspect \`${input.file}\` with the configuration above.`)
	}

	return {
		example: input.example.id,
		framework: input.framework,
		file: input.file,
		diff,
		css,
		props: changedProps,
		env: { ...input.env },
		viewport: input.viewport,
		state: input.state,
		hasChanges,
		prompt: lines.join('\n'),
	}
}
