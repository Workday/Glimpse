import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { SHELL_DEV_FILE, SHELL_PLAYGROUND_FILE, build } from '../src/build.js'
import { compileEphemeralVariant, scanImports, wrapConditions } from '../src/bundle.js'
import { FileHasher } from '../src/cache.js'
import { loadConfig } from '../src/config.js'
import { injectDevShellMeta } from '../src/html.js'
import type { Manifest } from '../src/manifest.js'
import { SHELL_DIR, readRegularFile } from '../src/paths.js'
import { PLAYGROUND_MANIFEST_FILE, decodePlaygroundManifest } from '../src/playground-manifest.js'
import { decodeRoutes } from '../src/runtime/canvas.js'
import { isShellData } from '../src/shell/page.js'
import { BUTTON_DOC, BUTTON_PROJECT } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

const ID = 'docs-button--basic'

async function buildProject(root: string, options: { basePath?: string } = {}) {
	return build(await loadConfig({ root, ...options }))
}

const read = (root: string, file: string | null | undefined) =>
	readFile(path.join(root, 'glimpse-dist', must(file)), 'utf8')

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error('expected JSON object')
	return value
}

function asArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error('expected JSON array')
	return value
}

function hasIntegerGraphIndices(unit: unknown): boolean {
	if (!isRecord(unit) || !Array.isArray(unit['graph'])) return false
	return unit['graph'].every(item => typeof item === 'number' && Number.isInteger(item))
}

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('expected a value')
	return value
}

const variantOf = (manifest: Manifest, id: string, fw: string) =>
	must(must(manifest.examples[id]).variants[fw])

const hashes = (manifest: Manifest) => ({
	react: variantOf(manifest, ID, 'react').hash,
	wc: variantOf(manifest, ID, 'wc').hash,
	greeting: variantOf(manifest, 'docs-greeting--greeting', 'react').hash,
})

const doc = (...srcs: string[]) =>
	`# Doc\n\n${srcs.map(src => `\`\`\`glimpse\n${src}\n\`\`\`\n`).join('\n')}`

async function chunksContaining(root: string, text: string): Promise<string[]> {
	const dir = path.join(root, 'glimpse-dist/chunks')
	const names = await readdir(dir)
	const hits = await Promise.all(
		names.map(async name =>
			(await readFile(path.join(dir, name), 'utf8')).includes(text) ? name : '',
		),
	)
	return hits.filter(Boolean)
}

const config = (head: string, css: string[]) => `export default ${JSON.stringify({ head, css })}\n`

function project(example: string, extra: Record<string, string> = {}) {
	return createProject({
		'doc.glimpse.md': doc('src: ./ex/Basic.tsx'),
		'ex/Basic.tsx': `${example}\nexport default () => null\n`,
		...extra,
	})
}

const vueImports = (files: string[]) =>
	'<script>\n' + files.map(file => "import './" + file + "'").join('\n') + '\n</script>'

describe.concurrent('build', () => {
	it('uses the same transformed CSS Module exports in static and ephemeral examples', async () => {
		const source = [
			"import styles, { root, generated } from './Button.module.css'",
			"import other from './other/Button.module.css'",
			"import './plain.css'",
			'export default { styles, root, generated, other: other.root }',
		].join('\n')
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./Basic.wc.ts'),
			'Basic.wc.ts': source,
			'glimpse.config.ts': [
				'export default {',
				"	css: ['./global.css'],",
				'	async cssTransform(css, file) {',
				"		return css.replace('@apply accent;', 'color: teal;')",
				"			.replace('@generate;', '.generated { display: grid }')",
				"			.replace('FILENAME', file.split(/[\\\\/]/).pop())",
				'	},',
				'}',
			].join('\n'),
			'global.css': 'body { @apply accent; }',
			'plain.css': '@import "./theme.css"; .plain { @apply accent; }',
			'theme.css': '.theme { --source: "FILENAME"; }',
			'Button.module.css': [
				'/* .comment {} */ @media (min-width: 1.5em) {',
				'  :global(.theme:is(.light, .dark)) .root:hover {',
				'    @apply accent; animation: fade .5s; content: ".literal";',
				'    &:is(.active, :global(.open)) > .child-item { opacity: .5 }',
				'  }',
				'}',
				'@keyframes fade { 12.5% { opacity: 0 } to { opacity: 1 } }',
				'.default, .café, .sm\\:wide { color: gray }',
				'@generate;',
			].join('\n'),
			'other/Button.module.css': '.root { color: red }',
		})
		const resolved = await loadConfig({ root })
		const { manifest } = await build(resolved)
		const variant = variantOf(manifest, 'doc--basic', 'wc')
		const css = await read(root, variant.css)
		await expect(read(root, manifest.runtime.css)).resolves.toContain('body { color: teal; }')
		expect(css).toContain('.plain { color: teal; }')
		expect(css).toContain('.theme { --source: "theme.css"; }')
		const loadExample = async (file: string) => {
			const mod: unknown = await import(pathToFileURL(file).href)
			const entry = asRecord(asRecord(mod)['default'])
			return asRecord(asRecord(entry['module'])['default'])
		}
		const example = await loadExample(path.join(resolved.outDir, must(variant.entry)))
		const styles = asRecord(example['styles'])
		expect(Object.keys(styles).toSorted()).toEqual([
			'active',
			'café',
			'child-item',
			'default',
			'generated',
			'root',
			'sm:wide',
		])
		expect(styles['root']).toMatch(/^Button_root__[a-f0-9]+$/)
		expect(css).toContain('.' + String(styles['sm:wide']) + ' { color: gray }')
		expect(example['root']).toBe(styles['root'])
		expect(example['generated']).toBe(styles['generated'])
		expect(example['other']).not.toBe(styles['root'])
		expect(css).toContain('.theme:is(.light, .dark) .' + String(styles['root']) + ':hover')
		expect(css).toContain(
			'&:is(.' + String(styles['active']) + ', .open) > .' + String(styles['child-item']),
		)
		expect(css).toContain('.' + String(example['other']) + ' { color: red }')
		expect(css).toContain('.' + String(example['generated']) + ' { display: grid }')
		expect(css).toContain('@media (min-width: 1.5em)')
		expect(css).toContain('color: teal; animation: fade .5s; content: ".literal";')
		expect(css).toContain('@keyframes fade { 12.5% { opacity: 0 } to { opacity: 1 } }')

		const playground = must(
			decodePlaygroundManifest(JSON.parse(await read(root, PLAYGROUND_MANIFEST_FILE))),
		)
		const imports = must(playground.variants['doc--basic']?.['wc']).imports
		const shim = path.join(resolved.outDir, must(imports['./Button.module.css']))
		const exports: unknown = await import(pathToFileURL(shim).href)
		expect(exports).toMatchObject({
			default: styles,
			root: styles['root'],
			generated: styles['generated'],
		})

		const edit = await compileEphemeralVariant(
			{
				file: path.join(root, 'Basic.wc.ts'),
				rendererModule: must(resolved.renderers.find(r => r.id === 'wc')).module,
				source: source.replace('export default {', 'export default { edited: true,'),
				token: '0123456789abcdef01234567',
			},
			resolved,
		)
		const file = path.join(root, 'edited.mjs')
		await writeFile(file, edit.code)
		expect(await loadExample(file)).toEqual({ ...example, edited: true })
		expect(edit.css).toBe(css)
	})

	it('reports the stylesheet when a CSS transform returns invalid output', async () => {
		const root = await project("import './styles.css'", {
			'ex/styles.css': 'body {}',
			'glimpse.config.ts': 'export default { cssTransform: () => null }',
		})
		await expect(buildProject(root)).rejects.toThrow(
			/cssTransform must return a string for styles\.css/,
		)
	})

	it('emits lazy per-variant chunks, CSS assets, pages, and a Tier 1 manifest', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/Basic.tsx': `${must(BUTTON_PROJECT['docs/examples/Basic.tsx'])}\n// <ActionTrigger /> <x-badge />\n`,
			'docs/button.glimpse.md': must(BUTTON_PROJECT['docs/button.glimpse.md']).replace(
				'title: Button',
				'title: Button\ncategory: Calls to action\ntags: [submit, primary]\npackage: ui/button\nstatus: stable',
			),
		})
		const { manifest, stats } = await buildProject(root)

		expect(stats).toMatchObject({
			docs: 1,
			examples: 1,
			variants: 3,
			liveVariants: 2,
			bundled: 3,
			cached: 0,
		})
		expect(manifest.examples[ID]).toMatchObject({
			doc: 'docs-button',
			title: 'Basic',
			src: 'docs/examples/Basic',
			height: '120px',
			primary: 'react',
			states: [{ name: 'Pressed', steps: [{ click: 'Press me' }] }],
		})
		const react = variantOf(manifest, ID, 'react')
		expect(react).toMatchObject({ file: 'docs/examples/Basic.tsx', live: true, renderer: 'react' })
		expect(react.controls.map(c => c.name)).toEqual(['label', 'size', 'disabled'])
		expect(variantOf(manifest, ID, 'wc')).toMatchObject({ live: true, renderer: 'wc', css: null })
		expect(variantOf(manifest, ID, 'vue')).toMatchObject({
			live: false,
			renderer: null,
			entry: null,
			controls: [],
		})
		expect(Object.keys(react.environments)).toEqual([
			'light-ltr',
			'dark-ltr',
			'light-rtl',
			'dark-rtl',
		])
		expect(new Set(Object.values(react.environments)).size).toBe(4)

		const css = await read(root, react.css)
		expect(css).toContain('--accent: rebeccapurple')
		const [, bg] = must(/url\("(bg-[\w-]+\.svg)"\)/.exec(css))
		await expect(read(root, `assets/${bg}`)).resolves.toContain('<svg')

		const chunks = (await readdir(path.join(root, 'glimpse-dist/chunks'))).filter(f =>
			f.endsWith('.js'),
		)
		expect(chunks).toHaveLength(stats.chunks)
		const entry = await read(root, react.entry)
		const reactDomChunks = await chunksContaining(root, 'react-dom')
		expect(reactDomChunks.length).toBeGreaterThan(0)
		const [, icon] = must(
			/new URL\([`"']\.\.\/(assets\/icon-[\w-]+\.svg)[`"'],\s*import\.meta\.url\)/.exec(entry),
		)
		await expect(read(root, icon)).resolves.toContain('<circle')
		await expect(read(root, manifest.runtime.entry)).resolves.toContain('glimpse:ready')

		const page = await read(root, 'docs/docs-button.html')
		const [, version] = must(
			/<script type="module" src="\.\.\/shell\/shell\.js\?v=(\w+)"><\/script>/.exec(page),
		)
		expect(page).toContain(`<link rel="stylesheet" href="../shell/shell.css?v=${version}">`)
		expect(page).toContain(
			'<script type="application/json" id="glimpse-page">{"doc":"docs-button","root":"../","dataVersion":"',
		)
		expect(page).toContain(`data-glimpse-example="${ID}"`)
		expect(page).toContain(`href="../canvas.html?id=${ID}&amp;fw=react">Open example</a>`)
		expect(page).toContain('&lt;button className={size}')
		await expect(read(root, 'shell/shell.js')).resolves.toBe(
			await readFile(path.join(SHELL_DIR, 'shell.js'), 'utf8'),
		)
		await expect(read(root, 'shell/shell.css')).resolves.toBe(
			await readFile(path.join(SHELL_DIR, 'shell.css'), 'utf8'),
		)
		const index = await read(root, 'index.html')
		expect(index).toContain('"doc":null,"root":""')
		expect(index).toContain('<div class="app" data-nav="open" data-drawer="closed"')
		expect(index).toMatch(
			/<a class="nav-row nav-doc"[^>]* data-path="button" href="docs\/docs-button\.html">/,
		)
		expect(index).toContain('<a class="card" href="docs/docs-button.html"')
		expect(index).toMatch(/<link rel="modulepreload" href="shell\/shell-[\w-]+\.js">/)
		expect(index).toContain('window.__glimpseData=[u,fetch(u)')
		expect(page).toContain('<div class="app" data-nav="open" data-drawer="closed"')
		expect(page).toContain('<article class="glimpse-doc prose" id="glimpse-doc">')
		expect(page).not.toContain('doc-wayfinder')
		expect(page.match(/class="doc-toc"/g)).toHaveLength(1)
		expect(page).toMatch(
			/<div class="doc-aside"><nav class="doc-toc" aria-label="On this page">.*?<\/nav><aside class="agent-rail"/s,
		)
		expect(page).toContain(`data-example="${ID}" data-agent`)
		expect(page).toMatch(
			/<link rel="modulepreload" href="\.\.\/shell\/shell-[\w-]+\.js"(?: fetchpriority="low")?>/,
		)
		expect(page).toContain(
			`<link rel="modulepreload" fetchpriority="high" href="../${manifest.runtime.entry}">`,
		)
		expect(page).toContain(
			`<link rel="modulepreload" fetchpriority="high" href="../${react.entry}">`,
		)
		expect(page).toContain(`src="../canvas.html#id=${ID}&amp;fw=react"`)
		await expect(read(root, '.nojekyll')).resolves.toBe('')

		const data: unknown = JSON.parse(await read(root, 'glimpse-data.json'))
		expect(data).toMatchObject({
			schema: 1,
			docs: [
				{
					id: 'docs-button',
					title: 'Button',
					page: 'docs/docs-button.html',
					category: 'Calls to action',
					tags: ['submit', 'primary'],
					package: 'ui/button',
					meta: [
						['package', 'ui/button'],
						['status', 'stable'],
					],
					file: 'docs/button.glimpse.md',
					examples: [ID],
				},
			],
			examples: {
				[ID]: {
					title: 'Basic',
					height: '120px',
					primary: 'react',
					states: [{ name: 'Pressed', steps: [{ click: 'Press me' }] }],
					variants: [
						{
							framework: 'react',
							live: true,
							controls: [
								{ name: 'label', type: 'string', default: 'Press me' },
								{ name: 'size', type: 'select', default: 'md', options: ['sm', 'md', 'lg'] },
								{ name: 'disabled', type: 'boolean', default: false },
							],
						},
						{ framework: 'wc', live: true },
						{
							framework: 'vue',
							live: false,
						},
					],
				},
			},
		})
		const examplesObj = asRecord(asRecord(data)['examples'])
		expect(asRecord(examplesObj[ID])['components']).toEqual(['ActionTrigger', 'x-badge'])
		for (const variant of asArray(asRecord(examplesObj[ID])['variants'])) {
			expect(variant).not.toHaveProperty('source')
			expect(variant).not.toHaveProperty('relatedFiles')
		}
		const docSources: unknown = JSON.parse(await read(root, 'sources/docs-button.json'))
		expect(docSources).toEqual({
			[ID]: {
				react: {
					source: `${must(BUTTON_PROJECT['docs/examples/Basic.tsx'])}\n// <ActionTrigger /> <x-badge />\n`,
					relatedFiles: ['docs/examples/button.css', 'docs/examples/tokens.css'].map(file => ({
						path: file,
						source: BUTTON_PROJECT[file],
					})),
				},
				wc: must(BUTTON_PROJECT['docs/examples/Basic.wc.ts']),
				vue: '<template><button>{{ label }}</button></template>\n',
			},
		})
		const canvas = await read(root, 'canvas.html')
		expect(canvas).toContain(`<script type="module" src="${manifest.runtime.entry}"></script>`)
		expect(canvas).toContain('"props":{"label":"Press me","size":"md","disabled":false}')
		expect(canvas).toContain("m.rel='modulepreload'")
		expect(canvas.indexOf('id="glimpse-routes"')).toBeLessThan(
			canvas.indexOf("m.rel='modulepreload'"),
		)
		expect(canvas).not.toContain('glimpse-shell-origin')
		expect(page).not.toContain('previewOrigin')
		expect(page).not.toContain('devToken')
		expect(index).not.toContain('previewOrigin')
		expect(index).not.toContain('devToken')
	})

	it('resolves transitive relative imports, re-exports and CSS once per variant across cycles', async () => {
		const files = {
			'ex/Basic.tsx': "import { Chart } from './Chart'\nexport default () => <Chart/>",
			'ex/Chart.tsx':
				"import '../chart.css'\nimport { label } from '../data'\nexport const Chart = () => <div>{label}</div>",
			'chart.css': "@import url('./theme.css');",
			'data/index.ts': "export { label } from './values.js'",
			'theme.css': ':root { --theme: forestgreen; }',
			'data/values.ts': "import '../ex/Basic'\nimport '../chart.css'\nexport const label = 'Team'",
		}
		const root = await createProject({ 'doc.glimpse.md': doc('src: ./ex/Basic.tsx'), ...files })
		await buildProject(root)
		expect(JSON.parse(await read(root, 'sources/doc.json'))).toEqual({
			'doc--basic': {
				react: {
					source: files['ex/Basic.tsx'],
					relatedFiles: Object.entries(files)
						.slice(1)
						.map(([file, source]) => ({ path: file, source })),
				},
			},
		})
	})

	it('keeps non-project, hidden, secret and symlinked files out of source-only variants', async () => {
		const outside = await createProject({ 'outside.ts': 'export const unsafe = true' })
		const source = [
			'<script setup lang="ts">',
			"import '../../" + path.basename(outside) + "/outside.ts'",
			"import './link.ts'",
			"import './alias/inside.ts'",
			"import '../node_modules/pkg/lib.ts'",
			"import './.config/inside.ts'",
			"import './.hidden.ts'",
			"import './credentials.ts'",
			"import './service.secret.ts'",
			"// import './comment.ts'",
			'const sample = "import \'./comment.ts\'"',
			"import Child from './Child.vue'",
			'</script>',
			'<style src="../base.css"></style>',
		].join('\n')
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.vue'),
			'ex/Basic.vue': source,
			'ex/Child.vue': '<template>Child</template>',
			'base.css': 'body {}',
			'ex/.config/inside.ts': 'unsafe',
			'ex/.hidden.ts': 'unsafe',
			'ex/credentials.ts': 'unsafe',
			'ex/service.secret.ts': 'unsafe',
			'ex/comment.ts': 'unsafe',
			'node_modules/pkg/lib.ts': 'unsafe',
		})
		await symlink(path.join(outside, 'outside.ts'), path.join(root, 'ex/link.ts'))
		await symlink(path.join(root, 'ex/.config'), path.join(root, 'ex/alias'))
		await buildProject(root)
		expect(JSON.parse(await read(root, 'sources/doc.json'))).toEqual({
			'doc--basic': {
				vue: {
					source,
					relatedFiles: [
						{ path: 'ex/Child.vue', source: '<template>Child</template>' },
						{ path: 'base.css', source: 'body {}' },
					],
				},
			},
		})
		await expect(read(root, 'docs/doc.md')).resolves.not.toContain('unsafe')
	})

	it('bounds depth, file count and UTF-8 bytes independently for each example', async () => {
		const many = Array.from({ length: 17 }, (_, i) => 'item' + i + '.ts')
		const chain = Array.from({ length: 5 }, (_, i) => 'level' + i + '.ts')
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./Wide.vue', 'src: ./Deep.vue', 'src: ./Large.vue'),
			'Wide.vue': vueImports(many),
			'Deep.vue': vueImports(['level0.ts']),
			'Large.vue': vueImports(['one.css', 'two.css', 'small.css']),
			...Object.fromEntries(many.map(file => [file, 'export {}'])),
			...Object.fromEntries(chain.map((file, i) => [file, "import './level" + (i + 1) + ".ts'"])),
			'one.css': 'é'.repeat(40 * 1024),
			'two.css': 'é'.repeat(30 * 1024),
			'small.css': 'body {}',
		})
		await buildProject(root)
		const sources = asRecord(JSON.parse(await read(root, 'sources/doc.json')))
		const paths = (id: string) =>
			asArray(asRecord(asRecord(sources[id])['vue'])['relatedFiles']).map(
				file => asRecord(file)['path'],
			)
		expect(paths('doc--wide')).toEqual(many.slice(0, 16))
		expect(paths('doc--deep')).toEqual(chain.slice(0, 4))
		expect(paths('doc--large')).toEqual(['one.css', 'small.css'])
	})

	it('applies basePath, global CSS, and head to the canvas route', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'global.css': 'body { font-family: serif; }\n',
			'glimpse.config.mjs':
				"export default { css: ['./global.css'], head: '<meta name=\"x-test\" content=\"1\">', title: 'Acme' }\n",
		})
		const { manifest } = await buildProject(root, { basePath: '/acme/' })
		expect(manifest.basePath).toBe('/acme/')
		await expect(read(root, manifest.runtime.css)).resolves.toContain('font-family: serif')
		const canvas = await read(root, 'canvas.html')
		expect(canvas).toContain(`<link rel="stylesheet" href="/acme/${manifest.runtime.css}">`)
		expect(canvas).toContain('<meta name="x-test" content="1">')
		expect(canvas).toContain(`"entry":"/acme/${variantOf(manifest, ID, 'react').entry}"`)
		const page = await read(root, 'docs/docs-button.html')
		expect(page).toContain(`href="/acme/canvas.html?id=${ID}&amp;fw=react"`)
		expect(page).toContain('<script type="module" src="/acme/shell/shell.js?v=')
		expect(page).toContain('"root":"/acme/"')
	})

	it('escapes doc content and route JSON so docs cannot inject markup', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/evil.glimpse.md':
				'---\ntitle: "</title><script>alert(1)</script>"\n---\n<script>alert(2)</script>\n\n```glimpse\nsrc: ./examples/Basic\ntitle: "</script><script>alert(3)</script>"\n```\n',
		})
		await buildProject(root)
		const page = await read(root, 'docs/docs-evil.html')
		const canvas = await read(root, 'canvas.html')
		expect(page).not.toMatch(/<script>alert/)
		expect(canvas).not.toMatch(/<script>alert/)
		expect(canvas.match(/<script/g)).toHaveLength(3)
	})

	it('refuses to replace an outDir it did not create and leaves it intact', async () => {
		const root = await createProject({ ...BUTTON_PROJECT, 'site/keep.txt': 'precious' })
		await expect(build(await loadConfig({ root, outDir: 'site' }))).rejects.toThrow(
			/Refusing to overwrite/,
		)
		await expect(readFile(path.join(root, 'site/keep.txt'), 'utf8')).resolves.toBe('precious')

		const decoyDirRoot = await createProject({
			...BUTTON_PROJECT,
			'site/glimpse-manifest.json/nested.txt': 'decoy',
		})
		await expect(build(await loadConfig({ root: decoyDirRoot, outDir: 'site' }))).rejects.toThrow(
			/Refusing to overwrite/,
		)
		await expect(
			readFile(path.join(decoyDirRoot, 'site/glimpse-manifest.json/nested.txt'), 'utf8'),
		).resolves.toBe('decoy')
	})

	it('stages in a unique sibling dir and never deletes look-alike paths', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse-dist.staging/keep.txt': 'mine',
			'site/keep.txt': 'precious',
		})
		await buildProject(root)
		await expect(readFile(path.join(root, 'glimpse-dist.staging/keep.txt'), 'utf8')).resolves.toBe(
			'mine',
		)
		await expect(build(await loadConfig({ root, outDir: 'site' }))).rejects.toThrow(
			/Refusing to overwrite/,
		)
		expect((await readdir(root)).filter(n => n.startsWith('.glimpse-staging-'))).toEqual([])
	})

	it.skipIf(process.platform === 'win32')(
		'leaves outDir traversable by other users (0755)',
		async () => {
			const root = await createProject(BUTTON_PROJECT)
			const { outDir } = await buildProject(root)
			expect((await stat(outDir)).mode & 0o777).toBe(0o755)
		},
	)

	it('reports doc errors with the file name', async () => {
		const root = await createProject({ 'a.glimpse.md': '```glimpse\nsrc: ./missing/Thing\n```\n' })
		await expect(buildProject(root)).rejects.toThrow(
			/^a\.glimpse\.md: No example files found for src missing\/Thing$/,
		)
	})

	it('gives Foo/Bar.tsx and Foo-Bar.tsx distinct entry chunks', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Foo/Bar.tsx', 'src: ./ex/Foo-Bar.tsx'),
			'ex/Foo/Bar.tsx': "export default () => 'nested-marker'\n",
			'ex/Foo-Bar.tsx': "export default () => 'flat-marker'\n",
		})
		const { manifest } = await buildProject(root)
		const nested = variantOf(manifest, 'doc--bar', 'react').entry
		const flat = variantOf(manifest, 'doc--foo-bar', 'react').entry
		expect(nested).not.toBe(flat)
		await expect(read(root, nested)).resolves.toContain('nested-marker')
		await expect(read(root, flat)).resolves.toContain('flat-marker')
	})

	it('allocates unique example ids for "Basic", "Basic 2", "Basic"', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc(
				'src: ./ex/A.wc.ts\ntitle: Basic',
				'src: ./ex/A.wc.ts\ntitle: Basic 2',
				'src: ./ex/A.wc.ts\ntitle: Basic',
			),
			'ex/A.wc.ts': "export default () => 'a'\n",
		})
		const { manifest } = await buildProject(root)
		expect(Object.entries(manifest.examples).map(([id, e]) => [id, e.title])).toEqual([
			['doc--basic', 'Basic'],
			['doc--basic-2', 'Basic 2'],
			['doc--basic-3', 'Basic'],
		])
	})

	it('drops a non-ASCII prop instead of breaking every canvas route', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/cafe.glimpse.md': doc('src: ./examples/Cafe.tsx'),
			'docs/examples/Cafe.tsx':
				"export default function Cafe({ café = 'tea', label = 'x' }) {\n\treturn <p>{label}{café}</p>\n}\n",
		})
		const { manifest } = await buildProject(root)
		expect(variantOf(manifest, 'docs-cafe--cafe', 'react').controls.map(c => c.name)).toEqual([
			'label',
		])
		const html = await read(root, 'canvas.html')
		const [, json] = must(/id="glimpse-routes">(.*?)<\/script>/.exec(html))
		const routes = decodeRoutes(JSON.parse(must(json)))
		expect(must(must(routes['docs-cafe--cafe']).variants['react']).props).toEqual({ label: 'x' })
		expect(Object.keys(routes)).toEqual(['docs-button--basic', 'docs-cafe--cafe'])
	})

	it('passes workspace-linked modules outside the root through to their loader', async () => {
		const sibling = await createProject({
			'package.json': '{ "name": "sib", "version": "1.0.0" }\n',
			'Widget.vue': '<template>sibling</template>\n',
		})
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts': "import widget from 'sib/Widget.vue'\nexport default () => widget\n",
			'glimpse.config.mjs':
				"export default { plugins: [{ name: 'vue-stub', load(id) { return id.endsWith('.vue') ? \"export default 'vue-loaded'\" : null } }] }\n",
		})
		await mkdir(path.join(root, 'node_modules'))
		await symlink(sibling, path.join(root, 'node_modules/sib'))
		await buildProject(root)
		expect(await chunksContaining(root, 'vue-loaded')).toHaveLength(1)
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 0 })
	})

	it('lets user `order: "pre"` loaders own CSS files', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts': "import css from './s.css'\nexport default () => css\n",
			'ex/s.css': '.a { color: red; }\n',
			'glimpse.config.mjs':
				"export default { plugins: [{ name: 'css-pre', load: { order: 'pre', handler(id) { return id.endsWith('.css') ? { code: \"export default 'css-pre-loaded'\", moduleType: 'js' } : null } } }] }\n",
		})
		const { manifest } = await buildProject(root)
		await expect(read(root, variantOf(manifest, 'doc--basic', 'wc').entry)).resolves.toContain(
			'css-pre-loaded',
		)
	})

	it('renders glimpse-spec fences in built doc HTML and updates on rebuild', async () => {
		const root = await createProject({
			'spec/widget.spec.ts': [
				"describe('Widget', () => {",
				"	it('renders the label', () => {})",
				"	it.todo('supports keyboard focus')",
				'})',
			].join('\n'),
			'docs/widget.glimpse.md': [
				'# Widget',
				'',
				'## Specifications',
				'',
				'```glimpse-spec',
				'from: ../spec/widget.spec.ts',
				'title: Widget Specs',
				'```',
				'',
			].join('\n'),
		})

		await buildProject(root)
		const firstHtml = await read(root, 'docs/docs-widget.html')
		expect(firstHtml).toContain('<section class="glimpse-spec" aria-label="Widget Specs">')
		expect(firstHtml).toContain('2 specs')
		expect(firstHtml).toContain('renders the label')
		expect(firstHtml).toContain('supports keyboard focus')

		await writeProject(root, {
			'spec/widget.spec.ts': [
				"describe('Widget', () => {",
				"	it('renders the label', () => {})",
				"	it('handles disabled state', () => {})",
				"	it.todo('supports keyboard focus')",
				'})',
			].join('\n'),
		})
		await buildProject(root)
		const updatedHtml = await read(root, 'docs/docs-widget.html')
		expect(updatedHtml).toContain('3 specs')
		expect(updatedHtml).toContain('handles disabled state')
		const updatedMd = await read(root, 'docs/docs-widget.md')
		expect(updatedMd).toContain('- handles disabled state')
	})
})

describe.concurrent('incremental build cache', () => {
	it('reuses unchanged units and rebundles only what a change touches', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/shared.ts': "export const greeting = 'Hello'\n",
			'docs/examples/Greeting.tsx':
				"import { greeting } from './shared'\nexport default () => <p>{greeting}</p>\n",
			'docs/greeting.glimpse.md': '# Greeting\n\n```glimpse\nsrc: ./examples/Greeting\n```\n',
		})
		const first = await buildProject(root)
		const before = hashes(first.manifest)

		const warm = await buildProject(root)
		expect(warm.stats).toMatchObject({ bundled: 0, cached: 4 })
		expect(warm.manifest).toEqual(first.manifest)

		await writeProject(root, { 'docs/examples/tokens.css': ':root { --accent: tomato; }\n' })
		const cssEdit = await buildProject(root)
		expect(cssEdit.stats).toMatchObject({ bundled: 2, cached: 2 })
		const afterCss = hashes(cssEdit.manifest)
		expect(afterCss.react).not.toBe(before.react)
		expect([afterCss.wc, afterCss.greeting]).toEqual([before.wc, before.greeting])
		await expect(read(root, variantOf(cssEdit.manifest, ID, 'react').css)).resolves.toContain(
			'tomato',
		)

		await writeProject(root, { 'docs/examples/shared.ts': "export const greeting = 'Hi'\n" })
		const sharedEdit = await buildProject(root)
		expect(sharedEdit.stats).toMatchObject({ bundled: 2, cached: 2 })
		expect(hashes(sharedEdit.manifest).greeting).not.toBe(before.greeting)
		expect(hashes(sharedEdit.manifest).wc).toBe(before.wc)

		await writeProject(root, {
			'docs/button.glimpse.md': BUTTON_DOC.replace('click: "Press me"', 'press: Enter'),
		})
		const fenceEdit = await buildProject(root)
		expect(fenceEdit.stats).toMatchObject({ bundled: 0, cached: 4 })
		const after = hashes(fenceEdit.manifest)
		expect(after.wc).not.toBe(before.wc)
		expect(after.greeting).toBe(hashes(sharedEdit.manifest).greeting)

		await writeProject(root, {
			'docs/button.glimpse.md': BUTTON_DOC.replace('states:', 'links: simulate\nstates:'),
		})
		const simulated = await buildProject(root)
		expect(simulated.stats).toMatchObject({ bundled: 0, cached: 4 })
		expect(hashes(simulated.manifest).wc).not.toBe(before.wc)
		expect(hashes(simulated.manifest).greeting).toBe(after.greeting)
	})

	it('rebuilds deterministically when cache files or the index are lost', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const { manifest } = await buildProject(root)
		await rm(
			path.join(root, '.glimpse-cache/build/files', must(variantOf(manifest, ID, 'react').entry)),
		)
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 1, cached: 2 })
		await writeFile(
			path.join(root, '.glimpse-cache/build/index.json'),
			'{"version":1,"key":"stale","units":{}}',
		)
		const cold = await buildProject(root)
		expect(cold.stats).toMatchObject({ bundled: 3, cached: 0 })
		expect(cold.manifest).toEqual(manifest)
	})

	it('keeps a module shared by examples on one chunk after an incremental edit', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/A.wc.ts', 'src: ./ex/B.wc.ts', 'src: ./ex/C.wc.ts'),
			'ex/shared.ts': "export const marker = 'glimpse-shared-marker'\n",
			'ex/A.wc.ts': "import { marker } from './shared'\nexport default () => `${marker} A v1`\n",
			'ex/B.wc.ts': "import { marker } from './shared'\nexport default () => `${marker} B`\n",
			'ex/C.wc.ts': "export default () => 'C'\n",
		})
		await buildProject(root)
		expect(await chunksContaining(root, 'glimpse-shared-marker')).toHaveLength(1)
		await writeProject(root, {
			'ex/A.wc.ts': "import { marker } from './shared'\nexport default () => `${marker} A v2`\n",
		})
		const { stats } = await buildProject(root)
		expect(stats).toMatchObject({ bundled: 2, cached: 2 })
		expect(await chunksContaining(root, 'glimpse-shared-marker')).toHaveLength(1)
		expect(await chunksContaining(root, 'A v2')).toHaveLength(1)
	})

	it('rebuilds examples sharing a user plugin virtual module together', async () => {
		const plugin = [
			"export default { plugins: [{ name: 'virtual-counter',",
			"\tresolveId(id) { return id === 'virtual:counter' ? '\\0virtual:counter' : null },",
			"\tload(id) { return id === '\\0virtual:counter' ? \"export const marker = 'virtual-shared-marker'\" : null },",
			'}] }',
		].join('\n')
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/A.wc.ts', 'src: ./ex/B.wc.ts', 'src: ./ex/C.wc.ts'),
			'ex/A.wc.ts':
				"import { marker } from 'virtual:counter'\nexport default () => `${marker} A v1`\n",
			'ex/B.wc.ts':
				"import { marker } from 'virtual:counter'\nexport default () => `${marker} B`\n",
			'ex/C.wc.ts': "export default () => 'C'\n",
			'glimpse.config.mjs': plugin,
		})
		await buildProject(root)
		await writeProject(root, {
			'ex/A.wc.ts':
				"import { marker } from 'virtual:counter'\nexport default () => `${marker} A v2`\n",
		})
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 2, cached: 2 })
		expect(await chunksContaining(root, 'virtual-shared-marker')).toHaveLength(1)
	})

	it('includes user virtual modules named \\0glimpse:… in the shared rebuild closure', async () => {
		const plugin = [
			"export default { plugins: [{ name: 'glimpse-named-counter',",
			"\tresolveId(id) { return id === 'glimpse:counter' ? '\\0glimpse:counter' : null },",
			"\tload(id) { return id === '\\0glimpse:counter' ? \"export const marker = 'glimpse-named-marker'\" : null },",
			'}] }',
		].join('\n')
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/A.wc.ts', 'src: ./ex/B.wc.ts', 'src: ./ex/C.wc.ts'),
			'ex/A.wc.ts':
				"import { marker } from 'glimpse:counter'\nexport default () => `${marker} A v1`\n",
			'ex/B.wc.ts':
				"import { marker } from 'glimpse:counter'\nexport default () => `${marker} B`\n",
			'ex/C.wc.ts': "export default () => 'C'\n",
			'glimpse.config.mjs': plugin,
		})
		await buildProject(root)
		await writeProject(root, {
			'ex/A.wc.ts':
				"import { marker } from 'glimpse:counter'\nexport default () => `${marker} A v2`\n",
		})
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 2, cached: 2 })
		expect(await chunksContaining(root, 'glimpse-named-marker')).toHaveLength(1)
	})

	it('changes Tier 1 hashes when the canvas head or global CSS order changes', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'a.css': 'a { color: red }\n',
			'b.css': 'a { color: blue }\n',
			'glimpse.config.mjs': config('<link rel="stylesheet" href="https://f.test/1">', [
				'./a.css',
				'./b.css',
			]),
		})
		const first = variantOf((await buildProject(root)).manifest, ID, 'react')
		await writeProject(root, {
			'glimpse.config.mjs': config('<link rel="stylesheet" href="https://f.test/2">', [
				'./a.css',
				'./b.css',
			]),
		})
		const headChanged = variantOf((await buildProject(root)).manifest, ID, 'react')
		expect(headChanged.hash).not.toBe(first.hash)
		expect(headChanged.environments['light-ltr']).not.toBe(first.environments['light-ltr'])
		await writeProject(root, {
			'glimpse.config.mjs': config('<link rel="stylesheet" href="https://f.test/2">', [
				'./b.css',
				'./a.css',
			]),
		})
		expect(variantOf((await buildProject(root)).manifest, ID, 'react').hash).not.toBe(
			headChanged.hash,
		)
	})

	it('bundles preview wrapper, invalidates Tier 1 hashes on transitive edits, and preserves incremental cache', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { preview: './glimpse/preview.tsx' }\n",
			'glimpse/theme.ts': "export const themeMarker = 'theme-v1'\n",
			'glimpse/preview.css': '.preview-shell { padding: 8px; }\n',
			'glimpse/preview.tsx': [
				"import './preview.css'",
				"import { themeMarker } from './theme'",
				'export default function Preview({ children }: { children: unknown }) {',
				'\treturn <div data-theme-marker={themeMarker}>{children}</div>',
				'}',
			].join('\n'),
		})

		const first = await buildProject(root)
		const firstReact = variantOf(first.manifest, ID, 'react')
		const runtimeEntry = await read(root, first.manifest.runtime.entry)
		expect(runtimeEntry).toContain('theme-v1')
		const runtimeCss = await read(root, must(first.manifest.runtime.css))
		expect(runtimeCss).toContain('.preview-shell')

		const warm = await buildProject(root)
		expect(warm.stats).toMatchObject({ bundled: 0, cached: 3 })
		expect(variantOf(warm.manifest, ID, 'react').hash).toBe(firstReact.hash)

		await writeProject(root, { 'glimpse/theme.ts': "export const themeMarker = 'theme-v2'\n" })
		const edited = await buildProject(root)
		// preview.tsx shares react/jsx-runtime with the React example, so runtime + React rebundle while WC stays cached.
		expect(edited.stats).toMatchObject({ bundled: 2, cached: 1 })
		const editedReact = variantOf(edited.manifest, ID, 'react')
		expect(editedReact.hash).not.toBe(firstReact.hash)
		expect(editedReact.environments['light-ltr']).not.toBe(firstReact.environments['light-ltr'])
		await expect(read(root, edited.manifest.runtime.entry)).resolves.toContain('theme-v2')
	})

	it('invalidates the cache when a module imported by the config changes', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "import { title } from './config/site.mjs'\nexport default { title }\n",
			'config/site.mjs': "export const title = 'A'\n",
		})
		await buildProject(root)
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 0, cached: 3 })
		await writeProject(root, { 'config/site.mjs': "export const title = 'B'\n" })
		expect((await buildProject(root)).stats).toMatchObject({ bundled: 3, cached: 0 })
	})

	it('never caches a bundle under a file hash newer than what was compiled', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts': "export default () => 'race-v1'\n",
			'glimpse.config.mjs': [
				"import { writeFileSync } from 'node:fs'",
				'export default { plugins: [{ name: "edit-during-build", transform(code, id) {',
				"\tif (id.endsWith('Basic.wc.ts') && code.includes('race-v1')) writeFileSync(id, code.replace('race-v1', 'race-v2'))",
				'} }] }',
			].join('\n'),
		})
		const first = await buildProject(root)
		await expect(
			read(root, variantOf(first.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('race-v1')
		const second = await buildProject(root)
		expect(second.stats.bundled).toBeGreaterThanOrEqual(1)
		await expect(
			read(root, variantOf(second.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('race-v2')
	})

	it('never caches newer bytes than a custom plugin loader compiled', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts': "export default () => 'load-v1'\n",
			'glimpse.config.mjs': [
				"import { readFileSync, writeFileSync } from 'node:fs'",
				"export default { plugins: [{ name: 'custom-loader', load(id) {",
				"\tif (!id.endsWith('Basic.wc.ts')) return null",
				"\tconst code = readFileSync(id, 'utf8')",
				"\tif (code.includes('load-v1')) writeFileSync(id, code.replace('load-v1', 'load-v2'))",
				'\treturn code',
				'} }] }',
			].join('\n'),
		})
		const first = await buildProject(root)
		await expect(
			read(root, variantOf(first.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('load-v1')
		const second = await buildProject(root)
		expect(second.stats.bundled).toBeGreaterThanOrEqual(1)
		await expect(
			read(root, variantOf(second.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('load-v2')
	})

	it('hashes before user `order: "pre"` loaders compile a file that then changes', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts': "export default () => 'pre-v1'\n",
			'glimpse.config.mjs': [
				"import { readFileSync, writeFileSync } from 'node:fs'",
				"export default { plugins: [{ name: 'pre-loader', load: { order: 'pre', handler(id) {",
				"\tif (!id.endsWith('Basic.wc.ts')) return null",
				"\tconst code = readFileSync(id, 'utf8')",
				"\tif (code.includes('pre-v1')) writeFileSync(id, code.replace('pre-v1', 'pre-v2'))",
				'\treturn code',
				'} } }] }',
			].join('\n'),
		})
		const first = await buildProject(root)
		await expect(
			read(root, variantOf(first.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('pre-v1')
		const second = await buildProject(root)
		await expect(
			read(root, variantOf(second.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('pre-v2')
	})

	it('keeps the first hash when JS and CSS both read a file edited mid-build', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Basic.wc.ts'),
			'ex/Basic.wc.ts':
				"import data from './data.json'\nimport './s.css'\nexport default () => data.v\n",
			'ex/s.css': '.a { background: url(./data.json); }\n',
			'ex/data.json': '{ "v": "json-v1" }\n',
			'glimpse.config.mjs': [
				"import { writeFileSync } from 'node:fs'",
				"export default { plugins: [{ name: 'edit-json', transform(code, id) {",
				"\tif (id.endsWith('data.json') && code.includes('json-v1')) writeFileSync(id, '{ \"v\": \"json-v2\" }\\n')",
				'} }] }',
			].join('\n'),
		})
		const first = await buildProject(root)
		await expect(
			read(root, variantOf(first.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('json-v1')
		const second = await buildProject(root)
		await expect(
			read(root, variantOf(second.manifest, 'doc--basic', 'wc').entry),
		).resolves.toContain('json-v2')
	})

	it('skips oversized files while hashing instead of loading them', async () => {
		const root = await createProject({ 'big.bin': '', 'ok.ts': 'export {}\n' })
		await truncate(path.join(root, 'big.bin'), 26 * 1024 * 1024)
		const hasher = new FileHasher(root)
		await expect(hasher.hash(path.join(root, 'big.bin'))).resolves.toBeNull()
		await expect(hasher.hash(path.join(root, 'ok.ts'))).resolves.toMatch(/^[0-9a-f]{64}$/)
	})

	it.skipIf(process.platform === 'win32')(
		'skips FIFOs while hashing instead of stalling',
		async () => {
			const root = await createProject({ 'ok.ts': 'export {}\n' })
			await promisify(execFile)('mkfifo', [path.join(root, 'pipe.ts')])
			const hasher = new FileHasher(root)
			await expect(hasher.hash(path.join(root, 'pipe.ts'))).resolves.toBeNull()
			await expect(readRegularFile(path.join(root, 'pipe.ts'))).resolves.toBeNull()
		},
	)

	it('normalizes the serialized v4 cache module table, cleanly rebuilds legacy v3 caches, and skips CSS/asset false invalidation', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/A.tsx', 'src: ./ex/B.wc.ts'),
			'ex/shared.css': '.shared { color: navy; }\n',
			'ex/A.tsx': "import './shared.css'\nexport default () => <button>A v1</button>\n",
			'ex/B.wc.ts': "import './shared.css'\nexport default () => '<div>B v1</div>'\n",
		})
		const first = await buildProject(root)
		const indexRaw = await readFile(path.join(root, '.glimpse-cache/build/index.json'), 'utf8')
		const index = asRecord(JSON.parse(indexRaw))
		expect(index['version']).toBe(4)
		expect(asArray(index['modules']).length).toBeGreaterThan(0)
		const unitEntries = Object.values(asRecord(index['units']))
		expect(unitEntries.length).toBe(3)
		expect(unitEntries.every(hasIntegerGraphIndices)).toBe(true)

		// Editing A.tsx only shares a guarded CSS file with B.wc.ts, so B.wc.ts and runtime stay cached.
		await writeProject(root, {
			'ex/A.tsx': "import './shared.css'\nexport default () => <button>A v2</button>\n",
		})
		const isolatedEdit = await buildProject(root)
		expect(isolatedEdit.stats).toMatchObject({ bundled: 1, cached: 2 })

		// Editing shared.css invalidates both A.tsx and B.wc.ts directly while runtime stays cached.
		await writeProject(root, {
			'ex/shared.css': '.shared { color: teal; }\n',
		})
		const cssEdit = await buildProject(root)
		expect(cssEdit.stats).toMatchObject({ bundled: 2, cached: 1 })

		// Legacy v3 cache index triggers a clean one-time rebuild without crashing.
		await writeFile(
			path.join(root, '.glimpse-cache/build/index.json'),
			JSON.stringify({ version: 3, key: 'legacy', units: {} }),
		)
		const rebuilt = await buildProject(root)
		expect(rebuilt.stats).toMatchObject({ bundled: 3, cached: 0 })
		expect(variantOf(rebuilt.manifest, 'doc--b', 'wc').hash).toBe(
			variantOf(cssEdit.manifest, 'doc--b', 'wc').hash,
		)
		expect(variantOf(rebuilt.manifest, 'doc--b', 'wc').environments).toEqual(
			variantOf(cssEdit.manifest, 'doc--b', 'wc').environments,
		)
		expect(first.stats.bundled).toBe(3)
	})

	it('emits external dev source maps instead of inline data URIs and silences "use client" directive warnings', async () => {
		const root = await createProject({
			'doc.glimpse.md': doc('src: ./ex/Client.tsx'),
			'ex/Client.tsx':
				'"use client"\nexport default function Client() { return <button>Hi</button> }\n',
		})
		const warnings: string[] = []
		const origStderr = process.stderr.write.bind(process.stderr)
		process.stderr.write = (chunk: unknown) => {
			warnings.push(String(chunk))
			return true
		}
		try {
			const devBuild = await build(await loadConfig({ root }), { dev: true })
			const chunkFiles = (await readdir(path.join(devBuild.outDir, 'chunks'))).toSorted()
			const jsFiles = chunkFiles.filter(f => f.endsWith('.js'))
			const mapFiles = chunkFiles.filter(f => f.endsWith('.js.map'))
			expect(jsFiles.length).toBeGreaterThan(0)
			expect(mapFiles.length).toBeGreaterThan(0)
			for (const jsFile of jsFiles) {
				const code = await readFile(path.join(devBuild.outDir, 'chunks', jsFile), 'utf8')
				expect(code).not.toContain('data:application/json;base64,')
			}
			for (const mapFile of mapFiles) {
				const jsFile = mapFile.slice(0, -'.map'.length)
				const code = await readFile(path.join(devBuild.outDir, 'chunks', jsFile), 'utf8')
				expect(code).toContain(`//# sourceMappingURL=${mapFile}`)
				const map: unknown = JSON.parse(
					await readFile(path.join(devBuild.outDir, 'chunks', mapFile), 'utf8'),
				)
				expect(map).toMatchObject({ version: 3 })
			}
			// Warm dev rebuild preserves external .js.map files
			const warmDev = await build(await loadConfig({ root }), { dev: true })
			expect(warmDev.stats.bundled).toBe(0)
			const warmMaps = (await readdir(path.join(warmDev.outDir, 'chunks'))).filter(f =>
				f.endsWith('.js.map'),
			)
			expect(warmMaps).toEqual(mapFiles)
		} finally {
			process.stderr.write = origStderr
		}
		expect(warnings.join('')).not.toContain('MODULE_LEVEL_DIRECTIVE')
	})
})

describe.concurrent('CSS inlining', () => {
	it('inlines media-qualified @imports with their nested assets and hashes them', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/button.css': "@import url('./print.css') print;\n.md { padding: 4px; }\n",
			'docs/examples/print.css': '@font-face { font-family: P; src: url(./font.woff2); }\n',
			'docs/examples/font.woff2': 'font-v1',
		})
		const { manifest } = await buildProject(root)
		const react = variantOf(manifest, ID, 'react')
		const css = await read(root, react.css)
		expect(css).toMatch(
			/@media print \{\n\/\* print\.css \*\/\n@font-face \{ font-family: P; src: url\("font-[\w-]+\.woff2"\); \}\n\}/,
		)
		expect(css).not.toContain('print.css")')
		const [, font] = must(/url\("(font-[\w-]+\.woff2)"\)/.exec(css))
		await expect(read(root, `assets/${font}`)).resolves.toBe('font-v1')
		await writeProject(root, { 'docs/examples/font.woff2': 'font-v2' })
		expect(variantOf((await buildProject(root)).manifest, ID, 'react').hash).not.toBe(react.hash)
	})

	it('wraps layer, supports, and media import conditions', () => {
		expect(
			wrapConditions('.a{}\n', 'layer(base) supports((display: grid) and (gap: 1px)) screen'),
		).toBe(
			'@media screen {\n@supports ((display: grid) and (gap: 1px)) {\n@layer base {\n.a{}\n}\n}\n}\n',
		)
		expect(wrapConditions('.a{}\n', 'layer')).toBe('@layer {\n.a{}\n}\n')
	})

	it('trims url( … ) targets and keeps quoted semicolons inside supports()', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/button.css': [
				'@import url( ./print.css ) print;',
				'@import url(./a.css) supports(selector(a[title=";"])) screen;',
				'.md { padding: 4px; }',
			].join('\n'),
			'docs/examples/print.css': '.p { color: red; }\n',
			'docs/examples/a.css': '.a { color: blue; }\n',
		})
		const css = await read(root, variantOf((await buildProject(root)).manifest, ID, 'react').css)
		expect(css).toContain('@media print {\n/* print.css */\n.p { color: red; }\n}')
		expect(css).toContain(
			'@media screen {\n@supports (selector(a[title=";"])) {\n/* a.css */\n.a { color: blue; }\n}\n}',
		)
		expect(css).not.toContain('@import')
	})

	it('scans @import statements with quote and paren awareness', () => {
		expect(
			scanImports(
				'@import url( ./x.css ) print;\n@import "y.css" supports(content: ";") screen;\n.a{}',
			),
		).toMatchObject([
			{ text: '@import url( ./x.css ) print;', url: './x.css', conditions: 'print' },
			{
				text: '@import "y.css" supports(content: ";") screen;',
				url: 'y.css',
				conditions: 'supports(content: ";") screen',
			},
		])
	})

	it('ignores @import inside CSS comments', async () => {
		expect(
			scanImports('/* @import is inlined below */\n@import "./theme.css";\n.a{}'),
		).toMatchObject([{ text: '@import "./theme.css";', url: './theme.css', conditions: '' }])
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/button.css':
				'/* @import "./theme.css"; */\n@import "./theme.css";\n.md { padding: 4px; }\n',
			'docs/examples/theme.css': '.theme { color: teal; }\n',
		})
		const css = await read(root, variantOf((await buildProject(root)).manifest, ID, 'react').css)
		expect(css).toContain('/* @import "./theme.css"; */\n/* theme.css */\n.theme { color: teal; }')
	})

	it('keeps scanning past a quoted "/*" inside supports()', () => {
		expect(
			scanImports(
				'@import url(./a.css) supports(content: "/*");\n@import "./b.css";\n/* @import "./c.css"; */',
			),
		).toMatchObject([
			{ url: './a.css', conditions: 'supports(content: "/*")' },
			{ url: './b.css', conditions: '' },
		])
	})
})

describe.concurrent('build file guards', () => {
	it('refuses escaping, oversized, and non-regular files Glimpse reads itself', async () => {
		const outside = await createProject({
			'evil.css': 'body { color: red }\n',
			'leak.svg': '<svg/>',
			'leak.html': '<p>leak</p>',
		})
		const escapeCss = await project("import './style.css'")
		await writeProject(escapeCss, {
			'ex/style.css': `@import '${path.relative(path.join(escapeCss, 'ex'), path.join(outside, 'evil.css'))}';\n`,
		})
		const symlinkedUrl = await project("import './style.css'", {
			'ex/style.css': '.a { background: url(./leak.svg) }\n',
		})
		await symlink(path.join(outside, 'leak.svg'), path.join(symlinkedUrl, 'ex/leak.svg'))
		const symlinkedHtml = await project("import html from './leak.html'\nconsole.log(html)")
		await symlink(path.join(outside, 'leak.html'), path.join(symlinkedHtml, 'ex/leak.html'))
		const oversized = await project("import big from './big.png'\nconsole.log(big)", {
			'ex/big.png': '',
		})
		await truncate(path.join(oversized, 'ex/big.png'), 26 * 1024 * 1024)
		const directory = await project("import './style.css'", {
			'ex/style.css': '.a { background: url(./dir.svg) }\n',
		})
		await mkdir(path.join(directory, 'ex/dir.svg'))

		for (const [root, error] of [
			[escapeCss, /evil\.css: it resolves outside the project/],
			[symlinkedUrl, /leak\.svg: it resolves outside the project/],
			[symlinkedHtml, /resolves outside the project/],
			[oversized, /big\.png: larger than/],
			[directory, /dir\.svg: not a regular file/],
		] as const) {
			await expect(buildProject(root)).rejects.toThrow(error)
		}
	})

	it('re-guards cached CSS dependencies swapped for outside symlinks on warm builds', async () => {
		const outside = await createProject({ 'bg.svg': must(BUTTON_PROJECT['docs/examples/bg.svg']) })
		const root = await createProject(BUTTON_PROJECT)
		await buildProject(root)
		await rm(path.join(root, 'docs/examples/bg.svg'))
		await symlink(path.join(outside, 'bg.svg'), path.join(root, 'docs/examples/bg.svg'))
		await expect(buildProject(root)).rejects.toThrow(/bg\.svg: it resolves outside the project/)
	})

	it('re-guards Glimpse-read deps on warm builds regardless of extension (.json url())', async () => {
		const outside = await createProject({ 'data.json': '{}\n' })
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/button.css': '.md { background: url(./data.json); }\n',
			'docs/examples/data.json': '{}\n',
		})
		await buildProject(root)
		await rm(path.join(root, 'docs/examples/data.json'))
		await symlink(path.join(outside, 'data.json'), path.join(root, 'docs/examples/data.json'))
		await expect(buildProject(root)).rejects.toThrow(/data\.json: it resolves outside the project/)
	})

	it('emits a separate lazy a11y bundle when axe-core is available and omits it when disabled', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const { manifest } = await buildProject(root)
		expect(manifest.runtime.a11y).not.toBeNull()
		const a11yEntry = must(manifest.runtime.a11y?.entry)
		expect(a11yEntry).toMatch(/^a11y\/glimpse-a11y-[\w-]+\.js$/)
		await expect(read(root, a11yEntry)).resolves.toContain('runA11yAudit')
		const canvasHtml = await read(root, 'canvas.html')
		expect(canvasHtml).toContain('data-glimpse-a11y=')
		expect(canvasHtml).not.toContain(`<script type="module" src="${a11yEntry}">`)

		const disabledRoot = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': 'export default { a11y: { enabled: false } }\n',
		})
		const disabled = await buildProject(disabledRoot)
		expect(disabled.manifest.runtime.a11y).toBeNull()
		const disabledCanvas = await read(disabledRoot, 'canvas.html')
		expect(disabledCanvas).not.toContain('data-glimpse-a11y=')
	})

	it('copies and rewrites colocated markdown images with spaces, query/hash, dedupe, and basePath', async () => {
		const hero = 'WEBP-BYTES'
		const png = 'PNGDATA'
		const root = await createProject({
			'shared/pic.png': png,
			'docs/hero image.webp': hero,
			'docs/guide.glimpse.md': [
				'# Guide',
				'',
				'![Hero](<./hero image.webp> "Flow")',
				'![Encoded](./hero%20image.webp?v=2)',
				'![Photo](../shared/pic.png#dark)',
				'[![Linked](../shared/pic.png)](https://example.test)',
				'![External](https://cdn.example.test/hero.png)',
				'![Root](/static/logo.png)',
				'![Unsafe](data:image/png;base64,AAAA)',
				'',
			].join('\n'),
			'docs/other.glimpse.md': '# Other\n\n![Shared](../shared/pic.png)\n',
		})

		await buildProject(root)
		const page = await read(root, 'docs/docs-guide.html')
		const other = await read(root, 'docs/docs-other.html')
		const [, webpOut] = must(
			/<img src="\.\.\/(assets\/md-hero-image-[a-f0-9]{16}\.webp)" alt="Hero" title="Flow">/.exec(
				page,
			),
		)
		const [, pngOut] = must(
			/<img src="\.\.\/(assets\/md-pic-[a-f0-9]{16}\.png)#dark" alt="Photo">/.exec(page),
		)
		expect(page).toContain(`<img src="../${webpOut}?v=2" alt="Encoded">`)
		expect(page).toContain(
			`<a href="https://example.test"><img src="../${pngOut}" alt="Linked"></a>`,
		)
		expect(other).toContain(`<img src="../${pngOut}" alt="Shared">`)
		expect(page).toContain('<img src="https://cdn.example.test/hero.png" alt="External">')
		expect(page).toContain('<img src="/static/logo.png" alt="Root">')
		expect(page).not.toContain('data:image/png')
		await expect(read(root, webpOut)).resolves.toBe(hero)
		await expect(read(root, pngOut)).resolves.toBe(png)

		// Updating only the image file emits a new content-hashed asset on rebuild.
		await writeFile(path.join(root, 'shared/pic.png'), 'PNGDATA-V2')
		await buildProject(root)
		const rebuiltPage = await read(root, 'docs/docs-guide.html')
		const [, pngOutV2] = must(
			/<img src="\.\.\/(assets\/md-pic-[a-f0-9]{16}\.png)#dark" alt="Photo">/.exec(rebuiltPage),
		)
		expect(pngOutV2).not.toBe(pngOut)
		await expect(read(root, pngOutV2)).resolves.toBe('PNGDATA-V2')

		await buildProject(root, { basePath: '/my-repo/' })
		const prefixed = await read(root, 'docs/docs-guide.html')
		expect(prefixed).toContain(`<img src="/my-repo/${webpOut}" alt="Hero" title="Flow">`)
		expect(prefixed).toContain(`<img src="/my-repo/${pngOutV2}#dark" alt="Photo">`)
	})

	it('rejects missing, escaping, symlinked-outside, svg, and non-image markdown image paths', async () => {
		const outside = await createProject({ 'secret.png': 'NOPE' })
		const missing = await createProject({
			'docs/a.glimpse.md': '# A\n\n![Missing](./missing.png)\n',
		})
		const escaping = await createProject({
			'docs/a.glimpse.md': '# A\n\n![Escape](../../outside.png)\n',
		})
		const nonImage = await createProject({
			'docs/secret.json': '{"token":"x"}\n',
			'docs/a.glimpse.md': '# A\n\n![Leak](./secret.json)\n',
		})
		const svgImage = await createProject({
			'docs/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
			'docs/a.glimpse.md': '# A\n\n![Svg](./diagram.svg)\n',
		})
		const symlinked = await createProject({
			'docs/a.glimpse.md': '# A\n\n![Link](./leak.png)\n',
		})
		await symlink(path.join(outside, 'secret.png'), path.join(symlinked, 'docs/leak.png'))

		for (const [root, error] of [
			[missing, /Image not found/],
			[escaping, /escapes the project root/],
			[nonImage, /Unsupported image type/],
			[svgImage, /Unsupported image type/],
			[symlinked, /resolves outside the project root/],
		] as const) {
			await expect(buildProject(root)).rejects.toThrow(error)
		}
	})

	it('excludes dev-only shell chunk and dev endpoints from static builds, avoids back-importing shell.js, and emits shell-dev.js in dev builds', async () => {
		const distShellFiles = (await readdir(SHELL_DIR)).toSorted()
		const distShellJsFiles = distShellFiles.filter(name => name.endsWith('.js'))
		const expectedStaticShellFiles = distShellFiles.filter(name => name !== SHELL_DEV_FILE)
		const relativeImportRe = /\b(?:from\s*|import\s*\(\s*|import\s*)(['"`])(\.{1,2}\/[^'"`]+)\1/g

		for (const name of distShellJsFiles) {
			const code = await readFile(path.join(SHELL_DIR, name), 'utf8')
			const specs = [...code.matchAll(relativeImportRe)].map(match => match[2])
			expect(specs).not.toContain('./shell.js')
		}

		const root = await createProject(BUTTON_PROJECT)
		const projectConfig = await loadConfig({ root })

		await build(projectConfig)
		const staticShellDir = path.join(root, 'glimpse-dist/shell')
		const staticShellFiles = (await readdir(staticShellDir)).toSorted()
		expect(staticShellFiles).toEqual(expectedStaticShellFiles)
		expect(staticShellFiles).toContain(SHELL_PLAYGROUND_FILE)
		expect(staticShellFiles).not.toContain(SHELL_DEV_FILE)

		const forbiddenMarkers = [
			'/__glimpse/ephemeral',
			'/__glimpse/save-source',
			'/__glimpse/accept-baseline',
			'X-Glimpse-Token',
			'glimpse_accept_baseline',
		]
		for (const name of staticShellFiles.filter(file => file.endsWith('.js'))) {
			const code = await read(root, `shell/${name}`)
			for (const forbidden of forbiddenMarkers) {
				expect(code).not.toContain(forbidden)
			}
			const staticImports = [...code.matchAll(relativeImportRe)]
				.map(match => must(match[2]))
				.filter(spec => spec !== `./${SHELL_DEV_FILE}`)
			for (const spec of staticImports) {
				const target = path.basename(path.resolve(staticShellDir, spec))
				expect(staticShellFiles).toContain(target)
			}
		}

		await build(projectConfig, { dev: true })
		const devShellFiles = (await readdir(path.join(root, 'glimpse-dist/shell'))).toSorted()
		expect(devShellFiles).toEqual(distShellFiles)
		expect(devShellFiles).toContain(SHELL_DEV_FILE)
	})

	it('builds custom index.glimpse.md homepage with hero, catalogs, live examples, depth-0 assets/links, and strict validation', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64',
		)
		const root = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs':
				"export default { title: 'Acme DS', skills: true, include: ['docs/**/*.glimpse.md'] }\n",
			'docs/card.glimpse.md':
				'---\ntitle: Card\ndescription: Elevated <container> & card.\n---\n\n# Card\n\nCard body.\n',
			'skills/guide/SKILL.md':
				'---\nname: guide\ndescription: Authoring guide for Acme.\nmetadata:\n  install: npx add guide\n---\n\n# Guide\n\nFollow the rules.\n',
			'index.glimpse.md': [
				'---',
				'eyebrow: Design System',
				'title: Acme UI',
				'description: Accessible components & patterns.',
				'install: npm install @acme/ui',
				'actions:',
				'  - label: Components',
				"    href: '#components'",
				'  - label: Button Docs',
				'    href: ./docs/button.glimpse.md#usage',
				'---',
				'',
				'# Duplicated H1 Should Be Promoted',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Hero Button',
				'height: 140',
				'```',
				'',
				'Read [Card](./docs/card.glimpse.md) and see ![Hero](./hero.png).',
				'',
				'## Components',
				'',
				'```glimpse-catalog',
				'kind: component',
				'layout: grid',
				'include:',
				'  - docs/card.glimpse.md',
				'  - docs/button.glimpse.md',
				'```',
				'',
				'## Skills',
				'',
				'```glimpse-catalog',
				'kind: skill',
				'layout: compact',
				'```',
				'',
			].join('\n'),
		})
		await writeFile(path.join(root, 'hero.png'), png)

		const { manifest } = await buildProject(root)
		expect(manifest.docs.find(d => d.file === 'index.glimpse.md')).toMatchObject({
			id: 'index',
			title: 'Acme UI',
			page: 'index.html',
		})
		await expect(stat(path.join(root, 'glimpse-dist/docs/index.html'))).rejects.toThrow(/ENOENT/)
		await expect(stat(path.join(root, 'glimpse-dist/index.md'))).resolves.toBeDefined()

		const indexHtml = await read(root, 'index.html')
		expect(indexHtml).toContain(
			'<link rel="alternate" type="text/plain" href="llms.txt" title="llms.txt">',
		)
		expect(indexHtml).toContain('<link rel="alternate" type="text/markdown" href="index.md">')
		// Hero promoted without duplicating leading H1 in body
		expect(indexHtml.match(/<h1\b/g)).toHaveLength(1)
		expect(indexHtml).toContain('Design System')
		expect(indexHtml).toContain('npm install @acme/ui')
		expect(indexHtml).toContain('href="#components"')
		expect(indexHtml).toContain('href="docs/docs-button.html#usage"')
		// Depth-0 link, image, and example canvas hrefs (no ../)
		expect(indexHtml).toContain('href="docs/docs-card.html"')
		expect(indexHtml).toMatch(/src="assets\/md-hero-[0-9a-f]{16}\.png"/)
		expect(indexHtml).toContain('href="canvas.html?id=index--hero-button&amp;fw=react"')
		// Static SSR catalogs preserve curated include order and escape HTML
		const cardIdx = indexHtml.indexOf('<span class="card-title">Card</span>')
		const btnIdx = indexHtml.indexOf('<span class="card-title">Button</span>')
		expect(cardIdx).toBeGreaterThan(-1)
		expect(btnIdx).toBeGreaterThan(cardIdx)
		expect(indexHtml).toContain('Elevated &lt;container&gt; &amp; card.')
		expect(indexHtml).toContain('1 example · React · Web Components · Vue')
		expect(indexHtml).toContain('data-catalog-layout="compact"')
		expect(indexHtml).toContain('<code class="card-name">guide</code>')
		expect(indexHtml).toContain('Installable')

		// Dev fallback canvas href rewrite works at both depth 0 (Home) and depth 1 (docs/*)
		const devBuild = await build(await loadConfig({ root }), { dev: true })
		const devHome = injectDevShellMeta(
			await readFile(path.join(devBuild.outDir, 'index.html'), 'utf8'),
			{ previewOrigin: 'http://127.0.0.1:4174', devToken: 'a'.repeat(48) },
		)
		const devDoc = injectDevShellMeta(
			await readFile(path.join(devBuild.outDir, 'docs/docs-button.html'), 'utf8'),
			{ previewOrigin: 'http://127.0.0.1:4174', devToken: 'a'.repeat(48) },
		)
		expect(devHome).toContain('href="http://127.0.0.1:4174/canvas.html?id=index--hero-button')
		expect(devDoc).toContain('href="http://127.0.0.1:4174/canvas.html?id=docs-button--basic')

		// Prefixed basePath rewrites links, images, alternates, and catalog links at depth 0
		const prefixed = await buildProject(root, { basePath: '/acme/' })
		const prefixedHtml = await readFile(path.join(prefixed.outDir, 'index.html'), 'utf8')
		expect(prefixedHtml).toContain('href="/acme/index.md"')
		expect(prefixedHtml).toContain('href="/acme/llms.txt"')
		expect(prefixedHtml).toContain('href="/acme/docs/docs-card.html"')
		expect(prefixedHtml).toMatch(/src="\/acme\/assets\/md-hero-[0-9a-f]{16}\.png"/)
		expect(prefixedHtml).toContain('href="/acme/docs/docs-button.html#usage"')
	})

	it('supports title fallbacks, explicit-only catalogs, and rejects invalid home frontmatter or catalog references', async () => {
		// Title falls back to config.title when neither frontmatter title nor H1 exists; omitted catalogs are not auto-appended
		const minimalRoot = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { title: 'Minimal Site', skills: true }\n",
			'skills/guide/SKILL.md': '---\nname: guide\ndescription: Helpful skill.\n---\n\n# Guide\n',
			'index.glimpse.md': 'Just an editorial intro with no catalogs.\n',
		})
		const minimal = await buildProject(minimalRoot)
		expect(minimal.manifest.docs.find(d => d.file === 'index.glimpse.md')?.title).toBe(
			'Minimal Site',
		)
		const minimalHtml = await read(minimalRoot, 'index.html')
		expect(minimalHtml).not.toContain('glimpse-catalog')
		// Complete inventory remains in manifest & llms.txt
		expect(minimal.manifest.docs.map(d => d.file)).toContain('skills/guide/SKILL.md')

		const badCases: [string, string, RegExp][] = [
			[
				'unknown frontmatter key',
				'---\ntitle: Home\nlayout: hero\n---\n',
				/index\.glimpse\.md:.*unknown key "layout"/,
			],
			[
				'javascript: action URL',
				'---\nactions:\n  - label: Bad\n    href: "javascript:alert(1)"\n---\n',
				/scheme "javascript:" is not allowed/,
			],
			[
				'protocol-relative action URL',
				'---\nactions:\n  - label: Bad\n    href: "//evil.test/x"\n---\n',
				/protocol-relative/,
			],
			[
				'credentialed https action URL',
				'---\nactions:\n  - label: Bad\n    href: "https://user:pass@example.com"\n---\n',
				/credentials/,
			],
			[
				'unknown relative action doc',
				'---\nactions:\n  - label: Missing\n    href: ./docs/missing.glimpse.md\n---\n',
				/known doc/,
			],
			[
				'more than 3 actions',
				'---\nactions:\n  - label: One\n    href: "#a"\n  - label: Two\n    href: "#b"\n  - label: Three\n    href: "#c"\n  - label: Four\n    href: "#d"\n---\n',
				/1 to 3/,
			],
			[
				'unknown prompt preset',
				'---\nactions:\n  - label: Bad\n    prompt: all\n---\n',
				/prompt must be one of/,
			],
			[
				'action with both href and prompt',
				'---\nactions:\n  - label: Both\n    href: "#a"\n    prompt: overview\n---\n',
				/cannot specify both "href" and "prompt"/,
			],
			[
				'unknown catalog doc path',
				'# Home\n\n```glimpse-catalog\nkind: component\ninclude:\n  - docs/nope.glimpse.md\n```\n',
				/index\.glimpse\.md:.*line 3.*unknown doc "docs\/nope\.glimpse\.md"/,
			],
			[
				'wrong-kind catalog doc path',
				'# Home\n\n```glimpse-catalog\nkind: component\ninclude:\n  - skills/guide/SKILL.md\n```\n',
				/index\.glimpse\.md:.*line 3.*"skills\/guide\/SKILL\.md" is a skill, expected component/,
			],
			[
				'invalid heroLayout value',
				'---\ntitle: Home\nheroLayout: wide\n---\n',
				/index\.glimpse\.md:.*"heroLayout" must be "split" or "stacked"/,
			],
		]

		for (const [_name, homeSource, pattern] of badCases) {
			const badRoot = await createProject({
				...BUTTON_PROJECT,
				'glimpse.config.mjs': 'export default { skills: true }',
				'skills/guide/SKILL.md': '---\nname: guide\ndescription: Guide.\n---\n\n# Guide\n',
				'index.glimpse.md': homeSource,
			})
			await expect(buildProject(badRoot)).rejects.toThrow(pattern)
		}
	})

	it('emits a fingerprinted favicon across index, docs, and canvas when configured and rejects invalid extensions', async () => {
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>\n'
		const root = await createProject({
			...BUTTON_PROJECT,
			'brand/icon.svg': svg,
			'glimpse.config.mjs':
				"export default { title: 'Favicon Site', favicon: './brand/icon.svg' }\n",
		})
		const result = await buildProject(root)
		const indexHtml = await readFile(path.join(result.outDir, 'index.html'), 'utf8')
		const docHtml = await readFile(path.join(result.outDir, 'docs/docs-button.html'), 'utf8')
		const canvasHtml = await readFile(path.join(result.outDir, 'canvas.html'), 'utf8')
		const match =
			/<link rel="icon" type="image\/svg\+xml" href="(assets\/favicon-[0-9a-f]{16}\.svg)">/.exec(
				indexHtml,
			)
		expect(match).not.toBeNull()
		const assetRel = String(match?.[1])
		expect(docHtml).toContain(`<link rel="icon" type="image/svg+xml" href="../${assetRel}">`)
		expect(canvasHtml).toContain(`<link rel="icon" type="image/svg+xml" href="${assetRel}">`)
		expect(await readFile(path.join(result.outDir, assetRel), 'utf8')).toBe(svg)

		const prefixed = await buildProject(root, { basePath: '/acme/' })
		const prefixedDoc = await readFile(path.join(prefixed.outDir, 'docs/docs-button.html'), 'utf8')
		expect(prefixedDoc).toContain(`<link rel="icon" type="image/svg+xml" href="/acme/${assetRel}">`)

		const badRoot = await createProject({
			...BUTTON_PROJECT,
			'brand/icon.jpg': 'not-an-icon',
			'glimpse.config.mjs': "export default { favicon: './brand/icon.jpg' }\n",
		})
		await expect(buildProject(badRoot)).rejects.toThrow(/favicon must be a \.svg, \.png, or \.ico/)
	})

	it('keeps runtime free of framework vendor chunks and aligns eager iframe with first live preloads', async () => {
		const files: Record<string, string> = {
			'docs/examples/SourceOnly.vue': '<template><button>Source only</button></template>\n',
		}
		const fences = [
			'```glimpse\nsrc: ./examples/SourceOnly\ntitle: Source Only\n```',
			...Array.from({ length: 6 }, (_, i) => {
				files[`docs/examples/Ex${i}.tsx`] =
					`export default function Ex${i}() { return <button>Ex ${i}</button> }\n`
				return `\`\`\`glimpse\nsrc: ./examples/Ex${i}\ntitle: Ex ${i}\n\`\`\``
			}),
		]
		files['docs/mixed.glimpse.md'] = `# Mixed\n\n${fences.join('\n\n')}\n`

		const root = await createProject(files)
		const { manifest } = await buildProject(root)
		const runtimeCode = await read(root, manifest.runtime.entry)
		expect(runtimeCode).not.toMatch(/vendor-(?:common|react)/)

		const canvas = await read(root, 'canvas.html')
		expect(canvas).not.toMatch(/<link rel="modulepreload" href="chunks\/vendor-(?:common|react)/)

		const page = await read(root, 'docs/docs-mixed.html')
		const firstLive = variantOf(manifest, 'docs-mixed--ex-0', 'react')
		expect(page).toContain(
			`<link rel="modulepreload" fetchpriority="high" href="../${firstLive.entry}">`,
		)
		expect(page).toContain(
			'loading="eager" fetchpriority="high" src="../canvas.html#id=docs-mixed--ex-0&amp;fw=react&amp;fit=1"',
		)
		expect(page).toContain(
			'loading="lazy" fetchpriority="low" data-glimpse-lazy-src="../canvas.html#id=docs-mixed--ex-1&amp;fw=react&amp;fit=1"',
		)
		expect(page).toContain('<script type="application/json" id="glimpse-warm">')
	})

	it('emits shell theme seed overrides after shell.css without affecting canvas.html', async () => {
		const themedRoot = await createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs': "export default { theme: { accent: '#0875e1', neutral: '#64748b' } }\n",
		})
		const themed = await buildProject(themedRoot)
		const indexHtml = await readFile(path.join(themed.outDir, 'index.html'), 'utf8')
		const docHtml = await readFile(path.join(themed.outDir, 'docs/docs-button.html'), 'utf8')
		const canvasHtml = await readFile(path.join(themed.outDir, 'canvas.html'), 'utf8')

		for (const html of [indexHtml, docHtml]) {
			const sheetPos = html.indexOf('shell/shell.css')
			const themeTag =
				'<style id="glimpse-theme">:root{--glimpse-accent-seed:#0875e1;--glimpse-neutral-seed:#64748b}</style>'
			const themePos = html.indexOf(themeTag)
			expect(sheetPos).toBeGreaterThan(-1)
			expect(themePos).toBeGreaterThan(sheetPos)
			expect(html).toContain('oklch(from #64748b 0.97 min(c,0.0054) h)')
		}
		expect(canvasHtml).not.toContain('glimpse-theme')
		expect(canvasHtml).not.toContain('--glimpse-accent-seed')

		const defaultRoot = await createProject(BUTTON_PROJECT)
		const plain = await buildProject(defaultRoot)
		const plainIndex = await readFile(path.join(plain.outDir, 'index.html'), 'utf8')
		expect(plainIndex).not.toContain('glimpse-theme')
		expect(plainIndex).toContain('html{background:#f6f5f1;color:#1a1915}')
	})

	it('propagates wrap: false into manifest hashes, canvas routes, and shell data', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const baseline = await buildProject(root)
		const baseHash = baseline.manifest.examples[ID]?.variants['react']?.hash
		expect(baseline.manifest.examples[ID]?.wrap).toBeUndefined()

		await writeProject(root, {
			'docs/button.glimpse.md': BUTTON_DOC.replace('title: Basic', 'title: Basic\nwrap: false'),
		})
		const unwrapped = await buildProject(root)
		expect(unwrapped.manifest.examples[ID]?.wrap).toBe(false)
		expect(unwrapped.manifest.examples[ID]?.variants['react']?.hash).not.toBe(baseHash)

		const canvasHtml = await readFile(path.join(unwrapped.outDir, 'canvas.html'), 'utf8')
		const routes = extractCanvasRoutes(canvasHtml)
		expect(routes[ID]?.wrap).toBe(false)

		const rawData: unknown = JSON.parse(
			await readFile(path.join(unwrapped.outDir, 'glimpse-data.json'), 'utf8'),
		)
		expect(parseShellData(rawData).examples[ID]?.wrap).toBe(false)
	})

	it('retains the cached a11y bundle across builds instead of pruning it on cache save', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const first = await buildProject(root)
		const a11yEntry = requireString(first.manifest.runtime.a11y?.entry)
		expect(a11yEntry).toMatch(/^a11y\/glimpse-a11y-[0-9a-f]{12}\.js$/)
		const cachedA11y = path.join(root, '.glimpse-cache', 'build', 'files', a11yEntry)
		const firstStat = await stat(cachedA11y)
		expect(firstStat.isFile()).toBe(true)

		const second = await buildProject(root)
		expect(second.manifest.runtime.a11y?.entry).toBe(a11yEntry)
		const secondStat = await stat(cachedA11y)
		expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs)
	})
})

function requireString(value: string | undefined): string {
	if (typeof value !== 'string') throw new Error('Expected string')
	return value
}

function extractCanvasRoutes(canvasHtml: string) {
	const match = /<script type="application\/json" id="glimpse-routes">([\s\S]*?)<\/script>/.exec(
		canvasHtml,
	)
	if (!match?.[1]) throw new Error('Missing glimpse-routes script in canvas.html')
	return decodeRoutes(JSON.parse(match[1]))
}

function parseShellData(raw: unknown) {
	if (!isShellData(raw)) throw new Error('Expected valid ShellData')
	return raw
}
