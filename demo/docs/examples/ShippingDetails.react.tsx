import { useEffect, useId, useState } from 'react'

export default function ShippingDetails({
	summary = 'Shipping details',
	defaultOpen = false,
}: {
	summary?: string
	defaultOpen?: boolean
}) {
	const [open, setOpen] = useState(defaultOpen)
	const panelId = useId()

	useEffect(() => {
		setOpen(defaultOpen)
	}, [defaultOpen])

	return (
		<section className="demo-card demo-stack" aria-label="Order fulfillment">
			<div className="demo-row" style={{ justifyContent: 'space-between' }}>
				<button
					type="button"
					className="demo-btn"
					data-variant="secondary"
					data-size="md"
					aria-expanded={open}
					aria-controls={panelId}
					onClick={() => setOpen(prev => !prev)}
				>
					{summary}
				</button>
				<span className="demo-badge">{open ? 'Open' : 'Collapsed'}</span>
			</div>
			{open ? (
				<div id={panelId} className="demo-stack">
					<p className="demo-help">
						Ships within 1 business day. Free standard returns within 30 days.
					</p>
					<div className="demo-links">
						<a className="demo-link" href="/shipping-rates">
							View shipping rates
						</a>
						<a className="demo-link" href="/return-policy">
							Read return policy
						</a>
					</div>
				</div>
			) : null}
		</section>
	)
}
