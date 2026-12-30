import type { ResolvedConfig, ThemeConfig } from './config.js'
import { escapeHtml } from './markdown.js'
import type { Manifest } from './manifest.js'
import {
	PINNED_PATH,
	navAncestors,
	navCatalog,
	navCrumbs,
	navGroupId,
	navNodeAttrs,
	navNodeMeta,
	outlineSections,
	sibling,
	tocNumber,
	treeRowAttrs,
} from './nav-groups.js'
import type { Doc, Example, ResolvedCatalog } from './project.js'
import type { Routes } from './runtime/canvas.js'
import {
	type A11yRuntimeConfig,
	MAX_FIT_HEIGHT,
	MAX_HEIGHT,
	MIN_FIT_HEIGHT,
	boundControls,
	toControlSpecs,
} from './runtime/protocol.js'
import {
	DOC_SECTIONS,
	HOME_PAGE,
	LLMS_FILE,
	SHELL_DATA_FILE,
	SKILLS_PAGE,
	type ShellPage,
	docGrouping,
	docMarkdownPathOf,
	docPageOf,
	docSectionId,
	extractDocDescription,
	extractDocMeta,
	formatComponentCardMeta,
	frameworkLabel,
	isSkillsOverview,
	monogram,
	skillBadgeText,
	skillRawPath,
} from './shell-data.js'
import { renderSpecDoc } from './spec-doc.js'

export const DEV_EVENTS_PATH = '/__glimpse/events'
export const SHELL_ASSET_DIR = 'shell'

export interface FaviconAsset {
	path: string
	type: string
}

export interface PreviewPreloads {
	scripts: string[]
	warmScripts?: string[]
}

export interface CanvasDeps {
	runtime: string[]
	chunks: string[]
	byEntry: Record<string, number[]>
}

export interface ShellAssets {
	script: string
	style: string
	dataVersion: string
	preloads?: string[]
	favicon?: FaviconAsset
}

interface PageOptions {
	config: ResolvedConfig & { description?: string }
	dev: boolean
	assets: ShellAssets
	previewPreloads?: (doc: Doc) => PreviewPreloads | undefined
}

export function siteUrl(config: ResolvedConfig, depth: number, target: string): string {
	return config.basePath ? config.basePath + target : `${'../'.repeat(depth)}${target}`
}

const DEV_RELOAD = `<script type="module">if(self===top){const ch=typeof BroadcastChannel==='function'?new BroadcastChannel('glimpse:dev'):null;const latest=new Map();let sessionId=null;const checkSession=(p)=>{if(p&&p.kind==='snapshot'&&typeof p.sessionId==='string'&&p.sessionId!==''){if(sessionId!==null&&sessionId!==p.sessionId)return true;sessionId=p.sessionId}return false};const record=(p)=>{if(!p||typeof p!=='object')return;if(p.kind==='snapshot'&&Array.isArray(p.active)){latest.clear();for(const item of p.active)record(item);return}const k=String(p.exampleId)+'\\0'+String(p.framework);if(p.kind==='reset')latest.delete(k);else if(p.kind==='apply')latest.set(k,p)};const queue=(p)=>{record(p);if(!window.__glimpseEphemeralMounted){const q=window.__glimpseEphemerals??(window.__glimpseEphemerals=[]);if(p.kind==='snapshot')q.length=0;q.push(p);if(q.length>32)q.shift()}dispatchEvent(new CustomEvent('glimpse:dev-ephemeral',{detail:p}))};let leader=false;const onMsg=(m)=>{if(m==='reload'){location.reload();return}if(m==='sync'&&leader){ch?.postMessage({type:'ephemeral',payload:{kind:'snapshot',...(sessionId?{sessionId}:{}),active:[...latest.values()]}});return}if(m&&typeof m==='object'&&m.type==='ephemeral'&&m.payload){if(checkSession(m.payload)){location.reload();return}queue(m.payload)}};ch?.addEventListener('message',e=>onMsg(e.data));const start=()=>{const open=()=>new Promise(resolve=>{leader=true;const es=new EventSource(${JSON.stringify(DEV_EVENTS_PATH)});const stop=()=>{leader=false;es.close();resolve()};es.addEventListener('reload',()=>{ch?.postMessage('reload');stop();location.reload()});const forward=e=>{try{const payload=JSON.parse(e.data);if(checkSession(payload)){ch?.postMessage('reload');stop();location.reload();return}record(payload);ch?.postMessage({type:'ephemeral',payload});queue(payload)}catch{}};es.addEventListener('ephemeral',forward);es.addEventListener('snapshot',forward);addEventListener('pagehide',stop,{once:true})});if(ch&&navigator.locks){const ac=new AbortController();addEventListener('pagehide',()=>ac.abort(),{once:true});ch.postMessage('sync');navigator.locks.request('glimpse:dev-sse',{signal:ac.signal},open).catch(()=>{})}else{void open()}};start();addEventListener('pageshow',e=>{if(e.persisted)start()})}</script>`

const SEARCH_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m13.5 13.5-3.3-3.3"/></svg>'
const SIDEBAR_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M6 2.5v11"/></svg>'
const CHEVRON_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>'
const WORKBENCH_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10 2.5v11"/></svg>'
const SKILL_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 1.5h4.8l3.2 3.2v8.8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z"/><path d="M9.3 1.5v3.2h3.2"/><path d="m7 7.5-1.5 2L7 11.5m2-4 1.5 2-1.5 2"/></svg>'
const COPY_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg>'
const CODE_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>'
const AGENT_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="4.5" width="13" height="9" rx="3"/><path d="M8 1.5v3M5.5 8v2M10.5 8v2"/></svg>'
const ISOLATE_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 8 8M7 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9"/></svg>'
const TERMINAL_ICON =
	'<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="m4.5 6 2 2-2 2M8.5 10h3"/></svg>'

const CRITICAL_STYLE =
	'<style id="glimpse-critical">html{background:#f6f5f1;color:#1a1915}html[data-theme=dark]{background:#0e0e0d;color:#eceae3}</style>'

function renderCriticalStyle(theme: ThemeConfig | undefined): string {
	const neutral = theme?.neutral
	if (!neutral) return CRITICAL_STYLE
	return `<style id="glimpse-critical">html{background:oklch(from ${neutral} 0.97 min(c,0.0054) h);color:oklch(from ${neutral} 0.213 min(c,0.0078) h)}html[data-theme=dark]{background:oklch(from ${neutral} 0.163 min(c,0.0021) h);color:oklch(from ${neutral} 0.937 min(c,0.0096) h)}</style>`
}

function renderThemeStyle(theme: ThemeConfig | undefined): string {
	if (!theme) return ''
	const decls: string[] = []
	if (theme.accent) decls.push(`--glimpse-accent-seed:${theme.accent}`)
	if (theme.neutral) decls.push(`--glimpse-neutral-seed:${theme.neutral}`)
	return decls.length > 0 ? `\n<style id="glimpse-theme">:root{${decls.join(';')}}</style>` : ''
}

function shellBootScript(dataUrl: string, lowPriorityData = false): string {
	const fetchExpr = lowPriorityData ? "fetch(u,{priority:'low'})" : 'fetch(u)'
	return `<script>(function(){var r=document.documentElement,clear=function(){delete r.dataset.glimpseNav;delete r.dataset.glimpseDrawer;delete r.dataset.glimpseFocus;delete r.dataset.glimpseViewport;r.style.removeProperty('--glimpse-preview-width');r.style.removeProperty('--glimpse-dock-label')};window.__glimpseClearBoot=clear;try{if(/[?&]focus=1(?:&|$)/.test(location.search))r.dataset.glimpseFocus='1';var t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';r.dataset.theme=t;r.style.colorScheme=t;var p=null;try{p=JSON.parse(localStorage.getItem('glimpse:prefs')||'null')}catch(e){}var n=matchMedia('(max-width: 900px)').matches,c=n||matchMedia('(max-width: 1299px)').matches,d=p&&typeof p.drawer==='string'&&/^(?:environment|controls|interactions|a11y|diff|webmcp)$/.test(p.drawer)?p.drawer:null,v=p&&typeof p.viewport==='string'?p.viewport:null,vw=v==='desktop'?'1280px':v==='tablet'?'768px':v==='mobile'?'375px':null;if(n||d==='diff'||(d&&c)||(p&&p.nav===false))r.dataset.glimpseNav='rail';if(d)r.dataset.glimpseDrawer=d;if(vw){r.dataset.glimpseViewport=v;r.style.setProperty('--glimpse-preview-width',vw)}var env=p&&typeof p.env==='object'&&p.env?p.env:{},et=env.theme==='dark'||env.theme==='light'?env.theme:t,ed=env.dir==='rtl'?'RTL':'LTR',ev=v==='desktop'?'1280':v==='tablet'?'768':v==='mobile'?'375':'Fluid',parts=[et==='dark'?'Dark':'Light',ed,ev];if(env.grid===true)parts.push('grid');if(env.outlines===true)parts.push('outlines');if(env.reduceMotion===true){parts.push('no motion');r.dataset.glimpseReduceMotion='true'}r.style.setProperty('--glimpse-dock-label',JSON.stringify(parts.join(' \\u00b7 ')))}catch(e){}try{addEventListener('pagereveal',function(e){if(e&&e.viewTransition&&r.dataset.glimpseReduceMotion)e.viewTransition.skipTransition()})}catch(e){}try{var u=${inlineJson(dataUrl)};window.__glimpseData=[u,${fetchExpr}.then(function(res){return res.ok?res.json():null}).catch(function(){return null})]}catch(e){}try{var warmed=false,preloadWarm=function(){var w=typeof document.getElementById==='function'&&document.getElementById('glimpse-warm');if(!w)return;try{var data=JSON.parse(w.textContent||'null');if(data&&Array.isArray(data.scripts))for(var j=0;j<data.scripts.length;j++){var m=document.createElement('link');m.rel='modulepreload';m.href=data.scripts[j];document.head.appendChild(m)}}catch(e){}},activate=function(f,eager){var s=f&&typeof f.getAttribute==='function'&&f.getAttribute('data-glimpse-lazy-src');if(!s)return;f.removeAttribute('data-glimpse-lazy-src');if(eager){f.loading='eager';f.setAttribute('fetchpriority','high')}f.src=s},warmNext=function(limit){if(warmed||r.dataset.glimpseWarmed==='1')return;warmed=true;r.dataset.glimpseWarmed='1';preloadWarm();var fs=document.querySelectorAll('iframe.specimen-frame[data-glimpse-lazy-src]');for(var i=0;i<fs.length&&i<limit;i++)activate(fs[i],true)},byFrame=new Map(),findFrame=function(src){var fs=document.querySelectorAll('iframe.specimen-frame');for(var i=0;i<fs.length;i++)if(fs[i].contentWindow===src)return fs[i];return null},isObj=function(x){return typeof x==='object'&&x!==null&&!Array.isArray(x)},optStr=function(x){return x===null||typeof x==='string'},onM=function(e){var m=e.data;if(!isObj(m)||typeof m.type!=='string')return;var ty=m.type;if(ty==='glimpse:ready'){if(typeof m.id!=='string'||!m.id||typeof m.framework!=='string'||!m.framework||!isObj(m.props)||typeof m.agent!=='boolean'||!optStr(m.requestId))return}else if(ty==='glimpse:state'){if(!optStr(m.id)||!optStr(m.framework)||!isObj(m.props)||!optStr(m.requestId))return}else if(ty==='glimpse:height'){if(typeof m.height!=='number'||!Number.isInteger(m.height)||m.height<0||m.height>${MAX_HEIGHT})return}else if(ty==='glimpse:error'){if(typeof m.message!=='string'||!optStr(m.requestId))return}else return;var f=findFrame(e.source);if(!f)return;try{if(new URL(f.src,location.href).origin!==e.origin)return}catch(err){return}if(ty==='glimpse:height'&&f.hasAttribute('data-fit'))f.style.height=Math.min(${MAX_FIT_HEIGHT},Math.max(${MIN_FIT_HEIGHT},m.height))+'px';if(ty==='glimpse:ready'&&!warmed){if(typeof requestAnimationFrame==='function')requestAnimationFrame(function(){warmNext(4)});else if(typeof setTimeout==='function')setTimeout(function(){warmNext(4)},0);else warmNext(4)}var slot=byFrame.get(e.source);if(!slot){slot={};byFrame.set(e.source,slot)}slot[ty]=[e.origin,e.source,m]},onE=function(e){var el=e.target;if(el&&el.tagName==='SCRIPT'&&el.type==='module'&&typeof el.src==='string'&&el.src.indexOf('shell.js')!==-1){clear();removeEventListener('error',onE,true)}};addEventListener('message',onM);addEventListener('error',onE,true);addEventListener('DOMContentLoaded',function(){if(location.hash.length>1&&typeof document.getElementById==='function'){try{var t=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(t)activate(t.querySelector('iframe.specimen-frame[data-glimpse-lazy-src]'),true)}catch(e){}}if(typeof setTimeout==='function')setTimeout(function(){warmNext(4)},400)},{once:true});window.__glimpseEarly={drain:function(){removeEventListener('message',onM);removeEventListener('error',onE,true);var out=[];byFrame.forEach(function(slot){if(slot['glimpse:ready'])out.push(slot['glimpse:ready']);if(slot['glimpse:state'])out.push(slot['glimpse:state']);if(slot['glimpse:height'])out.push(slot['glimpse:height']);if(slot['glimpse:error'])out.push(slot['glimpse:error'])});byFrame.clear();return out}}}catch(e){}})()</script>`
}

interface AlternateLink {
	href: string
	type: string
	title?: string
}

function buildCatalog(docs: Doc[]) {
	const catalog = navCatalog(
		docs.map(({ id, kind, title, frontmatter }) => ({
			id,
			kind,
			title,
			...docGrouping(frontmatter),
		})),
	)
	return { ...catalog, homeDoc: docs.find(doc => doc.kind === 'home') }
}

const catalogs = new WeakMap<Doc[], ReturnType<typeof buildCatalog>>()
function staticCatalog(docs: Doc[]) {
	let catalog = catalogs.get(docs)
	if (!catalog) {
		catalog = buildCatalog(docs)
		catalogs.set(docs, catalog)
	}
	return catalog
}

const navIcon = (path: string) =>
	`<svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`
const HOME_ICON = navIcon('M1.5 7 8 1.5 14.5 7M3 6v8h10V6M6.5 14V9.5h3V14')
const PIN_ICON = navIcon('m9 1 6 6-2 1-3 3v3l-8-8h3l3-3zM6 10l-4 4')
const STATIC_PIN = `<button class="nav-pin" disabled>${PIN_ICON}Pin</button>`

const RESTORE_NAV = `<script>
try {
	const pins = document.querySelector('.nav-pins')
	const prefs = JSON.parse(localStorage.getItem('glimpse:prefs'))
	const saved = prefs?.navPins
	if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
		const list = pins.querySelector('[role="group"]')
		for (let i = 1; i <= 9; i++) {
			const pin = saved[i]
			if (!pin || !['doc','example','family','query'].includes(pin.kind)) continue
			if (![pin.target,pin.label].every(s => typeof s === 'string' && s.trim() && s.length <= 1024 && !/[\\x00-\\x1f\\x7f]/.test(s))) continue
			const item = document.createElement('li')
			item.setAttribute('role', 'none')
			const row = document.createElement('div')
			row.className = 'nav-row nav-pinned-item'
			row.setAttribute('role', 'treeitem')
			row.setAttribute('aria-level', '2')
			row.dataset.path = '${PINNED_PATH}/' + i
			const label = document.createElement('span')
			label.className = 'nav-label'
			label.textContent = pin.label
			row.append(label)
			if (prefs.singleKeys !== false) {
				const hint = document.createElement('kbd')
				hint.className = 'key-hint'
				hint.dataset.keys = 'alt'
				hint.setAttribute('aria-hidden', 'true')
				hint.textContent = (/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌥' : 'Alt+') + i
				row.append(hint)
			}
			item.append(row)
			list.append(item)
		}
		if (list.children.length) {
			pins.hidden = false
			pins.querySelector('.nav-meta').textContent = list.children.length
			const railPins = document.querySelector('.nav-rail [data-rail-pins]')
			if (railPins) railPins.hidden = false
		}
	}
	document.querySelector('.nav-tree [aria-current]')?.scrollIntoView({block:'nearest'})
} catch {}
</script>`

const attributes = (attrs: Record<string, string | number | null>) =>
	Object.entries(attrs)
		.map(([key, value]) => (value === null ? '' : ` ${key}="${escapeHtml(String(value))}"`))
		.join('')

const rowContent = (label: string, meta: string | null) =>
	`<span class="nav-label">${escapeHtml(label)}</span>${meta ? `<small class="nav-meta">${escapeHtml(meta)}</small>` : ''}`

const STATIC_PINS = `<li role="none" class="nav-pins" hidden><div class="nav-row nav-pinned"${attributes(treeRowAttrs(PINNED_PATH, 1, true))}>${rowContent('Pinned', '0')}</div><ul role="group" id="${navGroupId(PINNED_PATH)}" style="--level:2"></ul></li>`

function renderStaticNav(docs: Doc[], currentDoc: Doc | null, root: string, title: string): string {
	const { tree } = staticCatalog(docs)
	type Node = (typeof tree)['home']
	const currentNode = currentDoc ? tree.byDoc.get(currentDoc.id) : tree.home
	const ancestors = navAncestors(currentNode)
	const top = ancestors[0] ?? currentNode
	const href = (node: Node) => root + (node.doc ? docPageOf(node.doc) : HOME_PAGE)
	const renderNode = (node: Node, level: number): string => {
		const group = node.children.length > 0
		const open = ancestors.includes(node)
		const attrs = attributes({
			...navNodeAttrs(node, node === currentNode),
			...treeRowAttrs(node.path, level, group ? open : undefined),
			href: group ? null : href(node),
		})
		const tag = group ? 'div' : 'a'
		const children = open
			? `<ul role="group" id="${navGroupId(node.path)}" style="--level:${level + 1}">${node.children.map(child => renderNode(child, level + 1)).join('')}</ul>`
			: ''
		return `<li role="none"><${tag}${attrs}>${rowContent(node.label, navNodeMeta(node, tree.flat))}</${tag}>${children}</li>`
	}
	const renderRailItem = (node: Node) => {
		const group = node.children.length > 0
		const isHome = node.kind === 'home'
		const attrs = attributes({
			class: 'rail-item',
			'data-path': node.path,
			title: group ? `${node.label} · ${node.count}` : node.label,
			'aria-label': node.label,
			'data-mark': isHome ? null : monogram(node.label),
			'data-count': group ? node.count : null,
		})
		return group
			? `<button type="button"${attrs}${node === top ? ' aria-current="true"' : ''} disabled></button>`
			: `<a${attrs} href="${escapeHtml(href(node))}"${node === currentNode ? ' aria-current="page"' : ''}>${isHome ? HOME_ICON : ''}</a>`
	}
	const home = escapeHtml(root + HOME_PAGE)
	const homeCurrent = currentNode === tree.home ? ' aria-current="page"' : ''
	return `<aside class="nav" aria-label="Navigation"${tree.accordion ? ' data-density="compact"' : ''}>
<div class="nav-panel">
<div class="nav-head"><a class="brand" href="${home}"${homeCurrent}>${escapeHtml(title)}</a><button type="button" class="icon-button" aria-label="Collapse navigation" disabled>${SIDEBAR_ICON}</button></div>
<div class="nav-filter">${SEARCH_ICON}<ui-input><input type="search" placeholder="Filter ${tree.size} docs…" aria-label="Filter docs" autocomplete="off" spellcheck="false"></ui-input><kbd class="nav-keys" aria-hidden="true">/</kbd></div>
<nav class="nav-scroll" aria-label="Docs"><ul class="nav-tree" role="tree" aria-label="Docs">${STATIC_PINS}${tree.roots.map(node => renderNode(node, 1)).join('')}</ul></nav>
</div>
<nav class="nav-rail" aria-label="Navigation spine">
<button type="button" class="rail-item" aria-label="Expand navigation" disabled>${SIDEBAR_ICON}</button>
<button type="button" class="rail-item" data-rail-pins aria-label="Pinned" hidden disabled>${PIN_ICON}</button>${tree.roots.map(renderRailItem).join('')}
<button type="button" class="rail-item" aria-label="Search commands" disabled>${SEARCH_ICON}</button>
</nav>
${RESTORE_NAV}
</aside>`
}

const faviconTag = (root: string, favicon: FaviconAsset | undefined): string =>
	favicon
		? `<link rel="icon" type="${escapeHtml(favicon.type)}" href="${escapeHtml(root + favicon.path)}">`
		: '<link rel="icon" href="data:,">'

function shellPage(
	title: string,
	docViewBody: string,
	docs: Doc[],
	currentDoc: Doc | null,
	page: ShellPage,
	depth: number,
	{ config, dev, assets, previewPreloads }: PageOptions,
	alternates: readonly AlternateLink[] = [],
): string {
	const root = siteUrl(config, depth, '')
	const dataUrl = `${root}${SHELL_DATA_FILE}?v=${encodeURIComponent(assets.dataVersion)}`
	const alternateTags = alternates
		.map(
			alt =>
				`\n<link rel="alternate" type="${escapeHtml(alt.type)}" href="${escapeHtml(alt.href)}"${alt.title ? ` title="${escapeHtml(alt.title)}"` : ''}>`,
		)
		.join('')
	const docPreloads = !dev && currentDoc ? previewPreloads?.(currentDoc) : undefined
	const previewPreloadTags = docPreloads
		? docPreloads.scripts
				.map(
					href =>
						`\n<link rel="modulepreload" fetchpriority="high" href="${escapeHtml(root + href)}">`,
				)
				.join('')
		: ''
	const preloadTags = (assets.preloads ?? [])
		.map(
			href =>
				`\n<link rel="modulepreload" href="${escapeHtml(root + href)}"${docPreloads ? ' fetchpriority="low"' : ''}>`,
		)
		.join('')
	const nav = renderStaticNav(docs, currentDoc, root, config.title)
	const pageTitle = escapeHtml(title === config.title ? title : `${title} · ${config.title}`)
	const siteName = escapeHtml(config.title)
	const description = (currentDoc && docDescription(currentDoc)) ?? config.description?.trim()
	const escapedDescription = description ? escapeHtml(description) : null
	const canonicalUrl = config.siteUrl
		? escapeHtml(
				currentDoc
					? isSkillsOverview(currentDoc)
						? `${config.siteUrl}/skills/`
						: `${config.siteUrl}/${docPageOf(currentDoc)}`
					: `${config.siteUrl}/`,
			)
		: null
	const ogImageUrl = config.ogImage ? escapeHtml(config.ogImage) : null
	const metadata = [
		...(escapedDescription ? [`<meta name="description" content="${escapedDescription}">`] : []),
		...(canonicalUrl ? [`<link rel="canonical" href="${canonicalUrl}">`] : []),
		'<meta property="og:type" content="website">',
		`<meta property="og:site_name" content="${siteName}">`,
		...(canonicalUrl ? [`<meta property="og:url" content="${canonicalUrl}">`] : []),
		`<meta property="og:title" content="${pageTitle}">`,
		...(escapedDescription
			? [`<meta property="og:description" content="${escapedDescription}">`]
			: []),
		...(ogImageUrl ? [`<meta property="og:image" content="${ogImageUrl}">`] : []),
		`<meta name="twitter:card" content="${ogImageUrl ? 'summary_large_image' : 'summary'}">`,
		`<meta name="twitter:title" content="${pageTitle}">`,
		...(escapedDescription
			? [`<meta name="twitter:description" content="${escapedDescription}">`]
			: []),
		...(ogImageUrl ? [`<meta name="twitter:image" content="${ogImageUrl}">`] : []),
	].join('\n')
	const warmData =
		docPreloads && (docPreloads.warmScripts?.length ?? 0) > 0
			? `\n<script type="application/json" id="glimpse-warm">${inlineJson({
					scripts: (docPreloads.warmScripts ?? []).map(href => root + href),
				})}</script>`
			: ''
	return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
${metadata}
${faviconTag(root, assets.favicon)}${alternateTags}${previewPreloadTags}
${shellBootScript(dataUrl, Boolean(docPreloads))}
${renderCriticalStyle(config.theme)}
<link rel="stylesheet" href="${escapeHtml(root + assets.style)}">${renderThemeStyle(config.theme)}${preloadTags}${warmData}
<script type="application/json" id="glimpse-page">${inlineJson(page)}</script>
<script type="module" src="${escapeHtml(root + assets.script)}"></script>
${dev ? DEV_RELOAD : ''}
</head>
<body>
<div id="glimpse-app">
<div class="app" data-nav="open" data-drawer="closed" data-viewport="fluid" data-glimpse-ssr>
${nav}
<main class="stage" id="glimpse-stage" tabindex="-1">
<div class="doc-view">
${docViewBody}
</div>
</main>
<div class="shell-backdrop" hidden></div>
<aside class="drawer" aria-label="Workbench"></aside>
<div class="dock" role="toolbar" aria-label="Workbench">
<button type="button" class="dock-button" aria-label="Open command palette" disabled>${SEARCH_ICON}<kbd class="kbd">⌘K</kbd></button>
<button type="button" class="dock-button dock-primary" aria-label="Workbench" disabled>${WORKBENCH_ICON}Workbench<span class="dock-status-text mono"></span></button>
</div>
</div>
</div>
</body>
</html>
`
}

export function renderIndex(docs: Doc[], options: PageOptions): string {
	const root = siteUrl(options.config, 0, '')
	const sections = DOC_SECTIONS.map(section => ({
		...section,
		docs: docs.filter(d => d.kind === section.kind && !isSkillsOverview(d)),
	})).filter(section => section.docs.length > 0)

	const sectionsHtml =
		sections.length === 0
			? '<p class="empty">No docs found. Add a *.glimpse.md file or a skills/&lt;name&gt;/SKILL.md.</p>'
			: sections
					.map(section => {
						const id = docSectionId(section.kind)
						const cards = section.docs
							.map(d => {
								const desc = extractDocDescription(d.frontmatter)
								const descHtml = desc
									? `<span class="card-description">${escapeHtml(desc)}</span>`
									: ''
								return `<li><a class="card" href="${escapeHtml(root + docPageOf(d))}" data-kind="${d.kind}"><span class="card-title">${escapeHtml(d.title)}</span>${descHtml}${renderCatalogItemMeta(d)}</a></li>`
							})
							.join('\n')
						return `<details class="overview-section" id="${id}" open>
<summary class="overview-summary">${CHEVRON_ICON}<h2 class="overview-heading" id="${id}-heading">${section.label}</h2><span class="overview-count mono">${section.docs.length}</span></summary>
<ul class="cards" role="list">
${cards}
</ul>
</details>`
					})
					.join('\n')

	const body = `<div class="doc-layout overview">
<div class="doc-main">
<header class="doc-header"><h1 class="doc-title">${escapeHtml(options.config.title)}</h1></header>
${sectionsHtml}
</div>
</div>`
	const page: ShellPage = {
		doc: null,
		root,
		dataVersion: options.assets.dataVersion,
		...(options.dev ? { dev: true, devRoot: options.config.root } : {}),
	}
	return shellPage(options.config.title, body, docs, null, page, 0, options, [
		{
			href: root + LLMS_FILE,
			type: 'text/plain',
			title: LLMS_FILE,
		},
	])
}

const LEADING_H1_RE = /^\s*<h1(?:\s+id="([^"]*)")?>[\s\S]*?<\/h1>\s*/

function docDescription(doc: Doc): string | null {
	if (doc.skill) return doc.skill.description.trim() || null
	return extractDocDescription(doc.frontmatter)
}

function renderStaticHomeHero(doc: Doc, headingId: string | null): string {
	const { home } = doc
	const parts: string[] = []
	if (home?.eyebrow) {
		parts.push(`<p class="home-eyebrow">${escapeHtml(home.eyebrow)}</p>`)
	}
	const idAttr = headingId ? ` id="${escapeHtml(headingId)}"` : ''
	parts.push(`<h1 class="home-title"${idAttr}>${escapeHtml(doc.title)}</h1>`)
	const description = docDescription(doc)
	if (description) {
		parts.push(`<p class="home-description">${escapeHtml(description)}</p>`)
	}
	if (home && home.actions.length > 0) {
		const items = home.actions
			.map((action, index) => {
				const cls = index === 0 ? 'button primary home-action' : 'button home-action'
				if ('prompt' in action) {
					return `<div class="agent-split home-agent-split"><button type="button" class="${cls} agent-btn" disabled>${COPY_ICON}<span class="agent-action-label">${escapeHtml(action.label)}</span></button><button type="button" class="${cls} agent-toggle" aria-label="Copy prompt options" disabled>${CHEVRON_ICON}</button></div>`
				}
				const external = /^https?:\/\//i.test(action.href)
				const rel = external ? ' target="_blank" rel="noopener noreferrer"' : ''
				return `<a class="${cls}" href="${escapeHtml(action.href)}"${rel}>${escapeHtml(action.label)}</a>`
			})
			.join('\n')
		parts.push(`<div class="home-actions">\n${items}\n</div>`)
	}
	if (home?.install) {
		parts.push(
			`<div class="skill-install home-install"><code class="skill-install-command mono">${escapeHtml(home.install)}</code></div>`,
		)
	}
	return `<header class="home-hero glimpse-static-hero" data-glimpse-ssr-header>\n${parts.join('\n')}\n</header>\n`
}

function renderCatalogItemMeta(doc: Doc): string {
	if (doc.skill) {
		const badge = skillBadgeText(doc.skill.install)
		const attr = doc.skill.install ? ' data-installable="true"' : ''
		return `<span class="card-meta mono"><code class="card-name">${escapeHtml(doc.skill.name)}</code><span class="card-badge"${attr}>${escapeHtml(badge)}</span></span>`
	}
	const frameworks = doc.examples.flatMap(example => example.variants.map(v => v.framework))
	return `<span class="card-meta mono">${escapeHtml(formatComponentCardMeta(doc.examples.length, frameworks))}</span>`
}

function renderCatalogHtml(catalog: ResolvedCatalog, root: string): string {
	const attrs = `class="glimpse-catalog" data-catalog-kind="${escapeHtml(catalog.kind)}" data-catalog-layout="${escapeHtml(catalog.layout)}"`
	if (catalog.docs.length === 0) {
		const emptyLabel = catalog.kind === 'skill' ? 'No skills found.' : 'No components found.'
		return `<section ${attrs}><p class="empty">${emptyLabel}</p></section>\n`
	}
	if (catalog.layout === 'compact') {
		const rows = catalog.docs.map(item => {
			const desc = docDescription(item)
			const descHtml = desc
				? `<span class="catalog-row-description">${escapeHtml(desc)}</span>`
				: ''
			return `<li><a class="catalog-row" href="${escapeHtml(root + docPageOf(item))}" data-kind="${escapeHtml(item.kind)}"><span class="catalog-row-main"><span class="catalog-row-title">${escapeHtml(item.title)}</span>${descHtml}</span>${renderCatalogItemMeta(item)}</a></li>`
		})
		return `<section ${attrs}>\n<ul class="catalog-compact" role="list">\n${rows.join('\n')}\n</ul>\n</section>\n`
	}
	const cards = catalog.docs.map(item => {
		const desc = docDescription(item)
		const descHtml = desc ? `<span class="card-description">${escapeHtml(desc)}</span>` : ''
		return `<li><a class="card" href="${escapeHtml(root + docPageOf(item))}" data-kind="${escapeHtml(item.kind)}"><span class="card-title">${escapeHtml(item.title)}</span>${descHtml}${renderCatalogItemMeta(item)}</a></li>`
	})
	return `<section ${attrs}>\n<ul class="cards" role="list">\n${cards.join('\n')}\n</ul>\n</section>\n`
}

export function renderDocPage(doc: Doc, docs: Doc[], options: PageOptions): string {
	const isHome = doc.kind === 'home'
	const depth = isHome ? 0 : 1
	const root = siteUrl(options.config, depth, '')
	const h1Match = LEADING_H1_RE.exec(doc.html)
	const titleId = h1Match?.[1] || null
	const rawBody = h1Match ? doc.html.slice(h1Match[0].length) : doc.html
	const firstLiveIndex = doc.examples.findIndex(e => Boolean(e.primary))
	const article = rawBody
		.replace(
			/<div class="glimpse-example" data-glimpse-example="(\d+)"><\/div>/g,
			(_, index: string) => {
				const idx = Number(index)
				const example = doc.examples[idx]
				return example ? examplePlaceholder(example, root, idx === firstLiveIndex) : ''
			},
		)
		.replace(
			/<div class="glimpse-spec-slot" data-glimpse-spec="(\d+)"><\/div>/g,
			(_, index: string) => {
				const spec = doc.specDocs[Number(index)]
				return spec ? renderSpecDoc(spec) : ''
			},
		)
		.replace(
			/<div class="glimpse-catalog-slot" data-glimpse-catalog="(\d+)"><\/div>/g,
			(_, index: string) => {
				const catalog = doc.catalogs[Number(index)]
				return catalog ? renderCatalogHtml(catalog, root) : ''
			},
		)
	let body: string
	if (isHome) {
		const hero = renderStaticHomeHero(doc, titleId)
		body = `<div class="doc-layout home">
<div class="doc-main">
${hero}<article class="glimpse-doc prose home-body" id="glimpse-doc">
${article}</article>
</div>
</div>`
	} else {
		const skillsOverview = isSkillsOverview(doc)
		const skillCount = docs.filter(d => d.kind === 'skill' && d.skill !== null).length
		const hasSkillsOverview = docs.some(d => isSkillsOverview(d))
		const docSection = DOC_SECTIONS.find(item => item.kind === doc.kind) ?? DOC_SECTIONS[0]
		const { homeDoc, byDoc, standalone, tree } = staticCatalog(docs)
		const sectionAnchor = docSectionId(docSection.kind)
		const hasSectionAnchor = !homeDoc || homeDoc.headings.some(item => item.id === sectionAnchor)
		const sectionHref =
			doc.kind === 'skill' && hasSkillsOverview
				? `${root}${SKILLS_PAGE}`
				: `${root}${hasSectionAnchor ? `index.html#${sectionAnchor}` : 'index.html'}`
		const description = extractDocDescription(doc.frontmatter)
		const meta = extractDocMeta(doc.frontmatter, Boolean(doc.skill || skillsOverview))
		const eyebrowHtml = doc.skill
			? `\n<p class="doc-eyebrow"><span class="kind-badge">${SKILL_ICON}Agent Skill</span><code class="doc-eyebrow-name">${escapeHtml(doc.skill.name)}</code></p>`
			: skillsOverview
				? `\n<p class="doc-eyebrow"><span class="kind-badge">${SKILL_ICON}Agent Skills</span><span class="doc-eyebrow-name">${skillCount} ${skillCount === 1 ? 'skill' : 'skills'}</span></p>`
				: ''
		const descriptionHtml = description
			? `\n<p class="doc-description">${escapeHtml(description)}</p>`
			: ''
		const metaItems = doc.skill
			? [
					...(doc.skill.license
						? [`<div><dt>license</dt><dd>${escapeHtml(doc.skill.license)}</dd></div>`]
						: []),
					`<div><dt>raw</dt><dd class="mono"><a class="source-link" href="${escapeHtml(root + skillRawPath(doc.skill.name))}">SKILL.md</a></dd></div>`,
				]
			: skillsOverview
				? [
						`<div><dt>raw</dt><dd class="mono"><a class="source-link" href="${escapeHtml(root + docMarkdownPathOf(doc))}">Markdown</a></dd></div>`,
					]
				: meta.map(
						([key, value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`,
					)
		if (doc.relFile)
			metaItems.push(`<div><dt>source</dt><dd class="mono">${escapeHtml(doc.relFile)}</dd></div>`)
		const family = byDoc.get(doc.id)
		const middleCrumb = skillsOverview
			? ''
			: `<a href="${escapeHtml(sectionHref)}">${docSection.label}</a><span aria-hidden="true"> / </span>`
		let breadcrumb = `<a href="${escapeHtml(`${root}index.html`)}">${escapeHtml(options.config.title)}</a><span aria-hidden="true"> / </span>${middleCrumb}<span aria-current="page">${escapeHtml(doc.title)}</span>`
		if (family || standalone.length > 1) {
			const node = tree.byDoc.get(doc.id)
			const i = tree.order.findIndex(item => item === node)
			const step = (delta: number) => {
				const target = sibling(tree.order, i, delta)
				const page = target?.doc ? docPageOf(target.doc) : HOME_PAGE
				return `<a class="nav-step" href="${escapeHtml(root + page)}" aria-label="${delta < 0 ? 'Previous' : 'Next'} doc">${delta < 0 ? '‹' : '›'}</a>`
			}
			const crumbs = navCrumbs(node)
				.map(({ label }) => `<button disabled>${escapeHtml(label)}</button> / `)
				.join('')
			breadcrumb = `<button disabled>All</button> / ${crumbs}${step(-1)}<span aria-current="page">${escapeHtml(doc.title)}</span> (${i}/${tree.size})${step(1)}`
		}
		const header = `<header class="doc-header" data-kind="${doc.kind}" data-glimpse-ssr-header>
<nav class="breadcrumb mono" aria-label="Breadcrumb">${breadcrumb}${STATIC_PIN}</nav>${eyebrowHtml}
<h1 class="doc-title"${titleId ? ` id="${escapeHtml(titleId)}"` : ''}>${escapeHtml(doc.title)}</h1>${descriptionHtml}
<dl class="meta-strip">${metaItems.join('')}</dl>
</header>`
		const rail = renderStaticRail(doc, skillCount, root)
		body = `<div class="doc-layout">
<div class="doc-main">
${header}
<article class="glimpse-doc prose" id="glimpse-doc">
${article}</article>
</div>
<div class="doc-aside">${renderStaticOutline(doc)}${rail}</div>
</div>`
	}
	const page: ShellPage = {
		doc: doc.id,
		root,
		dataVersion: options.assets.dataVersion,
		...(options.dev ? { dev: true, devRoot: options.config.root } : {}),
	}
	const alternates: AlternateLink[] = isHome
		? [
				{ href: root + LLMS_FILE, type: 'text/plain', title: LLMS_FILE },
				{ href: root + docMarkdownPathOf(doc), type: 'text/markdown' },
			]
		: [{ href: root + docMarkdownPathOf(doc), type: 'text/markdown' }]
	return shellPage(doc.title, body, docs, doc, page, depth, options, alternates)
}

function renderStaticOutline(doc: Doc) {
	const headings = new Map(
		doc.headings.filter(h => h.depth === 2 || h.depth === 3).map(h => [h.id, h]),
	)
	const items = []
	for (const [, id, index] of doc.html.matchAll(
		/<h[23] id="([^"]+)"|<div class="glimpse-example" data-glimpse-example="(\d+)"/g,
	)) {
		if (id) {
			const heading = headings.get(id)
			if (heading) items.push({ ...heading, el: null })
		} else {
			const example = doc.examples[Number(index)]
			if (example)
				items.push({ id: example.id, text: example.title, depth: 'example' as const, el: null })
		}
	}
	const sections = outlineSections(items)
	const total = sections.at(-1)?.section
	if (!total) return ''
	const links = sections.map((entry, i) => {
		const id = escapeHtml(entry.id)
		const text = escapeHtml(entry.text)
		const example = entry.exampleId ? ` data-example="${escapeHtml(entry.exampleId)}"` : ''
		const agent = entry.exampleId && entry.exampleId === doc.examples[0]?.id ? ' data-agent' : ''
		const number =
			entry.depth === 2
				? `<span class="toc-num" aria-hidden="true">${tocNumber(entry.section)}</span>`
				: ''
		const glyph = example ? `<span class="toc-glyph" aria-hidden="true"></span>` : ''
		return `<li${entry.section === 1 ? ' data-in' : ''}><a href="#${id}" data-depth="${entry.depth}" data-section="${id}"${example}${agent}${i === 0 ? ' aria-current="location"' : ''}>${number}${glyph}<span class="toc-text">${text}</span></a></li>`
	})
	return `<nav class="doc-toc" aria-label="On this page"><div class="toc-head"><span class="panel-label">On this page</span><span class="toc-count"><b>01</b> / ${tocNumber(total)}</span></div><ol role="list">${links.join('')}</ol></nav>`
}

function renderStaticRail(doc: Doc, skillCount: number, root: string): string {
	if (doc.skill) {
		const { skill } = doc
		const tokens = Math.ceil(skill.raw.toString('utf8').length / 4)
		const size = tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k` : `~${tokens}`
		const installHtml = skill.install
			? `<div class="agent-section skill-install-section"><span class="agent-sublabel">Install</span><div class="skill-install">${TERMINAL_ICON}<code class="skill-install-command mono">${escapeHtml(skill.install)}</code></div></div>`
			: ''
		const rawHref = escapeHtml(root + skillRawPath(skill.name))
		return `<aside class="agent-rail skill-rail" aria-label="Use this skill">
<div class="agent-card">
<div class="agent-head"><h2 class="panel-label">Use this skill</h2><div class="agent-focus mono">SKILL.md · ${size} tokens</div></div>
${installHtml}
<div class="agent-actions"><button type="button" class="button primary small agent-btn" disabled>${COPY_ICON}<span class="agent-action-label">Copy SKILL.md</span></button><a class="button small agent-btn" href="${rawHref}" target="_blank" rel="noopener">${ISOLATE_ICON}<span class="agent-action-label">Open raw SKILL.md</span></a></div>
<div class="agent-section"><span class="agent-sublabel">Copy prompt</span><div class="agent-prompts"><button type="button" class="agent-prompt-btn" disabled>${AGENT_ICON}<span class="agent-action-label">Use this skill</span></button></div></div>
<div class="agent-foot"><button type="button" class="agent-link" disabled><span class="status-dot" data-status="off"></span><span>Open WebMCP tools</span></button></div>
</div>
</aside>`
	}
	if (isSkillsOverview(doc)) {
		const installHtml = doc.skillsInstall
			? `<div class="agent-section skill-install-section"><span class="agent-sublabel">Install</span><div class="skill-install">${TERMINAL_ICON}<code class="skill-install-command mono">${escapeHtml(doc.skillsInstall)}</code></div></div>`
			: ''
		const rawHref = escapeHtml(root + docMarkdownPathOf(doc))
		return `<aside class="agent-rail skill-rail" aria-label="Use these skills">
<div class="agent-card">
<div class="agent-head"><h2 class="panel-label">Use these skills</h2><div class="agent-focus mono">${skillCount} ${skillCount === 1 ? 'skill' : 'skills'}</div></div>
${installHtml}
<div class="agent-actions"><button type="button" class="button primary small agent-btn" disabled>${COPY_ICON}<span class="agent-action-label">Copy skills index</span></button><a class="button small agent-btn" href="${rawHref}" target="_blank" rel="noopener">${ISOLATE_ICON}<span class="agent-action-label">Open raw Markdown</span></a></div>
<div class="agent-section"><span class="agent-sublabel">Copy prompt</span><div class="agent-prompts"><button type="button" class="agent-prompt-btn" disabled>${AGENT_ICON}<span class="agent-action-label">Use these skills</span></button></div></div>
<div class="agent-foot"><button type="button" class="agent-link" disabled><span class="status-dot" data-status="off"></span><span>Open WebMCP tools</span></button></div>
</div>
</aside>`
	}
	const live = doc.examples.some(example => example.primary)
	return `<aside class="agent-rail" aria-label="Copy for agent">
<div class="agent-card compact">
<div class="agent-split"><button type="button" class="button primary small agent-btn" disabled>${COPY_ICON}<span>Copy for agent</span></button><button type="button" class="button primary small agent-toggle" aria-label="Copy prompt options" disabled>${CHEVRON_ICON}</button></div>
<button type="button" class="agent-link" disabled>${AGENT_ICON}Agent tools${live ? ' / Live remix' : ''}</button>
${live ? '<p class="agent-cue">Ask your AI agent to remix or test this live via WebMCP.</p>' : ''}
</div>
</aside>`
}

function examplePlaceholder(example: Example, root: string, eager: boolean): string {
	const source = example.variants.find(v => v.framework === example.primary) ?? example.variants[0]
	const primaryFw = source?.framework ?? ''
	const primaryLabel = primaryFw ? frameworkLabel(primaryFw) : ''
	const switcher =
		example.variants.length > 1
			? `<div class="segmented framework-switch" aria-hidden="true">${example.variants
					.map(
						v =>
							`<span data-slot="segmented-control-item"${v.framework === primaryFw ? ' data-checked' : ''}>${escapeHtml(frameworkLabel(v.framework))}</span>`,
					)
					.join('')}</div>`
			: primaryLabel
				? `<span class="chip">${escapeHtml(primaryLabel)}</span>`
				: ''
	const isolateQuery = example.primary
		? `id=${encodeURIComponent(example.id)}&fw=${encodeURIComponent(example.primary)}`
		: ''
	const openLink = example.primary
		? `<a class="button ghost small" data-glimpse-open href="${escapeHtml(`${root}canvas.html?${isolateQuery}`)}">Open example</a>`
		: ''
	const workbenchButton = `<button type="button" class="button ghost small" disabled>${WORKBENCH_ICON}<span>Workbench</span></button>`
	const frameless = example.fence.chrome === 'frameless'
	const iframeQuery = example.primary
		? `${isolateQuery}${example.fence.height ? '' : '&fit=1'}${frameless ? '&frameless=1' : ''}`
		: ''
	const sizeAttr = example.fence.height
		? ` style="height:${escapeHtml(example.fence.height)}"`
		: ' data-fit'
	const stageContent = example.primary
		? eager
			? `<div class="specimen-resizable"><iframe class="specimen-frame" data-glimpse-ssr-frame title="${escapeHtml(example.title)} preview" aria-description="Press Alt+. to exit preview" loading="eager" fetchpriority="high" src="${escapeHtml(`${root}canvas.html#${iframeQuery}`)}"${sizeAttr}></iframe></div>`
			: `<div class="specimen-resizable"><iframe class="specimen-frame" data-glimpse-ssr-frame title="${escapeHtml(example.title)} preview" aria-description="Press Alt+. to exit preview" loading="lazy" fetchpriority="low" data-glimpse-lazy-src="${escapeHtml(`${root}canvas.html#${iframeQuery}`)}"${sizeAttr}></iframe></div>`
		: '<p class="specimen-empty">No live preview</p>'
	const codeOpenAttr = example.primary ? '' : ' open'
	const code = source
		? `<details class="specimen-code"${codeOpenAttr}><summary class="specimen-codebar">${CODE_ICON}<span>Code</span>${CHEVRON_ICON}<span class="mono subtle specimen-file">${escapeHtml(source.relFile)}</span></summary><pre class="specimen-source"><code>${escapeHtml(source.source)}</code></pre></details>`
		: ''
	return `<section class="specimen glimpse-example" id="${escapeHtml(example.id)}" data-glimpse-example="${escapeHtml(example.id)}"><header class="specimen-head"><h3 class="specimen-title"><a href="#${escapeHtml(example.id)}">${escapeHtml(example.title)}</a></h3><div class="specimen-actions">${switcher}${openLink}${workbenchButton}</div></header><div class="specimen-stage">${stageContent}</div>${code}</section>
`
}

export function inlineJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029')
}

export function canvasRoutes(manifest: Manifest, config: ResolvedConfig): Routes {
	const routes: Routes = {}
	for (const [id, example] of Object.entries(manifest.examples)) {
		if (!example.primary) continue
		const variants: Routes[string]['variants'] = {}
		for (const [fw, v] of Object.entries(example.variants)) {
			if (!v.entry) continue
			const controls = boundControls(v.controls)
			const props = Object.fromEntries(
				controls.filter(c => c.default !== undefined).map(c => [c.name, c.default ?? null]),
			)
			variants[fw] = {
				entry: siteUrl(config, 0, v.entry),
				css: v.css ? siteUrl(config, 0, v.css) : null,
				props,
				controls: toControlSpecs(controls),
			}
		}
		routes[id] = {
			primary: example.primary,
			links: example.links,
			...(example.wrap === false ? { wrap: false } : {}),
			variants,
		}
	}
	return routes
}

export function canvasA11yConfig(
	manifest: Manifest,
	config: ResolvedConfig,
): A11yRuntimeConfig | null {
	if (!manifest.runtime.a11y?.entry) return null
	return {
		entry: siteUrl(config, 0, manifest.runtime.a11y.entry),
		tags: [...config.a11y.tags],
		disabledRules: [...config.a11y.disabledRules],
	}
}

const CANVAS_BOOT = `<script>try{var p=new URLSearchParams(location.hash.length>1?location.hash.slice(1):'');new URLSearchParams(location.search).forEach(function(v,k){p.set(k,v)});var emb=window.parent!==window,tp=p.get('theme'),t=tp==='dark'?'dark':tp==='light'?'light':(emb&&matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'),r=document.documentElement;r.dataset.theme=t;r.style.colorScheme=t;if(emb)r.setAttribute('data-glimpse-embedded','');if(p.get('frameless')==='1')r.setAttribute('data-glimpse-frameless','');var id=p.get('id'),el=id&&document.getElementById('glimpse-routes');if(el){var routes=JSON.parse(el.textContent||'{}'),ex=Object.prototype.hasOwnProperty.call(routes,id)?routes[id]:null,fw=p.get('fw'),v=ex&&(fw&&Object.prototype.hasOwnProperty.call(ex.variants,fw)?ex.variants[fw]:ex.variants[ex.primary]);if(v){if(typeof v.css==='string'){var c=document.createElement('link');c.rel='preload';c.as='style';c.href=v.css;document.head.appendChild(c)}if(typeof v.entry==='string'){var add=function(href){var m=document.createElement('link');m.rel='modulepreload';m.href=href;document.head.appendChild(m)};add(v.entry);var rawDeps=document.head&&document.head.getAttribute('data-glimpse-deps');if(rawDeps){var deps=JSON.parse(rawDeps),list=deps&&deps.byEntry&&Object.prototype.hasOwnProperty.call(deps.byEntry,v.entry)?deps.byEntry[v.entry]:null;if(Array.isArray(list)&&Array.isArray(deps.chunks))for(var i=0;i<list.length;i++){var href=deps.chunks[list[i]];if(typeof href==='string')add(href)}}}}}}catch(e){}</script>`

export function renderCanvas(
	manifest: Manifest,
	{
		config,
		assets,
		canvasDeps,
	}: {
		config: ResolvedConfig
		assets?: Pick<ShellAssets, 'favicon'>
		canvasDeps?: CanvasDeps
	},
): string {
	const url = (target: string) => escapeHtml(siteUrl(config, 0, target))
	const css = manifest.runtime.css
		? `<link rel="stylesheet" href="${url(manifest.runtime.css)}">`
		: ''
	const runtimePreloads = (canvasDeps?.runtime ?? [])
		.map(file => `\n<link rel="modulepreload" href="${url(file)}">`)
		.join('')
	const depsAttr =
		canvasDeps && canvasDeps.chunks.length > 0
			? ` data-glimpse-deps="${escapeHtml(JSON.stringify({ chunks: canvasDeps.chunks, byEntry: canvasDeps.byEntry }))}"`
			: ''
	const a11y = canvasA11yConfig(manifest, config)
	const a11yAttr = a11y ? ` data-glimpse-a11y="${escapeHtml(JSON.stringify(a11y))}"` : ''
	return `<!doctype html>
<html lang="en">
<head${depsAttr}>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(config.title)} canvas</title>
${faviconTag(siteUrl(config, 0, ''), assets?.favicon)}
<script type="application/json" id="glimpse-routes">${inlineJson(canvasRoutes(manifest, config))}</script>
${CANVAS_BOOT}
<style id="glimpse-canvas-base">html,body{margin:0;min-height:100%}#glimpse-root{min-height:100vh;box-sizing:border-box}html[data-glimpse-embedded] #glimpse-root{min-height:0;display:flow-root;padding:24px}html[data-glimpse-embedded][data-glimpse-frameless],html[data-glimpse-embedded][data-glimpse-frameless] body{background:transparent}html[data-glimpse-embedded][data-glimpse-frameless] #glimpse-root{padding:0}html[data-glimpse-fit],html[data-glimpse-fit] body{overflow:hidden;height:auto;min-height:0}
.glimpse-link-status{position:fixed;inset:auto 0 0;padding:8px 16px;background:Canvas;color:CanvasText;border-top:1px solid GrayText;font:500 12px/1.5 system-ui;overflow-wrap:anywhere}
@media(prefers-reduced-motion:no-preference){.glimpse-link-status{animation:glimpse-link-enter 180ms ease-out}}
@keyframes glimpse-link-enter{from{transform:translateY(100%)}}</style>
${css}${runtimePreloads}
${config.head}
<script type="module" src="${url(manifest.runtime.entry)}"></script>
</head>
<body><div id="glimpse-root"${a11yAttr}></div></body>
</html>
`
}

const SHELL_PAGE_SCRIPT_RE =
	/(<script type="application\/json" id="glimpse-page">)([\s\S]*?)(<\/script>)/
const DEV_FALLBACK_CANVAS_RE =
	/(<a class="button ghost small" data-glimpse-open href=")(?:\.\.\/)?(canvas\.html\?[^"]+">Open example<\/a>)/g
const DEV_SSR_IFRAME_RE =
	/(<iframe class="specimen-frame" data-glimpse-ssr-frame[^>]* (?:src|data-glimpse-lazy-src)=")(?:\.\.\/)?(canvas\.html[?#][^"]+")/g
const CHARSET_META = '<meta charset="utf-8">\n'

export function injectDevShellMeta(
	html: string,
	meta: { previewOrigin: string; devToken: string },
): string {
	let injected = false
	const out = html.replace(
		SHELL_PAGE_SCRIPT_RE,
		(full, open: string, raw: string, close: string) => {
			try {
				const parsed: unknown = JSON.parse(raw)
				if (
					typeof parsed !== 'object' ||
					parsed === null ||
					Array.isArray(parsed) ||
					!('dev' in parsed) ||
					parsed.dev !== true
				) {
					return full
				}
				injected = true
				return `${open}${inlineJson({ ...parsed, ...meta })}${close}`
			} catch {
				return full
			}
		},
	)
	if (!injected || !meta.previewOrigin) return out
	const origin = escapeHtml(meta.previewOrigin)
	return out
		.replace(
			DEV_FALLBACK_CANVAS_RE,
			(_full, before: string, after: string) => `${before}${origin}/${after}`,
		)
		.replace(
			DEV_SSR_IFRAME_RE,
			(_full, before: string, after: string) => `${before}${origin}/${after}`,
		)
}

export function injectDevCanvasMeta(html: string, shellOrigin: string): string {
	const idx = html.indexOf(CHARSET_META)
	if (idx === -1) return html
	const tag = `<meta name="glimpse-shell-origin" content="${escapeHtml(shellOrigin)}">\n`
	return `${html.slice(0, idx + CHARSET_META.length)}${tag}${html.slice(idx + CHARSET_META.length)}`
}
