import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.js'
import {
	type McpBackend,
	type McpToolDefinition,
	serveMcpStdio,
	validateMcpUrl,
} from '../src/mcp.js'

function parseJsonLine(line: string): unknown {
	return JSON.parse(line) as unknown
}

function makeSerializedCallHandler(
	events: string[],
	firstGate: Promise<void>,
): McpBackend['callTool'] {
	return async name => {
		events.push(`start:${name}`)
		if (name === 'first') await firstGate
		events.push(`end:${name}`)
		if (name === 'fail_soft') return { error: 'No active example' }
		if (name === 'fail_throw') throw new Error('Chrome crashed')
		return { result: { ok: true } }
	}
}

function createStreamHarness(backend: McpBackend, signal?: AbortSignal) {
	const input = new PassThrough()
	const output = new PassThrough()
	const chunks: string[] = []
	output.on('data', (chunk: Buffer | string) => {
		chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
	})
	const done = serveMcpStdio({
		backend,
		input,
		output,
		...(signal ? { signal } : {}),
	})
	const send = (payload: unknown) => {
		input.write(`${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n`)
	}
	const close = async () => {
		input.end()
		await done
		return chunks.join('').split('\n').filter(Boolean).map(parseJsonLine)
	}
	return { input, send, close, done }
}

function makeFakeBackend(overrides: Partial<McpBackend> = {}): {
	backend: McpBackend
	listTools: ReturnType<typeof vi.fn<McpBackend['listTools']>>
	callTool: ReturnType<typeof vi.fn<McpBackend['callTool']>>
	close: ReturnType<typeof vi.fn<McpBackend['close']>>
} {
	const defaultTools: McpToolDefinition[] = [
		{
			name: 'glimpse_list_components',
			description: 'Lists components',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		{
			name: 'glimpse_inspect_element',
			description: 'Inspects an element',
			inputSchema: {
				type: 'object',
				properties: { selector: { type: 'string' } },
				required: ['selector'],
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
	]
	const listTools = vi.fn<McpBackend['listTools']>(
		overrides.listTools ?? (() => Promise.resolve(defaultTools)),
	)
	const callTool = vi.fn<McpBackend['callTool']>(
		overrides.callTool ?? ((name, args) => Promise.resolve({ result: { tool: name, args } })),
	)
	const close = vi.fn<McpBackend['close']>(overrides.close ?? (() => Promise.resolve()))
	return {
		backend: { listTools, callTool, close },
		listTools,
		callTool,
		close,
	}
}

describe('glimpse mcp stdio server', () => {
	it('handles initialize, notifications, ping, tools/list, and tools/call cleanly', async () => {
		const { backend, listTools, callTool, close } = makeFakeBackend()
		const harness = createStreamHarness(backend)

		harness.send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2025-06-18', capabilities: {} },
		})
		harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
		harness.send({ jsonrpc: '2.0', id: 2, method: 'ping' })
		harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
		harness.send({
			jsonrpc: '2.0',
			id: 4,
			method: 'tools/call',
			params: { name: 'glimpse_inspect_element', arguments: { selector: 'button.primary' } },
		})

		const responses = await harness.close()
		expect(responses).toHaveLength(4)
		expect(responses[0]).toMatchObject({
			jsonrpc: '2.0',
			id: 1,
			result: {
				protocolVersion: '2025-06-18',
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: 'glimpse' },
			},
		})
		expect(responses[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
		expect(responses[2]).toMatchObject({
			jsonrpc: '2.0',
			id: 3,
			result: {
				tools: [
					expect.objectContaining({ name: 'glimpse_list_components' }),
					expect.objectContaining({ name: 'glimpse_inspect_element' }),
				],
			},
		})
		expect(responses[3]).toEqual({
			jsonrpc: '2.0',
			id: 4,
			result: {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{ tool: 'glimpse_inspect_element', args: { selector: 'button.primary' } },
							null,
							2,
						),
					},
				],
				isError: false,
			},
		})
		expect(listTools).toHaveBeenCalledTimes(1)
		expect(callTool).toHaveBeenCalledWith('glimpse_inspect_element', { selector: 'button.primary' })
		expect(close).toHaveBeenCalledTimes(1)
	})

	it('does not touch the backend on initialize and falls back to default protocol version', async () => {
		const { backend, listTools, callTool, close } = makeFakeBackend()
		const harness = createStreamHarness(backend)

		harness.send({
			jsonrpc: '2.0',
			id: 'init-1',
			method: 'initialize',
			params: { protocolVersion: '2099-01-01' },
		})

		const responses = await harness.close()
		expect(responses).toHaveLength(1)
		expect(responses[0]).toMatchObject({
			id: 'init-1',
			result: { protocolVersion: '2025-03-26' },
		})
		expect(listTools).not.toHaveBeenCalled()
		expect(callTool).not.toHaveBeenCalled()
		expect(close).toHaveBeenCalledTimes(1)
	})

	it('serializes concurrent tools/call invocations and surfaces tool and transport errors', async () => {
		const events: string[] = []
		let releaseFirst!: () => void
		const firstGate = new Promise<void>(resolve => {
			releaseFirst = resolve
		})
		const { backend } = makeFakeBackend({
			callTool: makeSerializedCallHandler(events, firstGate),
		})
		const harness = createStreamHarness(backend)
		harness.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'first' } })
		harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fail_soft' } })
		harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fail_throw' } })
		await Promise.resolve()
		releaseFirst()

		const responses = await harness.close()
		expect(events).toEqual([
			'start:first',
			'end:first',
			'start:fail_soft',
			'end:fail_soft',
			'start:fail_throw',
			'end:fail_throw',
		])
		expect(responses[1]).toEqual({
			jsonrpc: '2.0',
			id: 2,
			result: { content: [{ type: 'text', text: 'No active example' }], isError: true },
		})
		expect(responses[2]).toEqual({
			jsonrpc: '2.0',
			id: 3,
			result: { content: [{ type: 'text', text: 'Chrome crashed' }], isError: true },
		})
	})

	it('returns standard JSON-RPC errors for invalid JSON, unknown methods, and invalid params', async () => {
		const { backend } = makeFakeBackend()
		const harness = createStreamHarness(backend)

		harness.send('{bad json')
		harness.send({ jsonrpc: '2.0', id: 10, method: 'unknown/method' })
		harness.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: '' } })
		harness.send({
			jsonrpc: '2.0',
			id: 12,
			method: 'tools/call',
			params: { name: 'glimpse_list_components', arguments: 'not-an-object' },
		})

		const responses = await harness.close()
		expect(responses[0]).toMatchObject({ id: null, error: { code: -32700 } })
		expect(responses[1]).toMatchObject({ id: 10, error: { code: -32601 } })
		expect(responses[2]).toMatchObject({ id: 11, error: { code: -32602 } })
		expect(responses[3]).toMatchObject({ id: 12, error: { code: -32602 } })
	})

	it('validates --url values and rejects unsafe schemes or credentials', () => {
		expect(validateMcpUrl('http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173/')
		expect(validateMcpUrl('https://workday.github.io/Glimpse/demo/')).toBe(
			'https://workday.github.io/Glimpse/demo/',
		)
		for (const bad of [
			'',
			'file:///etc/passwd',
			'javascript:alert(1)',
			'http://user:pass@127.0.0.1:4173',
			'not a url',
		]) {
			expect(() => validateMcpUrl(bad)).toThrow(/Invalid --url/)
		}
	})

	it('supports glimpse mcp --help and rejects invalid --url in runCli', async () => {
		let stdout = ''
		let stderr = ''
		expect(
			await runCli(['mcp', '--help'], {
				cwd: process.cwd(),
				stdout: s => {
					stdout += s
				},
				stderr: s => {
					stderr += s
				},
			}),
		).toBe(0)
		expect(stdout).toContain('Usage: glimpse mcp')
		expect(stdout).toContain('--url')

		expect(
			await runCli(['mcp', '--url', 'file:///etc/passwd'], {
				cwd: process.cwd(),
				stdout: () => {},
				stderr: s => {
					stderr += s
				},
			}),
		).toBe(2)
		expect(stderr).toContain('Invalid --url')
	})

	it('preserves multi-byte UTF-8 characters split across stdin buffer chunks', async () => {
		const { backend, callTool } = makeFakeBackend()
		const harness = createStreamHarness(backend)
		const line = Buffer.from(
			`${JSON.stringify({
				jsonrpc: '2.0',
				id: 99,
				method: 'tools/call',
				params: { name: 'glimpse_edit_example', arguments: { source: 'const s = "é日本🚀"' } },
			})}\n`,
			'utf8',
		)
		const splitIdx = line.indexOf(Buffer.from('日', 'utf8')) + 1
		harness.input.write(line.subarray(0, splitIdx))
		harness.input.write(line.subarray(splitIdx))

		const responses = await harness.close()
		expect(responses).toHaveLength(1)
		expect(callTool).toHaveBeenCalledWith('glimpse_edit_example', { source: 'const s = "é日本🚀"' })
	})
})
