/** An expected, user-facing failure (bad config, bad input). The CLI prints only its message. */
export class GlimpseError extends Error {
	override name = 'GlimpseError'
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g

export function sanitizeMessage(text: string): string {
	return text.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, '')
}

export function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortError(signal)
}
