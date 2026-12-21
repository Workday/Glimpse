import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { extractControls } from '../src/controls.js'
import { pickExport } from '../src/renderers/contract.js'
import { createProject } from './helpers.js'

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
})
