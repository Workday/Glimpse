---
name: glimpse-migrate-storybook
description:
  Audit a Storybook repository, create a phased migration plan, convert CSF2/CSF3 stories and MDX
  docs to *.glimpse.md and zero-boilerplate examples, verify parity, and retire Storybook.
---

# Migrate Storybook to Glimpse

## Phase 1 — Audit the Storybook repository first

**Before editing or installing anything**, report what ships and what depends on it.

- Find every `.storybook/` directory. Read `main.*` for story globs, frameworks, addons, static
  assets and custom webpack/Vite aliases. Trace `preview.*` imports, global CSS, decorators,
  loaders, providers, theme and RTL settings. Check component and story overrides too.
- Follow those globs per workspace. Count `*.stories.*` files by CSF2 (functions or `Template.bind`)
  and CSF3 (objects), story exports, and `*.mdx` pages. Flag mixed files and custom formats.
  Cross-check against the published story index if available.
- Record React, Web Components, Vue, Svelte and other renderers. Flag custom renderers, router or
  theme providers, MSW handlers, network requests and build transforms needed for live examples.
- Trace `@storybook/addon-a11y`, `@storybook/addon-interactions`, Chromatic and other visual tests
  through scripts and CI. Find tests importing stories, published URLs and consumers of story IDs.

## Phase 2 — Write a phased plan and get sign-off

Show a row per story or docs page with its source path and export, target doc and example, checks,
blockers, owner and wave. Include counts and name the files each wave will change.

| Storybook                           | Glimpse                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `preview.ts`, decorators, theme/RTL | `glimpse.config.ts` sets `css`, `head` and a `preview` module for shared providers.                    |
| CSF2 template or CSF3 `render`      | Default-export a plain component per distinct scenario. Keep the real component and its layout.        |
| `args` and `argTypes`               | Destructure literal defaults for inferred controls. Use same-file literal unions for selects.          |
| `play()`                            | Replay actions in `states:` and check visible outcomes with `waitFor`. Keep other assertions in tests. |
| MDX and Docs blocks                 | Plain `*.glimpse.md` with `glimpse` examples and `glimpse-spec` test trees.                            |
| Accessibility addon                 | `glimpse audit` with `axe-core`. Compare rule sets and thresholds.                                     |
| Chromatic and visual tests          | `glimpse snapshot` and `glimpse diff`. Preserve coverage for additional viewports separately.          |

Propose one pilot with controls, styling and a short interaction. For example, map
`Disclosure.stories.tsx#Details` to `Disclosure.glimpse.md`, `examples/Details.tsx` and the
`Expanded` state. Confirm both size options and the revealed text. Then migrate leaf components,
interactive controls and forms, and finally composed pages. Keep Storybook running alongside Glimpse
in separate output directories with both CI jobs active. Agree on parity criteria, how to handle
unsupported addons and when to switch links. **Get sign-off before implementation.**

## Phase 3 — Set up Glimpse and pilot one component

Use Node `>=22.12.0` and the project's package manager. Chrome or Chromium is needed for capture and
audits.

```sh
npm i -D @workday/glimpse
npm i -D axe-core  # optional peer, required for audit
```

Adapt `glimpse.config.ts` to existing paths. Omit unused entries.

```ts
import { defineConfig } from '@workday/glimpse'

export default defineConfig({
  include: ['docs/**/*.glimpse.md'],
  css: ['./src/global.css'],
  head: '<meta name="color-scheme" content="light dark">',
  preview: './glimpse/preview.tsx',
})
```

Move shared React decorators into `glimpse/preview.tsx`. Adapt provider props to the project.

```tsx
import type { ReactNode } from 'react'
import { definePreview } from '@workday/glimpse/renderer'
import { AppProviders } from '../src/AppProviders'

export default definePreview<ReactNode>({
  wrapReact: ({ children, theme, dir }) => (
    <AppProviders theme={theme} dir={dir}>
      {children}
    </AppProviders>
  ),
})
```

Convert the pilot using Phase 4. Compare it side by side with Storybook before expanding scope.

```sh
npx glimpse build     # check the expected live variant count
npx glimpse dev       # exercise controls and replay states, then stop the server
npx glimpse audit --fail-on serious
npx glimpse snapshot  # save the reviewed pilot in .glimpse-snapshots/
```

Verify light/dark and LTR/RTL, keyboard focus, loading and error states. Resolve differences or
record gaps for review. The first snapshot establishes a Glimpse baseline. It cannot compare against
Chromatic directly.

## Phase 4 — Convert stories and MDX wave by wave

### Before — CSF3 in `src/Disclosure.stories.tsx`

```tsx
import type { Meta, StoryObj } from '@storybook/react'
import { expect, userEvent, within } from 'storybook/test'
import { Disclosure } from './Disclosure'

const meta = {
  component: Disclosure,
  argTypes: { size: { control: 'select', options: ['small', 'large'] } },
} satisfies Meta<typeof Disclosure>
export default meta

export const Details: StoryObj<typeof meta> = {
  args: { label: 'Details', size: 'small', children: 'Ships tomorrow' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Details' }))
    await expect(await canvas.findByText('Ships tomorrow')).toBeVisible()
  },
}
```

### After — `docs/examples/Details.tsx`

Merge global, component and story args in override order. For CSF2, inline the template's JSX with
the bound story's defaults. Keep Storybook and Glimpse imports out of examples.

```tsx
import { Disclosure } from '../../src/Disclosure'

type Size = 'small' | 'large'

export default function Details({
  label = 'Details',
  size = 'small' as Size,
}: {
  label?: string
  size?: Size
}) {
  return (
    <Disclosure label={label} size={size}>
      Ships tomorrow
    </Disclosure>
  )
}
```

### After — `docs/Disclosure.glimpse.md`

Keep the MDX guidance and headings. Replace imports, JSX, `<Canvas>` and `<Story>` with Markdown and
relative paths. Colocate images such as `![Anatomy](./anatomy.png)`. Include a spec fence only when
the referenced test exists.

````markdown
# Disclosure

Use a disclosure to reveal optional shipping information.

```glimpse
src: ./examples/Details
title: Shipping details
states:
  Expanded:
    - click: 'Details'
    - waitFor: 'Ships tomorrow'
```

```glimpse-spec
from: ../src/Disclosure.test.tsx
```
````

### Preserve behavior across the wave

- Each state starts fresh. Use one action per step. For forms use
  `type: { into: 'Name', text: 'Ada' }` and `press: Enter`. For pointer gestures use
  `drag: { target: Plot, from: [25%, 50%], to: [75%, 50%] }`. Use
  `act: { ref: 'btn', action: 'click', args: [] }` only with a matching `window.glimpseAgent`.
- Keep exact role, spy, request and negative assertions in runnable tests. A `glimpse-spec` fence
  displays a test tree. Run the underlying tests in CI.
- Extract deterministic fixtures shared by both systems. Headless capture blocks external requests.
  Inject local data or mock clients and reset per mount. Use preview `setup` for shared
  initialization and return a cleanup function. Scope story-specific providers to their example.
- Add `links: simulate` beside `src` for placeholder anchors. Test real navigation separately.
- React, Web Components/vanilla DOM and HTML render live out of the box. For custom frameworks such
  as Vue or Svelte, configure `renderers` and any required Rolldown `plugins`. Verify a live mount
  before counting a source tab as migrated. Replace custom addon behavior explicitly or keep the
  affected stories and checks running.

## Phase 5 — Verify coverage and retire Storybook

Run the replacement CI checks after every wave. Restore the approved baseline, including `img/`, and
use the same Chrome version and OS for both captures.

```sh
npx glimpse build
npx glimpse audit --no-build --fail-on serious
npx glimpse diff --no-build --fail-on-diff
```

- [ ] Reconcile the inventory with built docs, live variants and replayed states. Review
      `glimpse-a11y.json` and `glimpse-diff.json`, including failures, additions and removals.
      Update the baseline with `glimpse snapshot` only after reviewing intended changes.
- [ ] Confirm migrated assertions pass independently, owners accept any gaps, and published links,
      redirects, CI gates and deployment work without Storybook.
- [ ] Remove migrated `*.stories.*` and superseded MDX, `.storybook/`, Storybook-only scripts,
      dependencies and CI jobs in a separate reversible change. Preserve shared fixtures and
      dependencies. Update the lockfile and search again for consumers.
- [ ] Run a clean install, the project tests and all three CI checks again. Verify the deployed docs
      before dropping the previous site as a rollback option.
