import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeBasePath } from '../src/base-path.js'
import { build } from '../src/build.js'
import { loadConfig, validateBasePath } from '../src/config.js'
import { ID_PATTERN, MAX_ID_LENGTH, boundId, shortHash } from '../src/ids.js'
import { decodePage, isShellData } from '../src/shell/page.js'
import { createProject } from './helpers.js'

const accepts = (fn: () => unknown) => {
	try {
		fn()
		return true
	} catch {
		return false
	}
}

describe('one basePath rule for build and shell', () => {
	const bases = [
		'/acme/',
		'/docs/acme/',
		'/my%20docs/',
		'/some%20repo/',
		'/a/b-c_d.e/',
		'/a?b/',
		'/a#b/',
		'/a%zz/',
		'/%FF/',
		'/%00/',
		'/%2e%2e/',
		'/a%2E%2e/',
		'/a%2fb/',
		'/a\\b/',
		'//evil.test/',
		'https://evil.test/',
		'/a//b/',
		'/./',
		'/../',
		'/a b/',
		'acme/',
		'/acme',
	]

	it.each(bases)('build and shell agree on %s', base => {
		const built = accepts(() => validateBasePath(base))
		const booted = decodePage({ doc: null, root: base, dataVersion: 'abc' }) !== null
		expect(booted).toBe(built)
		expect(normalizeBasePath(base) !== null).toBe(built)
	})

	it('accepts percent-encoded prefixes end to end', async () => {
		const root = await createProject({
			'button.glimpse.md': '# Button\n',
		})
		const { outDir } = await build(await loadConfig({ root, basePath: '/some%20repo/' }))
		const html = await readFile(path.join(outDir, 'docs/button.html'), 'utf8')
		const match = /<script type="application\/json" id="glimpse-page">(.*?)<\/script>/.exec(html)
		expect(decodePage(JSON.parse(must(must(match)[1])))).toMatchObject({
			doc: 'button',
			root: '/some%20repo/',
		})
	})
})

const fence = (title: string) => `\`\`\`glimpse\nsrc: ./Basic.wc.ts\ntitle: "${title}"\n\`\`\`\n`

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error('missing value')
	return value
}

function shellData(value: unknown) {
	if (!isShellData(value)) throw new Error('not shell data')
	return value
}

describe('bounded generated ids', () => {
	it('keeps short ids and deterministically truncates long ones with a source hash', () => {
		expect(boundId('button--basic', 'seed')).toBe('button--basic')
		const long = `a${'-b'.repeat(150)}`
		const bounded = boundId(long, 'docs/x.md#3')
		expect(bounded.length).toBeLessThanOrEqual(MAX_ID_LENGTH)
		expect(bounded).toMatch(ID_PATTERN)
		expect(bounded.endsWith(`-${shortHash('docs/x.md#3')}`)).toBe(true)
		expect(boundId(long, 'docs/x.md#3')).toBe(bounded)
		expect(boundId(long, 'docs/x.md#9')).not.toBe(bounded)
	})

	it('builds valid, unique, shell-acceptable ids for very long doc and example names', async () => {
		const name = 'Extremely long component name '.repeat(12)
		const dir = 'nested-directory-name/'.repeat(8)
		const root = await createProject({
			[`${dir}${'very-long-file-name-'.repeat(6)}.glimpse.md`]: `# Doc\n\n${fence(name)}\n${fence(name)}\n${fence(`${name}2`)}`,
			[`${dir}Basic.wc.ts`]: "export default () => '<b>x</b>'\n",
		})
		const { outDir } = await build(await loadConfig({ root }))
		const data: unknown = JSON.parse(await readFile(path.join(outDir, 'glimpse-data.json'), 'utf8'))
		expect(isShellData(data)).toBe(true)
		const ids = Object.keys(shellData(data).examples)
		expect(ids).toHaveLength(3)
		expect(new Set(ids).size).toBe(3)
		for (const id of ids) {
			expect(id.length).toBeLessThanOrEqual(MAX_ID_LENGTH)
			expect(id).toMatch(ID_PATTERN)
		}
	})
})
