import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	A11Y_REPORT_FILE,
	A11Y_SARIF_FILE,
	computeAxeVersion,
	summarizeAudit,
} from '../src/audit.js'
import { build } from '../src/build.js'
import { runCli } from '../src/cli.js'
import { loadConfig } from '../src/config.js'
import { CAPTURE_VERSION } from '../src/capture.js'
import { DIFF_FILE } from '../src/diff-report.js'
import { SNAPSHOT_FILE, siteTargets } from '../src/snapshot.js'
import { GLIMPSE_VERSION } from '../src/version.js'
import { BUTTON_PROJECT } from './fixtures.js'
import { createProject } from './helpers.js'

async function cli(argv: string[], cwd = process.cwd(), signal?: AbortSignal) {
	let stdout = ''
	let stderr = ''
	const code = await runCli(argv, {
		cwd,
		stdout: t => (stdout += t),
		stderr: t => (stderr += t),
		...(signal ? { signal } : {}),
	})
	return { code, stdout, stderr }
}

function startDev(
	cwd: string,
	signal: AbortSignal,
): { url: Promise<string>; exit: Promise<number> } {
	let output = ''
	const { promise: url, resolve: announce } = Promise.withResolvers<string>()
	const exit = runCli(['dev', '--port', '0'], {
		cwd,
		stdout: text => {
			output += text
			const found = /dev server at (\S+)/.exec(output)?.[1]
			if (found) announce(found)
		},
		stderr: text => (output += text),
		signal,
	})
	return { url, exit }
}

function buildCliBaselineAuditEntries(targets: ReturnType<typeof siteTargets>) {
	return targets.flatMap((t, idx) => [
		{
			example: t.example,
			framework: t.framework,
			environment: t.environment.id,
			state: null,
			manifestHash: t.manifestHash,
			report: {
				available: true,
				violations:
					idx === 0
						? [
								{
									id: 'color-contrast',
									impact: 'serious' as const,
									help: 'Contrast',
									helpUrl: 'https://example.com/contrast',
									tags: ['wcag2aa'],
									nodes: [{ target: ['button'], html: '<button />', summary: 'low contrast' }],
								},
							]
						: [],
				incomplete: [],
				passes: 10,
				truncated: false,
				error: null,
			},
			error: null,
		},
		...t.states.map(({ name }) => ({
			example: t.example,
			framework: t.framework,
			environment: t.environment.id,
			state: name,
			manifestHash: t.manifestHash,
			report: {
				available: true,
				violations: [],
				incomplete: [],
				passes: 10,
				truncated: false,
				error: null,
			},
			error: null,
		})),
	])
}

describe('glimpse CLI', () => {
	it('prints version and help', async () => {
		expect(await cli(['--version'])).toEqual({
			code: 0,
			stdout: `${GLIMPSE_VERSION}\n`,
			stderr: '',
		})
		const help = await cli(['--help'])
		expect(help).toMatchObject({ code: 0, stderr: '' })
		expect(help.stdout).toMatch(/^Usage: glimpse <command>/)
		expect(help.stdout).toContain('Run "glimpse <command> --help" for command-specific options.')
		expect(help.stdout).not.toContain('--config')
		expect(await cli(['-h'])).toEqual(help)
		expect(await cli(['help'])).toEqual(help)
		expect(await cli(['help', '--help'])).toEqual(help)
		const bare = await cli([])
		expect(bare.code).toBe(2)
		expect(bare.stderr).toMatch(/^Usage/)
	})

	it.each([
		['init', '--force', 'docs/Button.glimpse.md', '--config'],
		['dev', '--port', '--host', '--outDir'],
		['build', '--base <path>', '<outDir>/glimpse-manifest.json', '--baseline'],
		['snapshot', '--audit', `<baseline>/${SNAPSHOT_FILE}`, '--fail-on'],
		['diff', '--base <label>', `<outDir>/${DIFF_FILE}`, 'sarif'],
		['audit', 'sarif', `<outDir>/${A11Y_REPORT_FILE}`, '--threshold'],
		['skill', '--list', 'Usage: glimpse skill [name] [options]', '--config'],
	])(
		'shows focused help for %s without running the command',
		async (command, option, output, unrelated) => {
			const root = await createProject({})
			const help = await cli([command, '--help'], root)
			expect(help).toMatchObject({ code: 0, stderr: '' })
			expect(help.stdout).toContain(`Usage: glimpse ${command} `)
			expect(help.stdout).toContain(option)
			expect(help.stdout).toContain(output)
			expect(help.stdout).not.toContain(unrelated)
			expect(help.stdout).not.toContain('Commands:')
			expect(await cli([command, '-h'], root)).toEqual(help)
			expect(await cli(['help', command], root)).toEqual(help)
			expect(await cli(['--help', command], root)).toEqual(help)
			expect(await readdir(root)).toEqual([])
		},
	)

	it('shows command-scoped help on option combos and errors', async () => {
		const devHelp = await cli(['dev', '--port', '3000', '--help'])
		expect(devHelp).toMatchObject({ code: 0, stderr: '' })
		expect(devHelp.stdout).toContain('Usage: glimpse dev [options]')

		const diffHelp = await cli(['diff', '--help'])
		expect(diffHelp.stdout).toContain('or on audit errors')
		const auditHelp = await cli(['audit', '--help'])
		expect(auditHelp.stdout).toContain('or on audit errors')

		const badFlag = await cli(['build', '--threshold', '1'])
		expect(badFlag.code).toBe(2)
		expect(badFlag.stderr).toContain('--threshold is not valid for "build"')
		expect(badFlag.stderr).toContain('Usage: glimpse build [options]')
		expect(badFlag.stderr).toContain('--base <path>')

		const needsAudit = await cli(['diff', '--fail-on', 'serious'])
		expect(needsAudit.code).toBe(2)
		expect(needsAudit.stderr).toContain('--fail-on requires --audit for "diff"')
		expect(needsAudit.stderr).toContain('Usage: glimpse diff [options]')
		expect(needsAudit.stderr).toContain('--audit')

		const badFormat = await cli(['audit', '--format', 'yaml'])
		expect(badFormat.code).toBe(2)
		expect(badFormat.stderr).toContain('Usage: glimpse audit [options]')
		expect(badFormat.stderr).toContain('sarif')

		const unknownFlag = await cli(['build', '--nope'])
		expect(unknownFlag.code).toBe(2)
		expect(unknownFlag.stderr).toContain("Unknown option '--nope'")
		expect(unknownFlag.stderr).toContain('Usage: glimpse build [options]')
		expect(unknownFlag.stderr).toContain('--base <path>')

		const missingValue = await cli(['build', '--base'])
		expect(missingValue.code).toBe(2)
		expect(missingValue.stderr).toContain('Usage: glimpse build [options]')
		expect(missingValue.stderr).toContain('--outDir')

		const configNotCommand = await cli(['--config', 'build', '--nope'])
		expect(configNotCommand.code).toBe(2)
		expect(configNotCommand.stderr).toContain('Usage: glimpse <command> [options]')
	})

	it.each([
		[['constructor'], /Unknown command/],
		[['serve'], /Unknown command "serve"/],
		[['serve', '--help'], /Unknown command "serve"/],
		[['help', 'serve'], /Unknown command "serve"/],
		[['help', 'dev', 'extra'], /Unexpected argument "extra"/],
		[['help', '--port', '3000'], /--port is not valid for "help"/],
		[['build', 'extra'], /Unexpected argument "extra"/],
		[['build', '--port', '3000'], /--port is not valid for "build"/],
		[['dev', '--outDir', 'x'], /--outDir is not valid for "dev"/],
		[['build', '--outDir=-rf'], /Invalid --outDir/],
		[['build', '--nope'], /Unknown option '--nope'/],
		[['snapshot', '--fail-on-diff'], /--fail-on-diff is not valid for "snapshot"/],
		[['build', '--baseline', 'b'], /--baseline is not valid for "build"/],
		[['diff', '--port', '3000'], /--port is not valid for "diff"/],
		[['diff', '--chrome=-x'], /Invalid --chrome/],
		[['init', '--port', '3000'], /--port is not valid for "init"/],
		[['skill', '--force'], /--force is not valid for "skill"/],
		[['build', '--list'], /--list is not valid for "build"/],
		[['build', '--format', 'json'], /--format is not valid for "build"/],
		[['snapshot', '--format', 'json'], /--format is not valid for "snapshot"/],
		[['diff', '--format', 'sarif'], /Invalid --format value "sarif" for "diff"/],
		[['diff', '--format', 'xml'], /Invalid --format value "xml" for "diff"/],
		[['audit', '--format', 'yaml'], /Invalid --format value "yaml" for "audit"/],
		[['diff', '--fail-on', 'serious'], /--fail-on requires --audit for "diff"/],
		[['diff', '--baseline-audit', 'a.json'], /--baseline-audit requires --audit for "diff"/],
		[
			['snapshot', '--baseline-audit', 'a.json'],
			/--baseline-audit requires --audit for "snapshot"/,
		],
		[['build', '--audit'], /--audit is not valid for "build"/],
	])('rejects %j as a usage error', async (argv, error) => {
		const result = await cli(argv)
		expect(result).toMatchObject({ code: 2, stdout: '' })
		expect(result.stderr).toMatch(error)
	})

	it.each([
		[['dev', '--host', 'https://localhost'], /Invalid --host/],
		[['dev', '--port', 'zzz'], /Invalid --port/],
		[['dev', '--port', '65536'], /Invalid --port/],
		[['diff', '--threshold', '1.1'], /Invalid --threshold/],
		[['diff', '--threshold', ' '], /Invalid --threshold/],
		[['diff', '--threshold', '0x1'], /Invalid --threshold/],
		[['diff', '--threshold', '1e-1'], /Invalid --threshold/],
		[['snapshot', '--concurrency', '0'], /Invalid --concurrency/],
		[['diff', '--concurrency', '17'], /Invalid --concurrency: 17/],
		[['diff', '--concurrency', '1.5'], /Invalid --concurrency: 1\.5/],
		[['diff', '--concurrency', 'abc'], /Invalid --concurrency: abc/],
		[['audit', '--fail-on', 'unknown'], /Invalid --fail-on/],
	])(
		'rejects invalid flag value %j as a usage error before running config',
		async (argv, error) => {
			const root = await createProject({ 'glimpse.config.ts': 'throw new Error("config ran")' })
			const result = await cli(argv, root)
			expect(result).toMatchObject({ code: 2, stdout: '' })
			expect(result.stderr).toMatch(error)
			expect(result.stderr).toContain(`Usage: glimpse ${argv[0]} [options]`)
			expect(await readdir(root)).toEqual(['glimpse.config.ts'])
		},
	)

	it.each([
		[['diff', '--baseline', '../outside'], /--baseline escapes/],
		[['build', '--base', 'invalid'], /Invalid base path/],
		[['build', '--outDir', '../outside'], /outDir escapes/],
	])('rejects %j before compiling or running config', async (argv, error) => {
		const root = await createProject({ 'glimpse.config.ts': 'throw new Error("config ran")' })
		const result = await cli(argv, root)
		expect(result).toMatchObject({ code: 1, stdout: '' })
		expect(result.stderr).toMatch(error)
		expect(await readdir(root)).toEqual(['glimpse.config.ts'])
	})

	it('builds a project and reports timing and chunk counts', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const result = await cli(['build', '--outDir', 'site', '--base', '/acme/'], root)
		expect(result.stderr).toBe('')
		expect(result.code).toBe(0)
		expect(result.stdout).toMatch(
			/^glimpse: built 1 examples \(2\/3 live variants\) from 1 docs in \d+ms — \d+ chunks, 3 bundled, 0 cached → site\n$/,
		)
		const manifest = JSON.parse(
			await readFile(path.join(root, 'site/glimpse-manifest.json'), 'utf8'),
		) as unknown
		expect(manifest).toMatchObject({ basePath: '/acme/' })
	})

	it('prints user errors without a stack trace', async () => {
		const root = await createProject({ 'a.glimpse.md': '```glimpse\nsrc: ./Nope\nbogus: 1\n```\n' })
		const result = await cli(['build'], root)
		expect(result).toEqual({
			code: 1,
			stdout: '',
			stderr: 'glimpse: a.glimpse.md: Invalid glimpse block at line 1: unknown key "bogus"\n',
		})
		expect((await cli(['build', '--outDir', '../escape'], root)).stderr).toMatch(
			/escapes the project root/,
		)
		const badConcurrency = await cli(['diff', '--concurrency', '17'], root)
		expect(badConcurrency.code).toBe(2)
		expect(badConcurrency.stdout).toBe('')
		expect(badConcurrency.stderr).toMatch(/^Invalid --concurrency: 17\n\nUsage: glimpse diff /)
		expect((await cli(['diff', '--base', 'main'], root)).stderr).toBe(
			'glimpse: No baseline at .glimpse-snapshots/glimpse-snapshot.json; run "glimpse snapshot" first\n',
		)
	})

	it('outputs JSON and Markdown for glimpse diff --format and writes glimpse-diff.json', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const config = await loadConfig({ root })
		const { manifest } = await build(config)
		const targets = siteTargets({
			outDir: config.outDir,
			basePath: manifest.basePath,
			examples: manifest.examples,
		})
		const image = Buffer.from('RIFF\0\0\0\0WEBPfake')
		const imgHash = createHash('sha256').update(image).digest('hex')
		const imgRel = `img/${imgHash.slice(0, 2)}/${imgHash}.webp`
		const baseDir = path.join(root, '.glimpse-snapshots')
		await mkdir(path.join(baseDir, path.dirname(imgRel)), { recursive: true })
		await writeFile(path.join(baseDir, imgRel), image)
		const behaviorText = 'button'
		const behaviorHash = createHash('sha256').update(behaviorText).digest('hex')
		const entries = targets.map(t => ({
			example: t.example,
			framework: t.framework,
			environment: t.environment.id,
			manifestHash: t.manifestHash,
			states: t.states.map(({ name }) => ({
				name,
				status: 'passed',
				visual: { hash: imgHash, path: imgRel },
			})),
			visual: { hash: imgHash, path: imgRel },
			behavior: { hash: behaviorHash, text: behaviorText },
		}))
		await writeFile(
			path.join(baseDir, SNAPSHOT_FILE),
			`${JSON.stringify({ schema: 1, captureVersion: CAPTURE_VERSION, chrome: null, entries }, null, 2)}\n`,
		)

		const strict = await cli(
			['diff', '--no-build', '--fail-on-diff', '--chrome', path.join(root, 'missing')],
			root,
		)
		expect(strict.code).toBe(1)
		expect(strict.stderr).toContain('--chrome is not an executable file')
		const jsonRun = await cli(
			['diff', '--no-build', '--base', 'main', '--head', 'pr-2', '--format', 'json'],
			root,
		)
		expect(jsonRun.code).toBe(0)
		expect(jsonRun.stderr).toBe('')
		expect(JSON.parse(jsonRun.stdout)).toMatchObject({ base: 'main', head: 'pr-2' })
		const writtenDiff = await readFile(path.join(config.outDir, DIFF_FILE), 'utf8')
		expect(JSON.parse(writtenDiff)).toMatchObject({ base: 'main', head: 'pr-2' })

		const mdRun = await cli(
			['diff', '--no-build', '--base', 'main', '--head', 'pr-2', '--format', 'markdown'],
			root,
		)
		expect(mdRun.code).toBe(0)
		expect(mdRun.stderr).toBe('')
		expect(mdRun.stdout).toContain('## Glimpse Diff (main → pr-2)')
		expect(mdRun.stdout).toContain('No visual or behavioral changes detected.')

		const axeVersion = computeAxeVersion(manifest.runtime.a11y?.hash, config.a11y)
		const auditEntries = buildCliBaselineAuditEntries(targets)
		await writeFile(
			path.join(baseDir, A11Y_REPORT_FILE),
			JSON.stringify(
				{
					schema: 1,
					captureVersion: CAPTURE_VERSION,
					axeVersion,
					chrome: null,
					summary: summarizeAudit(auditEntries),
					entries: auditEntries,
				},
				null,
				2,
			),
		)

		const cachedAudit = await cli(['audit', '--no-build', '--baseline', '.glimpse-snapshots'], root)
		expect(cachedAudit.code).toBe(0)
		expect(cachedAudit.stdout).toContain('(0 audited, 8 reused)')

		const failingAudit = await cli(
			[
				'audit',
				'--no-build',
				'--baseline-audit',
				`.glimpse-snapshots/${A11Y_REPORT_FILE}`,
				'--fail-on',
				'serious',
			],
			root,
		)
		expect(failingAudit.code).toBe(1)

		const combinedPass = await cli(['diff', '--no-build', '--audit', '--fail-on', 'critical'], root)
		expect(combinedPass.code).toBe(0)
		expect(combinedPass.stdout).toContain('(0 audited, 8 reused)')
		expect(
			JSON.parse(await readFile(path.join(config.outDir, A11Y_REPORT_FILE), 'utf8')),
		).toMatchObject({ schema: 1, summary: { violations: 1 } })

		const combinedFail = await cli(['diff', '--no-build', '--audit', '--fail-on', 'serious'], root)
		expect(combinedFail.code).toBe(1)

		const combinedJson = await cli(['diff', '--no-build', '--audit', '--format', 'json'], root)
		expect(combinedJson.code).toBe(0)
		expect(JSON.parse(combinedJson.stdout)).toMatchObject({ base: 'baseline', head: 'current' })

		const badImpact = await cli(['diff', '--no-build', '--audit', '--fail-on', 'blocker'], root)
		expect(badImpact.code).toBe(2)
		expect(badImpact.stderr).toContain('Invalid --fail-on value')
		expect(badImpact.stderr).toContain('Usage: glimpse diff [options]')
	})

	it('outputs JSON, Markdown, and SARIF 2.1.0 for glimpse audit --format', async () => {
		const root = await createProject({
			'docs/guide.glimpse.md': '# Guide\n\nNo live examples here.\n',
		})
		const built = await cli(['build'], root)
		expect(built.code).toBe(0)

		const strict = await cli(
			['audit', '--no-build', '--fail-on', 'critical', '--chrome', path.join(root, 'missing')],
			root,
		)
		expect(strict.code).toBe(1)
		expect(strict.stderr).toContain('--chrome is not an executable file')
		const jsonRun = await cli(['audit', '--no-build', '--format', 'json'], root)
		expect(jsonRun.code).toBe(0)
		expect(jsonRun.stderr).toBe('')
		expect(JSON.parse(jsonRun.stdout)).toMatchObject({
			schema: 1,
			summary: { entries: 0, violations: 0 },
		})
		expect(
			JSON.parse(await readFile(path.join(root, 'glimpse-dist', A11Y_REPORT_FILE), 'utf8')),
		).toMatchObject({ schema: 1 })

		const mdRun = await cli(['audit', '--no-build', '--format', 'markdown'], root)
		expect(mdRun.code).toBe(0)
		expect(mdRun.stdout).toContain('## Glimpse Accessibility Audit')
		expect(mdRun.stdout).toContain('No accessibility violations found.')

		const sarifRun = await cli(['audit', '--no-build', '--format', 'sarif'], root)
		expect(sarifRun.code).toBe(0)
		expect(sarifRun.stderr).toBe('')
		expect(JSON.parse(sarifRun.stdout)).toMatchObject({
			$schema: 'https://json.schemastore.org/sarif-2.1.0.json',
			version: '2.1.0',
			runs: [
				{
					tool: { driver: { name: 'glimpse' } },
					results: [],
				},
			],
		})
		expect(
			JSON.parse(await readFile(path.join(root, 'glimpse-dist', A11Y_SARIF_FILE), 'utf8')),
		).toMatchObject({ version: '2.1.0' })
	})

	it('runs dev until aborted, then exits cleanly', async () => {
		const root = await createProject(BUTTON_PROJECT)
		const controller = new AbortController()
		const { url, exit } = startDev(root, controller.signal)
		expect((await fetch(await url)).status).toBe(200)
		controller.abort()
		expect(await exit).toBe(0)
		await expect(fetch(await url)).rejects.toThrow('fetch failed')
	})

	it.each([
		[[], 'glimpse'],
		[['glimpse'], 'glimpse'],
		[['migrate-storybook'], 'glimpse-migrate-storybook'],
		[['glimpse-migrate-storybook'], 'glimpse-migrate-storybook'],
	] as const)('prints the bundled skill verbatim for skill %j', async (args, name) => {
		const expected = await readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
		expect(await cli(['skill', ...args])).toEqual({ code: 0, stdout: expected, stderr: '' })
	})

	it('lists each bundled skill with its description on one line', async () => {
		const result = await cli(['skill', '--list'])
		expect(result).toMatchObject({ code: 0, stderr: '' })
		expect(result.stdout.trimEnd().split('\n')).toEqual([
			expect.stringMatching(/^glimpse +.+WebMCP/),
			expect.stringMatching(/^glimpse-migrate-storybook +.+Storybook/),
		])
	})

	it.each([
		[['bogus'], 'Unknown skill "bogus"'],
		[['migrate-storybook', 'extra'], 'Unexpected argument "extra"'],
		[['--list', 'migrate-storybook'], '--list cannot be combined with a skill name'],
	])('includes skill help for invalid skill arguments %j', async (args, problem) => {
		const help = await cli(['skill', '--help'])
		expect(await cli(['skill', ...args])).toEqual({
			code: 2,
			stdout: '',
			stderr: `${problem}\n\n${help.stdout}`,
		})
	})

	it('scaffolds starter files with glimpse init and respects --force', async () => {
		const root = await createProject({
			'package.json': JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			'tsconfig.json': '{}',
		})
		const first = await cli(['init'], root)
		expect(first.code).toBe(0)
		expect(first.stderr).toBe('')
		expect(first.stdout).toContain('initialized starter (react, typescript)')
		expect(first.stdout).toContain('created docs/Button.glimpse.md')
		expect(first.stdout).toContain('created docs/examples/Basic.tsx')
		expect(first.stdout).toContain('npx glimpse dev')
		expect(first.stdout).toContain('npx glimpse build')
		expect(first.stdout).toContain('npx glimpse audit')
		// Inside this monorepo, @types/react is hoisted to the workspace root node_modules
		expect(first.stdout).not.toContain('@types/react')

		const second = await cli(['init'], root)
		expect(second.code).toBe(1)
		expect(second.stdout).toBe('')
		expect(second.stderr).toMatch(/Refusing to overwrite existing files:.*--force/)

		const forced = await cli(['init', '--force'], root)
		expect(forced.code).toBe(0)
		expect(forced.stderr).toBe('')
		expect(await readFile(path.join(root, 'tsconfig.json'), 'utf8')).toBe('{}')

		const built = await cli(['build'], root)
		expect(built.code).toBe(0)
		expect(built.stderr).toBe('')

		const standalone = await mkdtemp(path.join(os.tmpdir(), 'glimpse-cli-init-'))
		try {
			await writeFile(
				path.join(standalone, 'package.json'),
				JSON.stringify({ dependencies: { react: '^18.3.0' } }),
			)
			await writeFile(path.join(standalone, 'tsconfig.json'), '{}')
			const hinted = await cli(['init'], standalone)
			expect(hinted.code).toBe(0)
			expect(hinted.stdout).toContain('Install @types/react')

			await writeFile(
				path.join(standalone, 'package.json'),
				JSON.stringify({
					dependencies: { react: '^18.3.0' },
					devDependencies: { '@types/react': '^18.0.0' },
				}),
			)
			const quiet = await cli(['init', '--force'], standalone)
			expect(quiet.code).toBe(0)
			expect(quiet.stdout).not.toContain('@types/react')
		} finally {
			await rm(standalone, { recursive: true, force: true })
		}
	})
})
