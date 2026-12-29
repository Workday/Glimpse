import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { A11Y_REPORT_FILE, audit, decodeAuditReport } from '../src/audit.js'
import { build } from '../src/build.js'
import { CAPTURE_VERSION } from '../src/capture.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { diff, snapshot } from '../src/snapshot.js'
import {
	BUTTON,
	browserOptions as options,
	chrome,
	countRebuilds,
	createMcpCliHarness,
	extractMcpCallJson,
	extractMcpToolAnnotation,
	extractMcpToolNames,
	must,
	runSpawnedMcp,
	spyCdpTraffic,
	startStaticFixture,
} from './browser-helpers.js'
import { BUTTON_PROJECT, REACT_BUTTON } from './fixtures.js'
import { createProject, writeProject } from './helpers.js'

describe.skipIf(chrome === null)('combined audit and MCP in headless Chrome', () => {
	// Kept sequential because spyCdpTraffic() instruments CdpClient.connect globally.
	it('runs snapshot --audit and diff --audit in a single Chrome pass and reuses unchanged audit entries incrementally', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const baselineAuditPath = path.join(root, '.glimpse-snapshots', A11Y_REPORT_FILE)

		// 1. Cold snapshot --audit: captures AND audits all 8 targets (16 frames) in one Chrome pass.
		const snapTraffic = spyCdpTraffic()
		let snapResult
		try {
			snapResult = await snapshot(config, { ...options, audit: true, concurrency: 2 })
		} finally {
			snapTraffic.restore()
		}
		expect(snapResult).toMatchObject({
			published: true,
			entries: 8,
			captured: 8,
			skipped: 0,
			audit: { file: baselineAuditPath, audited: 8, reused: 0 },
		})
		// 8 targets × (1 initial + 1 Pressed state) = 16 mounts total (NOT 32).
		expect(snapTraffic.historyResets).toBe(16)
		const baselineAudit = must(
			decodeAuditReport(JSON.parse(await readFile(baselineAuditPath, 'utf8'))),
		)
		expect(baselineAudit.captureVersion).toBe(CAPTURE_VERSION)
		expect(baselineAudit.axeVersion).toBeTruthy()
		expect(baselineAudit.summary.errors).toBe(0)
		expect(baselineAudit.entries).toHaveLength(16)
		expect(baselineAudit.entries.every(e => Boolean(e.manifestHash))).toBe(true)

		// 2. 0-diff incremental audit & diff --audit: ZERO Chrome launches!
		const cachedTraffic = spyCdpTraffic()
		try {
			const reusedAudit = await audit(config, {
				...options,
				baseline: '.glimpse-snapshots',
				skipBuild: true,
			})
			expect(reusedAudit).toMatchObject({ audited: 0, reused: 8 })
			expect(reusedAudit.report.entries).toHaveLength(16)

			const reusedDiff = await diff(config, {
				...options,
				audit: true,
				skipBuild: true,
			})
			expect(reusedDiff).toMatchObject({
				captured: 0,
				skipped: 8,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
				audit: {
					file: path.join(config.outDir, A11Y_REPORT_FILE),
					audited: 0,
					reused: 8,
				},
			})
			expect(cachedTraffic.createdTargets).toHaveLength(0)
			expect(cachedTraffic.historyResets).toBe(0)
		} finally {
			cachedTraffic.restore()
		}

		// 3. Cold-start diff --audit when visual baseline exists without glimpse-a11y.json:
		//    skips all 8 visual captures and runs standalone audit ONLY for missing audit entries.
		await rm(baselineAuditPath)
		const coldAuditTraffic = spyCdpTraffic()
		try {
			const coldDiff = await diff(config, {
				...options,
				audit: true,
				skipBuild: true,
				concurrency: 2,
			})
			expect(coldDiff).toMatchObject({
				captured: 0,
				skipped: 8,
				counts: { changed: 0, added: 0, removed: 0, unchanged: 8 },
				audit: { audited: 8, reused: 0 },
			})
			expect(coldAuditTraffic.screenshotSessions).toHaveLength(0)
			expect(coldAuditTraffic.historyResets).toBe(16)
		} finally {
			coldAuditTraffic.restore()
		}
		// Restore baseline audit file for the partial-change test below.
		await writeFile(baselineAuditPath, JSON.stringify(baselineAudit, null, '\t'))

		// 4. Edit 1 of 2 variants (4 of 8 targets) introducing a real critical button-name violation.
		await writeProject(root, {
			'docs/examples/Basic.tsx': REACT_BUTTON.replace(
				'</button>',
				'</button>\n\t\t<button type="button" />',
			)
				.replace('<button', '<>\n\t\t<button')
				.replace(
					'</button>\n\t\t<button type="button" />',
					'</button>\n\t\t<button type="button" />\n\t</>',
				),
		})
		const changedTraffic = spyCdpTraffic()
		let changedDiff
		try {
			changedDiff = await diff(config, { ...options, audit: true, concurrency: 2 })
		} finally {
			changedTraffic.restore()
		}
		expect(changedDiff).toMatchObject({
			captured: 4,
			skipped: 4,
			counts: { changed: 4, added: 0, removed: 0, unchanged: 4 },
			audit: {
				file: path.join(config.outDir, A11Y_REPORT_FILE),
				audited: 4,
				reused: 4,
			},
		})
		// Only 4 changed targets × 2 frames = 8 mounts total (NOT 16).
		expect(changedTraffic.historyResets).toBe(8)
		const emittedAudit = must(
			decodeAuditReport(
				JSON.parse(await readFile(path.join(config.outDir, A11Y_REPORT_FILE), 'utf8')),
			),
		)
		expect(emittedAudit.entries).toHaveLength(16)
		expect(emittedAudit.summary.errors).toBe(0)
		expect(emittedAudit.summary.byImpact.critical).toBeGreaterThan(0)
		expect(
			emittedAudit.entries
				.filter(e => e.framework === 'react')
				.flatMap(e => must(e.report).violations.map(v => v.id)),
		).toContain('button-name')

		// CLI diff --audit --fail-on critical exits 1 on the detected violation.
		const cliCode = await runCli(
			['diff', '--no-build', '--audit', '--fail-on', 'critical', '--chrome', options.chrome],
			{
				cwd: root,
				stdout: () => {},
				stderr: () => {},
			},
		)
		expect(cliCode).toBe(1)

		// 5. Incremental standalone audit --baseline re-audits ONLY the 4 changed targets.
		const incAuditTraffic = spyCdpTraffic()
		try {
			const incAudit = await audit(config, {
				...options,
				baseline: '.glimpse-snapshots',
				skipBuild: true,
				concurrency: 2,
			})
			expect(incAudit).toMatchObject({ audited: 4, reused: 4 })
			expect(incAuditTraffic.historyResets).toBe(8)
		} finally {
			incAuditTraffic.restore()
		}
	}, 120_000)

	it('drives live components end-to-end over stdio via glimpse mcp including navigation, batch, dialogs, and glimpse_inspect_element', async () => {
		const root = await createProject({
			...BUTTON_PROJECT,
			'docs/examples/AlertButton.tsx': `export default function AlertButton() {
	return <button onClick={() => { alert('hi') }}>Trigger Alert</button>
}
`,
			'docs/alert.glimpse.md': `---
title: Alert
---

# Alert

\`\`\`glimpse
src: ./examples/AlertButton
title: Alert
states:
  Trigger:
    - click: 'Trigger Alert'
\`\`\`
`,
		})
		const harness = createMcpCliHarness(root, options.chrome)

		try {
			harness.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2025-03-26', capabilities: {} },
			})
			const initResp = await harness.nextResponse(1)
			expect(initResp).toMatchObject({
				id: 1,
				result: { serverInfo: { name: 'glimpse' } },
			})

			harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
			harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
			const toolsResp = await harness.nextResponse(2)
			const toolNames = extractMcpToolNames(toolsResp)
			expect(toolNames).toContain('glimpse_list_components')
			expect(toolNames).toContain('glimpse_inspect_element')
			expect(extractMcpToolAnnotation(toolsResp, 'glimpse_edit_example', 'destructiveHint')).toBe(
				false,
			)
			expect(
				extractMcpToolAnnotation(toolsResp, 'glimpse_accept_baseline', 'destructiveHint'),
			).toBe(true)

			// Batch across page navigation: open wc variant + inspect element in one call!
			harness.send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'glimpse_batch',
					arguments: {
						steps: [
							{
								tool: 'glimpse_open_example',
								args: { example: BUTTON, framework: 'wc' },
							},
							{
								tool: 'glimpse_inspect_element',
								args: {
									example: BUTTON,
									selector: 'glimpse-button',
									styles: ['backgroundColor', 'display'],
								},
							},
						],
					},
				},
			})
			const batchResp = await harness.nextResponse(3)
			expect(batchResp).toMatchObject({ id: 3, result: { isError: false } })
			expect(extractMcpCallJson(batchResp)).toMatchObject({
				ok: true,
				completed: 2,
				total: 2,
				results: [
					{
						index: 0,
						tool: 'glimpse_open_example',
						ok: true,
						result: { example: BUTTON, navigating: false, navigated: true },
					},
					{
						index: 1,
						tool: 'glimpse_inspect_element',
						ok: true,
						result: {
							example: BUTTON,
							framework: 'wc',
							env: { theme: 'light', dir: 'ltr' },
							selector: 'glimpse-button',
							found: true,
							tag: 'glimpse-button',
						},
					},
				],
			})

			// Open Alert example and trigger alert('hi') — must auto-accept without wedging Chrome!
			harness.send({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: { name: 'glimpse_open_example', arguments: { example: 'docs-alert--alert' } },
			})
			expect(await harness.nextResponse(4)).toMatchObject({
				id: 4,
				result: { isError: false },
			})
			harness.send({
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: {
					name: 'glimpse_run_state',
					arguments: { example: 'docs-alert--alert', state: 'Trigger' },
				},
			})
			const alertResp = await harness.nextResponse(5)
			expect(alertResp).toMatchObject({ id: 5, result: { isError: false } })
		} finally {
			expect(await harness.stop()).toBe(0)
		}
	}, 90_000)

	it('shuts down cleanly on SIGTERM with stdin open and on --url with stdin EOF without exit 13', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const cfgRootPromise = createProject({
			...BUTTON_PROJECT,
			'glimpse.config.mjs':
				"const c = {}; c.self = c; console.log('boot', c); export default { title: 'Cfg' }\n",
		})
		await build(config)
		const cfgRoot = await cfgRootPromise
		const cliBin = path.resolve(process.cwd(), 'dist/cli.js')

		const staticServer = await startStaticFixture(config.outDir)
		try {
			const [eofResult, sigtermResult, badUrlResult, srvA, srvB] = await Promise.all([
				// 1. --url + stdin EOF exits cleanly with code 0 (never exit 13)
				runSpawnedMcp(
					cliBin,
					['mcp', '--url', staticServer.url, '--chrome', options.chrome],
					root,
					{ mode: 'eof' },
				),
				// 2. SIGTERM while stdin stays open exits cleanly without hanging
				runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], root, {
					mode: 'sigterm',
				}),
				// 3. Failed session setup (--url unreachable) + EOF returns a JSON-RPC error and exits 0 (never exit 13)
				runSpawnedMcp(
					cliBin,
					['mcp', '--url', 'http://127.0.0.1:9/', '--chrome', options.chrome],
					root,
					{ mode: 'immediate-eof' },
				),
				// 4. Isolated cache dirs + config file + two concurrent MCP servers produce no rebuild loop
				runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], cfgRoot, {
					mode: 'edit-and-settle',
					editFile: path.join(cfgRoot, 'docs/examples/Basic.tsx'),
					editContent: REACT_BUTTON.replace("label = 'Press me'", "label = 'Updated'"),
				}),
				runSpawnedMcp(cliBin, ['mcp', '--chrome', options.chrome], cfgRoot, {
					mode: 'wait-and-eof',
				}),
			])

			expect(eofResult.code).toBe(0)
			expect(eofResult.stderr).not.toContain('Unsettled top-level await')

			expect([0, 130]).toContain(sigtermResult.code)

			expect(badUrlResult.code).toBe(0)
			expect(badUrlResult.stderr).not.toContain('Unsettled top-level await')
			expect(badUrlResult.stdout).toContain('"error"')

			expect(srvA.code).toBe(0)
			expect(srvB.code).toBe(0)
			expect(countRebuilds(srvA.stderr)).toBeGreaterThanOrEqual(1)
			expect(countRebuilds(srvA.stderr)).toBeLessThanOrEqual(3)
			expect(countRebuilds(srvB.stderr)).toBeLessThanOrEqual(3)
		} finally {
			await staticServer.close()
		}
	}, 90_000)
})
