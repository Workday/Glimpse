import { useRef, useState } from 'react'

type Target = 'All environments' | 'Dark + RTL' | 'Mobile 375px'

export default function HeroSpotlight({
	target = 'All environments' as Target,
	showBadge = true,
}: {
	target?: Target
	showBadge?: boolean
}) {
	const [expanded, setExpanded] = useState(false)
	const triggerRef = useRef<HTMLButtonElement>(null)

	return (
		<section className="demo-card demo-stack" aria-label="Glimpse live preview spotlight">
			<div className="demo-row" style={{ justifyContent: 'space-between' }}>
				<strong>{target}</strong>
				{showBadge ? <span className="demo-badge">Live preview</span> : null}
			</div>
			<p className="demo-help">
				Switch light/dark or LTR/RTL from the Workbench dock, or click below to replay a declared
				interaction state.
			</p>
			<div className="demo-row">
				<button
					ref={triggerRef}
					type="button"
					className="demo-btn"
					data-variant="primary"
					data-size="md"
					onClick={() => setExpanded(true)}
				>
					Preview status banner
				</button>
				{expanded ? (
					<button
						type="button"
						className="demo-btn"
						data-variant="ghost"
						data-size="md"
						onClick={() => {
							setExpanded(false)
							triggerRef.current?.focus()
						}}
					>
						Reset
					</button>
				) : null}
			</div>
			{expanded ? (
				<p className="demo-alert" data-tone="success" role="status">
					Simulated status banner active (run Workbench → A11y for a live axe-core audit)
				</p>
			) : null}
		</section>
	)
}
