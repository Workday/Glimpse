import { GlimpseError } from './errors.js'

export type YamlValue =
	string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue }

export class YamlError extends GlimpseError {
	constructor(
		message: string,
		readonly line: number,
	) {
		super(`${message} (line ${line})`)
	}
}

interface Line {
	num: number
	indent: number
	text: string
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_DEPTH = 64

export function parseYaml(source: string, firstLine = 1): YamlValue {
	const raw = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
	return new Parser(raw, firstLine).parseDocument()
}

class Parser {
	private pos = 0
	private readonly scanned = new Map<number, Line | null>()

	constructor(
		private readonly raw: string[],
		private readonly firstLine: number,
	) {}

	parseDocument(): YamlValue {
		const value = this.parseNode(0, 0)
		const rest = this.peek()
		if (rest) throw new YamlError('Unexpected content', rest.num)
		return value
	}

	private scanLine(text: string, num: number): Line | null {
		const indent = /^ */.exec(text)?.[0].length ?? 0
		if (text[indent] === '\t') throw new YamlError('Tabs are not allowed for indentation', num)
		const body = stripComment(text.slice(indent)).trimEnd()
		if (body === '') return null
		if (body === '---' || body === '...')
			throw new YamlError('Multiple documents are not supported', num)
		return { num, indent, text: body }
	}

	private line(index: number): Line | null {
		if (!this.scanned.has(index)) {
			this.scanned.set(index, this.scanLine(this.raw[index] ?? '', index + this.firstLine))
		}
		return this.scanned.get(index) ?? null
	}

	private peek(): Line | undefined {
		while (this.pos < this.raw.length && this.line(this.pos) === null) this.pos++
		return this.pos < this.raw.length ? (this.line(this.pos) ?? undefined) : undefined
	}

	private parseNode(minIndent: number, depth: number): YamlValue {
		if (depth > MAX_DEPTH) throw new YamlError('Nesting too deep', this.peek()?.num ?? 0)
		const line = this.peek()
		if (!line || line.indent < minIndent) return null
		if (isSeqItem(line.text)) return this.parseSeq(line.indent, depth)
		if (splitKey(line.text, line.num)) return this.parseMap(line.indent, depth)
		this.pos++
		return this.parseScalar(line.text, line.num, minIndent)
	}

	private parseScalar(text: string, num: number, minIndent: number): YamlValue {
		const quoted = text.startsWith('"') || text.startsWith("'")
		if (quoted && !readQuoted(text, 0, num)) return this.parseQuotedLines(text, num, minIndent)
		if (quoted || /^[[{]/.test(text)) return parseInline(text, num)
		const more = this.plainContinuation(minIndent)
		if (more === '') return parseInline(text, num)
		plainScalar(text, num)
		return text + more
	}

	private plainContinuation(minIndent: number): string {
		let out = ''
		let breaks = 0
		for (let i = this.pos; i < this.raw.length; i++) {
			if ((this.raw[i] ?? '').trim() === '') {
				breaks++
				continue
			}
			const line = this.line(i)
			if (!line || line.indent < minIndent) break
			if (splitKey(line.text, line.num)) throw new YamlError('Unexpected indentation', line.num)
			out += (breaks > 0 ? '\n'.repeat(breaks) : ' ') + line.text
			breaks = 0
			this.pos = i + 1
		}
		return out
	}

	private parseQuotedLines(first: string, num: number, minIndent: number): string {
		const rawFirst = this.raw[this.pos - 1] ?? ''
		const trimmed = rawFirst.trimEnd()
		const start = trimmed.endsWith(first) ? rawFirst.slice(trimmed.length - first.length) : first
		const lines = [start]
		for (let i = this.pos; i < this.raw.length; i++) {
			const text = this.raw[i] ?? ''
			if (text.trim() !== '' && (/^ */.exec(text)?.[0].length ?? 0) < minIndent) break
			lines.push(text)
		}
		const joined = lines.join('\n')
		const quoted = readQuoted(joined, 0, num)
		if (!quoted) throw new YamlError('Unterminated quoted string', num)
		const consumed = joined.slice(0, quoted.end).split('\n').length - 1
		const lineEnd = joined.indexOf('\n', quoted.end)
		const after = stripComment(joined.slice(quoted.end, lineEnd === -1 ? undefined : lineEnd))
		if (after.trim() !== '') throw new YamlError(`Unexpected "${after.trim()}"`, num + consumed)
		this.pos += consumed
		return quoted.value
	}

	private parseSeq(indent: number, depth: number): YamlValue[] {
		const items: YamlValue[] = []
		for (
			let line = this.peek();
			line && line.indent === indent && isSeqItem(line.text);
			line = this.peek()
		) {
			const content = line.text.slice(1).trimStart()
			if (content === '') {
				this.pos++
				items.push(this.parseNode(indent + 1, depth + 1))
				continue
			}
			const offset = line.text.length - content.length
			this.scanned.set(this.pos, { num: line.num, indent: indent + offset, text: content })
			items.push(this.parseNode(indent + offset, depth + 1))
		}
		this.assertNoDeeper(indent)
		return items
	}

	private parseMap(indent: number, depth: number): { [key: string]: YamlValue } {
		const map: { [key: string]: YamlValue } = {}
		for (let line = this.peek(); line && line.indent === indent; line = this.peek()) {
			const entry = splitKey(line.text, line.num)
			if (!entry) throw new YamlError('Expected "key: value"', line.num)
			const { key, rest } = entry
			if (FORBIDDEN_KEYS.has(key)) throw new YamlError(`Forbidden key "${key}"`, line.num)
			if (Object.hasOwn(map, key)) throw new YamlError(`Duplicate key "${key}"`, line.num)
			this.pos++
			if (/^[|>][-+]?$/.test(rest)) {
				map[key] = this.parseBlockScalar(rest, indent, line.num)
			} else if (rest !== '') {
				map[key] = this.parseScalar(rest, line.num, indent + 1)
			} else {
				const next = this.peek()
				map[key] =
					next && next.indent === indent && isSeqItem(next.text)
						? this.parseSeq(indent, depth + 1)
						: this.parseNode(indent + 1, depth + 1)
			}
		}
		this.assertNoDeeper(indent)
		return map
	}

	private assertNoDeeper(indent: number): void {
		const next = this.peek()
		if (next && next.indent > indent) throw new YamlError('Unexpected indentation', next.num)
	}

	private parseBlockScalar(header: string, parentIndent: number, num: number): string {
		const collected: string[] = []
		let blockIndent = -1
		while (this.pos < this.raw.length) {
			const text = this.raw[this.pos] ?? ''
			const indent = /^ */.exec(text)?.[0].length ?? 0
			if (text.trim() === '') {
				collected.push('')
				this.pos++
				continue
			}
			if (indent <= parentIndent) break
			if (blockIndent === -1) blockIndent = indent
			if (indent < blockIndent)
				throw new YamlError('Inconsistent block scalar indentation', this.pos + this.firstLine)
			collected.push(text.slice(blockIndent))
			this.pos++
		}
		let trailing = 0
		while (collected.length > 0 && collected.at(-1) === '') {
			collected.pop()
			trailing++
		}
		if (collected.length === 0) throw new YamlError('Empty block scalar', num)
		const body = header.startsWith('|') ? collected.join('\n') : fold(collected)
		if (header.endsWith('-')) return body
		if (header.endsWith('+')) return `${body}\n${'\n'.repeat(trailing)}`
		return `${body}\n`
	}
}

const isMoreIndented = (line: string) => line.startsWith(' ') || line.startsWith('\t')

function fold(lines: string[]): string {
	let out = ''
	let blanks = 0
	let prevMore = false
	for (const line of lines) {
		if (line === '') {
			blanks++
			continue
		}
		const more = isMoreIndented(line)
		if (out !== '') {
			if (more || prevMore) out += '\n'.repeat(blanks + 1)
			else out += blanks > 0 ? '\n'.repeat(blanks) : ' '
		} else if (blanks > 0) {
			out += '\n'.repeat(blanks)
		}
		out += line
		blanks = 0
		prevMore = more
	}
	return out
}

function isSeqItem(text: string): boolean {
	return text === '-' || text.startsWith('- ')
}

function stripComment(text: string): string {
	let quote: string | null = null
	let scalarStart = true
	let inFlow = false
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		if (quote) {
			if (ch === '\\' && quote === '"') i++
			else if (ch === "'" && quote === "'" && text[i + 1] === "'") i++
			else if (ch === quote) quote = null
		} else if (ch === ' ' || ch === '\t') {
			continue
		} else if (scalarStart && (ch === '"' || ch === "'")) {
			quote = ch
			scalarStart = false
		} else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
			return text.slice(0, i)
		} else if (scalarStart && (ch === '[' || ch === '{')) {
			inFlow = true
		} else {
			scalarStart =
				(ch === ':' && (inFlow || /\s/.test(text[i + 1] ?? ''))) ||
				(scalarStart && ch === '-' && text[i + 1] === ' ') ||
				(inFlow && ch === ',')
		}
	}
	return text
}

function splitKey(text: string, num: number): { key: string; rest: string } | null {
	if (text.startsWith('"') || text.startsWith("'")) {
		const quoted = readQuoted(text, 0, num)
		if (!quoted) return null
		const after = text.slice(quoted.end)
		const match = /^\s*:(?:\s+|$)/.exec(after)
		return match ? { key: quoted.value, rest: after.slice(match[0].length).trim() } : null
	}
	if (/^[[{]/.test(text)) return null
	const colon = text.search(/:(?:\s|$)/)
	if (colon <= 0) return null
	return { key: text.slice(0, colon).trim(), rest: text.slice(colon + 1).trim() }
}

function readQuoted(
	text: string,
	start: number,
	num: number,
): { value: string; end: number } | null {
	const quote = text[start]
	let value = ''
	let escaped = 0
	for (let i = start + 1; i < text.length; i++) {
		const ch = text[i] ?? ''
		if (ch === '\n') {
			value = value.slice(0, escaped) + value.slice(escaped).replace(/[ \t]+$/, '')
			let breaks = 0
			for (; text[i] === '\n'; i++) {
				breaks++
				while (text[i + 1] === ' ' || text[i + 1] === '\t') i++
			}
			value += breaks > 1 ? '\n'.repeat(breaks - 1) : ' '
			i--
			continue
		}
		if (quote === "'") {
			if (ch === "'") {
				if (text[i + 1] === "'") {
					value += "'"
					i++
					continue
				}
				return { value, end: i + 1 }
			}
			value += ch
			continue
		}
		if (ch === '"') return { value, end: i + 1 }
		if (ch === '\\') {
			if (i + 1 >= text.length) return null
			const esc = text[++i] ?? ''
			if (esc === '\n') {
				while (text[i + 1] === ' ' || text[i + 1] === '\t') i++
				escaped = value.length
				continue
			}
			if (esc === 'u') {
				const hex = text.slice(i + 1, i + 5)
				if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new YamlError('Invalid \\u escape', num)
				value += String.fromCharCode(parseInt(hex, 16))
				escaped = value.length
				i += 4
				continue
			}
			const mapped = (
				{
					n: '\n',
					t: '\t',
					'\t': '\t',
					r: '\r',
					b: '\b',
					f: '\f',
					' ': ' ',
					'"': '"',
					'\\': '\\',
					'/': '/',
					'0': '\0',
				} as Record<string, string>
			)[esc]
			if (mapped === undefined) throw new YamlError(`Invalid escape "\\${esc}"`, num)
			value += mapped
			escaped = value.length
			continue
		}
		value += ch
	}
	return null
}

function parseInline(text: string, num: number): YamlValue {
	const flow = new FlowReader(text, num)
	const value = flow.value()
	flow.end()
	return value
}

class FlowReader {
	private i = 0

	constructor(
		private readonly text: string,
		private readonly num: number,
	) {}

	value(depth = 0, inFlow = false): YamlValue {
		if (depth > MAX_DEPTH) throw new YamlError('Nesting too deep', this.num)
		this.skipSpace()
		const ch = this.text[this.i]
		if (ch === '[') return this.seq(depth)
		if (ch === '{') return this.map(depth)
		if (ch === '"' || ch === "'") {
			const quoted = readQuoted(this.text, this.i, this.num)
			if (!quoted) throw new YamlError('Unterminated quoted string', this.num)
			this.i = quoted.end
			return quoted.value
		}
		const stop = inFlow ? /[,\]}]/ : /$^/
		let end = this.i
		while (end < this.text.length && !stop.test(this.text[end] ?? '')) {
			if (inFlow && this.text[end] === ':' && /\s/.test(this.text[end + 1] ?? ' ')) break
			end++
		}
		const plain = this.text.slice(this.i, end).trim()
		this.i = end
		return plainScalar(plain, this.num)
	}

	end(): void {
		this.skipSpace()
		if (this.i < this.text.length)
			throw new YamlError(`Unexpected "${this.text.slice(this.i)}"`, this.num)
	}

	private seq(depth: number): YamlValue[] {
		const items: YamlValue[] = []
		this.i++
		for (;;) {
			this.skipSpace()
			if (this.text[this.i] === ']') {
				this.i++
				return items
			}
			items.push(this.value(depth + 1, true))
			this.skipSpace()
			if (this.text[this.i] === ',') this.i++
			else if (this.text[this.i] !== ']') throw new YamlError('Expected "," or "]"', this.num)
		}
	}

	private map(depth: number): { [key: string]: YamlValue } {
		const map: { [key: string]: YamlValue } = {}
		this.i++
		for (;;) {
			this.skipSpace()
			if (this.text[this.i] === '}') {
				this.i++
				return map
			}
			const key = this.value(depth + 1, true)
			if (typeof key !== 'string')
				throw new YamlError('Flow mapping keys must be strings', this.num)
			this.skipSpace()
			if (this.text[this.i] !== ':') throw new YamlError('Expected ":" in flow mapping', this.num)
			this.i++
			if (FORBIDDEN_KEYS.has(key)) throw new YamlError(`Forbidden key "${key}"`, this.num)
			if (Object.hasOwn(map, key)) throw new YamlError(`Duplicate key "${key}"`, this.num)
			map[key] = this.value(depth + 1, true)
			this.skipSpace()
			if (this.text[this.i] === ',') this.i++
			else if (this.text[this.i] !== '}') throw new YamlError('Expected "," or "}"', this.num)
		}
	}

	private skipSpace(): void {
		while (this.text[this.i] === ' ') this.i++
	}
}

function plainScalar(text: string, num: number): YamlValue {
	if (text === '' || text === '~' || text === 'null') return null
	if (/^[&*!%@`|>]/.test(text)) throw new YamlError(`Unsupported YAML syntax "${text}"`, num)
	if (text === 'true') return true
	if (text === 'false') return false
	if (/^[-+]?(?:\d+|\d*\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) return Number(text)
	return text
}
