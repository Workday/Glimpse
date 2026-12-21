import type { DiffEntry } from './diff-report.js'

export type ImpactTier = 'breaking' | 'behavior' | 'visual' | 'added' | 'unchanged'

export type FindingKind =
	| 'removed-example'
	| 'removed-control'
	| 'renamed-control'
	| 'removed-state'
	| 'aria-change'
	| 'focus-change'
	| 'added-control'
	| 'added-state'
	| 'text-change'
	| 'visual'
	| 'added-example'

export interface ImpactFinding {
	tier: Exclude<ImpactTier, 'unchanged'>
	kind: FindingKind
	summary: string
	detail?: string
	selectorBefore?: string
	selectorAfter?: string
	state?: string
	singleEnv?: string
}

export interface EntryImpact {
	tier: ImpactTier
	findings: ImpactFinding[]
	hasSemanticBehaviorChange: boolean
	hasVisualChange: boolean
	changedStateNames: string[]
}

export interface ExampleImpactGroup {
	example: string
	tier: ImpactTier
	findings: ImpactFinding[]
	entries: DiffEntry[]
	primaryEntry: DiffEntry
	changedStates: string[]
}

const TIER_RANK: Record<ImpactTier, number> = {
	breaking: 0,
	behavior: 1,
	visual: 2,
	added: 3,
	unchanged: 4,
}

const INTERACTIVE_ROLES = new Set([
	'button',
	'link',
	'textbox',
	'searchbox',
	'combobox',
	'checkbox',
	'radio',
	'switch',
	'tab',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'option',
	'slider',
	'spinbutton',
	'heading',
	'listbox',
	'dialog',
	'alertdialog',
])

interface AxNode {
	role: string
	name: string
	attrs: string
}

interface ParsedAxSection {
	name: string
	nodes: AxNode[]
	focus: string | null
	textLines: string[]
	truncated: boolean
}

interface ParsedBehavior {
	sections: Map<string, ParsedAxSection>
	logTruncated: boolean
}

const COORD_RE = /\s+@-?\d+,-?\d+\s+\d+x\d+/g
const NODE_RE = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s+"((?:[^"\\]|\\.)*)"(.*)$/
const FOCUS_RE = /^focus:\s*(.+)$/
const SECTION_RE = /^#\s+(initial|state\s+"((?:[^"\\]|\\.)*)")$/
const TRUNCATED_RE = /… truncated(?:\s+\(full SHA-256: [0-9a-f]+\))?$/

function unescapeQuoted(value: string): string {
	return value.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
}

function normalizeAttrs(raw: string): string {
	return raw.replace(COORD_RE, '').replace(/\s+/g, ' ').trim()
}

const STEP_RE = /^step\s+\d+\s+/

function parseAxSections(text: string): ParsedBehavior {
	const sections = new Map<string, ParsedAxSection>()
	let logTruncated = false
	let current: ParsedAxSection = {
		name: 'initial',
		nodes: [],
		focus: null,
		textLines: [],
		truncated: false,
	}
	for (const rawLine of text.split('\n')) {
		const trimmed = rawLine.trim()
		if (!trimmed) continue
		if (TRUNCATED_RE.test(trimmed)) {
			current.truncated = true
			if (trimmed.includes('full SHA-256:')) logTruncated = true
			continue
		}
		const secMatch = SECTION_RE.exec(trimmed)
		if (secMatch) {
			const name = secMatch[2] !== undefined ? unescapeQuoted(secMatch[2]) : 'initial'
			current = { name, nodes: [], focus: null, textLines: [], truncated: false }
			sections.set(name, current)
			continue
		}
		if (!sections.has(current.name)) sections.set(current.name, current)
		if (STEP_RE.test(trimmed)) {
			// Each replay step emits a full post-step AX tree; keep only the final settled snapshot.
			current.nodes = []
			current.focus = null
			current.textLines = []
			current.truncated = false
			continue
		}
		const focusMatch = FOCUS_RE.exec(trimmed)
		if (focusMatch) {
			current.focus = (focusMatch[1] ?? '').replace(/^#\d+\s+/, '').trim()
			continue
		}
		const cleaned = rawLine.replace(COORD_RE, '').trim()
		current.textLines.push(cleaned)
		const nodeMatch = NODE_RE.exec(rawLine)
		if (nodeMatch) {
			const role = nodeMatch[1] ?? ''
			const name = unescapeQuoted(nodeMatch[2] ?? '')
			const attrs = normalizeAttrs(nodeMatch[3] ?? '')
			if (INTERACTIVE_ROLES.has(role) && name.length > 0) {
				current.nodes.push({ role, name, attrs })
			}
		}
	}
	return { sections, logTruncated }
}

function getByRoleHint(role: string, name: string): string {
	return `getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)} })`
}

function looksDataDriven(names: readonly string[]): boolean {
	if (names.length < 5) return false
	const withDigits = names.filter(n => /\d/.test(n)).length
	return withDigits / names.length >= 0.6
}

function maxTier(tiers: readonly ImpactTier[]): ImpactTier {
	let best: ImpactTier = 'unchanged'
	for (const tier of tiers) {
		if (TIER_RANK[tier] < TIER_RANK[best]) best = tier
	}
	return best
}

function compareSection(
	sectionName: string,
	before: ParsedAxSection | undefined,
	after: ParsedAxSection | undefined,
	beforeLogTruncated: boolean,
	afterLogTruncated: boolean,
): ImpactFinding[] {
	const findings: ImpactFinding[] = []
	const stateLabel = sectionName === 'initial' ? undefined : sectionName
	const prefix = stateLabel ? `[${stateLabel}] ` : ''
	if (before && !after) {
		if (afterLogTruncated) return findings
		findings.push({
			tier: 'breaking',
			kind: 'removed-state',
			summary: `Interaction state "${sectionName}" was removed`,
			detail: 'Documented behavior flow no longer exists in this version.',
			state: sectionName,
		})
		return findings
	}
	if (!before && after) {
		if (beforeLogTruncated) return findings
		findings.push({
			tier: 'behavior',
			kind: 'added-state',
			summary: `New interaction state "${sectionName}"`,
			state: sectionName,
		})
		return findings
	}
	if (!before || !after || before.truncated || after.truncated) return findings

	const beforeByKey = new Map<string, AxNode[]>()
	const afterByKey = new Map<string, AxNode[]>()
	for (const node of before.nodes) {
		const key = `${node.role}\0${node.name}`
		const list = beforeByKey.get(key) ?? []
		list.push(node)
		beforeByKey.set(key, list)
	}
	for (const node of after.nodes) {
		const key = `${node.role}\0${node.name}`
		const list = afterByKey.get(key) ?? []
		list.push(node)
		afterByKey.set(key, list)
	}

	const removedByRole = new Map<string, string[]>()
	const addedByRole = new Map<string, string[]>()
	const attrChanges: string[] = []

	for (const [key, bNodes] of beforeByKey) {
		const aNodes = afterByKey.get(key)
		const [role = '', name = ''] = key.split('\0')
		if (!aNodes) {
			const list = removedByRole.get(role) ?? []
			list.push(name)
			removedByRole.set(role, list)
		} else {
			const bAttrs = bNodes.map(n => n.attrs).join('|')
			const aAttrs = aNodes.map(n => n.attrs).join('|')
			if (bAttrs !== aAttrs) {
				attrChanges.push(`${role} "${name}" (${bAttrs || 'default'} → ${aAttrs || 'default'})`)
			}
		}
	}
	for (const [key] of afterByKey) {
		if (beforeByKey.has(key)) continue
		const [role = '', name = ''] = key.split('\0')
		const list = addedByRole.get(role) ?? []
		list.push(name)
		addedByRole.set(role, list)
	}

	for (const [role, removedNames] of removedByRole) {
		const addedNames = addedByRole.get(role) ?? []
		if (looksDataDriven(removedNames) || looksDataDriven(addedNames)) {
			findings.push({
				tier: 'behavior',
				kind: 'text-change',
				summary: `${prefix}${removedNames.length} ${role} labels updated (data-driven rows)`,
				detail:
					'Sample data or dynamic row labels changed; check tests asserting specific row text.',
				...(stateLabel ? { state: stateLabel } : {}),
			})
			addedByRole.delete(role)
			continue
		}
		const remainingAdded = [...addedNames]
		for (const oldName of removedNames) {
			// Pair likely renames when a single or prefix-similar added name exists in the same role
			const pairIdx =
				remainingAdded.length === 1 && removedNames.length === 1
					? 0
					: remainingAdded.findIndex(
							candidate =>
								candidate.toLowerCase().startsWith(oldName.toLowerCase()) ||
								oldName.toLowerCase().startsWith(candidate.toLowerCase()),
						)
			if (pairIdx >= 0) {
				const [newName = ''] = remainingAdded.splice(pairIdx, 1)
				findings.push({
					tier: 'breaking',
					kind: 'renamed-control',
					summary: `${prefix}${role} "${oldName}" renamed to "${newName}"`,
					detail: 'Tests or scripts querying by accessible name will need an update.',
					selectorBefore: getByRoleHint(role, oldName),
					selectorAfter: getByRoleHint(role, newName),
					...(stateLabel ? { state: stateLabel } : {}),
				})
			} else {
				findings.push({
					tier: 'breaking',
					kind: 'removed-control',
					summary: `${prefix}${role} "${oldName}" was removed`,
					detail: 'Selectors or keyboard flows targeting this control may break.',
					selectorBefore: getByRoleHint(role, oldName),
					...(stateLabel ? { state: stateLabel } : {}),
				})
			}
		}
		if (remainingAdded.length > 0) addedByRole.set(role, remainingAdded)
		else addedByRole.delete(role)
	}

	for (const [role, addedNames] of addedByRole) {
		if (addedNames.length > 3) {
			findings.push({
				tier: 'behavior',
				kind: 'added-control',
				summary: `${prefix}${addedNames.length} new ${role} elements added`,
				detail: 'Additional interactive controls may shift Tab order.',
				...(stateLabel ? { state: stateLabel } : {}),
			})
		} else {
			for (const name of addedNames) {
				findings.push({
					tier: 'behavior',
					kind: 'added-control',
					summary: `${prefix}Added ${role} "${name}"`,
					selectorAfter: getByRoleHint(role, name),
					...(stateLabel ? { state: stateLabel } : {}),
				})
			}
		}
	}

	if (attrChanges.length > 0) {
		const sample = attrChanges.slice(0, 2).join(', ')
		const suffix = attrChanges.length > 2 ? ` (+${attrChanges.length - 2} more)` : ''
		findings.push({
			tier: 'behavior',
			kind: 'aria-change',
			summary: `${prefix}ARIA state changed on ${sample}${suffix}`,
			...(stateLabel ? { state: stateLabel } : {}),
		})
	}

	if (before.focus !== after.focus && (before.focus || after.focus)) {
		findings.push({
			tier: 'behavior',
			kind: 'focus-change',
			summary: `${prefix}Focus target changed (${before.focus ?? 'none'} → ${after.focus ?? 'none'})`,
			detail: 'Keyboard focus lands on a different element.',
			...(stateLabel ? { state: stateLabel } : {}),
		})
	}

	if (findings.length === 0) {
		const bText = before.textLines.join('\n')
		const aText = after.textLines.join('\n')
		if (bText !== aText) {
			findings.push({
				tier: 'behavior',
				kind: 'text-change',
				summary: `${prefix}Rendered text content changed`,
				...(stateLabel ? { state: stateLabel } : {}),
			})
		}
	}

	return findings
}

export function analyzeEntryImpact(entry: DiffEntry): EntryImpact {
	if (entry.status === 'unchanged') {
		return {
			tier: 'unchanged',
			findings: [],
			hasSemanticBehaviorChange: false,
			hasVisualChange: false,
			changedStateNames: [],
		}
	}
	if (entry.status === 'removed') {
		return {
			tier: 'breaking',
			findings: [
				{
					tier: 'breaking',
					kind: 'removed-example',
					summary: 'Example or component variant was removed',
					detail: 'Check imports and usages before upgrading.',
				},
			],
			hasSemanticBehaviorChange: true,
			hasVisualChange: true,
			changedStateNames: [],
		}
	}
	if (entry.status === 'added') {
		return {
			tier: 'added',
			findings: [
				{
					tier: 'added',
					kind: 'added-example',
					summary: 'New since your selected version',
					detail: 'Additive — cannot break existing app code or tests.',
				},
			],
			hasSemanticBehaviorChange: false,
			hasVisualChange: false,
			changedStateNames: (entry.states ?? []).map(s => s.name),
		}
	}

	const findings: ImpactFinding[] = []
	if (entry.behavior && entry.behavior.before !== entry.behavior.after) {
		const beforeParsed = parseAxSections(entry.behavior.before)
		const afterParsed = parseAxSections(entry.behavior.after)
		const names = new Set([...beforeParsed.sections.keys(), ...afterParsed.sections.keys()])
		for (const name of names) {
			findings.push(
				...compareSection(
					name,
					beforeParsed.sections.get(name),
					afterParsed.sections.get(name),
					beforeParsed.logTruncated,
					afterParsed.logTruncated,
				),
			)
		}
	}

	const changedStateNames: string[] = []
	for (const state of entry.states ?? []) {
		if (state.status === 'removed') {
			changedStateNames.push(state.name)
			if (!findings.some(f => f.kind === 'removed-state' && f.state === state.name)) {
				findings.push({
					tier: 'breaking',
					kind: 'removed-state',
					summary: `Interaction state "${state.name}" was removed`,
					state: state.name,
				})
			}
		} else if (state.visual.before !== state.visual.after) {
			changedStateNames.push(state.name)
		}
	}

	const hasVisualChange =
		Boolean(entry.visual && entry.visual.before !== entry.visual.after) ||
		changedStateNames.length > 0
	const hasSemanticBehaviorChange = findings.length > 0

	if (hasVisualChange && !hasSemanticBehaviorChange) {
		findings.push({
			tier: 'visual',
			kind: 'visual',
			summary:
				changedStateNames.length > 0
					? `Visual change across ${changedStateNames.length} state${changedStateNames.length === 1 ? '' : 's'}`
					: 'Visual change — accessibility tree and selectors unchanged',
		})
	}

	return {
		tier: findings.length > 0 ? maxTier(findings.map(f => f.tier)) : 'unchanged',
		findings,
		hasSemanticBehaviorChange,
		hasVisualChange,
		changedStateNames,
	}
}

export function groupExampleImpacts(entries: readonly DiffEntry[]): ExampleImpactGroup[] {
	const byExample = new Map<string, DiffEntry[]>()
	for (const entry of entries) {
		const list = byExample.get(entry.example) ?? []
		list.push(entry)
		byExample.set(entry.example, list)
	}

	const groups: ExampleImpactGroup[] = []
	for (const [example, list] of byExample) {
		const analyzed = list.map(entry => ({ entry, impact: analyzeEntryImpact(entry) }))
		const nonUnchanged = analyzed.filter(a => a.impact.tier !== 'unchanged')
		if (nonUnchanged.length === 0) continue

		// Deduplicate findings across environments and detect single-theme capture-timing anomalies
		const bySignature = new Map<string, { finding: ImpactFinding; envs: Set<string> }>()
		const envsWithSemantic = new Set<string>()
		const totalEnvs = new Set(list.map(e => e.environment))
		for (const { entry, impact } of nonUnchanged) {
			if (impact.hasSemanticBehaviorChange) envsWithSemantic.add(entry.environment)
			for (const finding of impact.findings) {
				const sig = `${finding.kind}\0${finding.summary}`
				const existing = bySignature.get(sig)
				if (existing) existing.envs.add(entry.environment)
				else bySignature.set(sig, { finding: { ...finding }, envs: new Set([entry.environment]) })
			}
		}

		const findings: ImpactFinding[] = []
		const multipleEnvsAvailable = totalEnvs.size >= 2
		for (const { finding, envs } of bySignature.values()) {
			if (
				multipleEnvsAvailable &&
				finding.tier === 'breaking' &&
				finding.kind !== 'removed-example' &&
				finding.kind !== 'removed-state' &&
				envs.size === 1 &&
				envsWithSemantic.size === 1
			) {
				const [onlyEnv] = envs
				findings.push({
					...finding,
					tier: 'behavior',
					singleEnv: onlyEnv,
					detail: `${onlyEnv} only — likely capture timing rather than an API break.`,
				})
			} else {
				findings.push(finding)
			}
		}

		const orderedFindings = findings.toSorted((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier])
		const tier = maxTier(orderedFindings.map(f => f.tier))

		// Pick the most informative entry (prefer light-ltr among highest-tier entries)
		const sorted = nonUnchanged.toSorted((a, b) => {
			const rankDiff = TIER_RANK[a.impact.tier] - TIER_RANK[b.impact.tier]
			if (rankDiff !== 0) return rankDiff
			if (a.entry.environment === 'light-ltr') return -1
			if (b.entry.environment === 'light-ltr') return 1
			return 0
		})
		const primaryEntry = sorted[0]?.entry ?? list[0]
		if (!primaryEntry) continue

		const changedStates = [...new Set(nonUnchanged.flatMap(a => a.impact.changedStateNames))]
		groups.push({
			example,
			tier,
			findings: orderedFindings,
			entries: list,
			primaryEntry,
			changedStates,
		})
	}

	return groups.toSorted((a, b) => {
		const rankDiff = TIER_RANK[a.tier] - TIER_RANK[b.tier]
		if (rankDiff !== 0) return rankDiff
		return a.example.localeCompare(b.example)
	})
}

const pluralize = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export interface ReleaseVerdict {
	headline: string
	subline: string
	counts: Record<Exclude<ImpactTier, 'unchanged'>, number>
}

export function summarizeReleaseVerdict(
	groups: readonly ExampleImpactGroup[],
	totalExamples: number,
	baseLabel: string,
): ReleaseVerdict {
	const counts: Record<Exclude<ImpactTier, 'unchanged'>, number> = {
		breaking: 0,
		behavior: 0,
		visual: 0,
		added: 0,
	}
	for (const g of groups) {
		if (g.tier !== 'unchanged') counts[g.tier] += 1
	}

	let headline: string
	if (counts.breaking > 0) {
		headline = `${pluralize(counts.breaking, 'example')} can break existing tests or selectors`
	} else if (counts.behavior > 0) {
		headline = `No selector breaks — ${pluralize(counts.behavior, 'example')} ${counts.behavior === 1 ? 'behaves' : 'behave'} differently`
	} else if (counts.visual > 0) {
		headline = `Selector-safe — ${pluralize(counts.visual, 'example')} changed visually`
	} else if (counts.added > 0) {
		headline = `No breaking changes — ${pluralize(counts.added, 'new example')} added`
	} else {
		headline = 'No visual or accessibility changes'
	}

	const changedExisting = counts.breaking + counts.behavior + counts.visual
	const parts: string[] = []
	if (changedExisting > 0) {
		parts.push(
			`${changedExisting} of ${Math.max(totalExamples, groups.length)} documented examples changed since ${baseLabel}.`,
		)
	}
	if (counts.added > 0) {
		parts.push(`${pluralize(counts.added, 'new example')} added since ${baseLabel}.`)
	}
	if (parts.length === 0) {
		parts.push(`Every documented example matches ${baseLabel}.`)
	}
	return { headline, subline: parts.join(' '), counts }
}

export function buildUpgradePrompt(options: {
	base: string
	head: string
	siteTitle: string
	groups: readonly ExampleImpactGroup[]
	exampleTitle: (exampleId: string) => string
	examplePackage: (exampleId: string) => string | undefined
}): string {
	const { base, head, siteTitle, groups, exampleTitle, examplePackage } = options
	const actionable = groups.filter(g => g.tier !== 'added' && g.tier !== 'unchanged')
	const packages = [
		...new Set(
			actionable.map(g => examplePackage(g.example)).filter((p): p is string => Boolean(p)),
		),
	]
	const lines: string[] = [
		`Audit and update my application for upgrading ${siteTitle} from ${base} to ${head}.`,
	]
	if (packages.length > 0) {
		lines.push(`Affected packages: ${packages.map(p => `\`${p}\``).join(', ')}.`)
	}
	lines.push('', 'Verified changes between versions:')
	for (const group of actionable) {
		const pkg = examplePackage(group.example)
		const label = pkg ? `${exampleTitle(group.example)} (\`${pkg}\`)` : exampleTitle(group.example)
		lines.push('', `### ${label} [${group.tier}]`)
		for (const finding of group.findings) {
			lines.push(`- ${finding.summary}`)
			if (finding.selectorBefore && finding.selectorAfter) {
				lines.push(
					`  - Update selector: \`${finding.selectorBefore}\` → \`${finding.selectorAfter}\``,
				)
			} else if (finding.selectorBefore) {
				lines.push(`  - Check usages of: \`${finding.selectorBefore}\``)
			}
		}
	}
	if (actionable.length === 0) {
		lines.push('- No breaking or visual changes to existing components in this range.')
	}
	lines.push(
		'',
		'Steps:',
		'1. Search my repository for imports of the affected packages above.',
		'2. Check unit, integration, and E2E tests for any removed or renamed accessible names, roles, or focus targets listed above.',
		'3. Update affected component usages and test queries minimally without changing unrelated code.',
		'4. Run typecheck and tests to verify the upgrade is clean.',
	)
	return lines.join('\n')
}
