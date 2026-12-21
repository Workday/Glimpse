import { symlink } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractSpecDoc, extractSpecsFromSource, renderSpecDoc } from '../src/spec-doc.js'
import { createProject } from './helpers.js'

describe('extractSpecDoc', () => {
	it('extracts nested describe/context/suite blocks and it/test cases with modifiers', () => {
		const source = [
			"import { describe, it, test } from 'vitest'",
			"describe('Modal', () => {",
			"	context('when open', () => {",
			"		it('traps focus inside dialog', () => {})",
			"		it.skip('restores scroll position', () => {})",
			"		it.todo('supports nested drawers')",
			'	})',
			"	suite('keyboard navigation', () => {",
			"		test.each(['Escape', 'Tab'])('handles %s key', () => {})",
			'		test.each`',
			'			key',
			'			${"Enter"}',
			'		`(`activates on $key`, () => {})',
			"		xit('legacy shortcut', () => {})",
			'	})',
			'})',
		].join('\n')

		expect(extractSpecsFromSource(source, 'modal.spec.ts')).toEqual([
			{
				kind: 'suite',
				title: 'Modal',
				status: 'active',
				children: [
					{
						kind: 'suite',
						title: 'when open',
						status: 'active',
						children: [
							{ kind: 'case', title: 'traps focus inside dialog', status: 'active' },
							{ kind: 'case', title: 'restores scroll position', status: 'skip' },
							{ kind: 'case', title: 'supports nested drawers', status: 'todo' },
						],
					},
					{
						kind: 'suite',
						title: 'keyboard navigation',
						status: 'active',
						children: [
							{ kind: 'case', title: 'handles Escape key', status: 'active', each: true },
							{ kind: 'case', title: 'handles Tab key', status: 'active', each: true },
							{ kind: 'case', title: 'activates on $key', status: 'active', each: true },
							{ kind: 'case', title: 'legacy shortcut', status: 'skip' },
						],
					},
				],
			},
		])
	})

	it('marks conditional specs skipped only for decisive boolean literals', () => {
		const source = [
			"it.skipIf(true)('disabled', () => {})",
			"it.runIf(false)('unavailable', () => {})",
			"test.skipIf(false)('enabled', () => {})",
			"test.runIf(true)('available', () => {})",
			"describe.skipIf(true)('legacy', () => it('renders', () => {}))",
			"describe.runIf(isSupported)('conditional', () => {})",
		].join('\n')
		expect(extractSpecsFromSource(source, 'conditional.spec.ts')).toEqual([
			{ kind: 'case', title: 'disabled', status: 'skip' },
			{ kind: 'case', title: 'unavailable', status: 'skip' },
			{ kind: 'case', title: 'enabled', status: 'active' },
			{ kind: 'case', title: 'available', status: 'active' },
			{
				kind: 'suite',
				title: 'legacy',
				status: 'skip',
				children: [{ kind: 'case', title: 'renders', status: 'skip' }],
			},
			{ kind: 'suite', title: 'conditional', status: 'active', children: [] },
		])
	})

	it('renders each literal row as a case and inherits skipped suites through nested groups', async () => {
		const root = await createProject({
			'button.spec.ts': [
				"describe.skip('Button', () => {",
				"  describe('Keys', () => it.each([['Enter', 1], ['<Tab>', 2]])('press %s %d times', () => {}))",
				"  it('focuses', () => {})",
				'})',
				"it.each([{name: 'Save'}, {name: 'Send'}])('click $name', () => {})",
				"it.each(keys)('release %s', () => {})",
				"it.each([])('no rows', () => {})",
			].join('\n'),
		})
		const doc = await extractSpecDoc({ root, docDir: root, from: 'button.spec.ts' })
		expect(doc.total).toBe(6)
		const html = renderSpecDoc(doc)
		expect(html).toContain('6 specs')
		expect(html.match(/class="glimpse-spec-case" data-status="skip"/g)).toHaveLength(3)
		expect(html).toContain('press Enter 1 times')
		expect(html).toContain('press &lt;Tab&gt; 2 times')
		expect(html).toContain('click Save')
		expect(html).toContain('click Send')
		expect(html).toContain('release …')
		expect(html).not.toContain('%s')
		expect(html).not.toContain('no rows')
	})

	it('filters top-level suites case-insensitively and counts matching specs', async () => {
		const root = await createProject({
			'spec/scales.spec.ts': [
				"describe('isContinuousXScale', () => {",
				"	it('treats band as categorical', () => {})",
				"	it('treats time as continuous', () => {})",
				'})',
				"describe('formatTick', () => {",
				"	it('formats compact numbers', () => {})",
				'})',
			].join('\n'),
		})

		const all = await extractSpecDoc({
			root,
			docDir: path.join(root, 'stories'),
			from: '../spec/scales.spec.ts',
			title: 'Scale Specifications',
		})
		expect(all.title).toBe('Scale Specifications')
		expect(all.source).toBe('spec/scales.spec.ts')
		expect(all.total).toBe(3)
		expect(all.nodes).toHaveLength(2)

		const filtered = await extractSpecDoc({
			root,
			docDir: path.join(root, 'stories'),
			from: '../spec/scales.spec.ts',
			filter: 'CONTINUOUS',
		})
		expect(filtered.title).toBe('scales.spec.ts')
		expect(filtered.total).toBe(2)
		expect(filtered.nodes.map(n => n.title)).toEqual(['isContinuousXScale'])
	})

	it('handles template literals with interpolations and string concatenation', () => {
		const source = [
			'const kind = "primary"',
			'describe(`${kind} ` + "button", () => {',
			'	it(`renders ${kind} styles`, () => {})',
			'})',
		].join('\n')

		expect(extractSpecsFromSource(source, 'btn.spec.ts')).toEqual([
			{
				kind: 'suite',
				title: '${kind} button',
				status: 'active',
				children: [{ kind: 'case', title: 'renders ${kind} styles', status: 'active' }],
			},
		])
	})

	it('rejects path traversal and symlinks escaping the project root', async () => {
		const outside = await createProject({
			'evil.spec.ts': "describe('Evil', () => { it('leaks', () => {}) })\n",
		})
		const root = await createProject({
			'spec/ok.spec.ts': "describe('Ok', () => { it('passes', () => {}) })\n",
		})
		await symlink(path.join(outside, 'evil.spec.ts'), path.join(root, 'spec/leak.spec.ts'))

		await expect(
			extractSpecDoc({
				root,
				docDir: root,
				from: path.relative(root, path.join(outside, 'evil.spec.ts')),
			}),
		).rejects.toThrow(/escapes the project root/)

		await expect(
			extractSpecDoc({
				root,
				docDir: root,
				from: './spec/leak.spec.ts',
			}),
		).rejects.toThrow(/resolves outside the project root/)
	})

	it('renders accessible nested lists with spec count badge and HTML escaping', () => {
		const html = renderSpecDoc({
			title: '<Specs>',
			source: 'spec/index.spec.ts',
			total: 2,
			nodes: [
				{
					kind: 'suite',
					title: 'BroadcastManager',
					status: 'active',
					children: [
						{ kind: 'case', title: 'opens <channel>', status: 'active' },
						{ kind: 'case', title: 'pending work', status: 'todo' },
					],
				},
			],
			files: [],
		})
		expect(html).toContain('<section class="glimpse-spec" aria-label="&lt;Specs&gt;">')
		expect(html).toContain('<span class="glimpse-spec-count mono">2 specs</span>')
		expect(html).toContain('opens &lt;channel&gt;')
		expect(html).toContain('<span class="glimpse-spec-pill" data-kind="todo">todo</span>')
		expect(html).not.toContain('<channel>')
	})
})
