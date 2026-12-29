#!/usr/bin/env node
/**
 * Reproducible Glimpse benchmark on a realistic 60-component (80 live variants)
 * TypeScript React + Web Components fixture.
 *
 * Run after `npm run build`:
 *   node scripts/bench.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { build, loadConfig, startDevServer } from '../dist/index.js'

const COMPONENT_COUNT = 60
const WC_COUNT = 20

async function dirSize(dir) {
	let total = 0
	const entries = await readdir(dir, { withFileTypes: true })
	for (const entry of entries) {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) total += await dirSize(full)
		else if (entry.isFile()) total += (await stat(full)).size
	}
	return total
}

async function createFixture(root) {
	await mkdir(path.join(root, 'docs', 'examples'), { recursive: true })
	await writeFile(
		path.join(root, 'docs', 'examples', 'types.ts'),
		`export type Tone = 'neutral' | 'accent' | 'danger'
export type Size = 'sm' | 'md' | 'lg'

export interface SharedProps {
	/** Visible text label for the component. */
	label?: string
	/** Visual emphasis tone. */
	tone?: Tone
	/** Control sizing preset. */
	size?: Size
	/** Disable interactive events. */
	disabled?: boolean
}
`,
	)
	await writeFile(
		path.join(root, 'docs', 'examples', 'tokens.css'),
		`:root { --bench-accent: #ed5923; --bench-ink: #1a1915; --bench-surface: #fbfaf7; }\n`,
	)

	for (let i = 1; i <= COMPONENT_COUNT; i++) {
		const num = String(i).padStart(2, '0')
		const name = `Widget${num}`
		await writeFile(
			path.join(root, 'docs', `${name}.glimpse.md`),
			`---
title: ${name}
group: Components
category: Widgets
---

# ${name}

Component ${num} benchmark fixture.

\`\`\`glimpse
src: ./examples/${name}
title: Default
\`\`\`
`,
		)
		await writeFile(
			path.join(root, 'docs', 'examples', `${name}.react.tsx`),
			`import './tokens.css'
import { useState } from 'react'
import type { SharedProps } from './types.js'

export default function ${name}({
	label = '${name}',
	tone = 'neutral',
	size = 'md',
	disabled = false,
}: SharedProps) {
	const [count, setCount] = useState(0)
	return (
		<button
			type="button"
			data-tone={tone}
			data-size={size}
			disabled={disabled}
			onClick={() => setCount(c => c + 1)}
		>
			{label} ({count})
		</button>
	)
}
`,
		)
		if (i <= WC_COUNT) {
			await writeFile(
				path.join(root, 'docs', 'examples', `${name}.wc.ts`),
				`export class Bench${name} extends HTMLElement {
	static observedAttributes = ['label', 'tone']
	connectedCallback() { this.render() }
	attributeChangedCallback() { this.render() }
	render() { this.textContent = this.getAttribute('label') ?? '${name}' }
}
customElements.define('bench-widget-${num}', Bench${name})
export default Bench${name}
`,
			)
		}
	}
}

function tarballKb() {
	const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' })
	const parsed = JSON.parse(raw)
	const entry = Array.isArray(parsed) ? parsed[0] : parsed
	return {
		packedKb: Math.round((entry.size / 1024) * 10) / 10,
		unpackedKb: Math.round((entry.unpackedSize / 1024) * 10) / 10,
		files: entry.entryCount,
	}
}

const benchBase = path.resolve(import.meta.dirname, '..', '.tmp')
await mkdir(benchBase, { recursive: true })
const tmpRoot = await mkdtemp(path.join(benchBase, 'bench-'))
try {
	await createFixture(tmpRoot)
	const config = await loadConfig({ root: tmpRoot })

	const t0 = performance.now()
	const cold = await build(config)
	const coldMs = Math.round(performance.now() - t0)
	const siteKb = Math.round(((await dirSize(cold.outDir)) / 1024) * 10) / 10

	const t1 = performance.now()
	const warm = await build(config)
	const warmMs = Math.round(performance.now() - t1)

	await writeFile(
		path.join(tmpRoot, 'docs', 'examples', 'Widget01.react.tsx'),
		`import './tokens.css'
import { useState } from 'react'
import type { SharedProps } from './types.js'

export default function Widget01({
	label = 'Widget01 edited',
	tone = 'accent',
	size = 'md',
	disabled = false,
}: SharedProps) {
	const [count, setCount] = useState(0)
	return (
		<button type="button" data-tone={tone} data-size={size} disabled={disabled} onClick={() => setCount(c => c + 1)}>
			{label} ({count})
		</button>
	)
}
`,
	)
	const t2 = performance.now()
	const inc = await build(config)
	const incMs = Math.round(performance.now() - t2)

	const t3 = performance.now()
	const dev = await startDevServer({ config, port: 0, host: '127.0.0.1', log: () => {} })
	const devBootMs = Math.round(performance.now() - t3)
	await dev.close()

	const pkg = tarballKb()
	console.log(
		JSON.stringify(
			{
				node: process.version,
				platform: `${process.platform}-${process.arch}`,
				cpu: os.cpus()[0]?.model ?? 'unknown',
				fixture: {
					docs: COMPONENT_COUNT,
					liveVariants: COMPONENT_COUNT + WC_COUNT,
				},
				coldBuildMs: coldMs,
				coldStats: cold.stats,
				warmRebuildMs: warmMs,
				warmStats: warm.stats,
				singleEditRebuildMs: incMs,
				singleEditStats: inc.stats,
				devColdBootMs: devBootMs,
				staticSiteKb: siteKb,
				package: pkg,
			},
			null,
			2,
		),
	)
} finally {
	await rm(tmpRoot, { recursive: true, force: true })
}
