#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { type Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { format, parseArgs } from 'node:util'
import {
	A11Y_REPORT_FILE,
	A11Y_SARIF_FILE,
	type AuditFormat,
	audit,
	auditExceedsThreshold,
	formatAuditMarkdown,
	formatAuditSarif,
	isA11yImpact,
	isAuditFormat,
} from './audit.js'
import { MANIFEST_FILE, build } from './build.js'
import {
	DEFAULT_BASELINE,
	DEFAULT_CONCURRENCY,
	MAX_CONCURRENCY,
	validateConcurrency,
} from './capture.js'
import { findChrome } from './chrome.js'
import { loadConfig } from './config.js'
import { startDevServer } from './dev.js'
import {
	DEFAULT_THRESHOLD,
	DIFF_FILE,
	type DiffFormat,
	formatDiffMarkdown,
	isDiffFormat,
	isThreshold,
} from './diff-report.js'
import { GlimpseError, sanitizeMessage, throwIfAborted } from './errors.js'
import { init } from './init.js'
import { createBrowserMcpBackend, serveMcpStdio, validateMcpUrl } from './mcp.js'
import { parseMarkdown } from './markdown.js'
import { BUNDLED_SKILLS, assertSafeArg, resolveInside } from './paths.js'
import { parseSkill } from './skill.js'
import { SNAPSHOT_FILE, diff, formatDiffReport, snapshot } from './snapshot.js'
import { GLIMPSE_VERSION } from './version.js'

type Option = [value: string, description: string]
type Options = Record<string, Option>

const configOption: Option = ['<file>', 'Config file (default: glimpse.config.{ts,mts,mjs,js})']
const baseline: Option = ['<dir>', `Baseline directory (default: ${DEFAULT_BASELINE})`]
const siteOptions: Options = {
	config: configOption,
	outDir: ['<dir>', 'Site output directory (default: glimpse-dist)'],
}
const browserOptions: Options = {
	...siteOptions,
	'no-build': ['', 'Reuse the site already built in --outDir'],
	chrome: ['<path>', 'Chrome binary ($GLIMPSE_CHROME or installed Chrome)'],
	concurrency: ['<n>', `Parallel pages, 1–${MAX_CONCURRENCY} (default: ${DEFAULT_CONCURRENCY})`],
}
const captureOptions: Options = {
	...browserOptions,
	baseline,
	'baseline-audit': ['<file>', 'Reuse a previous audit report (requires --audit)'],
}
const impacts = 'critical|serious|moderate|minor'

interface Command {
	argument?: string
	description: string
	output?: string
	options: Options
}

const commands: Record<string, Command> = {
	init: {
		description: 'Scaffold a starter doc and example for this project',
		output: 'docs/Button.glimpse.md and docs/examples/Basic.{tsx,jsx,wc.ts,wc.js}',
		options: { force: ['', 'Overwrite existing starter files'] },
	},
	dev: {
		description: 'Serve docs and examples with live reload',
		options: {
			config: configOption,
			port: ['<n>', 'Port to listen on (default: 4173)'],
			host: ['<host>', 'Interface to bind (default: 127.0.0.1)'],
			baseline,
		},
	},
	build: {
		description: 'Build a static documentation site',
		output: `<outDir>/index.html and <outDir>/${MANIFEST_FILE}`,
		options: { ...siteOptions, base: ['<path>', 'URL prefix for subpath hosting, e.g. /my-repo/'] },
	},
	snapshot: {
		description: 'Build the site and capture visual and behavioral baselines',
		output: `<baseline>/${SNAPSHOT_FILE} and <baseline>/img/`,
		options: {
			...captureOptions,
			audit: ['', `Run axe-core and write <baseline>/${A11Y_REPORT_FILE}`],
		},
	},
	diff: {
		description: 'Build the site and compare it with a snapshot',
		output: `<outDir>/${DIFF_FILE}`,
		options: {
			...captureOptions,
			base: ['<label>', 'Baseline label (default: baseline)'],
			head: ['<label>', 'Candidate label (default: current)'],
			threshold: ['<n>', `Per-pixel threshold, 0–1 (default: ${DEFAULT_THRESHOLD})`],
			'fail-on-diff': ['', 'Exit 1 for changed, added, removed or failed entries'],
			format: ['<fmt>', 'Print the diff as json or markdown'],
			audit: ['', `Run axe-core and write <outDir>/${A11Y_REPORT_FILE}`],
			'fail-on': ['<impact>', `With --audit, exit 1 at or above ${impacts}, or on audit errors`],
		},
	},
	audit: {
		description: 'Build the site and run axe-core accessibility checks',
		output: `<outDir>/${A11Y_REPORT_FILE} and, for sarif, <outDir>/${A11Y_SARIF_FILE}`,
		options: {
			...browserOptions,
			baseline: ['<dir>', `Reuse results from <baseline>/${A11Y_REPORT_FILE}`],
			'baseline-audit': ['<file>', 'Reuse results from a specific audit report'],
			'fail-on': ['<impact>', `Exit 1 at or above ${impacts}, or on audit errors`],
			format: ['<fmt>', 'Print the report as json, markdown or sarif'],
		},
	},
	skill: {
		argument: '[name]',
		description: 'Print a bundled Agent Skill (SKILL.md) to stdout',
		output: 'glimpse (default) or migrate-storybook (alias: glimpse-migrate-storybook)',
		options: { list: ['', 'List bundled skills and descriptions instead of printing a skill'] },
	},
	mcp: {
		description: 'Run a stdio MCP server exposing live Glimpse workbench tools to AI agents',
		options: {
			config: configOption,
			url: ['<url>', 'Connect to an existing Glimpse URL instead of starting glimpse dev'],
			baseline,
			chrome: ['<path>', 'Chrome binary ($GLIMPSE_CHROME or installed Chrome)'],
		},
	},
}

const USAGE = `Usage: glimpse <command> [options]

Commands:
${Object.entries(commands)
	.map(([name, cmd]) => `  ${name.padEnd(10)}${cmd.description}`)
	.join('\n')}

Options:
  -h, --help     Show this help
  -v, --version  Show the version

Run "glimpse <command> --help" for command-specific options.
`

function commandHelp(name: string, { argument, description, output, options }: Command): string {
	const usage = `Usage: glimpse ${name}${argument ? ` ${argument}` : ''} [options]`
	const lines = [usage, '', description]
	if (output) lines.push(`Output: ${output}`)
	lines.push('', 'Options:')
	for (const [flag, [value, detail]] of Object.entries(options)) {
		lines.push(`  ${`--${flag} ${value}`.padEnd(25)}${detail}`)
	}
	lines.push('  -h, --help               Show this help')
	return lines.join('\n') + '\n'
}

export interface CliIo {
	cwd: string
	stdout: (text: string) => void
	stderr: (text: string) => void
	stdin?: Readable
	signal?: AbortSignal
}

const CLI_OPTIONS = {
	config: { type: 'string' },
	port: { type: 'string' },
	host: { type: 'string' },
	url: { type: 'string' },
	outDir: { type: 'string' },
	base: { type: 'string' },
	head: { type: 'string' },
	baseline: { type: 'string' },
	'baseline-audit': { type: 'string' },
	audit: { type: 'boolean' },
	chrome: { type: 'string' },
	concurrency: { type: 'string' },
	'no-build': { type: 'boolean' },
	threshold: { type: 'string' },
	'fail-on-diff': { type: 'boolean' },
	'fail-on': { type: 'string' },
	force: { type: 'boolean' },
	list: { type: 'boolean' },
	format: { type: 'string' },
	help: { type: 'boolean', short: 'h' },
	version: { type: 'boolean', short: 'v' },
} as const

export async function runCli(argv: string[], io: CliIo): Promise<number> {
	let parsed
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: true,
			options: CLI_OPTIONS,
		})
		for (const [name, value] of Object.entries(parsed.values)) {
			if (typeof value === 'string') assertSafeArg(value, `--${name}`)
		}
	} catch (error) {
		const cmd = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: false,
			options: CLI_OPTIONS,
		}).positionals[0]
		const cmdSpec = cmd && Object.hasOwn(commands, cmd) ? commands[cmd] : undefined
		const usage = cmd && cmdSpec ? commandHelp(cmd, cmdSpec) : USAGE
		io.stderr(
			`${error instanceof Error ? sanitizeMessage(error.message) : String(error)}\n\n${usage}`,
		)
		return 2
	}
	const { values, positionals } = parsed
	if (values.version) {
		io.stdout(`${GLIMPSE_VERSION}\n`)
		return 0
	}
	const [command, ...extra] = positionals
	if (command === undefined) {
		;(values.help ? io.stdout : io.stderr)(USAGE)
		return values.help ? 0 : 2
	}
	if (command === 'help') {
		const [target, ...rest] = extra
		const misplacedHelp = Object.keys(values).find(k => k !== 'help')
		if (misplacedHelp) {
			io.stderr(`${sanitizeMessage(`--${misplacedHelp} is not valid for "help"`)}\n\n${USAGE}`)
			return 2
		}
		if (rest.length > 0) {
			io.stderr(`${sanitizeMessage(`Unexpected argument "${rest[0]}"`)}\n\n${USAGE}`)
			return 2
		}
		if (target === undefined) {
			io.stdout(USAGE)
			return 0
		}
		const targetSpec = Object.hasOwn(commands, target) ? commands[target] : undefined
		if (!targetSpec) {
			io.stderr(`${sanitizeMessage(`Unknown command "${target}"`)}\n\n${USAGE}`)
			return 2
		}
		io.stdout(commandHelp(target, targetSpec))
		return 0
	}
	const spec = Object.hasOwn(commands, command) ? commands[command] : undefined
	if (values.help) {
		if (!spec) {
			io.stderr(`${sanitizeMessage(`Unknown command "${command}"`)}\n\n${USAGE}`)
			return 2
		}
		io.stdout(commandHelp(command, spec))
		return 0
	}
	const misplaced = Object.keys(values).find(k => spec && !Object.hasOwn(spec.options, k))
	const unexpected = extra[spec?.argument ? 1 : 0]
	if (!spec || unexpected !== undefined || misplaced) {
		const problem = !spec
			? `Unknown command "${command}"`
			: unexpected !== undefined
				? `Unexpected argument "${unexpected}"`
				: `--${misplaced} is not valid for "${command}"`
		io.stderr(`${sanitizeMessage(problem)}\n\n${spec ? commandHelp(command, spec) : USAGE}`)
		return 2
	}
	const helpText = commandHelp(command, spec)
	const usageError = (problem: string) => {
		io.stderr(`${sanitizeMessage(problem)}\n\n${helpText}`)
		return 2
	}
	if (command === 'diff' && !values.audit && values['fail-on'] !== undefined) {
		return usageError('--fail-on requires --audit for "diff"')
	}
	if (
		(command === 'diff' || command === 'snapshot') &&
		!values.audit &&
		values['baseline-audit'] !== undefined
	) {
		return usageError(`--baseline-audit requires --audit for "${command}"`)
	}

	let diffFormat: DiffFormat | undefined
	if (command === 'diff' && values.format !== undefined) {
		if (!isDiffFormat(values.format)) {
			return usageError(
				`Invalid --format value "${values.format}" for "diff" (expected json or markdown)`,
			)
		}
		diffFormat = values.format
	}
	let auditFormat: AuditFormat | undefined
	if (command === 'audit' && values.format !== undefined) {
		if (!isAuditFormat(values.format)) {
			return usageError(
				`Invalid --format value "${values.format}" for "audit" (expected json, markdown, or sarif)`,
			)
		}
		auditFormat = values.format
	}
	const port = values.port === undefined ? 4173 : Number(values.port)
	if (values.port !== undefined && (!/^\d+$/.test(values.port) || port > 65535)) {
		return usageError(`Invalid --port: ${values.port}`)
	}
	const failOn = values['fail-on']
	if (failOn !== undefined && !isA11yImpact(failOn)) {
		return usageError(
			`Invalid --fail-on value "${failOn}" (expected critical, serious, moderate, or minor)`,
		)
	}
	let concurrency: number | undefined
	if (values.concurrency !== undefined) {
		if (!/^\d+$/.test(values.concurrency)) {
			return usageError(`Invalid --concurrency: ${values.concurrency}`)
		}
		try {
			concurrency = validateConcurrency(Number(values.concurrency), '--concurrency')
		} catch (error) {
			return usageError(error instanceof Error ? error.message : String(error))
		}
	}
	const threshold = values.threshold === undefined ? undefined : Number(values.threshold)
	if (
		values.threshold !== undefined &&
		(!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(values.threshold) || !isThreshold(threshold))
	) {
		return usageError('Invalid --threshold: expected a number from 0 to 1')
	}
	if (values.host && !isIP(values.host) && !/^[\w-]+(?:\.[\w-]+)*\.?$/.test(values.host)) {
		return usageError('Invalid --host: expected a hostname or IP address')
	}
	let mcpUrl: string | undefined
	if (command === 'mcp' && values.url !== undefined) {
		try {
			mcpUrl = validateMcpUrl(values.url)
		} catch (error) {
			return usageError(error instanceof Error ? error.message : String(error))
		}
	}

	try {
		if (command === 'mcp') {
			throwIfAborted(io.signal)
			const mcpController = new AbortController()
			const forwardAbort = () => mcpController.abort(io.signal?.reason)
			io.signal?.addEventListener('abort', forwardAbort, { once: true })
			const onStdoutError = () => mcpController.abort(new Error('stdout closed'))
			const usesProcessStdout = io.stdin === process.stdin
			if (usesProcessStdout) process.stdout.on('error', onStdoutError)
			const origLog = console.log
			const origInfo = console.info
			const origDebug = console.debug
			const origDir = console.dir
			const toStderr = (...args: unknown[]) => {
				io.stderr(`${sanitizeMessage(format(...args))}\n`)
			}
			console.log = toStderr
			console.info = toStderr
			console.debug = toStderr
			console.dir = (item: unknown) => {
				io.stderr(`${sanitizeMessage(format(item))}\n`)
			}
			try {
				const mcpConfig =
					mcpUrl === undefined
						? await loadConfig({
								root: io.cwd,
								...(values.config === undefined ? {} : { configFile: values.config }),
								signal: mcpController.signal,
							})
						: undefined
				const backend = createBrowserMcpBackend({
					...(mcpUrl !== undefined ? { url: mcpUrl } : {}),
					...(mcpConfig !== undefined ? { config: mcpConfig } : {}),
					...(values.config !== undefined ? { configFile: values.config } : {}),
					...(values.baseline !== undefined ? { baseline: values.baseline } : {}),
					...(values.chrome !== undefined ? { chrome: values.chrome } : {}),
					signal: mcpController.signal,
					log: message => io.stderr(`glimpse: ${sanitizeMessage(message)}\n`),
				})
				const output = new Writable({
					write(chunk, _encoding, callback) {
						try {
							io.stdout(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
							callback()
						} catch (error) {
							mcpController.abort(error)
							callback(error instanceof Error ? error : new Error(String(error)))
						}
					},
				})
				output.on('error', onStdoutError)
				await serveMcpStdio({
					backend,
					input: io.stdin ?? process.stdin,
					output,
					signal: mcpController.signal,
					log: message => io.stderr(`glimpse: ${sanitizeMessage(message)}\n`),
				})
				return 0
			} finally {
				console.log = origLog
				console.info = origInfo
				console.debug = origDebug
				console.dir = origDir
				io.signal?.removeEventListener('abort', forwardAbort)
				if (usesProcessStdout) process.stdout.off('error', onStdoutError)
			}
		}
		if (command === 'skill') {
			throwIfAborted(io.signal)
			if (values.list) {
				if (extra.length) return usageError('--list cannot be combined with a skill name')
				const lines = []
				for (const { name, file } of BUNDLED_SKILLS) {
					const raw = await readFile(file, { encoding: 'utf8', signal: io.signal })
					const { frontmatter } = parseMarkdown(raw, { glimpseFences: false })
					const { description } = parseSkill(frontmatter, name)
					lines.push(`${name}  ${description.replace(/\s+/g, ' ')}`)
				}
				io.stdout(lines.join('\n') + '\n')
				return 0
			}
			const [name = 'glimpse'] = extra
			const id = name === 'migrate-storybook' ? 'glimpse-migrate-storybook' : name
			const skill = BUNDLED_SKILLS.find(entry => entry.name === id)
			if (!skill) return usageError(`Unknown skill "${name}"`)
			io.stdout(await readFile(skill.file, { encoding: 'utf8', signal: io.signal }))
			return 0
		}
		if (command === 'init') {
			const result = await init({
				root: io.cwd,
				force: values.force === true,
				...(io.signal ? { signal: io.signal } : {}),
			})
			const language = result.typescript ? 'typescript' : 'javascript'
			const verb = values.force === true ? 'wrote' : 'created'
			const written = result.files.map(file => `  ${verb} ${file}`).join('\n')
			io.stdout(
				`glimpse: initialized starter (${result.framework}, ${language})\n${written}\n\n` +
					'Next steps:\n' +
					'  npx glimpse dev       Start the live workbench\n' +
					'  npx glimpse build     Build the static site and manifest\n' +
					'  npx glimpse audit     Run axe-core accessibility checks\n',
			)
			if (result.needsReactTypes)
				io.stdout(
					'\nInstall @types/react (e.g. npm i -D @types/react) for strict TypeScript checking of TSX examples.\n',
				)
			return 0
		}
		for (const key of ['baseline', 'baseline-audit'] as const) {
			const target = values[key]
			if (target !== undefined) {
				const root = realpathSync(io.cwd)
				await resolveInside(root, root, target, '--' + key)
			}
		}
		if (values.chrome !== undefined) await findChrome(values.chrome)
		const config = await loadConfig({
			root: io.cwd,
			...(values.config === undefined ? {} : { configFile: values.config }),
			...(values.outDir === undefined ? {} : { outDir: values.outDir }),
			...(command !== 'build' || values.base === undefined ? {} : { basePath: values.base }),
			...(io.signal ? { signal: io.signal } : {}),
		})
		if (command === 'build') {
			const { stats, outDir } = await build(config, io.signal ? { signal: io.signal } : {})
			io.stdout(
				`glimpse: built ${stats.examples} examples (${stats.liveVariants}/${stats.variants} live variants) from ${stats.docs} docs${stats.skills > 0 ? ` (${stats.skills} skills)` : ''} ` +
					`in ${stats.durationMs}ms — ${stats.chunks} chunks, ${stats.bundled} bundled, ${stats.cached} cached → ${path.relative(io.cwd, outDir)}\n`,
			)
			return 0
		}
		if (command === 'snapshot' || command === 'diff') {
			const options = {
				...(values.baseline === undefined ? {} : { baseline: values.baseline }),
				...(values['baseline-audit'] === undefined
					? {}
					: { baselineAudit: values['baseline-audit'] }),
				...(values.audit ? { audit: true } : {}),
				...(values.chrome === undefined ? {} : { chrome: values.chrome }),
				...(concurrency === undefined ? {} : { concurrency }),
				...(io.signal ? { signal: io.signal } : {}),
				skipBuild: values['no-build'] === true,
				log: (message: string) => io.stderr(`glimpse: ${sanitizeMessage(message)}\n`),
			}
			if (command === 'snapshot') {
				const result = await snapshot(config, options)
				if (!result.published)
					throw new GlimpseError('Snapshot contains failed captures. Baseline was not updated.')
				io.stdout(
					`glimpse: snapshot of ${result.entries} entries in ${result.durationMs}ms — ${result.captured} captured, ${result.skipped} reused, ${result.removed} removed → ${path.relative(io.cwd, result.file)}\n`,
				)
				if (result.audit) {
					const { entries, violations, incomplete, passes, errors, byImpact } =
						result.audit.report.summary
					io.stdout(
						`glimpse: audited ${entries} entries (${result.audit.audited} audited, ${result.audit.reused} reused) — ${violations} violations ` +
							`(${byImpact.critical} critical, ${byImpact.serious} serious, ${byImpact.moderate} moderate, ${byImpact.minor} minor), ` +
							`${incomplete} review, ${passes} passed${errors > 0 ? `, ${errors} errors` : ''} → ${path.relative(io.cwd, result.audit.file)}\n`,
					)
				}
				return 0
			}
			const result = await diff(config, {
				...options,
				...(values.base === undefined ? {} : { base: values.base }),
				...(threshold === undefined ? {} : { threshold }),
				...(values.head === undefined ? {} : { head: values.head }),
			})
			const { changed, added, removed, unchanged } = result.counts
			if (diffFormat === 'json') {
				io.stdout(formatDiffReport(result.report))
			} else if (diffFormat === 'markdown') {
				io.stdout(formatDiffMarkdown(result.report))
			} else {
				io.stdout(
					`glimpse: diff ${sanitizeMessage(result.report.base)} → ${sanitizeMessage(result.report.head)} in ${result.durationMs}ms — ${changed} changed, ${added} added, ${removed} removed, ${unchanged} unchanged (${result.captured} captured, ${result.skipped} skipped) → ${path.relative(io.cwd, result.file)}\n`,
				)
				if (result.audit) {
					const { entries, violations, incomplete, passes, errors, byImpact } =
						result.audit.report.summary
					io.stdout(
						`glimpse: audited ${entries} entries (${result.audit.audited} audited, ${result.audit.reused} reused) — ${violations} violations ` +
							`(${byImpact.critical} critical, ${byImpact.serious} serious, ${byImpact.moderate} moderate, ${byImpact.minor} minor), ` +
							`${incomplete} review, ${passes} passed${errors > 0 ? `, ${errors} errors` : ''} → ${path.relative(io.cwd, result.audit.file)}\n`,
					)
				}
			}
			const failures = result.report.entries.filter(e => e.failed).length
			if (failures) io.stderr(`glimpse: capture failed for ${failures} entries\n`)
			const diffFailed = Boolean(
				values['fail-on-diff'] && (failures || changed + added + removed > 0),
			)
			const auditFailed = Boolean(
				failOn &&
				result.audit &&
				(result.audit.report.summary.errors > 0 ||
					auditExceedsThreshold(result.audit.report.summary, failOn)),
			)
			return diffFailed || auditFailed ? 1 : 0
		}
		if (command === 'audit') {
			const result = await audit(config, {
				...(values.baseline === undefined ? {} : { baseline: values.baseline }),
				...(values['baseline-audit'] === undefined
					? {}
					: { baselineAudit: values['baseline-audit'] }),
				...(values.chrome === undefined ? {} : { chrome: values.chrome }),
				...(concurrency === undefined ? {} : { concurrency }),
				...(auditFormat === undefined ? {} : { format: auditFormat }),
				...(io.signal ? { signal: io.signal } : {}),
				skipBuild: values['no-build'] === true,
				log: (message: string) => io.stderr(`glimpse: ${sanitizeMessage(message)}\n`),
			})
			const { entries, violations, incomplete, passes, errors, byImpact } = result.report.summary
			if (auditFormat === 'json') {
				io.stdout(`${JSON.stringify(result.report, null, '\t')}\n`)
			} else if (auditFormat === 'markdown') {
				io.stdout(formatAuditMarkdown(result.report))
			} else if (auditFormat === 'sarif') {
				io.stdout(`${JSON.stringify(formatAuditSarif(result.report), null, '\t')}\n`)
			} else {
				io.stdout(
					`glimpse: audited ${entries} entries in ${result.durationMs}ms (${result.audited} audited, ${result.reused} reused) — ${violations} violations ` +
						`(${byImpact.critical} critical, ${byImpact.serious} serious, ${byImpact.moderate} moderate, ${byImpact.minor} minor), ` +
						`${incomplete} review, ${passes} passed${errors > 0 ? `, ${errors} errors` : ''} → ${path.relative(io.cwd, result.file)}\n`,
				)
			}
			if (failOn && (errors > 0 || auditExceedsThreshold(result.report.summary, failOn))) return 1
			return 0
		}
		const server = await startDevServer({
			config,
			...(values.config === undefined ? {} : { configFile: values.config }),
			...(values.baseline === undefined ? {} : { baseline: values.baseline }),
			port,
			...(values.host === undefined ? {} : { host: values.host }),
			...(io.signal ? { signal: io.signal } : {}),
			log: message => io.stdout(`glimpse: ${message}\n`),
		})
		io.stdout(`glimpse: dev server at ${server.url}\n`)
		await new Promise<void>(resolve => {
			if (!io.signal || io.signal.aborted) resolve()
			else io.signal.addEventListener('abort', () => resolve(), { once: true })
		})
		await server.close()
		return 0
	} catch (error) {
		if (io.signal?.aborted) return 130
		const message = error instanceof Error ? error.message : String(error)
		io.stderr(
			`glimpse: ${sanitizeMessage(error instanceof GlimpseError ? message : (error instanceof Error && error.stack) || message)}\n`,
		)
		return 1
	}
}

function isMain(): boolean {
	const entry = process.argv[1]
	if (!entry) return false
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
	} catch {
		return false
	}
}

if (isMain()) {
	const controller = new AbortController()
	let signals = 0
	const onSignal = () => {
		if (++signals > 1) process.exit(130)
		controller.abort()
	}
	process.on('SIGINT', onSignal)
	process.on('SIGTERM', onSignal)
	try {
		process.exitCode = await runCli(process.argv.slice(2), {
			cwd: process.cwd(),
			stdout: text => process.stdout.write(text),
			stderr: text => process.stderr.write(text),
			stdin: process.stdin,
			signal: controller.signal,
		})
	} finally {
		process.off('SIGINT', onSignal)
		process.off('SIGTERM', onSignal)
	}
}
