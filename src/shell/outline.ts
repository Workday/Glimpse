import { type NavSection, outlineSections } from '../nav-groups.js'
import type { ShellDoc } from '../shell-data.js'
import type { AgentRail } from './agent-rail.js'
import type { Ctx } from './context.js'
import { prefersReducedMotion } from './focus.js'
import { isEditableElement } from './key-hints.js'
import { createOutline } from './nav.js'

const SCROLL_FOLLOW_DWELL_MS = 120
const SCROLL_SLOP_PX = 32
export const AGENT_HOLD_MS = 5000

interface TocEntry extends NavSection {
	el: HTMLElement
}

const SCROLL_UNLOCK_KEYS = new Set([
	'ArrowDown',
	'ArrowUp',
	'PageDown',
	'PageUp',
	'Home',
	'End',
	' ',
])

export function buildTocEntries(article: HTMLElement, doc: ShellDoc, ctx: Ctx): TocEntry[] {
	const headings = new Map(doc.headings.map(heading => [heading.id, heading]))
	const items = []
	for (const el of article.querySelectorAll<HTMLElement>('h2[id], h3[id], .specimen[id]')) {
		if (el.classList.contains('specimen')) {
			const example = Object.hasOwn(ctx.data.examples, el.id) ? ctx.data.examples[el.id] : undefined
			if (example)
				items.push({ id: example.id, text: example.title, depth: 'example' as const, el })
		} else {
			const heading = headings.get(el.id)
			if (heading) items.push({ ...heading, el })
		}
	}
	return outlineSections(items)
}

function resolveExampleForSection(entries: TocEntry[], sectionId: string | null): string | null {
	if (!sectionId) return null
	const index = entries.findIndex(entry => entry.id === sectionId)
	if (index < 0) return null
	const direct = entries[index]?.exampleId
	if (direct) return direct
	for (let i = index + 1; i < entries.length; i++) {
		const candidate = entries[i]
		if (!candidate) break
		if (candidate.depth === 2 && !candidate.exampleId) break
		if (candidate.exampleId) return candidate.exampleId
	}
	return null
}

export function trackOutline(
	ctx: Ctx,
	doc: ShellDoc,
	tocEntries: TocEntry[],
	agentRail: AgentRail | null,
	stage: HTMLElement,
	docView: HTMLElement,
	cleanups: (() => void)[],
	isWorkbenchGuarded: () => boolean,
) {
	let lockedSection: string | null = null
	let lastScrollSection: string | null = null
	let scrollFrame: number | null = null
	let dwellCandidate: string | null = null
	let followTimer: ReturnType<typeof setTimeout> | undefined

	let focusedExample: string | null = null
	const focusExample = (id: string) => {
		if (focusedExample === id) return
		focusedExample = id
		agentRail?.setFocusedExample(id)
		outline?.setAgent(id)
	}
	const clearLock = () => {
		lockedSection = null
	}
	const clearPending = (explicitId?: string) => {
		if (explicitId) {
			lockedSection = explicitId
			focusExample(explicitId)
		}
		dwellCandidate = null
		clearTimeout(followTimer)
	}

	const setPendingActive = (exampleId: string | null) => {
		if (!exampleId) {
			if (ctx.pendingActive !== null) {
				ctx.pendingActive = null
				ctx.emit('pending')
			}
			return
		}
		const specimen = ctx.specimens.get(exampleId)
		if (!specimen) return
		const currentId = ctx.store.get().active ?? ''
		const prevIdx = doc.examples.indexOf(currentId)
		const nextIdx = doc.examples.indexOf(exampleId)
		const direction: -1 | 1 = prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? -1 : 1
		if (
			ctx.pendingActive?.example === exampleId &&
			ctx.pendingActive.direction === direction &&
			ctx.pendingActive.title === specimen.example.title
		) {
			return
		}
		ctx.pendingActive = { example: exampleId, title: specimen.example.title, direction }
		ctx.emit('pending')
		const lastAgent = ctx.calls.find(c => c.source === 'agent')
		if (lastAgent) {
			const remaining = AGENT_HOLD_MS - (Date.now() - lastAgent.at)
			if (remaining > 0) followTimer = setTimeout(releasePending, remaining + 20)
		}
	}

	const releasePending = () => {
		const pending = ctx.pendingActive
		if (!pending || isWorkbenchGuarded()) return
		ctx.setActive(pending.example, { hash: false })
	}

	const syncWorkbenchFollow = (exampleId: string | null) => {
		if (!exampleId || !ctx.specimens.has(exampleId)) return
		if (ctx.store.get().active === exampleId) {
			clearPending()
			setPendingActive(null)
			return
		}
		if (isWorkbenchGuarded()) {
			clearPending()
			setPendingActive(exampleId)
			return
		}
		setPendingActive(null)
		if (dwellCandidate === exampleId) return
		clearPending()
		dwellCandidate = exampleId
		followTimer = setTimeout(() => {
			const target = dwellCandidate
			dwellCandidate = null
			if (!target || docView.hidden || ctx.store.get().active === target) return
			if (isWorkbenchGuarded()) {
				setPendingActive(target)
				return
			}
			ctx.setActive(target, { hash: false })
		}, SCROLL_FOLLOW_DWELL_MS)
	}

	const applyActiveSection = (id: string | null, reveal = false, fromScroll = false) => {
		lastScrollSection = id
		outline?.setActiveSection(id, reveal)
		const exampleId = resolveExampleForSection(tocEntries, id)
		if (exampleId) focusExample(exampleId)
		if (fromScroll && !ctx.store.get().focus) syncWorkbenchFollow(exampleId)
	}

	const pickSectionFromScroll = (): string | null => {
		const first = tocEntries[0]
		if (!first) return null
		if (stage.scrollTop <= 4) return first.id
		const scrollable = stage.scrollHeight - stage.clientHeight
		if (scrollable > 0 && stage.scrollTop >= scrollable - 4) {
			return tocEntries.at(-1)?.id ?? first.id
		}
		const viewport = stage.getBoundingClientRect()
		const band = viewport.height > 0 ? Math.min(96, Math.max(48, viewport.height * 0.14)) : 80
		const lastScrollExample = resolveExampleForSection(tocEntries, lastScrollSection)
		let active = first
		for (const entry of tocEntries) {
			const rect = entry.el.getBoundingClientRect()
			if (!rect.height && !rect.top) continue
			const nextExample = resolveExampleForSection(tocEntries, entry.id)
			const sticky =
				entry.id === lastScrollSection ||
				(nextExample !== null && nextExample === lastScrollExample)
			const slop = sticky ? SCROLL_SLOP_PX : 0
			if (rect.top <= viewport.top + band + slop) {
				active = entry
				continue
			}

			const prevExample = resolveExampleForSection(tocEntries, active.id)
			if (!prevExample || !nextExample || prevExample === nextExample) break
			const previous = ctx.specimens.get(prevExample)?.el.getBoundingClientRect()
			const next = ctx.specimens.get(nextExample)?.el.getBoundingClientRect()
			if (!previous?.height || !next?.height || !viewport.height) break
			const remaining = previous.bottom - viewport.top - slop
			const overlap = Math.min(next.bottom, viewport.bottom) - Math.max(next.top, viewport.top)
			const visible = overlap + slop
			if (
				remaining < Math.max(100, previous.height * 0.2) &&
				visible > remaining &&
				visible >= Math.min(next.height * 0.45, viewport.height * 0.35)
			) {
				return entry.id
			}
			break
		}
		return active.id
	}

	const syncOutline = (preferredId?: string) => {
		if (tocEntries.length === 0 || docView.hidden) return
		outline?.syncProgress()
		if (preferredId) {
			const match = tocEntries.find(
				target => target.id === preferredId || target.exampleId === preferredId,
			)
			if (match) {
				applyActiveSection(match.id, true)
				return
			}
		}
		if (lockedSection) {
			const target = tocEntries.find(t => t.exampleId === lockedSection)
			applyActiveSection(target?.id ?? lockedSection)
			return
		}
		applyActiveSection(pickSectionFromScroll(), true)
	}

	const selectSection = (section: NavSection) => {
		const entry = tocEntries.find(item => item.id === section.id)
		if (!entry) return
		clearPending()
		const exampleId = resolveExampleForSection(tocEntries, entry.id)
		lockedSection = exampleId ?? entry.id
		applyActiveSection(entry.id, true)
		if (exampleId) ctx.setActive(exampleId)
		const hash = '#' + encodeURIComponent(entry.id)
		if (location.hash !== hash) history.pushState(history.state, '', hash)
		entry.el.scrollIntoView({
			block: 'start',
			behavior: prefersReducedMotion(ctx.store) ? 'instant' : 'smooth',
		})
	}

	if (tocEntries.length > 0) {
		const scheduleScrollSync = () => {
			if (ctx.store.get().focus || docView.hidden || scrollFrame !== null) return
			scrollFrame = requestAnimationFrame(() => {
				scrollFrame = null
				outline?.syncProgress()
				if (!lockedSection && !docView.hidden)
					applyActiveSection(pickSectionFromScroll(), true, true)
			})
		}

		const onScrollEnd = () => {
			if (lockedSection && !ctx.specimens.has(lockedSection)) clearLock()
		}

		const onKeyScrollIntent = (event: KeyboardEvent) => {
			const { target } = event
			if (!lockedSection || event.defaultPrevented || !SCROLL_UNLOCK_KEYS.has(event.key)) return
			if (
				target instanceof Element &&
				(target === document.body || stage.contains(target)) &&
				!isEditableElement(target)
			)
				clearLock()
		}

		const events = new AbortController()
		const options = { passive: true, signal: events.signal }
		stage.addEventListener('scroll', scheduleScrollSync, options)
		stage.addEventListener('scrollend', onScrollEnd, options)
		stage.addEventListener('wheel', clearLock, options)
		stage.addEventListener('touchmove', clearLock, options)
		stage.addEventListener('pointerdown', clearLock, { ...options, capture: true })
		window.addEventListener('keydown', onKeyScrollIntent, options)
		cleanups.push(
			ctx.on('active', () => {
				const id = ctx.store.get().active
				if (id) focusExample(id)
			}),
		)
		const offInteraction = ctx.on('interaction', () => {
			if (!ctx.interaction?.running) releasePending()
		})
		cleanups.push(() => {
			clearLock()
			clearPending()
			offInteraction()
			if (scrollFrame !== null) cancelAnimationFrame(scrollFrame)
			events.abort()
		})
	}

	const outline =
		tocEntries.length > 0 && agentRail
			? createOutline(tocEntries, selectSection, stage, docView, ctx, cleanups)
			: null
	return {
		outline,
		syncOutline,
		selectSectionById: (id: string) => {
			const entry = tocEntries.find(item => item.id === id)
			if (!entry) {
				clearLock()
				clearPending()
				return false
			}
			selectSection(entry)
			return true
		},
		clearPending,
		releasePending,
		focusTarget: () => dwellCandidate ?? ctx.store.get().active,
		resetFocusOutline: (id: string) => {
			clearLock()
			clearPending()
			syncOutline(id)
		},
		stepSection: (delta: number) => outline?.stepSection(delta) ?? false,
		hasSections: () => (outline?.sectionCount ?? 0) > 1,
	}
}
