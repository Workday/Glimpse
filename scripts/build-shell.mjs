#!/usr/bin/env node
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(pkgDir, 'dist/shell')

function minifyCss(source) {
	let out = ''
	let quote = ''
	let inComment = false
	let pendingSpace = false
	for (let i = 0; i < source.length; i++) {
		const ch = source[i]
		const next = source[i + 1]
		if (inComment) {
			if (ch === '*' && next === '/') {
				inComment = false
				i++
			}
			continue
		}
		if (quote) {
			out += ch
			if (ch === '\\' && next !== undefined) {
				out += next
				i++
			} else if (ch === quote) {
				quote = ''
			}
			continue
		}
		if (ch === '/' && next === '*') {
			inComment = true
			i++
			continue
		}
		if (ch === '"' || ch === "'") {
			if (pendingSpace && out.length > 0 && !'{};,(:'.includes(out[out.length - 1])) out += ' '
			pendingSpace = false
			quote = ch
			out += ch
			continue
		}
		if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
			pendingSpace = true
			continue
		}
		if (ch === '{' || ch === '}' || ch === ';' || ch === ',' || ch === ')') {
			if (ch === '}' && out.endsWith(';')) out = out.slice(0, -1)
			pendingSpace = false
			out += ch
			continue
		}
		if (pendingSpace && out.length > 0 && !'{};,(:'.includes(out[out.length - 1])) {
			out += ' '
		}
		pendingSpace = false
		out += ch
	}
	return out
}

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })
await build({
	input: path.join(pkgDir, 'src/shell/main.ts'),
	platform: 'browser',
	logLevel: 'warn',
	onLog(level, log, handler) {
		if (log.code === 'UNRESOLVED_IMPORT') throw new Error(`build-shell: ${log.message}`)
		handler(level, log)
	},
	output: {
		dir: outDir,
		format: 'esm',
		entryFileNames: 'shell.js',
		chunkFileNames: chunk => {
			if (chunk.name === 'dev') return 'shell-dev.js'
			if (chunk.name === 'playground-static') return 'shell-playground.js'
			return 'shell-[hash].js'
		},
		minify: true,
		sourcemap: false,
	},
})
const styles = [
	'base.css',
	'nav.css',
	'controls.css',
	'doc.css',
	'catalog.css',
	'specimen.css',
	'palette.css',
	'drawer.css',
	'reports.css',
	'focus.css',
]
const rawCss = await Promise.all(
	styles.map(file => readFile(path.join(pkgDir, 'src/shell/styles', file), 'utf8')),
)
await writeFile(path.join(outDir, 'shell.css'), minifyCss(rawCss.join('\n')))
await Promise.all(
	['LICENSE', 'THIRD-PARTY-LICENSES'].map(file =>
		copyFile(path.join(pkgDir, file), path.join(outDir, file)),
	),
)
