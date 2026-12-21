export default class DemoActionButton extends HTMLElement {
	static observedAttributes = ['label', 'variant', 'size', 'disabled']
	private count = 0
	private button: HTMLButtonElement | null = null

	connectedCallback() {
		if (!this.button) {
			const btn = document.createElement('button')
			btn.type = 'button'
			btn.className = 'demo-btn'
			btn.addEventListener('click', () => {
				this.count += 1
				this.sync()
			})
			this.button = btn
			this.replaceChildren(btn)
		}
		this.sync()
	}

	attributeChangedCallback() {
		this.sync()
	}

	private sync() {
		if (!this.button) return
		const label = this.getAttribute('label') || 'Save changes'
		this.button.dataset['variant'] = this.getAttribute('variant') || 'primary'
		this.button.dataset['size'] = this.getAttribute('size') || 'md'
		this.button.disabled =
			this.hasAttribute('disabled') && this.getAttribute('disabled') !== 'false'
		this.button.textContent = this.count === 0 ? label : `${label} (${this.count})`
	}
}
