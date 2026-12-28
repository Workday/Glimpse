import path from 'node:path'
import { VERSION as ROLLDOWN_VERSION } from 'rolldown'
import type { A11yBundle } from './bundle.js'
import { type UnitRecord, sha256 } from './cache.js'
import type { ResolvedConfig } from './config.js'
import type { Control } from './controls.js'
import type { InteractionState } from './markdown.js'
import { toPosix } from './paths.js'
import type { Project } from './project.js'
import { MANIFEST_FILE, docPage, docPageOf } from './shell-data.js'
import { GLIMPSE_VERSION } from './version.js'

export { MANIFEST_FILE }

export const ENVIRONMENTS = [
	{ id: 'light-ltr', theme: 'light', dir: 'ltr', viewport: { width: 1280, height: 800 } },
	{ id: 'dark-ltr', theme: 'dark', dir: 'ltr', viewport: { width: 1280, height: 800 } },
	{ id: 'light-rtl', theme: 'light', dir: 'rtl', viewport: { width: 1280, height: 800 } },
	{ id: 'dark-rtl', theme: 'dark', dir: 'rtl', viewport: { width: 1280, height: 800 } },
] as const

export interface ManifestVariant {
	file: string
	live: boolean
	renderer: string | null
	entry: string | null
	css: string | null
	controls: Control[]
	hash: string
	environments: Record<string, string>
}

export interface ManifestExample {
	doc: string
	title: string
	src: string
	height: string | null
	links?: 'simulate'
	wrap?: boolean
	states: InteractionState[]
	primary: string | null
	variants: Record<string, ManifestVariant>
}

export interface Manifest {
	schema: 1
	generator: { glimpse: string; rolldown: string }
	basePath: string
	runtime: { entry: string; css: string | null; hash: string; a11y: A11yBundle | null }
	environments: typeof ENVIRONMENTS
	docs: { id: string; title: string; file: string; page: string }[]
	examples: Record<string, ManifestExample>
}

export const variantUnitKey = (relFile: string, renderer: string) => `${relFile}#${renderer}`

export function createManifest(
	project: Project,
	records: ReadonlyMap<string, UnitRecord>,
	runtime: UnitRecord,
	config: ResolvedConfig,
	a11y: A11yBundle | null = null,
): Manifest {
	const examples: Record<string, ManifestExample> = {}
	// Runtime graph entries are sorted, so hash global CSS order explicitly for cascade changes.
	const preview = sha256(
		JSON.stringify({
			runtime: runtime.graphHash,
			runtimeOutput: runtime.outputHash,
			config: config.configHash ?? null,
			basePath: config.basePath,
			head: config.head,
			css: config.css.map(c => toPosix(path.relative(config.root, c))),
			preview: config.preview ? toPosix(path.relative(config.root, config.preview)) : null,
		}),
	)
	for (const example of project.examples) {
		const fence = {
			src: example.src,
			title: example.fence.title ?? null,
			height: example.fence.height ?? null,
			links: example.fence.links,
			...(example.fence.wrap === false ? { wrap: false } : {}),
			states: example.fence.states,
		}
		const variants: Record<string, ManifestVariant> = {}
		for (const v of example.variants) {
			const record = v.renderer ? records.get(variantUnitKey(v.relFile, v.renderer.id)) : undefined
			const content = record
				? { graph: record.graphHash, output: record.outputHash, preview }
				: { source: sha256(v.source) }
			const hash = sha256(
				JSON.stringify({
					...content,
					framework: v.framework,
					renderer: v.renderer?.id ?? null,
					fence,
				}),
			)
			variants[v.framework] = {
				file: v.relFile,
				live: record !== undefined,
				renderer: v.renderer?.id ?? null,
				entry: record?.entry ?? null,
				css: record?.css ?? null,
				controls: v.controls,
				hash,
				environments: Object.fromEntries(
					ENVIRONMENTS.map(env => [env.id, sha256(`${hash}\n${JSON.stringify(env)}`)]),
				),
			}
		}
		examples[example.id] = {
			...fence,
			doc: example.docId,
			title: example.title,
			primary: example.primary ?? null,
			variants,
		}
	}
	return {
		schema: 1,
		generator: { glimpse: GLIMPSE_VERSION, rolldown: ROLLDOWN_VERSION },
		basePath: config.basePath,
		runtime: { entry: runtime.entry, css: runtime.css, hash: runtime.graphHash, a11y },
		environments: ENVIRONMENTS,
		docs: project.docs.map(d => ({
			id: d.id,
			title: d.title,
			file: d.relFile,
			page: docPageOf(d),
		})),
		examples,
	}
}

export { docPage }
