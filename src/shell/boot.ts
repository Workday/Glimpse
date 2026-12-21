/* oxlint-disable import/no-unassigned-import */
import '@ui-sdk/web/command'
import '@ui-sdk/web/dialog'
import '@ui-sdk/web/input'
import '@ui-sdk/web/number-input'
import '@ui-sdk/web/segmented-control'
import '@ui-sdk/web/switch'
import '@ui-sdk/web/tabs'
/* oxlint-enable import/no-unassigned-import */
import { SHELL_DATA_FILE } from '../shell-data.js'
import { type App, createApp } from './app.js'
import { decodePage, isShellData } from './page.js'
import { safeStorage } from './store.js'
import {
	type ToolDefinition,
	deferredGlimpseTools,
	findModelContext,
	registerGlimpseTools,
} from './tools.js'

let booted = false

function consumePrefetchedData(url: string): Promise<unknown> | null {
	const raw: unknown = Reflect.get(window, '__glimpseData')
	Reflect.deleteProperty(window, '__glimpseData')
	if (Array.isArray(raw) && raw.length === 2 && raw[0] === url && raw[1] instanceof Promise) {
		return raw[1] as Promise<unknown>
	}
	return null
}

async function fetchShellData(url: string): Promise<unknown> {
	const prefetched = consumePrefetchedData(url)
	if (prefetched) return prefetched
	const response = await fetch(url)
	return response.ok ? response.json() : null
}

function clearPreHydrationState(): void {
	const clear: unknown = Reflect.get(window, '__glimpseClearBoot')
	Reflect.deleteProperty(window, '__glimpseClearBoot')
	if (typeof clear === 'function') {
		try {
			Reflect.apply(clear, undefined, [])
		} catch {}
	}
	const html = document.documentElement
	delete html.dataset['glimpseNav']
	delete html.dataset['glimpseDrawer']
	delete html.dataset['glimpseFocus']
	delete html.dataset['glimpseViewport']
	html.style.removeProperty('--glimpse-preview-width')
	html.style.removeProperty('--glimpse-dock-label')
}

export async function boot(): Promise<App | null> {
	const state = document.documentElement.dataset['glimpseShell']
	if (booted || state === 'booting' || state === 'ready') return null
	booted = true
	document.documentElement.dataset['glimpseShell'] = 'booting'
	const mount = document.getElementById('glimpse-app')
	let rawPage: unknown = null
	try {
		rawPage = JSON.parse(document.getElementById('glimpse-page')?.textContent ?? 'null')
	} catch {}
	const page = decodePage(rawPage)
	if (!mount || !page) {
		delete document.documentElement.dataset['glimpseShell']
		clearPreHydrationState()
		booted = false
		return null
	}
	const {
		promise: readyTools,
		resolve: resolveTools,
		reject: rejectTools,
	} = Promise.withResolvers<readonly ToolDefinition[]>()
	readyTools.catch(() => {})
	const modelContext = findModelContext()
	const eagerTools = deferredGlimpseTools({ dev: page.dev === true, ready: readyTools })
	const unregisterEager = registerGlimpseTools(eagerTools, modelContext)
	try {
		const dataUrl = `${page.root}${SHELL_DATA_FILE}?v=${encodeURIComponent(page.dataVersion)}`
		const [data, devFeature] = await Promise.all([
			fetchShellData(dataUrl),
			page.dev ? import('./dev.js').then(m => m.createDevFeature()) : Promise.resolve(undefined),
		])
		if (!isShellData(data)) throw new Error(`Could not load ${SHELL_DATA_FILE}`)
		const app = createApp({
			page,
			data,
			storage: safeStorage(),
			mount,
			...(devFeature ? { devFeature } : {}),
			eager: { modelContext, tools: eagerTools, unregister: unregisterEager },
			onToolsReady: resolveTools,
			onDispose: () => {
				booted = false
				delete document.documentElement.dataset['glimpseShell']
			},
		})
		document.documentElement.dataset['glimpseShell'] = 'ready'
		return app
	} catch (error) {
		unregisterEager()
		rejectTools(error)
		delete document.documentElement.dataset['glimpseShell']
		clearPreHydrationState()
		booted = false
		throw error
	}
}
