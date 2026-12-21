import { access, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { detectProject, init } from '../src/init.js'
import { parseMarkdown } from '../src/markdown.js'
import { parseSkill } from '../src/skill.js'
import { createProject, writeProject } from './helpers.js'

const isolatedDirs: string[] = []
afterAll(() =>
	Promise.all(isolatedDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))),
)

async function createIsolatedProject(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'glimpse-init-'))
	isolatedDirs.push(root)
	await writeProject(root, files)
	return root
}

const exists = (file: string) =>
	access(file).then(
		() => true,
		() => false,
	)

describe('glimpse init', () => {
	it('detects React + TypeScript from package.json and tsconfig.json', async () => {
		const withTsconfig = await createIsolatedProject({
			'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			'tsconfig.json': '{}',
		})
		expect(await detectProject(withTsconfig)).toEqual({
			framework: 'react',
			typescript: true,
			needsReactTypes: true,
		})

		const withTsDep = await createIsolatedProject({
			'package.json': JSON.stringify({
				peerDependencies: { react: '>=18' },
				devDependencies: { typescript: '^5.0.0' },
			}),
		})
		const starter = await init({ root: withTsDep })
		expect(starter.needsReactTypes).toBe(true)
		expect(starter.files).toContain('docs/examples/Basic.tsx')
		expect(await exists(path.join(withTsDep, 'tsconfig.json'))).toBe(false)

		for (const pkg of [
			{
				dependencies: { react: '^18.3.0', '@types/react': '^18.0.0' },
				devDependencies: { typescript: '^5.0.0' },
			},
			{
				dependencies: { react: '^18.3.0' },
				devDependencies: { typescript: '^5.0.0', '@types/react': '^18.0.0' },
			},
			{
				dependencies: { react: '^18.3.0' },
				devDependencies: { typescript: '^5.0.0' },
				peerDependencies: { '@types/react': '>=18' },
			},
		]) {
			const withTypes = await createIsolatedProject({ 'package.json': JSON.stringify(pkg) })
			expect(await detectProject(withTypes)).toEqual({ framework: 'react', typescript: true })
		}

		const monorepo = await createIsolatedProject({
			'node_modules/@types/react/package.json': JSON.stringify({ name: '@types/react' }),
			'packages/ui/package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			'packages/ui/tsconfig.json': '{}',
		})
		expect(await detectProject(path.join(monorepo, 'packages/ui'))).toEqual({
			framework: 'react',
			typescript: true,
		})
	})

	it('detects React JS, Web Components TS, and Web Components JS fallbacks', async () => {
		const reactJs = await createProject({
			'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
		})
		expect(await detectProject(reactJs)).toEqual({ framework: 'react', typescript: false })

		const wcTs = await createProject({
			'package.json': JSON.stringify({ devDependencies: { typescript: '^5.0.0' } }),
		})
		expect(await detectProject(wcTs)).toEqual({ framework: 'wc', typescript: true })

		const emptyDir = await createProject({})
		expect(await detectProject(emptyDir)).toEqual({ framework: 'wc', typescript: false })

		const brokenPkg = await createProject({ 'package.json': '{not json' })
		expect(await detectProject(brokenPkg)).toEqual({ framework: 'wc', typescript: false })
	})

	it('refuses to overwrite existing files unless force is true', async () => {
		const root = await createProject({
			'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			'tsconfig.json': '{}',
			'docs/Button.glimpse.md': '# Custom\n',
		})

		await expect(init({ root })).rejects.toThrow(
			/Refusing to overwrite existing file: docs\/Button\.glimpse\.md \(pass --force to overwrite\)/,
		)
		expect(await exists(path.join(root, 'docs/examples/Basic.tsx'))).toBe(false)
		expect(await readFile(path.join(root, 'docs/Button.glimpse.md'), 'utf8')).toBe('# Custom\n')

		const forced = await init({ root, force: true })
		expect(forced.files).toEqual(['docs/Button.glimpse.md', 'docs/examples/Basic.tsx'])
		expect(await readFile(path.join(root, 'docs/Button.glimpse.md'), 'utf8')).toContain(
			'src: ./examples/Basic',
		)
	})

	it('does not leave partial files when only the example file already exists', async () => {
		const root = await createProject({
			'docs/examples/Basic.wc.js': '// existing\n',
		})

		await expect(init({ root })).rejects.toThrow(
			/Refusing to overwrite existing file: docs\/examples\/Basic\.wc\.js/,
		)
		expect(await exists(path.join(root, 'docs/Button.glimpse.md'))).toBe(false)
	})

	it('rejects symlinked docs directories escaping the project root', async () => {
		const outside = await createProject({})
		const root = await createProject({})
		await symlink(outside, path.join(root, 'docs'))

		await expect(init({ root, force: true })).rejects.toThrow(/resolves outside the project root/)
		expect(await exists(path.join(outside, 'Button.glimpse.md'))).toBe(false)
	})

	it('rejects overwriting a symlink target even with force', async () => {
		const root = await createProject({ 'real.md': '# Real\n' })
		await mkdir(path.join(root, 'docs'), { recursive: true })
		await symlink(path.join(root, 'real.md'), path.join(root, 'docs/Button.glimpse.md'))

		await expect(init({ root, force: true })).rejects.toThrow(/not a regular file/)
		expect(await readFile(path.join(root, 'real.md'), 'utf8')).toBe('# Real\n')
	})

	it.each<{
		label: string
		files: Record<string, string>
		expectedExample: string
		expectedFramework: string
		expectedControls: string[]
	}>([
		{
			label: 'React TSX',
			files: {
				'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
				'tsconfig.json': '{}',
			},
			expectedExample: 'docs/examples/Basic.tsx',
			expectedFramework: 'react',
			expectedControls: ['label', 'variant', 'disabled'],
		},
		{
			label: 'React JSX',
			files: {
				'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			},
			expectedExample: 'docs/examples/Basic.jsx',
			expectedFramework: 'react',
			expectedControls: ['label', 'disabled'],
		},
		{
			label: 'Web Components TS',
			files: {
				'tsconfig.json': '{}',
			},
			expectedExample: 'docs/examples/Basic.wc.ts',
			expectedFramework: 'wc',
			expectedControls: ['label', 'variant', 'disabled'],
		},
		{
			label: 'Web Components JS',
			files: {},
			expectedExample: 'docs/examples/Basic.wc.js',
			expectedFramework: 'wc',
			expectedControls: ['label', 'disabled'],
		},
	])(
		'scaffolds a runnable $label starter that builds with Glimpse',
		async ({ files, expectedExample, expectedFramework, expectedControls }) => {
			const root = await createProject(files)
			const scaffolded = await init({ root })
			expect(scaffolded.files).toEqual(['docs/Button.glimpse.md', expectedExample])

			const config = await loadConfig({ root })
			const built = await build(config)
			expect(built.stats.docs).toBe(1)
			expect(built.stats.examples).toBe(1)
			expect(built.stats.liveVariants).toBe(1)

			const example = built.manifest.examples['docs-button--basic']
			expect(example?.primary).toBe(expectedFramework)
			expect(example?.states.map(state => state.name)).toEqual(['Clicked'])
			const variant = example?.variants[expectedFramework]
			expect(variant?.live).toBe(true)
			expect(variant?.controls.map(control => control.name)).toEqual(expectedControls)
		},
	)
})

describe('bundled Glimpse skill', () => {
	it('ships a valid Agent Skills SKILL.md document with intact section headings', async () => {
		const raw = await readFile(new URL('../skills/glimpse/SKILL.md', import.meta.url), 'utf8')
		const parsed = parseMarkdown(raw, { glimpseFences: false })
		const skill = parseSkill(parsed.frontmatter, 'glimpse')
		expect(skill.name).toBe('glimpse')
		expect(skill.description.length).toBeGreaterThan(20)
		const headings = parsed.headings.map(heading => heading.text)
		expect(headings).toEqual(
			expect.arrayContaining([
				'Install and initialize',
				'Authoring .glimpse.md docs',
				'glimpse fence keys',
				'Behavioral specs (glimpse-spec)',
				'Agent Skills docs (skills/*/SKILL.md)',
				'Zero-boilerplate examples and automatic controls',
				'Framework variant discovery',
				'Automatic controls (no DSL)',
				'Declarative states: interactions',
				'CLI commands and flags',
				'Optional configuration (glimpse.config.ts)',
				'Debugging common issues',
			]),
		)
	})

	it('ships a valid Storybook migration skill with all five phases in order', async () => {
		const name = 'glimpse-migrate-storybook'
		const raw = await readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
		const parsed = parseMarkdown(raw, { glimpseFences: false })
		const skill = parseSkill(parsed.frontmatter, name)
		expect(skill.name).toBe(name)
		expect(skill.description.length).toBeGreaterThan(20)
		expect(parsed.headings.filter(h => h.depth === 2).map(h => h.text)).toEqual([
			'Phase 1 — Audit the Storybook repository first',
			'Phase 2 — Write a phased plan and get sign-off',
			'Phase 3 — Set up Glimpse and pilot one component',
			'Phase 4 — Convert stories and MDX wave by wave',
			'Phase 5 — Verify coverage and retire Storybook',
		])
	})
})
