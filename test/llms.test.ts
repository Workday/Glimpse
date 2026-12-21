import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { renderDocMarkdown, renderLlmsTxt } from '../src/llms.js'
import { parseMarkdown } from '../src/markdown.js'
import { loadProject } from '../src/project.js'
import { LLMS_FILE, docMarkdownPath } from '../src/shell-data.js'
import { createProject } from './helpers.js'

const RICH_PROJECT = {
	'glimpse.config.mjs': "export default { skills: true, title: 'Widget UI' }\n",
	'docs/button.glimpse.md': [
		'---',
		'title: Button',
		'description: Trigger actions with keyboard and pointer support.',
		"package: '@acme/button'",
		'status: stable',
		'---',
		'',
		'# Button',
		'',
		'Buttons trigger immediate actions.',
		'',
		'## Basic usage',
		'',
		'Use the primary variant for the main action.',
		'',
		'```glimpse',
		'src: ./examples/Basic',
		'title: Basic button',
		'states:',
		'  Submit form:',
		'    - type:',
		'        text: "Ada"',
		'        into: "Name"',
		'    - click: "Save"',
		'    - drag: { target: Range, from: [0%, 50%], to: [75%, 50%] }',
		'    - press: Enter',
		'    - act: { ref: Toggle, action: setChecked, args: [true] }',
		'    - waitFor: "Saved"',
		'```',
		'',
		'````markdown',
		'```glimpse',
		'src: ./examples/LiteralFenceExample',
		'```',
		'````',
		'',
		'## Specifications',
		'',
		'```glimpse-spec',
		'from: ../spec/button.spec.tsx',
		'title: Button Specs',
		'```',
		'',
		'```glimpse-spec',
		'from: ../spec/empty.spec.ts',
		'title: Empty Specs',
		'```',
		'',
	].join('\n'),
	'docs/examples/Basic.tsx': [
		'interface Props {',
		"	variant?: 'primary' | 'secondary'",
		'	label?: string',
		'	disabled?: boolean',
		'}',
		"export default function Basic({ variant = 'primary', label = 'Save', disabled = false }: Props) {",
		'	const sample = "```inline```"',
		'	return <button data-variant={variant} disabled={disabled}>{label}{sample}</button>',
		'}',
		'',
	].join('\n'),
	'docs/examples/Basic.wc.ts': [
		'class BasicButton extends HTMLElement {',
		"	static observedAttributes = ['label', 'disabled']",
		'}',
		'export default BasicButton',
		'',
	].join('\n'),
	'docs/examples/Basic.html': '<button class="primary">Save</button>\n',
	'spec/button.spec.tsx': [
		"describe('Button', () => {",
		"	describe('Interactions', () => {",
		"		it('fires onClick on activation', () => {})",
		"		it.skip.each(['Enter', 'Space'])('ignores %s when disabled', () => {})",
		'	})',
		"	it.todo('announces loading state')",
		'})',
		'',
	].join('\n'),
	'spec/empty.spec.ts': 'export const helper = () => true\n',
	'skills/button-recipes/SKILL.md': [
		'---',
		'name: button-recipes',
		'description: Patterns for composing accessible buttons and toolbars.',
		'license: MIT',
		'---',
		'',
		'# Button Recipes',
		'',
		'Always provide an accessible name.',
		'',
	].join('\n'),
}

const read = (outDir: string, rel: string) => readFile(path.join(outDir, rel), 'utf8')

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('expected value')
	return value
}

describe('llms.txt and per-doc markdown generation', () => {
	it('emits llms.txt with component, skill, and machine-readable sections and respects basePath', async () => {
		const root = await createProject(RICH_PROJECT)
		const defaultConfig = await loadConfig({ root })
		const defaultBuild = await build(defaultConfig)

		const llms = await read(defaultBuild.outDir, LLMS_FILE)
		expect(llms).toContain('# Widget UI\n\n> Component documentation, live examples')
		expect(llms).toContain(
			'## Components\n\n- [Button](./docs/docs-button.md): Trigger actions with keyboard and pointer support.',
		)
		expect(llms).toContain(
			'## Skills\n\n- [Button Recipes](./docs/skill-button-recipes.md): Patterns for composing accessible buttons and toolbars.',
		)
		expect(llms).toContain('WebMCP')
		expect(llms).toContain('window.$glimpse.call')
		expect(llms).toContain('glimpse skill')
		expect(llms).toContain('## Machine-readable\n\n- [Glimpse Manifest](./glimpse-manifest.json):')
		expect(llms).not.toContain('Raw SKILL.md')
		expect(llms).not.toContain(root)

		const indexHtml = await read(defaultBuild.outDir, 'index.html')
		expect(indexHtml).toContain(
			'<link rel="alternate" type="text/plain" href="llms.txt" title="llms.txt">',
		)
		const docHtml = await read(defaultBuild.outDir, 'docs/docs-button.html')
		expect(docHtml).toContain(
			'<link rel="alternate" type="text/markdown" href="../docs/docs-button.md">',
		)

		const prefixedConfig = await loadConfig({ root, basePath: '/my-repo/' })
		const prefixedBuild = await build(prefixedConfig)
		const prefixedLlms = await read(prefixedBuild.outDir, LLMS_FILE)
		expect(prefixedLlms).toContain(
			'- [Button](/my-repo/docs/docs-button.md): Trigger actions with keyboard and pointer support.',
		)
		expect(prefixedLlms).toContain('- [Button Recipes](/my-repo/docs/skill-button-recipes.md):')
		expect(prefixedLlms).toContain('- [Glimpse Manifest](/my-repo/glimpse-manifest.json):')
		expect(prefixedLlms).not.toContain('Raw SKILL.md')

		const prefixedIndex = await read(prefixedBuild.outDir, 'index.html')
		expect(prefixedIndex).toContain(
			'<link rel="alternate" type="text/plain" href="/my-repo/llms.txt" title="llms.txt">',
		)
		const prefixedDocHtml = await read(prefixedBuild.outDir, 'docs/docs-button.html')
		expect(prefixedDocHtml).toContain(
			'<link rel="alternate" type="text/markdown" href="/my-repo/docs/docs-button.md">',
		)
	})

	it('emits rich self-contained markdown for component docs without leaking absolute paths', async () => {
		const root = await createProject({
			...RICH_PROJECT,
			'docs/examples/Basic.tsx':
				RICH_PROJECT['docs/examples/Basic.tsx'] + "\nimport './shared.css'",
			'docs/examples/Basic.wc.ts':
				RICH_PROJECT['docs/examples/Basic.wc.ts'] + "\nimport './shared.css'",
			'docs/examples/shared.css': '/* ``` */\n.shared { color: teal; }',
		})
		const { outDir } = await build(await loadConfig({ root }))
		const md = await read(outDir, docMarkdownPath('docs-button'))

		expect(md.startsWith('# Button\n')).toBe(true)
		expect(md.match(/^# Button$/gm)).toHaveLength(1)
		expect(md).toContain('> Trigger actions with keyboard and pointer support.')
		expect(md).toContain('- Package: `@acme/button`')
		expect(md).toContain('- status: stable')
		expect(md).toContain('- Source: `docs/button.glimpse.md`')
		expect(md).toContain('Buttons trigger immediate actions.')
		expect(md).toContain('## Basic usage')
		expect(md).toContain('Use the primary variant for the main action.')

		expect(md).toContain('### Example: Basic button')
		expect(md).toContain('#### React (`docs/examples/Basic.tsx`)')
		expect(md).toContain('````tsx\ninterface Props {')
		expect(md).toContain('const sample = "```inline```"')
		expect(md).toContain('#### Web Components (`docs/examples/Basic.wc.ts`)')
		expect(md).toContain('```ts\nclass BasicButton extends HTMLElement {')
		expect(md).toContain('#### HTML (`docs/examples/Basic.html`)')
		expect(md).toContain('```html\n<button class="primary">Save</button>\n```')

		expect(md).toContain('Controls:\n- `variant`: `"primary" | "secondary"` (default: "primary")')
		expect(md).toContain('- `label`: `string` (default: "Save")')
		expect(md).toContain('- `disabled`: `boolean` (default: false)')
		expect(md).toContain('- `label`: `string` (attribute)')
		expect(md).toContain('- `disabled`: `string` (attribute)')

		expect(md).toContain(
			'Interaction states:\n- **Submit form**: type "Ada" into "Name" -> click "Save" -> drag {"target":"Range","from":["0%","50%"],"to":["75%","50%"]} -> press "Enter" -> act {"ref":"Toggle","action":"setChecked","args":[true]} -> waitFor "Saved"',
		)

		expect(md).toContain('````markdown\n```glimpse\nsrc: ./examples/LiteralFenceExample\n```\n````')

		expect(md).toContain('### Specs: Button Specs (`spec/button.spec.tsx`) — 4 specs')
		expect(md).toContain(
			[
				'- Button',
				'  - Interactions',
				'    - fires onClick on activation',
				'    - ignores Enter when disabled (each, skip)',
				'    - ignores Space when disabled (each, skip)',
				'  - announces loading state (todo)',
			].join('\n'),
		)
		expect(md).toContain(
			'### Specs: Empty Specs (`spec/empty.spec.ts`) — 0 specs\n\nNo specifications found.',
		)

		expect(md.match(/\.shared \{ color: teal; \}/g)).toHaveLength(1)
		expect(md).toContain('### `docs/examples/shared.css`\n\n````css\n/* ``` */')
		expect(md).not.toContain(root)
	})

	it('matches examples and specs by source line even when nested fences precede top-level fences', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { title: 'Line\\nMatch' }\n",
			'docs/button.glimpse.md': [
				'# Button',
				'',
				'## Quoted',
				'',
				'> ```glimpse',
				'> src: ./examples/Quoted',
				'> title: Quoted Example',
				'> ```',
				'',
				'> ```glimpse-spec',
				'> from: ../spec/quoted.spec.ts',
				'> title: Quoted Specs',
				'> ```',
				'',
				'## Top Level',
				'',
				'~~~glimpse',
				'src: ./examples/TopLevel',
				'title: Top Level Example',
				'~~~',
				'',
				'   ```glimpse-spec',
				'   from: ../spec/top.spec.ts',
				'   title: Top Specs',
				'   ```',
				'',
				'```txt',
				'unclosed fence stays intact',
			].join('\n'),
			'docs/examples/Quoted.html': '<button>Quoted</button>\n',
			'docs/examples/TopLevel.html': '<button>Top</button>\n',
			'spec/quoted.spec.ts': "it('quoted case', () => {})\n",
			'spec/top.spec.ts': "it('top case', () => {})\n",
		})
		const config = await loadConfig({ root })
		const project = await loadProject(config)
		const llms = renderLlmsTxt(project, config)
		expect(llms).toContain(
			'# Line Match\n\n> Component documentation, live examples, and behavioral specifications for Line Match.',
		)

		const md = renderDocMarkdown(must(project.docs[0]))
		const topSection = md.indexOf('## Top Level')
		const topExample = md.indexOf('### Example: Top Level Example')
		const topSpec = md.indexOf('### Specs: Top Specs')
		const quotedExample = md.indexOf('### Example: Quoted Example')
		const quotedSpec = md.indexOf('### Specs: Quoted Specs')

		expect(topSection).toBeGreaterThan(-1)
		expect(topExample).toBeGreaterThan(topSection)
		expect(topSpec).toBeGreaterThan(topExample)
		expect(quotedExample).toBeGreaterThan(topSpec)
		expect(quotedSpec).toBeGreaterThan(quotedExample)
		expect(md).toContain('```txt\nunclosed fence stays intact')
	})

	it('rewrites project-root and relative doc links and images in emitted markdown while skipping code spans and fences', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64',
		)
		const root = await createProject({
			'glimpse.config.mjs': "export default { title: 'Links UI' }\n",
			'index.glimpse.md': '# Home\n\n[Card](/components/card/card.glimpse.md#usage)',
			'components/button/button.glimpse.md': [
				'# Button',
				'',
				'See [Card](../card/card.glimpse.md#usage) and ![Shot](./shot.png "Preview").',
				'[Root](/components/card/card.glimpse.md#usage)',
				'',
				'Keep `[Card](../card/card.glimpse.md)` and `![Shot](./shot.png)` untouched.',
				'',
				'```md',
				'[Card](../card/card.glimpse.md)',
				'![Shot](./shot.png)',
				'```',
				'',
			].join('\n'),
			'components/card/card.glimpse.md': '# Card\n\n## Usage\n\nCard docs.\n',
		})
		await writeFile(path.join(root, 'components/button/shot.png'), png)

		const defaultBuild = await build(await loadConfig({ root }))
		const defaultMd = await read(defaultBuild.outDir, docMarkdownPath('components-button-button'))
		expect(defaultMd).toContain(
			'See [Card](./components-card-card.md#usage) and ![Shot](../assets/md-shot-',
		)
		expect(defaultMd).toContain('.png "Preview").')
		expect(defaultMd).toContain(
			'Keep `[Card](../card/card.glimpse.md)` and `![Shot](./shot.png)` untouched.',
		)
		expect(defaultMd).toContain('```md\n[Card](../card/card.glimpse.md)\n![Shot](./shot.png)\n```')

		const prefixedBuild = await build(await loadConfig({ root, basePath: '/docs-site/' }))
		const prefixedMd = await read(prefixedBuild.outDir, docMarkdownPath('components-button-button'))
		expect(prefixedMd).toContain('[Root](/docs-site/docs/components-card-card.md#usage)')
		for (const page of ['index.html', 'docs/components-button-button.html']) {
			expect(await read(prefixedBuild.outDir, page)).toContain(
				'href="/docs-site/docs/components-card-card.html#usage"',
			)
		}
		expect(prefixedMd).toContain(
			'See [Card](/docs-site/docs/components-card-card.md#usage) and ![Shot](/docs-site/assets/md-shot-',
		)
	})

	it('rejects removed glimpse-api fences with a clear error', () => {
		expect(() => parseMarkdown('```glimpse-api\nfrom: ./Button.tsx\n```\n')).toThrow(
			/glimpse-api.*removed/i,
		)
	})

	it('preserves verbatim frontmatter and body for skill docs and omits empty sections in llms.txt', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: true, title: 'Skills Only' }\n",
			'skills/button-recipes/SKILL.md': RICH_PROJECT['skills/button-recipes/SKILL.md'],
		})
		const config = await loadConfig({ root })
		const project = await loadProject(config)

		const llms = renderLlmsTxt(project, config)
		expect(llms).not.toContain('## Components')
		expect(llms).toContain('## Skills')
		expect(llms).toContain('> Agent skills documentation for Skills Only.')

		const skillDoc = must(project.docs[0])
		const md = renderDocMarkdown(skillDoc)
		expect(md).toBe(RICH_PROJECT['skills/button-recipes/SKILL.md'])
	})

	it('emits index.md at site root with hero, expanded catalogs, and depth-0 links while keeping llms.txt complete', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64',
		)
		const root = await createProject({
			...RICH_PROJECT,
			'docs/card.glimpse.md': '---\ntitle: Card\ndescription: Surface container.\n---\n\n# Card\n',
			'index.glimpse.md': [
				'---',
				'eyebrow: Design System',
				'title: Widget Home',
				'description: Start building with Widget UI.',
				'install: npm install @acme/widget',
				'actions:',
				'  - label: Button',
				'    href: ./docs/button.glimpse.md',
				'  - label: Machine Index',
				'    href: llms.txt',
				'---',
				'',
				'See [Button](./docs/button.glimpse.md) and ![Logo](./logo.png).',
				'',
				'## Featured',
				'',
				'```glimpse-catalog',
				'kind: component',
				'include:',
				'  - docs/button.glimpse.md',
				'```',
				'',
				'```glimpse',
				'src: ./docs/examples/Basic',
				'title: Home Button',
				'```',
				'',
			].join('\n'),
		})
		await writeFile(path.join(root, 'logo.png'), png)

		const defaultBuild = await build(await loadConfig({ root }))
		const llms = await read(defaultBuild.outDir, LLMS_FILE)
		expect(llms).toContain('- [Home](./index.md): Start building with Widget UI.')
		// llms.txt stays complete even though index.glimpse.md curated only Button and omitted Skills
		expect(llms).toContain('- [Button](./docs/docs-button.md):')
		expect(llms).toContain('- [Card](./docs/docs-card.md): Surface container.')
		expect(llms).toContain('- [Button Recipes](./docs/skill-button-recipes.md):')

		const indexMd = await read(defaultBuild.outDir, 'index.md')
		expect(indexMd).toContain('# Widget Home')
		expect(indexMd).toContain('> Start building with Widget UI.')
		expect(indexMd).toContain('- Eyebrow: Design System')
		expect(indexMd).toContain('- Install: `npm install @acme/widget`')
		expect(indexMd).toContain('[Button](./docs/docs-button.md)')
		expect(indexMd).toContain('[Machine Index](./llms.txt)')
		expect(indexMd).toContain('See [Button](./docs/docs-button.md) and ![Logo](assets/md-logo-')
		expect(indexMd).toContain('### Example: Home Button')
		expect(indexMd).not.toContain('```glimpse-catalog')
		// Curated catalog only includes Button, not Card
		expect(indexMd).not.toContain('[Card](./docs/docs-card.md)')

		const prefixedBuild = await build(await loadConfig({ root, basePath: '/widgets/' }))
		const prefixedLlms = await read(prefixedBuild.outDir, LLMS_FILE)
		expect(prefixedLlms).toContain('- [Home](/widgets/index.md): Start building with Widget UI.')
		const prefixedIndexMd = await read(prefixedBuild.outDir, 'index.md')
		expect(prefixedIndexMd).toContain('[Button](/widgets/docs/docs-button.md)')
		expect(prefixedIndexMd).toContain('[Machine Index](/widgets/llms.txt)')
		expect(prefixedIndexMd).toContain('![Logo](/widgets/assets/md-logo-')
	})
})
