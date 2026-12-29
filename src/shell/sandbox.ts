import {
	type CanvasEnv,
	type ControlSpec,
	MAX_ERROR_LENGTH,
	type PropsPayload,
} from '../runtime/protocol.js'
import { h } from './dom.js'

export const SANDBOX_CSP =
	"default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';"

export interface SandboxCompiledBundle {
	/** Map of bare import-map keys (e.g. `@glimpse-chunk/foo.js`) to rewritten JS source texts. */
	chunks: Record<string, string>
	runtimeKey: string
	rendererKey: string
	a11yKey: string | null
	a11yOptions: { tags: string[]; disabledRules: string[] } | null
	userCode: string
	cssTexts: string[]
	ephemeralCss: string
	exampleId: string
	framework: string
	controls: ControlSpec[]
}

export interface SandboxBootMessage {
	type: 'glimpse:sandbox-boot'
	chunks: Record<string, string>
	runtimeKey: string
	rendererKey: string
	a11yKey: string | null
	a11yOptions: { tags: string[]; disabledRules: string[] } | null
	userCode: string
	cssTexts: string[]
	ephemeralCss: string
	exampleId: string
	framework: string
	controls: ControlSpec[]
	props: PropsPayload
	env: CanvasEnv
	fit: boolean
	simulateLinks: boolean
	frameless?: boolean
	wrap?: boolean
}

const HANDSHAKE_TIMEOUT_MS = 10_000
const REMOTE_FONT_URL_RE = /url\(\s*(?:(["'])\s*(?:https?:)?\/\/|(?:https?:)?\/\/)/i

function skipCssString(css: string, start: number): number {
	const quote = css[start]
	for (let i = start + 1; i < css.length; i++) {
		if (css[i] === '\\') i++
		else if (css[i] === quote) return i + 1
	}
	return css.length
}

/** Strips `@font-face` blocks with remote HTTP(S) or protocol-relative URLs so sandbox CSP stays strict without console spam. */
export function stripRemoteFontFaces(css: string): string {
	if (!/@font-face/i.test(css)) return css
	let out = ''
	let lastIndex = 0
	let i = 0
	const len = css.length

	while (i < len) {
		const ch = css[i]
		if (ch === '/' && css[i + 1] === '*') {
			const close = css.indexOf('*/', i + 2)
			i = close === -1 ? len : close + 2
			continue
		}
		if (ch === '"' || ch === "'") {
			i = skipCssString(css, i)
			continue
		}
		if (ch === '@' && /^@font-face(?=\s|\{|\/\*)/i.test(css.slice(i, i + 12))) {
			const blockStart = i
			let j = i + '@font-face'.length
			while (j < len) {
				if (css[j] === '/' && css[j + 1] === '*') {
					const close = css.indexOf('*/', j + 2)
					j = close === -1 ? len : close + 2
					continue
				}
				if (css[j] === '{') break
				if (css[j] === ';') {
					j = -1
					break
				}
				j++
			}
			if (j === -1 || j >= len) {
				i += '@font-face'.length
				continue
			}
			let depth = 1
			let k = j + 1
			while (k < len && depth > 0) {
				const c = css[k]
				if (c === '/' && css[k + 1] === '*') {
					const close = css.indexOf('*/', k + 2)
					k = close === -1 ? len : close + 2
					continue
				}
				if (c === '"' || c === "'") {
					k = skipCssString(css, k)
					continue
				}
				if (c === '{') depth++
				else if (c === '}') depth--
				k++
			}
			const blockWithoutComments = css.slice(blockStart, k).replace(/\/\*[\s\S]*?\*\//g, '')
			if (REMOTE_FONT_URL_RE.test(blockWithoutComments)) {
				out += css.slice(lastIndex, blockStart)
				lastIndex = k
			}
			i = k
			continue
		}
		i++
	}
	if (lastIndex === 0) return css
	out += css.slice(lastIndex)
	return out
}

export function createSandboxNonce(): string {
	const bytes = new Uint8Array(16)
	crypto.getRandomValues(bytes)
	let hex = ''
	for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
	return hex
}

function escapeScriptJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029')
}

export function buildSandboxSrcdoc(nonce: string): string {
	const safeNonce = escapeScriptJson(nonce)
	const bootstrap = `(() => {
const NONCE = ${safeNonce};
const urls = [];
const revokeAll = () => { while (urls.length) { try { URL.revokeObjectURL(urls.pop()); } catch {} } };
window.addEventListener('pagehide', revokeAll);
const onInit = (event) => {
  if (
    event.source !== window.parent ||
    !event.data ||
    typeof event.data !== 'object' ||
    event.data.type !== 'glimpse:sandbox-init' ||
    event.data.nonce !== NONCE ||
    !event.ports ||
    !event.ports[0]
  ) return;
  window.removeEventListener('message', onInit);
  const port = event.ports[0];
  const onBoot = async (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'glimpse:sandbox-boot') return;
    port.removeEventListener('message', onBoot);
    try {
      if (msg.frameless) document.documentElement.setAttribute('data-glimpse-frameless', '');
      for (const css of msg.cssTexts || []) {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
      }
      if (msg.ephemeralCss) {
        const eph = document.createElement('style');
        eph.setAttribute('data-glimpse-ephemeral-css', '');
        eph.textContent = msg.ephemeralCss;
        document.head.appendChild(eph);
      }
      const imports = Object.create(null);
      const chunks = msg.chunks || {};
      for (const key of Object.keys(chunks)) {
        const url = URL.createObjectURL(new Blob([chunks[key]], { type: 'text/javascript' }));
        urls.push(url);
        imports[key] = url;
      }
      const userUrl = URL.createObjectURL(new Blob([msg.userCode], { type: 'text/javascript' }));
      urls.push(userUrl);
      imports['@glimpse-user/entry'] = userUrl;
      const mapScript = document.createElement('script');
      mapScript.type = 'importmap';
      mapScript.textContent = JSON.stringify({ imports });
      document.head.appendChild(mapScript);
      const runtimeUrl = imports[msg.runtimeKey];
      if (!runtimeUrl) throw new Error('Missing sandbox runtime chunk');
      const rt = await import(runtimeUrl);
      if (!rt || typeof rt.bootSandbox !== 'function') {
        throw new Error('Sandbox runtime does not export bootSandbox');
      }
      const root = document.getElementById('glimpse-root') || document.body;
      await rt.bootSandbox({
        port,
        root,
        rendererUrl: msg.rendererKey,
        moduleUrl: '@glimpse-user/entry',
        a11yUrl: msg.a11yKey || null,
        a11yOptions: msg.a11yOptions || null,
        exampleId: msg.exampleId,
        framework: msg.framework,
        controls: msg.controls || [],
        props: msg.props || {},
        env: msg.env,
        fit: Boolean(msg.fit),
        simulateLinks: msg.simulateLinks === true,
        ...(msg.wrap === false ? { wrap: false } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({
        type: 'glimpse:error',
        message: message.length <= ${MAX_ERROR_LENGTH} ? message : message.slice(0, ${MAX_ERROR_LENGTH - 1}) + '…',
        requestId: null,
        code: 'render',
      });
    }
  };
  port.addEventListener('message', onBoot);
  port.start();
  port.postMessage({ type: 'glimpse:sandbox-ack', nonce: NONCE });
};
window.addEventListener('message', onInit);
})();`

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">
<style id="glimpse-canvas-base">html,body{margin:0;min-height:100%}#glimpse-root{min-height:100vh;box-sizing:border-box}html[data-glimpse-embedded] #glimpse-root{min-height:0;display:flow-root;padding:24px}html[data-glimpse-embedded][data-glimpse-frameless] #glimpse-root{padding:0}html[data-glimpse-fit],html[data-glimpse-fit] body{overflow:hidden;height:auto;min-height:0}</style>
</head>
<body><div id="glimpse-root"></div>
<script>${bootstrap}</script>
</body>
</html>`
}

export interface PreparedSandboxFrame {
	iframe: HTMLIFrameElement
	port: MessagePort
	startBoot: (options: {
		bundle: SandboxCompiledBundle
		props: PropsPayload
		env: CanvasEnv
		fit: boolean
		simulateLinks: boolean
		frameless?: boolean
		wrap?: boolean
	}) => Promise<void>
	abort: () => void
}

export function createSandboxFrame(options: {
	className: string
	title: string
	theme: CanvasEnv['theme']
	height?: string | null
}): PreparedSandboxFrame {
	const nonce = createSandboxNonce()
	const channel = new MessageChannel()
	const iframe = h('iframe', {
		class: options.className,
		title: options.title,
		'aria-description': 'Press Alt+Escape to exit preview',
		sandbox: 'allow-scripts',
		referrerpolicy: 'no-referrer',
	})
	iframe.style.colorScheme = options.theme
	if (options.height) iframe.style.height = options.height
	else iframe.setAttribute('data-fit', '')

	let aborted = false
	let cleanupHandshake: (() => void) | null = null

	const abort = () => {
		aborted = true
		cleanupHandshake?.()
		cleanupHandshake = null
	}

	const startBoot: PreparedSandboxFrame['startBoot'] = ({
		bundle,
		props,
		env,
		fit,
		simulateLinks,
		frameless,
		wrap,
	}) => {
		if (aborted) return Promise.reject(new Error('Sandbox mount aborted'))
		return new Promise<void>((resolve, reject) => {
			let settled = false
			let portTransferred = false
			const finish = (error?: Error) => {
				if (settled) return
				settled = true
				cleanup()
				if (error) reject(error)
				else resolve()
			}
			const onLoad = () => {
				if (settled || aborted || portTransferred) return
				const win = iframe.contentWindow
				if (!win) {
					finish(new Error('Sandbox iframe has no contentWindow'))
					return
				}
				portTransferred = true
				try {
					win.postMessage({ type: 'glimpse:sandbox-init', nonce }, '*', [channel.port2])
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)))
				}
			}
			const onAck = (event: MessageEvent) => {
				if (settled || aborted) return
				const data: unknown = event.data
				if (
					typeof data !== 'object' ||
					data === null ||
					!('type' in data) ||
					!('nonce' in data) ||
					data.type !== 'glimpse:sandbox-ack' ||
					data.nonce !== nonce
				) {
					return
				}
				const bootMsg: SandboxBootMessage = {
					type: 'glimpse:sandbox-boot',
					chunks: bundle.chunks,
					runtimeKey: bundle.runtimeKey,
					rendererKey: bundle.rendererKey,
					a11yKey: bundle.a11yKey,
					a11yOptions: bundle.a11yOptions,
					userCode: bundle.userCode,
					cssTexts: bundle.cssTexts.map(stripRemoteFontFaces),
					ephemeralCss: stripRemoteFontFaces(bundle.ephemeralCss),
					exampleId: bundle.exampleId,
					framework: bundle.framework,
					controls: bundle.controls,
					props,
					env,
					fit,
					simulateLinks,
					...(frameless ? { frameless: true } : {}),
					...(wrap === false ? { wrap: false } : {}),
				}
				channel.port1.postMessage(bootMsg)
				finish()
			}
			const timer = setTimeout(() => {
				finish(new Error(`Sandbox handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`))
			}, HANDSHAKE_TIMEOUT_MS)
			const cleanup = () => {
				clearTimeout(timer)
				iframe.removeEventListener('load', onLoad)
				channel.port1.removeEventListener('message', onAck)
			}
			cleanupHandshake = () => {
				finish(new Error('Sandbox mount aborted'))
			}
			iframe.addEventListener('load', onLoad)
			channel.port1.addEventListener('message', onAck)
			channel.port1.start()
			iframe.srcdoc = buildSandboxSrcdoc(nonce)
		})
	}

	return {
		iframe,
		port: channel.port1,
		startBoot,
		abort,
	}
}
