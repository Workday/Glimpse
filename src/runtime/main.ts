import * as rawPreview from 'glimpse:preview'
import { normalizePreviewModule } from '../renderers/contract.js'
import { createCanvas, decodeRoutes, isRenderer } from './canvas.js'
import { envFromSearch } from './env.js'
import {
	type A11yRuntimeConfig,
	type CanvasEnv,
	type ControlSpec,
	type PropsPayload,
	decodeA11yRuntimeConfig,
} from './protocol.js'

export interface SandboxBootOptions {
	port: MessagePort
	root: HTMLElement
	rendererUrl: string
	moduleUrl: string
	a11yUrl: string | null
	a11yOptions: { tags: string[]; disabledRules: string[] } | null
	exampleId: string
	framework: string
	controls: ControlSpec[]
	props: PropsPayload
	env: CanvasEnv
	fit: boolean
	simulateLinks: boolean
	wrap?: boolean
}

function importModule(url: string): Promise<Record<string, unknown>> {
	return import(/* @vite-ignore */ url)
}

export async function bootSandbox(options: SandboxBootOptions): Promise<void> {
	const a11y: A11yRuntimeConfig | null = options.a11yUrl
		? {
				entry: options.a11yUrl,
				tags: options.a11yOptions?.tags ?? [],
				disabledRules: options.a11yOptions?.disabledRules ?? [],
			}
		: null
	const canvas = createCanvas({
		routes: {},
		root: options.root,
		window,
		port: options.port,
		env: options.env,
		fit: options.fit,
		a11y,
		loadA11y: importModule,
		preview: normalizePreviewModule(rawPreview),
	})
	const [rendererMod, userMod] = await Promise.all([
		importModule(options.rendererUrl),
		importModule(options.moduleUrl),
	])
	const renderer = rendererMod['default']
	if (!isRenderer(renderer)) {
		throw new Error('Sandbox renderer module does not export a valid renderer')
	}
	await canvas.mountSandbox({
		simulateLinks: options.simulateLinks,
		...(options.wrap === false ? { wrap: false } : {}),
		id: options.exampleId,
		framework: options.framework,
		renderer,
		module: { ...userMod },
		props: options.props,
		controls: options.controls,
	})
}

function readCanvasParams(): URLSearchParams {
	const params = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '')
	for (const [key, value] of new URLSearchParams(location.search)) {
		params.set(key, value)
	}
	return params
}

const routesEl = document.getElementById('glimpse-routes')
if (routesEl) {
	const params = readCanvasParams()
	const root = document.getElementById('glimpse-root') ?? document.body
	const routes = decodeRoutes(JSON.parse(routesEl.textContent ?? '{}'))
	const rawA11y = root.getAttribute('data-glimpse-a11y')
	let a11y = null
	if (rawA11y) {
		try {
			a11y = decodeA11yRuntimeConfig(JSON.parse(rawA11y))
		} catch {}
	}
	const rawShellOrigin = document
		.querySelector<HTMLMetaElement>('meta[name="glimpse-shell-origin"]')
		?.getAttribute('content')
		?.trim()
	const shellOrigin = rawShellOrigin && rawShellOrigin !== '' ? rawShellOrigin : undefined
	const embedded = window.parent !== window
	const defaultTheme =
		embedded && document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light'
	const canvas = createCanvas({
		routes,
		root,
		window,
		env: envFromSearch(params.toString(), defaultTheme),
		fit: params.get('fit') === '1',
		parent: embedded ? window.parent : undefined,
		shellOrigin,
		a11y,
		preview: normalizePreviewModule(rawPreview),
	})

	const id = params.get('id')
	if (id) {
		canvas.mount(id, params.get('fw') ?? undefined).catch((error: unknown) => {
			root.textContent = error instanceof Error ? error.message : String(error)
		})
	}
}
