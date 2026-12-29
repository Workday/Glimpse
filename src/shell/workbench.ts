import type { AgentTool, JsonValue } from '../runtime/protocol.js'
import { BridgeTimeoutError, PreviewTaintedError } from './bridge.js'
import type { Ctx } from './context.js'
import { type GlimpseDevTools, auditPreview, createDevToolsApi } from './devtools.js'
import type { createSourceAccess } from './sources.js'
import type { ToolDefinition, WorkbenchApi } from './tools.js'

export function createWorkbenchApi(
	ctx: Ctx,
	openDoc: NonNullable<WorkbenchApi['openDoc']>,
): WorkbenchApi {
	const { data, store, specimens } = ctx
	return {
		data,
		dev: ctx.dev,
		absoluteUrl: target => new URL(ctx.url(target), location.href).href,
		openDoc,
		openExample: (example, framework) => ctx.openExample(example, framework),
		getSource(example, framework) {
			const specimen = specimens.get(example)
			if (!specimen) return undefined
			const fw = framework ?? specimen.liveFramework ?? specimen.framework
			const variant =
				fw === specimen.framework
					? specimen.variant()
					: specimen.example.variants.find(v => v.framework === fw)
			if (!variant) return undefined
			const edit = specimen.ephemeral(fw)
			return {
				framework: variant.framework,
				file: variant.file,
				source: edit ? edit.source : specimen.baseSource(fw),
				modified: edit !== null && (edit.source !== specimen.baseSource(fw) || edit.css !== ''),
			}
		},
		getSourceCss: (example, framework) => ctx.getSourceCss(example, framework),
		listTokens: tokenOptions => ctx.listTokens(tokenOptions),
		hasAgent: example => specimens.get(example)?.hasAgent() ?? false,
		controlsOf: example => specimens.get(example)?.liveVariant()?.controls,
		async setControls(example, props) {
			const specimen = specimens.get(example)
			if (!specimen) throw new Error('Open the example first (glimpse_open_example)')
			ctx.setActive(example)
			await specimen.ready()
			return specimen.setProps(props, { external: true })
		},
		async resetControls(example) {
			const specimen = specimens.get(example)
			if (!specimen) throw new Error('Open the example first (glimpse_open_example)')
			ctx.setActive(example)
			await specimen.ready()
			return specimen.resetProps()
		},
		setEnv(patch) {
			const state = store.get()
			const { viewport, ...envPatch } = patch
			const nextEnv = { ...state.env, ...envPatch }
			const nextViewport = viewport ?? state.viewport
			store.set({ env: nextEnv, viewport: nextViewport })
			return { env: nextEnv, viewport: nextViewport }
		},
		runState: (example, state, runOptions) => ctx.runState(example, state, runOptions),
		async inspectAx(example) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('Open the example first (glimpse_open_example)')
			const inspection = await ctx.inspectAx(specimen.example.id)
			return { example: specimen.example.id, inspection }
		},
		async inspectElement(example, selector, styles) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('Open the example first (glimpse_open_example)')
			const inspection = await ctx.inspectElement(specimen.example.id, selector, styles)
			return { example: specimen.example.id, inspection }
		},
		async previewHtml(example, previewOptions) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('Open the example first (glimpse_open_example)')
			return ctx.previewHtml(specimen.example.id, previewOptions)
		},
		auditA11y: (example, framework, state) => auditPreview(ctx, example, framework, state),
		resetEdit: example => ctx.resetEdit(example),
		editExample: (
			example: string,
			source: string,
			editOptions?: { framework?: string; css?: string },
		) => ctx.editExample(example, source, editOptions),
		...(ctx.dev
			? {
					acceptBaseline: (id: string) => ctx.acceptBaseline(id),
				}
			: {}),
		getPrompt: example => ctx.buildPrompt(example),
		diffReport: from => (from ? ctx.selectRelease(from) : ctx.loadDiff()),
		releaseIndex: () => ctx.diff.releases,
	}
}

export function createPreviewAgent(ctx: Ctx) {
	const { bridge } = ctx
	return {
		async call(tool: AgentTool, input: JsonValue) {
			const specimen = ctx.active()
			const frame = specimen?.iframe
			if (!specimen || !frame)
				throw new Error('No live example is active; call glimpse_open_example first')
			await specimen.ready()
			try {
				return await bridge.agentCall(frame, tool, input)
			} catch (error) {
				if (error instanceof PreviewTaintedError || error instanceof BridgeTimeoutError)
					specimen.recreate()
				throw error
			}
		},
	}
}

export function installDevTools(
	ctx: Ctx,
	api: WorkbenchApi,
	getTools: () => ToolDefinition[],
	sources: ReturnType<typeof createSourceAccess>,
) {
	const { requireExampleSource, ensureExampleSources } = sources
	const baseDevtools = createDevToolsApi(ctx, api, getTools)
	const devtools: GlimpseDevTools = {
		...baseDevtools,
		get tools() {
			return baseDevtools.tools
		},
		async source(exampleId, framework, sourceOptions) {
			await requireExampleSource(exampleId, framework)
			return baseDevtools.source(exampleId, framework, sourceOptions)
		},
		async edit(sourceOrInput, editOptions) {
			const isInputObj = typeof sourceOrInput === 'object' && sourceOrInput !== null
			const exampleId = isInputObj ? sourceOrInput.example : editOptions?.example
			const framework = isInputObj ? sourceOrInput.framework : editOptions?.framework
			const explicitSource = isInputObj ? sourceOrInput.source : sourceOrInput
			if (explicitSource === undefined) {
				await requireExampleSource(exampleId, framework)
			} else {
				await ensureExampleSources(exampleId)
			}
			return baseDevtools.edit(sourceOrInput, editOptions)
		},
		async prompt(exampleId) {
			await requireExampleSource(exampleId)
			return baseDevtools.prompt(exampleId)
		},
		async copyPrompt(exampleId) {
			await requireExampleSource(exampleId)
			return baseDevtools.copyPrompt(exampleId)
		},
	}
	const previousGlimpse = window.$glimpse
	window.$glimpse = devtools
	return () => {
		if (window.$glimpse === devtools) {
			if (previousGlimpse === undefined) delete window.$glimpse
			else window.$glimpse = previousGlimpse
		}
	}
}
