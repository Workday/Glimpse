import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export default async function setup(): Promise<void> {
	const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
	await promisify(execFile)(process.execPath, [path.join(pkgDir, 'scripts/build-shell.mjs')], {
		cwd: pkgDir,
	})
}
