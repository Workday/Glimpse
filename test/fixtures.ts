export const BUTTON_DOC = `---
title: Button
---

# Button

\`\`\`glimpse
src: ./examples/Basic
title: Basic
height: 120
states:
  Pressed:
    - click: "Press me"
\`\`\`
`

export const REACT_BUTTON = `import './button.css'
import icon from './icon.svg'
import { useState } from 'react'

type Size = 'sm' | 'md' | 'lg'

export default function Basic({ label = 'Press me', size = 'md' as Size, disabled = false }: { label?: string; size?: Size; disabled?: boolean }) {
	const [count, setCount] = useState(0)
	return (
		<button className={size} disabled={disabled} onClick={() => setCount(count + 1)}>
			<img src={icon} alt="" />
			{label} {count}
		</button>
	)
}
`

export const WC_BUTTON = `export class GlimpseButton extends HTMLElement {
	static observedAttributes = ['label', 'size']
	connectedCallback() {
		this.render()
	}
	attributeChangedCallback() {
		this.render()
	}
	render() {
		this.textContent = this.getAttribute('label') ?? 'Press me'
	}
}
customElements.define('glimpse-button', GlimpseButton)
export default GlimpseButton
`

export const BUTTON_PROJECT: Record<string, string> = {
	'docs/button.glimpse.md': BUTTON_DOC,
	'docs/examples/Basic.tsx': REACT_BUTTON,
	'docs/examples/Basic.wc.ts': WC_BUTTON,
	'docs/examples/Basic.vue': '<template><button>{{ label }}</button></template>\n',
	'docs/examples/button.css':
		"@import './tokens.css';\n.md { padding: 4px; background: url(./bg.svg); }\n",
	'docs/examples/tokens.css': ':root { --accent: rebeccapurple; }\n',
	'docs/examples/bg.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
	'docs/examples/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>\n',
}
