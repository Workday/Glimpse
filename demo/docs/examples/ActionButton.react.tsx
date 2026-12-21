import { useRef, useState } from 'react'

type Variant = 'primary' | 'secondary' | 'ghost'
type Size = 'sm' | 'md' | 'lg'

export default function ActionButton({
	label = 'Save changes',
	variant = 'primary' as Variant,
	size = 'md' as Size,
	disabled = false,
}: {
	label?: string
	variant?: Variant
	size?: Size
	disabled?: boolean
}) {
	const [count, setCount] = useState(0)
	const triggerRef = useRef<HTMLButtonElement>(null)

	return (
		<div className="demo-row">
			<button
				ref={triggerRef}
				type="button"
				className="demo-btn"
				data-variant={variant}
				data-size={size}
				disabled={disabled}
				onClick={() => setCount(c => c + 1)}
			>
				{count === 0 ? label : `${label} (${count})`}
			</button>
			{count > 0 ? (
				<button
					type="button"
					className="demo-btn"
					data-variant="ghost"
					data-size="sm"
					onClick={() => {
						setCount(0)
						triggerRef.current?.focus()
					}}
				>
					Reset
				</button>
			) : null}
		</div>
	)
}
