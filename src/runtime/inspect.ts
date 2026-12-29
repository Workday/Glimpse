import {
	type AxNode,
	type ElementInspection,
	type Inspection,
	MAX_AX_NODES,
	MAX_ELEMENT_ATTRS,
	MAX_ELEMENT_CLASSES,
	MAX_ELEMENT_STYLES,
	MAX_ELEMENT_STYLE_VALUE,
	MAX_ELEMENT_TEXT,
} from './protocol.js'

const MAX_DEPTH = 32
const MAX_NAME = 120
const MAX_STATES = 12

const IMPLICIT_ROLES: Record<string, string> = {
	article: 'article',
	aside: 'complementary',
	button: 'button',
	dialog: 'dialog',
	fieldset: 'group',
	h1: 'heading',
	h2: 'heading',
	h3: 'heading',
	h4: 'heading',
	h5: 'heading',
	h6: 'heading',
	hr: 'separator',
	li: 'listitem',
	main: 'main',
	meter: 'meter',
	nav: 'navigation',
	ol: 'list',
	option: 'option',
	progress: 'progressbar',
	table: 'table',
	tbody: 'rowgroup',
	td: 'cell',
	textarea: 'textbox',
	th: 'columnheader',
	thead: 'rowgroup',
	tr: 'row',
	ul: 'list',
}

const INPUT_ROLES: Record<string, string> = {
	button: 'button',
	checkbox: 'checkbox',
	email: 'textbox',
	image: 'button',
	number: 'spinbutton',
	password: 'textbox',
	radio: 'radio',
	range: 'slider',
	reset: 'button',
	search: 'searchbox',
	submit: 'button',
	tel: 'textbox',
	text: 'textbox',
	url: 'textbox',
}

const NON_TEXTBOX_INPUT_TYPES = new Set([
	'color',
	'date',
	'datetime-local',
	'file',
	'hidden',
	'month',
	'time',
	'week',
])

const COMBOBOX_INPUT_TYPES = new Set(['email', 'search', 'tel', 'text', 'url'])

const KNOWN_ARIA_ROLES = new Set([
	'alert',
	'alertdialog',
	'application',
	'article',
	'banner',
	'blockquote',
	'button',
	'caption',
	'cell',
	'checkbox',
	'code',
	'columnheader',
	'combobox',
	'complementary',
	'contentinfo',
	'definition',
	'deletion',
	'dialog',
	'directory',
	'document',
	'emphasis',
	'feed',
	'figure',
	'form',
	'generic',
	'grid',
	'gridcell',
	'group',
	'heading',
	'img',
	'insertion',
	'link',
	'list',
	'listbox',
	'listitem',
	'log',
	'main',
	'mark',
	'marquee',
	'math',
	'menu',
	'menubar',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'meter',
	'navigation',
	'note',
	'option',
	'paragraph',
	'progressbar',
	'radio',
	'radiogroup',
	'region',
	'row',
	'rowgroup',
	'rowheader',
	'scrollbar',
	'search',
	'searchbox',
	'separator',
	'slider',
	'spinbutton',
	'status',
	'strong',
	'subscript',
	'superscript',
	'switch',
	'tab',
	'table',
	'tablist',
	'tabpanel',
	'term',
	'textbox',
	'time',
	'timer',
	'toolbar',
	'tooltip',
	'tree',
	'treegrid',
	'treeitem',
])

const GLOBAL_ARIA_ATTRS = new Set([
	'aria-atomic',
	'aria-braillelabel',
	'aria-brailleroledescription',
	'aria-busy',
	'aria-controls',
	'aria-current',
	'aria-describedby',
	'aria-description',
	'aria-details',
	'aria-dropeffect',
	'aria-errormessage',
	'aria-flowto',
	'aria-grabbed',
	'aria-haspopup',
	'aria-invalid',
	'aria-keyshortcuts',
	'aria-label',
	'aria-labelledby',
	'aria-live',
	'aria-owns',
	'aria-relevant',
	'aria-roledescription',
])

const NAME_FROM_CONTENT = new Set([
	'button',
	'cell',
	'checkbox',
	'columnheader',
	'gridcell',
	'heading',
	'link',
	'listitem',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'option',
	'radio',
	'row',
	'rowheader',
	'switch',
	'tab',
	'tooltip',
	'treeitem',
])

const SECTIONING_ANCESTORS = new Set(['article', 'aside', 'main', 'nav', 'section'])
const NATIVELY_DISABLEABLE = new Set([
	'button',
	'fieldset',
	'input',
	'optgroup',
	'option',
	'select',
	'textarea',
])
const FIELDSET_AFFECTED = new Set([
	'button',
	'fieldset',
	'input',
	'object',
	'output',
	'select',
	'textarea',
])
const LABELABLE_TAGS = new Set([
	'button',
	'input',
	'meter',
	'output',
	'progress',
	'select',
	'textarea',
])
const EMBEDDED_CONTROL_ROLES = new Set([
	'combobox',
	'listbox',
	'meter',
	'progressbar',
	'range',
	'slider',
	'spinbutton',
	'textbox',
])
const BLOCK_DISPLAY = new Set([
	'block',
	'flex',
	'grid',
	'list-item',
	'table',
	'table-caption',
	'table-cell',
	'table-row',
])

export const INTERNAL_ATTRIBUTE = 'data-glimpse-internal'
const NEVER_RENDERED = new Set(['template', 'script', 'style', 'noscript', 'head', 'meta', 'link'])

const own = (table: Record<string, string>, key: string): string | undefined =>
	Object.hasOwn(table, key) ? table[key] : undefined

const isElementNode = (node: unknown): node is Element =>
	typeof node === 'object' && node !== null && 'nodeType' in node && node.nodeType === 1

const isSlotElement = (node: Node): node is HTMLSlotElement =>
	isElementNode(node) &&
	node.localName === 'slot' &&
	'assignedNodes' in node &&
	typeof node.assignedNodes === 'function'

export function isFirstDetailsSummary(el: Element): boolean {
	const parent = el.parentElement
	if (!parent || parent.localName !== 'details' || el.localName !== 'summary') return false
	for (const child of parent.children) {
		if (child.localName === 'summary') return child === el
	}
	return false
}

function isHiddenInClosedDetails(el: Element): boolean {
	const parent = el.parentElement
	if (!parent || parent.localName !== 'details' || parent.hasAttribute('open')) return false
	return !isFirstDetailsSummary(el)
}

function assignedSlotOf(el: Element): HTMLSlotElement | null {
	if (el.assignedSlot) return el.assignedSlot
	const hostShadow = el.parentElement?.shadowRoot
	if (!hostShadow) return null
	for (const slot of hostShadow.querySelectorAll('slot')) {
		if (isSlotElement(slot) && slot.assignedNodes({ flatten: true }).includes(el)) return slot
	}
	return null
}

export function isUnslotted(el: Element): boolean {
	return Boolean(el.parentElement?.shadowRoot && !assignedSlotOf(el))
}

export function flatParent(el: Element): Element | null {
	const slot = assignedSlotOf(el)
	if (slot) return slot
	if (el.parentElement) {
		if (el.parentElement.shadowRoot) return null
		return el.parentElement
	}
	const top: Node = el.getRootNode()
	const host: unknown = 'host' in top ? top.host : null
	return isElementNode(host) ? host : null
}

function expandSlot(slot: HTMLSlotElement, out: Node[]): void {
	if (isSubtreeHiddenFromRendering(slot) || hasInertSelf(slot)) return
	const assigned = slot.assignedNodes()
	const items = assigned.length > 0 ? assigned : [...slot.childNodes]
	for (const item of items) {
		if (isSlotElement(item)) expandSlot(item, out)
		else out.push(item)
	}
}

export function flattenedNodes(parent: Node): Node[] {
	if (isElementNode(parent) && parent.shadowRoot) {
		return flattenedNodes(parent.shadowRoot)
	}
	const out: Node[] = []
	for (const child of parent.childNodes) {
		if (isSlotElement(child)) expandSlot(child, out)
		else out.push(child)
	}
	return out
}

export function flattenedElements(parent: Node): Element[] {
	const out: Element[] = []
	for (const node of flattenedNodes(parent)) {
		if (isElementNode(node)) out.push(node)
	}
	return out
}

function hasInertSelf(el: Element): boolean {
	return el.hasAttribute('inert') || ('inert' in el && (el as { inert?: unknown }).inert === true)
}

function activeModal(doc: Document) {
	try {
		const focused = activeElementIn(doc.body)
		for (let n = focused; n; n = flatParent(n)) {
			if (n.localName === 'dialog' && n.matches(':modal')) return n
		}
		return [...doc.querySelectorAll('dialog[open]')].find(dialog => dialog.matches(':modal'))
	} catch {
		return null
	}
}

export function isAriaHidden(el: Element): boolean {
	for (let n: Element | null = el; n; n = flatParent(n)) {
		if (n.getAttribute('aria-hidden') === 'true') return true
	}
	return false
}

function isSubtreeHiddenFromRendering(el: Element): boolean {
	if (NEVER_RENDERED.has(el.localName)) return true
	if (el.hasAttribute(INTERNAL_ATTRIBUTE)) return true
	if (el.hasAttribute('hidden')) return true
	if (isHiddenInClosedDetails(el)) return true
	const view = el.ownerDocument.defaultView
	if (!view) return false
	const style = view.getComputedStyle(el)
	if (style.display === 'none') return true
	if (style.getPropertyValue('content-visibility') === 'hidden') return true
	return false
}

function isCssInvisible(el: Element): boolean {
	const view = el.ownerDocument.defaultView
	if (!view) return false
	const ownVis = view.getComputedStyle(el).visibility
	if (ownVis === 'hidden' || ownVis === 'collapse') return true
	if (el instanceof view.HTMLElement && el.style.visibility === 'visible') return false
	// Fallback for DOM implementations that do not inherit `visibility` in getComputedStyle.
	for (let n: Element | null = flatParent(el); n; n = flatParent(n)) {
		if (n instanceof view.HTMLElement && n.style.visibility === 'visible') return false
		const vis = view.getComputedStyle(n).visibility
		if (vis === 'hidden' || vis === 'collapse') return true
	}
	return false
}

export function hidesSelf(el: Element): boolean {
	return isSubtreeHiddenFromRendering(el) || isCssInvisible(el)
}

export function renderedWithin(root: Element) {
	const modal = activeModal(root.ownerDocument)
	return (el: Element) => {
		let inside = !modal
		for (let n: Element | null = el; n; n = flatParent(n)) {
			if (isUnslotted(n) || isSubtreeHiddenFromRendering(n) || hasInertSelf(n)) return false
			if (n === modal) {
				inside = true
				break
			}
		}
		return inside && !isCssInvisible(el)
	}
}

export function isNativelyDisabled(el: Element): boolean {
	if (!NATIVELY_DISABLEABLE.has(el.localName)) return false
	if (el.hasAttribute('disabled')) return true
	if (FIELDSET_AFFECTED.has(el.localName)) {
		let child: Element = el
		for (let parent = el.parentElement; parent; child = parent, parent = parent.parentElement) {
			if (parent.localName === 'fieldset' && parent.hasAttribute('disabled')) {
				const firstLegend = [...parent.children].find(c => c.localName === 'legend')
				if (!firstLegend || child !== firstLegend) return true
			}
		}
	}
	return false
}

export function isAriaDisabled(el: Element): boolean {
	for (let n: Element | null = el; n; n = flatParent(n)) {
		if (n.getAttribute('aria-disabled') === 'true') return true
	}
	return false
}

export function isDisabled(el: Element): boolean {
	return isNativelyDisabled(el) || isAriaDisabled(el)
}

function hasGlobalAria(el: Element): boolean {
	for (const attr of el.getAttributeNames()) {
		if (GLOBAL_ARIA_ATTRS.has(attr)) return true
	}
	return false
}

function isNativelyFocusable(el: Element): boolean {
	const tag = el.localName
	if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true
	if (tag === 'button' || tag === 'select' || tag === 'textarea') return !isNativelyDisabled(el)
	if (tag === 'input') {
		return (el.getAttribute('type') ?? 'text').toLowerCase() !== 'hidden' && !isNativelyDisabled(el)
	}
	if (tag === 'iframe') return true
	if (tag === 'summary') return isFirstDetailsSummary(el)
	const ce = el.getAttribute('contenteditable')
	return ce === '' || ce === 'true'
}

function isFocusableForConflict(el: Element): boolean {
	if (el.hasAttribute('tabindex')) {
		const parsed = Number.parseInt(el.getAttribute('tabindex') ?? '', 10)
		if (!Number.isNaN(parsed)) return true
	}
	return isNativelyFocusable(el)
}

function isGetByIdRoot(
	node: Node,
): node is Node & { getElementById: (id: string) => Element | null } {
	return 'getElementById' in node && typeof node.getElementById === 'function'
}

function isQueryRoot(
	node: Node,
): node is Node & { querySelectorAll: (selector: string) => Iterable<Element> } {
	return 'querySelectorAll' in node && typeof node.querySelectorAll === 'function'
}

function findByIdInRoot(el: Element, id: string): Element | null {
	if (!id) return null
	const root = el.getRootNode()
	if (isGetByIdRoot(root)) return root.getElementById(id)
	if (isQueryRoot(root)) {
		for (const candidate of root.querySelectorAll('[id]')) {
			if (candidate.getAttribute('id') === id) return candidate
		}
	}
	return null
}

function hasDatalist(el: Element): boolean {
	const listId = el.getAttribute('list')
	if (!listId) return false
	const target = findByIdInRoot(el, listId)
	return target !== null && target.localName === 'datalist'
}

function isInsideSectioning(el: Element): boolean {
	for (let n: Element | null = flatParent(el); n; n = flatParent(n)) {
		if (SECTIONING_ANCESTORS.has(n.localName)) return true
	}
	return false
}

function implicitRoleOf(el: Element, visited?: ReadonlySet<Node>): string | null {
	const tag = el.localName
	if (tag === 'th' && /^row(group)?$/i.test(el.getAttribute('scope') ?? '')) return 'rowheader'
	if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : null
	if (tag === 'img') {
		if (el.getAttribute('alt') === '' && !hasGlobalAria(el) && !isFocusableForConflict(el)) {
			return null
		}
		return 'img'
	}
	if (tag === 'svg') {
		return accessibleName(el, null, visited) !== '' ? 'img' : null
	}
	if (tag === 'summary') return isFirstDetailsSummary(el) ? 'button' : null
	if (tag === 'select') {
		const size = Number.parseInt(el.getAttribute('size') ?? '1', 10)
		return el.hasAttribute('multiple') || (!Number.isNaN(size) && size > 1) ? 'listbox' : 'combobox'
	}
	if (tag === 'input') {
		const type = (el.getAttribute('type') ?? 'text').toLowerCase()
		if (NON_TEXTBOX_INPUT_TYPES.has(type)) return null
		const resolved = own(INPUT_ROLES, type) ?? 'textbox'
		if ((COMBOBOX_INPUT_TYPES.has(type) || !own(INPUT_ROLES, type)) && hasDatalist(el)) {
			return 'combobox'
		}
		return resolved
	}
	if (tag === 'section') return accessibleName(el, null, visited) !== '' ? 'region' : null
	if (tag === 'form') return accessibleName(el, null, visited) !== '' ? 'form' : null
	if (tag === 'header') return isInsideSectioning(el) ? null : 'banner'
	if (tag === 'footer') return isInsideSectioning(el) ? null : 'contentinfo'
	return own(IMPLICIT_ROLES, tag) ?? null
}

export function roleOf(el: Element, visited?: ReadonlySet<Node>): string | null {
	const raw = el.getAttribute('role')?.trim()
	if (raw) {
		const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean)
		for (const token of tokens) {
			if (token === 'presentation' || token === 'none') {
				if (hasGlobalAria(el) || isFocusableForConflict(el))
					return implicitRoleOf(el, visited) ?? 'generic'
				return null
			}
			if (KNOWN_ARIA_ROLES.has(token)) return token
		}
		return implicitRoleOf(el, visited) ?? 'generic'
	}
	return implicitRoleOf(el, visited)
}

const normalizeSpace = (text: string): string => text.replace(/\s+/g, ' ').trim()

const clip = (text: string): string => {
	const compact = normalizeSpace(text)
	return compact.length > MAX_NAME ? `${compact.slice(0, MAX_NAME - 1)}…` : compact
}

interface AccNameCtx {
	fromLabelledBy: boolean
	includeHidden: boolean
	insideHiddenRef: boolean
	isRoot: boolean
	role: string | null
	visited: Set<Node>
}

function isSelfHiddenForAccName(el: Element, insideHiddenRef: boolean): boolean {
	if (NEVER_RENDERED.has(el.localName) || el.hasAttribute(INTERNAL_ATTRIBUTE)) return true
	if (el.getAttribute('aria-hidden') === 'true') return true
	if (el.hasAttribute('hidden')) return true
	if (isHiddenInClosedDetails(el)) return true
	const view = el.ownerDocument.defaultView
	if (!view) return false
	const style = view.getComputedStyle(el)
	if (style.display === 'none' || style.getPropertyValue('content-visibility') === 'hidden') {
		return true
	}
	if (!insideHiddenRef && (style.visibility === 'hidden' || style.visibility === 'collapse')) {
		return true
	}
	return false
}

function pseudoContent(el: Element, pseudo: '::before' | '::after'): string {
	const view = el.ownerDocument.defaultView
	if (!view) return ''
	let content = ''
	try {
		content = view.getComputedStyle(el, pseudo).content
	} catch {
		return ''
	}
	if (!content || content === 'none' || content === 'normal') return ''
	// CSS content can pair a visual string with an accessibility alternative, including "".
	content = content.replace(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\/\s*/, '')
	if (
		(content.startsWith('"') && content.endsWith('"')) ||
		(content.startsWith("'") && content.endsWith("'"))
	) {
		return content.slice(1, -1).replace(/\\(.)/g, '$1')
	}
	return ''
}

function isLabelableControl(el: Element): boolean {
	if (!LABELABLE_TAGS.has(el.localName)) return false
	if (el.localName === 'input' && (el.getAttribute('type') ?? 'text').toLowerCase() === 'hidden') {
		return false
	}
	return true
}

function firstLabelableDescendant(label: Element): Element | null {
	const walk = (node: Element): Element | null => {
		for (const child of node.children) {
			if (isLabelableControl(child)) return child
			const nested = walk(child)
			if (nested) return nested
		}
		return null
	}
	return walk(label)
}

function associatedLabels(el: Element): Element[] {
	if (!isLabelableControl(el)) return []
	const root = el.getRootNode()
	if (!isQueryRoot(root)) return []
	const id = el.getAttribute('id')
	const labels: Element[] = []
	for (const label of root.querySelectorAll('label')) {
		const forAttr = label.getAttribute('for')
		if (forAttr !== null) {
			if (id && forAttr === id) labels.push(label)
		} else if (label.contains(el) && firstLabelableDescendant(label) === el) {
			labels.push(label)
		}
	}
	return labels
}

function stringValueOf(el: Element): string {
	if ('value' in el && typeof el.value === 'string') return el.value
	return ''
}

function embeddedControlValue(el: Element, visited?: ReadonlySet<Node>): string | null {
	const tag = el.localName
	if (tag === 'input') {
		const type = (el.getAttribute('type') ?? 'text').toLowerCase()
		if (
			type === 'hidden' ||
			type === 'button' ||
			type === 'submit' ||
			type === 'reset' ||
			type === 'image' ||
			type === 'checkbox' ||
			type === 'radio'
		) {
			return null
		}
		return stringValueOf(el)
	}
	if (tag === 'textarea') {
		return stringValueOf(el) || (el.textContent ?? '')
	}
	if (tag === 'select') {
		const options = [...el.querySelectorAll('option')]
		const selected = options.filter(opt => 'selected' in opt && opt.selected)
		if (selected.length > 0) {
			return selected.map(opt => normalizeSpace(opt.textContent ?? '')).join(' ')
		}
		return normalizeSpace(options[0]?.textContent ?? '')
	}
	const role = roleOf(el, visited)
	if (role && EMBEDDED_CONTROL_ROLES.has(role)) {
		const valueText = el.getAttribute('aria-valuetext')
		if (valueText !== null) return valueText
		const valueNow = el.getAttribute('aria-valuenow')
		if (valueNow !== null) return valueNow
		if (role === 'textbox') return normalizeSpace(el.textContent ?? '')
	}
	return null
}

function isBlockLike(el: Element): boolean {
	if (el.localName === 'br' || el.localName === 'img' || el.localName === 'svg') return true
	const view = el.ownerDocument.defaultView
	if (!view) return false
	return BLOCK_DISPLAY.has(view.getComputedStyle(el).display)
}

function contentName(el: Element, ctx: AccNameCtx): string {
	let result = pseudoContent(el, '::before')
	for (const node of flattenedNodes(el)) {
		if (node.nodeType === 3) {
			result += node.textContent ?? ''
			continue
		}
		if (!isElementNode(node)) continue
		if (ctx.visited.has(node)) continue
		if (node.localName === 'br') {
			result += ' '
			continue
		}
		if (isSelfHiddenForAccName(node, ctx.insideHiddenRef)) continue
		const nextVisited = new Set(ctx.visited)
		nextVisited.add(node)
		const piece = computeAccName(node, {
			fromLabelledBy: ctx.fromLabelledBy,
			includeHidden: false,
			insideHiddenRef: ctx.insideHiddenRef,
			isRoot: false,
			role: roleOf(node, nextVisited),
			visited: nextVisited,
		})
		if (!piece) continue
		const pad = isBlockLike(node) ? ' ' : ''
		result += `${pad}${piece}${pad}`
	}
	result += pseudoContent(el, '::after')
	return normalizeSpace(result)
}

function computeAccName(el: Element, ctx: AccNameCtx): string {
	if (NEVER_RENDERED.has(el.localName) || el.hasAttribute(INTERNAL_ATTRIBUTE)) return ''
	if (!ctx.includeHidden && !ctx.isRoot && isSelfHiddenForAccName(el, ctx.insideHiddenRef)) {
		return ''
	}

	// 2B: aria-labelledby (suppressed during recursive labelledby traversal unless self-referenced).
	if (!ctx.fromLabelledBy) {
		const labelledBy = el.getAttribute('aria-labelledby')
		if (labelledBy?.trim()) {
			const parts: string[] = []
			let matchedAny = false
			for (const id of labelledBy.trim().split(/\s+/)) {
				const ref = findByIdInRoot(el, id)
				if (!ref) continue
				matchedAny = true
				if (ref === el) {
					const selfText = computeAccName(el, {
						fromLabelledBy: true,
						includeHidden: ctx.includeHidden,
						insideHiddenRef: ctx.insideHiddenRef,
						isRoot: true,
						role: ctx.role,
						visited: new Set(ctx.visited),
					})
					if (selfText) parts.push(selfText)
				} else if (!ctx.visited.has(ref)) {
					const nextVisited = new Set(ctx.visited)
					nextVisited.add(ref)
					const refHidden = isSelfHiddenForAccName(ref, false)
					const refText = computeAccName(ref, {
						fromLabelledBy: true,
						includeHidden: true,
						insideHiddenRef: refHidden,
						isRoot: false,
						role: roleOf(ref, nextVisited),
						visited: nextVisited,
					})
					if (refText) parts.push(refText)
				}
			}
			if (matchedAny) return normalizeSpace(parts.join(' '))
		}
	}

	// 2E during recursion takes precedence over 2C (aria-label) for embedded controls.
	if (!ctx.isRoot) {
		const embedded = embeddedControlValue(el, ctx.visited)
		if (embedded !== null) return normalizeSpace(embedded)
	}

	// 2C: aria-label.
	const ariaLabel = el.getAttribute('aria-label')
	if (ariaLabel?.trim()) return normalizeSpace(ariaLabel)

	// 2D: Host language naming (HTML-AAM & SVG-AAM).
	const tag = el.localName
	if (tag === 'img' || tag === 'area') {
		if (el.hasAttribute('alt')) return normalizeSpace(el.getAttribute('alt') ?? '')
		return normalizeSpace(el.getAttribute('title') ?? '')
	}
	if (tag === 'svg') {
		for (const child of el.children) {
			if (child.localName === 'title') {
				const titleText = normalizeSpace(child.textContent ?? '')
				if (titleText) return titleText
			}
		}
		return normalizeSpace(el.getAttribute('title') ?? '')
	}
	if (tag === 'fieldset') {
		const legend = [...el.children].find(c => c.localName === 'legend')
		if (legend && !ctx.visited.has(legend)) {
			const nextVisited = new Set(ctx.visited)
			nextVisited.add(legend)
			const text = contentName(legend, {
				...ctx,
				isRoot: false,
				visited: nextVisited,
			})
			if (text) return text
		}
	}
	if (tag === 'table') {
		const caption = [...el.children].find(c => c.localName === 'caption')
		if (caption && !ctx.visited.has(caption)) {
			const nextVisited = new Set(ctx.visited)
			nextVisited.add(caption)
			const text = contentName(caption, {
				...ctx,
				isRoot: false,
				visited: nextVisited,
			})
			if (text) return text
		}
	}
	if (isLabelableControl(el)) {
		const labels = associatedLabels(el)
		if (labels.length > 0) {
			const parts: string[] = []
			for (const label of labels) {
				if (ctx.visited.has(label)) continue
				const nextVisited = new Set(ctx.visited)
				nextVisited.add(el)
				nextVisited.add(label)
				const text = computeAccName(label, {
					fromLabelledBy: ctx.fromLabelledBy,
					includeHidden: false,
					insideHiddenRef: false,
					isRoot: false,
					role: null,
					visited: nextVisited,
				})
				if (text) parts.push(text)
			}
			const joined = normalizeSpace(parts.join(' '))
			if (joined) return joined
		}
		if (tag === 'input') {
			const type = (el.getAttribute('type') ?? 'text').toLowerCase()
			if (type === 'submit') {
				return el.hasAttribute('value') ? normalizeSpace(el.getAttribute('value') ?? '') : 'Submit'
			}
			if (type === 'reset') {
				return el.hasAttribute('value') ? normalizeSpace(el.getAttribute('value') ?? '') : 'Reset'
			}
			if (type === 'button') {
				const value = normalizeSpace(el.getAttribute('value') ?? '')
				if (value) return value
			}
			if (type === 'image') {
				const alt = normalizeSpace(el.getAttribute('alt') ?? '')
				if (alt) return alt
				const title = normalizeSpace(el.getAttribute('title') ?? '')
				if (title) return title
				return 'Submit Query'
			}
			// HTML-AAM: title precedes placeholder on text inputs.
			const title = normalizeSpace(el.getAttribute('title') ?? '')
			if (title) return title
			const placeholder = normalizeSpace(el.getAttribute('placeholder') ?? '')
			if (placeholder) return placeholder
		}
		if (tag === 'textarea') {
			const title = normalizeSpace(el.getAttribute('title') ?? '')
			if (title) return title
			const placeholder = normalizeSpace(el.getAttribute('placeholder') ?? '')
			if (placeholder) return placeholder
		}
	}

	// 2F: Name from content.
	if (!ctx.isRoot || (ctx.role !== null && NAME_FROM_CONTENT.has(ctx.role))) {
		const text = contentName(el, ctx)
		if (text) return text
	}

	// 2I: Tooltip fallback.
	if (ctx.isRoot) {
		return normalizeSpace(el.getAttribute('title') ?? '')
	}
	return ''
}

export function accessibleName(
	el: Element,
	role: string | null = roleOf(el),
	visited?: ReadonlySet<Node>,
): string {
	const nextVisited = new Set(visited)
	nextVisited.add(el)
	return computeAccName(el, {
		fromLabelledBy: false,
		includeHidden: true,
		insideHiddenRef: false,
		isRoot: true,
		role,
		visited: nextVisited,
	})
}

export function nameOf(el: Element, role: string | null = roleOf(el)): string {
	return clip(accessibleName(el, role))
}

function statesOf(el: Element, focused: Element | null): string[] {
	const states: string[] = []
	const aria = (name: string) => el.getAttribute(`aria-${name}`)
	if (isDisabled(el)) states.push('disabled')
	const type = (el.getAttribute('type') ?? 'text').toLowerCase()
	if (el.localName === 'input' && type === 'checkbox') {
		if ('indeterminate' in el && el.indeterminate === true) states.push('mixed')
		else if ('checked' in el && el.checked === true) states.push('checked')
	} else if (el.localName === 'input' && type === 'radio') {
		if ('checked' in el && el.checked === true) states.push('checked')
	} else {
		const ariaChecked = aria('checked')
		if (ariaChecked === 'mixed') states.push('mixed')
		else if (ariaChecked === 'true') states.push('checked')
	}
	if (aria('expanded') !== null) {
		states.push(aria('expanded') === 'true' ? 'expanded' : 'collapsed')
	} else if (isFirstDetailsSummary(el)) {
		states.push(el.parentElement?.hasAttribute('open') ? 'expanded' : 'collapsed')
	}
	const ariaPressed = aria('pressed')
	if (ariaPressed === 'mixed') {
		if (!states.includes('mixed')) states.push('mixed')
	} else if (ariaPressed === 'true') {
		states.push('pressed')
	}
	const nativeSelected = el.localName === 'option' && 'selected' in el && el.selected === true
	if (nativeSelected || aria('selected') === 'true') states.push('selected')
	const ariaInvalid = aria('invalid')
	if (ariaInvalid === 'true' || ariaInvalid === 'grammar' || ariaInvalid === 'spelling') {
		states.push('invalid')
	}
	if (el.hasAttribute('required') || aria('required') === 'true') states.push('required')
	if (
		((el.localName === 'input' || el.localName === 'textarea') && el.hasAttribute('readonly')) ||
		aria('readonly') === 'true'
	) {
		states.push('readonly')
	}
	const sort = aria('sort')
	if (sort === 'ascending' || sort === 'descending') states.push(sort)
	const ariaCurrent = aria('current')
	if (ariaCurrent && ariaCurrent !== 'false') states.push('current')
	if (el === focused) states.push('focused')
	return states.slice(0, MAX_STATES)
}

function summarize(el: Element, depth: number, focused: Element | null): AxNode {
	const role = roleOf(el) ?? 'generic'
	return {
		role,
		name: clip(accessibleName(el, role)),
		tag: el.localName.slice(0, 64),
		depth,
		states: statesOf(el, focused),
	}
}

function within(root: Node, node: Node): boolean {
	for (let n: Node | null = node; n;) {
		if (root.contains(n)) return true
		const top: Node = n.getRootNode()
		const host: unknown = 'host' in top ? top.host : null
		n = isElementNode(host) ? host : null
	}
	return false
}

export function activeElementIn(root: Element): Element | null {
	let active: Element | null = root.ownerDocument.activeElement
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
	if (!active || active === root.ownerDocument.body) return null
	return within(root, active) ? active : null
}

export function inspect(root: Element): Inspection {
	const rendered = renderedWithin(root)
	const active = activeElementIn(root)
	const focused = active && rendered(active) && !isAriaHidden(active) ? active : null
	const nodes: AxNode[] = []
	let truncated = false
	const walk = (parent: Element | ShadowRoot, depth: number): void => {
		for (const child of flattenedElements(parent)) {
			if (truncated) return
			if (isSubtreeHiddenFromRendering(child) || isAriaHidden(child)) continue
			const role = rendered(child) ? roleOf(child) : null
			if (role) {
				if (nodes.length >= MAX_AX_NODES) {
					truncated = true
					return
				}
				nodes.push(summarize(child, depth, focused))
			}
			const next = role ? depth + 1 : depth
			if (next >= MAX_DEPTH) continue
			walk(child, next)
		}
	}
	walk(root, 0)
	return { focus: focused ? summarize(focused, 0, focused) : null, nodes, truncated }
}

const DEFAULT_INSPECT_STYLES: readonly string[] = [
	'display',
	'position',
	'visibility',
	'opacity',
	'color',
	'background-color',
	'font-family',
	'font-size',
	'font-weight',
	'line-height',
	'padding',
	'margin',
	'border',
	'border-radius',
	'width',
	'height',
	'gap',
	'z-index',
	'cursor',
	'outline',
]

const SAFE_ATTR_NAMES = new Set([
	'type',
	'role',
	'href',
	'name',
	'disabled',
	'checked',
	'selected',
	'readonly',
	'required',
	'placeholder',
	'tabindex',
	'title',
	'alt',
	'for',
	'dir',
	'lang',
])

function isInternalElement(el: Element): boolean {
	return el.closest(`[${INTERNAL_ATTRIBUTE}]`) !== null
}

function queryAcrossShadows(root: Element, selector: string): Element[] {
	const matches: Element[] = []
	const seen = new Set<Element>()
	const collect = (container: Element | ShadowRoot) => {
		let found: NodeListOf<Element>
		try {
			found = container.querySelectorAll(selector)
		} catch {
			throw new Error(`Invalid CSS selector: ${JSON.stringify(selector)}`)
		}
		for (const el of found) {
			if (seen.has(el) || isInternalElement(el)) continue
			seen.add(el)
			matches.push(el)
		}
		const elements = container.querySelectorAll('*')
		for (const el of elements) {
			if (isInternalElement(el)) continue
			if (el.shadowRoot) collect(el.shadowRoot)
		}
	}
	collect(root)
	return matches
}

function clipText(value: string, max: number): string {
	const clean = value.replace(/\s+/g, ' ').trim()
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

function normalizeCssProperty(prop: string): string {
	return prop.startsWith('--') ? prop : prop.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`)
}

export function inspectElement(
	root: Element,
	selector: string,
	requestedStyles?: readonly string[],
): ElementInspection {
	const matches = queryAcrossShadows(root, selector)
	const el = matches[0]
	if (!el) {
		const hasCombinator = /[\s>+~]/.test(selector)
		return {
			selector,
			found: false,
			matchCount: 0,
			...(hasCombinator
				? {
						hint: 'Open shadow roots are queried individually, so selectors crossing a shadow host (e.g. "my-el button") will not match; query the inner element directly (e.g. "button").',
					}
				: {}),
		}
	}
	const active = activeElementIn(root)
	const role = roleOf(el)
	const name = clip(accessibleName(el, role ?? 'generic'))
	const rect = el.getBoundingClientRect()
	const win = root.ownerDocument.defaultView
	const computed = win ? win.getComputedStyle(el) : null
	const props = (
		requestedStyles && requestedStyles.length > 0 ? requestedStyles : DEFAULT_INSPECT_STYLES
	).slice(0, MAX_ELEMENT_STYLES)
	const styles: Record<string, string> = {}
	if (computed) {
		for (const rawProp of props) {
			const prop = normalizeCssProperty(rawProp)
			const value = computed.getPropertyValue(prop).trim()
			if (value) styles[prop] = value.slice(0, MAX_ELEMENT_STYLE_VALUE)
		}
	}
	const attributes: Record<string, string> = {}
	let attrCount = 0
	const isPassword =
		el.localName === 'input' && (el.getAttribute('type') ?? '').toLowerCase() === 'password'
	for (const attr of Array.from(el.attributes)) {
		if (attrCount >= MAX_ELEMENT_ATTRS) break
		const attrName = attr.name.toLowerCase()
		const allowed =
			SAFE_ATTR_NAMES.has(attrName) ||
			attrName.startsWith('aria-') ||
			(attrName.startsWith('data-') && !attrName.startsWith('data-glimpse-')) ||
			(attrName === 'value' && !isPassword)
		if (!allowed) continue
		attributes[attrName] = attr.value.slice(0, MAX_ELEMENT_STYLE_VALUE)
		attrCount++
	}
	const classes = Array.from(el.classList)
		.slice(0, MAX_ELEMENT_CLASSES)
		.map(c => c.slice(0, 128))
	return {
		selector,
		found: true,
		matchCount: matches.length,
		tag: el.localName.slice(0, 64),
		id: el.id ? el.id.slice(0, 256) : null,
		classes,
		text: clipText(el.textContent ?? '', MAX_ELEMENT_TEXT),
		role,
		name,
		states: statesOf(el, active),
		focused: el === active,
		rect: {
			x: Math.round(rect.x),
			y: Math.round(rect.y),
			width: Math.round(rect.width),
			height: Math.round(rect.height),
		},
		styles,
		attributes,
	}
}
