import type { Ctx, Specimen } from '../context.js'
import { frameworkLabel, h } from '../dom.js'
import type { DrawerTab } from '../store.js'

export const section = (title: string, ...children: (Node | null)[]) =>
	h('section', { class: 'panel-section' }, h('h2', { class: 'panel-label' }, title), ...children)

const SWAP_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
const SWAP_DURATION_MS = 180

function prefersReducedMotion(): boolean {
	return (
		document.documentElement.hasAttribute('data-glimpse-reduce-motion') ||
		(typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches)
	)
}

export function swapDirection(ctx: Ctx, prevId: string | null, nextId: string | null): -1 | 0 | 1 {
	if (!prevId || !nextId || prevId === nextId) return 0
	const examples = ctx.doc?.examples ?? []
	const prevIdx = examples.indexOf(prevId)
	const nextIdx = examples.indexOf(nextId)
	if (prevIdx >= 0 && nextIdx >= 0) return nextIdx < prevIdx ? -1 : 1
	return 1
}

export function animateDirectionalSwap(
	el: HTMLElement,
	distancePx: number,
	direction: -1 | 0 | 1,
): void {
	if (direction === 0 || prefersReducedMotion() || typeof el.animate !== 'function') return
	if (typeof el.getAnimations === 'function') {
		for (const animation of el.getAnimations()) animation.cancel()
	}
	const animation = el.animate(
		[
			{ opacity: 0, transform: `translateY(${direction * distancePx}px)` },
			{ opacity: 1, transform: 'translateY(0)' },
		],
		{ duration: SWAP_DURATION_MS, easing: SWAP_EASING },
	)
	animation.finished?.catch(() => {})
}

export function panelHeader(title: string, specimen?: Specimen): HTMLElement {
	return h(
		'header',
		{ class: 'panel-header' },
		h('h1', { class: 'panel-title' }, title),
		specimen
			? h(
					'p',
					{ class: 'panel-subtitle' },
					specimen.example.title,
					specimen.liveFramework
						? h('span', { class: 'chip' }, frameworkLabel(specimen.liveFramework))
						: null,
				)
			: null,
	)
}

export function createSpecimenHeader(
	ctx: Ctx,
	tab: DrawerTab,
	title: string,
): { el: HTMLElement; update: (specimen: Specimen | undefined, direction: -1 | 0 | 1) => void } {
	const subtitle = h('p', { class: 'panel-subtitle' })
	const pendingButton = h('button', {
		type: 'button',
		class: 'panel-pending mono',
		hidden: true,
		onclick: () => ctx.commitPendingActive(),
	})
	const syncPending = () => {
		const pending = ctx.pendingActive
		if (!pending) {
			pendingButton.hidden = true
			return
		}
		const arrow = pending.direction < 0 ? '↑' : '↓'
		pendingButton.textContent = `${arrow} ${pending.title}`
		pendingButton.title = `Switch workbench to ${pending.title}`
		pendingButton.hidden = false
	}
	ctx.on('pending', syncPending)
	ctx.on('active', syncPending)
	syncPending()

	const el = h(
		'header',
		{ class: 'panel-header' },
		h(
			'div',
			{ class: 'panel-header-row' },
			h('h1', { class: 'panel-title' }, title),
			pendingButton,
		),
		h('div', { class: 'panel-subtitle-track' }, subtitle),
	)

	let lastSubtitleKey = ''
	return {
		el,
		update(specimen, direction) {
			const nextKey = `${specimen?.example.id ?? ''}:${specimen?.liveFramework ?? ''}`
			if (nextKey === lastSubtitleKey) return
			lastSubtitleKey = nextKey
			if (specimen) {
				subtitle.replaceChildren(
					specimen.example.title,
					specimen.liveFramework
						? h('span', { class: 'chip' }, frameworkLabel(specimen.liveFramework))
						: '',
				)
				subtitle.hidden = false
			} else {
				subtitle.replaceChildren()
				subtitle.hidden = true
			}
			if (ctx.store.get().drawer === tab) animateDirectionalSwap(subtitle, 10, direction)
		},
	}
}
export const emptyState = (title: string, ...detail: (Node | string)[]) =>
	h(
		'div',
		{ class: 'empty' },
		h('p', { class: 'empty-title' }, title),
		detail.length > 0 ? h('p', null, ...detail) : null,
	)
