// Behavioral specification catalog rendered via `glimpse-spec` in Disclosure.glimpse.md.
declare function describe(name: string, fn: () => void): void
declare function it(name: string, fn: () => void): void

describe('Disclosure', () => {
	describe('toggle behavior', () => {
		it('renders collapsed by default with aria-expanded="false"', () => {})
		it('reveals shipping details and updates aria-expanded="true" on click', () => {})
		it('keeps keyboard focus on the trigger button when toggling', () => {})
	})

	describe('simulated navigation links', () => {
		it('announces placeholder destinations without navigating away from docs', () => {})
	})
})
