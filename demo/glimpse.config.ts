import type { GlimpseConfig } from '../dist/index.js'

export default {
	title: 'Glimpse Demo',
	description: 'Live multi-framework component workbench built with @workday/glimpse.',
	favicon: './favicon.svg',
	include: ['docs/**/*.glimpse.md'],
	css: ['./styles.css'],
	theme: {
		accent: '#ed5923',
		neutral: '#78716c',
	},
} satisfies GlimpseConfig
