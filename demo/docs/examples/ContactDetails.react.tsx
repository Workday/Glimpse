import { useId, useRef, useState, type FormEvent } from 'react'

export default function ContactDetails({
	submitLabel = 'Save contact',
	showHelper = true,
}: {
	submitLabel?: string
	showHelper?: boolean
}) {
	const nameId = useId()
	const emailId = useId()
	const emailRef = useRef<HTMLInputElement>(null)
	const [name, setName] = useState('')
	const [email, setEmail] = useState('')
	const [status, setStatus] = useState<{ tone: 'error' | 'success'; message: string } | null>(null)

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault()
		const trimmedName = name.trim()
		const trimmedEmail = email.trim()
		const emailValid =
			trimmedEmail.length > 0 &&
			(emailRef.current?.checkValidity() ?? false) &&
			/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)
		if (!trimmedName || !emailValid) {
			setStatus({ tone: 'error', message: 'Enter a name and work email before saving.' })
			return
		}
		setStatus({ tone: 'success', message: `Saved contact for ${trimmedName}` })
	}

	return (
		<form className="demo-card demo-stack" onSubmit={handleSubmit} noValidate>
			<div className="demo-field">
				<label className="demo-label" htmlFor={nameId}>
					Full name
				</label>
				<input
					id={nameId}
					className="demo-input"
					type="text"
					value={name}
					onChange={event => setName(event.target.value)}
					placeholder="Ada Lovelace"
					autoComplete="name"
				/>
			</div>
			<div className="demo-field">
				<label className="demo-label" htmlFor={emailId}>
					Work email
				</label>
				<input
					ref={emailRef}
					id={emailId}
					className="demo-input"
					type="email"
					required
					value={email}
					onChange={event => setEmail(event.target.value)}
					placeholder="ada@example.com"
					autoComplete="email"
				/>
				{showHelper ? <p className="demo-help">Used for notifications and team mentions.</p> : null}
			</div>
			<div className="demo-row">
				<button type="submit" className="demo-btn" data-variant="primary" data-size="md">
					{submitLabel}
				</button>
			</div>
			{status ? (
				<p
					className="demo-alert"
					data-tone={status.tone}
					role={status.tone === 'error' ? 'alert' : 'status'}
				>
					{status.message}
				</p>
			) : null}
		</form>
	)
}
