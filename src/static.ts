import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { isWithin, openRegularFileInside } from './paths.js'
import { staticMimeType } from './util.js'

export const MAX_STATIC_FILE_BYTES = 50 * 1024 * 1024

export function requestPathname(req: IncomingMessage): string | null {
	try {
		const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
		return pathname.includes('\0') ? null : pathname
	} catch {
		return null
	}
}

export function sendText(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, {
		'Content-Type': 'text/plain; charset=utf-8',
		'Cache-Control': 'no-store',
	})
	res.end(message)
}

export async function serveStatic(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	pathname: string,
	extraHeaders?: Record<string, string>,
): Promise<void> {
	const target = pathname.endsWith('/') ? `${pathname}index.html` : pathname
	const candidate = path.join(root, target)
	if (!isWithin(root, candidate)) {
		sendText(res, 404, 'Not found')
		return
	}
	const opened = await openRegularFileInside(root, candidate, MAX_STATIC_FILE_BYTES)
	if (!opened) {
		sendText(res, 404, 'Not found')
		return
	}

	const { handle, path: file, size } = opened
	if (req.destroyed || res.destroyed || res.writableEnded) {
		await handle.close().catch(() => {})
		return
	}
	const contentType = staticMimeType(path.extname(file).toLowerCase())

	res.writeHead(200, {
		'Content-Type': contentType,
		'Content-Length': size,
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		...extraHeaders,
	})
	if (req.method === 'HEAD' || size === 0) {
		await handle.close().catch(() => {})
		res.end()
		return
	}
	let closed = false
	const closeHandle = () => {
		if (closed) return
		closed = true
		void handle.close().catch(() => {})
	}
	const stream = handle.createReadStream({ start: 0, end: size - 1, autoClose: true })
	stream.once('close', closeHandle)
	stream.on('error', () => {
		closeHandle()
		res.destroy()
	})
	res.on('close', () => {
		if (!res.writableEnded) {
			stream.destroy()
			closeHandle()
		}
	})
	stream.pipe(res)
}
