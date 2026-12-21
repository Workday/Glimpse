import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CdpClient, MAX_CDP_MESSAGE_BYTES } from '../src/cdp.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

const portOf = (address: ReturnType<ReturnType<typeof createServer>['address']>): number =>
	typeof address === 'object' && address ? address.port : 0

interface Peer {
	next(): Promise<Record<string, unknown>>
	send(message: unknown): void
	sendRaw(payload: Buffer): void
	writeRaw(bytes: Buffer): void
	nextFrame(): Promise<{ opcode: number; payload: Buffer }>
	close(): void
}

function frameText(data: Buffer): Buffer {
	if (data.length < 126) return Buffer.concat([Buffer.from([0x81, data.length]), data])
	if (data.length <= 0xffff) {
		const header = Buffer.alloc(4)
		header.writeUInt8(0x81, 0)
		header.writeUInt8(126, 1)
		header.writeUInt16BE(data.length, 2)
		return Buffer.concat([header, data])
	}
	const header = Buffer.alloc(10)
	header.writeUInt8(0x81, 0)
	header.writeUInt8(127, 1)
	header.writeBigUInt64BE(BigInt(data.length), 2)
	return Buffer.concat([header, data])
}

function peerOf(socket: Duplex): Peer {
	const inbox: Record<string, unknown>[] = []
	const waiters: ((message: Record<string, unknown>) => void)[] = []
	const frames: { opcode: number; payload: Buffer }[] = []
	const frameWaiters: ((frame: { opcode: number; payload: Buffer }) => void)[] = []
	let buffer = Buffer.alloc(0)
	socket.on('data', (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk])
		while (buffer.length >= 2) {
			const opcode = buffer.readUInt8(0) & 0x0f
			const second = buffer.readUInt8(1)
			let length = second & 0x7f
			let offset = 2
			if (length === 126) {
				if (buffer.length < 4) return
				length = buffer.readUInt16BE(2)
				offset = 4
			}
			const mask = offset
			if (second & 0x80) offset += 4
			if (buffer.length < offset + length) return
			const payload = Buffer.from(buffer.subarray(offset, offset + length))
			for (let i = 0; i < payload.length; i++)
				payload.writeUInt8(payload.readUInt8(i) ^ buffer.readUInt8(mask + (i % 4)), i)
			buffer = buffer.subarray(offset + length)
			const frameWaiter = frameWaiters.shift()
			if (frameWaiter) frameWaiter({ opcode, payload })
			else frames.push({ opcode, payload })
			if (opcode === 0x8) {
				if (!socket.writableEnded) socket.end(Buffer.from([0x88, 0x00]))
				return
			}
			if (opcode !== 0x1) continue
			const message: unknown = JSON.parse(payload.toString('utf8'))
			if (!isRecord(message)) continue
			const waiter = waiters.shift()
			if (waiter) waiter(message)
			else inbox.push(message)
		}
	})
	return {
		next: () => {
			const queued = inbox.shift()
			return queued
				? Promise.resolve(queued)
				: new Promise(resolve => {
						waiters.push(resolve)
					})
		},
		send(message) {
			socket.write(frameText(Buffer.from(JSON.stringify(message))))
		},
		sendRaw(payload) {
			socket.write(frameText(payload))
		},
		writeRaw(bytes) {
			socket.write(bytes)
		},
		nextFrame: () => {
			const queued = frames.shift()
			return queued
				? Promise.resolve(queued)
				: new Promise(resolve => {
						frameWaiters.push(resolve)
					})
		},
		close() {
			socket.end(Buffer.from([0x88, 0x00]))
		},
	}
}

async function connect(
	options?: Parameters<typeof CdpClient.connect>[1],
): Promise<{ client: CdpClient; peer: Peer }> {
	const { promise: accepted, resolve } = Promise.withResolvers<Peer>()
	const sockets = new Set<Duplex>()
	const server = createServer()
	server.on('upgrade', (req, socket) => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
		const accept = createHash('sha1')
			.update(`${String(req.headers['sec-websocket-key'])}${WS_GUID}`)
			.digest('base64')
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		)
		resolve(peerOf(socket))
	})
	await new Promise<void>(done => {
		server.listen(0, '127.0.0.1', done)
	})
	onTestFinished(() => {
		for (const socket of sockets) socket.destroy()
		server.closeAllConnections()
		return new Promise<void>(done => {
			server.close(() => done())
		})
	})
	const port = portOf(server.address())
	const client = await CdpClient.connect(`ws://127.0.0.1:${port}/devtools/browser/test`, options)
	onTestFinished(() => client.close())
	return { client, peer: await accepted }
}

afterEach(() => {
	vi.useRealTimers()
})

function fragmentBytes(payload: Buffer): Buffer {
	const frames: Buffer[] = []
	for (let i = 0; i < payload.length; i++) {
		const opcode = i === 0 ? 0x1 : 0x0
		const fin = i === payload.length - 1 ? 0x80 : 0x00
		frames.push(Buffer.from([fin | opcode, 1, payload[i] ?? 0]))
	}
	return Buffer.concat(frames)
}

describe('CdpClient', () => {
	it('correlates replies by id and sessionId and routes flat-session events', async () => {
		const { client, peer } = await connect()
		const created = client.send('Target.createTarget', { url: 'about:blank' })
		const evaluated = client.send('Runtime.evaluate', { expression: '1' }, { sessionId: 'S1' })
		expect(await peer.next()).toEqual({
			id: 1,
			method: 'Target.createTarget',
			params: { url: 'about:blank' },
		})
		expect(await peer.next()).toEqual({
			id: 2,
			method: 'Runtime.evaluate',
			params: { expression: '1' },
			sessionId: 'S1',
		})
		const loaded = client.waitFor('Page.loadEventFired', { sessionId: 'S1' })
		peer.send({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'S2' })
		peer.send({ method: 'Page.loadEventFired', params: { timestamp: 2 } })
		peer.send({ id: 2, result: { result: { value: 'wrong-no-session' } } })
		peer.send({ id: 2, sessionId: 'S2', result: { result: { value: 'wrong-session' } } })
		peer.send({ id: 2, sessionId: 'S1', result: { result: { value: 1 } } })
		peer.send({ id: 1, error: { code: -32000, message: 'No \u001b[31mtarget\u001b[0m' } })
		peer.send({ method: 'Page.loadEventFired', params: { timestamp: 3 }, sessionId: 'S1' })
		await expect(evaluated).resolves.toEqual({ result: { value: 1 } })
		await expect(created).rejects.toThrow(/^Target\.createTarget: No target$/)
		await expect(loaded).resolves.toEqual({ timestamp: 3 })
	})

	it('rejects malformed CDP reply envelopes instead of fabricating empty results', async () => {
		const { client, peer } = await connect()
		const envelopes = [
			{},
			{ result: null },
			{ result: 'not-an-object' },
			{ error: 'not-an-object' },
			{ result: {}, error: { message: 'both' } },
		]
		for (const body of envelopes) {
			const pending = client.send('Page.navigate', { url: 'about:blank' }, { sessionId: 'S1' })
			const req = await peer.next()
			peer.send({ id: req['id'], sessionId: 'S1', ...body })
			await expect(pending).rejects.toThrow('Page.navigate: malformed CDP reply')
		}
	})

	it('fails the client when an incoming CDP message exceeds the byte budget', async () => {
		const { client, peer } = await connect()
		const pending = client.send('Page.captureScreenshot')
		await peer.next()
		const headerOnly = Buffer.alloc(10)
		headerOnly.writeUInt8(0x81, 0)
		headerOnly.writeUInt8(127, 1)
		headerOnly.writeBigUInt64BE(BigInt(MAX_CDP_MESSAGE_BYTES + 1), 2)
		peer.writeRaw(headerOnly)
		await expect(pending).rejects.toThrow(`CDP message exceeded ${MAX_CDP_MESSAGE_BYTES} bytes`)
	})

	it('rejects fragmented frames whose cumulative size exceeds the budget before buffering', async () => {
		const { client, peer } = await connect()
		const pending = client.send('Page.captureScreenshot')
		await peer.next()
		const part1 = Buffer.from('{"id":1,"result":')
		peer.writeRaw(Buffer.concat([Buffer.from([0x01, part1.length]), part1]))
		const part2Header = Buffer.alloc(10)
		part2Header.writeUInt8(0x80, 0)
		part2Header.writeUInt8(127, 1)
		part2Header.writeBigUInt64BE(BigInt(MAX_CDP_MESSAGE_BYTES), 2)
		peer.writeRaw(part2Header)
		await expect(pending).rejects.toThrow(`CDP message exceeded ${MAX_CDP_MESSAGE_BYTES} bytes`)
	})

	it('reassembles fragmented text frames and answers ping with masked pong', async () => {
		const { client, peer } = await connect()
		const pending = client.send('Browser.getVersion')
		const req = await peer.next()
		await peer.nextFrame()
		const first = Buffer.from(`{"id":${String(req['id'])},"result":`)
		const second = Buffer.from('{"product":"Chrome/1"}}')
		peer.writeRaw(Buffer.concat([Buffer.from([0x01, first.length]), first]))
		const ping = Buffer.from('hi')
		peer.writeRaw(Buffer.concat([Buffer.from([0x89, ping.length]), ping]))
		expect(await peer.nextFrame()).toEqual({ opcode: 0x0a, payload: ping })
		peer.writeRaw(Buffer.concat([Buffer.from([0x80, second.length]), second]))
		await expect(pending).resolves.toEqual({ product: 'Chrome/1' })
	})

	it('cancels on abort, cleans up its listener, and ignores late replies', async () => {
		const { client, peer } = await connect()
		const aborted = new AbortController()
		aborted.abort()
		await expect(client.send('Never.sent', {}, { signal: aborted.signal })).rejects.toThrow(
			'aborted',
		)

		const controller = new AbortController()
		const pending = client.send(
			'Page.navigate',
			{ url: 'about:blank' },
			{ signal: controller.signal },
		)
		expect(await peer.next()).toMatchObject({ id: 1, method: 'Page.navigate' })
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
		controller.abort(new Error('stop'))
		await expect(pending).rejects.toThrow('stop')
		peer.send({ id: 1, result: { frameId: 'late' } })

		const settled = new AbortController()
		const next = client.send('Browser.getVersion', {}, { signal: settled.signal })
		expect(await peer.next()).toMatchObject({ id: 2, method: 'Browser.getVersion' })
		peer.send({ id: 2, result: { product: 'HeadlessChrome/1' } })
		await expect(next).resolves.toEqual({ product: 'HeadlessChrome/1' })
		expect(getEventListeners(settled.signal, 'abort')).toHaveLength(0)
	})

	it('rejects pending commands and waiters immediately when the socket closes', async () => {
		const { client, peer } = await connect()
		const pending = client.send('Page.captureScreenshot')
		const waiting = client.waitFor('Page.loadEventFired', { sessionId: 'S1' })
		await peer.next()
		peer.close()
		await expect(pending).rejects.toThrow('CDP connection closed')
		await expect(waiting).rejects.toThrow('CDP connection closed')
		await expect(client.send('Browser.close')).rejects.toThrow('CDP connection closed')
	})

	it('times out commands and event waits that never answer', async () => {
		const { client, peer } = await connect()
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		const slow = client.send('Accessibility.getFullAXTree', {}, { timeoutMs: 1_000 })
		const event = client.waitFor('Page.loadEventFired', { timeoutMs: 2_000 })
		await peer.next()
		vi.advanceTimersByTime(1_000)
		await expect(slow).rejects.toThrow('Accessibility.getFullAXTree timed out after 1000ms')
		vi.advanceTimersByTime(1_000)
		await expect(event).rejects.toThrow('Timed out after 2000ms waiting for Page.loadEventFired')
		peer.send({ id: 1, result: {} })
	})

	it('fails to connect to a closed endpoint', async () => {
		const server = createServer()
		await new Promise<void>(done => {
			server.listen(0, '127.0.0.1', done)
		})
		const port = portOf(server.address())
		await new Promise<void>(done => {
			server.close(() => done())
		})
		await expect(CdpClient.connect(`ws://127.0.0.1:${port}/devtools/browser/x`)).rejects.toThrow(
			'Could not connect to the DevTools endpoint',
		)
	})

	it('coalesces many 1-byte fragments into a bounded buffer and enforces maxMessageBytes', async () => {
		const { client, peer } = await connect({ maxMessageBytes: 1024 })
		const pending = client.send('Browser.getVersion')
		const req = await peer.next()
		const payload = Buffer.from(
			JSON.stringify({ id: req['id'], result: { product: 'a'.repeat(512) } }),
			'utf8',
		)
		peer.writeRaw(fragmentBytes(payload))
		await expect(pending).resolves.toEqual({ product: 'a'.repeat(512) })

		const oversized = client.send('Page.captureScreenshot')
		await peer.next()
		peer.writeRaw(fragmentBytes(Buffer.alloc(1025, 0x61)))
		await expect(oversized).rejects.toThrow('CDP message exceeded 1024 bytes')
	})

	it('rejects non-minimal 16-bit and 64-bit WebSocket payload lengths as protocol errors', async () => {
		const first = await connect()
		const pending16 = first.client.send('Browser.getVersion')
		await first.peer.next()
		const nonMinimal16 = Buffer.alloc(4 + 4)
		nonMinimal16.writeUInt8(0x81, 0)
		nonMinimal16.writeUInt8(126, 1)
		nonMinimal16.writeUInt16BE(4, 2)
		nonMinimal16.write('true', 4, 'utf8')
		first.peer.writeRaw(nonMinimal16)
		await expect(pending16).rejects.toThrow('CDP WebSocket protocol error')

		const second = await connect()
		const pending64 = second.client.send('Browser.getVersion')
		await second.peer.next()
		const nonMinimal64 = Buffer.alloc(10 + 4)
		nonMinimal64.writeUInt8(0x81, 0)
		nonMinimal64.writeUInt8(127, 1)
		nonMinimal64.writeBigUInt64BE(4n, 2)
		nonMinimal64.write('true', 10, 'utf8')
		second.peer.writeRaw(nonMinimal64)
		await expect(pending64).rejects.toThrow('CDP WebSocket protocol error')
	})

	it('rejects invalid UTF-8 sequences in text frames as protocol errors', async () => {
		const { client, peer } = await connect()
		const pending = client.send('Browser.getVersion')
		await peer.next()
		peer.sendRaw(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]))
		await expect(pending).rejects.toThrow('CDP WebSocket invalid UTF-8')
	})
})
