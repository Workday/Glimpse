# Glimpse Component Viewer

<div align="left">
  <img src="./assets/banner.svg" width="100%" alt="@workday/glimpse Glimpse: component docs, for agents">
</div>

Fast, framework-agnostic component viewer, static docs site, accessibility auditor, and
visual/behavioral diff engine. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for architectural
boundaries or [try the interactive overview](https://workday.github.io/Glimpse/).

## Paste this into your agent

```text
Install @workday/glimpse, run `npx glimpse skill` (or read node_modules/@workday/glimpse/skills/glimpse/SKILL.md) to learn how it works, then set up Glimpse component docs, interactive zero-boilerplate examples, and accessibility/visual checks in this repository.
```

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> What you get

- **Plain Markdown docs (`**/*.glimpse.md`)** — embed live previews with `glimpse` fences; no MDX
  compiler, no stories DSL, and no Glimpse imports inside example files.
- **Multi-framework previews & switcher** — React, Web Components / vanilla DOM, and HTML built in;
  pluggable renderers for Vue, Svelte, or any framework via `@workday/glimpse/renderer`.
- **Zero-DSL controls & declarative `states:`** — controls are inferred from default props, literal
  unions, or `observedAttributes`; `states:` replay user flows in the workbench and CI diffs.
- **Prebuilt workbench** — switch themes, text direction and viewport size in a preview iframe.
  Focus Mode expands an example without remounting it. The shell runs without React.
- **Two-tier visual & behavioral diffs** — module-graph hashing skips unchanged examples; raw CDP
  over headless Chrome captures WebP screenshots and accessibility trees with no
  Playwright/Puppeteer dependency.
- **Accessibility auditing** — optional `axe-core` peer dependency powers in-workbench checks and
  headless `glimpse audit` gating.
- **Agent Skills & WebMCP** — opt in to publishing project skills. Agents can inspect previews, look
  up tokens and try live edits through WebMCP or `window.$glimpse`.
- **Tiny footprint** — Node `>=22.12.0` ESM CLI with a single required runtime dependency
  (`rolldown`).

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Quickstart

```sh
npm i -D @workday/glimpse
npx glimpse init                       # scaffold docs/Button.glimpse.md + starter example
npx glimpse dev                        # http://127.0.0.1:4173, incremental rebuilds + live reload
npx glimpse build                      # static site + glimpse-manifest.json in ./glimpse-dist
npx glimpse build --base /my-repo/     # sub-path hosting (e.g. GitHub Pages)
npx glimpse audit                      # axe-core WCAG 2.2 AA audit (requires axe-core)
npx glimpse snapshot                   # capture visual + behavioral baseline into .glimpse-snapshots
npx glimpse diff                       # compare against baseline into <outDir>/glimpse-diff.json
```

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Where live edits run

- **Local development.** Run only code you trust. On loopback, `glimpse dev` compiles edits on the
  server and mounts them on a separate preview origin. Only the shell origin can frame the canvas
  (`frame-ancestors`). Edited code retains ordinary browser privileges on the preview origin,
  including network access. Writes require loopback and a session token. The server checks `Host`
  and validates `Origin` and Fetch Metadata when present. If the source file has changed since
  editing began, saving from the workbench returns HTTP 409.
- **Static sites.** Published examples share the shell's origin. The browser compiles live edits and
  runs them in an opaque-origin `<iframe sandbox="allow-scripts">`. Edited code cannot access the
  shell's DOM or storage. A strict CSP blocks script-initiated network requests and remote resource
  loads. The shell communicates with the edited preview over a `MessageChannel`.

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Agent skill

Glimpse ships an [Agent Skill](./skills/glimpse/SKILL.md) at `skills/glimpse/SKILL.md`. Print it
from anywhere with no repo checkout:

```sh
mkdir -p .agents/skills/glimpse && npx -y @workday/glimpse skill > .agents/skills/glimpse/SKILL.md
```

Use the [Storybook migration skill](./skills/glimpse-migrate-storybook/SKILL.md) to audit a repo,
plan a pilot, and migrate in phases. Run `glimpse skill --list` to see all bundled skills.

```sh
npx -y @workday/glimpse skill migrate-storybook
```

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Authoring

Docs are `**/*.glimpse.md` files (Markdown + optional YAML frontmatter). Embed examples with
`glimpse` fences; they remain valid Markdown on GitHub and in editors:

````markdown
```glimpse
src: ./examples/Basic
title: Basic
height: 160
states:
  Open modal:
    - click: 'Open'
    - type: { into: 'Name', text: 'Ada' }
    - press: Enter
    - waitFor: 'Saved'
```
````

`src` discovers framework variants by convention — `Basic.tsx` / `Basic.react.tsx` / `Basic.jsx`
(React), `Basic.wc.ts` / `Basic.wc.js` / `Basic.ts` / `Basic.js` (Web Components or vanilla DOM),
`Basic.html`, `Basic.vue`, `Basic.angular.ts` — as siblings, as `Basic/index.<suffix>`, or in
framework folders (`react/Basic.tsx`, `wc/Basic.ts`). Variants with a renderer render live; the rest
display copy-pasteable source.

### Replay a drag

Use `drag` to replay a single-pointer gesture on a chart, handle or other surface. Follow the
gesture with `waitFor` to check its result.

```yaml
states:
  Select the middle half:
    - drag:
        target: '[role="slider"] svg'
        from: [25%, 50%]
        to: [75%, 50%]
    - waitFor: 'Selected 25 to 75'
```

The target resolves like `click`. Both endpoints are `[x, y]` percentages from 0% through 100% of
the target's initial bounding box, measured from the top left even in RTL. The workbench and
headless capture send a synthetic mouse pointer down, intermediate moves and a release directly to
that element. An interrupted gesture sends `pointercancel`. Replay generates no click, native
pointer capture or HTML drag-and-drop events.

### Browse and search docs

Set `group` in frontmatter to create a family. Components without a group share a family when two or
more use the same `package` (or `pkg`). Other components stay at the top level. Skills have their
own family. Add a `category` and a list of `tags` to help people find a page.

```yaml
group: Inputs
category: Date and time
tags: [calendar, scheduling]
```

The sidebar is one tree that scales with the catalog. Up to 12 docs appear as a flat list. In larger
catalogs, families fold in place, and a family with more than 12 docs also groups them by category.
Above 120 docs, rows are more compact and opening a family folds the others. Selecting a family or
category only folds or unfolds it. When collapsed, the sidebar becomes a narrow spine that opens the
same tree in a floating panel.

Press `/` to filter the sidebar or Cmd/Ctrl+K to search all commands. Try
`family:inputs cat:date-and-time tag:calendar`. Matches stay in place under their family and
category. If nothing matches, choose one of the suggestions below **Did you mean**.

| Key                | Action                                                                       |
| ------------------ | ---------------------------------------------------------------------------- |
| `↑` / `↓`          | Move through the tree. `↑` on the first row returns to the filter.           |
| `→` / `←`          | Unfold a group and enter it, or fold it and return to its parent.            |
| `Enter` or `Space` | Open a doc, or fold and unfold a group. In the filter, use `Enter`.          |
| Letters and digits | Filter while the tree has focus.                                             |
| `PgUp` / `PgDn`    | Move between top-level groups.                                               |
| `Esc`              | Clear the filter, step out, fold everything, close the panel, then leave.    |
| `*`                | Unfold every group at the same level.                                        |
| `.` or Alt+`.`     | Show the current doc in the tree (also exits a focused preview iframe).      |
| `[` / `]`          | Open the previous or next doc in the whole catalog. Alt+`[` / `]` also work. |
| `\` or Cmd/Ctrl+B  | Collapse or expand the sidebar.                                              |
| Alt+`↑` / `↓`      | Move between sections on the page.                                           |

Turn off single-key navigation under **Environment → Shortcuts**.

Press Alt+P to pin the current doc to the first free slot. Pins appear in a **Pinned** group at the
top of the tree. Alt+1–9 opens a pin. Hold Alt to see the assignments.

For examples with placeholder destinations, add `links: simulate` alongside `src`. Glimpse shows the
link’s accessible name above the Code bar and announces it to screen readers. Hover over the message
to see the destination. This setting intercepts anchor clicks, including keyboard activation and
middle-click. Programmatic navigation is unaffected. Omit the setting for normal link behavior.

### Zero-DSL controls

Examples stay plain components with no Glimpse imports. Controls are extracted statically from
destructured default props (and literal union types in the same file) or a custom element's
`static observedAttributes`.

### Machine-readable output (`llms.txt` and per-doc `.md`)

Every build emits `llms.txt` at the site root following the [llmstxt.org](https://llmstxt.org) index
format alongside self-contained Markdown mirrors at `docs/<id>.md` (with expanded example sources,
inferred controls, interaction states, behavioral spec trees, and rewritten relative links/images).
All links respect `basePath`, `index.html` advertises
`<link rel="alternate" type="text/plain" href="llms.txt">`, and each doc page advertises
`<link rel="alternate" type="text/markdown" href="../docs/<id>.md">`.

### Behavioral specifications (`glimpse-spec`)

Extract nested `describe` / `context` / `suite` and `it` / `test` trees (including `.skip`, `.todo`,
and `.each`) from Vitest, Jest, or Cypress spec files:

````markdown
```glimpse-spec
from: ../spec/button.spec.ts
title: Button Specifications
filter: keyboard
```
````

`from` is required. `title` and `filter` (case-insensitive substring match on top-level suites) are
optional.

### Colocated images

Relative Markdown image links (`![Anatomy](./anatomy.png)`) inside `.glimpse.md` and `SKILL.md`
files are validated inside the project root, content-hashed into `assets/`, and rewritten
automatically.

### Agent Skills docs (`skills/*/SKILL.md` and `skills/index.glimpse.md`)

Project skill publishing is off by default. Set `skills: true` in `glimpse.config.ts` to publish
`skills/*/SKILL.md`, or supply a glob or array of globs to select files. Each file needs a YAML
frontmatter `name` matching its parent folder and a `description`. Glimpse exposes the rendered
pages and raw files through the sidebar and WebMCP tools, and automatically generates a shareable
Skills overview page at `skills/index.html` (and `skills/index.md`, listed as **Overview** under
**Skills** in the sidebar). To customize that landing page, place `skills/index.glimpse.md` in the
project root—it supports `glimpse-catalog` fences and optional single-line `install` frontmatter
(pass `install: ""` to hide the auto-detected repo install command).

Doc section headings (`h2`–`h4`) also display a hoverable `#` anchor link that updates the URL hash
and copies the section permalink to the clipboard.

### Custom homepage (`index.glimpse.md` and `glimpse-catalog`)

Add an `index.glimpse.md` at the project root to replace the default overview with an authored
editorial homepage. It is discovered automatically (while still honoring `exclude`), renders at
`index.html` and `index.md`, and supports live `glimpse` and `glimpse-spec` fences.

Supported hero frontmatter keys (strictly validated on `index.glimpse.md`):

- `title` — Hero headline (falls back to a leading `# H1`, then `config.title`).
- `description` — Plain-text tagline below the headline.
- `eyebrow` — Short uppercase badge above the headline.
- `actions` — 1–3 `{ label, href }` CTA links (`#fragment`, relative doc / `llms.txt`, or
  `http(s)`), or `{ label, prompt: 'overview' | 'choose' | 'webmcp' }` agent prompt split-buttons.
- `install` — Single-line copyable install command.
- `heroLayout` — `'split'` (default) or `'stacked'` (gives a leading `glimpse` specimen the full
  hero width beneath the headline).

If the very first body block is a `glimpse` fence, it pairs with the hero (split by default, or
full-width when `heroLayout: stacked`). Any `glimpse` fence can also set `chrome: frameless` to omit
the nested specimen header/code footer and canvas padding while keeping a floating Workbench button.
Embed component or skill directories anywhere in `index.glimpse.md` with `glimpse-catalog`:

````markdown
```glimpse-catalog
kind: component # 'component' | 'skill' (required)
layout: grid    # 'grid' (default) | 'compact'
include:        # optional ordered list of project-relative doc paths
  - packages/ui/Button.glimpse.md
```
````

The sidebar and `llms.txt` always stay complete regardless of homepage curation.

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> CLI & flags

| Command        | Description                                                                      |
| -------------- | -------------------------------------------------------------------------------- |
| `init`         | Auto-detect project framework and scaffold a starter `.glimpse.md` + example     |
| `dev`          | Serve docs and examples with incremental rebuilds and live reload                |
| `build`        | Build a static site and `glimpse-manifest.json`                                  |
| `audit`        | Build (unless `--no-build`), then run `axe-core` audits into `glimpse-a11y.json` |
| `snapshot`     | Build (unless `--no-build`), then capture baselines into `--baseline`            |
| `diff`         | Build (unless `--no-build`), then diff against `--baseline` into `outDir`        |
| `skill [name]` | Print `glimpse` (default) or `migrate-storybook`. Use `--list` to list skills.   |
| `mcp`          | Run a stdio MCP server exposing live Glimpse workbench tools to AI agents        |
| `help`         | Show top-level usage or options for a command (`glimpse help [command]`)         |

### Flags

- `--config <file>` — Config file (default: `glimpse.config.{ts,mts,mjs,js}`).
- `--port <n>` — `dev`: port to listen on (default: `4173`).
- `--host <host>` — `dev`: interface to bind (default: `127.0.0.1`).
- `--outDir <dir>` — `build`, `snapshot`, `diff`, `audit`: static site output directory (default:
  `glimpse-dist`).
- `--base <value>` — `build`: URL prefix for sub-path hosting, e.g. `/my-repo/`. `diff`: label for
  the baseline side in `glimpse-diff.json` (default: `baseline`).
- `--head <label>` — `diff`: label for the candidate side in `glimpse-diff.json` (default:
  `current`).
- `--baseline <dir>` — `dev`, `snapshot` and `diff` use a dedicated baseline directory inside the
  project, outside `outDir`, `.glimpse-cache` and `.git` (default `.glimpse-snapshots`). Pass it to
  `audit` to reuse prior results from `<dir>/glimpse-a11y.json`.
- `--baseline-audit <file>` — `audit`, `snapshot --audit`, and `diff --audit`: reuse prior audit
  results from a specific `glimpse-a11y.json` file.
- `--audit` — run axe alongside fresh captures in `snapshot` or `diff`.
- `--threshold <n>` — set the perceptual pixel threshold for `diff` from 0 to 1 (default `0.1`).
- `--chrome <path>` — `snapshot`, `diff`, `audit`: explicit Chrome or Chromium executable path
  (overrides `GLIMPSE_CHROME` and auto-detection; treated as pinned).
- `--concurrency <n>` — `snapshot`, `diff`, `audit`: parallel browser pages, `1`–`16` (default:
  `4`).
- `--no-build` — `snapshot`, `diff`, `audit`: reuse the site already built in `--outDir` instead of
  rebuilding.
- `--format <fmt>` — `diff`: print `json` or `markdown`. `audit`: print `json`, `markdown`, or
  `sarif`.
- `--fail-on-diff` — `diff`: exit `1` when any entry is `changed`, `added`, `removed`, or failed to
  capture.
- `--fail-on <impact>` — `audit` and `diff --audit` exit `1` when violations meet or exceed
  `<impact>` (`critical` | `serious` | `moderate` | `minor`) or when an audit errors.
- `--force` — `init`: overwrite existing starter files.
- `-h, --help` — Show CLI usage (or command-specific options with `glimpse <command> --help` /
  `glimpse help <command>`).
- `-v, --version` — Print the `@workday/glimpse` version.

Exit codes: `0` on success, `1` on runtime or gate failures (`--fail-on`, `--fail-on-diff`), `2` on
CLI usage or invalid option errors.

### Environment variables

- `GLIMPSE_CHROME` — Path to a Chrome or Chromium executable used by `snapshot`, `diff`, and `audit`
  when `--chrome` is not passed. When unset, Glimpse searches standard macOS/Windows install
  locations and `PATH` (`chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable`).
- `GLIMPSE_CHROME_PINNED` — Set to `1` when running against a pinned Chrome/Chromium binary (such as
  in CI) to silence the cross-version/OS rendering notice during `snapshot` and `diff`.
- `GLIMPSE_CHROME_NO_SANDBOX` — Set to `1` to pass `--no-sandbox` to headless Chrome (needed inside
  unprivileged Linux containers that lack user namespaces).

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Two-tier change tracking & accessibility auditing

`glimpse snapshot` and `glimpse diff` track rendered appearance and interactive behavior across four
environments (`light-ltr`, `dark-ltr`, `light-rtl`, `dark-rtl` at `1280×800`):

1. **Tier 1 — reuse**. `glimpse build` records a hash in `glimpse-manifest.json` for each
   `example × variant × environment` from its transitive module graph, compiled output, preview
   runtime, global CSS order, config, and fence definition (including `states:`). During `snapshot`
   and `diff`, Glimpse reuses successful captures when the manifest hash, capture version and states
   match and every baseline image verifies on disk.
2. **Tier 2 — capture**. Glimpse renders targets that need fresh results in headless Chrome over the
   Chrome DevTools Protocol. It fixes `Date` and the `Math.random` seed, requests reduced motion and
   blocks external network requests.
   - **Visual** — one WebP for the initial view and each successful state. The CLI and workbench
     share a perceptual YIQ comparison of decoded pixels.
   - **Behavioral** — normalized `Accessibility.getFullAXTree` output, whole-pixel bounding boxes
     (`DOM.getBoxModel`), focus target, and step-by-step replay of every declared `states:` entry.

`glimpse snapshot` writes `glimpse-snapshot.json` and `img/` into `--baseline`. `glimpse diff`
writes `glimpse-diff.json` (plus any baseline images needed for comparison) into `--outDir`, where
the built-in workbench Diff view renders client-side visual and behavioral diffs.

### Accessibility auditing (`glimpse audit`)

Install the optional `axe-core` peer dependency (`npm i -D axe-core`) to enable WCAG 2.0/2.1/2.2
A/AA audits both inside the workbench drawer and via headless CI runs:

```sh
npx glimpse audit --fail-on serious
```

Use `glimpse snapshot --audit` to save `glimpse-a11y.json` in the baseline directory. Both
`glimpse audit --baseline <dir>` and `glimpse diff --audit` can reuse matching results and write the
current report to `<outDir>/glimpse-a11y.json`.

### GitHub Action

Run Glimpse accessibility audits (with optional SARIF upload to GitHub Code Scanning) and
visual/behavioral diffs (with automatic `$GITHUB_STEP_SUMMARY` Markdown tables) in any workflow
using the bundled composite action:

```yaml
permissions:
  contents: read
  security-events: write # required only when upload-sarif is 'true'

steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    with:
      node-version: 24
  - run: npm ci
  - uses: Workday/Glimpse@main # or pin to a release tag once published (e.g. @v1.1.0)
    with:
      audit: 'true'
      fail-on: serious
      upload-sarif: 'true'
      diff: 'true'
      fail-on-diff: 'true'
```

See [`action.yml`](./action.yml) for all inputs (`working-directory`, `config`, `out-dir`,
`base-path`, `baseline`, `baseline-audit`, `chrome`, `concurrency`, `threshold`, `category`,
`step-summary`).

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Benchmarks & comparison

Measured on a 60-component TypeScript fixture (60 `.glimpse.md` docs, 60 React `.tsx` examples
importing shared prop types + 20 Web Component `.wc.ts` variants = 80 live variants) on Apple M1
Pro, Node v24.11.1 (representative run; reproduce with `npm run build && node scripts/bench.mjs`):

| Metric                                | Glimpse (`@workday/glimpse`) |
| ------------------------------------- | ---------------------------- |
| Required runtime dependencies         | **1** (`rolldown`)           |
| Published npm tarball                 | **493 KB** packed (89 files) |
| `glimpse dev` cold boot (80 variants) | **~270 ms**                  |
| `glimpse build` cold static site      | **~325 ms** (88 chunks)      |
| `glimpse build` warm cached rebuild   | **~190 ms** (81/81 cached)   |
| Single-component edit rebuild         | **~280 ms**                  |

| Capability                  | Glimpse                                  | Storybook                         | Ladle / Histoire               |
| --------------------------- | ---------------------------------------- | --------------------------------- | ------------------------------ |
| Authoring format            | Plain `.glimpse.md` + normal files       | CSF story DSL + MDX               | CSF subset / `.story.vue`      |
| Multi-framework in one site | React, Web Components, HTML + plug       | One framework per Storybook       | Single-framework (React / Vue) |
| Controls type inference     | Rolldown AST + 1-hop imports + JSDoc     | `react-docgen-typescript` (`tsc`) | Static / framework-specific    |
| Visual & behavioral diffs   | Built-in CDP WebP + AX tree              | Paid SaaS (Chromatic) or plugins  | External Playwright/Chromatic  |
| WCAG 2.2 AA CI + SARIF      | Built-in (`glimpse audit`)               | `@storybook/addon-a11y` + runner  | External                       |
| Agent tooling               | `llms.txt`, `.md`, WebMCP, `glimpse mcp` | Separate MCP addon                | None built-in                  |

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> WebMCP, `window.$glimpse` & `window.glimpseAgent`

### Enabling native WebMCP in your MCP client

WebMCP (`navigator.modelContext`) is still rolling out behind an experimental Chrome flag. To give
your AI agent native WebMCP access to any Glimpse site (local `glimpse dev` or hosted static docs),
add `chrome-devtools-mcp` with WebMCP enabled:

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

### Zero-flag fallback (`window.$glimpse`)

In browsers or automation tools where `navigator.modelContext` is not enabled yet (Playwright,
Puppeteer, embedded IDE browsers, or standard Chrome DevTools), every Glimpse page also exposes the
exact same tool surface on `window.$glimpse`:

```js
window.$glimpse.tools // list registered WebMCP tool schemas
await window.$glimpse.call('glimpse_list_components') // invoke any WebMCP tool by name
await window.$glimpse.call('glimpse_batch', { steps: [...] }) // run multi-step pipelines in 1 call
```

For compact discovery, call `glimpse_list_components` with `detail: 'facets'` to count matches or
`detail: 'summary'` for page links and metadata. The default `full` detail includes examples. Use
the same `query` as the sidebar, or pass `family`, `category`, `tag`, `package`, `framework`, and
`state` separately. The default lists components and home pages with examples. Use `kind: 'skill'`
for skills or `kind: 'all'` for all docs. When `kind` is omitted, a query such as `type:skill` or
`kind:skill` overrides the component default. To page through results, set `limit` and pass each
non-null `next` value as `cursor` with the same filters.

Each result has a stable `path`, such as `charts/trend/gantt-chart`, which matches `data-path` in
the sidebar and works as the `doc` argument of `glimpse_open_doc`, alongside exact document ids,
unique title slugs, and skill names.

### Registered domain tools

When the workbench loads in a host that exposes `document.modelContext` or `navigator.modelContext`
with `registerTool`, via `window.$glimpse.call`, or over stdio via `npx glimpse mcp` (with zero
browser flags — pass `--url <url>` to attach to an existing dev or static site, or omit `--url` to
auto-start `glimpse dev`), Glimpse exposes the same shared tool registry:

```json
{
  "mcpServers": {
    "glimpse": {
      "command": "npx",
      "args": ["-y", "@workday/glimpse", "mcp"]
    }
  }
}
```

| Tool                       | Purpose                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `glimpse_list_components`  | Filter by `query`, `family` or `category`. Choose `detail` (`facets`, `summary`, `full`) and page results with `limit` and `cursor`.                                                       |
| `glimpse_open_doc`         | Open a `doc` by id, `path`, unique title slug, or skill name at an optional `section` (heading slug or title, or example id). Returns `doc`, `url` and `navigating` (true for a new page). |
| `glimpse_open_example`     | Show an example (and optional `framework` variant) and make it active in the workbench                                                                                                     |
| `glimpse_get_source`       | Return example source and related files. Set `includeCss: true` for CSS rules and referenced custom properties.                                                                            |
| `glimpse_list_tokens`      | Search declared CSS custom properties (`--name: value`) from the example's live stylesheets by `query`                                                                                     |
| `glimpse_set_controls`     | Set scalar props; optionally apply `env`, replay `state`, run `audit: true`, or return `includeHtml: true`                                                                                 |
| `glimpse_reset_controls`   | Reset all control overrides on a live example back to declared defaults                                                                                                                    |
| `glimpse_set_env`          | Update preview environment (`theme`, `dir`, `viewport`, `grid`, `outlines`, `reduceMotion`)                                                                                                |
| `glimpse_run_state`        | Reset a live example and replay a declared interaction state, returning step results and AX summary                                                                                        |
| `glimpse_inspect_ax`       | Return live accessibility tree (focus, roles, names, states)                                                                                                                               |
| `glimpse_inspect_element`  | Inspect the first element matching a CSS `selector` (searching open shadow roots too): bounding rect, computed styles, accessible role/name/states, classes, and safe attributes           |
| `glimpse_get_preview_html` | Return rendered preview HTML (+ optional CSS/document; pass `includeCss: false` for a compact HTML-only check)                                                                             |
| `glimpse_audit_a11y`       | Run an `axe-core` audit against a live example (optionally switching framework or replaying a state)                                                                                       |
| `glimpse_edit_example`     | Apply ephemeral source and/or CSS edits (`source` optional when `css` given); supports `env`/`state`/`audit`/`includeHtml`                                                                 |
| `glimpse_reset_edit`       | Discard temporary source and CSS edits for the mounted framework                                                                                                                           |
| `glimpse_get_prompt`       | Build an agent-ready handoff prompt with file path, env, props, unified diff, and ephemeral CSS                                                                                            |
| `glimpse_get_diff`         | Return the published `glimpse-diff.json` report (optionally filtered by `example`)                                                                                                         |
| `glimpse_list_skills`      | List published Agent Skills with metadata, page URLs, raw `SKILL.md` URLs, and install commands                                                                                            |
| `glimpse_get_skill`        | Return an Agent Skill by exact name with its metadata and verbatim `SKILL.md` content                                                                                                      |
| `glimpse_batch`            | Execute up to 20 Glimpse tools sequentially in a single round-trip                                                                                                                         |
| `glimpse_accept_baseline`  | _(dev only)_ Accept a visual/behavioral diff entry into the baseline snapshot                                                                                                              |

The workbench exposes `snapshot`, `query` and `act` only while the active preview reports
`agent: true` in `glimpse:ready` for `window.glimpseAgent`. Call `snapshot` first to get component
refs and valid action names. Declared states can also use `- act: ref` or
`- act: { ref, action, args }` to call `window.glimpseAgent.act(...)`.

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Configuration (optional)

```ts
// glimpse.config.ts
import { defineConfig } from '@workday/glimpse'

export default defineConfig({
  include: ['docs/**/*.glimpse.md'],
  exclude: ['**/drafts/**'],
  outDir: 'glimpse-dist',
  basePath: '/my-repo/',
  siteUrl: 'https://example.com/my-repo/', // optional: public root URL (including basePath) for canonical & og:url
  ogImage: 'https://example.com/social-preview.png', // optional: hosted social preview URL (not copied by Glimpse)
  title: 'My Design System',
  description: 'Component documentation and live examples.',
  favicon: './assets/favicon.svg', // optional: .svg, .png, or .ico
  skills: false, // set true for skills/*/SKILL.md or pass a glob / array of globs
  theme: {
    accent: '#0875e1', // optional: derives accent, focus, and active indicators
    neutral: '#64748b', // optional: tints surfaces, borders, and ink in light and dark modes
  },
  css: ['./src/global.css'],
  head: '<link rel="preconnect" href="https://fonts.example">',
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
  plugins: [], // extra Rolldown plugins, e.g. a .vue loader
})
```

A `preview` module default-exports `definePreview({ wrapReact, wrap, setup })` from
`@workday/glimpse/renderer` to wrap previews in shared providers or run per-mount setup/cleanup.
Individual `glimpse` fences can opt out of the entire shared `preview` module (including `setup`,
`wrap`, and `wrapReact`) with `wrap: false`.

A renderer module default-exports
`{ id, extensions, mount(container, module, props), update(handle, props), unmount(handle) }`
(import `defineRenderer` from `@workday/glimpse/renderer` in browser renderer bundles).

### Release-to-release upgrade diffs

Use the programmatic `diffSnapshots` and `writeReleaseIndex` exports from `@workday/glimpse` to
compare archived snapshot baselines across published versions. Pass a distinct per-release `outFile`
(for example `releases/<version>.json`) to `diffSnapshots` and reference those files in
`writeReleaseIndex` (`glimpse-releases.json`). When no `glimpse-diff.json` is present in `outDir` (a
valid `glimpse-diff.json` takes precedence), the workbench Diff view falls back to
`glimpse-releases.json` and renders a release timeline with selector/ARIA impact analysis and
upgrade prompts.

### Open in local editor

Configure Cursor, VS Code, Zed, or a custom URI template under **Environment → Editor** (or via the
inline **Editor** setup in Focus Mode's **Code** tab) to open example, doc, and spec files directly
in your editor. In `glimpse dev`, the project root is detected automatically.

## <img src="./assets/glimpse.svg" width="32" height="32" align="absmiddle" alt=""> Output

- `canvas.html?id=<exampleId>&fw=<framework>&theme=light|dark&dir=ltr|rtl` — standalone isolated
  canvas driven over a validated `postMessage` bridge (`glimpse:mount`, `glimpse:set-props`,
  `glimpse:reset-props`, `glimpse:get-state`, `glimpse:set-env`, `glimpse:run-steps`,
  `glimpse:inspect`, `glimpse:audit`, `glimpse:highlight`, `glimpse:agent-call`).
- `glimpse-manifest.json` — every `example × variant × environment` mapped to its transitive
  module-graph hash (the Tier 1 diff gate).
- `glimpse-diff.json` — emitted by `glimpse diff` into `outDir` alongside copied baseline WebP
  images under `img/`.
- `glimpse-a11y.json` — written to `outDir` by `audit` and `diff --audit`, or to the baseline
  directory by `snapshot --audit`.
- `.glimpse-cache/` — incremental cache for the preview runtime and example bundles.
