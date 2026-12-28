import {
	type CssToken,
	DEFAULT_TOKEN_LIMIT,
	MAX_TOKEN_LIMIT,
	MAX_TOKEN_NAME,
	MAX_TOKEN_VALUE,
	type TokenList,
} from './protocol.js'

const MAX_RULE_DEPTH = 16
const MAX_VISITED_RULES = 50_000
const CUSTOM_PROP_DECL_RE = /(?:^|[;{\s])(--[A-Za-z0-9_-]+)\s*:\s*([^;{}]+)/g

interface StyleDeclarationLike {
	readonly length: number
	readonly [index: number]: string | undefined
	getPropertyValue(property: string): string
}

function isStyleDeclarationLike(value: unknown): value is StyleDeclarationLike {
	return (
		typeof value === 'object' &&
		value !== null &&
		'length' in value &&
		typeof value.length === 'number' &&
		'getPropertyValue' in value &&
		typeof value.getPropertyValue === 'function'
	)
}

function isRuleListLike(value: unknown): value is ArrayLike<CSSRule> {
	return (
		typeof value === 'object' &&
		value !== null &&
		'length' in value &&
		typeof value.length === 'number'
	)
}

function recordDeclarationsFromRule(
	rule: CSSRule,
	target: Map<string, string>,
	rootTarget: Map<string, string> | null,
	rootEl: Element | null,
): void {
	if (!('style' in rule)) return
	const style = rule.style
	let selectorMatchesRoot = false
	if (rootTarget && rootEl && 'selectorText' in rule && typeof rule.selectorText === 'string') {
		try {
			selectorMatchesRoot = rootEl.matches(rule.selectorText)
		} catch {
			selectorMatchesRoot = false
		}
	}
	const record = (rawName: string, rawValue: string) => {
		const name = rawName.trim()
		if (!name.startsWith('--') || name.length > MAX_TOKEN_NAME) return
		const value = rawValue.trim().slice(0, MAX_TOKEN_VALUE)
		if (value === '') return
		target.set(name, value)
		if (selectorMatchesRoot && rootTarget) rootTarget.set(name, value)
	}
	let foundViaStyle = false
	if (isStyleDeclarationLike(style)) {
		for (let i = 0; i < style.length; i++) {
			const prop = style[i]
			if (!prop?.startsWith('--')) continue
			foundViaStyle = true
			record(prop, style.getPropertyValue(prop))
		}
	}
	if (!foundViaStyle && typeof rule.cssText === 'string' && rule.cssText.includes('--')) {
		const brace = rule.cssText.indexOf('{')
		const body = brace === -1 ? rule.cssText : rule.cssText.slice(brace + 1)
		for (const match of body.matchAll(CUSTOM_PROP_DECL_RE)) {
			const name = match[1]
			const value = match[2]
			if (name && value) record(name, value)
		}
	}
}

export function collectCssTokens(
	doc: Document,
	options: { query?: string; limit?: number } = {},
): TokenList {
	const declared = new Map<string, string>()
	const rootValues = new Map<string, string>()
	const rootEl = doc.documentElement
	const win = doc.defaultView
	let visited = 0

	const mediaMatches = (media: unknown): boolean => {
		if (!win || typeof win.matchMedia !== 'function') return true
		const text =
			typeof media === 'object' && media !== null && 'mediaText' in media
				? typeof media.mediaText === 'string'
					? media.mediaText.trim()
					: ''
				: typeof media === 'string'
					? media.trim()
					: ''
		if (!text) return true
		try {
			return win.matchMedia(text).matches
		} catch {
			return false
		}
	}

	const walkRules = (rules: ArrayLike<CSSRule>, depth: number) => {
		if (depth > MAX_RULE_DEPTH || visited >= MAX_VISITED_RULES) return
		for (let i = 0; i < rules.length; i++) {
			if (visited >= MAX_VISITED_RULES) return
			const rule = rules[i]
			if (!rule) continue
			visited++
			if ('media' in rule && !mediaMatches(rule.media)) continue
			recordDeclarationsFromRule(rule, declared, rootValues, rootEl)
			if ('cssRules' in rule) {
				try {
					const nested: unknown = rule.cssRules
					if (isRuleListLike(nested) && nested.length > 0) walkRules(nested, depth + 1)
				} catch {
					// Ignore inaccessible nested rules
				}
			}
		}
	}

	const internalSheets = new Set<CSSStyleSheet>()
	for (const el of doc.querySelectorAll(
		'#glimpse-canvas-base, #glimpse-env, [data-glimpse-internal]',
	)) {
		if ('sheet' in el && el.sheet instanceof CSSStyleSheet) internalSheets.add(el.sheet)
	}

	for (const sheet of Array.from(doc.styleSheets)) {
		if (internalSheets.has(sheet)) continue
		if (!mediaMatches(sheet.media)) continue
		const owner = sheet.ownerNode
		if (
			owner instanceof Element &&
			(owner.id === 'glimpse-canvas-base' ||
				owner.id === 'glimpse-env' ||
				owner.hasAttribute('data-glimpse-internal'))
		) {
			continue
		}
		try {
			const rules = sheet.cssRules
			if (rules) walkRules(rules, 0)
		} catch {
			// Cross-origin stylesheet — skip
		}
	}

	const q = options.query?.trim().toLowerCase() ?? ''
	const matched: CssToken[] = []
	for (const [name, fallback] of declared) {
		const value = rootValues.get(name) ?? fallback
		if (q === '' || name.toLowerCase().includes(q) || value.toLowerCase().includes(q)) {
			matched.push({ name, value })
		}
	}
	matched.sort((a, b) => a.name.localeCompare(b.name))
	const limit = Math.max(
		1,
		Math.min(MAX_TOKEN_LIMIT, Math.trunc(options.limit ?? DEFAULT_TOKEN_LIMIT)),
	)
	const tokens = matched.slice(0, limit)
	return {
		total: matched.length,
		returned: tokens.length,
		tokens,
	}
}
