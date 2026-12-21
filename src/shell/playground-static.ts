import { transform } from 'sucrase'
import type { Control, ControlValue } from '../controls.js'
import {
	PLAYGROUND_MANIFEST_FILE,
	type PlaygroundManifest,
	type PlaygroundVariant,
	decodePlaygroundManifest,
	isSafeA11yPath,
	isSafeAssetCssPath,
	isSafeChunkPath,
} from '../playground-manifest.js'
import { boundControls, isPropName, toControlSpecs } from '../runtime/protocol.js'
import { type SandboxCompiledBundle, stripRemoteFontFaces } from './sandbox.js'

export const MAX_EPHEMERAL_SOURCE_BYTES = 512 * 1024
export const MAX_EPHEMERAL_CSS_BYTES = 128 * 1024
export const MAX_SANDBOX_CHUNKS = 128
export const MAX_SANDBOX_TOTAL_BYTES = 16 * 1024 * 1024

const CHUNK_IMPORT_PREFIX = '@glimpse-chunk/'
const FORBIDDEN_SPECIFIER_RE = /^(?:https?:|data:|blob:|javascript:|file:|\/\/)/i
const CSS_SPECIFIER_RE = /\.css(?:[?#].*)?$/i
const HTML_FILE_RE = /\.html?$/i

const textEncoder = new TextEncoder()
const utf8Bytes = (text: string): number => textEncoder.encode(text).byteLength

export function chunkImportKey(chunkPath: string): string {
	const name = chunkPath.startsWith('chunks/')
		? chunkPath.slice('chunks/'.length)
		: chunkPath.startsWith('a11y/')
			? `a11y-${chunkPath.slice('a11y/'.length)}`
			: chunkPath
	return `${CHUNK_IMPORT_PREFIX}${name}`
}

type TokenKind = 'ident' | 'string' | 'number' | 'punct' | 'template'

interface Token {
	kind: TokenKind
	value: string
	start: number
	end: number
}

const REGEX_PRECEDING_KEYWORDS = new Set([
	'return',
	'throw',
	'case',
	'in',
	'instanceof',
	'typeof',
	'void',
	'delete',
	'new',
	'else',
	'do',
	'yield',
	'await',
	'of',
])

const REGEX_PRECEDING_PUNCT = new Set([
	'(',
	'[',
	'{',
	',',
	';',
	':',
	'?',
	'!',
	'~',
	'=',
	'+',
	'-',
	'*',
	'/',
	'%',
	'&',
	'|',
	'^',
	'<',
	'>',
	'=>',
])

const isIdentStart = (ch: number): boolean =>
	(ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36 || ch >= 128

const isIdentPart = (ch: number): boolean => isIdentStart(ch) || (ch >= 48 && ch <= 57)

function unquoteString(raw: string): string {
	const inner = raw.slice(1, -1)
	if (!inner.includes('\\')) return inner
	let out = ''
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]
		if (ch !== '\\' || i + 1 >= inner.length) {
			out += ch ?? ''
			continue
		}
		const next = inner[++i]
		if (next === undefined) break
		switch (next) {
			case 'n':
				out += '\n'
				break
			case 'r':
				out += '\r'
				break
			case 't':
				out += '\t'
				break
			case '\\':
			case "'":
			case '"':
				out += next
				break
			case 'x': {
				const hex = inner.slice(i + 1, i + 3)
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16))
					i += 2
				} else {
					out += 'x'
				}
				break
			}
			case 'u': {
				if (inner[i + 1] === '{') {
					const end = inner.indexOf('}', i + 2)
					if (end !== -1) {
						const code = Number.parseInt(inner.slice(i + 2, end), 16)
						if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
							out += String.fromCodePoint(code)
							i = end
							break
						}
					}
				}
				const hex = inner.slice(i + 1, i + 5)
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16))
					i += 4
				} else {
					out += 'u'
				}
				break
			}
			default:
				out += next ?? ''
		}
	}
	return out
}

function canStartRegex(prev: Token | undefined): boolean {
	if (!prev) return true
	if (prev.kind === 'punct') return REGEX_PRECEDING_PUNCT.has(prev.value)
	if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value)
	return false
}

export function tokenizeJs(code: string): Token[] {
	const tokens: Token[] = []
	const len = code.length
	let i = 0
	const templateBraceDepth: number[] = []

	while (i < len) {
		const ch = code.charCodeAt(i)
		// Whitespace
		if (
			ch === 32 ||
			ch === 9 ||
			ch === 10 ||
			ch === 13 ||
			ch === 12 ||
			ch === 11 ||
			ch === 0xfeff
		) {
			i++
			continue
		}
		// Comments or regex or `/`
		if (ch === 47) {
			const next = code.charCodeAt(i + 1)
			if (next === 47) {
				i += 2
				while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i++
				continue
			}
			if (next === 42) {
				i += 2
				while (i < len && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++
				i += 2
				continue
			}
			if (canStartRegex(tokens[tokens.length - 1])) {
				const start = i
				i++
				let inClass = false
				while (i < len) {
					const c = code.charCodeAt(i)
					if (c === 92) {
						i += 2
						continue
					}
					if (c === 91) inClass = true
					else if (c === 93) inClass = false
					else if (c === 47 && !inClass) {
						i++
						break
					} else if (c === 10 || c === 13) break
					i++
				}
				while (i < len && isIdentPart(code.charCodeAt(i))) i++
				tokens.push({ kind: 'template', value: code.slice(start, i), start, end: i })
				continue
			}
			tokens.push({ kind: 'punct', value: '/', start: i, end: i + 1 })
			i++
			continue
		}
		// Strings
		if (ch === 39 || ch === 34) {
			const start = i
			const quote = ch
			i++
			while (i < len) {
				const c = code.charCodeAt(i)
				if (c === 92) {
					i += 2
					continue
				}
				if (c === quote) {
					i++
					break
				}
				if (c === 10 || c === 13) break
				i++
			}
			tokens.push({ kind: 'string', value: code.slice(start, i), start, end: i })
			continue
		}
		// Template literals
		if (ch === 96) {
			const start = i
			i++
			while (i < len) {
				const c = code.charCodeAt(i)
				if (c === 92) {
					i += 2
					continue
				}
				if (c === 96) {
					i++
					break
				}
				if (c === 36 && code.charCodeAt(i + 1) === 123) {
					templateBraceDepth.push(1)
					i += 2
					break
				}
				i++
			}
			tokens.push({ kind: 'template', value: code.slice(start, i), start, end: i })
			continue
		}
		// Resume template literal after matching `}`
		if (ch === 125 && templateBraceDepth.length > 0) {
			const depth = templateBraceDepth[templateBraceDepth.length - 1] ?? 0
			if (depth === 1) {
				templateBraceDepth.pop()
				const start = i
				i++
				while (i < len) {
					const c = code.charCodeAt(i)
					if (c === 92) {
						i += 2
						continue
					}
					if (c === 96) {
						i++
						break
					}
					if (c === 36 && code.charCodeAt(i + 1) === 123) {
						templateBraceDepth.push(1)
						i += 2
						break
					}
					i++
				}
				tokens.push({ kind: 'template', value: code.slice(start, i), start, end: i })
				continue
			}
			templateBraceDepth[templateBraceDepth.length - 1] = depth - 1
			tokens.push({ kind: 'punct', value: '}', start: i, end: i + 1 })
			i++
			continue
		}
		if (ch === 123 && templateBraceDepth.length > 0) {
			const top = templateBraceDepth.length - 1
			templateBraceDepth[top] = (templateBraceDepth[top] ?? 0) + 1
			tokens.push({ kind: 'punct', value: '{', start: i, end: i + 1 })
			i++
			continue
		}
		// Identifiers
		if (isIdentStart(ch)) {
			const start = i
			i++
			while (i < len && isIdentPart(code.charCodeAt(i))) i++
			tokens.push({ kind: 'ident', value: code.slice(start, i), start, end: i })
			continue
		}
		// Numbers
		if (
			(ch >= 48 && ch <= 57) ||
			(ch === 46 && code.charCodeAt(i + 1) >= 48 && code.charCodeAt(i + 1) <= 57)
		) {
			const start = i
			i++
			while (
				i < len &&
				(isIdentPart(code.charCodeAt(i)) ||
					code.charCodeAt(i) === 46 ||
					((code.charCodeAt(i) === 43 || code.charCodeAt(i) === 45) &&
						(code.charCodeAt(i - 1) === 101 || code.charCodeAt(i - 1) === 69)))
			) {
				i++
			}
			tokens.push({ kind: 'number', value: code.slice(start, i), start, end: i })
			continue
		}
		// Arrow `=>`
		if (ch === 61 && code.charCodeAt(i + 1) === 62) {
			tokens.push({ kind: 'punct', value: '=>', start: i, end: i + 2 })
			i += 2
			continue
		}
		// Single punctuation
		tokens.push({ kind: 'punct', value: code[i] ?? '', start: i, end: i + 1 })
		i++
	}
	return tokens
}

export interface ScannedImport {
	kind: 'static' | 'side-effect' | 'dynamic'
	specifier: string | null
	specStart: number
	specEnd: number
	stmtStart: number
	stmtEnd: number
}

export function scanModuleImports(code: string): ScannedImport[] {
	const tokens = tokenizeJs(code)
	const found: ScannedImport[] = []

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]
		if (!tok || tok.kind !== 'ident') continue
		const prev = tokens[i - 1]
		// Ignore property access like `obj.import` or `obj.export`
		if (prev?.kind === 'punct' && prev.value === '.') continue

		if (tok.value === 'import') {
			const next = tokens[i + 1]
			if (!next) continue
			if (next.kind === 'punct' && next.value === '.') continue // import.meta
			if (next.kind === 'punct' && next.value === '(') {
				// Ignore method definitions like `import(...) {` inside classes/objects
				let depth = 1
				let j = i + 2
				while (j < tokens.length && depth > 0) {
					const t = tokens[j]
					if (t?.kind === 'punct' && t.value === '(') depth++
					else if (t?.kind === 'punct' && t.value === ')') depth--
					j++
				}
				const afterParen = tokens[j]
				if (afterParen?.kind === 'punct' && afterParen.value === '{') continue
				const arg = tokens[i + 2]
				const afterArg = tokens[i + 3]
				const isStaticTemplate =
					arg?.kind === 'template' &&
					arg.value.startsWith('`') &&
					arg.value.endsWith('`') &&
					!arg.value.includes('${')
				if (
					(arg?.kind === 'string' || isStaticTemplate) &&
					afterArg?.kind === 'punct' &&
					(afterArg.value === ')' || afterArg.value === ',')
				) {
					found.push({
						kind: 'dynamic',
						specifier: unquoteString(arg.value),
						specStart: arg.start,
						specEnd: arg.end,
						stmtStart: tok.start,
						stmtEnd: (tokens[j - 1] ?? arg).end,
					})
				} else {
					found.push({
						kind: 'dynamic',
						specifier: null,
						specStart: next.start,
						specEnd: next.end,
						stmtStart: tok.start,
						stmtEnd: (tokens[j - 1] ?? next).end,
					})
				}
				continue
			}
			// Ignore `function import` or identifier binding like `const import = ...`
			if (
				prev?.kind === 'ident' &&
				(prev.value === 'function' ||
					prev.value === 'const' ||
					prev.value === 'let' ||
					prev.value === 'var')
			) {
				continue
			}
			if (next.kind === 'string') {
				const semi = tokens[i + 2]
				const stmtEnd = semi?.kind === 'punct' && semi.value === ';' ? semi.end : next.end
				found.push({
					kind: 'side-effect',
					specifier: unquoteString(next.value),
					specStart: next.start,
					specEnd: next.end,
					stmtStart: tok.start,
					stmtEnd,
				})
				i += 1
				continue
			}
			// Static import ... from "..."
			let j = i + 1
			let braceDepth = 0
			while (j < tokens.length) {
				const t = tokens[j]
				if (!t) break
				if (t.kind === 'punct' && t.value === '{') braceDepth++
				else if (t.kind === 'punct' && t.value === '}') braceDepth = Math.max(0, braceDepth - 1)
				else if (t.kind === 'punct' && t.value === ';' && braceDepth === 0) break
				else if (braceDepth === 0 && t.kind === 'ident' && t.value === 'from') {
					const strTok = tokens[j + 1]
					if (strTok?.kind === 'string') {
						const semi = tokens[j + 2]
						const stmtEnd = semi?.kind === 'punct' && semi.value === ';' ? semi.end : strTok.end
						found.push({
							kind: 'static',
							specifier: unquoteString(strTok.value),
							specStart: strTok.start,
							specEnd: strTok.end,
							stmtStart: tok.start,
							stmtEnd,
						})
						i = j + 1
					}
					break
				}
				j++
			}
			continue
		}

		if (tok.value === 'export') {
			const next = tokens[i + 1]
			if (!next) continue
			if (next.kind === 'punct' && next.value === '*') {
				let j = i + 2
				if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'as') j += 2
				if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'from') {
					const strTok = tokens[j + 1]
					if (strTok?.kind === 'string') {
						const semi = tokens[j + 2]
						const stmtEnd = semi?.kind === 'punct' && semi.value === ';' ? semi.end : strTok.end
						found.push({
							kind: 'static',
							specifier: unquoteString(strTok.value),
							specStart: strTok.start,
							specEnd: strTok.end,
							stmtStart: tok.start,
							stmtEnd,
						})
						i = j + 1
					}
				}
				continue
			}
			if (next.kind === 'punct' && next.value === '{') {
				let j = i + 2
				let depth = 1
				while (j < tokens.length && depth > 0) {
					const t = tokens[j]
					if (t?.kind === 'punct' && t.value === '{') depth++
					else if (t?.kind === 'punct' && t.value === '}') depth--
					j++
				}
				if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'from') {
					const strTok = tokens[j + 1]
					if (strTok?.kind === 'string') {
						const semi = tokens[j + 2]
						const stmtEnd = semi?.kind === 'punct' && semi.value === ';' ? semi.end : strTok.end
						found.push({
							kind: 'static',
							specifier: unquoteString(strTok.value),
							specStart: strTok.start,
							specEnd: strTok.end,
							stmtStart: tok.start,
							stmtEnd,
						})
						i = j + 1
					}
				}
			}
		}
	}
	return found
}

interface TextEdit {
	start: number
	end: number
	replacement: string
}

function applyEdits(code: string, edits: TextEdit[]): string {
	if (edits.length === 0) return code
	const sorted = [...edits].toSorted((a, b) => b.start - a.start)
	let out = code
	for (const edit of sorted) {
		out = `${out.slice(0, edit.start)}${edit.replacement}${out.slice(edit.end)}`
	}
	return out
}

export function rewriteChunkRelativeImports(code: string): { code: string; deps: string[] } {
	const scanned = scanModuleImports(code)
	const deps = new Set<string>()
	const edits: TextEdit[] = []

	for (const item of scanned) {
		if (!item.specifier || !item.specifier.startsWith('./')) continue
		const rel = item.specifier.slice(2)
		const chunkPath = `chunks/${rel}`
		if (!isSafeChunkPath(chunkPath)) {
			throw new Error(`Unsafe chunk import "${item.specifier}"`)
		}
		deps.add(chunkPath)
		edits.push({
			start: item.specStart,
			end: item.specEnd,
			replacement: JSON.stringify(chunkImportKey(chunkPath)),
		})
	}

	return { code: applyEdits(code, edits), deps: [...deps] }
}

function assertAllowedUserSpecifier(specifier: string, allowlist: Record<string, string>): string {
	if (FORBIDDEN_SPECIFIER_RE.test(specifier) || specifier.includes('..')) {
		throw new Error(`Import "${specifier}" is not allowed in the static playground`)
	}
	if (!Object.hasOwn(allowlist, specifier)) {
		throw new Error(
			`Import "${specifier}" is not available in this static playground example (allowed: ${Object.keys(allowlist).toSorted().join(', ') || 'none'})`,
		)
	}
	const chunkPath = allowlist[specifier]
	if (!isSafeChunkPath(chunkPath)) {
		throw new Error(`Invalid chunk mapping for import "${specifier}"`)
	}
	return chunkPath
}

export function transpileAndRewriteUserSource(options: {
	source: string
	file: string
	framework: string
	allowlist: Record<string, string>
}): { code: string; requiredChunks: string[] } {
	const { source, file, framework, allowlist } = options
	if (utf8Bytes(source) > MAX_EPHEMERAL_SOURCE_BYTES) {
		throw new Error(`Edited source exceeds ${MAX_EPHEMERAL_SOURCE_BYTES} byte limit`)
	}

	const lower = file.toLowerCase()
	if (HTML_FILE_RE.test(lower) || framework === 'html') {
		return { code: `export default ${JSON.stringify(source)}\n`, requiredChunks: [] }
	}

	let transpiled: string
	if (lower.endsWith('.tsx') || (framework === 'react' && /\.[mc]?tsx?$/.test(lower))) {
		transpiled = transform(source, {
			transforms: ['typescript', 'jsx'],
			jsxRuntime: 'automatic',
			production: true,
			disableESTransforms: true,
			filePath: file,
		}).code
	} else if (lower.endsWith('.jsx') || framework === 'react') {
		transpiled = transform(source, {
			transforms: ['jsx'],
			jsxRuntime: 'automatic',
			production: true,
			disableESTransforms: true,
			filePath: file,
		}).code
	} else if (/\.[mc]?ts$/.test(lower)) {
		transpiled = transform(source, {
			transforms: ['typescript'],
			disableESTransforms: true,
			filePath: file,
		}).code
	} else if (/\.[mc]?js$/.test(lower)) {
		transpiled = source
	} else {
		throw new Error(`Unsupported file type "${file}" for static playground`)
	}

	const scanned = scanModuleImports(transpiled)
	const required = new Set<string>()
	const edits: TextEdit[] = []

	for (const item of scanned) {
		if (item.kind === 'dynamic') {
			throw new Error('Dynamic import() is not allowed in the static playground')
		}
		if (!item.specifier) continue
		if (item.kind === 'side-effect' && CSS_SPECIFIER_RE.test(item.specifier)) {
			edits.push({ start: item.stmtStart, end: item.stmtEnd, replacement: '' })
			continue
		}
		const chunkPath = assertAllowedUserSpecifier(item.specifier, allowlist)
		required.add(chunkPath)
		edits.push({
			start: item.specStart,
			end: item.specEnd,
			replacement: JSON.stringify(chunkImportKey(chunkPath)),
		})
	}

	return { code: applyEdits(transpiled, edits), requiredChunks: [...required] }
}

function parseSimpleLiteral(
	tokens: Token[],
	index: number,
): { value: ControlValue; next: number } | null {
	const tok = tokens[index]
	if (!tok) return null
	if (tok.kind === 'string') return { value: unquoteString(tok.value), next: index + 1 }
	if (tok.kind === 'number') {
		const num = Number(tok.value)
		return Number.isFinite(num) ? { value: num, next: index + 1 } : null
	}
	if (tok.kind === 'punct' && tok.value === '-') {
		const nextTok = tokens[index + 1]
		if (nextTok?.kind === 'number') {
			const num = -Number(nextTok.value)
			return Number.isFinite(num) ? { value: num, next: index + 2 } : null
		}
	}
	if (tok.kind === 'ident' && (tok.value === 'true' || tok.value === 'false')) {
		return { value: tok.value === 'true', next: index + 1 }
	}
	return null
}

function inferControlType(value: ControlValue): Control['type'] {
	if (typeof value === 'number') return 'number'
	if (typeof value === 'boolean') return 'boolean'
	return 'string'
}

function findDeclParamStart(tokens: readonly Token[], name: string): number {
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]
		if (tok?.kind !== 'ident') continue
		if (
			tok.value === 'function' &&
			tokens[i + 1]?.kind === 'ident' &&
			tokens[i + 1]?.value === name
		) {
			if (tokens[i + 2]?.kind === 'punct' && tokens[i + 2]?.value === '(') return i + 3
		}
		if (
			(tok.value === 'const' || tok.value === 'let' || tok.value === 'var') &&
			tokens[i + 1]?.kind === 'ident' &&
			tokens[i + 1]?.value === name &&
			tokens[i + 2]?.kind === 'punct' &&
			tokens[i + 2]?.value === '='
		) {
			let j = i + 3
			if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'async') j++
			if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'function') {
				j++
				if (tokens[j]?.kind === 'ident') j++
			}
			if (tokens[j]?.kind === 'punct' && tokens[j]?.value === '(') return j + 1
		}
	}
	return -1
}

function findExportedParamStart(tokens: readonly Token[]): number {
	let namedFallback = -1
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'export') continue
		const next = tokens[i + 1]
		if (next?.kind === 'ident' && next.value === 'default') {
			let j = i + 2
			if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'async') j++
			if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'function') {
				j++
				if (tokens[j]?.kind === 'ident') j++
				if (tokens[j]?.kind === 'punct' && tokens[j]?.value === '(') return j + 1
			} else if (tokens[j]?.kind === 'punct' && tokens[j]?.value === '(') {
				return j + 1
			} else {
				const target = tokens[j]
				if (target?.kind === 'ident') {
					const resolved = findDeclParamStart(tokens, target.value)
					if (resolved !== -1) return resolved
				}
			}
			continue
		}
		if (namedFallback !== -1) continue
		let j = i + 1
		if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'async') j++
		if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'function') {
			j++
			if (tokens[j]?.kind === 'ident') j++
			if (tokens[j]?.kind === 'punct' && tokens[j]?.value === '(') namedFallback = j + 1
		} else if (
			tokens[j]?.kind === 'ident' &&
			(tokens[j]?.value === 'const' || tokens[j]?.value === 'let' || tokens[j]?.value === 'var') &&
			tokens[j + 1]?.kind === 'ident' &&
			tokens[j + 2]?.kind === 'punct' &&
			tokens[j + 2]?.value === '='
		) {
			let k = j + 3
			if (tokens[k]?.kind === 'ident' && tokens[k]?.value === 'async') k++
			if (tokens[k]?.kind === 'ident' && tokens[k]?.value === 'function') {
				k++
				if (tokens[k]?.kind === 'ident') k++
			}
			if (tokens[k]?.kind === 'punct' && tokens[k]?.value === '(') namedFallback = k + 1
		}
	}
	return namedFallback
}

export function extractStaticControls(
	transpiledCode: string,
	file: string,
	framework: string,
	baseControls: readonly Control[],
): Control[] {
	if (HTML_FILE_RE.test(file.toLowerCase()) || framework === 'html') return []
	const tokens = tokenizeJs(transpiledCode)
	const baseByName = new Map(baseControls.map(c => [c.name, c]))

	const paramStart = findExportedParamStart(tokens)

	if (paramStart === -1) return boundControls(baseControls)
	if (tokens[paramStart]?.kind === 'punct' && tokens[paramStart]?.value === ')') return []
	if (tokens[paramStart]?.kind !== 'punct' || tokens[paramStart]?.value !== '{') {
		return boundControls(baseControls)
	}

	const controls: Control[] = []
	let i = paramStart + 1
	let depth = 1
	while (i < tokens.length && depth > 0) {
		const tok = tokens[i]
		if (!tok) break
		if (tok.kind === 'punct' && tok.value === '{') {
			depth++
			i++
			continue
		}
		if (tok.kind === 'punct' && tok.value === '}') {
			depth--
			i++
			continue
		}
		if (depth !== 1) {
			i++
			continue
		}
		if (tok.kind === 'punct' && tok.value === ',') {
			i++
			continue
		}
		if (tok.kind === 'punct' && tok.value === '.') {
			// Rest element `...rest`
			while (
				i < tokens.length &&
				!(tokens[i]?.kind === 'punct' && (tokens[i]?.value === ',' || tokens[i]?.value === '}'))
			) {
				i++
			}
			continue
		}
		if (tok.kind === 'ident' && isPropName(tok.value)) {
			const name = tok.value
			i++
			// Skip `: alias` if present
			if (tokens[i]?.kind === 'punct' && tokens[i]?.value === ':') {
				i++
				if (tokens[i]?.kind === 'ident') i++
			}
			let defaultValue: ControlValue | undefined
			if (tokens[i]?.kind === 'punct' && tokens[i]?.value === '=') {
				const lit = parseSimpleLiteral(tokens, i + 1)
				if (lit) {
					defaultValue = lit.value
					i = lit.next
				}
			}
			// Advance to next top-level `,` or `}`
			let exprDepth = 0
			while (i < tokens.length) {
				const t = tokens[i]
				if (!t) break
				if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{'))
					exprDepth++
				else if (t.kind === 'punct' && (t.value === ')' || t.value === ']'))
					exprDepth = Math.max(0, exprDepth - 1)
				else if (t.kind === 'punct' && t.value === '}') {
					if (exprDepth === 0) break
					exprDepth--
				} else if (t.kind === 'punct' && t.value === ',' && exprDepth === 0) {
					i++
					break
				}
				i++
			}
			const existing = baseByName.get(name)
			if (existing) {
				const next: Control = {
					name,
					type: existing.type,
					...(existing.options ? { options: [...existing.options] } : {}),
					...(defaultValue !== undefined ? { default: defaultValue } : {}),
				}
				controls.push(next)
			} else if (defaultValue !== undefined) {
				controls.push({
					name,
					type: inferControlType(defaultValue),
					default: defaultValue,
				})
			}
			continue
		}
		i++
	}
	return boundControls(controls)
}

export interface StaticPlaygroundFetcher {
	fetchText(relPath: string): Promise<string>
	fetchManifest(): Promise<unknown>
}

export interface StaticCompileInput {
	exampleId: string
	framework: string
	file: string
	source: string
	css: string
	baseControls: readonly Control[]
}

export interface StaticCompileOutput {
	bundle: SandboxCompiledBundle
	controls: Control[]
}

export interface StaticPlaygroundCompiler {
	compile(input: StaticCompileInput): Promise<StaticCompileOutput>
}

export function createStaticPlaygroundCompiler(
	fetcher: StaticPlaygroundFetcher,
): StaticPlaygroundCompiler {
	let manifestPromise: Promise<PlaygroundManifest> | null = null
	const rawChunkCache = new Map<string, Promise<string>>()
	const rewrittenCache = new Map<string, { code: string; deps: string[] }>()
	const cssCache = new Map<string, Promise<string>>()

	const loadManifest = (): Promise<PlaygroundManifest> => {
		manifestPromise ??= fetcher
			.fetchManifest()
			.then(raw => {
				const decoded = decodePlaygroundManifest(raw)
				if (!decoded) throw new Error(`Invalid ${PLAYGROUND_MANIFEST_FILE}`)
				return decoded
			})
			.catch((error: unknown) => {
				manifestPromise = null
				throw error
			})
		return manifestPromise
	}

	const loadRawChunk = (relPath: string): Promise<string> => {
		let pending = rawChunkCache.get(relPath)
		if (!pending) {
			pending = fetcher.fetchText(relPath).catch((error: unknown) => {
				rawChunkCache.delete(relPath)
				throw error
			})
			rawChunkCache.set(relPath, pending)
		}
		return pending
	}

	const loadCss = (relPath: string): Promise<string> => {
		if (!isSafeAssetCssPath(relPath)) {
			return Promise.reject(new Error(`Unsafe stylesheet path "${String(relPath)}"`))
		}
		let pending = cssCache.get(relPath)
		if (!pending) {
			pending = fetcher.fetchText(relPath).catch((error: unknown) => {
				cssCache.delete(relPath)
				throw error
			})
			cssCache.set(relPath, pending)
		}
		return pending
	}

	const loadRewrittenChunk = async (
		chunkPath: string,
	): Promise<{ code: string; deps: string[] }> => {
		const cached = rewrittenCache.get(chunkPath)
		if (cached) return cached
		if (!isSafeChunkPath(chunkPath) && !isSafeA11yPath(chunkPath)) {
			throw new Error(`Unsafe chunk path "${String(chunkPath)}"`)
		}
		const raw = await loadRawChunk(chunkPath)
		const rewritten = isSafeA11yPath(chunkPath)
			? { code: raw, deps: [] }
			: rewriteChunkRelativeImports(raw)
		rewrittenCache.set(chunkPath, rewritten)
		return rewritten
	}

	return {
		async compile(input) {
			if (utf8Bytes(input.source) > MAX_EPHEMERAL_SOURCE_BYTES) {
				throw new Error(`Edited source exceeds ${MAX_EPHEMERAL_SOURCE_BYTES} byte limit`)
			}
			if (utf8Bytes(input.css) > MAX_EPHEMERAL_CSS_BYTES) {
				throw new Error(`Ephemeral CSS exceeds ${MAX_EPHEMERAL_CSS_BYTES} byte limit`)
			}

			const manifest = await loadManifest()
			const exampleVariants = Object.hasOwn(manifest.variants, input.exampleId)
				? manifest.variants[input.exampleId]
				: undefined
			const variant: PlaygroundVariant | undefined =
				exampleVariants && Object.hasOwn(exampleVariants, input.framework)
					? exampleVariants[input.framework]
					: undefined
			if (!variant) {
				throw new Error(
					`Example "${input.exampleId}" (${input.framework}) is not available in the static playground`,
				)
			}

			const { code: userCode, requiredChunks } = transpileAndRewriteUserSource({
				source: input.source,
				file: input.file,
				framework: input.framework,
				allowlist: variant.imports,
			})
			const controls = extractStaticControls(
				userCode,
				input.file,
				input.framework,
				input.baseControls,
			)

			const chunks: Record<string, string> = {}
			const visited = new Set<string>()
			const queue: string[] = [manifest.runtime, variant.renderer, ...requiredChunks]
			let totalBytes = utf8Bytes(userCode) + utf8Bytes(input.css)

			const addBytes = (bytes: number) => {
				totalBytes += bytes
				if (totalBytes > MAX_SANDBOX_TOTAL_BYTES) {
					throw new Error(`Sandbox bundle exceeds ${MAX_SANDBOX_TOTAL_BYTES} byte limit`)
				}
			}

			while (queue.length > 0) {
				const chunkPath = queue.shift()
				if (!chunkPath || visited.has(chunkPath)) continue
				if (visited.size >= MAX_SANDBOX_CHUNKS) {
					throw new Error(`Sandbox bundle exceeds ${MAX_SANDBOX_CHUNKS} chunk limit`)
				}
				visited.add(chunkPath)
				const { code, deps } = await loadRewrittenChunk(chunkPath)
				addBytes(utf8Bytes(code))
				chunks[chunkImportKey(chunkPath)] = code
				for (const dep of deps) {
					if (!visited.has(dep)) queue.push(dep)
				}
			}

			let a11yKey: string | null = null
			if (manifest.a11y && isSafeA11yPath(manifest.a11y)) {
				try {
					const { code } = await loadRewrittenChunk(manifest.a11y)
					const bytes = utf8Bytes(code)
					if (totalBytes + bytes <= MAX_SANDBOX_TOTAL_BYTES) {
						totalBytes += bytes
						a11yKey = chunkImportKey(manifest.a11y)
						chunks[a11yKey] = code
					}
				} catch {
					a11yKey = null
				}
			}

			const cssPaths = [...manifest.css, ...(variant.css ? [variant.css] : [])]
			const cssTexts: string[] = []
			for (const cssPath of cssPaths) {
				const cssText = stripRemoteFontFaces(await loadCss(cssPath))
				addBytes(utf8Bytes(cssText))
				cssTexts.push(cssText)
			}
			const ephemeralCss = stripRemoteFontFaces(input.css.trim())

			return {
				controls,
				bundle: {
					chunks,
					runtimeKey: chunkImportKey(manifest.runtime),
					rendererKey: chunkImportKey(variant.renderer),
					a11yKey,
					a11yOptions: manifest.a11yOptions ?? null,
					userCode,
					cssTexts,
					ephemeralCss,
					exampleId: input.exampleId,
					framework: input.framework,
					controls: toControlSpecs(controls),
				},
			}
		},
	}
}

async function defaultFetchText(url: string): Promise<string> {
	const response = await fetch(url, { credentials: 'same-origin' })
	if (!response.ok) throw new Error(`Failed to fetch ${url} (${response.status})`)
	return response.text()
}

async function defaultFetchJson(url: string): Promise<unknown> {
	const response = await fetch(url, { credentials: 'same-origin' })
	if (!response.ok) throw new Error(`Failed to fetch ${url} (${response.status})`)
	return (await response.json()) as unknown
}

export function createBrowserStaticPlayground(options: {
	root: string
	dataVersion: string
	fetchJson?: (url: string) => Promise<unknown>
	fetchText?: (url: string) => Promise<string>
}): StaticPlaygroundCompiler {
	const getText = options.fetchText ?? defaultFetchText
	const getJson = options.fetchJson ?? defaultFetchJson

	return createStaticPlaygroundCompiler({
		fetchManifest: () =>
			getJson(
				`${options.root}${PLAYGROUND_MANIFEST_FILE}?v=${encodeURIComponent(options.dataVersion)}`,
			),
		fetchText: relPath => getText(`${options.root}${relPath}`),
	})
}
