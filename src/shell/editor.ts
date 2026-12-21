export const EDITORS = [
	{ id: 'cursor', label: 'Cursor', template: 'cursor://file{path}' },
	{ id: 'vscode', label: 'VS Code', template: 'vscode://file{path}' },
	{ id: 'zed', label: 'Zed', template: 'zed://file{path}' },
	{ id: 'custom', label: 'Custom URI…', template: null },
] as const

export type EditorId = (typeof EDITORS)[number]['id']

const BLOCKED_SCHEMES = new Set([
	'about',
	'blob',
	'data',
	'file',
	'ftp',
	'http',
	'https',
	'javascript',
	'mailto',
	'tel',
	'vbscript',
])

const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*):/i
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code < 0x20 || code === 0x7f) return true
	}
	return false
}

export const isEditorId = (value: unknown): value is EditorId =>
	EDITORS.some(editor => editor.id === value)

export function editorLabel(editor: EditorId | null): string {
	return EDITORS.find(entry => entry.id === editor)?.label ?? 'Off'
}

export function editorActionTitle(editor: EditorId | null, template: string, root: string): string {
	if (!editor || !isValidEditorRoot(root)) return 'Configure local editor'
	if (editor === 'custom') {
		return isValidEditorTemplate(template) ? 'Open in editor' : 'Configure local editor'
	}
	return `Open in ${editorLabel(editor)}`
}

export function siteScope(root: string, pathname: string): string {
	try {
		const resolved = new URL(root || './', `https://glimpse.invalid${pathname || '/'}`).pathname
		return resolved.endsWith('/') ? resolved : `${resolved}/`
	} catch {
		return '/'
	}
}

export function isValidEditorRoot(root: string): boolean {
	if (hasControlChars(root)) return false
	const trimmed = root.trim()
	if (!trimmed || trimmed.length > 512) return false
	if (!(trimmed.startsWith('/') || trimmed.startsWith('\\\\') || WINDOWS_DRIVE.test(trimmed))) {
		return false
	}
	const normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/, '')
	return normalized.split('/').some(part => part.length > 0)
}

export function isValidEditorTemplate(template: string): boolean {
	if (hasControlChars(template)) return false
	const trimmed = template.trim()
	if (!trimmed || trimmed.length > 256) return false
	if (!trimmed.includes('{path}')) return false
	const match = SCHEME_PREFIX.exec(trimmed)
	if (!match?.[1]) return false
	return !BLOCKED_SCHEMES.has(match[1].toLowerCase())
}

function normalizeRelativeFile(file: string): string[] | null {
	if (hasControlChars(file)) return null
	const trimmed = file.trim()
	if (!trimmed) return null
	if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE.test(trimmed)) {
		return null
	}
	const parts = trimmed.replaceAll('\\', '/').split('/')
	const clean: string[] = []
	for (const part of parts) {
		if (!part || part === '.') continue
		if (part === '..') return null
		clean.push(part)
	}
	return clean.length > 0 ? clean : null
}

function encodeAbsolutePath(root: string, fileParts: readonly string[]): string | null {
	if (!isValidEditorRoot(root)) return null
	const normalizedRoot = root.trim().replaceAll('\\', '/').replace(/\/+$/, '')
	const rootParts = normalizedRoot.split('/').filter(part => part.length > 0)
	if (rootParts.length === 0) return null
	const encoded: string[] = []
	for (let i = 0; i < rootParts.length; i++) {
		const part = rootParts[i]
		if (!part) continue
		if (i === 0 && /^[A-Za-z]:$/.test(part)) encoded.push(part)
		else encoded.push(encodeURIComponent(part))
	}
	for (const part of fileParts) {
		encoded.push(encodeURIComponent(part))
	}
	return `/${encoded.join('/')}`
}

export interface EditorUriOptions {
	editor: EditorId | null
	template: string
	root: string
	file: string
}

export function buildEditorUri(options: EditorUriOptions): string | null {
	const { editor, template, root, file } = options
	if (!editor) return null
	const fileParts = normalizeRelativeFile(file)
	if (!fileParts) return null
	const encodedPath = encodeAbsolutePath(root, fileParts)
	if (!encodedPath) return null
	const entry = EDITORS.find(item => item.id === editor)
	if (!entry) return null
	if (entry.template !== null) {
		return entry.template.replaceAll('{path}', encodedPath)
	}
	if (!isValidEditorTemplate(template)) return null
	const custom = template.trim()
	return custom.replace(/(?<!\/)\/\{path\}/g, encodedPath).replaceAll('{path}', encodedPath)
}

export function openEditorUri(uri: string): void {
	const link = document.createElement('a')
	link.href = uri
	link.rel = 'noopener noreferrer'
	link.style.display = 'none'
	document.body.append(link)
	try {
		link.click()
	} finally {
		link.remove()
	}
}
