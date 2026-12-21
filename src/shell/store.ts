import { type CanvasEnv, DEFAULT_ENV, decodeEnv } from '../runtime/protocol.js'
import { type EditorId, isEditorId } from './editor.js'

export const VIEWPORTS = [
	{ id: 'fluid', label: 'Fluid', width: null },
	{ id: 'desktop', label: 'Desktop', width: 1280 },
	{ id: 'tablet', label: 'Tablet', width: 768 },
	{ id: 'mobile', label: 'Mobile', width: 375 },
] as const
export type Viewport = (typeof VIEWPORTS)[number]['id']

export const DRAWER_TABS = [
	{ id: 'environment', label: 'Environment', short: 'Env', icon: 'env' },
	{ id: 'controls', label: 'Controls', short: 'Controls', icon: 'controls' },
	{ id: 'interactions', label: 'States', short: 'States', icon: 'interact' },
	{ id: 'a11y', label: 'A11y (Accessibility)', short: 'A11y', icon: 'a11y' },
	{ id: 'code', label: 'Code', short: 'Code', icon: 'code' },
	{ id: 'diff', label: 'Diff', short: 'Diff', icon: 'diff' },
	{ id: 'webmcp', label: 'WebMCP', short: 'WebMCP', icon: 'agent' },
] as const
export type DrawerTab = (typeof DRAWER_TABS)[number]['id']

export function drawerTabs(hasExamples: boolean) {
	return DRAWER_TABS.filter(
		tab =>
			tab.id !== 'code' && (hasExamples || !['controls', 'interactions', 'a11y'].includes(tab.id)),
	)
}

export interface NavPin {
	kind: 'doc' | 'example' | 'family' | 'query'
	target: string
	label: string
}

export const PIN_SLOTS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const
export type PinSlot = (typeof PIN_SLOTS)[number]
export type NavPins = Partial<Record<PinSlot, NavPin>>

export interface Preferences {
	env: CanvasEnv
	viewport: Viewport
	framework: string | null
	drawer: DrawerTab | null
	focusDock: 'bottom' | 'right'
	focusHeight: number
	nav: boolean
	navPins?: NavPins
	singleKeys?: boolean
	editor: EditorId | null
	editorTemplate: string
	editorRoots: Record<string, string>
}

export type StageView = 'docs' | 'diff'

export interface ShellState extends Preferences {
	focus?: { docsDrawer: DrawerTab | null } | null
	navBeforeCollapse?: boolean | null
	active: string | null
	filter: string
	stage: StageView
}

export const DEFAULT_PREFERENCES: Preferences = {
	env: DEFAULT_ENV,
	viewport: 'fluid',
	framework: null,
	drawer: null,
	focusDock: 'bottom',
	focusHeight: 248,
	nav: true,
	editor: null,
	editorTemplate: '',
	editorRoots: {},
}

const PREFS_KEY = 'glimpse:prefs'
const MAX_EDITOR_ROOTS = 32
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code < 0x20 || code === 0x7f) return true
	}
	return false
}

function decodeEditorRoots(raw: unknown): Record<string, string> {
	const roots: Record<string, string> = {}
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return roots
	for (const [key, value] of Object.entries(raw)) {
		if (Object.keys(roots).length >= MAX_EDITOR_ROOTS) break
		if (FORBIDDEN_KEYS.has(key)) continue
		if (!key.startsWith('/') || key.length > 256 || hasControlChars(key)) continue
		if (typeof value !== 'string' || !value.trim() || value.length > 512 || hasControlChars(value))
			continue
		roots[key] = value
	}
	return roots
}

function decodePins(raw: unknown): NavPins {
	const pins: NavPins = {}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return pins
	for (const slot of PIN_SLOTS) {
		if (!Object.hasOwn(raw, slot)) continue
		const item: unknown = Reflect.get(raw, slot)
		if (
			!item ||
			typeof item !== 'object' ||
			Array.isArray(item) ||
			!('kind' in item) ||
			!('target' in item) ||
			!('label' in item)
		)
			continue
		const { kind, target, label } = item
		if (kind !== 'doc' && kind !== 'example' && kind !== 'family' && kind !== 'query') continue
		if (
			typeof target !== 'string' ||
			!target.trim() ||
			target.length > 1024 ||
			hasControlChars(target)
		)
			continue
		if (typeof label !== 'string' || !label.trim() || label.length > 1024 || hasControlChars(label))
			continue
		pins[slot] = { kind, target, label }
	}
	return pins
}

export interface KeyValueStorage {
	getItem(key: string): string | null
	setItem(key: string, value: string): void
}

const isViewport = (v: unknown): v is Viewport => VIEWPORTS.some(p => p.id === v)
const isTab = (v: unknown): v is DrawerTab => DRAWER_TABS.some(t => t.id === v)

export function decodePreferences(
	raw: string | null,
	fallbackTheme: CanvasEnv['theme'],
): Preferences {
	const prefs: Preferences = {
		...DEFAULT_PREFERENCES,
		env: { ...DEFAULT_ENV, theme: fallbackTheme },
		editorRoots: {},
	}
	let value: unknown
	try {
		value = raw ? JSON.parse(raw) : null
	} catch {
		return prefs
	}
	if (typeof value !== 'object' || value === null) return prefs
	const env = 'env' in value ? decodeEnv(value.env) : null
	if (env) prefs.env = { ...prefs.env, ...env }
	if ('viewport' in value && isViewport(value.viewport)) prefs.viewport = value.viewport
	if (
		'framework' in value &&
		typeof value.framework === 'string' &&
		/^[a-z][a-z0-9-]{0,31}$/.test(value.framework)
	)
		prefs.framework = value.framework
	if ('drawer' in value && (value.drawer === null || isTab(value.drawer)))
		prefs.drawer = value.drawer
	if ('focusDock' in value && value.focusDock === 'right') prefs.focusDock = 'right'
	if (
		'focusHeight' in value &&
		typeof value.focusHeight === 'number' &&
		Number.isFinite(value.focusHeight)
	)
		prefs.focusHeight = Math.max(160, Math.round(value.focusHeight))
	if ('nav' in value && typeof value.nav === 'boolean') prefs.nav = value.nav
	if ('singleKeys' in value && typeof value.singleKeys === 'boolean')
		prefs.singleKeys = value.singleKeys
	if ('navPins' in value) prefs.navPins = decodePins(value.navPins)
	if ('editor' in value && (value.editor === null || isEditorId(value.editor)))
		prefs.editor = value.editor
	if (
		'editorTemplate' in value &&
		typeof value.editorTemplate === 'string' &&
		value.editorTemplate.length <= 256 &&
		!hasControlChars(value.editorTemplate)
	)
		prefs.editorTemplate = value.editorTemplate
	if ('editorRoots' in value) prefs.editorRoots = decodeEditorRoots(value.editorRoots)
	return prefs
}

export interface Store {
	get(): Readonly<ShellState>
	set(patch: Partial<ShellState>): void
	subscribe(
		listener: (state: Readonly<ShellState>, previous: Readonly<ShellState>) => void,
	): () => void
}

export function createStore(initial: ShellState, storage?: KeyValueStorage | null): Store {
	let state = initial
	const listeners = new Set<(s: ShellState, p: ShellState) => void>()
	const persist = () => {
		const { env, viewport, framework, drawer, nav, editor, editorTemplate, editorRoots } = state
		try {
			storage?.setItem(
				PREFS_KEY,
				JSON.stringify({
					env,
					viewport,
					framework,
					drawer: state.focus ? state.focus.docsDrawer : drawer,
					focusDock: state.focusDock,
					focusHeight: state.focusHeight,
					nav: state.navBeforeCollapse ?? nav,
					navPins: state.navPins,
					singleKeys: state.singleKeys,
					editor,
					editorTemplate,
					editorRoots,
				}),
			)
		} catch {}
	}
	return {
		get: () => state,
		set(patch) {
			const previous = state
			state = { ...state, ...patch }
			if (patch.navPins) state.navPins = decodePins(patch.navPins)
			persist()
			for (const listener of listeners) listener(state, previous)
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
}

export function loadPreferences(
	storage: KeyValueStorage | null,
	fallbackTheme: CanvasEnv['theme'],
): Preferences {
	try {
		return decodePreferences(storage?.getItem(PREFS_KEY) ?? null, fallbackTheme)
	} catch {
		return decodePreferences(null, fallbackTheme)
	}
}

export function safeStorage(): KeyValueStorage | null {
	try {
		const storage = globalThis.localStorage
		storage.getItem(PREFS_KEY)
		return storage
	} catch {
		return null
	}
}
