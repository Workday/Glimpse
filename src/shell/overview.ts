import {
	DOC_SECTIONS,
	type ShellDoc,
	type ShellSkill,
	docPageOf,
	docSectionId,
	formatComponentCardMeta,
	isSkillsOverview,
	skillBadgeText,
} from '../shell-data.js'
import type { Ctx } from './context.js'
import { h, icon } from './dom.js'

export function syncOverviewSections(root: HTMLElement, target: string): void {
	const sections = [...root.querySelectorAll<HTMLDetailsElement>('details.overview-section')]
	if (sections.length === 0) return
	const matched = target !== '' && sections.some(section => section.id === target)
	for (const section of sections) {
		section.open = matched ? section.id === target : true
	}
}

function skillMeta(skill: ShellSkill): HTMLElement {
	return h(
		'span',
		{ class: 'card-meta mono' },
		h('code', { class: 'card-name' }, skill.name),
		h(
			'span',
			{ class: 'card-badge', 'data-installable': skill.install ? 'true' : null },
			skillBadgeText(skill.install),
		),
	)
}

export function renderOverview(ctx: Ctx): HTMLElement {
	const { data } = ctx
	const frameworks = (doc: ShellDoc) =>
		doc.examples.flatMap(id => data.examples[id]?.variants.map(v => v.framework) ?? [])
	const componentMeta = (doc: ShellDoc) =>
		h(
			'span',
			{ class: 'card-meta mono' },
			formatComponentCardMeta(doc.examples.length, frameworks(doc)),
		)
	const sections = DOC_SECTIONS.map(section => ({
		...section,
		docs: data.docs.filter(doc => doc.kind === section.kind && !isSkillsOverview(doc)),
	})).filter(section => section.docs.length > 0)
	return h(
		'div',
		{ class: 'doc-layout overview' },
		h(
			'div',
			{ class: 'doc-main' },
			h('header', { class: 'doc-header' }, h('h1', { class: 'doc-title' }, data.title)),
			sections.length === 0
				? h(
						'p',
						{ class: 'empty' },
						'No docs found. Add a *.glimpse.md file or a skills/<name>/SKILL.md.',
					)
				: sections.map(section => {
						const id = docSectionId(section.kind)
						return h(
							'details',
							{ class: 'overview-section', id, open: true },
							h(
								'summary',
								{ class: 'overview-summary' },
								icon('chevron'),
								h('h2', { class: 'overview-heading', id: `${id}-heading` }, section.label),
								h('span', { class: 'overview-count mono' }, String(section.docs.length)),
							),
							h(
								'ul',
								{ class: 'cards', role: 'list' },
								section.docs.map(doc =>
									h(
										'li',
										null,
										h(
											'a',
											{ class: 'card', href: ctx.url(docPageOf(doc)), 'data-kind': doc.kind },
											h('span', { class: 'card-title' }, doc.title),
											doc.description
												? h('span', { class: 'card-description' }, doc.description)
												: null,
											doc.skill ? skillMeta(doc.skill) : componentMeta(doc),
										),
									),
								),
							),
						)
					}),
		),
	)
}
