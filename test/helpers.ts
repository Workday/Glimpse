import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll } from 'vitest'
import type { DiffReport } from '../src/diff-report.js'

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

export async function listStoredImages(dir: string): Promise<string[]> {
	const imgDir = path.join(dir, 'img')
	const buckets = await readdir(imgDir).catch(() => null)
	if (!buckets) return []
	const files: string[] = []
	for (const bucket of buckets) {
		const entries = await readdir(path.join(imgDir, bucket))
		for (const file of entries) files.push(`img/${bucket}/${file}`)
	}
	return files.toSorted()
}

export function referencedImages(report: DiffReport): string[] {
	const images = new Set<string>()
	for (const entry of report.entries) {
		if (entry.visual?.before) images.add(entry.visual.before)
		if (entry.visual?.after) images.add(entry.visual.after)
		for (const state of entry.states ?? []) {
			if (state.visual.before) images.add(state.visual.before)
			if (state.visual.after) images.add(state.visual.after)
		}
	}
	return [...images].toSorted()
}
