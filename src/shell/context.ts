import type { Control } from '../controls.js'
import type {
	A11yReport,
	CanvasEnv,
	ElementInspection,
	Inspection,
	PropsPayload,
	TokenList,
} from '../runtime/protocol.js'
import type { ShellData, ShellDoc, ShellExample, ShellPage, ShellVariant } from '../shell-data.js'
import type { Bridge, RunResult, StepResult } from './bridge.js'
import type {
	DiffCompareMode,
	DiffEntry,
	DiffReport,
	DiffStatus,
	DiffViewMode,
	ReleaseIndex,
} from './diff.js'
import type { IconName } from './dom.js'
import type { DeltaPrompt, EphemeralEdit } from './playground.js'
import type { DrawerTab, Store, Viewport } from './store.js'
import type { OpenResult, ToolDefinition, WorkbenchApi } from './tools.js'

export interface PostJsonResponse {
	ok: boolean
	status: number
	data: unknown
}

export interface AgentAction {
	id: string
	label: string
	icon: IconName
	keywords?: string
	run(): void
}

export interface Specimen {
	example: ShellExample
	el: HTMLElement
	iframe: HTMLIFrameElement | null
	framework: string
	liveFramework: string | null
	readonly generation: number
	variant(): ShellVariant | undefined
	liveVariant(): ShellVariant | undefined
	baseSource(framework?: string): string
	ephemeral(framework?: string): EphemeralEdit | null
	applyEphemeral(edit: EphemeralEdit): Promise<PropsPayload>
	resetEphemeral(framework?: string): Promise<void>
	markSaved(framework: string, source: string): void
	setFramework(framework: string): Promise<void>
	open(framework?: string): Promise<string | null>
	props(): PropsPayload
	propOverrides(framework?: string): PropsPayload
	setProps(patch: PropsPayload, options?: { external?: boolean }): Promise<PropsPayload>
	resetProps(): Promise<PropsPayload>
	remount(options?: { resetControls?: boolean }): Promise<void>
	load(): Promise<void>
	hasAgent(): boolean
	ready(): Promise<void>
	recreate(): void
	canvasUrl(): string
	permalink(focus?: boolean): string
	ensureSource(): Promise<void>
	sourceError?(): string | null
	resetWidth(): void
}

export interface EditExampleResult {
	example: string
	framework: string
	entryUrl: string
	cssUrl: string | null
	cssApplied?: boolean
	sandboxed?: boolean
	controls: Control[]
	props: PropsPayload
}

export interface AcceptBaselineResult {
	accepted: DiffEntry
	report: DiffReport
	counts: Record<DiffStatus, number>
}

export interface AcceptBaselinesResult {
	accepted: DiffEntry[]
	report: DiffReport
	counts: Record<DiffStatus, number>
}

export interface ElementInspectResult {
	example: string
	framework: string
	env: { theme: CanvasEnv['theme']; dir: CanvasEnv['dir'] }
	inspection: ElementInspection
}

export interface PreviewHtmlResult {
	example: string
	framework: string
	env: CanvasEnv
	viewport: Viewport
	width: number
	height: number
	html: string
	css: string
	truncated: boolean
	document?: string
}

export interface SourceCssResult {
	css: string | null
	cssTruncated: boolean
	tokensReferenced: string[]
}

export interface InteractionRun {
	example: string
	state: string
	generation: number
	cursor: number
	results: StepResult[]
	running: boolean
	error: string | null
}

export interface ToolCall {
	tool: string
	ok: boolean
	ms: number
	at: number
	source: 'workbench' | 'agent'
}

export type DiffScope = 'doc' | 'all'
export type DiffMode = 'live' | 'baseline'

export interface A11yState {
	example: string
	framework: string | null
	running: boolean
	report: A11yReport | null
	error: string | null
}

export interface PendingActive {
	example: string
	title: string
	direction: -1 | 1
}

export interface Ctx {
	data: ShellData
	page: ShellPage
	dev: boolean
	doc: ShellDoc | null
	store: Store
	bridge: Bridge
	specimens: Map<string, Specimen>
	tools: ToolDefinition[]
	webmcp: boolean
	url(target: string): string
	fetchText(url: string): Promise<string>
	docOf(example: string): ShellDoc | undefined
	active(): Specimen | undefined
	setActive(example: string, options?: { scroll?: boolean; hash?: boolean }): void
	enterFocus(example: string): void
	pendingActive: PendingActive | null
	commitPendingActive(): void
	openDrawer(tab: DrawerTab, opener?: HTMLElement, options?: { focus?: boolean }): void
	closeDrawer(): void
	toggleDrawer(opener?: HTMLElement): void
	exitDiff(): void
	editorScope: string
	editorRoot(): string
	pendingEditorFile: string | null
	openSource(file: string): boolean
	openExample(example: string, framework?: string, stateName?: string): Promise<OpenResult>
	runState(
		example: string,
		state: string,
		options?: { single?: boolean; resetControls?: boolean; onStep?: (r: StepResult) => void },
	): Promise<RunResult>
	resetInteraction(example: string): Promise<void>
	interaction: InteractionRun | null
	inspection: Inspection | null
	inspectAx(example?: string): Promise<Inspection>
	inspectElement(
		example: string | undefined,
		selector: string,
		styles?: string[],
		framework?: string,
	): Promise<ElementInspectResult>
	previewHtml(example?: string, options?: { includeDocument?: boolean }): Promise<PreviewHtmlResult>
	getSourceCss(example: string, framework?: string): Promise<SourceCssResult>
	listTokens(options?: { query?: string; example?: string; limit?: number }): Promise<TokenList>
	a11y: A11yState | null
	runA11y(example?: string): Promise<A11yReport>
	highlightA11y(target: string[] | null): void
	editExample(
		example: string,
		source: string,
		options?: { framework?: string; css?: string },
	): Promise<EditExampleResult>
	resetEdit(example?: string): Promise<void>
	saveEdit(example?: string): Promise<{ ok: true; file: string }>
	buildPrompt(example?: string): DeltaPrompt
	diff: {
		report: DiffReport | null
		loaded: boolean
		selected: DiffEntry | null
		scope: DiffScope
		mode: DiffMode
		view: DiffViewMode
		compareMode: DiffCompareMode
		state: string
		releases: ReleaseIndex | null
		releaseVersion: string | null
		loadingRelease: boolean
	}
	diffEntries(): DiffEntry[]
	diffPermalink(): string
	loadDiff(): Promise<DiffReport | null>
	selectRelease(version: string): Promise<DiffReport | null>
	selectDiff(entry: DiffEntry | null): void
	setDiffScope(scope: DiffScope): void
	setDiffMode(mode: DiffMode): void
	setDiffView(view: DiffViewMode): void
	setDiffCompareMode(mode: DiffCompareMode): void
	setDiffState(state: string): void
	acceptBaseline(entryId: string): Promise<AcceptBaselineResult>
	acceptBaselines(entryIds: string[]): Promise<AcceptBaselinesResult>
	setPreviewWidth(example: string, width: number | null): void
	setResizing(active: boolean): void
	maxPreviewWidth(): number
	agentActions(): AgentAction[]
	calls: ToolCall[]
	callTool(name: string, input: unknown): Promise<{ result: unknown; ms: number; ok: boolean }>
	emit(event: ShellEvent): void
	on(event: ShellEvent, listener: () => void): () => void
}

export type ShellEvent =
	| 'active'
	| 'pending'
	| 'width'
	| 'overrides'
	| 'props'
	| 'controls'
	| 'edit'
	| 'interaction'
	| 'inspection'
	| 'a11y'
	| 'diff'
	| 'tools'
	| 'calls'
	| 'editor-setup'

export interface DevRuntimeHost {
	ctx: Ctx
	postJson?: (url: string, body: unknown) => Promise<PostJsonResponse>
	applyAcceptedReport(report: DiffReport): void
}

export interface DevActions {
	editExample: Ctx['editExample']
	resetEdit: Ctx['resetEdit']
	saveEdit: Ctx['saveEdit']
	acceptBaseline: Ctx['acceptBaseline']
	acceptBaselines: Ctx['acceptBaselines']
	mountSync(cleanups: (() => void)[]): void
}

export interface DevLiveDiffPanel {
	render(header: HTMLElement, modeBar: HTMLElement | null, liveEdited: Specimen[]): Node[]
	clearFeedback(): void
}

export interface DevDiffViewHost {
	ctx: Ctx
	el: HTMLElement
	header: HTMLElement
	body: HTMLElement
	actions: HTMLElement
	metaRow: HTMLElement
	breadcrumb: HTMLElement
	titleEl: HTMLElement
	statusChip: HTMLElement
	metaText: HTMLElement
	comparison(
		stage: HTMLElement,
		top: HTMLElement,
		before: string,
		after: string,
	): (mode: 'swipe' | 'onion' | 'side') => void
	syncToolbar(primary: HTMLElement, modes: HTMLElement | null, showSlider: boolean): void
	makeEmptyActions(): HTMLElement
	isShowingEntry(): boolean
	setShowingEntry(showing: boolean): void
	rerender(): void
}

export interface DevDiffViewController {
	updateBaselineAccept(entry: DiffEntry | null): void
}

export interface DevFeature {
	createActions(host: DevRuntimeHost): DevActions
	createTools(api: WorkbenchApi): ToolDefinition[]
	exampleArgs: Record<string, (ctx: Ctx) => unknown>
	createBaselineAcceptAllButton(options: {
		ctx: Ctx
		entries: DiffEntry[]
		statusBanner: HTMLElement
	}): HTMLButtonElement | null
	createBaselineAcceptItemButton(options: {
		ctx: Ctx
		entry: DiffEntry
		exampleTitle: string
		statusBanner: HTMLElement
	}): HTMLButtonElement
	createDiffViewController(host: DevDiffViewHost): DevDiffViewController
}
