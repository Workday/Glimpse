import { MAX_EPHEMERAL_CSS_CHARS } from '../runtime/protocol.js'
import type { AppOptions } from './app.js'
import type { Ctx, DevActions } from './context.js'
import type { StaticPlaygroundCompiler } from './playground-static.js'
import { buildDeltaPrompt } from './playground.js'
import { type SandboxCompiledBundle, stripRemoteFontFaces } from './sandbox.js'

const cssByteEncoder = new TextEncoder()

export function createEditActions(
	ctx: Ctx,
	options: Pick<AppOptions, 'fetchJson' | 'fetchText'>,
	getDevActions: () => DevActions | null,
): Pick<Ctx, 'editExample' | 'resetEdit' | 'buildPrompt'> {
	const { page, specimens, store } = ctx
	let staticPlaygroundPromise: Promise<StaticPlaygroundCompiler> | null = null
	const staticEditSeq = new Map<string, number>()
	let staticEditCounter = 0

	const loadStaticPlayground = (): Promise<StaticPlaygroundCompiler> => {
		staticPlaygroundPromise ??= import('./playground-static.js').then(
			mod =>
				mod.createBrowserStaticPlayground({
					root: page.root,
					dataVersion: page.dataVersion,
					...(options.fetchJson ? { fetchJson: options.fetchJson } : {}),
					...(options.fetchText ? { fetchText: options.fetchText } : {}),
				}),
			(error: unknown) => {
				staticPlaygroundPromise = null
				throw error
			},
		)
		return staticPlaygroundPromise
	}

	const syncDiffModeAfterStaticReset = () => {
		const anyLive = [...specimens.values()].some(
			s => s.ephemeral(s.liveFramework ?? s.framework) !== null,
		)
		if (!anyLive && ctx.diff.report && ctx.diff.mode === 'live') {
			ctx.diff.mode = 'baseline'
		}
		ctx.emit('diff')
	}

	return {
		async editExample(example, source, editOptions = {}) {
			const devActions = getDevActions()
			if (devActions) {
				return devActions.editExample(example, source, editOptions)
			}
			const specimen = specimens.get(example)
			if (!specimen?.iframe) throw new Error('Open the example first (glimpse_open_example)')
			const targetFramework = editOptions.framework ?? specimen.liveFramework ?? specimen.framework
			const variant = specimen.example.variants.find(v => v.framework === targetFramework)
			if (!variant?.live) {
				throw new Error(`Example "${example}" (${targetFramework}) has no live preview`)
			}
			ctx.setActive(example)
			const seq = (staticEditSeq.get(example) ?? 0) + 1
			staticEditSeq.set(example, seq)
			const css = editOptions.css ?? ''
			const existing = specimen.ephemeral(targetFramework)
			if (
				existing?.sandbox &&
				existing.source === source &&
				specimen.liveFramework === targetFramework
			) {
				if (cssByteEncoder.encode(css).byteLength > MAX_EPHEMERAL_CSS_CHARS) {
					throw new Error(`Ephemeral CSS exceeds ${MAX_EPHEMERAL_CSS_CHARS} byte limit`)
				}
				const entryUrl = `sandbox:${++staticEditCounter}`
				const nextBundle: SandboxCompiledBundle = {
					...existing.sandbox,
					ephemeralCss: stripRemoteFontFaces(css.trim()),
				}
				const props = await specimen.applyEphemeral({
					framework: targetFramework,
					source,
					css,
					entryUrl,
					cssUrl: null,
					controls: existing.controls,
					sandbox: nextBundle,
				})
				if (!ctx.diff.report) ctx.diff.mode = 'live'
				ctx.emit('diff')
				return {
					example,
					framework: targetFramework,
					entryUrl,
					cssUrl: null,
					cssApplied: css.trim().length > 0,
					sandboxed: true,
					controls: existing.controls,
					props,
				}
			}
			const compiler = await loadStaticPlayground()
			const compiled = await compiler.compile({
				exampleId: example,
				framework: targetFramework,
				file: variant.file,
				source,
				css,
				baseControls: variant.controls,
			})
			if (staticEditSeq.get(example) !== seq) {
				throw new Error('Preview update was superseded')
			}
			const entryUrl = `sandbox:${++staticEditCounter}`
			const props = await specimen.applyEphemeral({
				framework: targetFramework,
				source,
				css,
				entryUrl,
				cssUrl: null,
				controls: compiled.controls,
				sandbox: compiled.bundle,
			})
			if (!ctx.diff.report) ctx.diff.mode = 'live'
			ctx.emit('diff')
			return {
				example,
				framework: targetFramework,
				entryUrl,
				cssUrl: null,
				cssApplied: css.trim().length > 0,
				sandboxed: true,
				controls: compiled.controls,
				props,
			}
		},
		async resetEdit(example) {
			const devActions = getDevActions()
			if (devActions) {
				await devActions.resetEdit(example)
				return
			}
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('No active example')
			const id = specimen.example.id
			staticEditSeq.set(id, (staticEditSeq.get(id) ?? 0) + 1)
			const fw = specimen.liveFramework ?? specimen.framework
			await specimen.resetEphemeral(fw)
			syncDiffModeAfterStaticReset()
		},
		buildPrompt(example) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('No active example')
			const variant = specimen.liveVariant() ?? specimen.variant()
			if (!variant) throw new Error(`Example "${specimen.example.id}" has no variant`)
			const edit = specimen.ephemeral(variant.framework)
			const state = store.get()
			const activeState =
				ctx.interaction?.example === specimen.example.id && ctx.interaction.state !== ''
					? ctx.interaction.state
					: null
			return buildDeltaPrompt({
				example: specimen.example,
				framework: variant.framework,
				file: variant.file,
				originalSource: specimen.baseSource(variant.framework),
				editedSource: edit ? edit.source : specimen.baseSource(variant.framework),
				css: edit?.css ?? '',
				controls: variant.controls,
				props: specimen.props(),
				env: state.env,
				viewport: state.viewport,
				state: activeState,
			})
		},
	}
}
