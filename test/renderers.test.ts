// @vitest-environment happy-dom
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import React, { createContext, useContext } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadConfig } from '../src/config.js'
import {
	type PreviewModule,
	definePreview,
	normalizePreviewModule,
} from '../src/renderers/contract.js'

import reactRenderer from '../src/renderers/react.js'
import { createCanvas } from '../src/runtime/canvas.js'
import type { CanvasMessage } from '../src/runtime/protocol.js'

import { createProject } from './helpers.js'

function must<T>(value: T | null | undefined): T {
	if (value === undefined || value === null) {
		throw new Error('Expected value to be defined')
	}
	return value
}

function reactDivWrapper({ children }: { children?: React.ReactNode }) {
	return React.createElement('div', null, children)
}

afterEach(() => {
	window.location.hash = ''
	document.body.replaceChildren()
})

function isEnvSyncState(msg: CanvasMessage): boolean {
	return msg.type === 'glimpse:state' && msg.requestId === 'env-sync'
}

class MessageHost {
	private waiters: Array<{
		match: (msg: CanvasMessage) => boolean
		resolve: (msg: CanvasMessage) => void
	}> = []

	postMessage(message: CanvasMessage): void {
		const idx = this.waiters.findIndex(w => w.match(message))
		if (idx !== -1) {
			const [waiter] = this.waiters.splice(idx, 1)
			waiter?.resolve(message)
		}
	}

	next(match: (msg: CanvasMessage) => boolean): Promise<CanvasMessage> {
		return new Promise(resolve => {
			this.waiters.push({ match, resolve })
		})
	}

	send(data: unknown): void {
		const event = new MessageEvent('message', { data, origin: window.location.origin })
		Object.defineProperty(event, 'source', { value: this })
		window.dispatchEvent(event)
	}
}

describe('preview wrapper hook', () => {
	it('normalizes default React components, definePreview objects, and named exports', () => {
		expect(normalizePreviewModule({ default: reactDivWrapper })?.wrapReact).toBe(reactDivWrapper)

		const setup = vi.fn<() => void>()
		const defined = definePreview({ wrapReact: reactDivWrapper, setup })
		expect(normalizePreviewModule({ default: defined })?.wrapReact).toBe(reactDivWrapper)
		expect(typeof normalizePreviewModule({ default: defined })?.setup).toBe('function')
		expect(typeof normalizePreviewModule({ setup })?.setup).toBe('function')
		expect(normalizePreviewModule({})).toBeUndefined()
	})

	it('wraps React examples with preview wrapReact, flows React Context, and runs setup/cleanup in canvas', async () => {
		const ThemeContext = createContext('unset')
		const setupLog: string[] = []
		const cleanupLog: string[] = []

		const preview: PreviewModule = definePreview({
			setup({ container, framework, exampleId }) {
				setupLog.push(`${framework}:${exampleId}`)
				container.dataset['wrapped'] = 'true'
				return () => {
					cleanupLog.push(`${framework}:${exampleId}`)
					delete container.dataset['wrapped']
				}
			},
			wrapReact({ children, theme, dir, framework }) {
				return React.createElement(
					ThemeContext.Provider,
					{ value: `${theme}-${dir}-${framework}` },
					React.createElement('section', { 'data-preview-wrapper': `${theme}:${dir}` }, children),
				)
			},
		})

		function Example({ label = 'Click' }: { label?: string }) {
			const ctx = useContext(ThemeContext)
			return React.createElement('button', { 'data-ctx': ctx }, label)
		}

		const host = new MessageHost()
		const stage = document.createElement('div')
		document.body.append(stage)
		window.location.hash = '#docs-button--basic/react'

		const canvas = createCanvas({
			root: stage,
			window,
			parent: host,
			routes: {
				'docs-button--basic': {
					primary: 'react',
					variants: {
						react: { entry: 'example.js', css: null, controls: [], props: { label: 'Wrapped' } },
					},
				},
			},
			preview,
			load: async () => ({ default: { renderer: reactRenderer, module: { default: Example } } }),
		})
		await canvas.mount('docs-button--basic', 'react')

		const button = must(stage.querySelector('button'))
		expect(button.textContent).toBe('Wrapped')
		expect(button.getAttribute('data-ctx')).toBe('light-ltr-react')
		expect(stage.querySelector('[data-preview-wrapper="light:ltr"]')).not.toBeNull()
		expect(stage.dataset['wrapped']).toBe('true')
		expect(setupLog).toEqual(['react:docs-button--basic'])

		host.send({ type: 'glimpse:set-env', env: { theme: 'dark', dir: 'rtl' } })
		const flushed = host.next(isEnvSyncState)
		host.send({ type: 'glimpse:get-state', requestId: 'env-sync' })
		await flushed

		expect(button.getAttribute('data-ctx')).toBe('dark-rtl-react')
		expect(stage.querySelector('[data-preview-wrapper="dark:rtl"]')).not.toBeNull()

		await canvas.dispose()
		expect(cleanupLog).toEqual(['react:docs-button--basic'])
		expect(stage.dataset['wrapped']).toBeUndefined()
	})

	it('throws when React preview.wrap returns a non-ReactNode and rejects invalid preview paths', async () => {
		const container = document.createElement('div')
		const badPreview = definePreview({
			wrap() {
				return { notAReactNode: true }
			},
		})
		await expect(async () =>
			reactRenderer.mount(
				container,
				{ default: () => React.createElement('span', null, 'ok') },
				{},
				{
					framework: 'react',
					exampleId: 'docs-btn--bad',
					theme: 'light',
					dir: 'ltr',
					preview: badPreview,
				},
			),
		).rejects.toThrow(/valid React node/i)

		const root = await createProject({
			'glimpse.config.mjs': "export default { preview: './missing.tsx' }\n",
		})
		await expect(loadConfig({ root })).rejects.toThrow(/preview file not found/i)

		const dirRoot = await createProject({
			'glimpse.config.mjs': "export default { preview: './preview-dir' }\n",
		})
		await mkdir(path.join(dirRoot, 'preview-dir'))
		await expect(loadConfig({ root: dirRoot })).rejects.toThrow(/preview must be a regular file/i)
	})
})
