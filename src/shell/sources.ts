import {
	type ShellData,
	type ShellExample,
	type ShellPage,
	docSourcePath,
	isDocSources,
} from '../shell-data.js'
import { isObject } from '../util.js'
import type { Ctx } from './context.js'
import type { ToolDefinition } from './tools.js'

const SOURCE_TOOL_NAMES = new Set([
	'glimpse_get_source',
	'glimpse_edit_example',
	'glimpse_get_prompt',
])

export interface SpecimenSourceLoader {
	isDocLoaded(docId: string): boolean
	loadDocSources(docId: string): Promise<boolean>
	hasLoadedSource(exampleId: string, framework: string): boolean
	lastError?(docId: string): string | null
	registerSourceSync(docId: string, sync: () => void): void
}

const sourceKey = (exampleId: string, framework: string) => `${exampleId}\0${framework}`

export function createDocSources(
	original: ShellData,
	page: ShellPage,
	fetchJson: (url: string) => Promise<unknown>,
) {
	const loadedSources = new Set<string>()
	const normalizedExamples: Record<string, ShellExample> = {}
	for (const [exampleId, example] of Object.entries(original.examples)) {
		normalizedExamples[exampleId] = {
			...example,
			variants: example.variants.map(variant => {
				const rawSource: unknown = variant.source
				if (typeof rawSource === 'string') {
					loadedSources.add(sourceKey(exampleId, variant.framework))
					return { ...variant }
				}
				return { ...variant, source: '' }
			}),
		}
	}
	const data: ShellData = { ...original, examples: normalizedExamples }
	const docSourcePromises = new Map<string, Promise<boolean>>()
	const docSourceErrors = new Map<string, string>()
	const docSourceSyncs = new Map<string, (() => void)[]>()
	const sourceUrlOf = (docId: string) =>
		`${page.root}${docSourcePath(docId)}?v=${encodeURIComponent(page.dataVersion)}`
	const isDocLoaded = (docId: string): boolean => {
		const targetDoc = data.docs.find(d => d.id === docId)
		if (!targetDoc || targetDoc.examples.length === 0) return true
		return targetDoc.examples.every(exampleId => {
			const ex = Object.hasOwn(data.examples, exampleId) ? data.examples[exampleId] : undefined
			return !ex || ex.variants.every(v => loadedSources.has(sourceKey(exampleId, v.framework)))
		})
	}
	const ensureDocSources = (docId: string): Promise<boolean> => {
		if (isDocLoaded(docId)) return Promise.resolve(true)
		const existing = docSourcePromises.get(docId)
		if (existing) return existing
		const targetDoc = data.docs.find(d => d.id === docId)
		if (!targetDoc) return Promise.resolve(false)
		const pending = (async (): Promise<boolean> => {
			docSourceErrors.delete(docId)
			try {
				const raw = await fetchJson(sourceUrlOf(docId))
				if (!isDocSources(raw)) {
					docSourceErrors.set(docId, 'Invalid source response')
					docSourcePromises.delete(docId)
					return false
				}
				for (const exampleId of targetDoc.examples) {
					const byFramework = Object.hasOwn(raw, exampleId) ? raw[exampleId] : undefined
					const ex = Object.hasOwn(data.examples, exampleId) ? data.examples[exampleId] : undefined
					if (!byFramework || !ex) continue
					for (const variant of ex.variants) {
						const src = Object.hasOwn(byFramework, variant.framework)
							? byFramework[variant.framework]
							: undefined
						if (src !== undefined) {
							variant.source = typeof src === 'string' ? src : src.source
							variant.relatedFiles = typeof src === 'string' ? undefined : src.relatedFiles
							loadedSources.add(sourceKey(exampleId, variant.framework))
						}
					}
				}
				for (const sync of docSourceSyncs.get(docId) ?? []) sync()
				const loaded = isDocLoaded(docId)
				if (!loaded) docSourcePromises.delete(docId)
				return loaded
			} catch (error) {
				docSourceErrors.set(docId, error instanceof Error ? error.message : String(error))
				docSourcePromises.delete(docId)
				return false
			}
		})()
		docSourcePromises.set(docId, pending)
		return pending
	}
	const sourceLoader: SpecimenSourceLoader = {
		isDocLoaded,
		loadDocSources: ensureDocSources,
		hasLoadedSource: (exampleId, framework) => loadedSources.has(sourceKey(exampleId, framework)),
		lastError: docId => docSourceErrors.get(docId) ?? null,
		registerSourceSync: (docId, sync) => {
			let list = docSourceSyncs.get(docId)
			if (!list) {
				list = []
				docSourceSyncs.set(docId, list)
			}
			list.push(sync)
		},
	}
	return { data, sourceLoader }
}

export function createSourceAccess(ctx: Ctx, sourceLoader: SpecimenSourceLoader) {
	const { data, specimens } = ctx
	const resolveSourceTarget = (
		exampleId: string | undefined,
		framework?: string,
	): { example: ShellExample; framework: string } | null => {
		const target =
			exampleId !== undefined && Object.hasOwn(data.examples, exampleId)
				? data.examples[exampleId]
				: exampleId === undefined
					? ctx.active()?.example
					: undefined
		if (!target) return null
		if (framework !== undefined && !target.variants.some(v => v.framework === framework)) {
			return null
		}
		const specimen = specimens.get(target.id)
		const targetFw =
			framework ??
			(specimen ? specimen.framework : undefined) ??
			target.primary ??
			target.variants[0]?.framework
		const variant = target.variants.find(v => v.framework === targetFw) ?? target.variants[0]
		return variant ? { example: target, framework: variant.framework } : null
	}
	const ensureExampleSources = async (exampleId: string | undefined): Promise<void> => {
		const resolved = resolveSourceTarget(exampleId)
		if (resolved) await sourceLoader.loadDocSources(resolved.example.doc)
	}
	const requireExampleSource = async (
		exampleId: string | undefined,
		framework?: string,
	): Promise<void> => {
		const resolved = resolveSourceTarget(exampleId, framework)
		if (!resolved) return
		const { id } = resolved.example
		if (sourceLoader.hasLoadedSource(id, resolved.framework)) return
		await sourceLoader.loadDocSources(resolved.example.doc)
		if (!sourceLoader.hasLoadedSource(id, resolved.framework)) {
			throw new Error(`Could not load source for "${resolved.example.id}" (${resolved.framework})`)
		}
	}
	const prepareSourceTool = async (toolName: string, input: unknown): Promise<void> => {
		const rawExample = isObject(input) ? input['example'] : undefined
		const rawFramework = isObject(input) ? input['framework'] : undefined
		const exampleId = typeof rawExample === 'string' ? rawExample : undefined
		const framework = typeof rawFramework === 'string' ? rawFramework : undefined
		if (toolName === 'glimpse_edit_example' && isObject(input) && input['source'] !== undefined) {
			await ensureExampleSources(exampleId)
			return
		}
		await requireExampleSource(exampleId, framework)
	}
	const withSources = (tool: ToolDefinition): ToolDefinition => {
		if (SOURCE_TOOL_NAMES.has(tool.name)) {
			return {
				...tool,
				async execute(input) {
					await prepareSourceTool(tool.name, input)
					return tool.execute(input)
				},
			}
		}
		if (tool.name === 'glimpse_batch') {
			return {
				...tool,
				async execute(input) {
					if (isObject(input) && Array.isArray(input['steps'])) {
						for (const step of input['steps']) {
							if (!isObject(step) || typeof step['tool'] !== 'string') continue
							if (!SOURCE_TOOL_NAMES.has(step['tool'])) continue
							await prepareSourceTool(step['tool'], step['args'])
						}
					}
					return tool.execute(input)
				},
			}
		}
		return tool
	}
	return { ensureExampleSources, requireExampleSource, withSources }
}
