export const MAX_ID_LENGTH = 200
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,199}$/

export const isId = (value: unknown): value is string =>
	typeof value === 'string' && ID_PATTERN.test(value)
const HASH_LENGTH = 8

export function shortHash(text: string): string {
	let hash = 0x811c9dc5
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i)
		hash = Math.imul(hash, 0x01000193) >>> 0
	}
	return hash.toString(16).padStart(HASH_LENGTH, '0')
}

export function boundId(id: string, seed: string): string {
	if (id.length <= MAX_ID_LENGTH) return id
	const head = id.slice(0, MAX_ID_LENGTH - HASH_LENGTH - 1).replace(/-+$/, '')
	return `${head}-${shortHash(seed)}`
}
