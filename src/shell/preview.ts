import { isSafeAssetCssPath } from '../playground-manifest.js'
import { type Inspection, type Step, decodeStep } from '../runtime/protocol.js'
import { collectCssTokens } from '../runtime/tokens.js'
import { BridgeTimeoutError, type RunResult } from './bridge.js'
import type { Ctx, InteractionRun } from './context.js'
import { MAX_SOURCE_CSS_CHARS, extractReferencedTokens } from './tools.js'

export function createPreviewActions(
	ctx: Ctx,
	inspections: Map<string, Inspection>,
	fetchCss: (relPath: string) => Promise<string>,
): Pick<
	Ctx,
	| 'runState'
	| 'resetInteraction'
	| 'inspectAx'
	| 'inspectElement'
	| 'previewHtml'
	| 'getSourceCss'
	| 'listTokens'
> {
	const { specimens, bridge, store, data } = ctx
	const variantCssCache = new Map<string, Promise<string>>()
	const replayQueues = new Map<string, Promise<void>>()

	const serializeReplay = <T>(example: string, task: () => Promise<T>): Promise<T> => {
		const previous = replayQueues.get(example) ?? Promise.resolve()
		const run = previous.then(task)
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		replayQueues.set(example, settled)
		void settled.finally(() => {
			if (replayQueues.get(example) === settled) replayQueues.delete(example)
		})
		return run
	}

	return {
		runState(example, stateName, { single = false, resetControls = false, onStep } = {}) {
			return serializeReplay(example, async () => {
				const refuse = (message: string): never => {
					ctx.interaction = {
						example,
						state: stateName,
						generation: specimens.get(example)?.generation ?? 0,
						cursor: 0,
						results: [],
						running: false,
						error: message,
					}
					ctx.emit('interaction')
					throw new Error(message)
				}
				const specimen = specimens.get(example)
				if (!specimen?.iframe) return refuse('Open the example first (glimpse_open_example)')
				const state = specimen.example.states.find(s => s.name === stateName)
				if (!state) return refuse(`Unknown state "${stateName}"`)
				const steps = state.steps.map(decodeStep)
				const runnable = steps.filter((s): s is Step => s !== null)
				if (runnable.length !== steps.length)
					return refuse(`State "${stateName}" has a step the runner does not support`)
				const previous = ctx.interaction
				let fresh =
					resetControls ||
					!single ||
					!previous ||
					previous.example !== example ||
					previous.state !== stateName ||
					previous.generation !== specimen.generation ||
					previous.cursor >= runnable.length ||
					previous.error !== null ||
					previous.results.some(r => !r.ok)
				const run: InteractionRun =
					fresh || !previous
						? {
								example,
								state: stateName,
								generation: specimen.generation,
								cursor: 0,
								results: [],
								running: true,
								error: null,
							}
						: previous
				ctx.interaction = run
				run.running = true
				ctx.emit('interaction')
				try {
					await specimen.load()
					if (!fresh && run.generation !== specimen.generation) {
						fresh = true
						run.cursor = 0
						run.results = []
					}
					if (fresh) await specimen.remount({ resetControls })
					run.generation = specimen.generation
					const offset = run.cursor
					const frame = specimen.iframe
					if (!frame) throw new Error(`"${specimen.example.title}" has no live preview`)
					const slice = single ? runnable.slice(offset, offset + 1) : runnable.slice(offset)
					const result: RunResult = await bridge.run(frame, slice, step => {
						const shifted = { ...step, index: step.index + offset }
						run.results.push(shifted)
						onStep?.(shifted)
						ctx.emit('interaction')
					})
					run.cursor = offset + result.steps.filter(s => s.ok).length
					ctx.inspection = result.inspection
					if (result.tainted) {
						specimen.recreate()
						run.error = result.steps.find(s => !s.ok)?.error ?? 'The preview was reset'
					}
					return {
						...result,
						steps: result.steps.map(s => ({ ...s, index: s.index + offset })),
					}
				} catch (error) {
					run.error = error instanceof Error ? error.message : String(error)
					if (error instanceof BridgeTimeoutError) specimen.recreate()
					throw error
				} finally {
					run.running = false
					ctx.emit('interaction')
					ctx.emit('inspection')
				}
			})
		},
		resetInteraction(example) {
			return serializeReplay(example, async () => {
				const specimen = specimens.get(example)
				ctx.interaction = null
				ctx.inspection = null
				ctx.emit('interaction')
				try {
					await specimen?.remount()
				} catch (error) {
					ctx.interaction = {
						example,
						state: '',
						generation: specimen?.generation ?? 0,
						cursor: 0,
						results: [],
						running: false,
						error: error instanceof Error ? error.message : String(error),
					}
					if (error instanceof BridgeTimeoutError) specimen?.recreate()
				} finally {
					ctx.emit('interaction')
					ctx.emit('inspection')
				}
			})
		},
		async inspectAx(example) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen?.iframe) throw new Error('No live example is active')
			await specimen.ready()
			if (!specimen.iframe) throw new Error('Preview is not mounted')
			const result = await bridge.inspect(specimen.iframe)
			inspections.set(specimen.example.id, result)
			if (store.get().active === specimen.example.id) {
				ctx.inspection = result
				ctx.emit('inspection')
			}
			return result
		},
		async inspectElement(example, selector, styles, framework) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen?.iframe) throw new Error('No live example is active')
			if (framework && specimen.liveFramework !== framework) await specimen.open(framework)
			else await specimen.ready()
			if (!specimen.iframe) throw new Error('Preview is not mounted')
			const inspection = await bridge.inspectElement(specimen.iframe, selector, styles)
			const state = store.get()
			return {
				example: specimen.example.id,
				framework: specimen.liveFramework ?? specimen.framework,
				env: { theme: state.env.theme, dir: state.env.dir },
				inspection,
			}
		},
		async previewHtml(example, previewOptions = {}) {
			const specimen = example ? specimens.get(example) : ctx.active()
			if (!specimen?.iframe) throw new Error('No live example is active')
			await specimen.ready()
			if (!specimen.iframe) throw new Error('Preview is not mounted')
			const snap = await bridge.snapshotHtml(specimen.iframe)
			const state = store.get()
			const fw = specimen.liveFramework ?? specimen.framework
			const includeDocument = previewOptions.includeDocument ?? true
			let docHtml: string | undefined
			if (includeDocument) {
				const safeCss = snap.css.replace(/<\/style/gi, '<\\/style')
				const bg = state.env.theme === 'dark' ? '#111318' : '#ffffff'
				const fg = state.env.theme === 'dark' ? '#f3f4f6' : '#111827'
				docHtml = [
					'<!doctype html>',
					`<html lang="en" dir="${state.env.dir}" data-theme="${state.env.theme}" style="color-scheme:${state.env.theme}">`,
					'<head><meta charset="utf-8"><style>',
					`body{margin:0;padding:16px;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;}`,
					safeCss,
					'</style></head>',
					`<body><div id="glimpse-root">${snap.html}</div></body>`,
					'</html>',
				].join('\n')
			}
			return {
				example: specimen.example.id,
				framework: fw,
				env: { ...state.env },
				viewport: state.viewport,
				width: snap.width,
				height: snap.height,
				html: snap.html,
				css: snap.css,
				truncated: snap.truncated,
				...(docHtml !== undefined ? { document: docHtml } : {}),
			}
		},
		async getSourceCss(exampleId, framework) {
			const dataExample = Object.hasOwn(data.examples, exampleId)
				? data.examples[exampleId]
				: undefined
			const specimen = specimens.get(exampleId)
			const fw = framework ?? specimen?.liveFramework ?? specimen?.framework ?? dataExample?.primary
			const variant =
				dataExample?.variants.find(v => v.framework === fw) ?? dataExample?.variants[0]
			let baseCss = ''
			if (variant?.css && isSafeAssetCssPath(variant.css)) {
				const relPath = variant.css
				let pending = variantCssCache.get(relPath)
				if (!pending) {
					pending = fetchCss(relPath).catch((error: unknown) => {
						variantCssCache.delete(relPath)
						throw error
					})
					variantCssCache.set(relPath, pending)
				}
				try {
					baseCss = (await pending).trim()
				} catch {
					baseCss = ''
				}
			}
			const ephemeralCss = (fw ? specimen?.ephemeral(fw)?.css : undefined)?.trim() ?? ''
			let combined: string | null = null
			if (baseCss !== '' && ephemeralCss !== '') {
				combined = `${baseCss}\n\n/* ephemeral css */\n${ephemeralCss}`
			} else if (baseCss !== '') {
				combined = baseCss
			} else if (ephemeralCss !== '') {
				combined = ephemeralCss
			}
			if (combined === null) {
				return { css: null, cssTruncated: false, tokensReferenced: [] }
			}
			const tokensReferenced = extractReferencedTokens(combined)
			const cssTruncated = combined.length > MAX_SOURCE_CSS_CHARS
			const css = cssTruncated ? combined.slice(0, MAX_SOURCE_CSS_CHARS) : combined
			return { css, cssTruncated, tokensReferenced }
		},
		async listTokens(tokenOptions = {}) {
			const specimen = tokenOptions.example ? specimens.get(tokenOptions.example) : ctx.active()
			if (tokenOptions.example !== undefined && !specimen?.iframe) {
				throw new Error('Open the example first (glimpse_open_example)')
			}
			if (specimen?.iframe) {
				await specimen.ready()
				if (!specimen.iframe) throw new Error('Preview is not mounted')
				return bridge.listTokens(specimen.iframe, {
					...(tokenOptions.query !== undefined ? { query: tokenOptions.query } : {}),
					...(tokenOptions.limit !== undefined ? { limit: tokenOptions.limit } : {}),
				})
			}
			return collectCssTokens(document, {
				...(tokenOptions.query !== undefined ? { query: tokenOptions.query } : {}),
				...(tokenOptions.limit !== undefined ? { limit: tokenOptions.limit } : {}),
			})
		},
	}
}
