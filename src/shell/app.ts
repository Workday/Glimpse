import { registerShortcut } from '@ui-sdk/web'
import { envFromSearch } from '../runtime/env.js'
import type { Inspection } from '../runtime/protocol.js'
import { type ShellData, type ShellPage, docPageOf } from '../shell-data.js'
import { isObject } from '../util.js'
import { createAudits } from './audits.js'
import { type Bridge, type BridgeOptions, createBridge } from './bridge.js'
import type {
	AgentAction,
	Ctx,
	DevActions,
	DevFeature,
	DiffMode,
	DiffScope,
	PostJsonResponse,
	ShellEvent,
	Specimen,
	ToolCall,
} from './context.js'
import {
	DIFF_FILE,
	type DiffEntry,
	type DiffPermalinkParams,
	type DiffReport,
	RELEASES_FILE,
	buildDiffUrl,
	clearDiffUrl,
	decodeDiffReport,
	decodeReleaseIndex,
	diffEntryId,
	groupExampleImpacts,
	matchDiffLinkEntry,
	parseDiffUrl,
	resolveDiffState,
} from './diff.js'
import { createDiffView } from './diffview.js'
import { createDock } from './dock.js'
import { docPadX, noAgentActions, renderDoc } from './document.js'
import { h } from './dom.js'
import { buildEditorUri, openEditorUri, siteScope } from './editor.js'
import { createEditActions } from './edits.js'
import { createFocus, focusTabs, prefersReducedMotion } from './focus.js'
import { bindKeyHints } from './key-hints.js'
import { createNav } from './nav.js'
import { AGENT_HOLD_MS } from './outline.js'
import { renderOverview, syncOverviewSections } from './overview.js'
import { PALETTE_ID, createPalette } from './palette.js'
import { createDrawer } from './panels.js'
import { createPreviewActions } from './preview.js'
import { createRemixes } from './remix.js'
import { createDocSources, createSourceAccess } from './sources.js'
import { MIN_PREVIEW_WIDTH } from './specimen.js'
import {
	type DrawerTab,
	type KeyValueStorage,
	type ShellState,
	VIEWPORTS,
	createStore,
	drawerTabs,
	loadPreferences,
} from './store.js'
import {
	type ModelContext,
	type ToolDefinition,
	type WorkbenchApi,
	callTool,
	findModelContext,
	glimpseTools,
	previewAgentTools,
	registerGlimpseTools,
	toolSucceeded,
} from './tools.js'
import { createPreviewAgent, createWorkbenchApi, installDevTools } from './workbench.js'

export type { PostJsonResponse }

export interface AppOptions {
	page: ShellPage
	data: ShellData
	storage: KeyValueStorage | null
	mount: HTMLElement
	fetchJson?: (url: string) => Promise<unknown>
	fetchText?: (url: string) => Promise<string>
	postJson?: (url: string, body: unknown) => Promise<PostJsonResponse>
	devFeature?: DevFeature
	bridgeOptions?: BridgeOptions
	openUri?: (uri: string) => void
	eager?: { modelContext: ModelContext | null; tools: ToolDefinition[]; unregister: () => void }
	onToolsReady?: (tools: readonly ToolDefinition[]) => void
	onDispose?: () => void
}

export interface App {
	ctx: Ctx
	dispose(): void
}

const setInert = (target: HTMLElement, value: boolean) => {
	target.inert = value
	target.toggleAttribute('inert', value)
}

async function defaultFetchJson(url: string): Promise<unknown> {
	const response = await fetch(url, { cache: 'no-cache' })
	if (!response.ok) return null
	return (await response.json()) as unknown
}

async function defaultFetchText(url: string): Promise<string> {
	const response = await fetch(url, { cache: 'no-cache' })
	if (!response.ok) throw new Error(`Failed to fetch ${url} (${response.status})`)
	return response.text()
}

export function createApp(options: AppOptions): App {
	const { page, storage, mount } = options
	const fetchJson = options.fetchJson ?? defaultFetchJson
	const fetchText = options.fetchText ?? defaultFetchText
	const { data, sourceLoader } = createDocSources(options.data, page, fetchJson)
	const devFeature = page.dev === true ? options.devFeature : undefined
	const openUri = options.openUri ?? openEditorUri
	const editorScope = siteScope(page.root, location.pathname)
	const html = document.documentElement
	const doc = page.doc ? (data.docs.find(d => d.id === page.doc) ?? null) : null
	const themeQuery =
		typeof window.matchMedia === 'function'
			? window.matchMedia('(prefers-color-scheme: dark)')
			: null
	const syncChromeTheme = () => {
		if (!themeQuery) return
		const chromeTheme = themeQuery.matches ? 'dark' : 'light'
		html.dataset['theme'] = chromeTheme
		html.style.colorScheme = chromeTheme
	}
	syncChromeTheme()
	const initialTheme = html.dataset['theme'] === 'dark' ? 'dark' : 'light'
	const prefs = loadPreferences(storage, initialTheme)
	const narrowQuery =
		typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 900px)') : null
	// 264px navigation + 436px drawer + 600px stage.
	const compactQuery =
		typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1299px)') : null
	const isNarrow = () => narrowQuery?.matches ?? false
	const isCompact = () => isNarrow() || (compactQuery?.matches ?? false)
	const layoutNav = (
		state: ShellState,
		drawer: DrawerTab | null,
		stage = state.stage,
		enteringDiff = stage === 'diff' && state.stage !== 'diff',
	): Partial<ShellState> => {
		const preferred = state.navBeforeCollapse ?? state.nav
		if (state.focus) return {}
		if (isNarrow() || enteringDiff || (drawer && isCompact())) {
			return { nav: false, navBeforeCollapse: preferred }
		}
		if (stage === 'diff') return {}
		return { nav: preferred, navBeforeCollapse: null }
	}
	const fromHash = hashTarget()
	const destination = new URL(location.href)
	const initialDiffLink = parseDiffUrl(destination.searchParams)
	const sharedFramework = initialDiffLink.active ? null : destination.searchParams.get('fw')
	if (
		sharedFramework &&
		doc?.examples.includes(fromHash) &&
		data.examples[fromHash]?.variants.some(v => v.framework === sharedFramework)
	) {
		prefs.framework = sharedFramework
		prefs.env = envFromSearch(location.search)
	}
	if (
		!initialDiffLink.active &&
		destination.searchParams.get('focus') === '1' &&
		doc?.examples.includes(fromHash) &&
		['theme', 'dir', 'grid', 'outlines', 'motion'].some(k => destination.searchParams.has(k))
	)
		prefs.env = envFromSearch(location.search)
	const availableTabs = drawerTabs(!!doc?.examples.length)
	if (initialDiffLink.active) {
		prefs.drawer = isNarrow() && initialDiffLink.entry ? null : 'diff'
	} else if ((doc && prefs.drawer === 'diff') || !availableTabs.some(t => t.id === prefs.drawer)) {
		prefs.drawer = null
	}
	const initial: ShellState = {
		...prefs,
		active: null,
		filter: '',
		stage: initialDiffLink.active || prefs.drawer === 'diff' ? 'diff' : 'docs',
	}
	Object.assign(
		initial,
		layoutNav(initial, initial.drawer, initial.stage, initial.stage === 'diff'),
	)
	const store = createStore(initial, storage)
	let exitPreview: (iframe: HTMLIFrameElement) => boolean = returnFalse
	const previewOrigin = page.dev ? page.previewOrigin : undefined
	const bridge: Bridge = createBridge(window, {
		...(previewOrigin ? { previewOrigin } : {}),
		...options.bridgeOptions,
		onReadyChange: () => syncAgentTools(),
		onExitPreview: iframe => exitPreview(iframe),
	})
	const listeners = new Map<ShellEvent, Set<() => void>>()
	const cleanups: (() => void)[] = []
	let drawerOpener: HTMLElement | null = null
	let lastTab = initial.drawer ?? 'environment'
	let lastFocusTab: DrawerTab = 'controls'
	let lastDocsTab: DrawerTab =
		initial.drawer && initial.drawer !== 'diff' ? initial.drawer : 'environment'
	let savedDocsScrollTop = 0
	let savedDocsHash = ''
	let pendingDocsScroll: HTMLElement | null = null
	let diffLoad: Promise<DiffReport | null> | null = null
	const releaseCache = new Map<string, DiffReport>()
	let releaseSeq = 0
	let loadedReleaseVersion: string | null = null
	let pendingDiffLink: DiffPermalinkParams | null = initialDiffLink.active ? initialDiffLink : null

	const url = (target: string) => `${page.root}${target}`
	const modelContext = findModelContext()
	const specimens = new Map<string, Specimen>()
	const inspections = new Map<string, Inspection>()
	const docExamples = new Set(doc?.examples ?? [])
	const previewWidths = new Map<string, number>()
	let syncDocLayout = noop
	let getAgentActions: () => AgentAction[] = noAgentActions
	let clearScrollFollow: (explicitId?: string) => void = noop
	let releaseScrollFollow = noop
	let agentCallsInFlight = 0

	const entriesForScope = (report: DiffReport | null, scope: DiffScope): DiffEntry[] => {
		if (!report) return []
		if (scope === 'doc' && doc) return report.entries.filter(e => docExamples.has(e.example))
		return report.entries
	}
	const defaultDiffSelection = (entries: DiffEntry[]): DiffEntry | null => {
		const groups = groupExampleImpacts(entries)
		const activeId = store.get().active
		if (activeId) {
			const activeGroup = groups.find(g => g.example === activeId)
			if (activeGroup) return activeGroup.primaryEntry
		}
		return groups[0]?.primaryEntry ?? entries.find(e => e.status !== 'unchanged') ?? null
	}
	const buildCurrentDiffUrl = (): string =>
		buildDiffUrl(location.href, {
			from: ctx.diff.releaseVersion,
			entry: ctx.diff.selected,
			view: ctx.diff.view,
			mode: ctx.diff.compareMode,
			state: ctx.diff.state,
		})
	const syncDiffUrl = () => {
		if (
			store.get().stage !== 'diff' ||
			ctx.diff.mode !== 'baseline' ||
			!ctx.diff.loaded ||
			!ctx.diff.report
		) {
			return
		}
		const next = buildCurrentDiffUrl()
		if (next !== location.href) history.replaceState(history.state, '', next)
	}
	const restoreDocsUrl = () => {
		const active = store.get().focus ? store.get().active : null
		const hash = active ? `#${encodeURIComponent(active)}` : savedDocsHash
		const clean = clearDiffUrl(location.href, hash)
		savedDocsHash = ''
		if (clean !== location.href) history.replaceState(history.state, '', clean)
	}

	let devActions: DevActions | null = null

	const runScopedViewTransition = (
		scope: HTMLElement & { startViewTransition?: (update: () => void) => ViewTransition },
		update: () => void,
	) => {
		if (
			!prefersReducedMotion(store) &&
			'startViewTransition' in scope &&
			typeof scope.startViewTransition === 'function'
		) {
			scope.startViewTransition(update)
		} else {
			update()
		}
	}

	const ctx: Ctx = {
		data,
		page,
		dev: devFeature !== undefined,
		doc,
		store,
		bridge,
		specimens,
		tools: [],
		webmcp: modelContext !== null,
		url,
		fetchText,
		docOf: example => data.docs.find(d => d.examples.includes(example)),
		active: () => {
			const id = store.get().active
			return id ? specimens.get(id) : undefined
		},
		setActive(example, { scroll = false, hash = false } = {}) {
			const specimen = specimens.get(example)
			if (!specimen) return
			clearScrollFollow(scroll || hash ? example : undefined)
			if (ctx.pendingActive !== null) {
				ctx.pendingActive = null
				ctx.emit('pending')
			}
			const previousActive = store.get().active
			if (previousActive !== example) {
				if (previousActive) {
					const previousFrame = specimens.get(previousActive)?.iframe
					if (previousFrame) bridge.highlight(previousFrame, null)
					if (ctx.inspection) inspections.set(previousActive, ctx.inspection)
				}
				for (const s of specimens.values()) s.el.toggleAttribute('data-active', s === specimen)
				store.set({ active: example })
				ctx.inspection = inspections.get(example) ?? null
				ctx.a11y = audits.forExample(example)
				ctx.emit('active')
				ctx.emit('a11y')
				if (store.get().drawer === 'a11y') audits.scheduleA11y(0)
			}
			if (store.get().focus) return
			if (hash && location.hash !== `#${example}`)
				history.replaceState(history.state, '', `#${encodeURIComponent(example)}`)
			if (scroll) {
				if (docView.hidden) pendingDocsScroll = specimen.el
				else
					specimen.el.scrollIntoView({
						block: 'start',
						behavior: prefersReducedMotion(store) ? 'instant' : 'smooth',
					})
			}
		},
		enterFocus(example) {
			focus.enter(example)
		},
		pendingActive: null,
		commitPendingActive() {
			const pending = ctx.pendingActive
			if (!pending) return
			ctx.setActive(pending.example, { hash: false })
		},
		openDrawer(tab, opener, drawerOptions) {
			const state = store.get()
			if (!(state.focus ? focusTabs(ctx) : availableTabs).some(t => t.id === tab)) return
			if (!state.focus) {
				lastTab = tab
				if (tab !== 'diff') lastDocsTab = tab
			}
			const prevActive = document.activeElement
			const wasInDrawer = prevActive instanceof Node && drawer.contains(prevActive)
			if (!state.drawer || opener) {
				drawerOpener =
					opener ??
					(prevActive instanceof HTMLElement &&
					prevActive !== document.body &&
					prevActive !== document.documentElement &&
					!(prevActive instanceof HTMLIFrameElement) &&
					!drawer.contains(prevActive)
						? prevActive
						: null)
			}
			if (tab === 'diff') {
				if (state.stage !== 'diff') {
					if (!docView.hidden) savedDocsScrollTop = stage.scrollTop
					savedDocsHash = location.hash
				}
				pendingDocsScroll = null
				const hasLive = [...specimens.values()].some(
					s => s.ephemeral(s.liveFramework ?? s.framework) !== null,
				)
				const hasBaselineChanges =
					ctx.diff.report !== null && ctx.diff.report.entries.some(e => e.status !== 'unchanged')
				if (hasLive && !hasBaselineChanges && ctx.diff.mode !== 'live') {
					ctx.diff.mode = 'live'
					ctx.emit('diff')
				}
				store.set({ drawer: tab, stage: 'diff', ...layoutNav(state, tab, 'diff') })
				void ctx.loadDiff()
				syncDiffUrl()
			} else {
				if (state.stage === 'diff') restoreDocsUrl()
				store.set({ drawer: tab, stage: 'docs', ...layoutNav(state, tab, 'docs') })
			}
			const tablist = drawer.querySelector('.drawer-tablist')
			const inTablist =
				tablist !== null &&
				document.activeElement instanceof Node &&
				tablist.contains(document.activeElement)
			const lostDrawerFocus =
				wasInDrawer &&
				(!prevActive.isConnected ||
					(prevActive instanceof HTMLElement && prevActive.closest('[hidden]') !== null))
			const shouldFocus = drawerOptions?.focus !== false
			if (shouldFocus || lostDrawerFocus || (!state.focus && isNarrow() && !inTablist))
				focusDrawer(tab)
		},
		toggleDrawer(opener) {
			if (store.get().drawer) ctx.closeDrawer()
			else if (store.get().focus) {
				const tabs = focusTabs(ctx)
				ctx.openDrawer(tabs.find(t => t.id === lastFocusTab)?.id ?? tabs[0]?.id ?? 'webmcp', opener)
			} else ctx.openDrawer(store.get().stage === 'diff' ? 'diff' : lastTab, opener)
		},
		closeDrawer() {
			const state = store.get()
			if (!state.drawer) return
			const wasInDrawer =
				document.activeElement instanceof Node && drawer.contains(document.activeElement)
			const opener = drawerOpener
			drawerOpener = null
			if (state.focus) {
				lastFocusTab = state.drawer
				store.set({ drawer: null, stage: 'docs' })
				if (wasInDrawer) {
					const target =
						opener?.isConnected && !opener.closest('[hidden], [inert], .drawer') ? opener : null
					focusFirst(target, drawer.querySelector<HTMLElement>('.focus-collapse'))
				}
				return
			}
			store.set({ drawer: null, ...layoutNav(state, null) })
			if (isNarrow() || wasInDrawer || state.stage === 'diff') {
				syncDocLayout()
				const fallback =
					isNarrow() && state.stage === 'diff'
						? diffView.querySelector<HTMLElement>('[data-diff-list]')
						: null
				const target =
					opener?.isConnected &&
					!opener.closest('[hidden], [inert], .drawer') &&
					!(opener.closest('.nav-panel') && !store.get().nav)
						? opener
						: null
				focusFirst(target, fallback, dock.querySelector<HTMLElement>('.dock-primary'))
			}
		},
		exitDiff() {
			const state = store.get()
			if (state.stage !== 'diff') return
			restoreDocsUrl()
			if (!state.focus) lastTab = lastDocsTab
			const nextDrawer = state.drawer === 'diff' ? null : state.drawer
			store.set({
				stage: 'docs',
				drawer: nextDrawer,
				...layoutNav(state, nextDrawer, 'docs'),
			})
			stage.focus({ preventScroll: true })
		},
		editorScope,
		editorRoot() {
			const stored = store.get().editorRoots[editorScope]
			return stored ?? page.devRoot ?? ''
		},
		pendingEditorFile: null,
		openSource(file) {
			const state = store.get()
			const uri = buildEditorUri({
				editor: state.editor,
				template: state.editorTemplate,
				root: ctx.editorRoot(),
				file,
			})
			if (uri) {
				ctx.pendingEditorFile = null
				openUri(uri)
				return true
			}
			ctx.pendingEditorFile = file
			ctx.openDrawer(state.focus ? 'code' : 'environment')
			ctx.emit('editor-setup')
			return false
		},
		async openExample(example, framework, stateName) {
			if (framework) store.set({ framework })
			const specimen = specimens.get(example)
			if (specimen) {
				if (store.get().stage === 'diff') ctx.exitDiff()
				ctx.setActive(example, { scroll: true, hash: true })
				const mounted = await specimen.open(framework)
				if (stateName && ctx.active() === specimen) {
					ctx.openDrawer('interactions', undefined, { focus: false })
					await ctx.runState(example, stateName)
				}
				return { example, framework: mounted, navigating: false }
			}
			const target = ctx.docOf(example)
			if (!target) throw new Error(`Unknown example "${example}"`)
			const parts: string[] = []
			if (framework) parts.push(`fw=${encodeURIComponent(framework)}`)
			if (stateName) parts.push(`state=${encodeURIComponent(stateName)}`)
			const search = parts.length > 0 ? `?${parts.join('&')}` : ''
			location.assign(`${url(docPageOf(target))}${search}#${encodeURIComponent(example)}`)
			return { example, framework: framework ?? null, navigating: true }
		},
		runState: (example, state, runOptions) => preview.runState(example, state, runOptions),
		resetInteraction: example => preview.resetInteraction(example),
		interaction: null,
		inspection: null,
		inspectAx: example => preview.inspectAx(example),
		inspectElement: (example, selector, styles, framework) =>
			preview.inspectElement(example, selector, styles, framework),
		previewHtml: (example, previewOptions) => preview.previewHtml(example, previewOptions),
		getSourceCss: (example, framework) => preview.getSourceCss(example, framework),
		listTokens: tokenOptions => preview.listTokens(tokenOptions),
		a11y: null,
		runA11y: example => audits.runA11y(example),
		highlightA11y(target) {
			const frame = ctx.active()?.iframe
			if (frame) bridge.highlight(frame, target)
		},
		editExample: (example, source, editOptions) => edits.editExample(example, source, editOptions),
		resetEdit: example => edits.resetEdit(example),
		async saveEdit(example) {
			if (!devActions) {
				throw new Error('Saving source files is only available in `glimpse dev`')
			}
			const specimen = example ? specimens.get(example) : ctx.active()
			if (specimen) {
				await sources.requireExampleSource(
					specimen.example.id,
					specimen.liveFramework ?? specimen.framework,
				)
			}
			return devActions.saveEdit(specimen?.example.id ?? example)
		},
		buildPrompt: example => edits.buildPrompt(example),
		diff: {
			report: null,
			loaded: false,
			selected: null,
			scope:
				initialDiffLink.active &&
				initialDiffLink.entry &&
				(!doc || !docExamples.has(initialDiffLink.entry))
					? 'all'
					: doc && (doc.kind !== 'home' || doc.examples.length > 0)
						? 'doc'
						: 'all',
			mode: 'baseline',
			view: initialDiffLink.active ? (initialDiffLink.view ?? 'visual') : 'visual',
			compareMode: initialDiffLink.active ? (initialDiffLink.mode ?? 'swipe') : 'swipe',
			state: initialDiffLink.active ? (initialDiffLink.state ?? '') : '',
			releases: null,
			releaseVersion: null,
			loadingRelease: false,
		},
		diffEntries() {
			return entriesForScope(ctx.diff.report, ctx.diff.scope)
		},
		diffPermalink() {
			return buildCurrentDiffUrl()
		},
		loadDiff() {
			diffLoad ??= (async () => {
				const link = pendingDiffLink
				pendingDiffLink = null
				const raw = await fetchJson(url(DIFF_FILE)).catch(() => null)
				let report = decodeDiffReport(raw)
				if (!report) {
					const relRaw = await fetchJson(url(RELEASES_FILE)).catch(() => null)
					const index = decodeReleaseIndex(relRaw)
					if (index && index.releases[0]) {
						ctx.diff.releases = index
						const targetRelease =
							(link?.from ? index.releases.find(r => r.version === link.from) : undefined) ??
							index.releases[0]
						const relJson = await fetchJson(url(targetRelease.file)).catch(() => null)
						const decoded = decodeDiffReport(relJson)
						if (decoded) {
							releaseCache.set(targetRelease.version, decoded)
							loadedReleaseVersion = targetRelease.version
							ctx.diff.releaseVersion = targetRelease.version
							report = decoded
						}
					}
				}
				ctx.diff.report = report
				ctx.diff.loaded = true
				const linked = link && report ? matchDiffLinkEntry(report.entries, link) : null
				if (linked && doc && !docExamples.has(linked.example)) {
					ctx.diff.scope = 'all'
				}
				const scoped = entriesForScope(ctx.diff.report, ctx.diff.scope)
				if (linked) {
					ctx.diff.selected = linked
				} else if (!ctx.diff.selected || !scoped.includes(ctx.diff.selected)) {
					ctx.diff.selected = defaultDiffSelection(scoped)
				}
				ctx.diff.state = resolveDiffState(ctx.diff.selected, link?.state ?? null)
				if (
					!ctx.diff.report &&
					[...specimens.values()].some(s => s.ephemeral(s.liveFramework ?? s.framework) !== null)
				) {
					ctx.diff.mode = 'live'
				}
				syncDiffUrl()
				ctx.emit('diff')
				return ctx.diff.report
			})()
			return diffLoad
		},
		async selectRelease(version) {
			await ctx.loadDiff()
			const index = ctx.diff.releases
			const entry = index?.releases.find(r => r.version === version)
			if (!entry) return null
			if (
				loadedReleaseVersion === version &&
				ctx.diff.releaseVersion === version &&
				ctx.diff.report &&
				!ctx.diff.loadingRelease
			) {
				return ctx.diff.report
			}
			const seq = ++releaseSeq
			const prevExample = ctx.diff.selected?.example ?? null
			const prevEnv = ctx.diff.selected?.environment ?? null
			const cached = releaseCache.get(version)
			let nextReport: DiffReport | null = cached ?? null
			if (!nextReport) {
				ctx.diff.loadingRelease = true
				ctx.diff.releaseVersion = version
				ctx.emit('diff')
				const json = await fetchJson(url(entry.file)).catch(() => null)
				nextReport = decodeDiffReport(json)
				if (nextReport) releaseCache.set(version, nextReport)
			}
			if (seq !== releaseSeq) return nextReport
			ctx.diff.loadingRelease = false
			if (!nextReport) {
				ctx.diff.releaseVersion = loadedReleaseVersion
				ctx.emit('diff')
				return null
			}
			loadedReleaseVersion = version
			ctx.diff.releaseVersion = version
			ctx.diff.report = nextReport
			const scoped = entriesForScope(nextReport, ctx.diff.scope)
			const preserved = prevExample
				? (scoped.find(e => e.example === prevExample && e.environment === prevEnv) ??
					scoped.find(e => e.example === prevExample) ??
					null)
				: null
			ctx.diff.selected = preserved ?? defaultDiffSelection(scoped)
			ctx.diff.state = resolveDiffState(ctx.diff.selected, ctx.diff.state || null)
			syncDiffUrl()
			ctx.emit('diff')
			return nextReport
		},
		selectDiff(entry) {
			const sameEntry =
				ctx.diff.selected !== null &&
				entry !== null &&
				diffEntryId(ctx.diff.selected) === diffEntryId(entry)
			ctx.diff.selected = entry
			ctx.diff.state = resolveDiffState(entry, sameEntry ? ctx.diff.state : null)
			const collapse =
				!store.get().focus && entry !== null && isNarrow() && store.get().drawer === 'diff'
			if (collapse) store.set({ drawer: null })
			syncDiffUrl()
			ctx.emit('diff')
			if (collapse) diffView.focus()
		},
		setDiffScope(scope) {
			const next: DiffScope = doc ? scope : 'all'
			if (ctx.diff.scope === next) return
			ctx.diff.scope = next
			const scoped = entriesForScope(ctx.diff.report, next)
			if (!ctx.diff.selected || !scoped.includes(ctx.diff.selected)) {
				ctx.diff.selected = defaultDiffSelection(scoped)
				ctx.diff.state = resolveDiffState(ctx.diff.selected, null)
			}
			syncDiffUrl()
			ctx.emit('diff')
		},
		setDiffMode(mode: DiffMode) {
			if (ctx.diff.mode === mode) return
			ctx.diff.mode = mode
			if (mode === 'baseline') syncDiffUrl()
			ctx.emit('diff')
		},
		setDiffView(view) {
			if (ctx.diff.view === view) return
			ctx.diff.view = view
			syncDiffUrl()
			ctx.emit('diff')
		},
		setDiffCompareMode(mode) {
			if (ctx.diff.compareMode === mode) return
			ctx.diff.compareMode = mode
			syncDiffUrl()
			ctx.emit('diff')
		},
		setDiffState(state) {
			const next = resolveDiffState(ctx.diff.selected, state)
			if (ctx.diff.state === next) return
			ctx.diff.state = next
			syncDiffUrl()
			ctx.emit('diff')
		},
		acceptBaseline(entryId) {
			if (!devActions) {
				return Promise.reject(new Error('Accepting baselines is only available in `glimpse dev`'))
			}
			return devActions.acceptBaseline(entryId)
		},
		acceptBaselines(entryIds) {
			if (!devActions) {
				return Promise.reject(new Error('Accepting baselines is only available in `glimpse dev`'))
			}
			return devActions.acceptBaselines(entryIds)
		},
		setPreviewWidth(example, width) {
			if (width === null) previewWidths.delete(example)
			else previewWidths.set(example, Math.round(width))
			ctx.emit('width')
			syncDocLayout()
		},
		setResizing(active) {
			app.toggleAttribute('data-resizing', active)
		},
		maxPreviewWidth() {
			const stageW = stage.clientWidth
			if (store.get().focus) return Math.max(MIN_PREVIEW_WIDTH, (stageW || window.innerWidth) - 64)
			return stageW > 0 ? Math.max(MIN_PREVIEW_WIDTH, stageW - docPadX(stageW)) : 1400
		},
		agentActions() {
			return getAgentActions()
		},
		calls: [],
		async callTool(name, input) {
			const tool = ctx.tools.find(t => t.name === name)
			const started = performance.now()
			const result = tool ? await callTool(tool, input) : { error: `Unknown tool "${name}"` }
			const ms = performance.now() - started
			const ok = toolSucceeded(result)
			record({ tool: name, ok, ms, at: Date.now(), source: 'workbench' })
			return { result, ms, ok }
		},
		emit(event) {
			for (const listener of listeners.get(event) ?? []) listener()
		},
		on(event, listener) {
			const set = listeners.get(event) ?? new Set()
			set.add(listener)
			listeners.set(event, set)
			return () => set.delete(listener)
		},
	}

	const audits = createAudits(ctx)
	cleanups.push(audits.clearA11yTimer)
	const edits = createEditActions(ctx, options, () => devActions)
	const preview = createPreviewActions(ctx, inspections, relPath =>
		fetchText(previewOrigin ? new URL(relPath, previewOrigin).href : url(relPath)),
	)
	if (devFeature) {
		devActions = devFeature.createActions({
			ctx,
			...(options.postJson ? { postJson: options.postJson } : {}),
			applyAcceptedReport(nextReport) {
				const previousSelectedId = ctx.diff.selected ? diffEntryId(ctx.diff.selected) : null
				ctx.diff.report = nextReport
				ctx.diff.loaded = true
				diffLoad = Promise.resolve(nextReport)
				const scoped = entriesForScope(nextReport, ctx.diff.scope)
				const preserved =
					previousSelectedId !== null
						? (scoped.find(entry => diffEntryId(entry) === previousSelectedId) ?? null)
						: null
				ctx.diff.selected = preserved ?? defaultDiffSelection(scoped)
				ctx.emit('diff')
			},
		})
	}

	const record = (call: ToolCall) => {
		ctx.calls.unshift(call)
		ctx.calls.length = Math.min(ctx.calls.length, 50)
		ctx.emit('calls')
	}

	const api = createWorkbenchApi(ctx, (target, section) => {
		nav.close()
		focus.leave('navigation')
		if (store.get().stage === 'diff') ctx.exitDiff()
		const hash = section ? '#' + encodeURIComponent(section) : ''
		if (target !== doc) {
			location.assign(url(docPageOf(target)) + hash)
			return true
		}
		history.pushState(history.state, '', hash || location.pathname + location.search)
		if (section && specimens.has(section)) ctx.setActive(section, { scroll: true })
		else if (section) document.getElementById(section)?.scrollIntoView()
		else setScrollTopInstant(stage, 0)
		syncOutline(section)
		return false
	})
	const previewAgent = createPreviewAgent(ctx)
	const sources = createSourceAccess(ctx, sourceLoader)
	const remixes = createRemixes(ctx, api)
	const toolsFor = (surface: WorkbenchApi) => [
		...glimpseTools(surface).map(sources.withSources),
		...(devFeature ? devFeature.createTools(api) : []),
	]
	const logged = (tool: ToolDefinition): ToolDefinition => ({
		...tool,
		async execute(input) {
			const started = performance.now()
			agentCallsInFlight++
			let ok = false
			try {
				const result = await tool.execute(input)
				ok = toolSucceeded(result)
				return result
			} finally {
				record({
					tool: tool.name,
					ok,
					ms: performance.now() - started,
					at: Date.now(),
					source: 'agent',
				})
				agentCallsInFlight = Math.max(0, agentCallsInFlight - 1)
			}
		},
	})
	const baseTools = toolsFor(api)
	ctx.tools = baseTools
	const loggedBase = toolsFor(remixes.agent).map(logged)
	const { eager } = options
	if (eager && eager.modelContext === modelContext) {
		const names = new Set(eager.tools.map(tool => tool.name))
		cleanups.push(
			eager.unregister,
			registerGlimpseTools(
				loggedBase.filter(tool => !names.has(tool.name)),
				modelContext,
			),
		)
	} else {
		eager?.unregister()
		cleanups.push(registerGlimpseTools(loggedBase, modelContext))
	}
	options.onToolsReady?.(loggedBase)

	const agentTools = previewAgentTools(previewAgent)
	const loggedAgentTools = agentTools.map(logged)
	let loggedTools = loggedBase
	let unregisterAgent: (() => void) | undefined
	function syncAgentTools() {
		const enabled = ctx.active()?.hasAgent() === true
		if (enabled === !!unregisterAgent) return
		unregisterAgent?.()
		unregisterAgent = enabled ? registerGlimpseTools(loggedAgentTools, modelContext) : undefined
		ctx.tools = enabled ? [...baseTools, ...agentTools] : baseTools
		loggedTools = enabled ? [...loggedBase, ...loggedAgentTools] : loggedBase
		ctx.emit('tools')
	}
	cleanups.push(ctx.on('active', syncAgentTools), () => {
		unregisterAgent?.()
		ctx.tools = baseTools
		loggedTools = loggedBase
	})

	const ssrApp = mount.querySelector<HTMLElement>(':scope > .app[data-glimpse-ssr]')
	const ssrStage = ssrApp?.querySelector<HTMLElement>(':scope > main.stage') ?? null
	const ssrDocView = ssrStage?.querySelector<HTMLElement>(':scope > .doc-view') ?? null
	const canHydrateInPlace = ssrApp !== null && ssrStage !== null && ssrDocView !== null

	const stage = canHydrateInPlace
		? ssrStage
		: h('main', { class: 'stage', id: 'glimpse-stage', tabindex: -1 })
	const docView = canHydrateInPlace ? ssrDocView : h('div', { class: 'doc-view' })
	const diff = createDiffView(ctx, cleanups, devFeature)
	const diffView = diff.el
	if (canHydrateInPlace) stage.append(diffView)
	else stage.append(docView, diffView)

	let drawerEl: HTMLElement | null = null
	const isWorkbenchGuarded = (): boolean => {
		if (ctx.interaction?.running) return true
		if (agentCallsInFlight > 0) return true
		const lastAgent = ctx.calls.find(c => c.source === 'agent')
		if (lastAgent && Date.now() - lastAgent.at < AGENT_HOLD_MS) return true
		const focused = document.activeElement
		if (
			drawerEl &&
			focused instanceof HTMLElement &&
			drawerEl.contains(focused) &&
			focused.matches('input, textarea, select, [contenteditable="true"]')
		) {
			return true
		}
		return false
	}

	// Capture pre-hydration user interaction state before renderDoc moves #glimpse-doc out of mount.
	const previousScrollTop = mount.querySelector<HTMLElement>('.stage')?.scrollTop ?? 0
	const previousOverviewOpen = !doc
		? new Map(
				[...mount.querySelectorAll<HTMLDetailsElement>('details.overview-section[id]')].map(el => [
					el.id,
					el.open,
				]),
			)
		: null
	const navScrollTop = mount.querySelector<HTMLElement>('.nav-scroll')?.scrollTop ?? 0
	const previousNavEl = mount.querySelector<HTMLElement>('aside.nav')
	const previousNavTarget =
		previousNavEl &&
		document.activeElement instanceof HTMLElement &&
		previousNavEl.contains(document.activeElement)
			? document.activeElement.closest<HTMLElement>('[data-path]')
			: null
	const previousNavFocus = previousNavTarget?.dataset['path']
		? {
				path: previousNavTarget.dataset['path'],
				rail: Boolean(previousNavTarget.closest('.nav-rail')),
			}
		: null
	const previousFilterEl = mount.querySelector<HTMLInputElement>('.nav-filter input')
	const previousFilter = previousFilterEl?.value ?? ''
	const wasFilterFocused = previousFilterEl !== null && document.activeElement === previousFilterEl
	const previousFilterSelection =
		wasFilterFocused &&
		previousFilterEl.selectionStart !== null &&
		previousFilterEl.selectionEnd !== null
			? ([previousFilterEl.selectionStart, previousFilterEl.selectionEnd] as const)
			: null

	let stepSection: (delta: number) => boolean = noStepSection
	let hasSections: () => boolean = noStepSection
	let activatePinSlot: (slot: string) => void = noop
	const palette = createPalette(ctx, storage, cleanups, slot => activatePinSlot(slot))
	const nav = createNav(ctx, {
		isOverlay: isNarrow,
		isCompact,
		initialFilter: previousFilter,
		paletteId: PALETTE_ID,
		stepSection: delta => stepSection(delta),
		hasSections: () => hasSections(),
		reopen: target => {
			api.openDoc?.(target)
		},
		focusStage: () => stage.focus({ preventScroll: true }),
	})
	activatePinSlot = nav.activatePin
	cleanups.push(() => nav.dispose())
	let syncOutline: (preferredId?: string) => void = noopSyncToc
	let focusTarget: () => string | null = () => store.get().active
	let resetFocusOutline: (id: string) => void = noopSyncToc
	let outlineInline: HTMLElement | null = null
	if (doc) {
		const rendered = renderDoc(
			ctx,
			doc,
			mount,
			stage,
			docView,
			cleanups,
			isWorkbenchGuarded,
			sourceLoader,
		)
		const docLayout = rendered.layout
		outlineInline = rendered.inline
		syncDocLayout = () => rendered.applyLayout(previewWidths)
		const header = docLayout.querySelector<HTMLElement>('.doc-header, .home-hero')
		if (header) nav.addHeader(header)
		getAgentActions = rendered.agentActions
		clearScrollFollow = rendered.clearPending
		releaseScrollFollow = rendered.releasePending
		syncOutline = rendered.syncOutline
		focusTarget = rendered.focusTarget
		resetFocusOutline = rendered.resetFocusOutline
		stepSection = rendered.stepSection
		hasSections = rendered.hasSections
		nav.syncHints()
		if (docLayout.parentNode !== docView) docView.replaceChildren(docLayout)
	} else {
		docView.replaceChildren(renderOverview(ctx))
	}
	replayEarlyBridgeMessages(bridge)

	const dock = createDock(ctx, palette.trigger)
	const drawer = createDrawer(ctx, cleanups, devFeature)
	drawerEl = drawer
	const announcement = h('span', { class: 'sr-only', role: 'status' })
	drawer.append(announcement)
	cleanups.push(
		ctx.on('interaction', () => {
			const run = ctx.interaction
			const state =
				run && specimens.get(run.example)?.example.states.find(s => s.name === run.state)
			announcement.textContent =
				run &&
				state &&
				!run.running &&
				!run.error &&
				run.cursor === state.steps.length &&
				run.results.length === state.steps.length &&
				run.results.every(step => step.ok)
					? state.name + ' replayed successfully'
					: ''
			if (
				stage.hasAttribute('inert') &&
				store.get().drawer === 'interactions' &&
				stage.contains(document.activeElement)
			)
				focusDrawer('interactions')
		}),
		ctx.on('a11y', () => {
			const report = ctx.a11y?.report
			announcement.textContent =
				report?.available && !ctx.a11y?.running && !report.error
					? `Audit complete. Violations ${report.violations.length}, for review ${report.incomplete.length}, passed ${report.passes}`
					: ''
		}),
	)
	const onDrawerFocusOut = () => {
		queueMicrotask(() => releaseScrollFollow())
	}
	drawer.addEventListener('focusout', onDrawerFocusOut)
	cleanups.push(() => drawer.removeEventListener('focusout', onDrawerFocusOut))
	cleanups.push(
		ctx.on('inspection', () => {
			const id = store.get().active
			if (id && ctx.inspection) inspections.set(id, ctx.inspection)
		}),
		ctx.on('props', () => audits.invalidateA11y()),
		ctx.on('controls', () => audits.invalidateA11y()),
		ctx.on('edit', () => audits.invalidateA11y()),
		ctx.on('interaction', () => {
			if (!ctx.interaction?.running) audits.invalidateA11y()
		}),
	)
	const focusDrawer = (tab: DrawerTab) => {
		const tabButton = drawer.querySelector<HTMLElement>(`ui-tabs-tab[value="${tab}"] button`)
		const closeFallback = store.get().focus
			? drawer.querySelector<HTMLElement>('.focus-collapse')
			: drawer.querySelector<HTMLElement>('button[aria-label="Close workbench"]')
		const target =
			tab === 'diff'
				? (drawer.querySelector<HTMLElement>('.diff-item[aria-current="true"]') ??
					drawer.querySelector<HTMLElement>('.diff-item') ??
					tabButton ??
					closeFallback ??
					drawer.querySelector<HTMLElement>('button'))
				: (tabButton ?? closeFallback)
		target?.focus()
	}
	const skipLink = h(
		'a',
		{
			class: 'skip-link',
			href: '#glimpse-stage',
			onclick: (event: Event) => {
				event.preventDefault()
				if (isNarrow() && store.get().nav) store.set({ nav: false })
				stage.focus()
			},
		},
		'Skip to content',
	)
	const dismiss = () => {
		if (store.get().drawer) ctx.closeDrawer()
		else if (isNarrow() && store.get().nav) nav.toggleNav()
	}
	const backdrop = h('div', { class: 'shell-backdrop', hidden: true, onclick: dismiss })
	let app: HTMLElement
	if (canHydrateInPlace) {
		app = ssrApp
		app.dataset['hydrated'] = ''
		delete app.dataset['glimpseSsr']
		app.prepend(skipLink)
		const existingNav = app.querySelector(':scope > aside.nav')
		if (existingNav) existingNav.replaceWith(nav.el)
		else stage.before(nav.el)
		app.querySelector(':scope > .doc-outline-inline')?.remove()
		if (outlineInline) stage.after(outlineInline)
		const existingBackdrop = app.querySelector(':scope > .shell-backdrop')
		if (existingBackdrop) existingBackdrop.replaceWith(backdrop)
		else (outlineInline ?? stage).after(backdrop)
		const existingDrawer = app.querySelector(':scope > aside.drawer')
		if (existingDrawer) existingDrawer.replaceWith(drawer)
		else backdrop.after(drawer)
		const existingDock = app.querySelector(':scope > .dock')
		if (existingDock) existingDock.replaceWith(dock)
		else drawer.after(dock)
		app.querySelector(':scope > ui-dialog.palette')?.remove()
		app.querySelector(':scope > .nav-hints')?.remove()
		app.querySelector(':scope > .nav-status')?.remove()
		dock.after(palette.el, nav.overlay, nav.status)
	} else {
		app = h(
			'div',
			{ class: 'app', 'data-hydrated': '' },
			skipLink,
			nav.el,
			stage,
			outlineInline,
			backdrop,
			drawer,
			dock,
			palette.el,
			nav.overlay,
			nav.status,
		)
		mount.replaceChildren(app)
	}
	const restoreDocs = (docsDrawer: DrawerTab | null) => {
		const docs = { focus: null, drawer: docsDrawer, stage: 'docs' } as const
		store.set({ ...docs, ...layoutNav({ ...store.get(), ...docs }, docsDrawer) })
	}
	const focus = createFocus(
		ctx,
		app,
		stage,
		remixes.pill,
		PALETTE_ID,
		{
			toggle: () => nav.toggleCurrentPin(),
			slot: () => nav.currentPinSlot(),
			canPin: () => nav.canPin(),
		},
		() => focusTarget(),
		id => resetFocusOutline(id),
		restoreDocs,
		cleanups,
	)
	exitPreview = iframe => {
		if (stage.hasAttribute('inert') || !iframe.isConnected) return false
		if (document.querySelector('ui-dialog[open], ui-dialog-content:not([hidden])') !== null)
			return false
		window.focus()
		const state = store.get()
		if (state.focus) {
			focus.focusBar()
			if (document.activeElement === iframe) stage.focus({ preventScroll: true })
			return true
		}
		if (state.stage === 'diff') {
			const target =
				visibleControl(diffView, '.diff-header button:not([hidden]):not([disabled])') ?? diffView
			target.focus({ preventScroll: true })
			if (document.activeElement !== target) stage.focus({ preventScroll: true })
			else if (target !== diffView) target.scrollIntoView({ block: 'nearest', behavior: 'instant' })
			return true
		}
		const specimenEl = iframe.closest<HTMLElement>('.specimen')
		const fallback =
			(specimenEl
				? visibleControl(specimenEl, '.specimen-focus:not([hidden]):not([disabled])')
				: null) ?? stage
		if (nav.revealCurrent(fallback) && document.activeElement !== iframe) return true
		fallback.focus({ preventScroll: true })
		if (document.activeElement !== fallback) stage.focus({ preventScroll: true })
		else if (fallback !== stage) fallback.scrollIntoView({ block: 'nearest', behavior: 'instant' })
		return true
	}
	Reflect.deleteProperty(window, '__glimpseClearBoot')
	delete html.dataset['glimpseNav']
	delete html.dataset['glimpseDrawer']
	delete html.dataset['glimpseFocus']
	delete html.dataset['glimpseViewport']
	html.style.removeProperty('--glimpse-preview-width')
	html.style.removeProperty('--glimpse-dock-label')
	cleanups.push(bindKeyHints(app))
	const onIframeExitKey = (event: KeyboardEvent) => {
		if (
			event.defaultPrevented ||
			event.isComposing ||
			event.repeat ||
			!event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			(event.code !== 'Period' && event.key !== '.')
		) {
			return
		}
		if (document.activeElement instanceof HTMLIFrameElement && exitPreview(document.activeElement))
			event.preventDefault()
	}
	window.addEventListener('keydown', onIframeExitKey, { capture: true })
	cleanups.push(() => window.removeEventListener('keydown', onIframeExitKey, { capture: true }))
	const onEscape = (event: KeyboardEvent) => {
		if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat)
			return
		if (store.get().focus || !isNarrow()) return
		if (event.target instanceof Element && event.target.closest('ui-dialog-content')) return
		dismiss()
	}
	window.addEventListener('keydown', onEscape)
	cleanups.push(() => window.removeEventListener('keydown', onEscape))

	const previousReduceMotion = html.dataset['glimpseReduceMotion']
	cleanups.push(() => {
		if (previousReduceMotion === undefined) delete html.dataset['glimpseReduceMotion']
		else html.dataset['glimpseReduceMotion'] = previousReduceMotion
	})

	const onPageSwap = (event: Event) => {
		focus.cancelTransition()
		const transition: unknown = Reflect.get(event, 'viewTransition')
		if (
			prefersReducedMotion(store) &&
			isObject(transition) &&
			typeof transition['skipTransition'] === 'function'
		) {
			Reflect.apply(transition['skipTransition'], transition, [])
		}
	}
	window.addEventListener('pageswap', onPageSwap)
	cleanups.push(() => window.removeEventListener('pageswap', onPageSwap))

	const syncInert = (state: ShellState) => {
		const drawerOverlay = !state.focus && isNarrow() && state.drawer !== null
		const navOverlay = !state.focus && isNarrow() && state.nav && !drawerOverlay
		backdrop.hidden = !drawerOverlay && !navOverlay
		setInert(skipLink, drawerOverlay || navOverlay)
		setInert(stage, drawerOverlay || navOverlay)
		if (outlineInline) setInert(outlineInline, drawerOverlay || navOverlay)
		setInert(nav.el, drawerOverlay)
		setInert(drawer, navOverlay)
		setInert(dock, drawerOverlay || navOverlay)
	}

	const apply = (state: ShellState, previous?: ShellState) => {
		if (previous && Boolean(state.focus) !== Boolean(previous.focus)) drawerOpener = null
		if (state.env.reduceMotion) html.dataset['glimpseReduceMotion'] = 'true'
		else delete html.dataset['glimpseReduceMotion']
		app.dataset['nav'] = state.nav ? 'open' : 'rail'
		app.dataset['drawer'] = state.drawer ?? 'closed'
		const viewport = VIEWPORTS.find(v => v.id === state.viewport)
		app.style.setProperty(
			'--glimpse-preview-width',
			viewport?.width ? `${viewport.width}px` : '100%',
		)
		app.dataset['viewport'] = state.viewport
		syncInert(state)
		if (state.drawer && state.drawer !== previous?.drawer) {
			drawer.querySelector(`ui-tabs-tab[value="${state.drawer}"] button`)?.scrollIntoView({
				block: 'nearest',
				inline: 'nearest',
			})
			if (!previous && isNarrow()) focusDrawer(state.drawer)
		}
		if (previous?.stage !== state.stage) {
			const update = () => {
				if (store.get().stage !== state.stage) return
				docView.hidden = state.stage === 'diff'
				if (outlineInline) outlineInline.hidden = docView.hidden
				diffView.hidden = state.stage !== 'diff'
				if (previous?.stage === 'diff' && state.stage !== 'diff') diff.leave()
				if (previous && state.stage === 'docs') {
					if (pendingDocsScroll) {
						pendingDocsScroll.scrollIntoView({ block: 'start', behavior: 'instant' })
						pendingDocsScroll = null
					} else setScrollTopInstant(stage, savedDocsScrollTop)
					syncOutline()
				}
			}
			if (previous && !state.focus && !previous.focus) {
				focus.cancelTransition()
				runScopedViewTransition(stage, update)
			} else update()
		}
		if (previous && previous.env !== state.env) bridge.broadcastEnv(state.env)
		if (previous?.drawer === 'a11y' && state.drawer !== 'a11y') {
			audits.clearA11yTimer()
			ctx.highlightA11y(null)
		}
		if (
			state.drawer !== 'a11y' &&
			previous &&
			(previous.env !== state.env || previous.framework !== state.framework)
		) {
			audits.invalidateA11y(true)
		}
		if (
			state.drawer === 'a11y' &&
			(!previous ||
				previous.drawer !== 'a11y' ||
				previous.env !== state.env ||
				previous.framework !== state.framework)
		) {
			audits.scheduleA11y(!previous || previous.drawer !== 'a11y' ? 0 : 180)
		}
	}
	apply(store.get())
	if (wasFilterFocused) nav.restoreFilterFocus(previousFilterSelection)
	const navScroll = nav.el.querySelector<HTMLElement>('.nav-scroll')
	if (navScroll && navScrollTop > 0) navScroll.scrollTop = navScrollTop
	if (!wasFilterFocused) nav.restoreFocus(previousNavFocus)
	syncDocLayout()
	cleanups.push(store.subscribe(apply))
	if (typeof ResizeObserver === 'function') {
		const stageObserver = new ResizeObserver(() => {
			syncDocLayout()
			syncOutline()
		})
		stageObserver.observe(stage)
		cleanups.push(() => stageObserver.disconnect())
	}
	if (themeQuery && typeof themeQuery.addEventListener === 'function') {
		themeQuery.addEventListener('change', syncChromeTheme)
		cleanups.push(() => themeQuery.removeEventListener('change', syncChromeTheme))
	}
	const onLayoutChange = () => {
		const state = store.get()
		store.set(layoutNav(state, state.drawer))
		if (!state.focus && isNarrow() && state.drawer && !drawer.contains(document.activeElement))
			focusDrawer(state.drawer)
	}
	for (const query of [narrowQuery, compactQuery]) {
		query?.addEventListener?.('change', onLayoutChange)
		cleanups.push(() => query?.removeEventListener?.('change', onLayoutChange))
	}
	if (store.get().stage === 'diff') void ctx.loadDiff()

	cleanups.push(
		registerShortcut('mod+j', () => ctx.toggleDrawer(), {
			description: 'Toggle workbench',
		}),
		registerShortcut(
			'mod+b',
			() => {
				if (!store.get().focus) nav.toggleNav()
			},
			{
				description: 'Toggle navigation',
			},
		),
		registerShortcut(
			'mod+/',
			() => {
				if (!store.get().focus) nav.focusFilter()
			},
			{ description: 'Filter docs' },
		),
	)

	if (!doc) {
		syncOverviewSections(stage, fromHash)
		if (previousOverviewOpen && previousOverviewOpen.size > 0 && !fromHash) {
			for (const section of stage.querySelectorAll<HTMLDetailsElement>(
				'details.overview-section[id]',
			)) {
				const open = previousOverviewOpen.get(section.id)
				if (open !== undefined) section.open = open
			}
		}
	}
	const first = doc?.examples.find(id => specimens.has(id))
	if (specimens.has(fromHash)) ctx.setActive(fromHash, { hash: true })
	else if (first) ctx.setActive(first)
	cleanups.push(restoreScroll(stage, fromHash, previousScrollTop))
	syncOutline(fromHash || undefined)
	const stateName = initialDiffLink.active ? null : destination.searchParams.get('state')
	if (stateName !== null) {
		destination.searchParams.delete('state')
		history.replaceState(history.state, '', destination.href)
		if (
			stateName &&
			specimens.get(fromHash)?.example.states.some(state => state.name === stateName)
		) {
			void ctx.openExample(fromHash, undefined, stateName).catch(() => {})
		}
	}
	focus.restore()
	const onHash = () => {
		const id = hashTarget()
		if (!doc) {
			syncOverviewSections(stage, id)
			return
		}
		if (specimens.has(id)) {
			if (store.get().stage === 'diff') ctx.exitDiff()
			ctx.setActive(id, { scroll: true })
			syncOutline(id)
		} else if (id) {
			syncOutline(id)
		}
	}
	window.addEventListener('hashchange', onHash)
	cleanups.push(() => window.removeEventListener('hashchange', onHash))

	cleanups.push(installDevTools(ctx, api, () => loggedTools, sources))

	devActions?.mountSync(cleanups)

	return {
		ctx,
		dispose() {
			for (const cleanup of cleanups.splice(0)) cleanup()
			bridge.dispose()
			options.onDispose?.()
		},
	}
}

function replayEarlyBridgeMessages(bridge: Bridge): void {
	const raw: unknown = Reflect.get(window, '__glimpseEarly')
	Reflect.deleteProperty(window, '__glimpseEarly')
	if (!isObject(raw)) return
	const drain: unknown = raw['drain']
	if (typeof drain !== 'function') return
	let entries: unknown
	try {
		entries = Reflect.apply(drain, undefined, [])
	} catch {
		return
	}
	if (!Array.isArray(entries)) return
	for (const entry of entries) {
		if (Array.isArray(entry) && entry.length === 3 && typeof entry[0] === 'string') {
			bridge.ingest(entry[0], entry[1], entry[2])
		}
	}
}

function focusFirst(...targets: (HTMLElement | null | undefined)[]): void {
	for (const target of targets) {
		if (!target) continue
		target.focus()
		if (document.activeElement === target) return
	}
}

function visibleControl(root: ParentNode, selector: string): HTMLElement | null {
	for (const candidate of root.querySelectorAll<HTMLElement>(selector)) {
		if (!candidate.closest('[hidden]')) return candidate
	}
	return null
}

function hashTarget(): string {
	try {
		return decodeURIComponent(location.hash.slice(1))
	} catch {
		return ''
	}
}

const SCROLL_KEY = 'glimpse:scroll'

function setScrollTopInstant(stage: HTMLElement, top: number): void {
	if (typeof stage.scrollTo === 'function') stage.scrollTo({ top, behavior: 'instant' })
	if (stage.scrollTop !== top) stage.scrollTop = top
}

function restoreScroll(stage: HTMLElement, hash: string, preHydrationScrollTop: number) {
	const key = SCROLL_KEY + ':' + location.pathname
	const target = hash && document.getElementById(hash)
	if (target && stage.contains(target))
		target.scrollIntoView({ block: 'start', behavior: 'instant' })
	else if (preHydrationScrollTop > 0) setScrollTopInstant(stage, preHydrationScrollTop)
	else if (!hash) {
		try {
			const saved = Number(sessionStorage.getItem(key))
			if (Number.isFinite(saved) && saved > 0) setScrollTopInstant(stage, saved)
		} catch {}
	}
	const save = () => {
		try {
			sessionStorage.setItem(key, String(stage.scrollTop))
		} catch {}
	}
	window.addEventListener('pagehide', save)
	return () => window.removeEventListener('pagehide', save)
}

const noop = (): void => {}
const returnFalse = (): boolean => false
const noopSyncToc = (_preferredId?: string): void => {}
const noStepSection = (): boolean => false
