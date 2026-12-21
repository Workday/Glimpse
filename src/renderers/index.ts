import { ownModule } from '../paths.js'
import html from './html.js'
import react from './react.js'
import wc from './wc.js'

export interface ResolvedRenderer {
	id: string
	extensions: readonly string[]
	module: string
}

export function builtinRenderers(): ResolvedRenderer[] {
	return [react, wc, html].map(r => ({
		id: r.id,
		extensions: r.extensions,
		module: ownModule(`renderers/${r.id}`),
	}))
}

export const CODE_ONLY_FRAMEWORKS: readonly { id: string; extensions: readonly string[] }[] = [
	{ id: 'vue', extensions: ['.vue'] },
	{ id: 'angular', extensions: ['.angular.ts'] },
]
