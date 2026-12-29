import { isObject } from './util.js'
import { createHash, randomBytes } from 'node:crypto'
import { type Socket, connect } from 'node:net'
import { abortError, sanitizeMessage } from './errors.js'

export type CdpParams = Record<string, unknown>

export interface CdpEvent {
	method: string
	params: CdpParams
	sessionId: string | undefined
}

export interface CdpCallOptions {
	sessionId?: string | undefined
	signal?: AbortSignal | undefined
	timeoutMs?: number
}

export interface CdpConnectOptions extends CdpCallOptions {
	maxMessageBytes?: number
}

interface Pending {
	method: string
	sessionId: string | undefined
	resolve: (result: CdpParams) => void
	reject: (error: Error) => void
	cleanup: () => void
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_ERROR_TEXT = 500
const MAX_HANDSHAKE_BYTES = 16 * 1024
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const MAX_CDP_MESSAGE_BYTES = 32 * 1024 * 1024

export type CdpErrorCode = 'timeout' | 'closed' | 'protocol' | 'oversized'

export class CdpError extends Error {
	override name = 'CdpError'
	constructor(
		message: string,
		readonly code?: CdpErrorCode,
	) {
		super(message)
	}
}

export function onAbort(signal: AbortSignal | undefined, handler: (error: Error) => void) {
	if (!signal) return () => {}
	const listener = () => handler(abortError(signal))
	signal.addEventListener('abort', listener, { once: true })
	return () => signal.removeEventListener('abort', listener)
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
	const mask = randomBytes(4)
	const len = payload.length
	let headerLen = 2
	if (len >= 126 && len <= 0xffff) headerLen = 4
	else if (len > 0xffff) headerLen = 10
	const frame = Buffer.allocUnsafe(headerLen + 4 + len)
	frame[0] = 0x80 | (opcode & 0x0f)
	if (len < 126) {
		frame[1] = 0x80 | len
	} else if (len <= 0xffff) {
		frame[1] = 0x80 | 126
		frame.writeUInt16BE(len, 2)
	} else {
		frame[1] = 0x80 | 127
		frame.writeBigUInt64BE(BigInt(len), 2)
	}
	mask.copy(frame, headerLen)
	const dataOffset = headerLen + 4
	for (let i = 0; i < len; i++) {
		frame[dataOffset + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)
	}
	return frame
}

function validateHandshake(rawHeaders: string, expectedAccept: string): boolean {
	const lines = rawHeaders.split('\r\n')
	const status = lines[0] ?? ''
	if (!/^HTTP\/1\.[01] 101(?:\s|$)/.test(status)) return false
	const headers = new Map<string, string>()
	for (const line of lines.slice(1)) {
		const sep = line.indexOf(':')
		if (sep <= 0) continue
		const key = line.slice(0, sep).trim().toLowerCase()
		const val = line.slice(sep + 1).trim()
		headers.set(key, val)
	}
	if ((headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') return false
	const connection = (headers.get('connection') ?? '')
		.toLowerCase()
		.split(',')
		.map(s => s.trim())
	if (!connection.includes('upgrade')) return false
	return headers.get('sec-websocket-accept') === expectedAccept
}

export class CdpClient {
	private readonly pending = new Map<number, Pending>()
	private readonly listeners = new Set<(event: CdpEvent) => void>()
	private readonly closeWaiters = new Set<(error: Error) => void>()
	private nextId = 0
	private closedError: Error | undefined

	private readonly utf8 = new TextDecoder('utf-8', { fatal: true })
	private readingHeader = true
	private headerBuf: Buffer = Buffer.alloc(0)
	private frameFin = false
	private frameOpcode = 0
	private frameIsControl = false
	private frameRemaining = 0
	private controlBuf: Buffer = Buffer.alloc(0)
	private controlOffset = 0
	private messageOpcode: number | null = null
	private messageBuf: Buffer = Buffer.alloc(0)
	private messageOffset = 0
	private messageBytes = 0
	private messageFrames = 0

	private constructor(
		private readonly socket: Socket,
		private readonly maxMessageBytes: number,
		initialData: Buffer,
	) {
		socket.on('data', (chunk: Buffer) => this.onData(chunk))
		socket.on('close', () => this.fail(new CdpError('CDP connection closed', 'closed')))
		socket.on('error', () => this.fail(new CdpError('CDP connection failed', 'closed')))
		if (initialData.length > 0) this.onData(initialData)
	}

	static connect(url: string, options: CdpConnectOptions = {}): Promise<CdpClient> {
		const {
			signal,
			timeoutMs = DEFAULT_TIMEOUT_MS,
			maxMessageBytes = MAX_CDP_MESSAGE_BYTES,
		} = options
		if (signal?.aborted) return Promise.reject(abortError(signal))
		let parsed: URL
		try {
			parsed = new URL(url)
		} catch {
			return Promise.reject(new CdpError('Could not connect to the DevTools endpoint'))
		}
		if (parsed.protocol !== 'ws:') {
			return Promise.reject(new CdpError('Could not connect to the DevTools endpoint'))
		}
		const host = parsed.hostname.replace(/^\[|\]$/g, '')
		const port = parsed.port ? Number(parsed.port) : 80
		const reqPath = `${parsed.pathname}${parsed.search}` || '/'
		const key = randomBytes(16).toString('base64')
		const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')

		return new Promise((resolve, reject) => {
			const socket = connect({ host, port })
			socket.setNoDelay(true)
			let settled = false
			let handshakeBuf: Buffer = Buffer.alloc(0)

			const cleanup = () => {
				clearTimeout(timer)
				offAbort()
				socket.off('connect', onConnect)
				socket.off('data', onHandshakeData)
				socket.off('error', onError)
				socket.off('close', onError)
			}
			const failConnect = (error: Error) => {
				if (settled) return
				settled = true
				cleanup()
				socket.destroy()
				reject(error)
			}
			const onConnect = () => {
				const request = [
					`GET ${reqPath} HTTP/1.1`,
					`Host: ${parsed.host}`,
					'Upgrade: websocket',
					'Connection: Upgrade',
					`Sec-WebSocket-Key: ${key}`,
					'Sec-WebSocket-Version: 13',
					'',
					'',
				].join('\r\n')
				socket.write(request)
			}
			const onHandshakeData = (chunk: Buffer) => {
				if (settled) return
				handshakeBuf = handshakeBuf.length === 0 ? chunk : Buffer.concat([handshakeBuf, chunk])
				const headerEnd = handshakeBuf.indexOf('\r\n\r\n')
				if (headerEnd === -1) {
					if (handshakeBuf.length > MAX_HANDSHAKE_BYTES) {
						failConnect(new CdpError('Could not connect to the DevTools endpoint'))
					}
					return
				}
				const headerText = handshakeBuf.subarray(0, headerEnd).toString('latin1')
				if (!validateHandshake(headerText, expectedAccept)) {
					failConnect(new CdpError('Could not connect to the DevTools endpoint'))
					return
				}
				const extra = Buffer.from(handshakeBuf.subarray(headerEnd + 4))
				settled = true
				cleanup()
				resolve(new CdpClient(socket, maxMessageBytes, extra))
			}
			const onError = () => failConnect(new CdpError('Could not connect to the DevTools endpoint'))
			const timer = setTimeout(
				() =>
					failConnect(
						new CdpError(`Timed out after ${timeoutMs}ms connecting to DevTools`, 'timeout'),
					),
				timeoutMs,
			)
			const offAbort = onAbort(signal, failConnect)
			socket.once('connect', onConnect)
			socket.on('data', onHandshakeData)
			socket.once('error', onError)
			socket.once('close', onError)
		})
	}

	send(method: string, params: CdpParams = {}, options: CdpCallOptions = {}): Promise<CdpParams> {
		const { sessionId, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options
		if (signal?.aborted) return Promise.reject(abortError(signal))
		if (this.closedError) return Promise.reject(this.closedError)
		const id = ++this.nextId
		return new Promise((resolve, reject) => {
			const abandon = (error: Error) => {
				this.pending.delete(id)
				cleanup()
				reject(error)
			}
			const timer = setTimeout(
				() => abandon(new CdpError(`${method} timed out after ${timeoutMs}ms`, 'timeout')),
				timeoutMs,
			)
			const offAbort = onAbort(signal, abandon)
			const cleanup = () => {
				clearTimeout(timer)
				offAbort()
			}
			this.pending.set(id, { method, sessionId, resolve, reject, cleanup })
			try {
				if (this.socket.destroyed || !this.socket.writable) {
					abandon(new CdpError('CDP connection closed', 'closed'))
					return
				}
				const payload = Buffer.from(
					JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
					'utf8',
				)
				this.socket.write(encodeClientFrame(0x1, payload))
			} catch {
				abandon(new CdpError('CDP connection closed', 'closed'))
			}
		})
	}

	on(listener: (event: CdpEvent) => void): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	waitFor(
		method: string,
		options: CdpCallOptions & { until?: (params: CdpParams) => boolean } = {},
	): Promise<CdpParams> {
		const { sessionId, signal, timeoutMs = DEFAULT_TIMEOUT_MS, until } = options
		if (signal?.aborted) return Promise.reject(abortError(signal))
		if (this.closedError) return Promise.reject(this.closedError)
		return new Promise((resolve, reject) => {
			const finish = (error: Error | undefined, params: CdpParams = {}) => {
				clearTimeout(timer)
				off()
				offAbort()
				this.closeWaiters.delete(finish)
				if (error) reject(error)
				else resolve(params)
			}
			const timer = setTimeout(
				() =>
					finish(new CdpError(`Timed out after ${timeoutMs}ms waiting for ${method}`, 'timeout')),
				timeoutMs,
			)
			const offAbort = onAbort(signal, finish)
			const off = this.on(event => {
				if (event.method !== method || event.sessionId !== sessionId) return
				if (until && !until(event.params)) return
				finish(undefined, event.params)
			})
			this.closeWaiters.add(finish)
		})
	}

	get closed(): boolean {
		return this.closedError !== undefined
	}

	close(): void {
		this.fail(new CdpError('CDP connection closed', 'closed'))
		if (!this.socket.destroyed) {
			if (this.socket.writable) {
				try {
					this.socket.end(encodeClientFrame(0x8, Buffer.alloc(0)))
				} catch {
					this.socket.destroy()
				}
			} else {
				this.socket.destroy()
			}
			this.socket.unref()
		}
	}

	private abortTransport(error: Error): void {
		this.fail(error)
		this.socket.destroy()
	}

	private fail(error: Error): void {
		if (this.closedError) return
		this.closedError = error
		this.headerBuf = Buffer.alloc(0)
		this.controlBuf = Buffer.alloc(0)
		this.controlOffset = 0
		this.messageBuf = Buffer.alloc(0)
		this.messageOffset = 0
		this.messageOpcode = null
		this.messageBytes = 0
		this.messageFrames = 0
		for (const [id, entry] of this.pending) {
			this.pending.delete(id)
			entry.cleanup()
			entry.reject(error)
		}
		for (const waiter of this.closeWaiters) waiter(error)
		this.listeners.clear()
	}

	private onData(chunk: Buffer): void {
		let offset = 0
		while (offset < chunk.length && !this.closedError) {
			if (this.readingHeader) {
				const need = this.headerLengthNeeded()
				const take = Math.min(need - this.headerBuf.length, chunk.length - offset)
				this.headerBuf =
					this.headerBuf.length === 0
						? Buffer.from(chunk.subarray(offset, offset + take))
						: Buffer.concat([this.headerBuf, chunk.subarray(offset, offset + take)])
				offset += take
				if (this.headerBuf.length < 2) return
				const fullHeaderLen = this.headerLengthNeeded()
				if (this.headerBuf.length < fullHeaderLen) continue
				if (!this.parseFrameHeader()) return
				if (this.frameRemaining === 0 && !this.finishFrame()) return
				continue
			}

			const take = Math.min(this.frameRemaining, chunk.length - offset)
			const slice = chunk.subarray(offset, offset + take)
			offset += take
			this.frameRemaining -= take
			if (this.frameIsControl) {
				slice.copy(this.controlBuf, this.controlOffset)
				this.controlOffset += take
			} else if (this.messageOpcode === 0x1) {
				slice.copy(this.messageBuf, this.messageOffset)
				this.messageOffset += take
			}
			if (this.frameRemaining === 0 && !this.finishFrame()) return
		}
	}

	private ensureMessageCapacity(needed: number, singleFrame: boolean): void {
		if (this.messageBuf.length >= needed) return
		const nextCap = singleFrame
			? needed
			: Math.min(
					this.maxMessageBytes,
					Math.max(needed, this.messageBuf.length === 0 ? 4096 : this.messageBuf.length * 2),
				)
		const next = Buffer.allocUnsafe(nextCap)
		if (this.messageOffset > 0) this.messageBuf.copy(next, 0, 0, this.messageOffset)
		this.messageBuf = next
	}

	private headerLengthNeeded(): number {
		if (this.headerBuf.length < 2) return 2
		const len7 = (this.headerBuf[1] ?? 0) & 0x7f
		if (len7 < 126) return 2
		return len7 === 126 ? 4 : 10
	}

	private parseFrameHeader(): boolean {
		const b0 = this.headerBuf[0] ?? 0
		const b1 = this.headerBuf[1] ?? 0
		const fin = (b0 & 0x80) !== 0
		const rsv = b0 & 0x70
		const opcode = b0 & 0x0f
		const masked = (b1 & 0x80) !== 0
		const len7 = b1 & 0x7f
		if (rsv !== 0 || masked) {
			this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
			return false
		}
		let payloadLen: number
		if (len7 < 126) {
			payloadLen = len7
		} else if (len7 === 126) {
			payloadLen = this.headerBuf.readUInt16BE(2)
			if (payloadLen < 126) {
				this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
				return false
			}
		} else {
			const bigLen = this.headerBuf.readBigUInt64BE(2)
			if (bigLen < 65536n || bigLen > 0x7fffffffffffffffn) {
				this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
				return false
			}
			if (bigLen > BigInt(this.maxMessageBytes)) {
				this.abortTransport(
					new CdpError(`CDP message exceeded ${this.maxMessageBytes} bytes`, 'oversized'),
				)
				return false
			}
			payloadLen = Number(bigLen)
		}

		const isControl = (opcode & 0x08) !== 0
		if (isControl) {
			if (!fin || payloadLen > 125 || (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa)) {
				this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
				return false
			}
			this.controlBuf = payloadLen > 0 ? Buffer.allocUnsafe(payloadLen) : Buffer.alloc(0)
			this.controlOffset = 0
		} else {
			if (opcode === 0x0) {
				if (this.messageOpcode === null) {
					this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
					return false
				}
				this.messageFrames += 1
				if (this.messageFrames > this.maxMessageBytes + 1024) {
					this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
					return false
				}
			} else if (opcode === 0x1 || opcode === 0x2) {
				if (this.messageOpcode !== null) {
					this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
					return false
				}
				this.messageOpcode = opcode
				this.messageBuf = Buffer.alloc(0)
				this.messageOffset = 0
				this.messageBytes = 0
				this.messageFrames = 1
			} else {
				this.abortTransport(new CdpError('CDP WebSocket protocol error', 'protocol'))
				return false
			}
			if (this.messageBytes + payloadLen > this.maxMessageBytes) {
				this.abortTransport(
					new CdpError(`CDP message exceeded ${this.maxMessageBytes} bytes`, 'oversized'),
				)
				return false
			}
			this.messageBytes += payloadLen
			if (this.messageOpcode === 0x1 && payloadLen > 0) {
				this.ensureMessageCapacity(this.messageBytes, fin && this.messageOffset === 0)
			}
		}

		this.frameFin = fin
		this.frameOpcode = opcode
		this.frameIsControl = isControl
		this.frameRemaining = payloadLen
		this.headerBuf = Buffer.alloc(0)
		this.readingHeader = false
		return true
	}

	private finishFrame(): boolean {
		this.readingHeader = true
		if (this.frameIsControl) {
			const payload = this.controlBuf.subarray(0, this.controlOffset)
			this.controlBuf = Buffer.alloc(0)
			this.controlOffset = 0
			if (this.frameOpcode === 0x9) {
				if (!this.socket.destroyed && this.socket.writable) {
					try {
						this.socket.write(encodeClientFrame(0xa, payload))
					} catch {}
				}
				return true
			}
			if (this.frameOpcode === 0xa) return true
			if (!this.socket.destroyed && this.socket.writable) {
				try {
					this.socket.end(encodeClientFrame(0x8, Buffer.alloc(0)))
				} catch {}
			}
			this.abortTransport(new CdpError('CDP connection closed', 'closed'))
			return false
		}

		if (this.frameFin) {
			const opcode = this.messageOpcode
			const buf = this.messageBuf.subarray(0, this.messageOffset)
			this.messageOpcode = null
			this.messageBuf = Buffer.alloc(0)
			this.messageOffset = 0
			this.messageBytes = 0
			this.messageFrames = 0
			if (opcode === 0x1) {
				let text: string
				try {
					text = this.utf8.decode(buf)
				} catch {
					this.abortTransport(new CdpError('CDP WebSocket invalid UTF-8', 'protocol'))
					return false
				}
				this.receiveText(text)
			}
		}
		return !this.closedError
	}

	private receiveText(data: string): void {
		let message: unknown
		try {
			message = JSON.parse(data)
		} catch {
			return
		}
		if (!isObject(message)) return
		const { id, method, params, sessionId, result, error } = message
		if (sessionId !== undefined && typeof sessionId !== 'string') return
		if (typeof id === 'number') {
			const entry = this.pending.get(id)
			if (!entry || entry.sessionId !== sessionId) return
			this.pending.delete(id)
			entry.cleanup()
			if (isObject(error) && result === undefined) {
				const text = typeof error['message'] === 'string' ? error['message'] : 'unknown error'
				entry.reject(
					new CdpError(
						`${entry.method}: ${sanitizeMessage(text).slice(0, MAX_ERROR_TEXT)}`,
						'protocol',
					),
				)
			} else if (isObject(result) && error === undefined) {
				entry.resolve(result)
			} else {
				entry.reject(new CdpError(`${entry.method}: malformed CDP reply`, 'protocol'))
			}
			return
		}
		if (typeof method !== 'string') return
		const event: CdpEvent = {
			method,
			params: isObject(params) ? params : {},
			sessionId,
		}
		for (const listener of this.listeners) listener(event)
	}
}
