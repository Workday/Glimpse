import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml, type YamlValue } from '../src/yaml.js'

function asRecord(value: YamlValue | undefined): Record<string, YamlValue> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Expected YAML mapping')
	}
	return value
}

function asStepList(value: YamlValue | undefined): Record<string, YamlValue>[] {
	if (!Array.isArray(value)) throw new Error('Expected steps array')
	return value.map(asRecord)
}

function runScriptOf(step: Record<string, YamlValue>): string {
	return typeof step['run'] === 'string' ? step['run'] : ''
}

describe('action.yml composite GitHub Action', () => {
	it('is valid YAML, defines composite inputs/outputs, and avoids raw inputs.* shell interpolation', async () => {
		const raw = await readFile(path.resolve(process.cwd(), 'action.yml'), 'utf8')
		const doc = asRecord(parseYaml(raw))

		expect(doc['name']).toBe('Glimpse CI')
		const inputs = asRecord(doc['inputs'])
		for (const key of [
			'working-directory',
			'glimpse-bin',
			'config',
			'out-dir',
			'baseline',
			'audit',
			'fail-on',
			'upload-sarif',
			'diff',
			'fail-on-diff',
			'step-summary',
		]) {
			expect(inputs[key]).toBeDefined()
		}

		const outputs = asRecord(doc['outputs'])
		expect(outputs['sarif-file']).toBeDefined()
		expect(outputs['diff-file']).toBeDefined()

		const runs = asRecord(doc['runs'])
		expect(runs['using']).toBe('composite')
		const stepList = asStepList(runs['steps'])
		expect(stepList.length).toBeGreaterThanOrEqual(3)

		// Security: no run: block may interpolate ${{ inputs.* }} directly into bash.
		for (const step of stepList) {
			expect(runScriptOf(step)).not.toMatch(/\$\{\{\s*inputs\./)
		}

		// Verify SARIF upload step uses github/codeql-action/upload-sarif@v4.
		const sarifStep = stepList.find(s => s['uses'] === 'github/codeql-action/upload-sarif@v4')
		expect(sarifStep).toBeDefined()
		expect(inputs['category']).toBeDefined()
	})
})
