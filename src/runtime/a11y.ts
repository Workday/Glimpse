import axe, { type Result, type RunOptions } from 'axe-core'
import { INTERNAL_ATTRIBUTE } from './inspect.js'
import {
	A11Y_IMPACTS,
	type A11yImpact,
	type A11yNodeResult,
	type A11yReport,
	type A11yViolation,
	MAX_A11Y_NODES,
	MAX_A11Y_RULES,
	MAX_A11Y_SNIPPET,
	MAX_A11Y_SUMMARY,
	MAX_A11Y_TAGS,
	MAX_A11Y_TARGET_PARTS,
} from './protocol.js'

export interface A11yAuditOptions {
	tags: readonly string[]
	disabledRules: readonly string[]
}

const IMPACT_ORDER: Record<A11yImpact, number> = {
	critical: 0,
	serious: 1,
	moderate: 2,
	minor: 3,
}

const impactRank = (impact: A11yImpact | null): number =>
	impact === null ? 4 : IMPACT_ORDER[impact]

const clip = (value: string, max: number): { text: string; truncated: boolean } => {
	const compact = value.replace(/\s+/g, ' ').trim()
	if (compact.length > max) return { text: `${compact.slice(0, max - 1)}…`, truncated: true }
	return { text: compact, truncated: false }
}

const normalizeImpact = (value: string | null | undefined): A11yImpact | null =>
	A11Y_IMPACTS.find(impact => impact === value) ?? null

const MAX_SELECTOR_PART = 500

function flattenTarget(target: readonly unknown[]): { parts: string[]; truncated: boolean } {
	const parts: string[] = []
	let truncated = false
	const pushPart = (raw: string) => {
		if (parts.length >= MAX_A11Y_TARGET_PARTS) {
			truncated = true
			return
		}
		if (raw.length > MAX_SELECTOR_PART) {
			truncated = true
			parts.push(raw.slice(0, MAX_SELECTOR_PART))
		} else {
			parts.push(raw)
		}
	}
	for (const part of target) {
		if (typeof part === 'string') {
			pushPart(part)
		} else if (Array.isArray(part)) {
			for (const nested of part) {
				if (typeof nested === 'string') pushPart(nested)
			}
		}
	}
	return { parts, truncated }
}

function normalizeResults(results: readonly Result[]): {
	items: A11yViolation[]
	truncated: boolean
} {
	let truncated = results.length > MAX_A11Y_RULES
	const sorted = [...results].toSorted((a, b) => {
		const diff = impactRank(normalizeImpact(a.impact)) - impactRank(normalizeImpact(b.impact))
		return diff !== 0 ? diff : a.id.localeCompare(b.id)
	})
	const items: A11yViolation[] = []
	for (const result of sorted.slice(0, MAX_A11Y_RULES)) {
		if (result.nodes.length > MAX_A11Y_NODES) truncated = true
		if (result.tags.length > MAX_A11Y_TAGS) truncated = true
		const nodes: A11yNodeResult[] = result.nodes.slice(0, MAX_A11Y_NODES).map(node => {
			const target = flattenTarget(node.target)
			const html = clip(node.html, MAX_A11Y_SNIPPET)
			const summary = clip(node.failureSummary ?? '', MAX_A11Y_SUMMARY)
			if (target.truncated || html.truncated || summary.truncated) truncated = true
			return {
				target: target.parts,
				html: html.text,
				summary: summary.text,
			}
		})
		const help = clip(result.help, MAX_A11Y_SNIPPET)
		if (help.truncated || result.id.length > 128 || result.helpUrl.length > MAX_A11Y_SNIPPET) {
			truncated = true
		}
		const tags = result.tags.slice(0, MAX_A11Y_TAGS).map(tag => {
			if (tag.length > 64) truncated = true
			return tag.slice(0, 64)
		})
		items.push({
			id: result.id.slice(0, 128),
			impact: normalizeImpact(result.impact),
			help: help.text,
			helpUrl: result.helpUrl.slice(0, MAX_A11Y_SNIPPET),
			tags,
			nodes,
		})
	}
	return { items, truncated }
}

const ANIMATION_SETTLE_MS = 500

async function settleAnimations(doc: Document): Promise<void> {
	if (typeof doc.getAnimations !== 'function') return
	const finite = doc.getAnimations().filter(animation => {
		if (animation.playState !== 'running') return false
		const timing = animation.effect?.getComputedTiming()
		return typeof timing?.endTime === 'number' && Number.isFinite(timing.endTime)
	})
	if (finite.length === 0) return
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			Promise.allSettled(finite.map(animation => animation.finished)),
			new Promise<void>(resolve => {
				timer = setTimeout(resolve, ANIMATION_SETTLE_MS)
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

export async function runA11yAudit(doc: Document, options: A11yAuditOptions): Promise<A11yReport> {
	if (!doc.body) {
		return {
			available: true,
			violations: [],
			incomplete: [],
			passes: 0,
			truncated: false,
			error: null,
		}
	}
	await settleAnimations(doc)
	const rules: Record<string, { enabled: boolean }> = {}
	for (const id of options.disabledRules) rules[id] = { enabled: false }
	const runOptions: RunOptions = {
		resultTypes: ['violations', 'incomplete', 'passes'],
		rules,
		...(options.tags.length > 0 ? { runOnly: { type: 'tag', values: [...options.tags] } } : {}),
	}
	const raw = await axe.run(
		{
			include: [['body']],
			exclude: [[`[${INTERNAL_ATTRIBUTE}]`]],
		},
		runOptions,
	)
	const violations = normalizeResults(raw.violations)
	const incomplete = normalizeResults(raw.incomplete)
	return {
		available: true,
		violations: violations.items,
		incomplete: incomplete.items,
		passes: raw.passes.length,
		truncated: violations.truncated || incomplete.truncated,
		error: null,
	}
}
