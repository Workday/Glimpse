import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
const pkg: unknown = JSON.parse(readFileSync(pkgFile, 'utf8'))

export const GLIMPSE_VERSION =
	typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string'
		? pkg.version
		: '0.0.0'
