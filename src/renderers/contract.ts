export type Props = Record<string, unknown>

export interface PreviewContext {
	container: HTMLElement
	framework: string
	exampleId: string
	props: Props
	theme: 'light' | 'dark'
	dir: 'ltr' | 'rtl'
}

export interface PreviewWrapperProps<TChildren = never> {
	children: TChildren
	framework: string
	exampleId: string
	props: Props
	theme: 'light' | 'dark'
	dir: 'ltr' | 'rtl'
}

export type PreviewCleanup = void | (() => void | Promise<void>)

export interface PreviewModule<TChildren = never> {
	/** React wrapper component rendered around React examples. */
	wrapReact?: (props: PreviewWrapperProps<TChildren>) => unknown
	/** Generic element wrapper `(element, context) => wrappedElement` for element renderers. */
	wrap?: (element: unknown, context: PreviewContext) => unknown
	/** Framework-agnostic setup hook run before mounting; may return a teardown function. */
	setup?: (context: PreviewContext) => PreviewCleanup | Promise<PreviewCleanup>
}

export interface MountContext {
	exampleId: string
	framework: string
	theme: 'light' | 'dark'
	dir: 'ltr' | 'rtl'
	preview?: PreviewModule | undefined
}

export interface Renderer<Handle = unknown> {
	id: string
	/** File suffixes this renderer claims, e.g. `.react.tsx`. Longest suffix wins. */
	extensions: readonly string[]
	mount(
		container: HTMLElement,
		mod: Record<string, unknown>,
		props: Props,
		context?: MountContext,
	): Handle | Promise<Handle>
	update(handle: Handle, props: Props, context?: MountContext): void | Promise<void>
	unmount(handle: Handle): void | Promise<void>
}

export function defineRenderer<Handle>(renderer: Renderer<Handle>): Renderer<Handle> {
	return renderer
}

export function definePreview<TChildren = never>(
	preview: PreviewModule<TChildren>,
): PreviewModule<TChildren> {
	return preview
}

export function pickExport(mod: Record<string, unknown>): unknown {
	if (mod['default'] !== undefined) return mod['default']
	const name = Object.keys(mod)
		.toSorted()
		.find(key => typeof mod[key] === 'function')
	return name === undefined ? undefined : mod[name]
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		typeof Reflect.get(value, 'then') === 'function'
	)
}

function isReactComponentLike(value: unknown): value is (props: PreviewWrapperProps) => unknown {
	return typeof value === 'function' || (isObject(value) && '$$typeof' in value)
}

function toCleanup(value: unknown): PreviewCleanup {
	if (typeof value !== 'function') return undefined
	return () => {
		const done: unknown = Reflect.apply(value, undefined, [])
		return isThenable(done) ? Promise.resolve(done).then(() => undefined) : undefined
	}
}

export function normalizePreviewModule(mod: unknown): PreviewModule | undefined {
	if (!isObject(mod)) return undefined
	const def = mod['default']
	const source = isObject(def) && !('$$typeof' in def) ? def : undefined

	const rawWrapReact =
		source?.['wrapReact'] ?? mod['wrapReact'] ?? (isReactComponentLike(def) ? def : undefined)
	const rawWrap = source?.['wrap'] ?? mod['wrap']
	const rawSetup = source?.['setup'] ?? mod['setup']

	const preview: PreviewModule = {}
	if (isReactComponentLike(rawWrapReact)) preview.wrapReact = rawWrapReact
	if (typeof rawWrap === 'function') {
		preview.wrap = (element, context) => Reflect.apply(rawWrap, undefined, [element, context])
	}
	if (typeof rawSetup === 'function') {
		preview.setup = context => {
			const result: unknown = Reflect.apply(rawSetup, undefined, [context])
			return isThenable(result) ? Promise.resolve(result).then(toCleanup) : toCleanup(result)
		}
	}
	return preview.wrapReact || preview.wrap || preview.setup ? preview : undefined
}
