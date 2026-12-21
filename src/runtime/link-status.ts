export function createLinkStatus(doc: Document, mode: 'overlay' | 'announcer' = 'overlay') {
	const el = doc.createElement('div')
	if (mode === 'announcer') {
		el.setAttribute('role', 'status')
		el.setAttribute('aria-live', 'polite')
		el.setAttribute('aria-atomic', 'true')
		el.style.cssText =
			'position:fixed;inset:0 auto auto 0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none'
	} else {
		el.className = 'glimpse-link-status'
		el.hidden = true
		el.setAttribute('aria-hidden', 'true')
	}

	let dismiss: ReturnType<typeof setTimeout> | undefined
	let announce: ReturnType<typeof setTimeout> | undefined
	const clear = () => {
		clearTimeout(dismiss)
		clearTimeout(announce)
		el.textContent = ''
		el.removeAttribute('title')
		if (mode === 'overlay') el.hidden = true
	}
	const show = ({ name, href }: { name: string; href: string }) => {
		const message = name
			? `Glimpse demo · Would follow the “${name}” link`
			: `Glimpse demo · Would open ${href || 'this page'}`
		clear()
		if (mode === 'announcer') {
			// Give assistive technology time to register the empty region before repeating a link.
			announce = setTimeout(() => {
				el.textContent = message
			}, 100)
		} else {
			el.textContent = message
			el.title = href
			el.hidden = false
		}
		dismiss = setTimeout(clear, 5000)
	}
	return { el, show, clear }
}
