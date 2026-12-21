import('./boot.js')
	.then(m => m.boot())
	.catch((error: unknown) => {
		const clear: unknown = Reflect.get(window, '__glimpseClearBoot')
		Reflect.deleteProperty(window, '__glimpseClearBoot')
		if (typeof clear === 'function') {
			try {
				Reflect.apply(clear, undefined, [])
			} catch {}
		}
		const html = document.documentElement
		html.dataset['glimpseShell'] = 'error'
		delete html.dataset['glimpseNav']
		delete html.dataset['glimpseDrawer']
		delete html.dataset['glimpseFocus']
		delete html.dataset['glimpseViewport']
		html.style.removeProperty('--glimpse-preview-width')
		html.style.removeProperty('--glimpse-dock-label')
		console.error('[glimpse]', error)
	})
