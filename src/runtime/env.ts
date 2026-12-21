import { type CanvasEnv, DEFAULT_ENV } from './protocol.js'

export const ROOT_ATTRIBUTE = 'data-glimpse-root'

const ENV_STYLE_ID = 'glimpse-env'
const GRID =
	'background-image:linear-gradient(to right,rgb(127 127 127/.16) 1px,transparent 1px),linear-gradient(to bottom,rgb(127 127 127/.16) 1px,transparent 1px);background-size:8px 8px'
const OUTLINES = 'outline:1px solid rgb(232 62 140/.6)!important;outline-offset:-1px'
const REDUCE_MOTION =
	'animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition-duration:0s!important;transition-delay:0s!important;scroll-behavior:auto!important'
const ENV_CSS = `html[data-glimpse-grid] body{${GRID}}
html[data-glimpse-outlines] [${ROOT_ATTRIBUTE}] *{${OUTLINES}}
html[data-glimpse-reduce-motion] *,html[data-glimpse-reduce-motion] *::before,html[data-glimpse-reduce-motion] *::after{${REDUCE_MOTION}}`

export function watchShadowEnv(root: HTMLElement, env: CanvasEnv): () => void {
	const css = [
		env.outlines ? `*{${OUTLINES}}` : '',
		env.reduceMotion ? `*,*::before,*::after{${REDUCE_MOTION}}` : '',
	].join('')
	if (!css) return () => {}

	const observer = new MutationObserver(() => sync(css))
	function sync(rules: string) {
		observer.disconnect()
		const hosts = [root, ...root.querySelectorAll('*')]
		for (const host of hosts) {
			const shadow = host.shadowRoot
			if (!shadow) continue
			for (const child of shadow.querySelectorAll('*')) hosts.push(child)
			const style = shadow.querySelector('style[data-glimpse-env]')
			if (!rules) style?.remove()
			else {
				const helper = style ?? host.ownerDocument.createElement('style')
				if (helper.textContent !== rules) helper.textContent = rules
				if (!style) {
					helper.setAttribute('data-glimpse-env', '')
					shadow.append(helper)
				}
				observer.observe(shadow, { childList: true, subtree: true })
			}
		}
		if (rules) observer.observe(root, { childList: true, subtree: true })
	}
	sync(css)
	return () => sync('')
}

function toggle(el: HTMLElement, name: string, on: boolean): void {
	if (on) el.setAttribute(name, '')
	else el.removeAttribute(name)
}

export function applyEnv(doc: Document, env: CanvasEnv): void {
	const html = doc.documentElement
	html.dataset['theme'] = env.theme
	html.style.colorScheme = env.theme
	html.dir = env.dir
	toggle(html, 'data-glimpse-grid', env.grid)
	toggle(html, 'data-glimpse-outlines', env.outlines)
	toggle(html, 'data-glimpse-reduce-motion', env.reduceMotion)
	if (!doc.getElementById(ENV_STYLE_ID)) {
		const style = doc.createElement('style')
		style.id = ENV_STYLE_ID
		style.textContent = ENV_CSS
		doc.head.append(style)
	}
}

export function envFromSearch(
	search: string,
	defaultTheme: CanvasEnv['theme'] = DEFAULT_ENV.theme,
): CanvasEnv {
	const params = new URLSearchParams(search)
	const on = (key: string) => params.get(key) === '1' || params.get(key) === 'true'
	const rawTheme = params.get('theme')
	return {
		theme: rawTheme === 'dark' ? 'dark' : rawTheme === 'light' ? 'light' : defaultTheme,
		dir: params.get('dir') === 'rtl' ? 'rtl' : DEFAULT_ENV.dir,
		grid: on('grid'),
		outlines: on('outlines'),
		reduceMotion: params.get('motion') === 'reduce',
	}
}

export function envToSearch(env: CanvasEnv): string {
	const params = new URLSearchParams()
	if (env.theme !== DEFAULT_ENV.theme) params.set('theme', env.theme)
	if (env.dir !== DEFAULT_ENV.dir) params.set('dir', env.dir)
	if (env.grid) params.set('grid', '1')
	if (env.outlines) params.set('outlines', '1')
	if (env.reduceMotion) params.set('motion', 'reduce')
	return params.toString()
}
