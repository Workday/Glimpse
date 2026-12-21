import { describe, expect, it } from 'vitest'
import { parseYaml } from '../src/yaml.js'

describe('parseYaml', () => {
	it('parses nested mappings, sequences of mappings, and typed scalars', () => {
		const value = parseYaml(
			[
				'src: ./examples/Basic # trailing comment',
				'height: 240',
				'ratio: -1.5e2',
				'flag: true',
				'none: ~',
				'states:',
				'  "Open: modal":',
				'    - click: "Cancel"',
				'    - type: { into: Name, text: "hi, there" }',
				'  Closed:',
				'  - press: Escape',
				'tags: [a, "b c", 3]',
				"quote: 'it''s'",
				'url: http://x.test/a#b',
			].join('\n'),
		)
		expect(value).toEqual({
			src: './examples/Basic',
			height: 240,
			ratio: -150,
			flag: true,
			none: null,
			states: {
				'Open: modal': [{ click: 'Cancel' }, { type: { into: 'Name', text: 'hi, there' } }],
				Closed: [{ press: 'Escape' }],
			},
			tags: ['a', 'b c', 3],
			quote: "it's",
			url: 'http://x.test/a#b',
		})
	})

	it('strips comments after plain scalars and preserves hashes inside quoted values', () => {
		const source = [
			"title: It's ready # note",
			'width: 12" wide # note',
			'message: "say \\"hi\\" # keep" # note',
			'items:',
			"  - 'it''s #1' # note",
			`  - [don't, "keep # here", {'a # key': 'a # value'}] # note`,
		].join('\n')
		expect(parseYaml(source)).toEqual({
			title: "It's ready",
			width: '12" wide',
			message: 'say "hi" # keep',
			items: ["it's #1", ["don't", 'keep # here', { 'a # key': 'a # value' }]],
		})
	})

	it('parses literal and folded block scalars without interpreting their bodies', () => {
		expect(
			parseYaml('a: |\n  line one\n  # not a comment\n  ---\nb: >-\n  folded\n  text\n\n  para\n'),
		).toEqual({
			a: 'line one\n# not a comment\n---\n',
			b: 'folded text\npara',
		})
	})

	it('preserves more-indented lines in folded scalars and honors keep chomping (+)', () => {
		expect(
			parseYaml(
				[
					'folded: >-',
					'  intro',
					'  wrapped',
					'    indented one',
					'    indented two',
					'  outro',
					'kept: >+',
					'  hello',
					'  world',
					'',
					'lit: |+',
					'  line',
					'',
					'',
					'after: 1',
				].join('\n'),
			),
		).toEqual({
			folded: 'intro wrapped\n  indented one\n  indented two\noutro',
			kept: 'hello world\n\n',
			lit: 'line\n\n\n',
			after: 1,
		})
	})

	it('folds multi-line plain and quoted scalars', () => {
		expect(
			parseYaml(
				[
					'plain: first line',
					'  second line',
					'',
					'  new paragraph',
					"single: 'one",
					"  two''s",
					"  three'",
					'double: "a\\tb',
					'  c \\',
					'  d"',
					'firstLineBreak: "hello \\',
					'  world"',
					'nested:',
					'  key: value that',
					'    wraps',
					'after: 1',
				].join('\n'),
			),
		).toEqual({
			plain: 'first line second line\nnew paragraph',
			single: "one two's three",
			double: 'a\tb c d',
			firstLineBreak: 'hello world',
			nested: { key: 'value that wraps' },
			after: 1,
		})
	})

	it('decodes double-quoted escapes', () => {
		expect(parseYaml('s: "tab\\tnl\\n\\u00e9\\"q\\"\\ "')).toEqual({ s: 'tab\tnl\né"q" ' })
	})

	it('preserves escaped trailing whitespace on the first line of multiline double-quoted scalars', () => {
		expect(
			parseYaml(
				[
					'escapedSpace: "hello\\ ',
					'  world"',
					'escapedSpaceExtra: "hello\\   ',
					'  world"',
					'escapedTab: "hello\\\t',
					'  world"',
					'escapedSlashSpace: "hello\\\\ ',
					'  world"',
					'escapedSpaceThenBreak: "hello\\ \\',
					'  world"',
					'escapedSpaceBlankLine: "hello\\ ',
					'',
					'  world"',
					'items:',
					'  - "seq\\ ',
					'    item"',
				].join('\n'),
			),
		).toEqual({
			escapedSpace: 'hello  world',
			escapedSpaceExtra: 'hello  world',
			escapedTab: 'hello\t world',
			escapedSlashSpace: 'hello\\ world',
			escapedSpaceThenBreak: 'hello world',
			escapedSpaceBlankLine: 'hello \nworld',
			items: ['seq  item'],
		})
	})

	it.each([
		['duplicate keys', 'a: 1\na: 2', /Duplicate key "a" \(line 2\)/],
		['prototype keys', '__proto__: 1', /Forbidden key/],
		['flow prototype keys', 'a: { constructor: 1 }', /Forbidden key/],
		['tab indentation', 'a:\n\tb: 1', /Tabs are not allowed/],
		['anchors and aliases', 'a: &x 1', /Unsupported YAML syntax/],
		['bad indentation', 'a: 1\n   b: 2', /Unexpected indentation/],
		['unterminated strings', 'a: "open', /Unterminated quoted string/],
		['multiple documents', 'a: 1\n---\nb: 2', /Multiple documents/],
	])('rejects %s', (_name, source, error) => {
		expect(() => parseYaml(source)).toThrow(error)
	})

	it('reports line numbers relative to the enclosing file', () => {
		expect(() => parseYaml('a: 1\na: 2', 10)).toThrow(/line 11/)
	})
})
