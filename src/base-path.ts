// oxlint-disable-next-line no-control-regex
const RAW_UNSAFE = /[\u0000-\u0020\u007f"'<>`\\?#]/
// oxlint-disable-next-line no-control-regex
const DECODED_UNSAFE = /[\u0000-\u001f\u007f\\?#]/

export function normalizeBasePath(base: string): string | null {
	if (base === '' || base === './' || base === '/') return ''
	if (!base.startsWith('/') || !base.endsWith('/') || base.startsWith('//')) return null
	if (RAW_UNSAFE.test(base)) return null
	if (/%(?![0-9a-f]{2})/i.test(base) || /%(?:2e|2f|5c)/i.test(base)) return null
	const rawSegments = base.slice(1, -1).split('/')
	if (!rawSegments.every(s => s !== '' && s !== '.' && s !== '..')) return null
	let decoded: string
	try {
		decoded = decodeURIComponent(base)
	} catch {
		return null
	}
	if (!decoded.startsWith('/') || !decoded.endsWith('/') || decoded.startsWith('//')) return null
	if (DECODED_UNSAFE.test(decoded)) return null
	const decodedSegments = decoded.slice(1, -1).split('/')
	return decodedSegments.every(s => s !== '' && s !== '.' && s !== '..') ? base : null
}
