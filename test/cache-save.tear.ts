import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { BuildCache } from '../src/cache.js'

type Action = { op: 'save'; worker: 'a' | 'b' }

const cache = host({
	async open() {
		const root = path.resolve(import.meta.dirname, '../.tmp')
		await mkdir(root, { recursive: true })
		const dir = await mkdtemp(path.join(root, 'cache-'))
		const a = await BuildCache.open(dir, 'build')
		const b = await BuildCache.open(dir, 'build')
		return { dir, a, b, errors: [] as string[] }
	},
	async act(app, { worker }: Action) {
		try {
			// Repeat since the filesystem can serialize a single pair of writes.
			for (let i = 0; i < 8; i++) await app[worker].save(new Map())
		} catch (error) {
			if (!(error instanceof Error && 'code' in error && 'syscall' in error)) throw error
			app.errors.push(`${String(error.syscall)}: ${String(error.code)}`)
		}
	},
	observe: ({ errors }) => [...errors],
	close: ({ dir }) => rm(dir, { recursive: true, force: true }),
})

export default test<Action, undefined, { cache: typeof cache }>({
	id: 'cache-save',
	maxSteps: 10,
	concurrency: 2,
	hosts: { cache },
	choices: () => [choice({ op: 'save', worker: 'a' }), choice({ op: 'save', worker: 'b' })],
	act(w, action) {
		w.hosts.cache.send(action)
	},
	check({ snapshots }) {
		expect(snapshots.cache, 'concurrent-cache-saves-succeed').toEqual([])
	},
})
