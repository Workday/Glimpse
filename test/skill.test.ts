import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { build } from '../src/build.js'
import { loadConfig } from '../src/config.js'
import { type DevServer, startDevServer } from '../src/dev.js'
import { discoverDocs, discoverSkills } from '../src/discover.js'
import { toPosix } from '../src/paths.js'
import { loadProject } from '../src/project.js'
import { githubRepo, installCommand, parseSkill } from '../src/skill.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

let server: DevServer | undefined
afterEach(async () => {
	await server?.close()
	server = undefined
})

function httpGet(
	url: URL,
	rawPath: string,
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: url.hostname, port: url.port, path: rawPath, method: 'GET', agent: false },
			res => {
				let body = ''
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => (body += chunk))
				res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
			},
		)
		req.on('error', reject)
		req.end()
	})
}

function openEvents(
	url: URL,
): Promise<{ next(text: string, from?: number): Promise<void>; mark(): number }> {
	return new Promise((resolve, reject) => {
		let buffer = ''
		const waiters: { text: string; from: number; resolve: () => void }[] = []
		const req = request(
			{ host: url.hostname, port: url.port, path: '/__glimpse/events', agent: false },
			res => {
				if (res.headers['content-type'] !== 'text/event-stream') {
					reject(new Error('not an event stream'))
					return
				}
				res.setEncoding('utf8')
				res.on('data', (chunk: string) => {
					buffer += chunk
					for (let i = waiters.length - 1; i >= 0; i--) {
						const w = waiters[i]
						if (w && buffer.indexOf(w.text, w.from) !== -1) {
							waiters.splice(i, 1)
							w.resolve()
						}
					}
				})
				resolve({
					mark: () => buffer.length,
					next: (text, from = 0) =>
						buffer.indexOf(text, from) !== -1
							? Promise.resolve()
							: new Promise(done => {
									waiters.push({ text, from, resolve: done })
								}),
				})
			},
		)
		req.on('error', reject)
		req.end()
		onTestFinished(() => {
			req.destroy()
		})
	})
}

describe('parseSkill', () => {
	it('parses valid Agent Skills frontmatter including metadata', () => {
		const skill = parseSkill(
			{
				name: 'sol-loop',
				description: '  Run Sol review loop.  ',
				license: 'MIT',
				compatibility: 'Node 22+',
				'allowed-tools': 'Read Grep',
				metadata: {
					credit: 'https://github.com/t3dotgg/tstack/blob/main/skills/sol-loop/SKILL.md',
					install: 'npx skills add acme/ui --skill sol-loop',
				},
			},
			'sol-loop',
		)
		expect(skill).toEqual({
			name: 'sol-loop',
			description: 'Run Sol review loop.',
			license: 'MIT',
			compatibility: 'Node 22+',
			allowedTools: 'Read Grep',
			metadata: {
				credit: 'https://github.com/t3dotgg/tstack/blob/main/skills/sol-loop/SKILL.md',
				install: 'npx skills add acme/ui --skill sol-loop',
			},
		})
	})

	it('rejects invalid names, directory mismatch, missing description, and non-string metadata', () => {
		expect(() => parseSkill({ name: 'BadName', description: 'ok' }, 'BadName')).toThrow(/"name"/)
		expect(() => parseSkill({ name: 'a--b', description: 'ok' }, 'a--b')).toThrow(/"name"/)
		expect(() => parseSkill({ name: 'alpha', description: 'ok' }, 'beta')).toThrow(
			/parent directory "beta"/,
		)
		expect(() => parseSkill({ name: 'alpha', description: '   ' }, 'alpha')).toThrow(
			/"description" is required/,
		)
		expect(() => parseSkill({ name: 'alpha', description: 'a'.repeat(1025) }, 'alpha')).toThrow(
			/at most 1024/,
		)
		expect(() =>
			parseSkill({ name: 'alpha', description: 'ok', compatibility: 'x'.repeat(501) }, 'alpha'),
		).toThrow(/at most 500/)
		expect(() =>
			parseSkill({ name: 'alpha', description: 'ok', metadata: { version: 1 } }, 'alpha'),
		).toThrow(/"metadata\.version" must be a string/)
	})
})

describe('githubRepo and installCommand', () => {
	it('extracts owner/repo only from github.com specs', () => {
		expect(githubRepo('acme/ui')).toBe('acme/ui')
		expect(githubRepo('github:acme/ui')).toBe('acme/ui')
		expect(githubRepo('https://github.com/acme/ui.git')).toBe('acme/ui')
		expect(githubRepo('git+https://www.github.com/acme/ui/')).toBe('acme/ui')
		expect(githubRepo('git@github.com:acme/ui.git')).toBe('acme/ui')

		expect(githubRepo('https://ghe.example.com/org/ui.git')).toBeNull()
		expect(githubRepo('git@ghe.example.com:org/ui.git')).toBeNull()
		expect(githubRepo('https://gitlab.com/acme/ui')).toBeNull()
		expect(githubRepo('https://github.com/acme/ui?ref=main')).toBeNull()
		expect(githubRepo('https://github.com/acme/ui/tree/main')).toBeNull()
	})

	it('prefers metadata.install over inferred npx skills add', () => {
		const base = parseSkill({ name: 'sol-loop', description: 'ok' }, 'sol-loop')
		expect(installCommand(base, 'acme/ui')).toBe('npx skills add acme/ui --skill sol-loop')
		expect(installCommand(base, null)).toBeNull()

		const custom = parseSkill(
			{
				name: 'sol-loop',
				description: 'ok',
				metadata: { install: 'npx @acme/skills add org/ui --skill sol-loop' },
			},
			'sol-loop',
		)
		expect(installCommand(custom, 'acme/ui')).toBe('npx @acme/skills add org/ui --skill sol-loop')
	})
})

describe('discoverSkills', () => {
	it('discovers opted-in root and grouped skills independently of include, ignoring hidden agent dirs', async () => {
		const root = await createProject({
			'glimpse.config.mjs':
				"export default { skills: 'skills/**/SKILL.md', include: ['docs/**/*.glimpse.md'], exclude: ['**/ignored/**'] }\n",
			'docs/button.glimpse.md': '# Button\n',
			'skills/sol-loop/SKILL.md': '---\nname: sol-loop\ndescription: ok\n---\n',
			'skills/forms/acme-forms/SKILL.md': '---\nname: acme-forms\ndescription: ok\n---\n',
			'skills/ignored/hidden/SKILL.md': '---\nname: hidden\ndescription: ok\n---\n',
			'skills/.agents/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
			'skills/.codex/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
			'skills/.cursor/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
			'.cursor/skills/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
			'.claude/skills/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
			'.github/skills/internal/SKILL.md': '---\nname: internal\ndescription: ok\n---\n',
		})
		const config = await loadConfig({ root })
		const [docs, skills] = await Promise.all([discoverDocs(config), discoverSkills(config)])
		expect(docs.map(f => toPosix(path.relative(root, f)))).toEqual(['docs/button.glimpse.md'])
		expect(skills.map(f => toPosix(path.relative(root, f)))).toEqual([
			'skills/forms/acme-forms/SKILL.md',
			'skills/sol-loop/SKILL.md',
		])
	})
})

describe('skills build, link resolution, and dev serving', () => {
	it('emits raw SKILL.md verbatim, rewrites cross-doc links in HTML, and keeps glimpse fences literal', async () => {
		const rawTables = [
			'---',
			'name: table-tips',
			'description: Build tables.',
			'metadata:',
			'  credit: https://example.com/tables',
			'---',
			'',
			'# Table tips',
			'',
			'See [Button](../../docs/button.glimpse.md) and [Forms](../forms/form-tips/SKILL.md).',
			'',
			'```glimpse',
			'src: ./Missing.tsx',
			'```',
			'',
		].join('\n')
		const rawForms = '---\nname: form-tips\ndescription: Build forms.\n---\n\n# Form tips\n'
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			...BUTTON_PROJECT,
			'skills/table-tips/SKILL.md': rawTables,
			'skills/forms/form-tips/SKILL.md': rawForms,
		})
		const config = await loadConfig({ root })
		await build(config)

		expect(await readFile(path.join(config.outDir, 'skills/table-tips/SKILL.md'), 'utf8')).toBe(
			rawTables,
		)
		const html = await readFile(path.join(config.outDir, 'docs/skill-table-tips.html'), 'utf8')
		expect(html).toContain('href="../docs/docs-button.html"')
		expect(html).toContain('href="../docs/skill-form-tips.html"')
		expect(html).toContain('src: ./Missing.tsx')
		expect(html).not.toContain('glimpse-example')
	})

	it('fails on duplicate skill names across subfolders', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			'skills/dup/SKILL.md': '---\nname: dup\ndescription: First\n---\n',
			'skills/nested/dup/SKILL.md': '---\nname: dup\ndescription: Second\n---\n',
		})
		await expect(loadProject(await loadConfig({ root }))).rejects.toThrow(/both use the name "dup"/)
	})

	it('preserves deployed route links in component docs while keeping strict link checks on skills', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			'docs/button.glimpse.md':
				'# Button\n\nBack to [home](../index.html) or see [Tips](../skills/tips/SKILL.md).\n',
			'skills/tips/SKILL.md': '---\nname: tips\ndescription: ok\n---\n\n# Tips\n',
		})
		const project = await loadProject(await loadConfig({ root }), { strictLinks: true })
		const button = project.docs.find(d => d.kind === 'component')
		expect(button?.html).toContain('href="../index.html"')
		expect(button?.html).toContain('href="../docs/skill-tips.html"')
	})

	it('validates component files, local headings and cross-document fragments', async () => {
		const root = await createProject({
			'a.glimpse.md':
				'# Glimpse Doc\n\n[here](#glimpse-doc-1) [absent](#glimpse-doc) [missing](./gone.md) [cross](/b.glimpse.md#absent) [ok](./b.glimpse.md#usage)',
			'b.glimpse.md': '# Usage',
		})
		const config = await loadConfig({ root })
		await expect(loadProject(config)).rejects.toThrow(/3 broken links/)
		const { warnings, docs } = await loadProject(config, { strictLinks: false })
		expect(warnings).toHaveLength(3)
		expect(docs[0]?.headings[0]?.id).toBe('glimpse-doc-1')
	})

	it('fails strict builds on broken or root-escaping links and warns in non-strict mode', async () => {
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			'skills/broken/SKILL.md':
				'---\nname: broken\ndescription: ok\n---\n\n[miss](./nope.md) and [escape](../../../etc/passwd)\n',
		})
		const config = await loadConfig({ root })
		await expect(loadProject(config, { strictLinks: true })).rejects.toThrow(/2 broken links/)

		const project = await loadProject(config, { strictLinks: false })
		expect(project.warnings).toHaveLength(2)
		expect(project.docs[0]?.html).toContain('glimpse-broken-link')
	})

	it('serves raw SKILL.md with text/markdown in dev mode and rebuilds on skill edits', async () => {
		const initial = '---\nname: live-skill\ndescription: Initial.\n---\n\n# Live\n'
		const updated = '---\nname: live-skill\ndescription: Updated.\n---\n\n# Live v2\n'
		const root = await createProject({
			'glimpse.config.mjs': "export default { skills: 'skills/**/SKILL.md' }",
			...BUTTON_PROJECT,
			'skills/live-skill/SKILL.md': initial,
		})
		server = await startDevServer({ config: await loadConfig({ root }), port: 0 })
		const url = new URL(server.url)

		const events = await openEvents(url)
		const first = await httpGet(url, '/skills/live-skill/SKILL.md')
		expect(first.status).toBe(200)
		expect(first.headers['content-type']).toBe('text/markdown; charset=utf-8')
		expect(first.headers['x-content-type-options']).toBe('nosniff')
		expect(first.body).toBe(initial)

		const reload = events.next('event: reload', events.mark())
		await writeProject(root, { 'skills/live-skill/SKILL.md': updated })
		await reload
		expect((await httpGet(url, '/skills/live-skill/SKILL.md')).body).toBe(updated)
	})
})
