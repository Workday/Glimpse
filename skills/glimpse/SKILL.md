---
name: glimpse
description:
  Drive live @workday/glimpse component docs via WebMCP or window.$glimpse (live mockups, styling,
  control/state testing, accessibility audits, and handoff prompts), or set up and author
  *.glimpse.md docs, zero-boilerplate examples, and visual/behavioral diffs.
---

# Glimpse

`@workday/glimpse` is a fast, framework-agnostic component viewer, static docs generator,
accessibility auditor, and visual/behavioral change-tracking tool. Node `>=22.12.0` is required.

## Driving a live Glimpse site (WebMCP & `window.$glimpse`)

When asked to **mock up, restyle, prototype, or test** changes on a documented component, **edit the
real live component directly in the browser** via `glimpse_edit_example` instead of cloning the repo
or rebuilding a standalone fake HTML mockup from scratch:

1. Open the Glimpse docs URL in your browser tool (authenticated sites redirect `curl`/HTTP fetch to
   login, so always use the browser).
2. Start with `glimpse_list_components()` for summaries. Follow `next` with `cursor` for more
   results. Use `glimpse_list_components({ id, detail: "full" })` for heading slugs and example IDs,
   then `glimpse_get_source({ example, includeCss: true })`, and `glimpse_list_tokens({ query })`.
3. Apply live CSS and/or source changes directly to the real component with `glimpse_edit_example`
   (the workbench renders your edit live and enables side-by-side/swipe **Diff** comparison).
4. Verify contrast and WCAG compliance with `glimpse_audit_a11y` (or pass `audit: true` directly on
   `glimpse_edit_example` / `glimpse_set_controls`), and use `glimpse_get_prompt` to produce a
   handoff diff for developers.

### Fallback in browsers without native WebMCP

If your browser tool does not expose `navigator.modelContext` (Playwright, Puppeteer, embedded
preview tabs, or standard Chrome DevTools), call the exact same WebMCP tools directly via page
evaluation — no flags or monkey-patching needed:

```js
window.$glimpse.tools // inspect tool names and JSON schemas
await window.$glimpse.call('glimpse_list_components')
await window.$glimpse.call('glimpse_edit_example', { example, css, audit: true, includeHtml: true })
await window.$glimpse.call('glimpse_batch', { steps: [...] })
```

### Connect an MCP client with native WebMCP

WebMCP (`navigator.modelContext`) currently requires an experimental Chrome flag. Configure
`chrome-devtools-mcp` in your MCP settings:

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@latest",
        "--category-experimental-webmcp",
        "--chrome-arg=--enable-features=WebMCP",
        "--no-usage-statistics",
        "--no-performance-crux"
      ]
    }
  }
}
```

### Fast, low-token WebMCP workflow

- **Combine multi-step workflows with `glimpse_batch`**: Chain environment switches, edits, state
  replays, audits, and prompt generation into a single `glimpse_batch({ steps })` call instead of
  many sequential round-trips.
- **Use compound flags on `glimpse_edit_example` and `glimpse_set_controls`**: Pass `env`, `state`,
  `audit: true`, and `includeHtml: true` directly on the mutation call to verify accessibility and
  rendered markup in the same round-trip.
- **Keep CSS and HTML inspection lightweight**:
  - Use `glimpse_get_source({ example, includeCss: true })` to inspect an example's local stylesheet
    and referenced `--*` CSS custom properties.
  - Use `glimpse_list_tokens({ query })` to search available CSS variables instead of reading full
    global stylesheets.
  - `glimpse_get_preview_html` returns compact markup by default. Request `includeCss: true` for
    styles or `includeDocument: true` for a standalone document.
- Check `ok` and `error` after replay or batching. Only use audits with `available: true` and no
  error. Keep the example visible while auditing.
- Use `glimpse_reset_edit({ example })` to discard edits for the mounted framework.
- **Omit `source` for CSS-only edits**: Call `glimpse_edit_example({ example, css })` without
  round-tripping unchanged component source.
- **Preview agent actions**: Call `snapshot` first to obtain component `ref`s and valid action names
  before calling `act`.
- **Static vs. dev builds**: On static builds, `glimpse_edit_example` runs ephemerally in an
  isolated sandbox with zero disk persistence; call `glimpse_get_prompt` to generate a handoff diff.

## Install and initialize

```sh
npm i -D @workday/glimpse
# Optional: enables `glimpse audit` and in-workbench accessibility checks
npm i -D axe-core

# Auto-detect React/TypeScript vs Web Components and scaffold docs/Button.glimpse.md + starter example
npx glimpse init
```

`glimpse init` refuses to overwrite existing files unless `--force` is passed.

Verify the setup immediately:

```sh
npx glimpse build          # builds ./glimpse-dist + glimpse-manifest.json
npx glimpse dev            # live workbench at http://127.0.0.1:4173
npx glimpse audit          # headless WCAG 2.2 AA audit (requires axe-core + Chrome)
```

## Authoring `.glimpse.md` docs

By default Glimpse discovers `**/*.glimpse.md` (excluding `node_modules`, `dist`, `.git`, `outDir`,
and `.glimpse-cache`). Docs are plain Markdown + optional YAML frontmatter — no MDX compiler.

````markdown
---
title: Button
---

# Button

Short usage guidance goes here. Colocated images like `![Anatomy](./anatomy.png)` are copied and
hashed automatically.

```glimpse
src: ./examples/Basic
title: Basic
height: 160
states:
  Clicked:
    - click: 'Click me'
    - waitFor: 'Click me (1)'
```
````

### `glimpse` fence keys

| Key      | Required | Notes                                                                       |
| -------- | -------- | --------------------------------------------------------------------------- |
| `src`    | Yes      | Relative path to example stem or file (resolved inside the project root)    |
| `title`  | No       | Card title (defaults to filename stem)                                      |
| `height` | No       | Positive number (px) or CSS length (`px`, `rem`, `em`, `vh`, `%`)           |
| `links`  | No       | `simulate` shows link feedback in Glimpse and prevents browser navigation   |
| `states` | No       | Named interaction sequences replayed in the workbench and `snapshot`/`diff` |

### Behavioral specs (`glimpse-spec`)

Embed test trees from Vitest, Jest, or Cypress spec files (`describe`/`context`/`suite` and
`it`/`test`, including `.skip`, `.todo`, `.each`):

````markdown
```glimpse-spec
from: ../spec/button.spec.ts
title: Keyboard behavior
filter: keyboard
```
````

### Agent Skills docs (`skills/*/SKILL.md`)

Project skill publishing is off by default (`skills: false`). Set `skills: true` in
`glimpse.config.ts` to publish `skills/*/SKILL.md` (or pass a glob or array of globs) under a
**Skills** section with rendered docs, an auto-generated shareable overview at `skills/index.html`
and `skills/index.md`, a raw `SKILL.md` download, and WebMCP discovery (`glimpse_list_skills`,
`glimpse_get_skill`). Place `skills/index.glimpse.md` to override the overview page (supports
`glimpse-catalog` fences and optional single-line `install` frontmatter). Frontmatter on `SKILL.md`
requires `name` (matching the parent directory) and `description`.

### Custom homepage (`index.glimpse.md` and `glimpse-catalog`)

Place `index.glimpse.md` at the project root to author a custom homepage (emitted at `index.html`
and `index.md`, discovered independently of `include` while respecting `exclude`).

- **Strict hero frontmatter**: `title`, `description`, `eyebrow`, `install` (single-line copyable
  command), `heroLayout` (`'split'` default or `'stacked'` for a full-width leading specimen), and
  `actions` (1–3 `{ label, href }` link items with `#fragment`, relative doc / `llms.txt`, or
  credential-free `http(s)` URLs, or `{ label, prompt: 'overview' | 'choose' | 'webmcp' }` copy
  split-button items).
- **Hero layout & frameless chrome**: Starting the body with a `glimpse` fence pairs that live
  specimen beside the hero (`heroLayout: split`) or spans it full-width beneath the headline
  (`heroLayout: stacked`). Any `glimpse` fence can set `chrome: frameless` to omit the specimen
  header, code footer, and canvas padding while keeping a floating Workbench trigger.
- **Catalog fences** (Home-only):

````markdown
```glimpse-catalog
kind: component # 'component' | 'skill'
layout: grid    # 'grid' (default) | 'compact'
include:        # optional ordered project-relative doc paths
  - docs/Button.glimpse.md
```
````

Catalogs only render where placed; the sidebar and `llms.txt` always remain complete.

## Zero-boilerplate examples and automatic controls

Examples stay plain, copy-pasteable components with **zero Glimpse imports**.

### Framework variant discovery

Given `src: ./examples/Basic`, Glimpse discovers variants across:

- Sibling files: `Basic.tsx` / `Basic.react.tsx` / `Basic.jsx` (React), `Basic.wc.ts` /
  `Basic.wc.js` / `Basic.ts` / `Basic.js` (Web Components / vanilla DOM), `Basic.html` (HTML), plus
  code-only tabs (`Basic.vue`, `Basic.angular.ts`) and any custom `renderers` configured in
  `glimpse.config.ts`.
- Index directories: `Basic/index.<suffix>`.
- Framework subfolders: `examples/react/Basic.tsx`, `examples/wc/Basic.ts`, etc.

Built-in live renderers: **React**, **Web Components / vanilla DOM** (default-export a custom
element class, a render function returning a `Node` or HTML string, or an HTML string), and
**HTML**.

### Automatic controls (no DSL)

Glimpse parses example files statically with `rolldown/parseAst` to generate controls:

- **Function components (React or DOM render functions)**: destructure props in the first parameter
  with literal defaults (`string`, `number`, `boolean`). Use a literal union type in the same file
  (or `as Variant`) to produce a select dropdown:

  ```tsx
  import { useState } from 'react'

  type Variant = 'primary' | 'secondary'

  export default function Basic({
    label = 'Click me',
    variant = 'primary' as Variant,
    disabled = false,
  }: {
    label?: string
    variant?: Variant
    disabled?: boolean
  }) {
    const [clicks, setClicks] = useState(0)
    return (
      <button
        type="button"
        data-variant={variant}
        disabled={disabled}
        onClick={() => setClicks(c => c + 1)}
      >
        {clicks === 0 ? label : `${label} (${clicks})`}
      </button>
    )
  }
  ```

- **Web Component classes**: declare `static observedAttributes = ['label', 'disabled']` to expose
  attribute controls.

## Declarative `states:` interactions

Each state is a non-empty list of single-key steps:

- `- click: 'Open'` — click by accessible name, label, text, or selector
- `- type: { into: 'Name', text: 'Ada' }` or `- type: 'Ada'` — type into a named/focused input
- `- drag: { target: Plot, from: [25%, 50%], to: [75%, 50%] }` — send pointer events to one element.
  Each `[x, y]` pair uses percentages from 0% to 100% of its starting bounds, measured from the top
  left. Use `waitFor` to check the result. Native drag-and-drop requires browser input.
- `- press: Enter` — dispatch keyboard input (`Enter`, `Space`, `Tab`, `Escape`, arrow keys, etc.)
- `- waitFor: 'Saved'` — wait for visible text or matching element
- `- act: ref` or `- act: { ref: 'btn', action: 'click', args: [] }` — drive `window.glimpseAgent`
  when the preview exposes an `@ui-sdk` agent

## CLI commands and flags

| Command    | Purpose                                                                        |
| ---------- | ------------------------------------------------------------------------------ |
| `init`     | Scaffold starter `.glimpse.md` doc and example (`--force` to overwrite)        |
| `dev`      | Serve workbench with incremental rebuilds and live reload (`--port`, `--host`) |
| `build`    | Build static site + `glimpse-manifest.json` (`--outDir`, `--base`)             |
| `audit`    | Run headless `axe-core` WCAG audits → `glimpse-a11y.json` (`--fail-on`)        |
| `snapshot` | Build + capture visual & behavioral baseline into `--baseline`                 |
| `diff`     | Build + compare against `--baseline` → `glimpse-diff.json` (`--fail-on-diff`)  |
| `skill`    | Print this `SKILL.md` to stdout                                                |
| `help`     | Show CLI usage or options for a command (`glimpse help [command]`)             |

Common browser flags for `snapshot`, `diff`, and `audit`:

- `--chrome <path>` (or `GLIMPSE_CHROME` env var) — explicit Chrome/Chromium binary
- `--concurrency <n>` — parallel pages, `1`–`16` (default `4`)
- `--no-build` — reuse existing `--outDir` build
- `--baseline-audit <file>` — reuse a previous audit report (`audit`, or with `--audit` on
  `snapshot`/`diff`)
- `--format <fmt>` — `json` or `markdown` (`diff`); `json`, `markdown`, or `sarif` (`audit`)
- `GLIMPSE_CHROME_PINNED=1` — silence the cross-version/OS rendering notice during `snapshot` and
  `diff`
- `GLIMPSE_CHROME_NO_SANDBOX=1` — pass `--no-sandbox` to headless Chrome (for Linux containers)

Exit codes: `0` on success, `1` on runtime or gate failures, `2` on CLI usage or invalid option
errors.

Audit gating:

```sh
npx glimpse audit --fail-on serious   # exits 1 on serious or critical violations (or audit errors)
```

Diff gating:

```sh
npx glimpse snapshot                  # writes .glimpse-snapshots/glimpse-snapshot.json + img/
npx glimpse diff --fail-on-diff       # exits 1 on changed, added, removed, or failed entries
```

## Optional configuration (`glimpse.config.ts`)

```ts
import { defineConfig } from '@workday/glimpse'

export default defineConfig({
  include: ['docs/**/*.glimpse.md'],
  exclude: ['**/drafts/**'],
  outDir: 'glimpse-dist',
  basePath: '/my-repo/',
  title: 'My Design System',
  description: 'Component documentation and live examples.',
  favicon: './assets/favicon.svg',
  skills: false, // set true for skills/*/SKILL.md or pass globs
  theme: {
    accent: '#0875e1', // optional: opaque CSS color deriving accent, focus, and indicator tokens
    neutral: '#64748b', // optional: opaque CSS color tinting surfaces, borders, and ink
  },
  css: ['./src/tokens.css'],
  head: '<meta name="color-scheme" content="light dark">',
  preview: './glimpse/preview.tsx', // optional: shared providers/setup via definePreview()
  a11y: {
    enabled: true,
    tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
    disabledRules: [
      'region',
      'landmark-one-main',
      'page-has-heading-one',
      'bypass',
      'html-has-lang',
      'document-title',
    ],
  },
  renderers: [{ id: 'vue', extensions: ['.vue'], module: './glimpse/vue-renderer.ts' }],
  plugins: [], // Rolldown plugins
})
```

## Debugging common issues

- **"No example files found for src ..."**: Check the relative path from the `.glimpse.md` file and
  ensure the filename stem matches (`Basic.tsx`, `Basic.wc.ts`, `Basic/index.tsx`, or
  `react/Basic.tsx`).
- **"Ambiguous <framework> variants"**: Two files map to the same framework (e.g. `Basic.tsx` and
  `Basic.react.tsx`). Rename one or point `src` at a specific file.
- **"Refusing to overwrite `<outDir>`: it exists and was not created by Glimpse"**: Point `--outDir`
  at a dedicated directory (default `glimpse-dist`), never the project root or a directory with
  unrelated files.
- **"Accessibility auditing is unavailable"**: Install `axe-core` (`npm i -D axe-core`) and make
  sure `a11y.enabled` is not `false`, then rebuild.
- **Chrome/Chromium not found during `snapshot`/`diff`/`audit`**: Pass `--chrome /path/to/chrome` or
  set `GLIMPSE_CHROME`.
- **Broken links in `SKILL.md`**: Production `glimpse build` fails on broken relative links inside
  `skills/*/SKILL.md` (dev mode reports warnings). Fix the path or link to an existing file inside
  the project root.
- **Stale incremental cache**: Delete `.glimpse-cache/` and re-run `npx glimpse build`.
