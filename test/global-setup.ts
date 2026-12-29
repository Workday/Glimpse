import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export default async function setup(): Promise<void> {
	const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
	if (process.env['GLIMPSE_SKIP_SHELL_BUILD'] === '1') {
		const ready = await access(path.join(pkgDir, 'dist/shell/shell.js'))
			.then(() => true)
			.catch(() => false)
		if (ready) return
	}
	await promisify(execFile)(process.execPath, [path.join(pkgDir, 'scripts/build-shell.mjs')], {
		cwd: pkgDir,
	})
}
