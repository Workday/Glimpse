import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { createProjectTypeResolver, extractControls } from '../src/controls.js'
import { renderDocMarkdown } from '../src/llms.js'
import { loadProject } from '../src/project.js'
import { pickExport } from '../src/renderers/contract.js'
import { createProject } from './helpers.js'

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('Expected defined value')
	return value
}

async function importModule(file: string): Promise<Record<string, unknown>> {
	const mod: unknown = await import(pathToFileURL(file).href)
	if (typeof mod !== 'object' || mod === null) throw new Error(`not a module: ${file}`)
	return { ...mod }
}

describe('extractControls', () => {
	it('reads destructured defaults and literal unions from a same-file props alias', () => {
		const source = `
			type Size = 'sm' | 'md' | 'lg'
			interface Base { disabled?: boolean }
			interface Props extends Base { label?: string; size?: Size; count?: number; tone?: 'info' | 'danger' | undefined; onClick?: () => void; open?: true | false }
			export default function Button({ label = 'Save', size = 'md', count = -1, disabled = false, tone, onClick, open, ...rest }: Props) {
				return null
			}
		`
		expect(extractControls(source, 'Button.tsx')).toEqual([
			{ name: 'label', type: 'string', default: 'Save' },
			{ name: 'size', type: 'select', options: ['sm', 'md', 'lg'], default: 'md' },
			{ name: 'count', type: 'number', default: -1 },
			{ name: 'disabled', type: 'boolean', default: false },
			{ name: 'tone', type: 'select', options: ['info', 'danger'] },
			{ name: 'open', type: 'boolean' },
		])
	})

	it('handles arrow components typed via FC<Props>, memo wrappers, casts, and defaulted params', () => {
		expect(
			extractControls(
				`type Props = { variant?: 'a' | 'b' }
				const Card: React.FC<Props> = ({ variant = 'a' }) => null
				export default Card`,
				'Card.tsx',
			),
		).toEqual([{ name: 'variant', type: 'select', options: ['a', 'b'], default: 'a' }])
		expect(
			extractControls(
				`type V = 'x' | 'y'\nexport const Tag = memo(({ v = 'x' as V, text = \`hi\` }) => null)`,
				'Tag.tsx',
			),
		).toEqual([
			{ name: 'v', type: 'select', options: ['x', 'y'], default: 'x' },
			{ name: 'text', type: 'string', default: 'hi' },
		])
		expect(
			extractControls(
				`export default ({ size = 2, label = 'x' } = {}) => document.createElement('div')`,
				'Basic.js',
			),
		).toEqual([
			{ name: 'size', type: 'number', default: 2 },
			{ name: 'label', type: 'string', default: 'x' },
		])
	})

	it('narrows intersected props regardless of member order and drops incompatible types', () => {
		const source = "type P = {tone?: 'a' | 'b'; count: number; size: 'small' | 'large' | 'medium'}"
		for (const props of ['P & Wider', 'Wider & P']) {
			expect(
				extractControls(
					`${source}
				type Wider = {tone?: string; count: string; size: 'medium' | 'large'}
				export default function Button(props: ${props}) {}`,
					'Button.tsx',
				),
			).toEqual([
				{ name: 'tone', type: 'select', options: ['a', 'b'] },
				{ name: 'size', type: 'select', options: ['large', 'medium'] },
			])
		}
	})

	it('resolves local implementations and utility types through React wrappers', () => {
		const props = "type P = { tone?: 'a' | 'b'; unused?: number; label: string }"
		const tone = { name: 'tone', type: 'select', options: ['a', 'b'] }
		expect(
			extractControls(
				`${props}
			const Impl: React.FC<Pick<P, 'tone' | 'label'>> = props => null
			export default memo(Impl)`,
				'Button.tsx',
			),
		).toEqual([tone, { name: 'label', type: 'string' }])
		expect(
			extractControls(
				`${props}
			type Props = Omit<P, 'unused' | 'label'>
			const Button = React.memo(forwardRef<HTMLButtonElement, Props>(({tone = 'a'}, ref) => null))
			export default Button`,
				'Button.tsx',
			),
		).toEqual([{ ...tone, default: 'a' }])
		expect(
			extractControls(
				`${props}
			export default React.forwardRef<HTMLDivElement, Pick<P, 'tone'>>((props, ref) => null)`,
				'Button.tsx',
			),
		).toEqual([tone])
		expect(extractControls('const Impl = memo(Impl); export default Impl', 'Button.tsx')).toEqual(
			[],
		)
	})

	it('reads Web Component observedAttributes from the mounted export only', () => {
		const field = `export class XButton extends HTMLElement { static observedAttributes = ['label', 'href', 'SRC', 'srcdoc', 'OnClick', 'style', 'src', 'size'] as const }`
		const getter = `export default class extends HTMLElement { static get observedAttributes() { return ['open'] } }`
		const sideEffect = `class XTag extends HTMLElement { static observedAttributes = ['tone'] }\ncustomElements.define('x-tag', XTag)`
		expect(extractControls(field, 'Basic.wc.ts')).toEqual([
			{ name: 'label', type: 'string', attribute: true },
			{ name: 'size', type: 'string', attribute: true },
		])
		expect(extractControls(getter, 'Basic.wc.js')).toEqual([
			{ name: 'open', type: 'string', attribute: true },
		])
		expect(extractControls(sideEffect, 'Basic.ts')).toEqual([])
	})

	it('skips anything not statically obvious instead of guessing', () => {
		expect(extractControls('export default function A(props) { return null }', 'A.jsx')).toEqual([])
		expect(extractControls('export default function A({ items = [], label }) {}', 'A.jsx')).toEqual(
			[],
		)
		expect(
			extractControls('export default function A({ x = 1 + 1 }: { x?: Foreign }) {}', 'A.tsx'),
		).toEqual([])
		expect(extractControls('export default function (', 'Broken.tsx')).toEqual([])
		expect(extractControls('<template></template>', 'Basic.vue')).toEqual([])
	})

	it('picks the same export the renderers mount, and nothing for registration-only modules', async () => {
		const named = [
			"export function Zeta({ z = 'z' } = {}) { return z }",
			"export const label = 'not a component'",
			"function Alpha({ a = 'a' } = {}) { return a }",
			'export { Alpha as Beta }',
			"export function Gamma({ g = 'g' } = {}) { return g }",
		].join('\n')
		const registrationOnly =
			"customElements?.define?.('x-tag', class extends HTMLElement { static observedAttributes = ['tone'] })\n"
		const root = await createProject({ 'named.mjs': named, 'register.mjs': 'export {}\n' })
		const ns = await importModule(path.join(root, 'named.mjs'))
		expect(pickExport(ns)).toBe(ns['Beta'])
		expect(extractControls(named, 'named.js')).toEqual([
			{ name: 'a', type: 'string', default: 'a' },
		])
		const empty = await importModule(path.join(root, 'register.mjs'))
		expect(pickExport(empty)).toBeUndefined()
		expect(extractControls(registrationOnly, 'Basic.wc.js')).toEqual([])
	})

	it('treats `export { Zeta as default }` as the default export, like the runtime', async () => {
		const source = [
			"export function Alpha({ a = 'a' } = {}) { return a }",
			"function Zeta({ z = 'z' } = {}) { return z }",
			'export { Zeta as default }',
		].join('\n')
		const root = await createProject({ 'aliased.mjs': source })
		const ns = await importModule(path.join(root, 'aliased.mjs'))
		expect(pickExport(ns)).toBe(ns['default'])
		expect(ns['default']).toHaveProperty('name', 'Zeta')
		expect(extractControls(source, 'aliased.js')).toEqual([
			{ name: 'z', type: 'string', default: 'z' },
		])
	})

	it('ignores type-only exports such as `export type { Props as default }`', () => {
		const source = [
			'type Props = { label?: string }',
			'export type { Props as default }',
			"export function Demo({ label = 'hi' }: Props) { return label }",
		].join('\n')
		expect(extractControls(source, 'Demo.tsx')).toEqual([
			{ name: 'label', type: 'string', default: 'hi' },
		])
	})

	it('falls through from `export default interface Props {}` to the runtime component', () => {
		const source = [
			'export default interface Props { label?: string }',
			"export function Demo({ label = 'hi' }: Props) { return label }",
		].join('\n')
		expect(extractControls(source, 'Demo.tsx')).toEqual([
			{ name: 'label', type: 'string', default: 'hi' },
		])
	})

	it('extracts leading JSDoc descriptions while ignoring plain comments and @tags', () => {
		const source = `
			interface Props {
				/**
				 * Visible text label inside the trigger.
				 * Keeps multi-line summaries together.
				 * @default "Save"
				 */
				label?: string
				/* Plain block comment is ignored */
				size?: 'sm' | 'md'
				/*** Decorative comment is ignored */
				disabled?: boolean
				/** Number of retries. */
				retries?: number
			}
			export default function Demo({ label = 'Save', size = 'md', disabled = false, retries = 3 }: Props) {
				return null
			}
		`
		expect(extractControls(source, 'Demo.tsx')).toEqual([
			{
				name: 'label',
				type: 'string',
				default: 'Save',
				description: 'Visible text label inside the trigger. Keeps multi-line summaries together.',
			},
			{ name: 'size', type: 'select', options: ['sm', 'md'], default: 'md' },
			{ name: 'disabled', type: 'boolean', default: false },
			{ name: 'retries', type: 'number', default: 3, description: 'Number of retries.' },
		])
	})

	it('resolves one-hop relative imported prop types and JSDoc without chasing a second hop or escaping root', async () => {
		const root = await createProject({
			'src/types.ts': `
				export type DeepTone = 'a' | 'b'
			`,
			'src/Button.tsx': `
				import type { DeepTone } from './types.js'
				export type Size = 'sm' | 'md' | 'lg'
				interface BaseProps {
					/** Disables pointer and keyboard activation. */
					disabled?: boolean
				}
				export interface ButtonProps extends BaseProps {
					/** Button text shown to the user. */
					label?: string
					/** Visual size preset. */
					size?: Size
					deep?: DeepTone
					onClick?: () => void
				}
			`,
			'docs/examples/Basic.tsx': `
				import type { ButtonProps } from '../../src/Button.js'
				import { type Size as BtnSize } from '../../src/Button'
				export default function Basic({ label = 'Go', size = 'md' as BtnSize, disabled = false, deep, onClick }: ButtonProps) {
					return null
				}
			`,
			'docs/Button.glimpse.md': `---
title: Button
---

# Button

\`\`\`glimpse
src: ./examples/Basic
title: Basic
\`\`\`
`,
		})

		const resolver = createProjectTypeResolver(root)
		const exampleFile = path.join(root, 'docs/examples/Basic.tsx')
		expect(resolver('../../../etc/passwd', exampleFile)).toBeNull()

		const config = await loadConfig({ root })
		const project = await loadProject(config)
		const controls = project.examples[0]?.variants[0]?.controls
		expect(controls).toEqual([
			{
				name: 'label',
				type: 'string',
				default: 'Go',
				description: 'Button text shown to the user.',
			},
			{
				name: 'size',
				type: 'select',
				options: ['sm', 'md', 'lg'],
				default: 'md',
				description: 'Visual size preset.',
			},
			{
				name: 'disabled',
				type: 'boolean',
				default: false,
				description: 'Disables pointer and keyboard activation.',
			},
		])

		// JSDoc descriptions also flow into generated llms.txt / .md mirrors.
		const doc = must(project.docs[0])
		const md = renderDocMarkdown(doc, config)
		expect(md).toContain('Button text shown to the user.')
		expect(md).toContain('Visual size preset.')
	})

	it('falls back to defaults for unresolved imported/external types, handles cross-file intersections, and resolves dotted extensionless imports', async () => {
		const root = await createProject({
			'src/deep.ts': "export type DeepTone = 'a' | 'b'\n",
			'src/Button.types.ts': `
				import type { DeepTone } from './deep.js'
				export type Size = 'sm' | 'md' | 'lg'
				export interface ButtonProps {
					/** Visual size preset. */
					size?: Size
					/** Second-hop imported tone. */
					tone?: DeepTone
					/** Visible content. */
					children?: ReactNode
					onClick?: () => void
				}
			`,
			'docs/examples/Basic.tsx': `
				import type { ButtonProps } from '../../src/Button.types'
				type Size = 'xs' | 'xl'
				export default function Basic({
					size = 'md',
					tone = 'a',
					children = 'Save',
					onClick,
				}: ButtonProps & { size?: 'sm' | 'md' }) {
					return null
				}
			`,
			'docs/Button.glimpse.md': `---
title: Button
---

# Button

\`\`\`glimpse
src: ./examples/Basic
title: Basic
\`\`\`
`,
		})

		const config = await loadConfig({ root })
		const project = await loadProject(config)
		expect(project.examples[0]?.variants[0]?.controls).toEqual([
			{
				name: 'size',
				type: 'select',
				options: ['md', 'sm'],
				default: 'md',
				description: 'Visual size preset.',
			},
			{
				name: 'tone',
				type: 'string',
				default: 'a',
				description: 'Second-hop imported tone.',
			},
			{
				name: 'children',
				type: 'string',
				default: 'Save',
				description: 'Visible content.',
			},
		])
	})
})
