#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'

const run = promisify(execFile)
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'))

const toPosix = p => p.replaceAll('\\', '/')

// tsc emits private helpers alongside public exports. Follow the declaration references
// from the package entry points so consumers don't need the server's Node globals.
async function emitPublicTypes() {
	const distDir = path.join(pkgDir, 'dist')
	const distPrefix = `${toPosix(distDir)}/`
	const roots = Object.values(pkg.exports)
		.filter(entry => entry.types)
		.map(entry => path.join(pkgDir, entry.types))
	const program = ts.createProgram(roots, { module: ts.ModuleKind.NodeNext, types: [] })
	const checker = program.getTypeChecker()
	const used = new Set()
	const files = new Set()

	function include(symbol) {
		if (!symbol) return
		for (const decl of symbol.declarations ?? []) {
			const file = decl.getSourceFile()
			if (!toPosix(file.fileName).startsWith(distPrefix)) continue
			const statement = ts.findAncestor(decl, ts.isStatement)
			if (!statement) continue
			const binding = ts.isImportSpecifier(decl) || ts.isExportSpecifier(decl) ? decl : statement
			if (used.has(binding)) continue
			used.add(binding)
			used.add(statement)
			files.add(file)
			if (symbol.flags & ts.SymbolFlags.Alias) {
				include(checker.getImmediateAliasedSymbol(symbol))
			} else {
				ts.forEachChild(statement, visit)
			}
		}
	}

	function visit(node) {
		if (ts.isIdentifier(node)) include(checker.getSymbolAtLocation(node))
		else ts.forEachChild(node, visit)
	}

	for (const entry of roots) {
		const mod = checker.getSymbolAtLocation(program.getSourceFile(toPosix(entry)))
		for (const symbol of checker.getExportsOfModule(mod)) include(symbol)
	}
	const printer = ts.createPrinter()
	for (const name of await walk(distDir)) {
		if (!name.endsWith('.d.ts')) continue
		const file = program.getSourceFile(toPosix(name))
		if (!files.has(file)) {
			await rm(name)
			continue
		}
		const result = ts.transform(file, [
			context => {
				function prune(node) {
					if (node.parent === file || ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
						if (!used.has(node)) return undefined
					}
					return ts.visitEachChild(node, prune, context)
				}
				return prune
			},
		])
		await writeFile(file.fileName, printer.printFile(result.transformed[0]))
		result.dispose()
	}
}

if (process.argv.includes('--public-types')) {
	await emitPublicTypes()
	process.exit(0)
}

const failures = []
const fail = message => failures.push(message)

const exists = async rel => {
	try {
		await access(path.join(pkgDir, rel))
		return true
	} catch {
		return false
	}
}

async function walk(dir) {
	const out = []
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) out.push(...(await walk(full)))
		else out.push(full)
	}
	return out
}

function exportTargets(value) {
	if (typeof value === 'string') return [value]
	if (value && typeof value === 'object') return Object.values(value).flatMap(exportTargets)
	return []
}

const DOC_FILES = [
	'ARCHITECTURE.md',
	'CHANGELOG.md',
	'LICENSE',
	'THIRD-PARTY-LICENSES',
	'assets/banner.svg',
	'assets/glimpse.svg',
]
const expectedFiles = ['dist', 'skills', ...DOC_FILES]
if (JSON.stringify(pkg.files) !== JSON.stringify(expectedFiles))
	fail(`package.json "files" must be ${JSON.stringify(expectedFiles)}`)
for (const target of [...exportTargets(pkg.exports), pkg.main, pkg.types]) {
	if (target !== './package.json' && !target.startsWith('./dist/'))
		fail(`target outside dist: ${target}`)
	if (!(await exists(target))) fail(`missing target: ${target}`)
}

for (const [name, rel] of Object.entries(pkg.bin ?? {})) {
	// npm publish warns that "./" bin paths are invalid and rewrites them.
	if (rel.startsWith('./')) fail(`bin "${name}" must not start with "./": ${rel}`)
	if (!(await exists(rel))) {
		fail(`bin "${name}" missing: ${rel}`)
		continue
	}
	const file = path.join(pkgDir, rel)
	const firstLine = (await readFile(file, 'utf8')).split('\n', 1)[0]
	if (firstLine !== '#!/usr/bin/env node') fail(`bin "${name}" lacks "#!/usr/bin/env node" shebang`)
	if (process.platform !== 'win32' && ((await stat(file)).mode & 0o111) === 0)
		fail(`bin "${name}" is not executable`)
}

const specifiers = /\b(?:from\s*|import\s*\(\s*|import\s*)(['"`])(\.{1,2}\/[^'"`]+)\1/g
const distFiles = await walk(path.join(pkgDir, 'dist'))
for (const file of distFiles) {
	const rel = path.relative(pkgDir, file)
	const isDts = file.endsWith('.d.ts')
	if (!isDts && !file.endsWith('.js')) continue
	const code = await readFile(file, 'utf8')
	for (const [, , spec] of code.matchAll(specifiers)) {
		if (isDts && /\.(?:c|m)?tsx?$/.test(spec) && !spec.endsWith('.d.ts')) {
			fail(`${rel} references a .ts source: ${spec}`)
		}
		if (!isDts) {
			try {
				await access(path.resolve(path.dirname(file), spec))
			} catch {
				fail(`${rel} imports missing file: ${spec}`)
			}
		}
	}
}

const SHELL_ASSETS = [
	'dist/shell/shell.js',
	'dist/shell/shell-dev.js',
	'dist/shell/shell-playground.js',
	'dist/shell/shell.css',
	'dist/shell/LICENSE',
	'dist/shell/THIRD-PARTY-LICENSES',
]
for (const rel of [
	'dist/runtime/main.js',
	'dist/renderers/react.js',
	'dist/renderers/wc.js',
	'dist/renderers/html.js',
	...SHELL_ASSETS,
]) {
	if (!(await exists(rel))) fail(`missing runtime module: ${rel}`)
}
const shellDirEntries = (await readdir(path.join(pkgDir, 'dist/shell')).catch(() => [])).toSorted()
const shellJsFiles = shellDirEntries.filter(name => name.endsWith('.js'))
const staticShellFiles = shellDirEntries.filter(name => name !== 'shell-dev.js')
const staticShellJsFiles = shellJsFiles.filter(name => name !== 'shell-dev.js')
const SHELL_BACK_IMPORT = /\b(?:from\s*|import\s*\(\s*|import\s*)(['"`])\.\/shell\.js\1/
const DEV_ONLY_MARKERS = [
	'/__glimpse/ephemeral',
	'/__glimpse/save-source',
	'/__glimpse/accept-baseline',
	'X-Glimpse-Token',
	'glimpse_accept_baseline',
]
let staticShellBytes = 0
for (const name of shellJsFiles) {
	const rel = `dist/shell/${name}`
	const code = await readFile(path.join(pkgDir, rel), 'utf8')
	if (/\bfrom\s*["'`]@ui-sdk\//.test(code) || /\bimport\s*["'`]@ui-sdk\//.test(code))
		fail(`${rel} still imports @ui-sdk/* (it must be fully bundled)`)
	if (SHELL_BACK_IMPORT.test(code))
		fail(`${rel} imports ./shell.js (causes double-boot when shell.js is loaded with ?v=)`)
	if (name === 'shell.js' && code.length === 0) fail(`${rel} looks empty`)
	if (name === 'shell-dev.js' && code.length < 1000) fail(`${rel} looks empty`)
	if (name === 'shell-playground.js' && code.length < 1000) fail(`${rel} looks empty`)
	if (name !== 'shell-dev.js') {
		staticShellBytes += code.length
		for (const marker of DEV_ONLY_MARKERS) {
			if (code.includes(marker)) fail(`${rel} still contains dev-only code: ${marker}`)
		}
	}
}
if (staticShellBytes < 1000) fail('dist/shell static JS chunks look empty')
for (const dep of ['@ui-sdk/web', '@ui-sdk/core', 'sucrase']) {
	if (pkg.dependencies?.[dep] || pkg.peerDependencies?.[dep])
		fail(`${dep} must stay a devDependency: the shell is prebuilt`)
}

const SKILL_FILES = ['skills/glimpse/SKILL.md', 'skills/glimpse-migrate-storybook/SKILL.md']
const packArgs = ['pack', '--dry-run', '--json', '--ignore-scripts']
const { stdout: packJson } = process.env.npm_execpath
	? await run(process.execPath, [process.env.npm_execpath, ...packArgs], { cwd: pkgDir })
	: await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', packArgs, {
			cwd: pkgDir,
			shell: process.platform === 'win32',
		})
const packed = JSON.parse(packJson)[0].files.map(f => f.path)
for (const file of packed) {
	if (
		!file.startsWith('dist/') &&
		!file.startsWith('skills/') &&
		!['package.json', 'README.md', ...DOC_FILES].includes(file)
	) {
		fail(`unexpected packed file: ${file}`)
	}
}
for (const rel of [
	...SHELL_ASSETS,
	...shellDirEntries.map(name => `dist/shell/${name}`),
	...SKILL_FILES,
	...DOC_FILES,
]) {
	if (!packed.includes(rel)) fail(`not packed: ${rel}`)
}

const api = await import(pathToFileURL(path.join(pkgDir, 'dist/index.js')).href)
for (const name of [
	'defineConfig',
	'loadConfig',
	'build',
	'init',
	'detectProject',
	'startDevServer',
	'snapshot',
	'diff',
	'acceptBaseline',
	'acceptBaselines',
	'decodeSnapshot',
	'decodeDiffReport',
]) {
	if (typeof api[name] !== 'function') fail(`dist/index.js does not export ${name}()`)
}
const rendererApi = await import(
	pathToFileURL(path.join(pkgDir, 'dist/renderers/contract.js')).href
)
if (typeof rendererApi.defineRenderer !== 'function')
	fail('dist/renderers/contract.js does not export defineRenderer()')
const cli = path.join(pkgDir, pkg.bin.glimpse)
const { stdout: version } = await run(process.execPath, [cli, '--version'])
if (version.trim() !== pkg.version) fail(`glimpse --version printed ${version.trim()}`)
const { stdout: skillOut } = await run(process.execPath, [cli, 'skill'])
const skillDisk = await readFile(path.join(pkgDir, 'skills/glimpse/SKILL.md'), 'utf8')
if (skillOut !== skillDisk) fail('glimpse skill output does not match skills/glimpse/SKILL.md')

await mkdir(path.join(pkgDir, '.tmp'), { recursive: true })
const project = await mkdtemp(path.join(pkgDir, '.tmp', 'check-'))
try {
	const consumer = path.join(project, 'consumer.ts')
	await writeFile(
		consumer,
		[
			"import { defineConfig } from '@workday/glimpse'",
			"export default defineConfig({ cssTransform: (css, file) => css.replace('FILE', file) })",
			'// @ts-expect-error Importing Glimpse must not introduce Node globals.',
			'Buffer.from("")',
		].join('\n'),
	)
	const program = ts.createProgram([consumer], {
		module: ts.ModuleKind.NodeNext,
		target: ts.ScriptTarget.ES2022,
		types: [],
		strict: true,
		noEmit: true,
	})
	if (!program.getSourceFile(toPosix(path.join(pkgDir, pkg.types))))
		fail('consumer did not resolve dist/index.d.ts')
	for (const diagnostic of ts.getPreEmitDiagnostics(program))
		fail(
			ts.formatDiagnostic(diagnostic, {
				getCurrentDirectory: () => pkgDir,
				getCanonicalFileName: file => file,
				getNewLine: () => '\n',
			}),
		)
	await mkdir(path.join(project, 'examples'))
	await writeFile(
		path.join(project, 'button.glimpse.md'),
		'# Button\n\n```glimpse\nsrc: ./examples/Basic\n```\n',
	)
	await writeFile(
		path.join(project, 'examples/Basic.tsx'),
		"export default function Basic({ label = 'Hi' }) {\n\treturn <button>{label}</button>\n}\n",
	)
	await writeFile(
		path.join(project, 'examples/Basic.wc.ts'),
		"export default ({ label = 'Hi' } = {}) => `<button>${label}</button>`\n",
	)
	const { stdout } = await run(process.execPath, [cli, 'build'], { cwd: project })
	const manifest = JSON.parse(
		await readFile(path.join(project, 'glimpse-dist/glimpse-manifest.json'), 'utf8'),
	)
	const variants = manifest.examples['button--basic']?.variants ?? {}
	if (!variants.react?.live || !variants.wc?.live) fail('built CLI did not produce live variants')
	const site = path.join(project, 'glimpse-dist')
	for (const rel of [
		...staticShellFiles.map(name => `shell/${name}`),
		'glimpse-data.json',
		'glimpse-playground.json',
		'llms.txt',
		'docs/button.md',
	]) {
		if (!(await exists(path.relative(pkgDir, path.join(site, rel)))))
			fail(`built CLI did not emit ${rel}`)
	}
	if (await exists(path.relative(pkgDir, path.join(site, 'shell/shell-dev.js'))))
		fail('built CLI static output unexpectedly emitted shell/shell-dev.js')
	for (const name of staticShellJsFiles) {
		const emitted = path.join(site, 'shell', name)
		if (!(await exists(path.relative(pkgDir, emitted)))) continue
		const code = await readFile(emitted, 'utf8')
		for (const [, , spec] of code.matchAll(specifiers)) {
			if (spec === './shell-dev.js') continue
			try {
				await access(path.resolve(path.dirname(emitted), spec))
			} catch {
				fail(`built CLI static shell/${name} imports missing chunk: ${spec}`)
			}
		}
	}
	const docPage = await readFile(path.join(site, 'docs/button.html'), 'utf8')
	if (!docPage.includes('src="../shell/shell.js?v='))
		fail('built doc page does not load the prebuilt shell')
	if (!/chunks/.test(stdout)) fail(`unexpected build output: ${stdout}`)
} finally {
	await rm(project, { recursive: true, force: true })
}

if (failures.length > 0) {
	console.error(
		`check-packages: ${failures.length} problem(s)\n${failures.map(f => `  - ${f}`).join('\n')}`,
	)
	process.exit(1)
}
console.log(`check-packages: ok (${distFiles.length} dist files, ${packed.length} packed)`)
