import type { A11yReport } from '../runtime/protocol.js'
import { BridgeTimeoutError } from './bridge.js'
import type { A11yState, Ctx } from './context.js'

export function createAudits(ctx: Ctx) {
	const { store, specimens, bridge } = ctx
	const a11yByExample = new Map<string, A11yState>()
	let a11ySeq = 0
	let a11yTimer: ReturnType<typeof setTimeout> | null = null
	const clearA11yTimer = () => {
		if (a11yTimer !== null) {
			clearTimeout(a11yTimer)
			a11yTimer = null
		}
	}
	const scheduleA11y = (delay = 180) => {
		clearA11yTimer()
		if (store.get().drawer !== 'a11y') return
		const active = ctx.active()
		if (!active?.iframe) return
		const target = active.example.id
		a11yTimer = setTimeout(() => {
			a11yTimer = null
			if (store.get().drawer !== 'a11y' || store.get().active !== target) return
			void ctx.runA11y(target).catch(() => {})
		}, delay)
	}

	const invalidateA11y = (all = false) => {
		if (store.get().drawer === 'a11y') {
			scheduleA11y(220)
			return
		}
		if (all) {
			if (a11yByExample.size === 0 && ctx.a11y === null) return
			a11yByExample.clear()
			ctx.a11y = null
			ctx.emit('a11y')
			return
		}
		const id = store.get().active
		if (!id || !a11yByExample.delete(id)) return
		if (ctx.a11y?.example === id) {
			ctx.a11y = null
			ctx.emit('a11y')
		}
	}

	const runA11y: Ctx['runA11y'] = async example => {
		const specimen = example ? specimens.get(example) : ctx.active()
		if (!specimen?.iframe) throw new Error('No live example is active')
		const id = specimen.example.id
		const seq = ++a11ySeq
		const prior = a11yByExample.get(id)
		const pending: A11yState = {
			example: id,
			framework: specimen.framework,
			running: true,
			report: prior?.example === id ? prior.report : null,
			error: null,
		}
		a11yByExample.set(id, pending)
		if (store.get().active === id) {
			ctx.a11y = pending
			ctx.emit('a11y')
		}
		try {
			await specimen.ready()
			if (!specimen.iframe) throw new Error('Preview is not mounted')
			const report: A11yReport = await bridge.audit(specimen.iframe)
			const done: A11yState = {
				example: id,
				framework: specimen.framework,
				running: false,
				report,
				error: null,
			}
			a11yByExample.set(id, done)
			if (seq === a11ySeq && store.get().active === id) {
				ctx.a11y = done
				ctx.emit('a11y')
			}
			return report
		} catch (error) {
			if (error instanceof BridgeTimeoutError) specimen.recreate()
			const message = error instanceof Error ? error.message : String(error)
			const failed: A11yState = {
				example: id,
				framework: specimen.framework,
				running: false,
				report: null,
				error: message,
			}
			a11yByExample.set(id, failed)
			if (seq === a11ySeq && store.get().active === id) {
				ctx.a11y = failed
				ctx.emit('a11y')
			}
			throw error
		}
	}

	return {
		forExample: (example: string) => a11yByExample.get(example) ?? null,
		scheduleA11y,
		clearA11yTimer,
		invalidateA11y,
		runA11y,
	}
}
