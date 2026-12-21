// @vitest-environment happy-dom
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { build, buildWithProject } from '../src/build.js'
import { compileEphemeralVariant } from '../src/bundle.js'
import { type ResolvedConfig, loadConfig } from '../src/config.js'
import {
	PLAYGROUND_MANIFEST_FILE,
	decodePlaygroundManifest,
	isSafeA11yPath,
	isSafeAssetCssPath,
	isSafeChunkPath,
} from '../src/playground-manifest.js'
import type { Renderer } from '../src/renderers/contract.js'
import { createBridge } from '../src/shell/bridge.js'
import {
	MAX_EPHEMERAL_CSS_BYTES,
	MAX_EPHEMERAL_SOURCE_BYTES,
	createStaticPlaygroundCompiler,
	extractStaticControls,
	rewriteChunkRelativeImports,
	transpileAndRewriteUserSource,
} from '../src/shell/playground-static.js'
import { buildDeltaPrompt, formatUnifiedDiff } from '../src/shell/playground.js'
import {
	SANDBOX_CSP,
	buildSandboxSrcdoc,
	createSandboxFrame,
	stripRemoteFontFaces,
} from '../src/shell/sandbox.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('Expected a value')
	return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRenderer(value: unknown): value is Renderer {
	return (
		isRecord(value) &&
		typeof value['mount'] === 'function' &&
		typeof value['update'] === 'function' &&
		typeof value['unmount'] === 'function'
	)
}

function decodeEntryModule(mod: unknown): { renderer: Renderer; module: Record<string, unknown> } {
	const value = isRecord(mod) ? mod['default'] : undefined
	const renderer = isRecord(value) ? value['renderer'] : undefined
	const exampleModule = isRecord(value) ? value['module'] : undefined
	if (!isRenderer(renderer) || !isRecord(exampleModule)) {
		throw new Error('Expected entry module exporting { renderer, module }')
	}
	return { renderer, module: exampleModule }
}

function reactRendererModule(config: ResolvedConfig): string {
	const found = config.renderers.find(r => r.id === 'react')
	if (!found) throw new Error('Expected built-in react renderer')
	return found.module
}

describe('compileEphemeralVariant', () => {
	it('compiles edited React TSX in memory with real disk imports, CSS, and re-extracted controls', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const file = path.join(root, 'docs/examples/Basic.tsx')

		const edited = `
import './button.css'
export interface Props {
	label?: string
	tone?: 'primary' | 'danger'
}
export default function Basic({ label = 'Edited live', tone = 'primary' }: Props) {
	return <button className={tone}>{label}</button>
}
`
		const result = await compileEphemeralVariant(
			{
				file,
				rendererModule: reactRendererModule(config),
				source: edited,
				css: '.ephemeral-marker { opacity: 0.9; }',
				token: '0123456789abcdef01234567',
			},
			config,
		)
		expect(result.code).toContain('Edited live')
		expect(result.css).toContain('.ephemeral-marker')
		expect(result.controls).toEqual([
			{ name: 'label', type: 'string', default: 'Edited live' },
			{ name: 'tone', type: 'select', options: ['primary', 'danger'], default: 'primary' },
		])
	})

	it('surfaces syntax/compile errors cleanly without mutating disk files', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const file = path.join(root, 'docs/examples/Basic.tsx')

		await expect(
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(config),
					source: 'export default function Broken( { return <div /> }',
					token: 'fedcba9876543210fedcba98',
				},
				config,
			),
		).rejects.toThrow(/parse|syntax|expected|unexpected/i)
	})

	it('rejects imports of JSON/JS/TS files outside the project root', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const file = path.join(root, 'docs/examples/Basic.tsx')
		const outside = await mkdtemp(path.join(os.tmpdir(), 'glimpse-outside-'))
		try {
			const secretPath = path.join(outside, 'secret.json')
			await writeFile(secretPath, JSON.stringify({ secret: 'top-secret-token' }))
			await expect(
				compileEphemeralVariant(
					{
						file,
						rendererModule: reactRendererModule(config),
						source: `import secret from ${JSON.stringify(secretPath)}\nexport default () => <div>{secret.secret}</div>`,
						token: '11223344556677889900aabb',
					},
					config,
				),
			).rejects.toThrow(/resolves outside the project/i)
		} finally {
			await rm(outside, { recursive: true, force: true })
		}
	})

	it('blocks in-root dotfiles and non-code files such as .env and secrets.json', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const file = path.join(root, 'docs/examples/Basic.tsx')
		await writeFile(path.join(root, '.env'), 'API_KEY=super-secret-value\n')
		await writeFile(path.join(root, 'secrets.json'), JSON.stringify({ secret: 'top-secret' }))

		await expect(
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(config),
					source: `import '../../.env'\nexport default () => <button />`,
					token: '223344556677889900aabbcc',
				},
				config,
			),
		).rejects.toThrow(/Import blocked in ephemeral preview/i)

		await expect(
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(config),
					source: `import s from '../../secrets.json'\nexport default () => <div>{s.secret}</div>`,
					token: '3344556677889900aabbccdd',
				},
				config,
			),
		).rejects.toThrow(/Import blocked in ephemeral preview/i)
	})

	it('externalizes dev chunks including .cjs entries, shrinks output dramatically, preserves warm cache, and shares one React + renderer instance', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'node_modules/@emotion/cache/package.json': JSON.stringify({
				name: '@emotion/cache',
				version: '1.0.0',
				main: './index.cjs',
			}),
			'node_modules/@emotion/cache/index.cjs': [
				"function greet(name) { return 'hi ' + name }",
				"greet.tag = 'cjs-named'",
				'module.exports = greet',
			].join('\n'),
			'docs/examples/Basic.tsx': [
				"import './button.css'",
				"import greet, { tag } from '@emotion/cache'",
				"import { useState } from 'react'",
				'export default function Basic({ label = "Press me" }: { label?: string }) {',
				'  const [count, setCount] = useState(0)',
				'  return <button onClick={() => setCount(c => c + 1)}>{greet(label)} [{tag}] {count}</button>',
				'}',
			].join('\n'),
		})
		const baseConfig = await loadConfig({ root })
		const siteDir = path.join(baseConfig.cacheDir, 'dev', 'site')
		const devConfig: ResolvedConfig = { ...baseConfig, outDir: siteDir, basePath: '' }
		const file = path.join(root, 'docs/examples/Basic.tsx')

		const built = await buildWithProject(devConfig, { dev: true })
		expect(built.externals.size).toBeGreaterThan(0)
		const cjsEntryId = path.join(root, 'node_modules/@emotion/cache/index.cjs')
		const cjsExternal = must(built.externals.get(cjsEntryId))
		expect(cjsExternal.format).toBe('cjs')

		// Warm dev cache must preserve the external chunk map even when zero units rebundle.
		const warm = await buildWithProject(devConfig, { dev: true })
		expect(warm.stats.bundled).toBe(0)
		expect(warm.externals).toEqual(built.externals)

		const edited = [
			"import React, { useState } from 'react'",
			"import greet, { tag } from '@emotion/cache'",
			'export default function Basic({ label = "Hooks" }: { label?: string }) {',
			'  const [count, setCount] = useState(0)',
			'  return <button data-react={React.version} onClick={() => setCount(c => c + 1)}>{greet(label)} [{tag}]:{count}</button>',
			'}',
		].join('\n')

		const [inlined, externalized] = await Promise.all([
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(devConfig),
					source: edited,
					token: 'aaaaaaaaaaaaaaaaaaaaaaaa',
				},
				devConfig,
			),
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(devConfig),
					source: edited,
					token: 'bbbbbbbbbbbbbbbbbbbbbbbb',
				},
				devConfig,
				{ externals: built.externals },
			),
		])

		expect(externalized.externals.length).toBeGreaterThanOrEqual(3)
		expect(externalized.externals).toContain(cjsExternal.entry)
		expect(externalized.code).toMatch(/from\s+"\/chunks\/[^"]+\.js"/)
		expect(externalized.code).not.toContain('createRoot')
		expect(Buffer.byteLength(externalized.code, 'utf8')).toBeLessThan(10_000)
		expect(Buffer.byteLength(inlined.code, 'utf8')).toBeGreaterThan(
			Buffer.byteLength(externalized.code, 'utf8') * 20,
		)

		// BasePath-rooted external URLs when basePath is configured.
		const prefixed = await compileEphemeralVariant(
			{
				file,
				rendererModule: reactRendererModule(devConfig),
				source: edited,
				token: 'cccccccccccccccccccccccc',
			},
			{ ...devConfig, basePath: '/docs-base/' },
			{ externals: built.externals },
		)
		expect(prefixed.code).toMatch(/from\s+"\/docs-base\/chunks\/[^"]+\.js"/)

		// Execute the real emitted dev chunks + ephemeral module to verify React hooks,
		// renderer identity, and .cjs default + named exports.
		const builtReactEntry = must(
			built.manifest.examples['docs-button--basic']?.variants['react']?.entry,
		)
		const execFile = path.join(siteDir, '__ephemeral-exec.mjs')
		await writeFile(execFile, externalized.code.replaceAll('"/chunks/', '"./chunks/'))

		const builtDefault = decodeEntryModule(
			await import(pathToFileURL(path.join(siteDir, builtReactEntry)).href),
		)
		const ephemeralDefault = decodeEntryModule(await import(pathToFileURL(execFile).href))

		expect(ephemeralDefault.renderer).toBe(builtDefault.renderer)

		const container = document.createElement('div')
		document.body.append(container)
		try {
			const handle = await ephemeralDefault.renderer.mount(
				container,
				ephemeralDefault.module,
				{ label: 'Hooks' },
				undefined,
			)
			const button = must(container.querySelector('button'))
			expect(button.textContent).toBe('hi Hooks [cjs-named]:0')
			expect(button.getAttribute('data-react')).toBeTruthy()

			button.click()
			await vi.waitFor(() => expect(button.textContent).toBe('hi Hooks [cjs-named]:1'))

			await ephemeralDefault.renderer.update?.(handle, { label: 'Updated' })
			expect(button.textContent).toBe('hi Updated [cjs-named]:1')

			await ephemeralDefault.renderer.unmount(handle)
			expect(container.innerHTML).toBe('')
		} finally {
			container.remove()
		}
	})

	it('preserves tree-shaking for multi-export bare packages in dev builds', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'node_modules/icon-barrel/package.json': JSON.stringify({
				name: 'icon-barrel',
				version: '1.0.0',
				type: 'module',
				sideEffects: false,
				main: './index.js',
			}),
			'node_modules/icon-barrel/index.js': [
				"export { usedIcon } from './used.js'",
				"export { unusedIcon } from './unused.js'",
			].join('\n'),
			'node_modules/icon-barrel/used.js': "export const usedIcon = 'USED_ICON_MARKER'\n",
			'node_modules/icon-barrel/unused.js':
				"export const unusedIcon = 'UNUSED_ICON_SENTINEL_PAYLOAD'\n",
			'docs/examples/Basic.tsx': [
				"import { usedIcon } from 'icon-barrel'",
				'export default function Basic() {',
				'  return <button>{usedIcon}</button>',
				'}',
			].join('\n'),
		})
		const baseConfig = await loadConfig({ root })
		const siteDir = path.join(baseConfig.cacheDir, 'dev', 'site')
		const devConfig: ResolvedConfig = { ...baseConfig, outDir: siteDir, basePath: '' }

		const built = await buildWithProject(devConfig, { dev: true })
		const barrelEntry = path.join(root, 'node_modules/icon-barrel/index.js')
		expect(built.externals.has(barrelEntry)).toBe(false)

		const chunkFiles = (await readdir(path.join(siteDir, 'chunks'))).filter(f => f.endsWith('.js'))
		const chunkContents = await Promise.all(
			chunkFiles.map(f => readFile(path.join(siteDir, 'chunks', f), 'utf8')),
		)
		const combined = chunkContents.join('\n')
		expect(combined).toContain('USED_ICON_MARKER')
		expect(combined).not.toContain('UNUSED_ICON_SENTINEL_PAYLOAD')
	})

	it('guards es star re-exports from cjs, require() calls, and transitive CSS in ephemeral builds', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'node_modules/@emotion/styled/package.json': JSON.stringify({
				name: '@emotion/styled',
				version: '1.0.0',
				type: 'module',
				main: './index.js',
			}),
			'node_modules/@emotion/styled/index.js': "export * from './impl.cjs'\n",
			'node_modules/@emotion/styled/impl.cjs': "exports.styledTag = 'from-star-cjs'\n",
			'node_modules/@emotion/react/package.json': JSON.stringify({
				name: '@emotion/react',
				version: '1.0.0',
				type: 'module',
				main: './index.js',
			}),
			'node_modules/@emotion/react/index.js': "export const themeToken = 'es-theme-token'\n",
			'node_modules/@emotion/css/package.json': JSON.stringify({
				name: '@emotion/css',
				version: '1.0.0',
				type: 'module',
				main: './index.js',
			}),
			'node_modules/@emotion/css/index.js': [
				"import './core.css'",
				"export const coreCssClass = 'core-styled'",
			].join('\n'),
			'node_modules/@emotion/css/core.css': '.transitive-core-css { color: purple; }\n',
			'node_modules/dual-pkg/package.json': JSON.stringify({
				name: 'dual-pkg',
				version: '1.0.0',
				exports: {
					'.': {
						import: './esm.mjs',
						require: './cjs.cjs',
					},
				},
			}),
			'node_modules/dual-pkg/esm.mjs': "export const dualMode = 'from-esm'\n",
			'node_modules/dual-pkg/cjs.cjs': "exports.dualMode = 'from-cjs'\n",
			'node_modules/ui-with-css/package.json': JSON.stringify({
				name: 'ui-with-css',
				version: '1.0.0',
				type: 'module',
				main: './index.js',
			}),
			'node_modules/ui-with-css/index.js': [
				"import './widget.css'",
				"export const widgetClass = 'widget-styled'",
			].join('\n'),
			'node_modules/ui-with-css/widget.css': '.transitive-dep-css { color: teal; }\n',
			'docs/examples/cjs-helper.cjs': [
				"const React = require('react')",
				"const emotion = require('@emotion/react')",
				"const dual = require('dual-pkg')",
				'module.exports = {',
				'  reactVersion: React.version,',
				'  reqTheme: emotion.themeToken,',
				'  reqDual: dual.dualMode,',
				'}',
			].join('\n'),
			'docs/examples/Basic.tsx': [
				"import { styledTag } from '@emotion/styled'",
				"import { themeToken } from '@emotion/react'",
				"import { coreCssClass } from '@emotion/css'",
				"import { dualMode } from 'dual-pkg'",
				"import { widgetClass } from 'ui-with-css'",
				"import helper from './cjs-helper.cjs'",
				'export default function Basic() {',
				'  return <button>{[styledTag, themeToken, coreCssClass, dualMode, widgetClass, helper.reqTheme, helper.reqDual, helper.reactVersion].join("|")}</button>',
				'}',
			].join('\n'),
		})
		const baseConfig = await loadConfig({ root })
		const siteDir = path.join(baseConfig.cacheDir, 'dev', 'site')
		const devConfig: ResolvedConfig = { ...baseConfig, outDir: siteDir, basePath: '' }
		const file = path.join(root, 'docs/examples/Basic.tsx')

		const built = await buildWithProject(devConfig, { dev: true })
		expect(built.externals.has(path.join(root, 'node_modules/@emotion/styled/index.js'))).toBe(
			false,
		)
		expect(built.externals.has(path.join(root, 'node_modules/@emotion/css/index.js'))).toBe(false)
		expect(built.externals.has(path.join(root, 'node_modules/ui-with-css/index.js'))).toBe(false)
		expect(
			built.externals.get(path.join(root, 'node_modules/@emotion/react/index.js'))?.format,
		).toBe('es')

		const compiled = await compileEphemeralVariant(
			{
				file,
				rendererModule: reactRendererModule(devConfig),
				source: await readFile(file, 'utf8'),
				token: '99887766554433221100aabb',
			},
			devConfig,
			{ externals: built.externals },
		)

		expect(compiled.code).not.toMatch(/__require\s*\(\s*["']\/chunks\//)
		expect(compiled.css).toContain('.transitive-core-css')
		expect(compiled.css).toContain('.transitive-dep-css')

		const execFile = path.join(siteDir, '__ephemeral-guards.mjs')
		await writeFile(execFile, compiled.code.replaceAll('"/chunks/', '"./chunks/'))
		const mod = decodeEntryModule(await import(pathToFileURL(execFile).href))

		const container = document.createElement('div')
		document.body.append(container)
		try {
			const handle = await mod.renderer.mount(container, mod.module, {}, undefined)
			const text = must(must(container.querySelector('button')).textContent)
			const parts = text.split('|')
			expect(parts.slice(0, 7)).toEqual([
				'from-star-cjs',
				'es-theme-token',
				'core-styled',
				'from-esm',
				'widget-styled',
				'es-theme-token',
				'from-cjs',
			])
			expect(parts[7]).toBeTruthy()
			await mod.renderer.unmount(handle)
		} finally {
			container.remove()
		}
	})

	it('bundles new local helpers and newly added packages inline while keeping security guards active with externals', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const baseConfig = await loadConfig({ root })
		const siteDir = path.join(baseConfig.cacheDir, 'dev', 'site')
		const devConfig: ResolvedConfig = { ...baseConfig, outDir: siteDir, basePath: '' }
		const file = path.join(root, 'docs/examples/Basic.tsx')

		const built = await buildWithProject(devConfig, { dev: true })

		// Add a new local helper and a previously unused npm package after the dev build.
		await writeProject(root, {
			'docs/examples/helper.ts': 'export const formatTag = (t: string) => `[${t}]`\n',
			'node_modules/brand-new-pkg/package.json': JSON.stringify({
				name: 'brand-new-pkg',
				version: '1.0.0',
				type: 'module',
				main: './index.js',
			}),
			'node_modules/brand-new-pkg/index.js': 'export const badge = "fresh-pkg-badge"\n',
			'.env': 'SECRET_TOKEN=nope\n',
			'secrets.json': '{"secret":"nope"}\n',
		})

		const compiled = await compileEphemeralVariant(
			{
				file,
				rendererModule: reactRendererModule(devConfig),
				source: [
					"import { useState } from 'react'",
					"import { formatTag } from './helper'",
					"import { badge } from 'brand-new-pkg'",
					'export default function Basic() {',
					'  const [v] = useState(badge)',
					'  return <button>{formatTag(v)}</button>',
					'}',
				].join('\n'),
				token: 'dddddddddddddddddddddddd',
			},
			devConfig,
			{ externals: built.externals },
		)
		expect(compiled.code).toContain('fresh-pkg-badge')
		expect(compiled.code).toContain('formatTag')
		expect(compiled.code).toMatch(/from\s+"\/chunks\/[^"]+\.js"/)

		// Security guards remain enforced when externals are enabled.
		const outside = await mkdtemp(path.join(os.tmpdir(), 'glimpse-outside-ext-'))
		try {
			const secretPath = path.join(outside, 'secret.json')
			await writeFile(secretPath, JSON.stringify({ secret: 'top-secret' }))
			await expect(
				compileEphemeralVariant(
					{
						file,
						rendererModule: reactRendererModule(devConfig),
						source: `import s from ${JSON.stringify(secretPath)}\nexport default () => <div>{s.secret}</div>`,
						token: 'eeeeeeeeeeeeeeeeeeeeeeee',
					},
					devConfig,
					{ externals: built.externals },
				),
			).rejects.toThrow(/resolves outside the project/i)
		} finally {
			await rm(outside, { recursive: true, force: true })
		}

		await expect(
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(devConfig),
					source: `import '../../.env'\nexport default () => <button />`,
					token: 'ffffffffffffffffffffffff',
				},
				devConfig,
				{ externals: built.externals },
			),
		).rejects.toThrow(/Import blocked in ephemeral preview/i)

		await expect(
			compileEphemeralVariant(
				{
					file,
					rendererModule: reactRendererModule(devConfig),
					source: `import s from '../../secrets.json'\nexport default () => <div>{s.secret}</div>`,
					token: '1234567890abcdef12345678',
				},
				devConfig,
				{ externals: built.externals },
			),
		).rejects.toThrow(/Import blocked in ephemeral preview/i)
	})
})

describe('formatUnifiedDiff & buildDeltaPrompt', () => {
	it('ignores CRLF-only differences and avoids trailing ghost empty lines', () => {
		expect(formatUnifiedDiff('Basic.tsx', 'a\r\nb\r\n', 'a\nb\n')).toBeNull()
		const diff = formatUnifiedDiff('Basic.tsx', 'line1\nline2\n', 'line1\nline2-edited\n')
		expect(diff).toContain('-line2')
		expect(diff).toContain('+line2-edited')
		expect(diff?.endsWith('\n ')).toBe(false)
	})

	it('expands code fences in buildDeltaPrompt when diff or css contains triple backticks', () => {
		const prompt = buildDeltaPrompt({
			example: {
				id: 'button--basic',
				doc: 'button',
				title: 'Basic',
				height: null,
				primary: 'react',
				states: [],
				variants: [],
			},
			framework: 'react',
			file: 'docs/examples/Basic.tsx',
			originalSource: 'const s = "old"\n',
			editedSource: 'const s = "```code```"\n',
			css: '',
			controls: [],
			props: {},
			env: {
				theme: 'light',
				dir: 'ltr',
				grid: false,
				outlines: false,
				reduceMotion: false,
			},
			viewport: 'fluid',
			state: null,
		})
		expect(prompt.prompt).toContain('````diff')
		expect(prompt.prompt).toContain('\n````')
	})
})

function incrementMap(map: Map<string, number>, key: string): void {
	map.set(key, (map.get(key) ?? 0) + 1)
}

describe('static sandbox playground graph & compiler', () => {
	it('emits glimpse-playground.json in static builds, preserves tree-shaking on sideEffects:false barrels, and survives warm cache', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'node_modules/icon-barrel/package.json': JSON.stringify({
				name: 'icon-barrel',
				version: '1.0.0',
				type: 'module',
				sideEffects: false,
				main: './index.js',
			}),
			'node_modules/icon-barrel/index.js': [
				"export { usedIcon } from './used.js'",
				"export { unusedIcon } from './unused.js'",
			].join('\n'),
			'node_modules/icon-barrel/used.js': "export const usedIcon = 'STATIC_USED_ICON'\n",
			'node_modules/icon-barrel/unused.js': "export const unusedIcon = 'STATIC_UNUSED_SENTINEL'\n",
			'docs/examples/Basic.tsx': [
				"import './button.css'",
				"import icon from './icon.svg'",
				"import { usedIcon } from 'icon-barrel'",
				"import { useState } from 'react'",
				'export default function Basic({ label = "Press me" }: { label?: string }) {',
				'  const [n, setN] = useState(0)',
				'  return <button onClick={() => setN(n + 1)}><img src={icon} alt="" />{label} {usedIcon} {n}</button>',
				'}',
			].join('\n'),
		})
		const config = await loadConfig({ root })
		const built = await build(config)
		const pgRaw = JSON.parse(
			await readFile(path.join(built.outDir, PLAYGROUND_MANIFEST_FILE), 'utf8'),
		) as unknown
		const pg = must(decodePlaygroundManifest(pgRaw))

		expect(isSafeChunkPath(pg.runtime)).toBe(true)
		expect(pg.css.every(isSafeAssetCssPath)).toBe(true)
		expect(isSafeA11yPath(must(pg.a11y))).toBe(true)

		const reactPg = must(pg.variants['docs-button--basic']?.['react'])
		expect(isSafeChunkPath(reactPg.renderer)).toBe(true)
		expect(isSafeAssetCssPath(must(reactPg.css))).toBe(true)
		expect(Object.keys(reactPg.imports)).toEqual(
			expect.arrayContaining(['react', 'react/jsx-runtime', 'icon-barrel', './icon.svg']),
		)
		for (const chunkPath of Object.values(reactPg.imports)) {
			expect(isSafeChunkPath(chunkPath)).toBe(true)
		}

		// Normal example entry chunk MUST NOT import playground shims
		const normalEntryPath = must(
			built.manifest.examples['docs-button--basic']?.variants['react']?.entry,
		)
		const normalEntryCode = await readFile(path.join(built.outDir, normalEntryPath), 'utf8')
		expect(normalEntryCode).not.toContain('pg-shim-')

		// Tree-shaking is preserved across EVERY chunk (normal AND playground shims)
		const chunkFiles = (await readdir(path.join(built.outDir, 'chunks'))).filter(f =>
			f.endsWith('.js'),
		)
		const allChunkCode = (
			await Promise.all(chunkFiles.map(f => readFile(path.join(built.outDir, 'chunks', f), 'utf8')))
		).join('\n')
		expect(allChunkCode).toContain('STATIC_USED_ICON')
		expect(allChunkCode).not.toContain('STATIC_UNUSED_SENTINEL')

		// Warm cached static build preserves identical glimpse-playground.json
		const warm = await build(config)
		expect(warm.stats.bundled).toBe(0)
		const warmPg = JSON.parse(
			await readFile(path.join(warm.outDir, PLAYGROUND_MANIFEST_FILE), 'utf8'),
		) as unknown
		expect(warmPg).toEqual(pgRaw)
	})

	it('transpiles React TSX, Vue TS, WC TS, and HTML; drops CSS side-effects; rejects forbidden imports, dynamic import(), and oversized inputs', () => {
		const allowlist = {
			react: 'chunks/pg-shim-react.js',
			'react/jsx-runtime': 'chunks/pg-shim-jsx.js',
			vue: 'chunks/pg-shim-vue.js',
			'./helper': 'chunks/pg-shim-helper.js',
		}

		// React TSX
		const reactOut = transpileAndRewriteUserSource({
			source: `import './button.css'\nimport { useState } from 'react'\nimport { hi } from './helper'\nexport default function Demo({ label = 'Yo' }: { label?: string }) { const [n] = useState(0); return <button>{hi(label)} {n}</button> }`,
			file: 'docs/examples/Basic.tsx',
			framework: 'react',
			allowlist,
		})
		expect(reactOut.code).not.toContain('./button.css')
		expect(reactOut.code).toContain('@glimpse-chunk/pg-shim-react.js')
		expect(reactOut.code).toContain('@glimpse-chunk/pg-shim-jsx.js')
		expect(reactOut.code).toContain('@glimpse-chunk/pg-shim-helper.js')
		expect(reactOut.requiredChunks).toEqual(
			expect.arrayContaining([
				'chunks/pg-shim-react.js',
				'chunks/pg-shim-jsx.js',
				'chunks/pg-shim-helper.js',
			]),
		)

		// Vue TS
		const vueOut = transpileAndRewriteUserSource({
			source: `import { defineComponent } from 'vue'\nexport default defineComponent({ props: { msg: String as () => string } })`,
			file: 'docs/examples/Basic.vue.ts',
			framework: 'vue',
			allowlist,
		})
		expect(vueOut.code).toContain('@glimpse-chunk/pg-shim-vue.js')
		expect(vueOut.code).not.toContain('as () => string')

		// WC TS
		const wcOut = transpileAndRewriteUserSource({
			source: `export default ({ label = 'WC' }: { label?: string } = {}) => \`<button>\${label}</button>\``,
			file: 'docs/examples/Basic.wc.ts',
			framework: 'wc',
			allowlist,
		})
		expect(wcOut.code).not.toContain('label?: string')
		expect(wcOut.requiredChunks).toEqual([])

		// HTML
		const htmlOut = transpileAndRewriteUserSource({
			source: '<button onclick="alert(1)">Raw HTML</button>',
			file: 'docs/examples/Basic.html',
			framework: 'html',
			allowlist: {},
		})
		expect(htmlOut.code).toBe('export default "<button onclick=\\"alert(1)\\">Raw HTML</button>"\n')

		// Reject unallowlisted, external URLs, traversal, and dynamic import()
		const badSources = [
			`import x from 'evil-pkg'\nexport default () => x`,
			`import x from 'https://evil.test/x.js'\nexport default () => x`,
			`import x from 'http://evil.test/x.js'\nexport default () => x`,
			`import x from '//evil.test/x.js'\nexport default () => x`,
			`import x from 'data:text/javascript,alert(1)'\nexport default () => x`,
			`import x from 'blob:https://evil.test/123'\nexport default () => x`,
			`import x from '../secret.js'\nexport default () => x`,
			`export default () => import('react')`,
		]
		for (const source of badSources) {
			expect(() =>
				transpileAndRewriteUserSource({
					source,
					file: 'docs/examples/Basic.tsx',
					framework: 'react',
					allowlist,
				}),
			).toThrow(/not allowed|not available/i)
		}

		// Oversized source rejected
		expect(() =>
			transpileAndRewriteUserSource({
				source: 'a'.repeat(MAX_EPHEMERAL_SOURCE_BYTES + 1),
				file: 'docs/examples/Basic.tsx',
				framework: 'react',
				allowlist,
			}),
		).toThrow(/exceeds/i)
	})

	it('rewrites relative chunk imports without corrupting string literals, template literals, comments, or regexes', () => {
		const raw = [
			'import { a } from "./dep-a.js";',
			'export { b } from "./dep-b.js";',
			'const lazy = () => import("./dep-c.js");',
			'const lazyTpl = () => import(`./dep-d.js`);',
			"const str = \"import x from './fake-1.js'; import('./fake-2.js')\";",
			'const tpl = `from "./fake-3.js" ${1 + 1} import("./fake-4.js")`;',
			'// import y from "./fake-5.js"',
			'/* export * from "./fake-6.js" */',
			'const re = /from "\\.\\/fake-7\\.js"/;',
		].join('\n')

		const rewritten = rewriteChunkRelativeImports(raw)
		expect(rewritten.deps.toSorted()).toEqual([
			'chunks/dep-a.js',
			'chunks/dep-b.js',
			'chunks/dep-c.js',
			'chunks/dep-d.js',
		])
		expect(rewritten.code).toContain('"@glimpse-chunk/dep-a.js"')
		expect(rewritten.code).toContain('"@glimpse-chunk/dep-b.js"')
		expect(rewritten.code).toContain('import("@glimpse-chunk/dep-c.js")')
		expect(rewritten.code).toContain('import("@glimpse-chunk/dep-d.js")')
		expect(rewritten.code).toContain('./fake-1.js')
		expect(rewritten.code).toContain('./fake-2.js')
		expect(rewritten.code).toContain('./fake-3.js')
		expect(rewritten.code).toContain('./fake-4.js')
		expect(rewritten.code).toContain('./fake-5.js')
		expect(rewritten.code).toContain('./fake-6.js')
		expect(rewritten.code).toContain('fake-7')
	})

	it('compiles static edits against built output, caches chunk fetches, extracts updated defaults, and rejects oversized CSS', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const built = await build(await loadConfig({ root }))
		const fetchCount = new Map<string, number>()

		const compiler = createStaticPlaygroundCompiler({
			fetchManifest: async (): Promise<unknown> =>
				JSON.parse(
					await readFile(path.join(built.outDir, PLAYGROUND_MANIFEST_FILE), 'utf8'),
				) as unknown,
			fetchText: async relPath => {
				incrementMap(fetchCount, relPath)
				return readFile(path.join(built.outDir, relPath), 'utf8')
			},
		})

		const baseControls = [
			{ name: 'label', type: 'string' as const, default: 'Press me' },
			{ name: 'size', type: 'select' as const, options: ['sm', 'md', 'lg'], default: 'md' },
		]

		const first = await compiler.compile({
			exampleId: 'docs-button--basic',
			framework: 'react',
			file: 'docs/examples/Basic.tsx',
			source: `import { useState } from 'react'\nexport default function Basic({ label = 'Sandbox Label', size = 'lg' }) { const [n, setN] = useState(0); return <button className={size} onClick={() => setN(n + 1)}>{label} {n}</button> }`,
			css: '.sandbox-css { color: crimson; }',
			baseControls,
		})
		expect(first.controls).toEqual([
			{ name: 'label', type: 'string', default: 'Sandbox Label' },
			{ name: 'size', type: 'select', options: ['sm', 'md', 'lg'], default: 'lg' },
		])
		expect(first.bundle.ephemeralCss).toBe('.sandbox-css { color: crimson; }')
		expect(Object.keys(first.bundle.chunks).length).toBeGreaterThan(2)

		// Second compile hits in-memory chunk & CSS cache
		const countsAfterFirst = new Map(fetchCount)
		await compiler.compile({
			exampleId: 'docs-button--basic',
			framework: 'react',
			file: 'docs/examples/Basic.tsx',
			source: `export default () => <button>Minimal</button>`,
			css: '',
			baseControls,
		})
		expect(fetchCount).toEqual(countsAfterFirst)

		// No-param component drops stale defaults
		const minimalControls = extractStaticControls(
			'export default () => _jsx("button", { children: "Minimal" })',
			'Basic.tsx',
			'react',
			baseControls,
		)
		expect(minimalControls).toEqual([])

		// Oversized CSS rejected
		await expect(
			compiler.compile({
				exampleId: 'docs-button--basic',
				framework: 'react',
				file: 'docs/examples/Basic.tsx',
				source: `export default () => <button>Hi</button>`,
				css: 'a'.repeat(MAX_EPHEMERAL_CSS_BYTES + 1),
				baseControls,
			}),
		).rejects.toThrow(/exceeds/i)
	})

	it('hardens sandbox iframe attributes, CSP, nonce escaping, and port-isolated bridge', async () => {
		const prepared = createSandboxFrame({
			className: 'specimen-frame',
			title: 'Button preview',
			theme: 'light',
		})
		expect(prepared.iframe.getAttribute('sandbox')).toBe('allow-scripts')
		expect(prepared.iframe.getAttribute('referrerpolicy')).toBe('no-referrer')

		const srcdoc = buildSandboxSrcdoc('</script><!--nonce-->')
		expect(srcdoc).toContain(`content="${SANDBOX_CSP}"`)
		expect(srcdoc).toContain("connect-src 'none'")
		expect(srcdoc).toContain("default-src 'none'")
		expect(srcdoc).not.toContain('</script><!--nonce-->')
		expect(srcdoc).toContain('\\u003c/script\\u003e')
		prepared.abort()
		prepared.port.close()

		// Bridge accepts messages over MessagePort while still rejecting null-origin window messages
		const bridge = createBridge(window)
		const channel = new MessageChannel()
		try {
			const frame = document.createElement('iframe')
			bridge.attachPort(frame, 'button--basic', channel.port1)
			const received: string[] = []
			bridge.listen(frame, msg => received.push(msg.type))

			// Forged null-origin window message MUST be ignored
			window.dispatchEvent(
				new MessageEvent('message', {
					origin: 'null',
					data: {
						type: 'glimpse:ready',
						id: 'button--basic',
						framework: 'react',
						props: {},
						requestId: null,
						agent: false,
					},
				}),
			)
			expect(received).toEqual([])

			// Message over port2 arrives cleanly
			channel.port2.postMessage({
				type: 'glimpse:ready',
				id: 'button--basic',
				framework: 'react',
				props: { label: 'Port' },
				requestId: null,
				agent: false,
			})
			await vi.waitFor(() => {
				expect(received).toEqual(['glimpse:ready'])
				expect(bridge.info(frame)?.props).toEqual({ label: 'Port' })
			})
		} finally {
			channel.port2.close()
			bridge.dispose()
		}
	})

	it('extractStaticControls handles named function/const exports and default identifier exports', () => {
		const base = [{ name: 'label', type: 'string' as const, default: 'Original' }]

		expect(
			extractStaticControls(
				'export const Basic = ({ label = "Named Const", disabled = true } = {}) => label',
				'Basic.tsx',
				'react',
				base,
			),
		).toEqual([
			{ name: 'label', type: 'string', default: 'Named Const' },
			{ name: 'disabled', type: 'boolean', default: true },
		])

		expect(
			extractStaticControls(
				'export function Basic({ label = "Named Fn" } = {}) { return label }',
				'Basic.tsx',
				'react',
				base,
			),
		).toEqual([{ name: 'label', type: 'string', default: 'Named Fn' }])

		expect(
			extractStaticControls(
				'const Basic = ({ label = "Indirect Default" } = {}) => label\nexport default Basic\n',
				'Basic.tsx',
				'react',
				base,
			),
		).toEqual([{ name: 'label', type: 'string', default: 'Indirect Default' }])
	})

	it('strips remote HTTP(S) @font-face rules for sandbox CSP while keeping data:, blob:, local(), and normal CSS intact', () => {
		const input = [
			'@font-face { font-family: "Roboto"; src: url("https://fonts.example.test/Roboto-Regular.ttf") format("truetype"); }',
			'@font-face { font-family: "Legacy"; src: local("Legacy"), url(http://cdn.example.com/legacy.woff2); }',
			'@font-face { font-family: "ProtoRel"; src: url(//cdn.example.com/rel.woff2); }',
			'@font-face { font-family: "DataFont"; src: url("data:font/woff2;base64,AAAA") format("woff2"); }',
			'@font-face { font-family: "BlobFont"; src: url(blob:https://example.com/font-1); }',
			'@font-face { font-family: "LocalOnly"; src: local("Helvetica Neue"); }',
			'@layer base { @font-face { font-family: "LayeredRemote"; src: url("https://cdn.example.com/x.ttf"); } .ck-btn { color: var(--brand); } }',
			'.normal { background: url("https://example.com/ignored-not-font.png"); }',
		].join('\n')

		const cleaned = stripRemoteFontFaces(input)
		expect(cleaned).not.toContain('Roboto-Regular.ttf')
		expect(cleaned).not.toContain('legacy.woff2')
		expect(cleaned).not.toContain('rel.woff2')
		expect(cleaned).not.toContain('LayeredRemote')
		expect(cleaned).toContain('DataFont')
		expect(cleaned).toContain('data:font/woff2;base64,AAAA')
		expect(cleaned).toContain('BlobFont')
		expect(cleaned).toContain('blob:https://example.com/font-1')
		expect(cleaned).toContain('LocalOnly')
		expect(cleaned).toContain('.ck-btn { color: var(--brand); }')
		expect(cleaned).toContain(
			'.normal { background: url("https://example.com/ignored-not-font.png"); }',
		)
		expect(SANDBOX_CSP).toContain('font-src data: blob:')
		expect(SANDBOX_CSP).toContain("connect-src 'none'")
	})
})
