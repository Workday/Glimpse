import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll } from 'vitest'

const TMP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp')
const createdDirs: string[] = []

afterAll(() =>
	Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))),
)

export async function createProject(files: Record<string, string>): Promise<string> {
	await mkdir(TMP_ROOT, { recursive: true })
	const root = await realpath(await mkdtemp(path.join(TMP_ROOT, 'project-')))
	createdDirs.push(root)
	await writeProject(root, files)
	return root
}

export async function writeProject(root: string, files: Record<string, string>): Promise<void> {
	for (const [rel, content] of Object.entries(files)) {
		const file = path.join(root, rel)
		await mkdir(path.dirname(file), { recursive: true })
		await writeFile(file, content)
	}
}
