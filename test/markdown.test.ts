import { assert, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { renderDocPage, renderIndex } from '../src/html.js'
import { parseMarkdown, safeUrl } from '../src/markdown.js'
import { loadProject } from '../src/project.js'
import {
	MAX_STATES_PER_EXAMPLE,
	MAX_STATE_NAME_LENGTH,
	MAX_STATE_STEPS,
	decodeSteps,
} from '../src/runtime/protocol.js'
import { createProject } from './helpers.js'

describe('parseMarkdown', () => {
	it('reads frontmatter, titles, and unique heading ids', () => {
		const doc = parseMarkdown(
			'---\ntitle: Button\nstatus: beta\n---\n# Ignored\n## Usage\n## Usage\n## Usage-1\n## Usage-2\n## Usage\n',
		)
		expect(doc.frontmatter).toEqual({ title: 'Button', status: 'beta' })
		expect(doc.title).toBe('Button')
		expect(doc.headings.map(h => h.id)).toEqual([
			'ignored',
			'usage',
			'usage-1',
			'usage-1-1',
			'usage-2',
			'usage-3',
		])
		expect(parseMarkdown('# From *Heading*\n').title).toBe('From Heading')
	})

	it('reads BOM-prefixed frontmatter and preserves code identifiers in fallback titles', () => {
		const doc = parseMarkdown(
			'\uFEFF---\r\ntitle: ""\r\nstatus: beta\r\n---\r\n# *Lookup* `billing_id`',
		)
		expect(doc.frontmatter).toEqual({ status: 'beta' })
		expect(doc.title).toBe('Lookup billing_id')
		expect(doc.headings).toEqual([{ depth: 1, text: 'Lookup billing_id', id: 'lookup-billing-id' }])
		expect(parseMarkdown('---\ntitle: ""\n---\nBody').title).toBeUndefined()
	})

	it('keeps query strings in subpath doc links and emits escaped page metadata', async () => {
		const link = './Other.glimpse.md?tab=states&lang=en#usage'
		const root = await createProject({
			'Intro.glimpse.md': `---\ntitle: ""\ndescription: 'Use "A" & <B>'\n---\n# A & B\n[Next](${link})`,
			'Other.glimpse.md': '---\ntitle: ""\n---\n## Usage',
		})
		const config = {
			...(await loadConfig({ root, basePath: '/subpath/' })),
			title: 'Acme',
			description: 'Site & guide',
		}
		const { docs } = await loadProject(config)
		const [intro, other] = docs
		assert.isDefined(intro)
		assert.isDefined(other)
		expect(other.title).toBe('other')
		expect(intro.markdownLinks.get(link)).toBe('/subpath/docs/other.md?tab=states&lang=en#usage')
		const options = {
			config,
			dev: false,
			assets: { script: 'shell.js', style: 'shell.css', dataVersion: 'v' },
		}
		const html = renderDocPage(intro, docs, options)
		expect(html).toContain('href="/subpath/docs/other.html?tab=states&amp;lang=en#usage"')
		expect(html).toContain('<title>A &amp; B · Acme</title>')
		expect(html).toContain('<meta name="description" content="Use &quot;A&quot; &amp; &lt;B&gt;">')
		expect(html).toContain('<meta property="og:type" content="website">')
		expect(html).toContain('<meta property="og:site_name" content="Acme">')
		expect(html).toContain('<meta property="og:title" content="A &amp; B · Acme">')
		expect(html).toContain(
			'<meta property="og:description" content="Use &quot;A&quot; &amp; &lt;B&gt;">',
		)
		expect(html).toContain('<meta name="twitter:card" content="summary">')
		expect(html).toContain('<meta name="twitter:title" content="A &amp; B · Acme">')
		expect(html).toContain(
			'<meta name="twitter:description" content="Use &quot;A&quot; &amp; &lt;B&gt;">',
		)
		expect(renderIndex(docs, options)).toContain(
			'<meta name="description" content="Site &amp; guide">',
		)
		const noDescHtml = renderDocPage(other, docs, {
			...options,
			config: { ...config, description: undefined },
		})
		expect(noDescHtml).toContain('<meta property="og:type" content="website">')
		expect(noDescHtml).toContain('<meta property="og:site_name" content="Acme">')
		expect(noDescHtml).toContain('<meta property="og:title" content="other · Acme">')
		expect(noDescHtml).toContain('<meta name="twitter:card" content="summary">')
		expect(noDescHtml).not.toContain('name="description"')
		expect(noDescHtml).not.toContain('property="og:description"')

		const withSiteHtml = renderDocPage(intro, docs, {
			...options,
			config: {
				...config,
				siteUrl: 'https://example.com/ui',
				ogImage: 'https://example.com/ui/social.png',
			},
		})
		expect(withSiteHtml).toContain(
			'<link rel="canonical" href="https://example.com/ui/docs/intro.html">',
		)
		expect(withSiteHtml).toContain(
			'<meta property="og:url" content="https://example.com/ui/docs/intro.html">',
		)
		expect(withSiteHtml).toContain(
			'<meta property="og:image" content="https://example.com/ui/social.png">',
		)
		expect(withSiteHtml).toContain('<meta name="twitter:card" content="summary_large_image">')
		expect(withSiteHtml).toContain(
			'<meta name="twitter:image" content="https://example.com/ui/social.png">',
		)
		const indexWithSite = renderIndex(docs, {
			...options,
			config: { ...config, siteUrl: 'https://example.com/ui' },
		})
		expect(indexWithSite).toContain('<link rel="canonical" href="https://example.com/ui/">')
		expect(indexWithSite).toContain('<meta property="og:url" content="https://example.com/ui/">')
	})

	it('parses wrap: false on glimpse fences and rejects non-boolean wrap', () => {
		const parsed = parseMarkdown('```glimpse\nsrc: ./Basic\nwrap: false\n```\n')
		expect(parsed.fences[0]?.wrap).toBe(false)
		const wrapped = parseMarkdown('```glimpse\nsrc: ./Basic\nwrap: true\n```\n')
		expect(wrapped.fences[0]?.wrap).toBeUndefined()
		expect(() => parseMarkdown('```glimpse\nsrc: ./Basic\nwrap: "no"\n```\n')).toThrow(
			/"wrap" must be a boolean/,
		)
	})

	it('preserves keep-chomped trailing blank lines before the closing frontmatter delimiter', () => {
		const oneBlankLit = parseMarkdown('---\nnote: |+\n  hello\n\n---\n# Body\n')
		expect(oneBlankLit.frontmatter).toEqual({ note: 'hello\n\n' })

		const oneBlankFolded = parseMarkdown('---\nnote: >+\n  hello\n  world\n\n---\n# Body\n')
		expect(oneBlankFolded.frontmatter).toEqual({ note: 'hello world\n\n' })

		const noBlankLit = parseMarkdown('---\nnote: |+\n  hello\n---\n# Body\n')
		expect(noBlankLit.frontmatter).toEqual({ note: 'hello\n' })
	})

	it('renders block structure', () => {
		const { html } = parseMarkdown(
			[
				'Intro with `code`, **bold**, _em_, ~~gone~~ and [a link](./x.md "Title").',
				'',
				'- one',
				'- two',
				'  - nested',
				'',
				'3. three',
				'4. four',
				'',
				'> quoted',
				'',
				'| Prop | Default |',
				'| :--- | ---: |',
				'| `size` | md |',
				'',
				'---',
				'',
				'```ts',
				'const a = 1 < 2',
				'```',
			].join('\n'),
		)
		expect(html).toBe(
			[
				'<p>Intro with <code>code</code>, <strong>bold</strong>, <em>em</em>, <del>gone</del> and <a href="./x.md" title="Title">a link</a>.</p>',
				'<ul>',
				'<li>one</li>',
				'<li>two',
				'<ul>',
				'<li>nested</li>',
				'</ul></li>',
				'</ul>',
				'<ol start="3">',
				'<li>three</li>',
				'<li>four</li>',
				'</ol>',
				'<blockquote>',
				'<p>quoted</p>',
				'</blockquote>',
				'<div class="table-scroll" tabindex="0" role="region" aria-label="Table"><table>',
				'<thead>',
				'<tr><th style="text-align:left">Prop</th><th style="text-align:right">Default</th></tr>',
				'</thead>',
				'<tbody>',
				'<tr><td style="text-align:left"><code>size</code></td><td style="text-align:right">md</td></tr>',
				'</tbody>',
				'</table></div>',
				'<hr>',
				'<pre><code class="language-ts">const a = 1 &lt; 2',
				'</code></pre>',
				'',
			].join('\n'),
		)
	})

	it('escapes raw HTML and never emits script or unsafe URLs', () => {
		const { html } = parseMarkdown(
			[
				'<script>alert(1)</script>',
				'',
				'<img src=x onerror="alert(1)">',
				'',
				'[click](javascript:alert(1)) [tab](java\tscript:alert(1)) ![x](data:text/html,hi) <https://ok.test/a>',
				'',
				'```"><script>',
				'</code></pre><script>alert(1)</script>',
				'```',
			].join('\n'),
		)
		expect(html).not.toMatch(/<script|<img|onerror="|href="javascript|href="data/i)
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(html).toContain('<a href="https://ok.test/a">https://ok.test/a</a>')
		expect(html).toContain('<pre><code>&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;')
	})

	it('keeps author text from forging example placeholders', () => {
		const { html, fences, specFences } = parseMarkdown(
			[
				'<div class="glimpse-example" data-glimpse-example="0"></div>',
				'<div class="glimpse-spec-slot" data-glimpse-spec="0"></div>',
				'',
			].join('\n'),
		)
		expect(fences).toEqual([])
		expect(specFences).toEqual([])
		expect(html).not.toContain('<div')
	})

	it('restricts link URLs to http(s), mailto, and relative targets', () => {
		expect(safeUrl('https://a.test')).toBe('https://a.test')
		expect(safeUrl('mailto:a@b.test')).toBe('mailto:a@b.test')
		expect(safeUrl('../button.glimpse.md#usage')).toBe('../button.glimpse.md#usage')
		expect(safeUrl(' JaVaScRiPt:alert(1)')).toBeNull()
		expect(safeUrl('vbscript:x')).toBeNull()
	})
})

const doc = (body: string) => `# Title\n\n\`\`\`glimpse\n${body}\n\`\`\`\n`

describe('glimpse fences', () => {
	it('parses src, title, height, and declarative states into placeholders', () => {
		const parsed = parseMarkdown(
			doc(
				[
					'src: ./examples/Basic',
					'title: With icon',
					'height: 320',
					'links: simulate',
					'states:',
					'  Open modal:',
					'    - click: "Open"',
					'    - type: "hello"',
					'    - type: { into: "Name", text: "Ada" }',
					'    - drag:',
					'        target: "#plot"',
					'        from: [25.5%, 50%]',
					'        to: [100%, 0%]',
					'    - press: Enter',
					'    - act: { ref: Notify, action: setChecked, args: [true] }',
					'    - waitFor: "Saved"',
				].join('\n'),
			),
		)
		expect(parsed.html).toContain('<div class="glimpse-example" data-glimpse-example="0"></div>')
		expect(parsed.fences).toEqual([
			{
				line: 3,
				src: './examples/Basic',
				title: 'With icon',
				height: '320px',
				links: 'simulate',
				states: [
					{
						name: 'Open modal',
						steps: [
							{ click: 'Open' },
							{ type: { text: 'hello' } },
							{ type: { text: 'Ada', into: 'Name' } },
							{ drag: { target: '#plot', from: ['25.5%', '50%'], to: ['100%', '0%'] } },
							{ press: 'Enter' },
							{ act: { ref: 'Notify', action: 'setChecked', args: [true] } },
							{ waitFor: 'Saved' },
						],
					},
				],
			},
		])
	})

	it.each([
		['missing src', 'title: x', /"src" must be a non-empty string/],
		['unknown keys', 'src: ./a\nscript: x', /unknown key "script"/],
		['unknown link modes', 'src: ./a\nlinks: true', /"links" must be "simulate"/],
		['bad heights', 'src: ./a\nheight: 10vw; color: red', /"height" must be/],
		['unknown steps', 'src: ./a\nstates:\n  S:\n    - hover: x', /must have exactly one of/],
		[
			'multi-key steps',
			'src: ./a\nstates:\n  S:\n    - click: a\n      press: b',
			/exactly one of/,
		],
		['empty states', 'src: ./a\nstates:\n  S: []', /non-empty list/],
		['bad type steps', 'src: ./a\nstates:\n  S:\n    - type: { text: 1 }', /"type" needs/],
		['YAML errors with file lines', 'src: ./a\nsrc: ./b', /line 3: Duplicate key "src" \(line 5\)/],
	])('rejects %s', (_name, body, error) => {
		expect(() => parseMarkdown(doc(body))).toThrow(error)
	})
})

const fence = (count: number) =>
	`\`\`\`glimpse\nsrc: ./x\nstates:\n  Long:\n${'    - click: "Go"\n'.repeat(count)}\`\`\`\n`

const buildStates = (count: number) =>
	`\`\`\`glimpse\nsrc: ./x\nstates:\n${Array.from({ length: count }, (_, i) => `  State${i}:\n    - click: "Go"`).join('\n')}\n\`\`\`\n`

describe('interaction state limits', () => {
	it('accepts exactly as many steps as the canvas will replay, and no more', () => {
		expect(parseMarkdown(fence(MAX_STATE_STEPS)).fences[0]?.states[0]?.steps).toHaveLength(
			MAX_STATE_STEPS,
		)
		expect(
			decodeSteps(parseMarkdown(fence(MAX_STATE_STEPS)).fences[0]?.states[0]?.steps),
		).not.toBeNull()
		expect(() => parseMarkdown(fence(MAX_STATE_STEPS + 1))).toThrow(
			`state "Long" has ${MAX_STATE_STEPS + 1} steps (at most ${MAX_STATE_STEPS})`,
		)
	})

	it('enforces shared state count and state name length limits', () => {
		expect(parseMarkdown(buildStates(MAX_STATES_PER_EXAMPLE)).fences[0]?.states).toHaveLength(
			MAX_STATES_PER_EXAMPLE,
		)
		expect(() => parseMarkdown(buildStates(MAX_STATES_PER_EXAMPLE + 1))).toThrow(
			`example has ${MAX_STATES_PER_EXAMPLE + 1} states (at most ${MAX_STATES_PER_EXAMPLE})`,
		)
		const maxName = 'a'.repeat(MAX_STATE_NAME_LENGTH)
		expect(
			parseMarkdown(`\`\`\`glimpse\nsrc: ./x\nstates:\n  ${maxName}:\n    - click: "Go"\n\`\`\`\n`)
				.fences[0]?.states[0]?.name,
		).toBe(maxName)
		expect(() =>
			parseMarkdown(
				`\`\`\`glimpse\nsrc: ./x\nstates:\n  ${'a'.repeat(MAX_STATE_NAME_LENGTH + 1)}:\n    - click: "Go"\n\`\`\`\n`,
			),
		).toThrow(`state name must be 1-${MAX_STATE_NAME_LENGTH} characters`)
		expect(() =>
			parseMarkdown('```glimpse\nsrc: ./x\nstates:\n  "":\n    - click: "Go"\n```\n'),
		).toThrow(`state name must be 1-${MAX_STATE_NAME_LENGTH} characters`)
	})
})

describe('authored steps must be replayable', () => {
	it.each([
		[
			'oversized targets',
			`    - click: "${'x'.repeat(501)}"`,
			'target is longer than 500 characters',
		],
		[
			'oversized text',
			`    - type: "${'x'.repeat(10_001)}"`,
			'text is longer than 10000 characters',
		],
		[
			'drag coordinates outside the target',
			'    - drag: { target: Chart, from: [20%, 50%], to: [101%, 50%] }',
			'percentages between 0% and 100%',
		],
		[
			'act mappings the canvas cannot run',
			'    - act: { tool: toggle }',
			'"act" must be a target or { ref, action, args? }',
		],
	])('rejects %s at build time', (_name, step, message) => {
		expect(() =>
			parseMarkdown(`\`\`\`glimpse\nsrc: ./x\nstates:\n  S:\n${step}\n\`\`\`\n`),
		).toThrow(message)
	})
})

describe('glimpse-spec fences', () => {
	it('parses glimpse-spec fences into slots', () => {
		const parsed = parseMarkdown(
			[
				'# Header',
				'',
				'```glimpse-spec',
				'from: ../spec/header.spec.ts',
				'title: Header Specifications',
				'filter: keyboard',
				'```',
				'',
			].join('\n'),
		)
		expect(parsed.html).toContain('<div class="glimpse-spec-slot" data-glimpse-spec="0"></div>')
		expect(parsed.specFences).toEqual([
			{
				line: 3,
				from: '../spec/header.spec.ts',
				title: 'Header Specifications',
				filter: 'keyboard',
			},
		])
	})

	it('rejects invalid glimpse-spec fences', () => {
		expect(() => parseMarkdown('```glimpse-spec\ntitle: Specs\n```\n')).toThrow(
			/"from" must be a non-empty string/,
		)
		expect(() => parseMarkdown('```glimpse-spec\nfrom: ./a.spec.ts\nbad: true\n```\n')).toThrow(
			/unknown key "bad"/,
		)
	})
})

describe('glimpse-catalog fences', () => {
	it('parses glimpse-catalog fences only when catalogFences is enabled', () => {
		const source = [
			'# Home',
			'',
			'```glimpse-catalog',
			'kind: component',
			'layout: compact',
			'include:',
			'  - ./docs/b.glimpse.md',
			'  - docs/a.glimpse.md',
			'```',
			'',
		].join('\n')

		const onDoc = parseMarkdown(source)
		expect(onDoc.catalogFences).toEqual([])
		expect(onDoc.html).toContain('<pre><code class="language-glimpse-catalog">')

		const onHome = parseMarkdown(source, { catalogFences: true })
		expect(onHome.html).toContain(
			'<div class="glimpse-catalog-slot" data-glimpse-catalog="0"></div>',
		)
		expect(onHome.catalogFences).toEqual([
			{
				line: 3,
				kind: 'component',
				layout: 'compact',
				include: ['docs/b.glimpse.md', 'docs/a.glimpse.md'],
			},
		])

		const defaultGrid = parseMarkdown('```glimpse-catalog\nkind: skill\n```\n', {
			catalogFences: true,
		})
		expect(defaultGrid.catalogFences).toEqual([{ line: 1, kind: 'skill', layout: 'grid' }])
	})

	it('rejects invalid glimpse-catalog fences with line numbers', () => {
		expect(() =>
			parseMarkdown('```glimpse-catalog\nlayout: grid\n```\n', { catalogFences: true }),
		).toThrow(/line 1.*"kind" must be "component" or "skill"/)
		expect(() =>
			parseMarkdown('```glimpse-catalog\nkind: home\n```\n', { catalogFences: true }),
		).toThrow(/"kind" must be "component" or "skill"/)
		expect(() =>
			parseMarkdown('```glimpse-catalog\nkind: component\nlayout: table\n```\n', {
				catalogFences: true,
			}),
		).toThrow(/"layout" must be "grid" or "compact"/)
		expect(() =>
			parseMarkdown('```glimpse-catalog\nkind: component\nextra: true\n```\n', {
				catalogFences: true,
			}),
		).toThrow(/unknown key "extra"/)
		expect(() =>
			parseMarkdown('```glimpse-catalog\nkind: component\ninclude: []\n```\n', {
				catalogFences: true,
			}),
		).toThrow(/"include" must be a non-empty list/)
		expect(() =>
			parseMarkdown(
				'```glimpse-catalog\nkind: component\ninclude:\n  - docs/a.glimpse.md\n  - ./docs/a.glimpse.md\n```\n',
				{ catalogFences: true },
			),
		).toThrow(/duplicate doc/)
	})

	it('parses and validates specimen chrome option on glimpse fences', () => {
		const parsed = parseMarkdown('```glimpse\nsrc: ./Demo\nchrome: frameless\n```\n')
		expect(parsed.fences[0]?.chrome).toBe('frameless')

		const def = parseMarkdown('```glimpse\nsrc: ./Demo\nchrome: default\n```\n')
		expect(def.fences[0]?.chrome).toBe('default')

		expect(() => parseMarkdown('```glimpse\nsrc: ./Demo\nchrome: bare\n```\n')).toThrow(
			/"chrome" must be "default" or "frameless"/,
		)
	})
})
