import type { PropsPayload } from '../runtime/protocol.js'
import type { Ctx, Specimen } from './context.js'
import { h } from './dom.js'
import type { EphemeralEdit } from './playground.js'
import type { WorkbenchApi } from './tools.js'

interface Remix {
	framework: string
	before: PropsPayload
	edit: EphemeralEdit | null
	agentEdit?: EphemeralEdit
	applied: PropsPayload
}

const key = (s: Specimen, fw: string) => s.example.id + ':' + fw
const snapshot = (s: Specimen, fw: string): Remix => ({
	framework: fw,
	before: s.propOverrides(fw),
	edit: s.ephemeral(fw),
	applied: {},
})

export function createRemixes(ctx: Ctx, api: WorkbenchApi) {
	const changes = new Map<string, Remix>()
	const agent: WorkbenchApi = {
		...api,
		async setControls(id, props) {
			const s = ctx.specimens.get(id)
			const fw = s?.liveFramework
			if (!s || !fw) return api.setControls(id, props)
			const previous = changes.get(key(s, fw))
			const original = s.propOverrides(fw)
			const result = await api.setControls(id, props)
			const remix = changes.get(key(s, fw)) ?? previous ?? snapshot(s, fw)
			for (const [name, value] of Object.entries(props)) {
				if (!previous || !Object.hasOwn(previous.applied, name)) {
					const prior = original[name]
					if (prior !== undefined) remix.before[name] = prior
					else delete remix.before[name]
				}
				remix.applied[name] = value
			}
			changes.set(key(s, fw), remix)
			return result
		},
		async editExample(id, source, options) {
			const s = ctx.specimens.get(id)
			const fw = options?.framework ?? s?.liveFramework
			if (!s || !fw) return ctx.editExample(id, source, options)
			const before = changes.get(key(s, fw)) ?? snapshot(s, fw)
			const result = await ctx.editExample(id, source, options)
			const edit = s.ephemeral(fw)
			if (
				edit &&
				(edit.source !== (before.edit?.source ?? s.baseSource(fw)) ||
					edit.css !== (before.edit?.css ?? ''))
			) {
				const remix = changes.get(key(s, fw)) ?? before
				remix.agentEdit = edit
				changes.set(key(s, fw), remix)
			}
			return result
		},
	}
	const current = (s: Specimen) => {
		const fw = s.liveFramework
		if (!fw) return undefined
		const item = changes.get(key(s, fw))
		if (!item) return undefined
		const props = s.propOverrides()
		const applied = Object.fromEntries(
			Object.entries(item.applied).filter(([name, value]) => {
				const fallback = s.liveVariant()?.controls.find(c => c.name === name)?.default
				const original = Object.hasOwn(item.before, name) ? item.before[name] : fallback
				return props[name] === value && value !== original
			}),
		)
		const agentEdit =
			item.agentEdit && item.agentEdit === s.ephemeral(fw) ? item.agentEdit : undefined
		if (Object.keys(applied).length || agentEdit) {
			const live: Remix = {
				framework: fw,
				before: item.before,
				edit: item.edit,
				applied,
				...(agentEdit ? { agentEdit } : {}),
			}
			changes.set(key(s, fw), live)
			return live
		}
		changes.delete(key(s, fw))
		return undefined
	}
	const error = h('span', { role: 'alert' })
	const keep = h('button', { type: 'button', class: 'button small' }, 'Keep')
	const revert = h('button', { type: 'button', class: 'button small primary' }, 'Revert')
	const pill = h(
		'div',
		{ class: 'focus-remix', hidden: true, role: 'status' },
		h('strong', null, 'Agent remix'),
		' · live · not saved',
		keep,
		revert,
		error,
	)
	const focusStage = () => {
		if (pill.contains(document.activeElement)) pill.closest('main')?.focus({ preventScroll: true })
	}
	const sync = () => {
		const s = ctx.active()
		pill.hidden = !s || !current(s) || !ctx.store.get().focus || ctx.store.get().stage === 'diff'
	}
	keep.addEventListener('click', () => {
		const s = ctx.active()
		if (s?.liveFramework) changes.delete(key(s, s.liveFramework))
		focusStage()
		sync()
	})
	revert.addEventListener('click', () => {
		const s = ctx.active()
		if (!s) return
		const item = current(s)
		if (!item) return
		const fw = item.framework
		error.textContent = ''
		focusStage()
		keep.disabled = revert.disabled = true
		const restore = async () => {
			const props = item.agentEdit ? { ...item.before } : s.propOverrides()
			for (const name of Object.keys(item.applied)) {
				const prior = item.before[name]
				if (prior !== undefined) props[name] = prior
				else delete props[name]
			}
			if (item.agentEdit) {
				if (item.edit) await s.applyEphemeral(item.edit)
				else await ctx.resetEdit(s.example.id)
			}
			if (s.liveFramework !== fw) return
			await s.resetProps()
			if (Object.keys(props).length && s.liveFramework === fw)
				await s.setProps(props, { external: true })
			changes.delete(key(s, fw))
		}
		void restore()
			.catch(() => {
				error.textContent = 'Could not restore preview'
			})
			.finally(() => {
				keep.disabled = revert.disabled = false
				sync()
			})
	})
	ctx.on('active', sync)
	ctx.on('calls', sync)
	ctx.on('edit', sync)
	ctx.on('overrides', sync)
	ctx.store.subscribe(sync)
	return { agent, pill }
}
