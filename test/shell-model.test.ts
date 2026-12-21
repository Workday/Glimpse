import { describe, expect, it } from 'vitest'
import {
	decodeDiffReport,
	diffEntryId,
	isRelativeUrl,
	lineDiff,
	parseDiffEntryId,
	pixelDiff,
	resolveSiteAsset,
	summarize,
} from '../src/shell/diff.js'
import { decodePage } from '../src/shell/page.js'
import { buildDeltaPrompt, formatUnifiedDiff } from '../src/shell/playground.js'
import {
	createStore,
	decodePreferences,
	DEFAULT_PREFERENCES,
	loadPreferences,
} from '../src/shell/store.js'

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}

function memoryStorage() {
	const items = new Map<string, string>()
	return {
		items,
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
	}
}

const entry = (overrides: Record<string, unknown> = {}) => ({
	example: 'button--basic',
	framework: 'react',
	environment: 'light-ltr',
	status: 'changed',
	visual: { before: 'img/ab/1.webp', after: 'img/cd/2.webp' },
	behavior: { before: 'button "A"', after: 'button "B"' },
	...overrides,
})

describe('diff report', () => {
	it('decodes a report and summarises it', () => {
		const report = decodeDiffReport({
			schema: 1,
			base: 'main',
			head: 'feat',
			entries: [entry(), entry({ status: 'unchanged', visual: null, behavior: undefined })],
		})
		expect(report?.entries[1]).toMatchObject({ status: 'unchanged', visual: null, behavior: null })
		expect(summarize(must(report))).toEqual({ changed: 1, unchanged: 1, added: 0, removed: 0 })
	})

	it.each([
		['missing reports', null],
		['other schemas', { schema: 2, base: 'a', head: 'b', entries: [] }],
		['bad statuses', { schema: 1, base: 'a', head: 'b', entries: [entry({ status: 'weird' })] }],
		[
			'absolute image URLs',
			{
				schema: 1,
				base: 'a',
				head: 'b',
				entries: [entry({ visual: { before: 'https://evil.test/x.png' } })],
			},
		],
		[
			'javascript URLs',
			{
				schema: 1,
				base: 'a',
				head: 'b',
				entries: [entry({ visual: { after: 'javascript:alert(1)' } })],
			},
		],
		[
			'non-string behaviour',
			{ schema: 1, base: 'a', head: 'b', entries: [entry({ behavior: { before: 1, after: 2 } })] },
		],
	])('rejects %s', (_name, value) => {
		expect(decodeDiffReport(value)).toBeNull()
	})

	it('accepts only plain relative capture paths', () => {
		expect(isRelativeUrl('img/ab/x.webp')).toBe(true)
		for (const bad of [
			'//evil.test/x',
			'data:image/png;base64,AA',
			'a\\b',
			'',
			'a\nb',
			'../img/x.webp',
			'img/../../x.webp',
			'img/%2e%2e/x.webp',
			'img/%2E%2E%2Fx.webp',
			'/img/x.webp',
			' img/x.webp',
			'img/x.webp ',
			'img//x.webp',
			'img/./x.webp',
			'img/x.webp?v=1',
			'img/x.webp#a',
		])
			expect(isRelativeUrl(bad)).toBe(false)
	})

	it('resolves captures strictly inside the deployment prefix', () => {
		const page = 'https://docs.test/acme/docs/button.html'
		expect(resolveSiteAsset('img/a.webp', '../', page)).toBe('https://docs.test/acme/img/a.webp')
		expect(resolveSiteAsset('img/a.webp', '/acme/', page)).toBe('https://docs.test/acme/img/a.webp')
		expect(resolveSiteAsset('img/a.webp', '', 'https://docs.test/acme/index.html')).toBe(
			'https://docs.test/acme/img/a.webp',
		)
		expect(resolveSiteAsset('../x.webp', '../', page)).toBeNull()
		expect(resolveSiteAsset('img/a.webp', '//evil.test/', page)).toBeNull()
	})
})

const solid = (n: number, rgba: [number, number, number, number]) =>
	new Uint8ClampedArray(Array.from({ length: n }, () => rgba).flat())

describe('pixelDiff', () => {
	it('counts perceptually different pixels and paints a highlight image', () => {
		const before = solid(4, [255, 255, 255, 255])
		const after = solid(4, [255, 255, 255, 255])
		after.set([0, 0, 0, 255], 4)
		after.set([254, 254, 254, 255], 8)
		const out = new Uint8ClampedArray(before.length)
		expect(pixelDiff(before, after, out)).toBe(1)
		expect(Array.from(out.slice(4, 8))).toEqual([232, 62, 140, 255])
		expect(out[3]).toBe(255)
	})

	it('treats transparent pixels as white and rejects size mismatches', () => {
		const out = new Uint8ClampedArray(4)
		expect(
			pixelDiff(
				new Uint8ClampedArray([0, 0, 0, 0]),
				new Uint8ClampedArray([255, 255, 255, 255]),
				out,
			),
		).toBe(0)
		expect(() => pixelDiff(new Uint8ClampedArray(4), new Uint8ClampedArray(8), out)).toThrow(
			'same size',
		)
	})
})

describe('lineDiff', () => {
	it('produces a minimal line diff', () => {
		expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual([
			{ kind: ' ', text: 'a' },
			{ kind: '-', text: 'b' },
			{ kind: '+', text: 'B' },
			{ kind: ' ', text: 'c' },
			{ kind: '+', text: 'd' },
		])
	})
})

describe('preferences', () => {
	it('keeps only well-formed stored fields', () => {
		const prefs = decodePreferences(
			JSON.stringify({
				env: { theme: 'dark', dir: 'rtl', grid: 'yes' },
				viewport: 'mobile',
				framework: 'React!',
				drawer: 'diff',
				nav: false,
			}),
			'light',
		)
		expect(prefs).toEqual({
			...DEFAULT_PREFERENCES,
			viewport: 'mobile',
			drawer: 'diff',
			nav: false,
		})
		expect(decodePreferences('{not json', 'dark').env.theme).toBe('dark')
		expect(decodePreferences(JSON.stringify({ env: { dir: 'rtl' } }), 'dark').env).toMatchObject({
			theme: 'dark',
			dir: 'rtl',
		})
	})

	it('persists preferences and survives throwing storage', () => {
		const storage = memoryStorage()
		const { items } = storage
		const store = createStore(
			{ ...DEFAULT_PREFERENCES, active: null, filter: '', stage: 'docs' },
			storage,
		)
		const pin = { kind: 'doc', target: 'button', label: 'Button' } as const
		store.set({
			navPins: { '1': pin, '9': pin },
			focusDock: 'right',
			focusHeight: 312,
			focus: { docsDrawer: 'interactions' },
			drawer: 'code',
		})
		const saved = loadPreferences(storage, 'light')
		expect(saved).toMatchObject({ focusDock: 'right', focusHeight: 312, drawer: 'interactions' })
		expect(saved.navPins).toEqual({ '1': pin, '9': pin })
		const malformed =
			'{"navPins":{"__proto__":{"kind":"doc","target":"bad","label":"x"},"2":{"kind":"doc","target":"x","label":"ok"},"0":{},"10":{"kind":"doc","target":"x","label":"y"},"3":{"kind":"link","label":"x","target":"y"},"4":{"kind":"query","label":"x","target":42}}}'
		expect(decodePreferences(malformed, 'light').navPins).toEqual({
			'2': { kind: 'doc', target: 'x', label: 'ok' },
		})
		const seen: string[] = []
		store.subscribe((state, previous) => seen.push(`${previous.viewport}->${state.viewport}`))
		store.set({
			viewport: 'tablet',
			env: { ...DEFAULT_PREFERENCES.env, theme: 'dark' },
			active: 'x',
		})
		expect(seen).toEqual(['fluid->tablet'])
		expect(items.has('glimpse:theme')).toBe(false)
		expect(JSON.parse(must(items.get('glimpse:prefs')))).not.toHaveProperty('active')
		expect(loadPreferences(storage, 'light')).toMatchObject({
			viewport: 'tablet',
			env: { theme: 'dark' },
		})

		const broken = {
			getItem: () => {
				throw new Error('denied')
			},
			setItem: () => {
				throw new Error('denied')
			},
		}
		expect(loadPreferences(broken, 'light')).toEqual(DEFAULT_PREFERENCES)
		expect(() =>
			createStore({ ...DEFAULT_PREFERENCES, active: null, filter: '', stage: 'docs' }, broken).set({
				nav: false,
			}),
		).not.toThrow()
	})

	it('persists and sanitizes local editor preferences', () => {
		const storage = memoryStorage()
		const store = createStore(
			{ ...DEFAULT_PREFERENCES, active: null, filter: '', stage: 'docs' },
			storage,
		)
		store.set({
			editor: 'cursor',
			editorTemplate: 'idea://open?file={path}',
			editorRoots: { '/org/acme/': '/Users/dev/code/acme' },
		})
		expect(loadPreferences(storage, 'light')).toMatchObject({
			editor: 'cursor',
			editorTemplate: 'idea://open?file={path}',
			editorRoots: { '/org/acme/': '/Users/dev/code/acme' },
		})

		const decoded = decodePreferences(
			JSON.stringify({
				editor: 'windsurf',
				editorTemplate: 'bad\nvalue',
				editorRoots: {
					'/org/acme/': '/Users/dev/acme',
					relative: '/Users/dev/other',
					__proto__: '/evil',
					'/empty/': '   ',
					'/ctrl/': '/Users/dev\u0000/acme',
				},
			}),
			'light',
		)
		expect(decoded.editor).toBeNull()
		expect(decoded.editorTemplate).toBe('')
		expect(decoded.editorRoots).toEqual({ '/org/acme/': '/Users/dev/acme' })
	})
})

describe('diff entry ids, unified diff, delta prompt, and dev page decoding', () => {
	it('encodes and parses canonical diff entry ids strictly', () => {
		const id = diffEntryId({
			example: 'docs-button--basic',
			framework: 'react',
			environment: 'light-ltr',
		})
		expect(id).toBe('docs-button--basic::react::light-ltr')
		expect(parseDiffEntryId(id)).toEqual({
			example: 'docs-button--basic',
			framework: 'react',
			environment: 'light-ltr',
		})
		expect(parseDiffEntryId('only::two')).toBeNull()
		expect(parseDiffEntryId('../bad::react::light-ltr')).toBeNull()
		expect(parseDiffEntryId('a::React::light-ltr')).toBeNull()
	})

	it('formats unified diffs with hunk headers and builds agent-ready delta prompts', () => {
		expect(formatUnifiedDiff('a.tsx', 'same\n', 'same\n')).toBeNull()
		const unified = formatUnifiedDiff('docs/Basic.tsx', 'a\nb\nc\nd\ne', 'a\nb\nC\nd\ne', 1)
		expect(unified).toBe(
			[
				'--- a/docs/Basic.tsx',
				'+++ b/docs/Basic.tsx',
				'@@ -2,3 +2,3 @@',
				' b',
				'-c',
				'+C',
				' d',
			].join('\n'),
		)

		const delta = buildDeltaPrompt({
			example: {
				id: 'docs-button--basic',
				doc: 'docs-button',
				title: 'Basic',
				height: null,
				primary: 'react',
				states: [],
				variants: [],
			},
			framework: 'react',
			file: 'docs/examples/Basic.tsx',
			originalSource: 'export default () => <button>Old</button>',
			editedSource: 'export default () => <button>New</button>',
			css: 'button { color: red; }',
			controls: [{ name: 'label', type: 'string', default: 'Old' }],
			props: { label: 'New' },
			env: {
				theme: 'dark',
				dir: 'rtl',
				grid: true,
				outlines: false,
				reduceMotion: false,
			},
			viewport: 'mobile',
			state: 'Pressed',
		})
		expect(delta.hasChanges).toBe(true)
		expect(delta.props).toEqual({ label: 'New' })
		expect(delta.prompt).toContain('docs/examples/Basic.tsx')
		expect(delta.prompt).toContain('theme=dark, dir=rtl, viewport=mobile, grid=on')
		expect(delta.prompt).toContain('Active state: `Pressed`')
		expect(delta.prompt).toContain('```diff')
		expect(delta.prompt).toContain('```css')
		expect(delta.prompt).toContain('button { color: red; }')
	})

	it('decodes optional dev flag, previewOrigin, and devToken on ShellPage', () => {
		const token = 'a'.repeat(48)
		expect(
			decodePage({
				root: '../',
				doc: 'docs-button',
				dataVersion: 'abc123',
				dev: true,
				previewOrigin: 'http://127.0.0.1:54321',
				devToken: token,
			}),
		).toEqual({
			root: '../',
			doc: 'docs-button',
			dataVersion: 'abc123',
			dev: true,
			previewOrigin: 'http://127.0.0.1:54321',
			devToken: token,
		})
		expect(decodePage({ root: '', doc: null, dataVersion: 'abc123', dev: 'yes' })).toBeNull()
		// previewOrigin and devToken are rejected outside dev mode or when malformed
		expect(
			decodePage({
				root: '',
				doc: null,
				dataVersion: 'abc123',
				previewOrigin: 'http://127.0.0.1:54321',
			}),
		).toBeNull()
		expect(decodePage({ root: '', doc: null, dataVersion: 'abc123', devToken: token })).toBeNull()
		expect(
			decodePage({
				root: '',
				doc: null,
				dataVersion: 'abc123',
				dev: true,
				previewOrigin: 'http://127.0.0.1:54321/path',
			}),
		).toBeNull()
		expect(
			decodePage({
				root: '',
				doc: null,
				dataVersion: 'abc123',
				dev: true,
				devToken: 'not-hex',
			}),
		).toBeNull()
	})
})
