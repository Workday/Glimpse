import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { normalizeModuleId } from '../src/cache.js'
import {
	assertSafeArg,
	isWithin,
	openRegularFileInside,
	readFileInside,
	readRegularFile,
	readRegularFileInside,
	resolveInside,
	writeFileAtomicInside,
} from '../src/paths.js'
import { createProject } from './helpers.js'

const run = promisify(execFile)

describe('path containment', () => {
	it('rejects flag-like and NUL-bearing arguments', () => {
		expect(() => assertSafeArg('--outDir', 'outDir')).toThrow(/Invalid outDir/)
		expect(() => assertSafeArg('-rf', 'outDir')).toThrow(/Invalid outDir/)
		expect(() => assertSafeArg('a\0b', 'outDir')).toThrow(/Invalid outDir/)
		expect(() => assertSafeArg('', 'outDir')).toThrow(/Invalid outDir/)
		expect(() => assertSafeArg('site', 'outDir')).not.toThrow()
	})

	it('treats sibling names that merely start with ".." as inside', () => {
		expect(isWithin('/repo', '/repo/..cache/x')).toBe(true)
		expect(isWithin('/repo', '/repo/../other')).toBe(false)
		expect(isWithin('/repo', '/repo')).toBe(true)
	})

	it('allows ".." that stays inside the root and rejects escapes', async () => {
		const root = await createProject({ 'docs/a.md': '', 'examples/Basic.tsx': '' })
		await expect(
			resolveInside(root, path.join(root, 'docs'), '../examples/Basic', 'src'),
		).resolves.toBe(path.join(root, 'examples/Basic'))
		await expect(resolveInside(root, root, '../outside', 'src')).rejects.toThrow(
			/escapes the project root/,
		)
		await expect(resolveInside(root, root, '/etc/passwd', 'src')).rejects.toThrow(
			/escapes the project root/,
		)
	})

	it('rejects symlinks that resolve outside the root', async () => {
		const root = await createProject({ 'inside/file.txt': 'ok' })
		const outside = await createProject({ 'secret.txt': 'nope' })
		await symlink(outside, path.join(root, 'link'))
		await expect(resolveInside(root, root, 'link/secret.txt', 'src')).rejects.toThrow(
			/resolves outside/,
		)
		await expect(readFileInside(root, path.join(root, 'link/secret.txt'))).rejects.toThrow(
			/outside the project/,
		)
		await expect(
			readRegularFileInside(root, path.join(root, 'link/secret.txt')),
		).resolves.toBeNull()
	})

	it('reads only regular files within the size limit', async () => {
		const root = await createProject({ 'small.txt': 'hello', 'big.txt': 'x'.repeat(64) })
		await mkdir(path.join(root, 'dir'))
		await expect(readFileInside(root, path.join(root, 'small.txt'))).resolves.toBe('hello')
		await expect(readFileInside(root, path.join(root, 'big.txt'), 16)).rejects.toThrow(/too large/)
		await expect(readFileInside(root, path.join(root, 'dir'))).rejects.toThrow(/Not a file/)
		await writeFile(path.join(root, 'small.txt'), 'changed')
		await expect(readFileInside(root, path.join(root, 'small.txt'))).resolves.toBe('changed')
	})

	it.skipIf(process.platform === 'win32')(
		'rejects FIFOs immediately without blocking',
		async () => {
			const root = await createProject({ 'real/file.txt': 'ok' })
			const fifo = path.join(root, 'pipe.txt')
			await run('mkfifo', [fifo])
			await expect(readRegularFile(fifo)).resolves.toBeNull()
			await expect(readRegularFileInside(root, fifo)).resolves.toBeNull()
			await expect(openRegularFileInside(root, fifo)).resolves.toBeNull()
			await expect(readFileInside(root, fifo)).rejects.toThrow(/Not a file/)
			await expect(readRegularFileInside(root, path.join(root, 'real/file.txt'))).resolves.toEqual(
				Buffer.from('ok'),
			)
		},
	)

	it('aborts atomic writes before rename, cleans up temp files, and supports long filenames', async () => {
		const root = await createProject({})
		const target = path.join(root, 'out.json')
		const controller = new AbortController()
		function* chunks(): Generator<string> {
			yield '{"a":'
			controller.abort(new Error('cancelled mid-write'))
			yield '1}\n'
		}
		await expect(
			writeFileAtomicInside(root, target, chunks(), { signal: controller.signal }),
		).rejects.toThrow('cancelled mid-write')
		await expect(readFile(target)).rejects.toThrow('ENOENT')
		expect(await readdir(root)).toEqual([])

		const longName = `${'a'.repeat(235)}.js`
		const longTarget = path.join(root, longName)
		await writeFileAtomicInside(root, longTarget, 'export const ok = true\n')
		expect(await readFile(longTarget, 'utf8')).toBe('export const ok = true\n')
	})

	it('refuses atomic writes when the root ancestor or target ancestor is symlinked outside', async () => {
		const parent = await createProject({ 'project/out/.keep': '' })
		const outside = await createProject({ 'project/out/.keep': '', 'root/.keep': '' })
		const projectDir = path.join(parent, 'project')
		const outDir = path.join(projectDir, 'out')

		await rm(outDir, { recursive: true, force: true })
		await symlink(path.join(outside, 'project/out'), outDir)
		await expect(
			writeFileAtomicInside(projectDir, path.join(outDir, 'report.json'), '{"ok":true}\n'),
		).rejects.toThrow(/outside/)
		await expect(readFile(path.join(outside, 'project/out/report.json'))).rejects.toThrow('ENOENT')

		const rootParent = await createProject({ 'wrap/root/.keep': '' })
		const wrapDir = path.join(rootParent, 'wrap')
		const rootDir = path.join(wrapDir, 'root')
		await rm(wrapDir, { recursive: true, force: true })
		await symlink(outside, wrapDir)
		await expect(
			writeFileAtomicInside(rootDir, path.join(rootDir, 'report.json'), '{"ok":true}\n'),
		).rejects.toThrow(/not a real directory/)
		await expect(readFile(path.join(outside, 'root/report.json'))).rejects.toThrow('ENOENT')
	})

	it('normalizes Glimpse internal modules to glimpse:* even when installed under node_modules', () => {
		const root = '/repo/app'
		const workspaceOwn = '/repo/packages/glimpse/dist'
		const installedOwn = '/repo/app/node_modules/@workday/glimpse/dist'

		expect(
			normalizeModuleId('/repo/packages/glimpse/dist/runtime/main.js', root, workspaceOwn),
		).toBe('glimpse:runtime/main.js')
		expect(
			normalizeModuleId(
				'/repo/app/node_modules/@workday/glimpse/dist/runtime/main.js',
				root,
				installedOwn,
			),
		).toBe('glimpse:runtime/main.js')
		expect(
			normalizeModuleId(
				'/repo/app/node_modules/@workday/glimpse/dist/renderers/react.js',
				root,
				installedOwn,
			),
		).toBe('glimpse:renderers/react.js')
		expect(normalizeModuleId('/repo/app/node_modules/react/index.js', root, installedOwn)).toBe(
			'node_modules/react/index.js',
		)
		expect(normalizeModuleId('/repo/app/src/Button.tsx', root, installedOwn)).toBe('src/Button.tsx')
	})
})
