import type * as ReactModule from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { flushSync as FlushSync } from 'react-dom'
import type { createRoot as CreateRoot } from 'react-dom/client'
import {
	type MountContext,
	type PreviewWrapperProps,
	type Props,
	defineRenderer,
	pickExport,
} from './contract.js'

interface ReactRuntime {
	React: typeof ReactModule
	flushSync: typeof FlushSync
	createRoot: typeof CreateRoot
}

interface ReactHandle {
	root: ReturnType<ReactRuntime['createRoot']>
	render: (next: Props, context?: MountContext) => void
}

let cachedRuntime: ReactRuntime | null = null

async function loadReact(): Promise<ReactRuntime> {
	const [React, { flushSync }, { createRoot }] = await Promise.all([
		import('react'),
		import('react-dom'),
		import('react-dom/client'),
	])
	cachedRuntime = { React, flushSync, createRoot }
	return cachedRuntime
}

function renderNode(
	React: typeof ReactModule,
	component: ComponentType<Props>,
	container: HTMLElement,
	props: Props,
	context: MountContext | undefined,
): ReactNode {
	let node: unknown = React.createElement(component, props)
	const preview = context?.preview
	if (preview?.wrapReact && context && isWrapperComponent(preview.wrapReact)) {
		node = React.createElement(preview.wrapReact, {
			children: node,
			framework: context.framework,
			exampleId: context.exampleId,
			props,
			theme: context.theme,
			dir: context.dir,
		})
	}
	if (preview?.wrap && context) {
		node = preview.wrap(node, {
			container,
			framework: context.framework,
			exampleId: context.exampleId,
			props,
			theme: context.theme,
			dir: context.dir,
		})
	}
	if (!isReactNode(React, node)) {
		throw new Error('preview.wrap() must return a valid React node for React examples')
	}
	return node
}

function mountWith(
	{ React, flushSync, createRoot }: ReactRuntime,
	container: HTMLElement,
	mod: Record<string, unknown>,
	props: Props,
	initialContext: MountContext | undefined,
): ReactHandle {
	const component = pickExport(mod)
	if (!isComponent(component)) throw new Error('React example must export a component')
	class Boundary extends React.Component<{ children?: ReactNode }> {
		override state = { failed: false }
		static getDerivedStateFromError() {
			return { failed: true }
		}
		override componentDidCatch(error: Error) {
			failure = error
			container.dispatchEvent(new CustomEvent('glimpse:render-error', { detail: error }))
		}
		override render() {
			return this.state.failed ? null : this.props.children
		}
	}
	let failure: Error | undefined
	const root = createRoot(container)
	let activeContext = initialContext
	const render = (next: Props, nextContext?: MountContext) => {
		if (nextContext !== undefined) activeContext = nextContext
		flushSync(() =>
			root.render(
				React.createElement(
					Boundary,
					null,
					renderNode(React, component, container, next, activeContext),
				),
			),
		)
		if (failure) throw failure
	}
	try {
		render(props)
	} catch (error) {
		root.unmount()
		throw error
	}
	return { root, render }
}

export default defineRenderer<ReactHandle>({
	id: 'react',
	extensions: ['.react.tsx', '.react.jsx', '.tsx', '.jsx'],
	mount(container, mod, props, context) {
		if (cachedRuntime) return mountWith(cachedRuntime, container, mod, props, context)
		return loadReact().then(runtime => mountWith(runtime, container, mod, props, context))
	},
	update(handle, props, context) {
		handle.render(props, context)
	},
	unmount(handle) {
		handle.root.unmount()
	},
})

function isComponent(value: unknown): value is ComponentType<Props> {
	return (
		typeof value === 'function' ||
		(typeof value === 'object' && value !== null && '$$typeof' in value)
	)
}

function isWrapperComponent(value: unknown): value is ComponentType<PreviewWrapperProps<unknown>> {
	return (
		typeof value === 'function' ||
		(typeof value === 'object' && value !== null && '$$typeof' in value)
	)
}

function isReactNode(React: typeof ReactModule, value: unknown): value is ReactNode {
	return (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		Array.isArray(value) ||
		React.isValidElement(value)
	)
}
