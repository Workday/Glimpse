#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTearBinaryPath } from '@anomaly/tear'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

function flagInt(name, fallback) {
	const index = args.indexOf(name)
	if (index === -1) return fallback
	const parsed = Number.parseInt(args[index + 1] ?? '', 10)
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`Invalid value for ${name}: ${args[index + 1] ?? ''}`)
	}
	return parsed
}

const runs = flagInt('--runs', 200)
const shards = flagInt('--shards', 4)
const osOnly = args.includes('--os-only')
const SHARDED_FILE = 'test/cache-save.tear.ts'

const tearBin = resolveTearBinaryPath()
const entries = await readdir(path.join(pkgDir, 'test'))
const allTearFiles = entries
	.filter(name => name.endsWith('.tear.ts'))
	.toSorted()
	.map(name => `test/${name}`)

function runTear(tearArgs) {
	return new Promise((resolve, reject) => {
		const child = spawn(tearBin, tearArgs, { cwd: pkgDir, stdio: 'inherit' })
		child.on('error', reject)
		child.on('exit', (code, signal) => {
			if (signal) reject(new Error(`tear exited on signal ${signal}`))
			else resolve(code ?? 1)
		})
	})
}

const tasks = []

if (allTearFiles.includes(SHARDED_FILE)) {
	const baseRuns = Math.floor(runs / shards)
	const extra = runs % shards
	for (let i = 0; i < shards; i++) {
		const shardRuns = baseRuns + (i < extra ? 1 : 0)
		if (shardRuns <= 0) continue
		tasks.push(
			runTear(['test', SHARDED_FILE, '--seed', String(i + 1), '--runs', String(shardRuns)]),
		)
	}
}

if (!osOnly) {
	const fastFiles = allTearFiles.filter(file => file !== SHARDED_FILE)
	if (fastFiles.length > 0) {
		tasks.push(runTear(['test', ...fastFiles, '--runs', String(runs)]))
	}
}

const codes = await Promise.all(tasks)
const failed = codes.find(code => code !== 0)
process.exit(failed ?? 0)
