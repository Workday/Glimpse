import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

function clamp(value: number, min: number, max: number) {
	return Math.min(max, Math.max(min, Math.round(value)))
}

function normalizeRange(a: number, b: number): [number, number] {
	const lo = clamp(Math.min(a, b), 0, 100)
	const hi = clamp(Math.max(a, b), 0, 100)
	return [lo, hi]
}

function isRtl(el: HTMLElement | null): boolean {
	if (!el) return document.documentElement.dir === 'rtl'
	return getComputedStyle(el).direction === 'rtl'
}

export default function RangeSlider({
	label = 'Budget allocation',
	initialStart = 20,
	initialEnd = 60,
}: {
	label?: string
	initialStart?: number
	initialEnd?: number
}) {
	const trackRef = useRef<HTMLDivElement>(null)
	const [range, setRange] = useState<[number, number]>(() =>
		normalizeRange(initialStart, initialEnd),
	)
	const dragRef = useRef<{ anchor: number; offset: number } | null>(null)

	useEffect(() => {
		setRange(normalizeRange(initialStart, initialEnd))
	}, [initialStart, initialEnd])

	useEffect(() => {
		const clearDrag = () => {
			dragRef.current = null
		}
		window.addEventListener('pointerup', clearDrag)
		window.addEventListener('pointercancel', clearDrag)
		return () => {
			window.removeEventListener('pointerup', clearDrag)
			window.removeEventListener('pointercancel', clearDrag)
		}
	}, [])

	const rawPercentFromEvent = (event: PointerEvent<HTMLDivElement>) => {
		const track = trackRef.current
		const rect = track?.getBoundingClientRect()
		if (!rect || rect.width <= 0) return 0
		const ratio = isRtl(track)
			? (rect.right - event.clientX) / rect.width
			: (event.clientX - rect.left) / rect.width
		return Math.min(100, Math.max(0, ratio * 100))
	}

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return
		const target = event.target instanceof HTMLElement ? event.target : null
		const thumb = target?.dataset['thumb']
		const pointerValue = rawPercentFromEvent(event)
		if (thumb === 'start') {
			dragRef.current = { anchor: range[1], offset: range[0] - pointerValue }
		} else if (thumb === 'end') {
			dragRef.current = { anchor: range[0], offset: range[1] - pointerValue }
		} else {
			const rounded = clamp(pointerValue, 0, 100)
			dragRef.current = { anchor: rounded, offset: 0 }
			setRange([rounded, rounded])
		}
		try {
			event.currentTarget.setPointerCapture?.(event.pointerId)
		} catch {}
	}

	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (dragRef.current === null || !event.isPrimary) return
		const current = clamp(rawPercentFromEvent(event) + dragRef.current.offset, 0, 100)
		setRange(normalizeRange(dragRef.current.anchor, current))
	}

	const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
		if (!event.isPrimary) return
		dragRef.current = null
		try {
			if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
				event.currentTarget.releasePointerCapture(event.pointerId)
			}
		} catch {}
	}

	const onThumbKeyDown = (thumb: 'start' | 'end') => (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 10 : 5
		const rtl = isRtl(trackRef.current)
		let delta = 0
		if (event.key === 'ArrowRight') delta = rtl ? -step : step
		else if (event.key === 'ArrowLeft') delta = rtl ? step : -step
		else if (event.key === 'ArrowUp') delta = step
		else if (event.key === 'ArrowDown') delta = -step
		else if (event.key === 'Home') delta = -100
		else if (event.key === 'End') delta = 100
		else return
		event.preventDefault()
		setRange(([start, end]) =>
			thumb === 'start'
				? [clamp(start + delta, 0, end), end]
				: [start, clamp(end + delta, start, 100)],
		)
	}

	const [start, end] = range

	return (
		<div className="demo-card demo-slider-wrap">
			<div className="demo-row" style={{ justifyContent: 'space-between' }}>
				<span className="demo-label" id="budget-slider-label">
					{label}
				</span>
				<span className="demo-badge">
					Selected {start} to {end}
				</span>
			</div>
			<div
				ref={trackRef}
				className="demo-slider-track"
				data-slider-track=""
				role="group"
				aria-labelledby="budget-slider-label"
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerEnd}
				onPointerCancel={onPointerEnd}
				onLostPointerCapture={() => {
					dragRef.current = null
				}}
			>
				<div className="demo-slider-rail">
					<div
						className="demo-slider-fill"
						style={{ insetInlineStart: `${start}%`, width: `${Math.max(0, end - start)}%` }}
					/>
					<div
						className="demo-slider-thumb"
						data-thumb="start"
						role="slider"
						tabIndex={0}
						aria-label={`${label} minimum`}
						aria-valuemin={0}
						aria-valuemax={end}
						aria-valuenow={start}
						style={{ insetInlineStart: `${start}%` }}
						onKeyDown={onThumbKeyDown('start')}
					/>
					<div
						className="demo-slider-thumb"
						data-thumb="end"
						role="slider"
						tabIndex={0}
						aria-label={`${label} maximum`}
						aria-valuemin={start}
						aria-valuemax={100}
						aria-valuenow={end}
						style={{ insetInlineStart: `${end}%` }}
						onKeyDown={onThumbKeyDown('end')}
					/>
				</div>
			</div>
			<p className="demo-help">
				Drag either thumb, drag across the rail, or focus a thumb and use arrow keys.
			</p>
		</div>
	)
}
