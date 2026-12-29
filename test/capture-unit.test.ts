import { readdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	BehaviorLog,
	type CapturePage,
	collectAccessibilityTree,
	formatAxLines,
	normalizeAxTree,
	runAuditOnPage,
	settlePage,
	storeImage,
	validateStepTimeout,
} from '../src/capture.js'
import { sha256 } from '../src/cache.js'
import { CdpError } from '../src/cdp.js'
import { createProject } from './helpers.js'

afterEach(() => {
	vi.useRealTimers()
})

const rawNode = (
	nodeId: string,
	role: string,
	name: string,
	childIds: string[] = [],
	properties: { name: string; value: { value: unknown } }[] = [],
	nameSource: 'contents' | 'attribute' = 'contents',
	backendDOMNodeId?: number,
) => ({
	nodeId,
	ignored: false,
	role: { value: role },
	name: {
		value: name,
		sources:
			name === ''
				? []
				: nameSource === 'attribute'
					? [
							{ type: 'attribute', attribute: 'aria-label', value: { value: name } },
							{ type: 'contents', value: { value: '' }, superseded: true },
						]
					: [{ type: 'contents', value: { value: name } }],
	},
	childIds,
	properties,
	...(backendDOMNodeId === undefined ? {} : { backendDOMNodeId }),
})

function duplicateButtonTree(focusedIndex: 1 | 2): string[] {
	return formatAxLines(
		normalizeAxTree([
			rawNode('root', 'RootWebArea', '', ['b1', 'b2']),
			rawNode(
				'b1',
				'button',
				'Delete',
				['t1'],
				[
					{ name: 'focusable', value: { value: true } },
					...(focusedIndex === 1 ? [{ name: 'focused', value: { value: true } }] : []),
				],
			),
			rawNode('t1', 'StaticText', 'Delete'),
			rawNode(
				'b2',
				'button',
				'Delete',
				['t2'],
				[
					{ name: 'focusable', value: { value: true } },
					...(focusedIndex === 2 ? [{ name: 'focused', value: { value: true } }] : []),
				],
			),
			rawNode('t2', 'StaticText', 'Delete'),
		]),
	)
}

function readMessage(value: unknown): string {
	return typeof value === 'object' && value !== null && 'message' in value
		? String(value.message)
		: ''
}

function stalledPage(
	nodes: unknown[],
	protocolErrorId?: number,
): {
	page: CapturePage
	boxCalls: number[]
	timeouts: number[]
} {
	const boxCalls: number[] = []
	const timeouts: number[] = []
	const page: CapturePage = {
		frameId: 'frame-1',
		call(method, params = {}, timeoutMs = 1_000) {
			timeouts.push(timeoutMs)
			if (method === 'Accessibility.getFullAXTree') return Promise.resolve({ nodes })
			if (method === 'DOM.getBoxModel') {
				const id = Number(params['backendNodeId'])
				boxCalls.push(id)
				if (id === protocolErrorId) {
					return Promise.reject(
						new CdpError('DOM.getBoxModel: Could not compute box model.', 'protocol'),
					)
				}
				return new Promise((_resolve, reject) => {
					setTimeout(
						() => reject(new CdpError(`${method} timed out after ${timeoutMs}ms`, 'timeout')),
						timeoutMs,
					)
				})
			}
			return Promise.resolve({})
		},
		evaluate(_fn, _args, timeoutMs) {
			timeouts.push(timeoutMs)
			return new Promise((_resolve, reject) => {
				setTimeout(
					() => reject(new CdpError(`Runtime.evaluate timed out after ${timeoutMs}ms`, 'timeout')),
					timeoutMs,
				)
			})
		},
		close: () => Promise.resolve(),
	}
	return { page, boxCalls, timeouts }
}

const buttonWithVisible = (visible: string, source: 'attribute' | 'contents') =>
	formatAxLines(
		normalizeAxTree([
			rawNode('root', 'RootWebArea', '', ['btn']),
			rawNode('btn', 'button', 'Save latest version', ['txt'], [], source),
			rawNode('txt', 'StaticText', visible),
		]),
	)

function auditResultPage(report: Record<string, unknown>): CapturePage {
	return {
		frameId: 'frame-1',
		call: () => Promise.resolve({}),
		evaluate: () =>
			Promise.resolve({
				timedOut: false,
				messages: [{ type: 'glimpse:audit-result', requestId: 'a1', report }],
			}),
		close: () => Promise.resolve(),
	}
}

describe('accessibility tree normalization and behavior log', () => {
	it('preserves paragraph StaticText inside named regions while suppressing leaf name duplicates', () => {
		const tree = normalizeAxTree([
			rawNode('root', 'RootWebArea', '', ['region', 'btn', 'heading']),
			rawNode('region', 'region', 'Details', ['para']),
			rawNode('para', 'paragraph', '', ['para-text']),
			rawNode('para-text', 'StaticText', 'Body copy inside region'),
			rawNode(
				'btn',
				'button',
				'Save',
				['btn-text'],
				[{ name: 'focusable', value: { value: true } }],
			),
			rawNode('btn-text', 'StaticText', 'Save'),
			rawNode(
				'heading',
				'heading',
				'Overview',
				['h-text'],
				[{ name: 'level', value: { value: 2 } }],
			),
			rawNode('h-text', 'StaticText', 'Overview'),
		])
		expect(formatAxLines(tree)).toEqual([
			'region "Details"',
			'  paragraph',
			'    StaticText "Body copy inside region"',
			'button "Save" focusable',
			'heading "Overview" level=2',
			'focus: none',
		])
	})

	it('distinguishes focus between identically named controls by tree position', () => {
		const first = duplicateButtonTree(1)
		const second = duplicateButtonTree(2)
		expect(first.at(-1)).toBe('focus: #1 button "Delete" focusable')
		expect(second.at(-1)).toBe('focus: #2 button "Delete" focusable')
		expect(first).not.toEqual(second)
	})

	it('strips origin and enforces the behavior text budget incrementally', () => {
		const log = new BehaviorLog('http://127.0.0.1:4321', 40)
		log.push('from http://127.0.0.1:4321/a')
		log.push('second line with lots of extra characters')
		const before = log.hash
		const prior = log.capture()
		log.pushAll(['third line never added', 'focus: dialog'])
		expect(log.hash).not.toBe(before)
		expect(log.capture().text).toEqual(prior.text)
		expect(log.capture().hash).not.toEqual(prior.hash)
		const long = new BehaviorLog('', 128)
		long.push('a'.repeat(200))
		const first = long.capture()
		long.push('focus: 2')
		expect(long.capture().text).toContain(long.hash)
		expect(long.capture().text.length).toBe(128)
		expect(long.capture().hash).not.toEqual(first.hash)
		expect(log.hash).toBe(
			sha256(
				'from /a\nsecond line with lots of extra characters\nthird line never added\nfocus: dialog\n',
			),
		)
		const text = log.toString()
		expect(text).not.toContain('127.0.0.1:4321')
		expect(text.length).toBeLessThanOrEqual(40)
		expect(text.endsWith('… truncated\n')).toBe(true)
	})

	it('keeps live region urgency on unnamed generic nodes', () => {
		const lines = formatAxLines(
			normalizeAxTree([
				rawNode('1', 'generic', '', ['2'], [{ name: 'live', value: { value: 'polite' } }]),
				rawNode('2', 'status', '', [], [{ name: 'live', value: { value: 'assertive' } }]),
			]),
		)
		expect(lines).toEqual(['generic live=polite', '  status live=assertive', 'focus: none'])
	})

	it('preserves visible StaticText when aria-label overrides or text is only a substring of the parent name', () => {
		const attrSave = buttonWithVisible('Save', 'attribute')
		const attrVersion = buttonWithVisible('version', 'attribute')
		expect(attrSave).toEqual(['button "Save latest version"', '  StaticText "Save"', 'focus: none'])
		expect(attrVersion).toEqual([
			'button "Save latest version"',
			'  StaticText "version"',
			'focus: none',
		])
		expect(attrSave).not.toEqual(attrVersion)

		expect(buttonWithVisible('Save', 'contents')).toEqual([
			'button "Save latest version"',
			'  StaticText "Save"',
			'focus: none',
		])
		expect(buttonWithVisible('Save latest version', 'contents')).toEqual([
			'button "Save latest version"',
			'focus: none',
		])
	})

	it('enforces a single shared deadline across stalled box queries and settle calls', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		const nodes = [
			rawNode(
				'root',
				'RootWebArea',
				'',
				Array.from({ length: 20 }, (_, i) => `b${i}`),
			),
			...Array.from({ length: 20 }, (_, i) =>
				rawNode(`b${i}`, 'button', `Button ${i}`, [], [], 'contents', i + 1),
			),
		]
		const { page, timeouts } = stalledPage(nodes, 1)
		const deadline = Date.now() + 500
		const collectError = collectAccessibilityTree(page, deadline).then(
			() => null,
			(e: unknown) => e,
		)
		await vi.advanceTimersByTimeAsync(500)
		const err = await collectError
		expect(err).toBeInstanceOf(Error)
		expect(readMessage(err)).toMatch(/timed out after 500ms/)
		expect(timeouts.every(t => t <= 500)).toBe(true)

		const { page: settleTarget } = stalledPage([])
		const settleDeadline = Date.now() + 300
		const settleError = settlePage(settleTarget, settleDeadline).then(
			() => null,
			(e: unknown) => e,
		)
		await vi.advanceTimersByTimeAsync(300)
		const sErr = await settleError
		expect(sErr).toBeInstanceOf(Error)
		expect(readMessage(sErr)).toMatch(/timed out after 300ms/)
	})

	it('refuses to store snapshot images through a symlinked baseline ancestor', async () => {
		const root = await createProject({ 'nested/baseline/.keep': '' })
		const outside = await createProject({})
		const nested = path.join(root, 'nested')
		const baselineDir = path.join(nested, 'baseline')
		const webp = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 \x00\x00\x00\x00', 'latin1')

		await rm(nested, { recursive: true, force: true })
		await symlink(outside, nested)

		await expect(storeImage(baselineDir, webp)).rejects.toThrow(/symlink|directory|outside/i)
		expect(await readdir(outside)).toEqual([])
	})

	it('propagates runner errors and unavailable audit reports from runAuditOnPage', async () => {
		const failed = await runAuditOnPage(
			auditResultPage({
				available: true,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: 'axe failed',
			}),
			'a1',
			Date.now() + 5_000,
		)
		expect(failed.error).toBe('axe failed')
		expect(failed.report?.error).toBe('axe failed')

		const unavailable = await runAuditOnPage(
			auditResultPage({
				available: false,
				violations: [],
				incomplete: [],
				passes: 0,
				truncated: false,
				error: null,
			}),
			'a1',
			Date.now() + 5_000,
		)
		expect(unavailable.error).toBe('Accessibility audit is unavailable')
		expect(unavailable.report?.available).toBe(false)
	})
})

describe('validateStepTimeout', () => {
	it('accepts undefined and integers within 50..15000 and rejects invalid values', () => {
		expect(validateStepTimeout(undefined)).toBeUndefined()
		expect(validateStepTimeout(50)).toBe(50)
		expect(validateStepTimeout(15_000)).toBe(15_000)
		for (const bad of [0, 49, 15_001, 1500.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => validateStepTimeout(bad)).toThrow(/Invalid stepTimeoutMs/)
		}
	})
})
