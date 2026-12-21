import { describe, expect, it } from 'vitest'
import {
	buildEditorUri,
	editorActionTitle,
	isValidEditorRoot,
	isValidEditorTemplate,
	siteScope,
} from '../src/shell/editor.js'

describe('local editor URIs', () => {
	it('builds preset URIs for POSIX and Windows roots and encodes special path characters', () => {
		expect(
			buildEditorUri({
				editor: 'cursor',
				template: '',
				root: '/Users/dev/code/acme/',
				file: 'packages/ui/table/lib/dataTable/DataTable.tsx',
			}),
		).toBe('cursor://file/Users/dev/code/acme/packages/ui/table/lib/dataTable/DataTable.tsx')
		expect(
			buildEditorUri({
				editor: 'vscode',
				template: '',
				root: 'C:\\Users\\Dev User\\acme\\',
				file: 'packages/ui/file #1?.tsx',
			}),
		).toBe('vscode://file/C:/Users/Dev%20User/acme/packages/ui/file%20%231%3F.tsx')
		expect(
			buildEditorUri({
				editor: 'zed',
				template: '',
				root: '/srv/acme',
				file: './packages/glimpse/src/spec-doc.ts',
			}),
		).toBe('zed://file/srv/acme/packages/glimpse/src/spec-doc.ts')
	})

	it('supports custom local app URI templates and avoids double slashes', () => {
		expect(
			buildEditorUri({
				editor: 'custom',
				template: 'idea://open?file={path}',
				root: '/Users/dev/acme',
				file: 'packages/ui/index.ts',
			}),
		).toBe('idea://open?file=/Users/dev/acme/packages/ui/index.ts')
		expect(
			buildEditorUri({
				editor: 'custom',
				template: 'subl://open?url=file://{path}',
				root: '/Users/dev/acme',
				file: 'packages/ui/index.ts',
			}),
		).toBe('subl://open?url=file:///Users/dev/acme/packages/ui/index.ts')
		expect(
			buildEditorUri({
				editor: 'custom',
				template: 'myeditor://file/{path}',
				root: '/Users/dev/acme',
				file: 'packages/ui/index.ts',
			}),
		).toBe('myeditor://file/Users/dev/acme/packages/ui/index.ts')
	})

	it('rejects blocked schemes, missing placeholders, relative roots, and path traversal', () => {
		for (const badTemplate of [
			'',
			'cursor://file/no-placeholder',
			'javascript:alert("{path}")',
			'data:text/html,{path}',
			'vbscript:{path}',
			'file://{path}',
			'https://evil.example/{path}',
			'http://evil.example/{path}',
			'cursor://file/{path}\n',
		]) {
			expect(isValidEditorTemplate(badTemplate)).toBe(false)
			expect(
				buildEditorUri({
					editor: 'custom',
					template: badTemplate,
					root: '/Users/dev/acme',
					file: 'a.ts',
				}),
			).toBeNull()
		}

		for (const badRoot of ['', 'relative/path', './repo', '/Users/dev\0/acme', '/']) {
			expect(
				buildEditorUri({
					editor: 'cursor',
					template: '',
					root: badRoot,
					file: 'a.ts',
				}),
			).toBeNull()
		}
		expect(isValidEditorRoot('relative/path')).toBe(false)
		expect(isValidEditorRoot('/Users/dev/acme')).toBe(true)
		expect(isValidEditorRoot('C:\\code\\acme')).toBe(true)

		for (const badFile of [
			'',
			'/etc/passwd',
			'\\windows\\system32',
			'C:/secret.txt',
			'../outside.ts',
			'a/../../outside.ts',
			'bad\nfile.ts',
		]) {
			expect(
				buildEditorUri({
					editor: 'cursor',
					template: '',
					root: '/Users/dev/acme',
					file: badFile,
				}),
			).toBeNull()
		}
	})

	it('scopes site roots by base path and reports actionable link titles', () => {
		expect(siteScope('../', '/org/acme/docs/charts.html')).toBe('/org/acme/')
		expect(siteScope('/org/acme/', '/org/acme/docs/charts.html')).toBe('/org/acme/')
		expect(siteScope('../', '/other/repo/docs/button.html')).toBe('/other/repo/')
		expect(siteScope('../', '/docs/button.html')).toBe('/')

		expect(editorActionTitle(null, '', '/Users/dev/acme')).toBe('Configure local editor')
		expect(editorActionTitle('cursor', '', '')).toBe('Configure local editor')
		expect(editorActionTitle('cursor', '', '/Users/dev/acme')).toBe('Open in Cursor')
		expect(editorActionTitle('vscode', '', '/Users/dev/acme')).toBe('Open in VS Code')
		expect(editorActionTitle('zed', '', '/Users/dev/acme')).toBe('Open in Zed')
		expect(editorActionTitle('custom', 'idea://open?file={path}', '/Users/dev/acme')).toBe(
			'Open in editor',
		)
		expect(editorActionTitle('custom', 'javascript:{path}', '/Users/dev/acme')).toBe(
			'Configure local editor',
		)
	})
})
