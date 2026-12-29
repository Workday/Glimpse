import { isObject } from '../util.js'
import type { Control } from '../controls.js'
import { isPropName } from '../runtime/protocol.js'
import type {
	AcceptBaselinesResult,
	DevActions,
	DevDiffViewController,
	DevDiffViewHost,
	DevFeature,
	DevRuntimeHost,
	PostJsonResponse,
	Specimen,
} from './context.js'
import { glimpseDevTools } from './dev-tools.js'
import {
	type DiffEntry,
	type DiffReport,
	decodeDiffReport,
	diffEntryId,
	summarize,
} from './diff.js'
import { h, icon } from './dom.js'
import type { EphemeralEdit } from './playground.js'

const MAX_ACCEPT_BASELINE_BATCH = 500
const EPHEMERAL_JS_RE = /^\/__glimpse\/ephemeral\/[0-9a-f]{24}\.js$/
const EPHEMERAL_CSS_RE = /^\/__glimpse\/ephemeral\/[0-9a-f]{24}\.css$/

interface DevEphemeralApply {
	kind: 'apply'
	exampleId: string
	framework: string
	source: string
	css: string
	entryUrl: string
	cssUrl: string | null
	controls: Control[]
}

type DevEphemeralEvent =
	| DevEphemeralApply
	| {
			kind: 'reset'
			exampleId: string
			framework: string
	  }
	| {
			kind: 'snapshot'
			active: DevEphemeralApply[]
	  }

async function sourceHash(source: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function defaultPostJson(
	url: string,
	body: unknown,
	token?: string,
): Promise<PostJsonResponse> {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(token ? { 'X-Glimpse-Token': token } : {}),
		},
		body: JSON.stringify(body),
	})
	let data: unknown = null
	try {
		data = (await response.json()) as unknown
	} catch {}
	return { ok: response.ok, status: response.status, data }
}

function responseError(res: PostJsonResponse, fallback: string): string {
	if (
		isObject(res.data) &&
		typeof res.data['error'] === 'string' &&
		res.data['error'].trim() !== ''
	)
		return res.data['error']
	return fallback
}

function decodeControlsList(raw: unknown): Control[] {
	if (!Array.isArray(raw)) return []
	const out: Control[] = []
	for (const item of raw) {
		if (!isObject(item)) continue
		const name = item['name']
		const type = item['type']
		if (
			typeof name !== 'string' ||
			!isPropName(name) ||
			(type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'select')
		)
			continue
		const control: Control = { name, type }
		const def = item['default']
		if (typeof def === 'string' || typeof def === 'number' || typeof def === 'boolean') {
			control.default = def
		}
		const opts = item['options']
		if (
			Array.isArray(opts) &&
			opts.every(o => typeof o === 'string' || typeof o === 'number' || typeof o === 'boolean')
		) {
			control.options = opts
		}
		const desc = item['description']
		if (typeof desc === 'string' && desc.trim() !== '') {
			control.description = desc.trim()
		}
		out.push(control)
	}
	return out
}

function decodeDevEphemeralApply(raw: unknown): DevEphemeralApply | null {
	if (!isObject(raw)) return null
	const kind = raw['kind']
	const exampleId = raw['exampleId']
	const framework = raw['framework']
	if (kind !== 'apply' || typeof exampleId !== 'string' || typeof framework !== 'string') {
		return null
	}
	const source = raw['source']
	const css = raw['css']
	const entryUrl = raw['entryUrl']
	const cssUrl = raw['cssUrl']
	if (typeof source !== 'string' || typeof css !== 'string') return null
	if (typeof entryUrl !== 'string' || !EPHEMERAL_JS_RE.test(entryUrl)) return null
	if (cssUrl !== null && (typeof cssUrl !== 'string' || !EPHEMERAL_CSS_RE.test(cssUrl))) {
		return null
	}
	return {
		kind: 'apply',
		exampleId,
		framework,
		source,
		css,
		entryUrl,
		cssUrl,
		controls: decodeControlsList(raw['controls']),
	}
}

function decodeDevEphemeralEvent(raw: unknown): DevEphemeralEvent | null {
	if (!isObject(raw)) return null
	const kind = raw['kind']
	if (kind === 'snapshot') {
		const activeRaw = raw['active']
		if (!Array.isArray(activeRaw)) return null
		const active: DevEphemeralApply[] = []
		for (const item of activeRaw) {
			const parsed = decodeDevEphemeralApply(item)
			if (parsed) active.push(parsed)
		}
		return { kind: 'snapshot', active }
	}
	const exampleId = raw['exampleId']
	const framework = raw['framework']
	if (typeof exampleId !== 'string' || typeof framework !== 'string') return null
	if (kind === 'reset') return { kind: 'reset', exampleId, framework }
	return decodeDevEphemeralApply(raw)
}

function decodeAcceptedEntry(raw: unknown, report: DiffReport, fallbackId?: string): DiffEntry {
	if (fallbackId !== undefined) {
		const fromReport = report.entries.find(e => diffEntryId(e) === fallbackId)
		if (fromReport) return fromReport
	}
	if (
		isObject(raw) &&
		typeof raw['example'] === 'string' &&
		typeof raw['framework'] === 'string' &&
		typeof raw['environment'] === 'string'
	) {
		const id = `${raw['example']}::${raw['framework']}::${raw['environment']}`
		const fromReport = report.entries.find(e => diffEntryId(e) === id)
		if (fromReport) return fromReport
		return {
			example: raw['example'],
			framework: raw['framework'],
			environment: raw['environment'],
			status: raw['status'] === 'unchanged' ? 'unchanged' : 'removed',
			visual: null,
			behavior: null,
		}
	}
	throw new Error('Invalid accepted entry returned by dev server')
}

function createDevActions(host: DevRuntimeHost): DevActions {
	const { ctx } = host
	const devToken = ctx.page.dev ? ctx.page.devToken : undefined
	const postJson =
		host.postJson ?? ((target: string, body: unknown) => defaultPostJson(target, body, devToken))
	const editSeqByExample = new Map<string, number>()

	const editBases = new WeakMap<EphemeralEdit, string>()
	const applyEdit = async (specimen: Specimen, edit: EphemeralEdit) => {
		const props = await specimen.applyEphemeral(edit)
		editBases.set(edit, specimen.baseSource(edit.framework))
		return props
	}

	const syncDiffModeAfterReset = () => {
		const anyLive = [...ctx.specimens.values()].some(
			s => s.ephemeral(s.liveFramework ?? s.framework) !== null,
		)
		if (!anyLive && ctx.diff.report && ctx.diff.mode === 'live') {
			ctx.diff.mode = 'baseline'
		}
		ctx.emit('diff')
	}

	const applyRemote = (msg: DevEphemeralApply) => {
		const specimen = ctx.specimens.get(msg.exampleId)
		if (!specimen?.iframe) return
		void (async () => {
			try {
				await applyEdit(specimen, {
					framework: msg.framework,
					source: msg.source,
					css: msg.css,
					entryUrl: msg.entryUrl,
					cssUrl: msg.cssUrl,
					controls: msg.controls,
				})
				if (!ctx.diff.report) ctx.diff.mode = 'live'
				ctx.emit('diff')
			} catch {}
		})()
	}

	const handleDevEphemeral = (raw: unknown) => {
		const msg = decodeDevEphemeralEvent(raw)
		if (!msg) return
		if (msg.kind === 'snapshot') {
			const activeKeys = new Set(msg.active.map(item => `${item.exampleId}\0${item.framework}`))
			for (const item of msg.active) applyRemote(item)
			for (const [id, specimen] of ctx.specimens) {
				const fw = specimen.liveFramework ?? specimen.framework
				if (specimen.ephemeral(fw) !== null && !activeKeys.has(`${id}\0${fw}`)) {
					void (async () => {
						try {
							await specimen.resetEphemeral(fw)
							syncDiffModeAfterReset()
						} catch {}
					})()
				}
			}
			return
		}
		const specimen = ctx.specimens.get(msg.exampleId)
		if (!specimen) return
		if (msg.kind === 'reset') {
			void (async () => {
				try {
					await specimen.resetEphemeral(msg.framework)
					syncDiffModeAfterReset()
				} catch {}
			})()
			return
		}
		applyRemote(msg)
	}

	const onDevEphemeral = (event: Event) => {
		if (event instanceof CustomEvent) handleDevEphemeral(event.detail)
	}

	return {
		async editExample(example, source, editOptions = {}) {
			const specimen = ctx.specimens.get(example)
			if (!specimen?.iframe) throw new Error('Open the example first (glimpse_open_example)')
			const targetFramework = editOptions.framework ?? specimen.liveFramework ?? specimen.framework
			ctx.setActive(example)
			const seq = (editSeqByExample.get(example) ?? 0) + 1
			editSeqByExample.set(example, seq)
			const css = editOptions.css ?? ''
			const response = await postJson('/__glimpse/ephemeral', {
				exampleId: example,
				framework: targetFramework,
				source,
				...(css !== '' ? { css } : {}),
			})
			if (editSeqByExample.get(example) !== seq) {
				throw new Error('Preview update was superseded')
			}
			if (!response.ok || !isObject(response.data)) {
				throw new Error(responseError(response, 'Failed to compile edited source'))
			}
			const entryUrl = response.data['entryUrl']
			const cssUrl = response.data['cssUrl']
			if (
				typeof entryUrl !== 'string' ||
				(cssUrl !== null && cssUrl !== undefined && typeof cssUrl !== 'string')
			) {
				throw new Error('Invalid ephemeral compile response from dev server')
			}
			const controls = decodeControlsList(response.data['controls'])
			const props = await applyEdit(specimen, {
				framework: targetFramework,
				source,
				css,
				entryUrl,
				cssUrl: cssUrl ?? null,
				controls,
			})
			if (!ctx.diff.report) ctx.diff.mode = 'live'
			ctx.emit('diff')
			return {
				example,
				framework: targetFramework,
				entryUrl,
				cssUrl: cssUrl ?? null,
				controls,
				props,
			}
		},

		async resetEdit(example) {
			const specimen = example ? ctx.specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('No active example')
			const fw = specimen.liveFramework ?? specimen.framework
			const response = await postJson('/__glimpse/ephemeral', {
				exampleId: specimen.example.id,
				framework: fw,
				reset: true,
			})
			if (!response.ok) throw new Error(responseError(response, 'Failed to reset edited source'))
			await specimen.resetEphemeral(fw)
			syncDiffModeAfterReset()
		},

		async saveEdit(example) {
			const specimen = example ? ctx.specimens.get(example) : ctx.active()
			if (!specimen) throw new Error('No active example')
			const fw = specimen.liveFramework ?? specimen.framework
			const edit = specimen.ephemeral(fw)
			const baseSource = specimen.baseSource(fw)
			const variant = specimen.example.variants.find(v => v.framework === fw)
			if (!edit || edit.source === baseSource) {
				return { ok: true, file: variant?.file ?? '' }
			}
			const response = await postJson('/__glimpse/save-source', {
				exampleId: specimen.example.id,
				framework: fw,
				source: edit.source,
				expectedBaseHash: await sourceHash(editBases.get(edit) ?? baseSource),
			})
			if (!response.ok || !isObject(response.data) || typeof response.data['file'] !== 'string') {
				throw new Error(responseError(response, 'Failed to save source file'))
			}
			specimen.markSaved(fw, edit.source)
			return { ok: true, file: response.data['file'] }
		},

		async acceptBaseline(entryId) {
			const response = await postJson('/__glimpse/accept-baseline', { id: entryId })
			if (!response.ok || !isObject(response.data)) {
				throw new Error(responseError(response, 'Failed to accept baseline'))
			}
			const nextReport = decodeDiffReport(response.data['report'])
			if (!nextReport) throw new Error('Invalid diff report returned by dev server')
			host.applyAcceptedReport(nextReport)
			const accepted = decodeAcceptedEntry(response.data['accepted'], nextReport, entryId)
			return { accepted, report: nextReport, counts: summarize(nextReport) }
		},

		async acceptBaselines(entryIds): Promise<AcceptBaselinesResult> {
			const uniqueIds = [...new Set(entryIds)]
			if (uniqueIds.length === 0) {
				throw new Error('At least one diff entry id is required')
			}
			const accepted: DiffEntry[] = []
			let latestReport: DiffReport | null = null
			for (let offset = 0; offset < uniqueIds.length; offset += MAX_ACCEPT_BASELINE_BATCH) {
				const chunk = uniqueIds.slice(offset, offset + MAX_ACCEPT_BASELINE_BATCH)
				const response = await postJson('/__glimpse/accept-baseline', { ids: chunk })
				if (!response.ok || !isObject(response.data)) {
					throw new Error(responseError(response, 'Failed to accept baselines'))
				}
				const nextReport = decodeDiffReport(response.data['report'])
				if (!nextReport) throw new Error('Invalid diff report returned by dev server')
				host.applyAcceptedReport(nextReport)
				latestReport = nextReport
				const rawAccepted = response.data['accepted']
				if (!Array.isArray(rawAccepted)) {
					throw new Error('Invalid accepted entries returned by dev server')
				}
				for (let i = 0; i < rawAccepted.length; i++) {
					accepted.push(decodeAcceptedEntry(rawAccepted[i], nextReport, chunk[i]))
				}
			}
			if (!latestReport) throw new Error('Failed to accept baselines')
			return { accepted, report: latestReport, counts: summarize(latestReport) }
		},

		mountSync(cleanups) {
			window.addEventListener('glimpse:dev-ephemeral', onDevEphemeral)
			cleanups.push(() => {
				window.removeEventListener('glimpse:dev-ephemeral', onDevEphemeral)
				Reflect.deleteProperty(window, '__glimpseEphemeralMounted')
			})
			Reflect.set(window, '__glimpseEphemeralMounted', true)
			const buffered: unknown = Reflect.get(window, '__glimpseEphemerals')
			if (Array.isArray(buffered) && buffered.length > 0) {
				const items = buffered.splice(0, buffered.length)
				for (const item of items) handleDevEphemeral(item)
			}
		},
	}
}

function createDiffViewController(host: DevDiffViewHost): DevDiffViewController {
	const { ctx, actions, metaRow } = host
	let activeEntry: DiffEntry | null = null
	let accepting = false

	const acceptFeedback = h('span', {
		class: 'diff-accept-feedback mono',
		role: 'status',
		'aria-live': 'polite',
		hidden: true,
	})
	const acceptError = h('p', { class: 'panel-error', role: 'alert', hidden: true })
	const acceptButton = h(
		'button',
		{
			type: 'button',
			class: 'button primary small',
			'data-accept-baseline': '',
			hidden: true,
		},
		icon('check'),
		h('span', null, 'Accept baseline'),
	)
	actions.prepend(acceptButton)
	metaRow.append(acceptFeedback)
	metaRow.after(acceptError)

	acceptButton.addEventListener('click', () => {
		const target = activeEntry
		if (!target || accepting) return
		accepting = true
		acceptButton.disabled = true
		acceptError.hidden = true
		acceptError.textContent = ''
		acceptFeedback.hidden = false
		acceptFeedback.textContent = 'Accepting…'
		void (async () => {
			try {
				await ctx.acceptBaseline(diffEntryId(target))
				acceptFeedback.hidden = false
				acceptFeedback.textContent = 'Baseline accepted'
			} catch (error) {
				acceptFeedback.hidden = true
				acceptError.hidden = false
				acceptError.textContent = error instanceof Error ? error.message : String(error)
			} finally {
				accepting = false
				acceptButton.disabled = false
			}
		})()
	})

	return {
		updateBaselineAccept(entry) {
			const previousId = activeEntry ? diffEntryId(activeEntry) : null
			const currentId = entry ? diffEntryId(entry) : null
			activeEntry = entry
			if (previousId !== currentId) {
				acceptFeedback.hidden = true
				acceptFeedback.textContent = ''
				acceptError.hidden = true
				acceptError.textContent = ''
			}
			acceptButton.hidden = !entry || entry.status === 'unchanged'
		},
	}
}

export function createDevFeature(): DevFeature {
	let acceptAllBusy = false
	let currentAcceptAll: {
		button: HTMLButtonElement
		label: HTMLElement
		count: number
		statusBanner: HTMLElement
	} | null = null
	return {
		createActions: createDevActions,
		createTools: glimpseDevTools,
		exampleArgs: {
			glimpse_accept_baseline: ctx => {
				const selected = ctx.diff.selected ?? ctx.diffEntries().find(e => e.status !== 'unchanged')
				return { id: selected ? diffEntryId(selected) : '' }
			},
		},
		createBaselineAcceptAllButton({ ctx, entries, statusBanner }) {
			if (entries.length <= 1) {
				currentAcceptAll = null
				return null
			}
			const ids = entries.map(diffEntryId)
			const label = h('span', null, acceptAllBusy ? 'Accepting…' : `Accept all (${ids.length})`)
			const button = h(
				'button',
				{
					type: 'button',
					class: 'button primary small',
					disabled: acceptAllBusy,
					'data-accept-baseline-all': '',
					'aria-label': `Accept all ${ids.length} changed baselines in current scope`,
				},
				icon('check'),
				label,
			)
			currentAcceptAll = { button, label, count: ids.length, statusBanner }
			button.addEventListener('click', () => {
				if (acceptAllBusy) return
				acceptAllBusy = true
				button.disabled = true
				label.textContent = 'Accepting…'
				statusBanner.hidden = true
				statusBanner.textContent = ''
				void (async () => {
					try {
						await ctx.acceptBaselines(ids)
						acceptAllBusy = false
						if (currentAcceptAll) {
							currentAcceptAll.button.disabled = false
							currentAcceptAll.label.textContent = `Accept all (${currentAcceptAll.count})`
						}
					} catch (error: unknown) {
						acceptAllBusy = false
						const target = currentAcceptAll ?? { button, label, count: ids.length, statusBanner }
						target.button.disabled = false
						target.label.textContent = `Accept all (${target.count})`
						target.statusBanner.textContent = error instanceof Error ? error.message : String(error)
						target.statusBanner.hidden = false
					}
				})()
			})
			return button
		},
		createBaselineAcceptItemButton({ ctx, entry, exampleTitle, statusBanner }) {
			return h(
				'button',
				{
					type: 'button',
					class: 'button ghost small diff-item-accept',
					'data-accept-baseline-item': diffEntryId(entry),
					'aria-label': `Accept baseline for ${exampleTitle} (${entry.framework}, ${entry.environment})`,
					onclick: (event: Event) => {
						event.stopPropagation()
						const target = event.currentTarget
						if (target instanceof HTMLButtonElement) target.disabled = true
						void ctx.acceptBaseline(diffEntryId(entry)).catch((error: unknown) => {
							if (target instanceof HTMLButtonElement) target.disabled = false
							statusBanner.textContent = error instanceof Error ? error.message : String(error)
							statusBanner.hidden = false
						})
					},
				},
				'Accept',
			)
		},
		createDiffViewController,
	}
}
