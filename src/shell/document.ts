import {
	DOC_SECTIONS,
	SKILLS_PAGE,
	type ShellDoc,
	docMarkdownPathOf,
	docSectionId,
	isSkillsOverview,
	skillRawPath,
} from '../shell-data.js'
import {
	createAgentRail,
	createHomeAgentSplit,
	createInstallBlock,
	createSkillRail,
	createSkillsOverviewRail,
} from './agent-rail.js'
import type { AgentAction, Ctx } from './context.js'
import { copyButtons, copyText, h, icon } from './dom.js'
import { editorActionTitle } from './editor.js'
import { prefersReducedMotion } from './focus.js'
import { buildTocEntries, trackOutline } from './outline.js'
import type { SpecimenSourceLoader } from './sources.js'
import { activateDeferredFrame, createSpecimen, isDeferredFrame } from './specimen.js'

export const noAgentActions = (): AgentAction[] => []

interface RenderedDoc {
	layout: HTMLElement
	inline: HTMLElement | null
	applyLayout: (previewWidths: Map<string, number>) => void
	syncOutline: (preferredId?: string) => void
	agentActions: () => AgentAction[]
	clearPending: (explicitId?: string) => void
	releasePending: () => void
	focusTarget: () => string | null
	resetFocusOutline: (id: string) => void
	stepSection: (delta: number) => boolean
	hasSections: () => boolean
}

export function renderDoc(
	ctx: Ctx,
	doc: ShellDoc,
	mount: HTMLElement,
	stage: HTMLElement,
	docView: HTMLElement,
	cleanups: (() => void)[],
	isWorkbenchGuarded: () => boolean,
	sourceLoader: SpecimenSourceLoader,
): RenderedDoc {
	const article =
		mount.querySelector<HTMLElement>('article.glimpse-doc, article#glimpse-doc') ??
		h('article', { class: 'glimpse-doc' })
	article.classList.add('prose')
	const fences = article.querySelectorAll('pre:not(.specimen-source) > code')
	if (fences.length) {
		const { status, makeCopyButton } = copyButtons(cleanups)
		for (const code of fences) {
			const pre = code.parentElement
			if (!pre || pre.closest('[data-glimpse-example]')) continue
			const { button } = makeCopyButton(
				'Copy',
				'copy',
				'button small ghost',
				() => code.textContent ?? '',
				'Copy code',
				() => 'Code copied to clipboard',
			)
			pre.before(h('div', { class: 'code-fence-actions' }, button))
		}
		article.append(status)
	}
	const ssrHeader = mount.querySelector<HTMLElement>(
		'.doc-header[data-glimpse-ssr-header], .home-hero[data-glimpse-ssr-header]',
	)
	let titleId: string | null = null
	if (ssrHeader) {
		titleId = ssrHeader.querySelector<HTMLElement>('h1.doc-title, h1.home-title')?.id || null
	} else {
		const heading = article.querySelector('h1')
		titleId = heading && heading === article.firstElementChild ? heading.id || null : null
		if (heading && heading === article.firstElementChild) heading.remove()
	}
	let seenLive = false
	const createdSpecimens: ReturnType<typeof createSpecimen>[] = []
	for (const placeholder of article.querySelectorAll<HTMLElement>('[data-glimpse-example]')) {
		const id = placeholder.dataset['glimpseExample'] ?? ''
		const example = Object.hasOwn(ctx.data.examples, id) ? ctx.data.examples[id] : undefined
		if (!example) continue
		const eager = !seenLive && example.primary !== null
		if (eager) seenLive = true
		const preOpenedCode = placeholder.querySelector('details.specimen-code[open]') !== null
		const specimen = createSpecimen(ctx, example, cleanups, {
			eager,
			codeOpen: preOpenedCode,
			existingEl: placeholder,
			loadDocSources: () => sourceLoader.loadDocSources(example.doc),
			hasLoadedSource: fw => sourceLoader.hasLoadedSource(example.id, fw),
			sourceError: () => sourceLoader.lastError?.(example.doc) ?? null,
			registerSourceSync: sync => sourceLoader.registerSourceSync(example.doc, sync),
		})
		createdSpecimens.push(specimen)
		ctx.specimens.set(id, specimen)
		if (specimen.el !== placeholder) placeholder.replaceWith(specimen.el)
	}

	const deferredFrames = createdSpecimens
		.map(s => s.iframe)
		.filter((frame): frame is HTMLIFrameElement => frame !== null && isDeferredFrame(frame))
	if (deferredFrames.length > 0) {
		let targetHash = ''
		if (location.hash.length > 1) {
			try {
				targetHash = decodeURIComponent(location.hash.slice(1))
			} catch {}
		}
		if (targetHash) {
			const targeted = ctx.specimens.get(targetHash)?.iframe
			if (targeted && isDeferredFrame(targeted)) {
				activateDeferredFrame(targeted, true)
			}
		}
		const warmBatch = (limit: number) => {
			let activated = 0
			for (const frame of deferredFrames) {
				if (activated >= limit) break
				if (!isDeferredFrame(frame)) continue
				activateDeferredFrame(frame, true)
				activated++
			}
		}
		let warmedInitial = false
		let disposed = false
		let fallbackTimer: ReturnType<typeof setTimeout> | undefined
		let observer: IntersectionObserver | undefined
		const startWarming = () => {
			if (disposed || warmedInitial) return
			warmedInitial = true
			if (fallbackTimer !== undefined) {
				clearTimeout(fallbackTimer)
				fallbackTimer = undefined
			}
			if (document.documentElement.dataset['glimpseWarmed'] !== '1') {
				document.documentElement.dataset['glimpseWarmed'] = '1'
				warmBatch(4)
			}
			if (typeof IntersectionObserver === 'function') {
				const frameByEl = new Map<Element, HTMLIFrameElement>()
				observer = new IntersectionObserver(
					entries => {
						for (const entry of entries) {
							if (!entry.isIntersecting) continue
							const frame = frameByEl.get(entry.target)
							if (frame) activateDeferredFrame(frame, true)
							observer?.unobserve(entry.target)
						}
					},
					{ root: stage, rootMargin: '1600px 0px' },
				)
				for (const specimen of createdSpecimens) {
					const frame = specimen.iframe
					if (!frame || !isDeferredFrame(frame)) continue
					frameByEl.set(specimen.el, frame)
					observer.observe(specimen.el)
				}
			}
		}
		cleanups.push(() => {
			disposed = true
			observer?.disconnect()
		})
		const firstLiveFrame = createdSpecimens.find(s => s.iframe !== null)?.iframe ?? null
		if (!firstLiveFrame || ctx.bridge.info(firstLiveFrame)?.ready) {
			queueMicrotask(startWarming)
		} else {
			const offReady = ctx.bridge.listen(firstLiveFrame, msg => {
				if (msg.type === 'glimpse:ready') {
					offReady()
					startWarming()
				}
			})
			cleanups.push(offReady)
			fallbackTimer = setTimeout(startWarming, 300)
			cleanups.push(() => {
				if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
			})
		}
	}

	const sourceButtons: HTMLButtonElement[] = []
	const makeSourceButton = (file: string, className: string, label = file): HTMLButtonElement => {
		const button = h(
			'button',
			{
				type: 'button',
				class: `${className} source-link`.trim(),
				onclick: () => ctx.openSource(file),
			},
			label,
		)
		sourceButtons.push(button)
		return button
	}
	for (const sourceEl of article.querySelectorAll<HTMLElement>('.glimpse-spec-source')) {
		const file = sourceEl.textContent?.trim()
		if (!file) continue
		sourceEl.replaceWith(makeSourceButton(file, sourceEl.className))
	}
	for (const linkEl of article.querySelectorAll<HTMLElement>('[data-glimpse-file]')) {
		const file = linkEl.dataset['glimpseFile']
		if (!file) continue
		linkEl.replaceWith(makeSourceButton(file, linkEl.className, linkEl.textContent ?? file))
	}

	const isHome = doc.kind === 'home'
	const skill = doc.kind === 'skill' ? doc.skill : null
	const skillsOverview = isSkillsOverview(doc)
	const skillCount = ctx.data.docs.filter(d => d.kind === 'skill' && d.skill !== null).length
	const hasSkillsOverview = ctx.data.docs.some(d => isSkillsOverview(d))
	const ssrLayout = docView.querySelector<HTMLElement>(':scope > .doc-layout')
	const ssrMain = ssrLayout?.querySelector<HTMLElement>(':scope > .doc-main') ?? null
	const reuseDocShell =
		!isHome && ssrLayout !== null && ssrMain !== null && ssrMain.contains(article)
	let docMain: HTMLElement
	let homeAgentActions: (() => AgentAction[]) | null = null
	if (isHome) {
		const home = doc.home ?? { eyebrow: null, install: null, actions: [] }
		const heroActions =
			home.actions.length > 0
				? h(
						'div',
						{ class: 'home-actions' },
						home.actions.map((action, index) => {
							if ('prompt' in action) {
								const split = createHomeAgentSplit(
									ctx,
									action.label,
									action.prompt,
									index === 0,
									`home-agent-options-${index}`,
									cleanups,
								)
								homeAgentActions ??= split.actions
								return split.el
							}
							const external = /^https?:\/\//i.test(action.href)
							return h(
								'a',
								{
									class: index === 0 ? 'button primary home-action' : 'button home-action',
									href: action.href,
									...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {}),
								},
								action.label,
							)
						}),
					)
				: null
		const heroInstall = home.install
			? createInstallBlock(home.install, 'home-install', cleanups).el
			: null
		const heroHeader = h(
			'header',
			{ class: 'home-hero', 'data-kind': 'home' },
			home.eyebrow ? h('p', { class: 'home-eyebrow' }, home.eyebrow) : null,
			h('h1', { class: 'home-title', id: titleId }, doc.title),
			doc.description ? h('p', { class: 'home-description' }, doc.description) : null,
			heroActions,
			heroInstall,
		)
		const firstBodyEl = article.firstElementChild
		const leadSpecimen =
			firstBodyEl instanceof HTMLElement && firstBodyEl.classList.contains('specimen')
				? firstBodyEl
				: null
		const stackedHero = doc.home?.heroLayout === 'stacked'
		const heroBand = leadSpecimen
			? h(
					'div',
					{
						class: 'home-hero-band',
						...(stackedHero ? { 'data-hero-layout': 'stacked' } : { 'data-split': 'true' }),
					},
					heroHeader,
					h('div', { class: 'home-hero-specimen' }, leadSpecimen),
				)
			: h('div', { class: 'home-hero-band' }, heroHeader)
		article.classList.add('home-body')
		docMain = h(
			'div',
			{ class: 'doc-main' },
			heroBand,
			article.childElementCount > 0 ? article : null,
		)
	} else {
		const docSection = DOC_SECTIONS.find(item => item.kind === doc.kind) ?? DOC_SECTIONS[0]
		const homeDoc = ctx.data.docs.find(item => item.kind === 'home')
		const sectionAnchor = docSectionId(docSection.kind)
		const hasSectionAnchor = !homeDoc || homeDoc.headings.some(item => item.id === sectionAnchor)
		const sectionHref =
			doc.kind === 'skill' && hasSkillsOverview
				? ctx.url(SKILLS_PAGE)
				: ctx.url(hasSectionAnchor ? `index.html#${sectionAnchor}` : 'index.html')
		const sourceItem = (key: string) =>
			h('div', null, h('dt', null, key), h('dd', { class: 'mono' }, makeSourceButton(doc.file, '')))
		const headerInstall = skill?.install ?? (skillsOverview ? (doc.skillsInstall ?? null) : null)
		const header = h(
			'header',
			{ class: 'doc-header', 'data-kind': doc.kind },
			h(
				'nav',
				{ class: 'breadcrumb mono', 'aria-label': 'Breadcrumb' },
				h('a', { href: ctx.url('index.html') }, ctx.data.title),
				h('span', { 'aria-hidden': 'true' }, ' / '),
				skillsOverview
					? null
					: [
							h('a', { href: sectionHref }, docSection.label),
							h('span', { 'aria-hidden': 'true' }, ' / '),
						],
				h('span', { 'aria-current': 'page' }, doc.title),
			),
			skill
				? h(
						'p',
						{ class: 'doc-eyebrow' },
						h('span', { class: 'kind-badge' }, icon('skill'), 'Agent Skill'),
						h('code', { class: 'doc-eyebrow-name' }, skill.name),
					)
				: skillsOverview
					? h(
							'p',
							{ class: 'doc-eyebrow' },
							h('span', { class: 'kind-badge' }, icon('skill'), 'Agent Skills'),
							h(
								'span',
								{ class: 'doc-eyebrow-name' },
								`${skillCount} ${skillCount === 1 ? 'skill' : 'skills'}`,
							),
						)
					: null,
			h('h1', { class: 'doc-title', id: titleId }, doc.title),
			doc.description ? h('p', { class: 'doc-description' }, doc.description) : null,
			headerInstall ? createInstallBlock(headerInstall, 'doc-skill-install', cleanups).el : null,
			h(
				'dl',
				{ class: 'meta-strip' },
				skill
					? [
							skill.license
								? h('div', null, h('dt', null, 'license'), h('dd', null, skill.license))
								: null,
							h(
								'div',
								null,
								h('dt', null, 'raw'),
								h(
									'dd',
									{ class: 'mono' },
									h(
										'a',
										{ class: 'source-link', href: ctx.url(skillRawPath(skill.name)) },
										'SKILL.md',
									),
								),
							),
						]
					: skillsOverview
						? [
								h(
									'div',
									null,
									h('dt', null, 'raw'),
									h(
										'dd',
										{ class: 'mono' },
										h(
											'a',
											{ class: 'source-link', href: ctx.url(docMarkdownPathOf(doc)) },
											'Markdown',
										),
									),
								),
							]
						: doc.meta.map(([key, value]) =>
								h('div', null, h('dt', null, key), h('dd', null, value)),
							),
				doc.file ? sourceItem('source') : null,
			),
		)
		if (reuseDocShell) {
			const existingDocHeader = ssrMain.querySelector(':scope > header.doc-header')
			if (existingDocHeader) existingDocHeader.replaceWith(header)
			else ssrMain.prepend(header)
			docMain = ssrMain
		} else {
			docMain = h('div', { class: 'doc-main' }, header, article)
		}
	}
	const syncSourceTitles = () => {
		const state = ctx.store.get()
		const title = editorActionTitle(state.editor, state.editorTemplate, ctx.editorRoot())
		for (const button of sourceButtons) button.title = title
	}
	cleanups.push(ctx.store.subscribe(syncSourceTitles))
	syncSourceTitles()

	const tocEntries = buildTocEntries(docMain, doc, ctx)
	const agentRail = isHome
		? null
		: skill
			? createSkillRail(ctx, doc, skill, cleanups)
			: skillsOverview
				? createSkillsOverviewRail(ctx, doc, cleanups)
				: createAgentRail(ctx, doc, article, cleanups, () =>
						sourceLoader.isDocLoaded(doc.id) ? undefined : sourceLoader.loadDocSources(doc.id),
					)

	const {
		outline,
		syncOutline,
		selectSectionById,
		clearPending,
		releasePending,
		focusTarget,
		resetFocusOutline,
		stepSection,
		hasSections,
	} = trackOutline(ctx, doc, tocEntries, agentRail, stage, docView, cleanups, isWorkbenchGuarded)
	enhanceHeadingAnchors(article, ctx, cleanups, selectSectionById)
	const aside = agentRail ? h('div', { class: 'doc-aside' }, outline?.el, agentRail.el) : null
	let layout: HTMLElement
	if (reuseDocShell && aside) {
		const existingAside = ssrLayout.querySelector(':scope > .doc-aside, :scope > aside.agent-rail')
		if (existingAside) existingAside.replaceWith(aside)
		else ssrLayout.append(aside)
		layout = ssrLayout
	} else {
		layout = h('div', { class: isHome ? 'doc-layout home' : 'doc-layout' }, docMain, aside)
	}

	return {
		layout,
		inline: outline?.inline ?? null,
		applyLayout(previewWidths) {
			applyDocLayout(doc, layout, stage, previewWidths)
			if (aside) outline?.setInline(layout.dataset['aside'] === 'dropped', aside)
		},
		syncOutline,
		agentActions: agentRail?.actions ?? homeAgentActions ?? noAgentActions,
		clearPending,
		releasePending,
		focusTarget,
		resetFocusOutline,
		stepSection,
		hasSections,
	}
}

function enhanceHeadingAnchors(
	article: HTMLElement,
	ctx: Ctx,
	cleanups: (() => void)[],
	selectSectionById: (id: string) => boolean,
): void {
	const headings = [...article.querySelectorAll<HTMLElement>('h2[id], h3[id], h4[id]')].filter(
		heading => !heading.closest('.specimen') && !heading.querySelector('.heading-anchor'),
	)
	if (headings.length === 0) return
	const status = h('span', { class: 'sr-only', role: 'status' })
	article.append(status)
	const timers = new Set<ReturnType<typeof setTimeout>>()
	cleanups.push(() => {
		for (const timer of timers) clearTimeout(timer)
		timers.clear()
	})
	for (const heading of headings) {
		const id = heading.id
		if (!id) continue
		const label = heading.textContent?.replace(/\s+/g, ' ').trim() || id
		const hash = `#${encodeURIComponent(id)}`
		const check = icon('check')
		check.classList.add('copy-check')
		let resetTimer: ReturnType<typeof setTimeout> | undefined
		const anchor = h(
			'a',
			{
				class: 'heading-anchor',
				href: hash,
				'aria-label': `Copy link to ${label}`,
				title: 'Copy link to section',
				onclick: (event: Event) => {
					if (
						event instanceof MouseEvent &&
						(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
					) {
						return
					}
					event.preventDefault()
					const permalink = new URL(hash, location.href).href
					if (!selectSectionById(id)) {
						if (location.hash !== hash) history.pushState(history.state, '', hash)
						heading.scrollIntoView({
							block: 'start',
							behavior: prefersReducedMotion(ctx.store) ? 'instant' : 'smooth',
						})
					}
					void (async () => {
						try {
							await copyText(permalink)
						} catch {
							if (status.isConnected) status.textContent = 'Could not copy link to clipboard'
							return
						}
						if (!anchor.isConnected) return
						anchor.dataset['copied'] = 'true'
						status.textContent = `Link to ${label} copied to clipboard`
						if (resetTimer !== undefined) {
							clearTimeout(resetTimer)
							timers.delete(resetTimer)
						}
						const timer = setTimeout(() => {
							delete anchor.dataset['copied']
							timers.delete(timer)
							resetTimer = undefined
						}, 1400)
						resetTimer = timer
						timers.add(timer)
					})()
				},
			},
			h('span', { class: 'heading-anchor-hash', 'aria-hidden': 'true' }, '#'),
			check,
		)
		heading.append(anchor)
	}
}

const BASE_CONTENT_WIDTH = 860
const HOME_CONTENT_WIDTH = 1160
const MIN_FLUID_CONTENT_WIDTH = 620
const MAX_ASIDE_WIDTH = 228
const MIN_ASIDE_WIDTH = 196
const DOC_LAYOUT_GAP = 32
const DOC_PAD_X = 96
const COMPACT_DOC_PAD_X = 32
const COMPACT_DOC_BREAKPOINT = 640
export const docPadX = (stageW: number) =>
	stageW > 0 && stageW <= COMPACT_DOC_BREAKPOINT ? COMPACT_DOC_PAD_X : DOC_PAD_X

function applyDocLayout(
	doc: ShellDoc,
	docLayout: HTMLElement,
	stage: HTMLElement,
	previewWidths: Map<string, number>,
) {
	const customMax = Math.max(0, ...previewWidths.values())
	if (doc.kind === 'home') {
		const targetHomeW = Math.max(HOME_CONTENT_WIDTH, customMax)
		const stageW = stage.clientWidth
		const resolvedW =
			stageW > 0 ? Math.min(targetHomeW, Math.max(0, stageW - DOC_PAD_X)) : targetHomeW
		docLayout.style.setProperty('--glimpse-doc-w', `${Math.floor(resolvedW)}px`)
		docLayout.style.removeProperty('--glimpse-aside-w')
		delete docLayout.dataset['aside']
		return
	}
	const targetDocW = Math.max(BASE_CONTENT_WIDTH, customMax)
	const stageW = stage.clientWidth
	if (stageW > 0) {
		const innerW = Math.max(0, stageW - docPadX(stageW))
		const minDocW = Math.max(MIN_FLUID_CONTENT_WIDTH, customMax)
		const remainingForMin = innerW - minDocW - DOC_LAYOUT_GAP
		if (remainingForMin >= MIN_ASIDE_WIDTH) {
			const asideW = Math.min(MAX_ASIDE_WIDTH, Math.floor(remainingForMin))
			const docW = Math.min(targetDocW, Math.max(minDocW, innerW - DOC_LAYOUT_GAP - asideW))
			docLayout.dataset['aside'] = 'visible'
			docLayout.style.setProperty('--glimpse-doc-w', `${Math.floor(docW)}px`)
			docLayout.style.setProperty('--glimpse-aside-w', `${asideW}px`)
		} else {
			docLayout.dataset['aside'] = 'dropped'
			docLayout.style.setProperty('--glimpse-doc-w', `${Math.min(targetDocW, innerW)}px`)
			docLayout.style.removeProperty('--glimpse-aside-w')
		}
	} else {
		docLayout.style.setProperty('--glimpse-doc-w', `${targetDocW}px`)
		docLayout.style.removeProperty('--glimpse-aside-w')
		delete docLayout.dataset['aside']
	}
}
