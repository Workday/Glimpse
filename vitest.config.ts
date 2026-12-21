import { defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		globalSetup: ['test/global-setup.ts'],
		environment: 'node',
		environmentOptions: {
			happyDOM: {
				settings: {
					disableCSSFileLoading: true,
					disableJavaScriptFileLoading: true,
					disableIframePageLoading: true,
					handleDisabledFileLoadingAsSuccess: true,
				},
			},
		},
		maxConcurrency: 4,
		testTimeout: 20_000,
	},
})
