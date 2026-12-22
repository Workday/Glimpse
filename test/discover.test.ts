import { mkdir, symlink } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { discoverDocs, discoverHome, discoverSkills, discoverVariants } from '../src/discover.js'
import { toPosix } from '../src/paths.js'
import { createProject } from './helpers.js'

describe('discoverDocs', () => {
	it('keeps skills private even with broad doc includes, and only publishes selected SKILL.md files', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { include: ['**/*.md'] }",
			'skills/one/SKILL.md': '',
			'skills/nested/two/SKILL.md': '',
			'guides/three/SKILL.md': '',
			'guides/three/README.md': '',
		})
		const config = await loadConfig({ root })
		expect(await discoverSkills(config)).toEqual([])
		expect(await discoverDocs(config)).toEqual([path.join(root, 'guides/three/README.md')])
		expect(await discoverSkills({ ...config, skills: true })).toEqual([
			path.join(root, 'skills/one/SKILL.md'),
		])
		expect(
			await discoverSkills({ ...config, skills: ['guides/**/*.md', 'skills/nested/**'] }),
		).toEqual([
			path.join(root, 'guides/three/SKILL.md'),
			path.join(root, 'skills/nested/two/SKILL.md'),
		])
	})

	it('finds docs while skipping node_modules, dist, .git, output, excludes, and symlinked dirs', async () => {
		const root = await createProject({
			'a.glimpse.md': '',
			'docs/b.glimpse.md': '',
			'docs/drafts/c.glimpse.md': '',
			'node_modules/pkg/x.glimpse.md': '',
			'dist/y.glimpse.md': '',
			'.git/z.glimpse.md': '',
			'glimpse-dist/w.glimpse.md': '',
			'notes.md': '',
			'glimpse.config.mjs': "export default { exclude: ['docs/drafts/**'] }\n",
		})
		await mkdir(path.join(root, 'loop'))
		await symlink(root, path.join(root, 'loop/back'))
		const config = await loadConfig({ root })
		const docs = await discoverDocs(config)
		expect(docs.map(d => toPosix(path.relative(root, d)))).toEqual([
			'a.glimpse.md',
			'docs/b.glimpse.md',
		])
	})

	it('matches **, single-segment *, ?, {a,b}, ./ prefixes, and regex metacharacters', async () => {
		const root = await createProject({
			'root.glimpse.md': '',
			'deep/er/nested.glimpse.md': '',
			'docs/top.md': '',
			'docs/sub/inner.md': '',
			'src/a/b.md': '',
			'a/1.md': '',
			'b/x.md': '',
			'b/xy.md': '',
			'c/x.md': '',
			'special/(x).md': '',
			'special/x.md': '',
			'glimpse.config.mjs': [
				'export default {',
				'	include: [',
				"		'**/*.glimpse.md',",
				"		'docs/*.md',",
				"		'src/**',",
				"		'{a,b}/?.md',",
				"		'./special/(x).md',",
				'	],',
				'}',
			].join('\n'),
		})
		const docs = await discoverDocs(await loadConfig({ root }))
		expect(docs.map(d => toPosix(path.relative(root, d)))).toEqual([
			'a/1.md',
			'b/x.md',
			'deep/er/nested.glimpse.md',
			'docs/top.md',
			'root.glimpse.md',
			'special/(x).md',
			'src/a/b.md',
		])
	})

	it('normalizes Windows separators in include and exclude globs', async () => {
		const root = await createProject({
			'stories/show.glimpse.md': '',
			'stories/draft.glimpse.md': '',
			'stories/sub/nested.glimpse.md': '',
		})
		const docs = await discoverDocs({
			...(await loadConfig({ root })),
			include: ['stories\\*.glimpse.md'],
			exclude: ['.\\stories\\draft.*'],
		})
		expect(docs).toEqual([path.join(root, 'stories/show.glimpse.md')])
	})

	it('rejects unbalanced braces in include globs', async () => {
		const root = await createProject({
			'a.md': '',
			'glimpse.config.mjs': "export default { include: ['{a,b/*.md'] }\n",
		})
		await expect(discoverDocs(await loadConfig({ root }))).rejects.toThrow(/Unbalanced "\{"/)
	})

	it('discovers root index.glimpse.md independently of include, respects exclude, and keeps nested index.glimpse.md as ordinary docs', async () => {
		const root = await createProject({
			'index.glimpse.md': '# Home\n',
			'packages/ui/index.glimpse.md': '# Nested\n',
			'packages/ui/Button.glimpse.md': '# Button\n',
			'glimpse.config.mjs': "export default { include: ['packages/**/*.glimpse.md'] }\n",
		})
		const config = await loadConfig({ root })
		const home = await discoverHome(config)
		expect(home).toBe(path.join(root, 'index.glimpse.md'))
		const docs = await discoverDocs(config)
		expect(docs.map(d => toPosix(path.relative(root, d)))).toEqual([
			'packages/ui/Button.glimpse.md',
			'packages/ui/index.glimpse.md',
		])

		const excludedRoot = await createProject({
			'index.glimpse.md': '# Home\n',
			'glimpse.config.mjs': "export default { exclude: ['index.glimpse.md'] }\n",
		})
		expect(await discoverHome(await loadConfig({ root: excludedRoot }))).toBeNull()
	})
})

async function variants(files: Record<string, string>, src: string, configSource?: string) {
	const root = await createProject({
		...files,
		...(configSource ? { 'glimpse.config.mjs': configSource } : {}),
	})
	const config = await loadConfig({ root })
	return (await discoverVariants(path.join(root, src), config)).map(v => [
		v.framework,
		v.relFile,
		!!v.renderer,
	])
}

describe('discoverVariants', () => {
	it('discovers sibling variants by convention, live renderers first', async () => {
		expect(
			await variants(
				{
					'ex/Basic.react.tsx': '',
					'ex/Basic.wc.ts': '',
					'ex/Basic.vue': '',
					'ex/Basic.html': '',
					'ex/Basic.test.tsx': '',
					'ex/BasicOther.tsx': '',
				},
				'ex/Basic',
			),
		).toEqual([
			['react', 'ex/Basic.react.tsx', true],
			['wc', 'ex/Basic.wc.ts', true],
			['html', 'ex/Basic.html', true],
			['vue', 'ex/Basic.vue', false],
		])
	})

	it('discovers index files inside a framework directory', async () => {
		expect(
			await variants({ 'ex/Basic/index.tsx': '', 'ex/Basic/index.js': '' }, 'ex/Basic'),
		).toEqual([
			['react', 'ex/Basic/index.tsx', true],
			['wc', 'ex/Basic/index.js', true],
		])
	})

	it('accepts an explicit file and lets configured renderers make code-only frameworks live', async () => {
		const config =
			"export default { renderers: [{ id: 'vue', extensions: ['.vue'], module: './vue-renderer.js' }] }\n"
		expect(
			await variants({ 'ex/Basic.vue': '', 'vue-renderer.js': '' }, 'ex/Basic', config),
		).toEqual([['vue', 'ex/Basic.vue', true]])
	})

	it('rejects ambiguous, missing, and escaping variants', async () => {
		await expect(
			variants({ 'ex/Basic.tsx': '', 'ex/Basic.react.tsx': '' }, 'ex/Basic'),
		).rejects.toThrow(/Ambiguous react variants/)
		await expect(variants({ 'ex/Other.tsx': '' }, 'ex/Basic')).rejects.toThrow(
			/No example files found/,
		)
		const outside = await createProject({ 'Secret.tsx': '' })
		const root = await createProject({ 'ex/.keep': '' })
		await symlink(path.join(outside, 'Secret.tsx'), path.join(root, 'ex/Basic.tsx'))
		await expect(
			discoverVariants(path.join(root, 'ex/Basic'), await loadConfig({ root })),
		).rejects.toThrow(/outside the project root/)
	})

	it('discovers framework subdirectories alongside the other layouts', async () => {
		expect(
			await variants(
				{
					'examples/react/Basic.tsx': '',
					'examples/wc/Basic.ts': '',
					'examples/vue/Basic.vue': '',
					'examples/react/Other.tsx': '',
					'examples/wc/Basic.tsx': '',
				},
				'examples/Basic',
			),
		).toEqual([
			['react', 'examples/react/Basic.tsx', true],
			['wc', 'examples/wc/Basic.ts', true],
			['vue', 'examples/vue/Basic.vue', false],
		])
		await expect(
			variants({ 'examples/Basic.tsx': '', 'examples/react/Basic.tsx': '' }, 'examples/Basic'),
		).rejects.toThrow(/Ambiguous react variants/)
		const outside = await createProject({ 'Basic.tsx': '' })
		const root = await createProject({ 'examples/.keep': '' })
		await symlink(outside, path.join(root, 'examples/react'))
		await expect(
			discoverVariants(path.join(root, 'examples/Basic'), await loadConfig({ root })),
		).rejects.toThrow(/outside the project root/)
	})

	it('accepts plain extensions inside framework folders', async () => {
		expect(
			await variants(
				{
					'examples/angular/Basic.ts': '',
					'examples/html/Basic.htm': '',
				},
				'examples/Basic',
			),
		).toEqual([
			['html', 'examples/html/Basic.htm', true],
			['angular', 'examples/angular/Basic.ts', false],
		])
	})
})
