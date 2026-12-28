import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig, validateBasePath } from '../src/config.js'
import { createProject } from './helpers.js'

describe('loadConfig', () => {
	it('uses zero-config defaults with built-in renderers', async () => {
		const root = await createProject({})
		const config = await loadConfig({ root })
		expect(config).toMatchObject({
			root,
			configFile: undefined,
			include: ['**/*.glimpse.md'],
			exclude: [],
			outDir: path.join(root, 'glimpse-dist'),
			cacheDir: path.join(root, '.glimpse-cache'),
			basePath: '',
			title: 'Glimpse',
			description: undefined,
			head: '',
			css: [],
		})
		expect(config.renderers.map(r => r.id)).toEqual(['react', 'wc', 'html'])
		expect(config.preview).toBeUndefined()
	})

	it('bundles and loads a TypeScript config with relative imports', async () => {
		const root = await createProject({
			'glimpse.config.ts': [
				"import type { GlimpseConfig } from '@workday/glimpse'",
				"import { title } from './site'",
				'const config: GlimpseConfig = {',
				'	title,',
				"	description: '  Acme components  ',",
				"	include: ['docs/**/*.md'],",
				"	outDir: 'site',",
				"	basePath: '/acme/',",
				"	css: ['./styles/global.css'],",
				"	cssTransform: (css, file) => css.replace('FILE', file),",
				"	preview: './glimpse/preview.tsx',",
				"	theme: { accent: ' #0875e1 ', neutral: 'oklch(0.55  0.04  257)' },",
				"	renderers: [{ id: 'vue', extensions: ['.vue'], module: './renderers/vue.ts' }],",
				'}',
				'export default config',
			].join('\n'),
			'site.ts': "export const title: string = 'Acme'\n",
			'styles/global.css': '',
			'glimpse/preview.tsx': 'export default {}\n',
			'renderers/vue.ts': '',
		})
		const config = await loadConfig({ root, basePath: '/override/' })
		expect(config).toMatchObject({
			configFile: path.join(root, 'glimpse.config.ts'),
			title: 'Acme',
			description: 'Acme components',
			include: ['docs/**/*.md'],
			outDir: path.join(root, 'site'),
			basePath: '/override/',
			css: [path.join(root, 'styles/global.css')],
			preview: path.join(root, 'glimpse/preview.tsx'),
			theme: { accent: '#0875e1', neutral: 'oklch(0.55 0.04 257)' },
		})
		expect(config.cssTransform?.('/* FILE */', 'theme.css')).toBe('/* theme.css */')
		expect(config.renderers.at(-1)).toEqual({
			id: 'vue',
			extensions: ['.vue'],
			module: path.join(root, 'renderers/vue.ts'),
		})
	})

	it.each([
		['unknown options', '{ outdir: "x" }', /unknown option "outdir"/],
		['non-string description', '{ description: 42 }', /"description" must be a non-empty string/],
		['blank description', '{ description: "   " }', /"description" must be a non-empty string/],
		['invalid transform', '{ cssTransform: true }', /"cssTransform" must be a function/],
		['wrong types', '{ include: "docs" }', /"include" must be an array of strings/],
		[
			'bad renderer ids',
			'{ renderers: [{ id: "Vue!", extensions: [".vue"], module: "./v.js" }] }',
			/\.id must match/,
		],
		[
			'bad renderer extensions',
			'{ renderers: [{ id: "vue", extensions: ["vue"], module: "./v.js" }] }',
			/extensions must be/,
		],
		['escaping paths', '{ css: ["../../outside.css"] }', /css escapes the project root/],
		[
			'escaping preview path',
			'{ preview: "../../outside.tsx" }',
			/preview escapes the project root/,
		],
		['empty preview path', '{ preview: "" }', /"preview" must be a non-empty path string/],
		['non-string preview', '{ preview: 42 }', /"preview" must be a non-empty path string/],
		['non-object theme', '{ theme: "#0875e1" }', /"theme" must be an object/],
		['unknown theme key', '{ theme: { primary: "#0875e1" } }', /theme: unknown key "primary"/],
		[
			'translucent hex accent',
			'{ theme: { accent: "#0875e180" } }',
			/theme\.accent must be an opaque CSS color/,
		],
		[
			'alpha oklch neutral',
			'{ theme: { neutral: "oklch(0.5 0.04 250 / 0.5)" } }',
			/theme\.neutral must be an opaque CSS color/,
		],
		[
			'out-of-range oklch accent',
			'{ theme: { accent: "oklch(50 0.2 38)" } }',
			/theme\.accent must be an opaque CSS color/,
		],
		[
			'CSS injection in theme color',
			'{ theme: { accent: "#0875e1;}body{color:red" } }',
			/theme\.accent must be an opaque CSS color/,
		],
	])('rejects %s', async (_name, body, error) => {
		const root = await createProject({ 'glimpse.config.mjs': `export default ${body}\n` })
		await expect(loadConfig({ root })).rejects.toThrow(error)
	})

	it('accepts opaque rgb, hsl, oklab, and empty theme configs', async () => {
		const withColors = await createProject({
			'glimpse.config.mjs':
				"export default { theme: { accent: 'rgb(8, 117, 225)', neutral: 'hsl(215 16% 47%)' } }\n",
		})
		expect((await loadConfig({ root: withColors })).theme).toEqual({
			accent: 'rgb(8, 117, 225)',
			neutral: 'hsl(215 16% 47%)',
		})

		const withOklab = await createProject({
			'glimpse.config.mjs': "export default { theme: { accent: 'oklab(0.6 0.1 -0.1)' } }\n",
		})
		expect((await loadConfig({ root: withOklab })).theme).toEqual({
			accent: 'oklab(0.6 0.1 -0.1)',
		})

		const emptyTheme = await createProject({
			'glimpse.config.mjs': 'export default { theme: {} }\n',
		})
		expect((await loadConfig({ root: emptyTheme })).theme).toBeUndefined()
	})

	it('rejects unsafe or self-destructive output directories', async () => {
		const root = await createProject({})
		await expect(loadConfig({ root, outDir: '.' })).rejects.toThrow(/dedicated directory/)
		await expect(loadConfig({ root, outDir: '../elsewhere' })).rejects.toThrow(
			/escapes the project root/,
		)
		await expect(loadConfig({ root, outDir: '--help' })).rejects.toThrow(/Invalid outDir/)
		await expect(loadConfig({ root, outDir: '.glimpse-cache/x' })).rejects.toThrow(
			/dedicated directory/,
		)
		await expect(loadConfig({ root, configFile: 'missing.ts' })).rejects.toThrow(
			/Config file not found/,
		)
	})

	it('validates base paths for sub-path hosting', () => {
		expect(validateBasePath('./')).toBe('')
		expect(validateBasePath('/acme/')).toBe('/acme/')
		expect(validateBasePath('/')).toBe('')
		expect(validateBasePath('/docs/acme/')).toBe('/docs/acme/')
		expect(validateBasePath('/my%20docs/')).toBe('/my%20docs/')
		for (const bad of [
			'acme/',
			'/acme',
			'/a/../b/',
			'/a"onload="x/',
			'javascript:alert(1)/',
			'https://cdn.test/acme/',
			'//evil.test/acme/',
			'/a/%2e%2e/b/',
			'/a/%2E%2e/',
			'/%2e%2e/',
			'/%FF/',
			'/%00/',
			'/%1f/',
			'/%3f/',
			'/%23/',
			'/a%2fb/',
			'/a\\b/',
			'/a//b/',
			'/./',
		]) {
			expect(() => validateBasePath(bad)).toThrow(/Invalid base path/)
		}
	})

	it('validates and normalizes siteUrl and ogImage options', async () => {
		const relativeImg = await createProject({
			'glimpse.config.mjs':
				"export default { siteUrl: 'https://docs.example.com/ui/', ogImage: '/social.png' }\n",
		})
		const loaded = await loadConfig({ root: relativeImg })
		expect(loaded.siteUrl).toBe('https://docs.example.com/ui')
		expect(loaded.ogImage).toBe('https://docs.example.com/ui/social.png')

		const absoluteImg = await createProject({
			'glimpse.config.mjs': "export default { ogImage: 'https://cdn.example.com/card.png' }\n",
		})
		const loadedAbs = await loadConfig({ root: absoluteImg })
		expect(loadedAbs.siteUrl).toBeUndefined()
		expect(loadedAbs.ogImage).toBe('https://cdn.example.com/card.png')

		for (const [snippet, pattern] of [
			["{ siteUrl: 'ftp://example.com' }", /http\(s\) URL/],
			["{ siteUrl: 'https://user:pass@example.com' }", /credentials/],
			["{ siteUrl: 'https://example.com/?a=1' }", /query, or hash/],
			["{ ogImage: 'social.png' }", /requires "siteUrl"/],
			["{ siteUrl: 'https://example.com', ogImage: '../secret.png' }", /\.\./],
			["{ siteUrl: 'https://example.com', ogImage: 'javascript:alert(1)' }", /http\(s\) URL/],
		] as const) {
			const bad = await createProject({
				'glimpse.config.mjs': `export default ${snippet}\n`,
			})
			await expect(loadConfig({ root: bad })).rejects.toThrow(pattern)
		}
	})
})
