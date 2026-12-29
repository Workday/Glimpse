import { ID_PATTERN } from '../ids.js'

export type PropValue = string | number | boolean | null
export type PropsPayload = Record<string, PropValue>

export type Theme = 'light' | 'dark'
export type Dir = 'ltr' | 'rtl'

export interface CanvasEnv {
	theme: Theme
	dir: Dir
	grid: boolean
	outlines: boolean
	reduceMotion: boolean
}

export const DEFAULT_ENV: CanvasEnv = {
	theme: 'light',
	dir: 'ltr',
	grid: false,
	outlines: false,
	reduceMotion: false,
}

export interface ActStep {
	ref: string
	action: string
	args: PropValue[]
}

type Percentage = `${number}%`
type DragPoint = [Percentage, Percentage]

export interface DragStep {
	target: string
	from: DragPoint
	to: DragPoint
}

export type Step =
	| { drag: DragStep }
	| { click: string }
	| { type: { text: string; into?: string } }
	| { press: string }
	| { waitFor: string }
	| { act: string | ActStep }

export interface AxNode {
	role: string
	name: string
	tag: string
	depth: number
	states: string[]
}

export interface Inspection {
	focus: AxNode | null
	nodes: AxNode[]
	truncated: boolean
}

export const MAX_ELEMENT_SELECTOR = 500
export const MAX_ELEMENT_STYLES = 40
export const MAX_ELEMENT_CLASSES = 32
export const MAX_ELEMENT_ATTRS = 24
export const MAX_ELEMENT_TEXT = 200
export const MAX_ELEMENT_STYLE_VALUE = 256

export interface ElementRect {
	x: number
	y: number
	width: number
	height: number
}

export interface ElementInspection {
	selector: string
	found: boolean
	matchCount: number
	hint?: string
	tag?: string
	id?: string | null
	classes?: string[]
	text?: string
	role?: string | null
	name?: string
	states?: string[]
	focused?: boolean
	rect?: ElementRect
	styles?: Record<string, string>
	attributes?: Record<string, string>
}

export const A11Y_IMPACTS = ['critical', 'serious', 'moderate', 'minor'] as const
export type A11yImpact = (typeof A11Y_IMPACTS)[number]

export interface A11yNodeResult {
	target: string[]
	html: string
	summary: string
}

export interface A11yViolation {
	id: string
	impact: A11yImpact | null
	help: string
	helpUrl: string
	tags: string[]
	nodes: A11yNodeResult[]
}

export interface A11yReport {
	available: boolean
	violations: A11yViolation[]
	incomplete: A11yViolation[]
	passes: number
	truncated: boolean
	error: string | null
}

export interface A11yRuntimeConfig {
	entry: string
	tags: string[]
	disabledRules: string[]
}

export interface CssToken {
	name: string
	value: string
}

export interface TokenList {
	total: number
	returned: number
	tokens: CssToken[]
}

export type HostMessage =
	| { type: 'glimpse:mount'; id: string; framework?: string; requestId?: string }
	| {
			type: 'glimpse:mount-ephemeral'
			id: string
			framework: string
			entryUrl: string
			cssUrl: string | null
			controls: ControlSpec[]
			props: PropsPayload
			requestId?: string
	  }
	| { type: 'glimpse:set-css'; css: string; requestId?: string }
	| { type: 'glimpse:remount'; requestId?: string }
	| { type: 'glimpse:list-tokens'; query?: string; limit?: number; requestId?: string }
	| { type: 'glimpse:set-props'; props: PropsPayload; requestId?: string }
	| { type: 'glimpse:reset-props'; requestId?: string }
	| { type: 'glimpse:get-state'; requestId?: string }
	| { type: 'glimpse:set-env'; env: Partial<CanvasEnv> }
	| { type: 'glimpse:run-steps'; runId: string; steps: Step[]; timeoutMs?: number }
	| { type: 'glimpse:inspect'; requestId?: string }
	| { type: 'glimpse:inspect-element'; selector: string; styles?: string[]; requestId?: string }
	| { type: 'glimpse:snapshot-html'; requestId?: string }
	| { type: 'glimpse:audit'; requestId?: string }
	| { type: 'glimpse:highlight'; target: string[] | null }
	| { type: 'glimpse:agent-call'; requestId: string; tool: AgentTool; input: JsonValue }

export type AgentTool = 'snapshot' | 'query' | 'act'
export const AGENT_TOOLS: readonly AgentTool[] = ['snapshot', 'query', 'act']

export type JsonValue =
	null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export type CanvasErrorCode = 'stylesheet' | 'render' | 'preserved'

export type CanvasMessage =
	| {
			type: 'glimpse:ready'
			agent: boolean
			id: string
			framework: string
			props: PropsPayload
			requestId: string | null
	  }
	| {
			type: 'glimpse:state'
			id: string | null
			framework: string | null
			props: PropsPayload
			requestId: string | null
	  }
	| {
			type: 'glimpse:error'
			message: string
			requestId: string | null
			code?: CanvasErrorCode
	  }
	| { type: 'glimpse:height'; height: number }
	| { type: 'glimpse:exit-preview' }
	| { type: 'glimpse:simulated-link'; name: string; href: string }
	| { type: 'glimpse:step'; runId: string; index: number; ok: boolean; error: string | null }
	| {
			type: 'glimpse:run-complete'
			runId: string
			ok: boolean
			inspection: Inspection
			tainted: boolean
	  }
	| { type: 'glimpse:inspection'; inspection: Inspection; requestId: string | null }
	| {
			type: 'glimpse:element-inspection'
			inspection: ElementInspection
			requestId: string | null
	  }
	| {
			type: 'glimpse:html-snapshot'
			html: string
			css: string
			width: number
			height: number
			truncated: boolean
			requestId: string | null
	  }
	| {
			type: 'glimpse:tokens'
			total: number
			returned: number
			tokens: CssToken[]
			requestId: string | null
	  }
	| { type: 'glimpse:audit-result'; report: A11yReport; requestId: string | null }
	| {
			type: 'glimpse:agent-result'
			requestId: string
			ok: boolean
			result: JsonValue
			error: string | null
			tainted: boolean
	  }

const ID = ID_PATTERN
const FRAMEWORK = /^[a-z][a-z0-9-]{0,31}$/
const PROP_NAME = /^[A-Za-z_$][\w$-]{0,63}$/
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_HTML_SNAPSHOT = 256 * 1024
export const MAX_CSS_SNAPSHOT = 512 * 1024
export const MAX_EPHEMERAL_CSS_CHARS = 128 * 1024
export const DEFAULT_TOKEN_LIMIT = 50
export const MAX_TOKEN_LIMIT = 200
export const MAX_TOKEN_QUERY = 200
export const MAX_TOKEN_NAME = 200
export const MAX_TOKEN_VALUE = 1000

export interface HtmlSnapshot {
	html: string
	css: string
	width: number
	height: number
	truncated: boolean
}

export const isRequestId = (v: unknown): v is string => typeof v === 'string' && RUN_ID.test(v)

const optionalRequestId = (data: Record<string, unknown>): string | undefined | null => {
	const id = data['requestId']
	if (id === undefined) return undefined
	return isRequestId(id) ? id : null
}
const requestField = (id: string | undefined): { requestId?: string } =>
	id === undefined ? {} : { requestId: id }
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
export const MAX_PROPS = 64
export const MAX_STATES_PER_EXAMPLE = 64
export const MAX_STATE_STEPS = 64
export const MAX_AX_NODES = 200
export const MAX_A11Y_RULES = 100
export const MAX_A11Y_NODES = 32
export const MAX_A11Y_TAGS = 32
export const MAX_A11Y_TARGET_PARTS = 16
export const MAX_A11Y_SNIPPET = 500
export const MAX_A11Y_SUMMARY = 1000
export const MIN_FIT_HEIGHT = 112
export const MAX_FIT_HEIGHT = 960
const MAX_JSON_DEPTH = 16
export const MAX_JSON_NODES = 4096
export const MAX_JSON_PAYLOAD = 128 * 1024
const MAX_STRING = 10_000
export const MAX_LINK_HREF = 2048
export const MAX_STEP_TARGET = 500
export const MAX_STEP_TEXT = MAX_STRING
export const MIN_STEP_TIMEOUT_MS = 50
export const MAX_STEP_TIMEOUT_MS = 15_000
export const MAX_ERROR_LENGTH = MAX_STRING
const MAX_TARGET = MAX_STEP_TARGET
const MAX_LABEL = 200
export const MAX_STATE_NAME_LENGTH = MAX_LABEL
const MAX_STATES = 12
export const MAX_HEIGHT = 100_000

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const proto: unknown = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function hasExactKeys(
	value: Record<string, unknown>,
	required: string[],
	optional: string[] = [],
): boolean {
	const keys = Object.keys(value)
	return (
		required.every(k => Object.hasOwn(value, k)) &&
		keys.every(k => required.includes(k) || optional.includes(k))
	)
}

const isString = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isTarget = (v: unknown): v is string => isString(v, MAX_TARGET) && v.trim() !== ''

export function isPropName(key: string): boolean {
	return PROP_NAME.test(key) && !FORBIDDEN.has(key)
}

export function isPropValue(v: unknown): v is PropValue {
	return (
		v === null ||
		typeof v === 'boolean' ||
		(typeof v === 'number' && Number.isFinite(v)) ||
		(typeof v === 'string' && v.length <= MAX_STRING)
	)
}

export function decodeProps(value: unknown): PropsPayload | null {
	if (!isPlainObject(value)) return null
	const entries = Object.entries(value)
	if (entries.length > MAX_PROPS) return null
	const props: PropsPayload = {}
	for (const [key, v] of entries) {
		if (!isPropName(key) || !isPropValue(v)) return null
		props[key] = v
	}
	return props
}

export function decodeEnv(value: unknown): Partial<CanvasEnv> | null {
	if (!isPlainObject(value)) return null
	if (!hasExactKeys(value, [], ['theme', 'dir', 'grid', 'outlines', 'reduceMotion'])) return null
	const env: Partial<CanvasEnv> = {}
	const { theme, dir, grid, outlines, reduceMotion } = value
	if (theme !== undefined) {
		if (theme !== 'light' && theme !== 'dark') return null
		env.theme = theme
	}
	if (dir !== undefined) {
		if (dir !== 'ltr' && dir !== 'rtl') return null
		env.dir = dir
	}
	for (const [key, flag] of [
		['grid', grid],
		['outlines', outlines],
		['reduceMotion', reduceMotion],
	] as const) {
		if (flag === undefined) continue
		if (typeof flag !== 'boolean') return null
		env[key] = flag
	}
	return env
}

function isPercentage(value: unknown): value is Percentage {
	return isString(value, 16) && /^\d+(?:\.\d+)?%$/.test(value) && Number.parseFloat(value) <= 100
}

function decodePoint(value: unknown): DragPoint | null {
	if (!Array.isArray(value) || value.length !== 2) return null
	const x: unknown = value[0]
	const y: unknown = value[1]
	return isPercentage(x) && isPercentage(y) ? [x, y] : null
}

export function decodeDrag(value: unknown): DragStep | null {
	if (!isPlainObject(value) || !hasExactKeys(value, ['target', 'from', 'to'])) return null
	const from = decodePoint(value['from'])
	const to = decodePoint(value['to'])
	const target = value['target']
	return isTarget(target) && from && to ? { target, from, to } : null
}

export function decodeStep(value: unknown): Step | null {
	if (!isPlainObject(value)) return null
	const keys = Object.keys(value)
	const key = keys[0]
	if (keys.length !== 1 || key === undefined) return null
	const arg = value[key]
	switch (key) {
		case 'drag': {
			const drag = decodeDrag(arg)
			return drag ? { drag } : null
		}
		case 'click':
			return isTarget(arg) ? { click: arg } : null
		case 'press':
			return isTarget(arg) ? { press: arg } : null
		case 'waitFor':
			return isTarget(arg) ? { waitFor: arg } : null
		case 'type': {
			if (!isPlainObject(arg) || !hasExactKeys(arg, ['text'], ['into'])) return null
			const { text, into } = arg
			if (!isString(text, MAX_STRING)) return null
			if (into === undefined) return { type: { text } }
			return isTarget(into) ? { type: { text, into } } : null
		}
		case 'act': {
			if (isTarget(arg)) return { act: arg }
			if (!isPlainObject(arg) || !hasExactKeys(arg, ['ref', 'action'], ['args'])) return null
			const { ref, action, args = [] } = arg
			if (!isTarget(ref) || !isTarget(action) || !Array.isArray(args)) return null
			if (args.length > MAX_PROPS || !args.every(isPropValue)) return null
			return { act: { ref, action, args: [...args] } }
		}
		default:
			return null
	}
}

export function decodeSteps(value: unknown): Step[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_STATE_STEPS) return null
	const steps: Step[] = []
	for (const raw of value) {
		const step = decodeStep(raw)
		if (!step) return null
		steps.push(step)
	}
	return steps
}

interface JsonBudget {
	nodes: number
	bytes: number
}

export interface DecodeJsonOptions {
	omitUndefined?: boolean
}

export function decodeJson(value: unknown, options: DecodeJsonOptions = {}): JsonValue | undefined {
	return decodeJsonWithin(value, 0, { nodes: 0, bytes: 0 }, options)
}

function spend(budget: JsonBudget, bytes: number): boolean {
	budget.nodes += 1
	budget.bytes += bytes
	return budget.nodes <= MAX_JSON_NODES && budget.bytes <= MAX_JSON_PAYLOAD
}

function utf8BytesWithin(str: string, limit: number): number {
	if (limit < 0 || str.length > limit) return limit + 1
	let bytes = 0
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i)
		if (code < 0x80) {
			bytes += 1
		} else if (code < 0x800) {
			bytes += 2
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
			const next = str.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4
				i += 1
			} else {
				bytes += 3
			}
		} else {
			bytes += 3
		}
		if (bytes > limit) return bytes
	}
	return bytes
}

function decodeJsonWithin(
	value: unknown,
	depth: number,
	budget: JsonBudget,
	options: DecodeJsonOptions,
): JsonValue | undefined {
	if (depth > MAX_JSON_DEPTH) return undefined
	if (value === null || typeof value === 'boolean') return spend(budget, 4) ? value : undefined
	if (typeof value === 'number')
		return Number.isFinite(value) && spend(budget, 8) ? value : undefined
	if (typeof value === 'string') {
		const bytes = utf8BytesWithin(value, MAX_JSON_PAYLOAD - budget.bytes - 2)
		return spend(budget, bytes + 2) ? value : undefined
	}
	if (Array.isArray(value)) {
		if (!spend(budget, 2)) return undefined
		const out: JsonValue[] = []
		for (const item of value) {
			const decoded = decodeJsonWithin(item, depth + 1, budget, options)
			if (decoded === undefined) return undefined
			out.push(decoded)
		}
		return out
	}
	if (!isPlainObject(value) || !spend(budget, 2)) return undefined
	const out: { [key: string]: JsonValue } = {}
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue
		if (FORBIDDEN.has(key) || key.length > 200) return undefined
		const item = value[key]
		if (options.omitUndefined && item === undefined) {
			if (!spend(budget, 0)) return undefined
			continue
		}
		const keyBytes = utf8BytesWithin(key, MAX_JSON_PAYLOAD - budget.bytes - 3)
		budget.bytes += keyBytes + 3
		if (budget.bytes > MAX_JSON_PAYLOAD) return undefined
		const decoded = decodeJsonWithin(item, depth + 1, budget, options)
		if (decoded === undefined) return undefined
		out[key] = decoded
	}
	return out
}

const isAgentTool = (v: unknown): v is AgentTool => AGENT_TOOLS.some(t => t === v)
const EPHEMERAL_JS_URL = /^\/__glimpse\/ephemeral\/[0-9a-f]{16,64}\.js$/
const EPHEMERAL_CSS_URL = /^\/__glimpse\/ephemeral\/[0-9a-f]{16,64}\.css$/

export function isEphemeralEntryUrl(value: unknown): value is string {
	return typeof value === 'string' && EPHEMERAL_JS_URL.test(value)
}

export function isEphemeralCssUrl(value: unknown): value is string {
	return typeof value === 'string' && EPHEMERAL_CSS_URL.test(value)
}

export function isHttpOrigin(value: unknown): value is string {
	if (typeof value !== 'string' || value.trim() === '') return false
	try {
		const parsed = new URL(value)
		return (
			(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
			parsed.origin === value &&
			parsed.username === '' &&
			parsed.password === '' &&
			parsed.pathname === '/' &&
			parsed.search === '' &&
			parsed.hash === ''
		)
	} catch {
		return false
	}
}

export function decodeHostMessage(data: unknown): HostMessage | null {
	if (!isPlainObject(data)) return null
	switch (data['type']) {
		case 'glimpse:mount': {
			const { id, framework } = data
			const requestId = optionalRequestId(data)
			if (!hasExactKeys(data, ['type', 'id'], ['framework', 'requestId'])) return null
			if (typeof id !== 'string' || !ID.test(id) || requestId === null) return null
			if (framework === undefined) return { type: 'glimpse:mount', id, ...requestField(requestId) }
			return typeof framework === 'string' && FRAMEWORK.test(framework)
				? { type: 'glimpse:mount', id, framework, ...requestField(requestId) }
				: null
		}
		case 'glimpse:mount-ephemeral': {
			const { id, framework, entryUrl, cssUrl } = data
			const requestId = optionalRequestId(data)
			if (
				!hasExactKeys(
					data,
					['type', 'id', 'framework', 'entryUrl', 'cssUrl', 'controls', 'props'],
					['requestId'],
				) ||
				requestId === null
			)
				return null
			if (typeof id !== 'string' || !ID.test(id)) return null
			if (typeof framework !== 'string' || !FRAMEWORK.test(framework)) return null
			if (!isEphemeralEntryUrl(entryUrl)) return null
			if (cssUrl !== null && !isEphemeralCssUrl(cssUrl)) return null
			const controls = decodeControlSpecs(data['controls'])
			const props = decodeProps(data['props'])
			if (!controls || !props) return null
			if (checkProps(controls, props) !== null) return null
			return {
				type: 'glimpse:mount-ephemeral',
				id,
				framework,
				entryUrl,
				cssUrl,
				controls,
				props,
				...requestField(requestId),
			}
		}
		case 'glimpse:set-css': {
			const requestId = optionalRequestId(data)
			if (!hasExactKeys(data, ['type', 'css'], ['requestId']) || requestId === null) return null
			const { css } = data
			if (typeof css !== 'string' || css.length > MAX_EPHEMERAL_CSS_CHARS) return null
			return { type: 'glimpse:set-css', css, ...requestField(requestId) }
		}
		case 'glimpse:remount': {
			const requestId = optionalRequestId(data)
			return hasExactKeys(data, ['type'], ['requestId']) && requestId !== null
				? { type: 'glimpse:remount', ...requestField(requestId) }
				: null
		}
		case 'glimpse:list-tokens': {
			const requestId = optionalRequestId(data)
			if (!hasExactKeys(data, ['type'], ['query', 'limit', 'requestId']) || requestId === null)
				return null
			const { query, limit } = data
			if (query !== undefined && !isString(query, MAX_TOKEN_QUERY)) return null
			if (
				limit !== undefined &&
				(typeof limit !== 'number' ||
					!Number.isInteger(limit) ||
					limit < 1 ||
					limit > MAX_TOKEN_LIMIT)
			) {
				return null
			}
			return {
				type: 'glimpse:list-tokens',
				...(query !== undefined ? { query } : {}),
				...(limit !== undefined ? { limit } : {}),
				...requestField(requestId),
			}
		}
		case 'glimpse:set-props': {
			const requestId = optionalRequestId(data)
			if (!hasExactKeys(data, ['type', 'props'], ['requestId']) || requestId === null) return null
			const props = decodeProps(data['props'])
			return props ? { type: 'glimpse:set-props', props, ...requestField(requestId) } : null
		}
		case 'glimpse:inspect-element': {
			const requestId = optionalRequestId(data)
			if (!hasExactKeys(data, ['type', 'selector'], ['styles', 'requestId']) || requestId === null)
				return null
			const selector = data['selector']
			if (
				typeof selector !== 'string' ||
				!selector.trim() ||
				selector.length > MAX_ELEMENT_SELECTOR
			)
				return null
			const rawStyles = data['styles']
			let styles: string[] | undefined
			if (rawStyles !== undefined) {
				if (!Array.isArray(rawStyles) || rawStyles.length > MAX_ELEMENT_STYLES) return null
				const checked: string[] = []
				for (const item of rawStyles) {
					if (typeof item !== 'string' || item.trim().length === 0 || item.length > 128) return null
					checked.push(item.trim())
				}
				styles = checked
			}
			return {
				type: 'glimpse:inspect-element',
				selector: selector.trim(),
				...(styles !== undefined ? { styles } : {}),
				...requestField(requestId),
			}
		}
		case 'glimpse:reset-props':
		case 'glimpse:get-state':
		case 'glimpse:inspect':
		case 'glimpse:snapshot-html':
		case 'glimpse:audit': {
			const requestId = optionalRequestId(data)
			return hasExactKeys(data, ['type'], ['requestId']) && requestId !== null
				? { type: data['type'], ...requestField(requestId) }
				: null
		}
		case 'glimpse:highlight': {
			if (!hasExactKeys(data, ['type', 'target'])) return null
			const target = data['target']
			if (target === null) return { type: 'glimpse:highlight', target: null }
			if (
				!Array.isArray(target) ||
				target.length === 0 ||
				target.length > MAX_A11Y_TARGET_PARTS ||
				!target.every(part => isTarget(part))
			) {
				return null
			}
			return { type: 'glimpse:highlight', target: [...target] }
		}
		case 'glimpse:set-env': {
			if (!hasExactKeys(data, ['type', 'env'])) return null
			const env = decodeEnv(data['env'])
			return env ? { type: 'glimpse:set-env', env } : null
		}
		case 'glimpse:agent-call': {
			const { requestId, tool } = data
			if (!hasExactKeys(data, ['type', 'requestId', 'tool', 'input'])) return null
			if (!isRequestId(requestId) || !isAgentTool(tool)) return null
			const input = decodeJson(data['input'])
			return input === undefined ? null : { type: 'glimpse:agent-call', requestId, tool, input }
		}
		case 'glimpse:run-steps': {
			const { runId } = data
			if (!hasExactKeys(data, ['type', 'runId', 'steps'], ['timeoutMs'])) return null
			if (typeof runId !== 'string' || !RUN_ID.test(runId)) return null
			const rawTimeout = data['timeoutMs']
			let timeoutMs: number | undefined
			if (rawTimeout !== undefined) {
				if (
					typeof rawTimeout !== 'number' ||
					!Number.isInteger(rawTimeout) ||
					rawTimeout < MIN_STEP_TIMEOUT_MS ||
					rawTimeout > MAX_STEP_TIMEOUT_MS
				) {
					return null
				}
				timeoutMs = rawTimeout
			}
			const steps = decodeSteps(data['steps'])
			return steps
				? {
						type: 'glimpse:run-steps',
						runId,
						steps,
						...(timeoutMs !== undefined ? { timeoutMs } : {}),
					}
				: null
		}
		default:
			return null
	}
}

function decodeAxNode(value: unknown): AxNode | null {
	if (!isPlainObject(value) || !hasExactKeys(value, ['role', 'name', 'tag', 'depth', 'states']))
		return null
	const { role, name, tag, depth, states } = value
	if (!isString(role, 64) || !isString(name, MAX_LABEL) || !isString(tag, 64)) return null
	if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0 || depth > 64) return null
	if (!Array.isArray(states) || states.length > MAX_STATES) return null
	if (!states.every(s => isString(s, 32))) return null
	return { role, name, tag, depth, states: [...states] }
}

function decodeStringRecord(
	value: unknown,
	maxEntries: number,
	maxKey: number,
	maxValue: number,
): Record<string, string> | null {
	if (!isPlainObject(value)) return null
	const entries = Object.entries(value)
	if (entries.length > maxEntries) return null
	const out: Record<string, string> = {}
	for (const [k, v] of entries) {
		if (k.length === 0 || k.length > maxKey || typeof v !== 'string' || v.length > maxValue)
			return null
		out[k] = v
	}
	return out
}

function decodeElementInspection(value: unknown): ElementInspection | null {
	if (!isPlainObject(value)) return null
	const { selector, found, matchCount } = value
	if (
		typeof selector !== 'string' ||
		selector.length === 0 ||
		selector.length > MAX_ELEMENT_SELECTOR ||
		typeof found !== 'boolean' ||
		typeof matchCount !== 'number' ||
		!Number.isInteger(matchCount) ||
		matchCount < 0
	) {
		return null
	}
	if (!found) {
		if (!hasExactKeys(value, ['selector', 'found', 'matchCount'], ['hint'])) return null
		const hint = value['hint']
		if (hint !== undefined && (typeof hint !== 'string' || hint.length > MAX_ELEMENT_STYLE_VALUE))
			return null
		return {
			selector,
			found: false,
			matchCount,
			...(hint !== undefined ? { hint } : {}),
		}
	}
	if (
		!hasExactKeys(value, [
			'selector',
			'found',
			'matchCount',
			'tag',
			'id',
			'classes',
			'text',
			'role',
			'name',
			'states',
			'focused',
			'rect',
			'styles',
			'attributes',
		])
	) {
		return null
	}
	const { tag, id, classes, text, role, name, states, focused, rect } = value
	if (
		typeof tag !== 'string' ||
		tag.length === 0 ||
		tag.length > 64 ||
		(id !== null && (typeof id !== 'string' || id.length > 256)) ||
		!Array.isArray(classes) ||
		classes.length > MAX_ELEMENT_CLASSES ||
		typeof text !== 'string' ||
		text.length > MAX_ELEMENT_TEXT ||
		(role !== null && (typeof role !== 'string' || role.length > 64)) ||
		typeof name !== 'string' ||
		name.length > 256 ||
		!Array.isArray(states) ||
		states.length > 32 ||
		typeof focused !== 'boolean' ||
		!isPlainObject(rect)
	) {
		return null
	}
	const decodedClasses: string[] = []
	for (const c of classes) {
		if (typeof c !== 'string' || c.length > 128) return null
		decodedClasses.push(c)
	}
	const decodedStates: string[] = []
	for (const s of states) {
		if (typeof s !== 'string' || s.length > 64) return null
		decodedStates.push(s)
	}
	const { x, y, width, height } = rect
	if (
		typeof x !== 'number' ||
		!Number.isFinite(x) ||
		typeof y !== 'number' ||
		!Number.isFinite(y) ||
		typeof width !== 'number' ||
		!Number.isFinite(width) ||
		typeof height !== 'number' ||
		!Number.isFinite(height)
	) {
		return null
	}
	const styles = decodeStringRecord(
		value['styles'],
		MAX_ELEMENT_STYLES,
		128,
		MAX_ELEMENT_STYLE_VALUE,
	)
	const attributes = decodeStringRecord(
		value['attributes'],
		MAX_ELEMENT_ATTRS,
		128,
		MAX_ELEMENT_STYLE_VALUE,
	)
	if (!styles || !attributes) return null
	return {
		selector,
		found: true,
		matchCount,
		tag,
		id,
		classes: decodedClasses,
		text,
		role,
		name,
		states: decodedStates,
		focused,
		rect: { x, y, width, height },
		styles,
		attributes,
	}
}

export function decodeInspection(value: unknown): Inspection | null {
	if (!isPlainObject(value) || !hasExactKeys(value, ['focus', 'nodes', 'truncated'])) return null
	const { focus, nodes, truncated } = value
	if (typeof truncated !== 'boolean' || !Array.isArray(nodes) || nodes.length > MAX_AX_NODES)
		return null
	const decodedFocus = focus === null ? null : decodeAxNode(focus)
	if (focus !== null && !decodedFocus) return null
	const decoded: AxNode[] = []
	for (const node of nodes) {
		const n = decodeAxNode(node)
		if (!n) return null
		decoded.push(n)
	}
	return { focus: decodedFocus, nodes: decoded, truncated }
}

const isA11yImpact = (v: unknown): v is A11yImpact => A11Y_IMPACTS.some(impact => impact === v)

function decodeA11yNode(value: unknown): A11yNodeResult | null {
	if (!isPlainObject(value) || !hasExactKeys(value, ['target', 'html', 'summary'])) return null
	const { target, html, summary } = value
	if (
		!Array.isArray(target) ||
		target.length > MAX_A11Y_TARGET_PARTS ||
		!target.every(part => isString(part, MAX_TARGET))
	) {
		return null
	}
	if (!isString(html, MAX_A11Y_SNIPPET) || !isString(summary, MAX_A11Y_SUMMARY)) return null
	return { target: [...target], html, summary }
}

function decodeA11yViolation(value: unknown): A11yViolation | null {
	if (
		!isPlainObject(value) ||
		!hasExactKeys(value, ['id', 'impact', 'help', 'helpUrl', 'tags', 'nodes'])
	) {
		return null
	}
	const { id, impact, help, helpUrl, tags, nodes } = value
	if (
		!isString(id, 128) ||
		(impact !== null && !isA11yImpact(impact)) ||
		!isString(help, MAX_A11Y_SNIPPET) ||
		!isString(helpUrl, MAX_A11Y_SNIPPET)
	) {
		return null
	}
	if (!Array.isArray(tags) || tags.length > MAX_A11Y_TAGS || !tags.every(t => isString(t, 64))) {
		return null
	}
	if (!Array.isArray(nodes) || nodes.length > MAX_A11Y_NODES) return null
	const decodedNodes: A11yNodeResult[] = []
	for (const node of nodes) {
		const decoded = decodeA11yNode(node)
		if (!decoded) return null
		decodedNodes.push(decoded)
	}
	return { id, impact, help, helpUrl, tags: [...tags], nodes: decodedNodes }
}

export function decodeA11yReport(value: unknown): A11yReport | null {
	if (
		!isPlainObject(value) ||
		!hasExactKeys(value, ['available', 'violations', 'incomplete', 'passes', 'truncated', 'error'])
	) {
		return null
	}
	const { available, violations, incomplete, passes, truncated, error } = value
	if (
		typeof available !== 'boolean' ||
		typeof truncated !== 'boolean' ||
		typeof passes !== 'number' ||
		!Number.isInteger(passes) ||
		passes < 0
	) {
		return null
	}
	if (error !== null && !isString(error, MAX_ERROR_LENGTH)) return null
	if (
		!Array.isArray(violations) ||
		violations.length > MAX_A11Y_RULES ||
		!Array.isArray(incomplete) ||
		incomplete.length > MAX_A11Y_RULES
	) {
		return null
	}
	const decodedViolations: A11yViolation[] = []
	for (const item of violations) {
		const decoded = decodeA11yViolation(item)
		if (!decoded) return null
		decodedViolations.push(decoded)
	}
	const decodedIncomplete: A11yViolation[] = []
	for (const item of incomplete) {
		const decoded = decodeA11yViolation(item)
		if (!decoded) return null
		decodedIncomplete.push(decoded)
	}
	return {
		available,
		violations: decodedViolations,
		incomplete: decodedIncomplete,
		passes,
		truncated,
		error,
	}
}

export function decodeA11yRuntimeConfig(value: unknown): A11yRuntimeConfig | null {
	if (!isPlainObject(value) || !hasExactKeys(value, ['entry', 'tags', 'disabledRules'])) return null
	const { entry, tags, disabledRules } = value
	if (!isString(entry, MAX_A11Y_SNIPPET) || entry === '') return null
	if (
		!Array.isArray(tags) ||
		tags.length > MAX_A11Y_TAGS ||
		!tags.every((t): t is string => isString(t, 64) && t !== '')
	) {
		return null
	}
	if (
		!Array.isArray(disabledRules) ||
		disabledRules.length > MAX_A11Y_RULES ||
		!disabledRules.every((r): r is string => isString(r, 128) && r !== '')
	) {
		return null
	}
	return { entry, tags: [...tags], disabledRules: [...disabledRules] }
}

const isNullableId = (v: unknown): v is string | null =>
	v === null || (typeof v === 'string' && ID.test(v))
const isNullableFramework = (v: unknown): v is string | null =>
	v === null || (typeof v === 'string' && FRAMEWORK.test(v))

export function decodeCanvasMessage(data: unknown): CanvasMessage | null {
	if (!isPlainObject(data)) return null
	switch (data['type']) {
		case 'glimpse:ready':
		case 'glimpse:state': {
			const keys =
				data['type'] === 'glimpse:ready'
					? ['type', 'id', 'framework', 'props', 'requestId', 'agent']
					: ['type', 'id', 'framework', 'props', 'requestId']
			if (!hasExactKeys(data, keys)) return null
			const { id, framework, requestId } = data
			const props = decodeProps(data['props'])
			if (!props || !isNullableId(id) || !isNullableFramework(framework)) return null
			if (requestId !== null && !isRequestId(requestId)) return null
			if (data['type'] === 'glimpse:state')
				return { type: 'glimpse:state', id, framework, props, requestId }
			const agent = data['agent']
			if (id === null || framework === null || typeof agent !== 'boolean') return null
			return { type: 'glimpse:ready', id, framework, props, requestId, agent }
		}
		case 'glimpse:error': {
			const { message, requestId, code } = data
			if (requestId !== null && !isRequestId(requestId)) return null
			if (code !== undefined && code !== 'stylesheet' && code !== 'render' && code !== 'preserved')
				return null
			return hasExactKeys(data, ['type', 'message', 'requestId'], ['code']) &&
				isString(message, MAX_ERROR_LENGTH)
				? {
						type: 'glimpse:error',
						message,
						requestId,
						...(code === undefined ? {} : { code }),
					}
				: null
		}
		case 'glimpse:simulated-link': {
			const { name, href } = data
			return hasExactKeys(data, ['type', 'name', 'href']) &&
				isString(name, MAX_LABEL) &&
				isString(href, MAX_LINK_HREF)
				? { type: 'glimpse:simulated-link', name, href }
				: null
		}
		case 'glimpse:height': {
			const { height } = data
			return hasExactKeys(data, ['type', 'height']) &&
				typeof height === 'number' &&
				Number.isInteger(height) &&
				height >= 0 &&
				height <= MAX_HEIGHT
				? { type: 'glimpse:height', height }
				: null
		}
		case 'glimpse:exit-preview': {
			return hasExactKeys(data, ['type']) ? { type: 'glimpse:exit-preview' } : null
		}
		case 'glimpse:step': {
			if (!hasExactKeys(data, ['type', 'runId', 'index', 'ok', 'error'])) return null
			const { runId, index, ok, error } = data
			if (typeof runId !== 'string' || !RUN_ID.test(runId) || typeof ok !== 'boolean') return null
			if (
				typeof index !== 'number' ||
				!Number.isInteger(index) ||
				index < 0 ||
				index >= MAX_STATE_STEPS
			)
				return null
			if (error !== null && !isString(error, MAX_ERROR_LENGTH)) return null
			return { type: 'glimpse:step', runId, index, ok, error }
		}
		case 'glimpse:run-complete': {
			if (!hasExactKeys(data, ['type', 'runId', 'ok', 'inspection', 'tainted'])) return null
			const { runId, ok, tainted } = data
			const inspection = decodeInspection(data['inspection'])
			if (typeof runId !== 'string' || !RUN_ID.test(runId) || typeof ok !== 'boolean') return null
			if (typeof tainted !== 'boolean') return null
			return inspection ? { type: 'glimpse:run-complete', runId, ok, inspection, tainted } : null
		}
		case 'glimpse:agent-result': {
			const { requestId, ok, error, tainted } = data
			if (!hasExactKeys(data, ['type', 'requestId', 'ok', 'result', 'error', 'tainted']))
				return null
			if (!isRequestId(requestId) || typeof ok !== 'boolean' || typeof tainted !== 'boolean')
				return null
			if (error !== null && !isString(error, MAX_ERROR_LENGTH)) return null
			const result = decodeJson(data['result'])
			return result === undefined
				? null
				: { type: 'glimpse:agent-result', requestId, ok, result, error, tainted }
		}
		case 'glimpse:inspection': {
			const { requestId } = data
			if (!hasExactKeys(data, ['type', 'inspection', 'requestId'])) return null
			if (requestId !== null && !isRequestId(requestId)) return null
			const inspection = decodeInspection(data['inspection'])
			return inspection ? { type: 'glimpse:inspection', inspection, requestId } : null
		}
		case 'glimpse:element-inspection': {
			const { requestId } = data
			if (!hasExactKeys(data, ['type', 'inspection', 'requestId'])) return null
			if (requestId !== null && !isRequestId(requestId)) return null
			const inspection = decodeElementInspection(data['inspection'])
			return inspection ? { type: 'glimpse:element-inspection', inspection, requestId } : null
		}
		case 'glimpse:html-snapshot': {
			const { html, css, width, height, truncated, requestId } = data
			if (!hasExactKeys(data, ['type', 'html', 'css', 'width', 'height', 'truncated', 'requestId']))
				return null
			if (requestId !== null && !isRequestId(requestId)) return null
			if (
				typeof html !== 'string' ||
				html.length > MAX_HTML_SNAPSHOT ||
				typeof css !== 'string' ||
				css.length > MAX_CSS_SNAPSHOT ||
				typeof truncated !== 'boolean'
			) {
				return null
			}
			if (
				typeof width !== 'number' ||
				!Number.isInteger(width) ||
				width < 0 ||
				width > MAX_HEIGHT ||
				typeof height !== 'number' ||
				!Number.isInteger(height) ||
				height < 0 ||
				height > MAX_HEIGHT
			) {
				return null
			}
			return {
				type: 'glimpse:html-snapshot',
				html,
				css,
				width,
				height,
				truncated,
				requestId,
			}
		}
		case 'glimpse:tokens': {
			const { total, returned, tokens, requestId } = data
			if (!hasExactKeys(data, ['type', 'total', 'returned', 'tokens', 'requestId'])) return null
			if (requestId !== null && !isRequestId(requestId)) return null
			if (
				typeof total !== 'number' ||
				!Number.isInteger(total) ||
				total < 0 ||
				typeof returned !== 'number' ||
				!Number.isInteger(returned) ||
				returned < 0 ||
				returned > MAX_TOKEN_LIMIT ||
				!Array.isArray(tokens) ||
				tokens.length !== returned
			) {
				return null
			}
			const decoded: CssToken[] = []
			for (const item of tokens) {
				if (!isPlainObject(item) || !hasExactKeys(item, ['name', 'value'])) return null
				const { name, value } = item
				if (
					!isString(name, MAX_TOKEN_NAME) ||
					!name.startsWith('--') ||
					!isString(value, MAX_TOKEN_VALUE)
				) {
					return null
				}
				decoded.push({ name, value })
			}
			return { type: 'glimpse:tokens', total, returned, tokens: decoded, requestId }
		}
		case 'glimpse:audit-result': {
			const { requestId } = data
			if (!hasExactKeys(data, ['type', 'report', 'requestId'])) return null
			if (requestId !== null && !isRequestId(requestId)) return null
			const report = decodeA11yReport(data['report'])
			return report ? { type: 'glimpse:audit-result', report, requestId } : null
		}
		default:
			return null
	}
}

export interface ControlSpec {
	name: string
	type: 'string' | 'number' | 'boolean' | 'select'
	options?: PropValue[]
}

const CONTROL_TYPES: readonly ControlSpec['type'][] = ['string', 'number', 'boolean', 'select']
const isControlType = (v: unknown): v is ControlSpec['type'] => CONTROL_TYPES.some(t => t === v)

interface ControlLike<V = unknown> {
	name: string
	type: string
	default?: V
	options?: readonly V[]
}

function fitsControl(
	type: ControlSpec['type'],
	value: unknown,
	options: readonly unknown[] | undefined,
): value is PropValue {
	if (!isPropValue(value)) return false
	if (value === null) return true
	return type === 'select' ? (options ?? []).includes(value) : typeof value === type
}

export function boundControls<V, T extends ControlLike<V>>(controls: readonly T[]): T[] {
	const out: T[] = []
	for (const control of controls) {
		if (out.length >= MAX_PROPS) break
		if (!isPropName(control.name) || !isControlType(control.type)) continue
		if (control.type === 'select') {
			const options = [...new Set((control.options ?? []).filter(v => isPropValue(v)))].slice(
				0,
				MAX_PROPS,
			)
			if (options.length === 0) continue
			const next: T = { ...control, options }
			if (control.default !== undefined && !fitsControl('select', control.default, options))
				delete next.default
			out.push(next)
		} else {
			const next: T = { ...control }
			delete next.options
			if (control.default !== undefined && !fitsControl(control.type, control.default, undefined))
				delete next.default
			out.push(next)
		}
	}
	return out
}

export function toControlSpecs(controls: readonly ControlLike[]): ControlSpec[] {
	return boundControls(controls).map((c): ControlSpec => {
		const type = isControlType(c.type) ? c.type : 'string'
		return type === 'select'
			? { name: c.name, type, options: (c.options ?? []).filter(isPropValue) }
			: { name: c.name, type }
	})
}

export function decodeControlSpecs(value: unknown): ControlSpec[] | null {
	if (!Array.isArray(value) || value.length > MAX_PROPS) return null
	const specs: ControlSpec[] = []
	for (const raw of value) {
		if (!isPlainObject(raw) || !hasExactKeys(raw, ['name', 'type'], ['options'])) return null
		const { name, type, options } = raw
		if (typeof name !== 'string' || !isPropName(name) || !isControlType(type)) return null
		if (type === 'select') {
			if (!Array.isArray(options) || options.length === 0 || options.length > MAX_PROPS) return null
			if (!options.every(isPropValue)) return null
			specs.push({ name, type, options: [...options] })
		} else {
			if (options !== undefined) return null
			specs.push({ name, type })
		}
	}
	return specs
}

export function checkProps(controls: readonly ControlSpec[], props: PropsPayload): string | null {
	for (const [name, value] of Object.entries(props)) {
		const control = controls.find(c => c.name === name)
		if (!control) return `"${name}" is not a declared control`
		if (value === null) continue
		const fits =
			control.type === 'select'
				? (control.options ?? []).some(o => o === value)
				: typeof value === control.type
		if (!fits) {
			const expected =
				control.type === 'select'
					? (control.options ?? []).map(o => JSON.stringify(o)).join(' | ')
					: control.type
			return `"${name}" must be ${expected}`
		}
	}
	return null
}
