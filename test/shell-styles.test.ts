import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { SHELL_DIR } from '../src/paths.js'

let css = ''
let tokenBlocks = ''
let rules = ''

beforeAll(async () => {
	css = await readFile(path.join(SHELL_DIR, 'shell.css'), 'utf8')
	const blocks = [...css.matchAll(/:root(?:\[data-theme='dark'\])?\s*\{[^}]*\}/g)].map(m => m[0])
	tokenBlocks = blocks.join('\n')
	rules = blocks.reduce((rest, block) => rest.replace(block, ''), css)
})

describe('shell token sheet', () => {
	it('keeps every literal colour inside the light and dark token blocks', () => {
		expect(tokenBlocks).toContain('--glimpse-bg')
		expect(
			[...rules.matchAll(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch|oklab)a?\(/gi)].map(m => m[0]),
		).toEqual([])
	})

	it('only references tokens that are defined', () => {
		const defined = new Set([...tokenBlocks.matchAll(/(--glimpse-[\w-]+):/g)].map(m => m[1]))
		defined.add('--glimpse-preview-width')
		const used = new Set([...css.matchAll(/var\((--glimpse-[\w-]+)/g)].map(m => m[1]))
		expect([...used].filter(token => !defined.has(token))).toEqual([])
	})

	it('defines every token in dark mode that the light theme colours with', () => {
		const dark = must(must(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(css))[1])
		for (const token of [
			'--glimpse-bg',
			'--glimpse-surface',
			'--glimpse-ink',
			'--glimpse-accent',
			'--glimpse-scrim',
		])
			expect(dark).toContain(`${token}:`)
	})

	it('meets WCAG AA contrast for default and custom accent and neutral seeds in both themes', () => {
		const lightBlock = must(must(/:root\s*\{([^}]*)\}/.exec(css))[1])
		const darkBlock = must(must(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(css))[1])
		const lightDecls = parseDeclarations(lightBlock)
		const darkDecls = parseDeclarations(darkBlock)

		const defaultAccent = must(lightDecls.get('--glimpse-accent-seed'))
		const defaultNeutral = must(lightDecls.get('--glimpse-neutral-seed'))
		const accentSeeds = [
			defaultAccent,
			'#0875e1',
			'#1e3a8a',
			'#ffff00',
			'#10b981',
			'#ec4899',
			'#000000',
			'#ffffff',
		]
		const neutralSeeds = [defaultNeutral, '#64748b', '#0875e1', '#737373', '#000000', '#7c3aed']

		const surfaces = ['--glimpse-bg', '--glimpse-surface', '--glimpse-surface-raised']
		const foregrounds = [
			'--glimpse-ink',
			'--glimpse-ink-muted',
			'--glimpse-ink-subtle',
			'--glimpse-accent-ink',
			'--glimpse-success',
			'--glimpse-danger',
		]

		for (const neutralSeed of neutralSeeds) {
			for (const accentSeed of accentSeeds) {
				const seeds = new Map([
					['--glimpse-accent-seed', accentSeed],
					['--glimpse-neutral-seed', neutralSeed],
				])
				for (const decls of [lightDecls, darkDecls]) {
					const resolve = (token: string) => evaluateColor(must(decls.get(token)), seeds)
					const accent = resolve('--glimpse-accent')
					const accentInk = resolve('--glimpse-accent-ink')
					for (const bgToken of surfaces) {
						const bg = resolve(bgToken)
						for (const fgToken of foregrounds) {
							expect(
								contrastRatio(resolve(fgToken), bg),
								`${fgToken} on ${bgToken} (accent=${accentSeed}, neutral=${neutralSeed})`,
							).toBeGreaterThanOrEqual(4.5)
						}
						expect(
							contrastRatio(accentInk, alphaOver(accent, 0.11, bg)),
							`--glimpse-accent-ink on --glimpse-accent-soft/${bgToken} (accent=${accentSeed}, neutral=${neutralSeed})`,
						).toBeGreaterThanOrEqual(4.5)
					}
					expect(
						contrastRatio(resolve('--glimpse-ink-subtle'), resolve('--glimpse-canvas-dot')),
					).toBeGreaterThanOrEqual(4.5)
					expect(
						contrastRatio(accent, resolve('--glimpse-surface-raised')),
						`--glimpse-accent on --glimpse-surface-raised (accent=${accentSeed}, neutral=${neutralSeed})`,
					).toBeGreaterThanOrEqual(3)
				}
			}
		}
	})
})

type Rgb = [number, number, number]

function parseDeclarations(block: string): Map<string, string> {
	const map = new Map<string, string>()
	for (const part of block.split(';')) {
		const idx = part.indexOf(':')
		if (idx === -1) continue
		const name = part.slice(0, idx).trim()
		const value = part.slice(idx + 1).trim()
		if (name.startsWith('--glimpse-')) map.set(name, value)
	}
	return map
}

function evaluateColor(value: string, seeds: ReadonlyMap<string, string>): Rgb {
	if (/^#[0-9a-f]{6}$/i.test(value)) return hexToRgb(value)
	const match = /^oklch\(\s*from\s+var\((--glimpse-[\w-]+)\)\s+(.+)\s+h\s*\)$/.exec(value)
	if (!match) throw new Error(`Unsupported token expression: ${value}`)
	const seedHex = must(seeds.get(must(match[1])))
	const [seedL, seedC, seedH] = rgbToOklch(hexToRgb(seedHex))
	const [lExpr, cExpr] = splitTopLevelSpaces(must(match[2]))
	const l = evalChannel(must(lExpr), 'l', seedL)
	const c = evalChannel(must(cExpr), 'c', seedC)
	return oklchToRgb([l, c, seedH])
}

function splitTopLevelSpaces(input: string): string[] {
	const parts: string[] = []
	let depth = 0
	let start = 0
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]
		if (ch === '(') depth++
		else if (ch === ')') depth--
		else if (ch === ' ' && depth === 0) {
			if (i > start) parts.push(input.slice(start, i))
			start = i + 1
		}
	}
	if (start < input.length) parts.push(input.slice(start))
	return parts
}

function evalChannel(expr: string, channel: 'l' | 'c', value: number): number {
	if (expr === channel) return value
	const num = Number(expr)
	if (Number.isFinite(num)) return num
	const fn = /^(clamp|min|max)\(([^)]+)\)$/.exec(expr)
	if (!fn) throw new Error(`Unsupported channel expression: ${expr}`)
	const args = must(fn[2])
		.split(',')
		.map(part => evalChannel(part.trim(), channel, value))
	if (fn[1] === 'min') return Math.min(...args)
	if (fn[1] === 'max') return Math.max(...args)
	return Math.min(Math.max(must(args[1]), must(args[0])), must(args[2]))
}

function srgbToLinear(c: number): number {
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
	const clamped = Math.max(0, Math.min(1, c))
	return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
}

function hexToRgb(hex: string): Rgb {
	return [
		Number.parseInt(hex.slice(1, 3), 16) / 255,
		Number.parseInt(hex.slice(3, 5), 16) / 255,
		Number.parseInt(hex.slice(5, 7), 16) / 255,
	]
}

function rgbToOklch([r, g, b]: Rgb): [number, number, number] {
	const lr = srgbToLinear(r)
	const lg = srgbToLinear(g)
	const lb = srgbToLinear(b)
	const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
	const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
	const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
	const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
	const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
	return [L, Math.hypot(a, bb), ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360]
}

function oklchToRgb([L, C, H]: [number, number, number]): Rgb {
	const rad = (H * Math.PI) / 180
	const a = C * Math.cos(rad)
	const b = C * Math.sin(rad)
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
	return [
		linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
	]
}

function alphaOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
	return [
		fg[0] * alpha + bg[0] * (1 - alpha),
		fg[1] * alpha + bg[1] * (1 - alpha),
		fg[2] * alpha + bg[2] * (1 - alpha),
	]
}

function relativeLuminance([r, g, b]: Rgb): number {
	return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
	const l1 = relativeLuminance(fg)
	const l2 = relativeLuminance(bg)
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}
