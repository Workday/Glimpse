import {
	type A11yReport,
	type CanvasEnv,
	type Inspection,
	type PropsPayload,
	type TokenList,
	decodeProps,
} from '../runtime/protocol.js'
import type { RunResult } from './bridge.js'
import type {
	AcceptBaselineResult,
	AcceptBaselinesResult,
	Ctx,
	EditExampleResult,
	PreviewHtmlResult,
} from './context.js'
import { copyText } from './dom.js'
import { searchCatalog } from './palette-query.js'
import type { DeltaPrompt } from './playground.js'
import type { Viewport } from './store.js'
import {
	type OpenResult,
	type ToolDefinition,
	type WorkbenchApi,
	applyEnvPatch,
	callTool,
	parseEnvPatch,
	componentInfo,
	diffSummary,
	sourceOf,
	exampleOf,
	frameworkOf,
	replayFailure,
} from './tools.js'

export interface DevToolsEnvState extends CanvasEnv {
	viewport: Viewport
}

export interface DevToolsSourceResult {
	example: string
	framework: string
	file: string
	source: string
	modified: boolean
	css?: string | null
	cssTruncated?: boolean
	tokensReferenced?: string[]
}

export interface DevToolsEditOptions {
	example?: string
	framework?: string
	css?: string
}

export interface DevToolsEditInput extends DevToolsEditOptions {
	source?: string
}

export type DevToolsDiffResult = Awaited<ReturnType<typeof diffSummary>>

export type DevToolsToolSummary = Omit<ToolDefinition, 'execute'>

export interface GlimpseDevTools {
	readonly tools: DevToolsToolSummary[]
	call(toolName: string, input?: unknown): Promise<unknown>
	list(query?: string): Promise<{ components: ReturnType<typeof componentInfo>[] }>
	open(example: string, framework?: string): Promise<OpenResult>
	source(
		example?: string,
		framework?: string,
		options?: { includeCss?: boolean },
	): Promise<DevToolsSourceResult>
	tokens(query?: string, options?: { example?: string; limit?: number }): Promise<TokenList>
	props(patch?: PropsPayload): Promise<PropsPayload>
	resetProps(): Promise<PropsPayload>
	env(patch?: Partial<CanvasEnv> & { viewport?: Viewport }): Promise<DevToolsEnvState>
	state(name: string, options?: { resetControls?: boolean }): Promise<RunResult>
	a11y(
		example?: string,
		framework?: string,
		state?: string,
	): Promise<A11yReport & { framework: string }>
	ax(example?: string): Promise<Inspection>
	previewHtml(example?: string, options?: { includeDocument?: boolean }): Promise<PreviewHtmlResult>
	diff(example?: string): Promise<DevToolsDiffResult>
	edit(
		sourceOrInput: string | DevToolsEditInput | undefined,
		options?: DevToolsEditOptions,
	): Promise<EditExampleResult>
	resetEdit(example?: string): Promise<void>
	saveEdit?: (example?: string) => Promise<{ ok: true; file: string }>
	prompt(example?: string): Promise<DeltaPrompt>
	copyPrompt(example?: string): Promise<DeltaPrompt>
	acceptBaseline?: (entryId: string) => Promise<AcceptBaselineResult>
	acceptBaselines?: (entryIds: string[]) => Promise<AcceptBaselinesResult>
}

declare global {
	interface Window {
		$glimpse?: GlimpseDevTools
	}
}

export async function auditPreview(ctx: Ctx, id: string, framework?: string, state?: string) {
	const specimen = ctx.specimens.get(id)
	if (!specimen?.iframe) throw new Error('Open the example first (glimpse_open_example)')
	ctx.setActive(id)
	if (framework && specimen.liveFramework !== framework) await specimen.open(framework)
	else await specimen.ready()
	const mounted = specimen.liveFramework ?? specimen.framework
	const unavailable = (error: string): A11yReport & { framework: string } => ({
		framework: mounted,
		available: false,
		error,
		violations: [],
		incomplete: [],
		passes: 0,
		truncated: false,
	})
	const hidden = () => {
		const rect = specimen.iframe?.getBoundingClientRect()
		return !rect || !rect.width || !rect.height
	}
	const show = 'Preview is hidden or has no size. Open the example in Docs and retry the audit.'
	if (hidden()) return unavailable(show)
	if (state) {
		const replay = await ctx.runState(id, state)
		if (!replay.ok) return unavailable(replayFailure(state, replay))
		if (hidden()) return unavailable(show)
	}
	const generation = specimen.generation
	const report = await ctx.runA11y(id)
	if (generation !== specimen.generation)
		return unavailable('Preview changed during the audit. Retry it.')
	return hidden() ? unavailable(show) : { ...report, framework: mounted }
}

export function createDevToolsApi(
	ctx: Ctx,
	api: WorkbenchApi,
	tools: () => ToolDefinition[],
): GlimpseDevTools {
	const requireActive = () => {
		const specimen = ctx.active()
		if (!specimen) throw new Error('No active example; call $glimpse.open(example) first')
		return specimen
	}

	return {
		get tools(): DevToolsToolSummary[] {
			return tools().map(({ name, description, inputSchema, annotations }) => ({
				name,
				description,
				inputSchema,
				annotations,
			}))
		},

		call(toolName, input = {}) {
			const tool = tools().find(t => t.name === toolName)
			if (!tool) {
				return Promise.resolve({
					error: `Unknown tool "${toolName}"; inspect window.$glimpse.tools`,
				})
			}
			return callTool(tool, input)
		},

		list(query) {
			const q = typeof query === 'string' && query.trim() !== '' ? query.trim().toLowerCase() : null
			const components = searchCatalog(ctx.data)
				.documents.filter(
					({ doc }) => doc.kind === 'component' || (doc.kind === 'home' && doc.examples.length > 0),
				)
				.filter(
					({ doc, examples }) =>
						!q ||
						doc.title.toLowerCase().includes(q) ||
						examples.some(({ example }) => example.title.toLowerCase().includes(q)),
				)
				.map(entry => componentInfo(api, entry))
			return Promise.resolve({ components })
		},

		open(example, framework) {
			return ctx.openExample(example, framework)
		},

		async source(exampleId, framework, sourceOptions) {
			const example = exampleId ? exampleOf(ctx.data, exampleId) : requireActive().example
			const base = sourceOf(api, example, frameworkOf(example, framework))
			if (sourceOptions?.includeCss !== true) return base
			const cssInfo = await ctx.getSourceCss(base.example, base.framework)
			return {
				...base,
				css: cssInfo.css,
				...(cssInfo.cssTruncated ? { cssTruncated: true } : {}),
				tokensReferenced: cssInfo.tokensReferenced,
			}
		},

		tokens(query, options = {}) {
			return ctx.listTokens({
				...(query !== undefined ? { query } : {}),
				...(options.example !== undefined ? { example: options.example } : {}),
				...(options.limit !== undefined ? { limit: options.limit } : {}),
			})
		},

		async props(patch) {
			const specimen = requireActive()
			if (patch === undefined) return { ...specimen.props() }
			const decoded = decodeProps(patch)
			if (!decoded) throw new Error('props patch must map prop names to scalar values')
			await specimen.ready()
			return specimen.setProps(decoded, { external: true })
		},

		async resetProps() {
			const specimen = requireActive()
			await specimen.ready()
			return specimen.resetProps()
		},

		env(patch) {
			if (patch !== undefined)
				return Promise.resolve().then(() => applyEnvPatch(api, parseEnvPatch(patch)))
			const state = ctx.store.get()
			return Promise.resolve({ ...state.env, viewport: state.viewport })
		},

		state(name, options) {
			const specimen = requireActive()
			return ctx.runState(
				specimen.example.id,
				name,
				options?.resetControls === true ? { resetControls: true } : undefined,
			)
		},

		a11y(exampleId, framework, stateName) {
			return auditPreview(ctx, exampleId ?? requireActive().example.id, framework, stateName)
		},

		ax(exampleId) {
			return ctx.inspectAx(exampleId)
		},

		previewHtml(exampleId, options) {
			return ctx.previewHtml(exampleId, options)
		},

		diff: exampleId => diffSummary(api, exampleId),

		edit(sourceOrInput, options = {}) {
			let source: string | undefined
			let opts: DevToolsEditOptions
			if (typeof sourceOrInput === 'object' && sourceOrInput !== null) {
				source = sourceOrInput.source
				opts = sourceOrInput
			} else {
				source = sourceOrInput
				opts = options
			}
			if (source === undefined && opts.css === undefined) {
				return Promise.reject(new Error('Provide at least one of "source" or "css"'))
			}
			const exampleId = opts.example ?? requireActive().example.id
			const resolvedSource =
				source ?? sourceOf(api, exampleOf(ctx.data, exampleId), opts.framework).source
			return ctx.editExample(exampleId, resolvedSource, {
				...(opts.framework === undefined ? {} : { framework: opts.framework }),
				...(opts.css === undefined ? {} : { css: opts.css }),
			})
		},

		resetEdit(exampleId) {
			return ctx.resetEdit(exampleId)
		},

		prompt(exampleId) {
			return Promise.resolve(ctx.buildPrompt(exampleId))
		},

		async copyPrompt(exampleId) {
			const delta = ctx.buildPrompt(exampleId)
			await copyText(delta.prompt)
			return delta
		},

		...(ctx.dev
			? {
					saveEdit(exampleId?: string) {
						return ctx.saveEdit(exampleId)
					},

					acceptBaseline(entryId: string) {
						return ctx.acceptBaseline(entryId)
					},

					acceptBaselines(entryIds: string[]) {
						return ctx.acceptBaselines(entryIds)
					},
				}
			: {}),
	}
}
