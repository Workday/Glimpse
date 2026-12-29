# Changelog (`@workday/glimpse`)

Format: machine-oriented release ledger for coding agents. Each version lists breaking status,
migration actions, and exact API, CLI, config, fence, MCP tool, protocol, and runtime deltas.
Bundled in the published npm package at `node_modules/@workday/glimpse/CHANGELOG.md`.

## [1.1.0] - 2026-12-29

- `breaking`: `false`
- `migration_required`: `false`
- `capture_version_changed`: `false` (existing `.glimpse-snapshots` baselines remain valid)
- `runtime_dependencies`: `["rolldown"]` (unchanged)

### CLI

- Added `glimpse mcp [--config <file>] [--url <url>] [--baseline <dir>] [--chrome <path>]`:
  - Transport: newline-delimited JSON-RPC 2.0 over stdio (`stdout` is protocol-only; logs and
    in-process `console.{log,info,debug,dir}` redirect to `stderr`; 4 MiB line limit; UTF-8
    streaming decoder).
  - Methods: `initialize` (immediate, no Chrome boot; negotiates `2025-06-18` / `2025-03-26` /
    `2024-11-05`), `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
  - Backend: lazy headless Chrome via CDP attached to `window.$glimpse` (single shared registry with
    WebMCP). Without `--url`, auto-starts loopback `glimpse dev` with an isolated per-process
    `.glimpse-cache/mcp-*` directory. With `--url`, connects to any `http(s)` Glimpse site without
    requiring a local project/config.
  - Lifecycle: auto-accepts JS dialogs (`alert`/`confirm`/`prompt`), resets Chrome session on
    `closed`/`timeout`/`oversized` CDP errors, awaits post-navigation `window.$glimpse` readiness on
    `glimpse_open_doc`, `glimpse_open_example` (re-mounting requested `framework`), and
    `glimpse_batch` (continuing remaining steps across page navigations).
  - MCP `annotations`: `destructiveHint: true` only on `glimpse_accept_baseline`; `false` on all
    other tools; `openWorldHint: false`.

### MCP / WebMCP Tools (`src/shell/tools.ts`, `window.$glimpse`)

- Added `glimpse_inspect_element`:
  - Input: `{ selector: string, example?: string, framework?: string, styles?: string[] }`
    (`selector` max 500 chars; `styles` max 40 property names, kebab-case or camelCase).
  - Output:
    `{ example, framework, env: { theme, dir }, selector, found, matchCount, hint?, tag?, id?, classes?, text?, role?, name?, states?, focused?, rect?: { x, y, width, height }, styles?, attributes? }`.
  - Behavior: searches light DOM and open shadow roots individually (excluding
    `[data-glimpse-internal]`), redacts `value` on `<input type="password">`, emits a shadow-DOM
    `hint` when a combinator selector returns `found: false`.
- Changed `glimpse_open_example`: cross-document navigation now preserves `?fw=<framework>` in URL.
- Changed `glimpse_batch`: stops executing remaining in-page steps immediately when a step returns
  `{ navigating: true }` and sets `navigating: true` on the batch result.

### Config (`glimpse.config.{ts,mts,mjs,js}`)

- Added `siteUrl?: string`: absolute `http(s)` root URL (including `basePath`, no credentials,
  query, or hash). Emits `<link rel="canonical">` and `<meta property="og:url">` on generated index
  and doc pages.
- Added `ogImage?: string`: absolute `http(s)` URL or relative path resolved against `siteUrl`
  (throws if relative without `siteUrl` or contains `..`). Emits `og:image`, `twitter:image`, and
  switches `twitter:card` from `summary` to `summary_large_image`. Does not copy files into
  `outDir`.
- Changed `importConfig`: bundled config modules in `.glimpse-cache/config/` now write atomically
  (temp file + `renameWithRetry`) to prevent concurrent startup import races.

### Markdown Fences (`**/*.glimpse.md`)

- Added `wrap?: boolean` on ` ```glimpse ` fences: `wrap: false` opts that example out of the entire
  shared `preview` module (`setup`, `wrap`, `wrapReact`) in both standard and sandboxed previews,
  and updates the variant manifest hash.

### Controls Inference (`src/controls.ts`)

- Added 1-hop relative `import` / `import type` resolution inside `config.root` (ESM `.js`/`.mjs` →
  `.ts`/`.tsx`/`.d.ts`, dotted extensionless imports like `./Button.types`, sibling types within the
  imported file, cross-file intersections in per-file scopes, `extends`, `Pick`, `Omit`).
- Preserved fallback to default-value inference (`inferKind`) when a prop references an unresolved
  type (e.g. 2nd-hop import, `ReactNode`) while still skipping known non-scalar types (functions,
  arrays, interfaces).
- Added `Control.description?: string` (max 300 chars) from leading `/** ... */` JSDoc summaries
  (ignores `/* */`, `/*** */`, and `@tag` lines). Surfaced in Controls panel tooltips and `llms.txt`
  / `.md` mirrors.

### Capture, Snapshot & Diff

- Changed failed interaction states (`StateCapture`): when `page` is alive on failure, captures a
  best-effort diagnostic WebP screenshot (3s cap) instead of `visual: null`. `decodeSnapshot` and
  `decodeDiffReport` remain backward-compatible with legacy `visual: null` failed states.
- Fixed `resolveDiffState`: selects failed states even when `visual.before === visual.after`.

### HTML, Runtime & Shell

- Changed `renderIndex` / `renderDocPage` (`src/html.ts`): always emit `og:type="website"`,
  `og:site_name`, `og:title`, `twitter:card`, and `twitter:title` even when no description is set;
  emit `twitter:description` when a description exists.
- Fixed `collectCssTokens` (`src/runtime/tokens.ts`): filters `@media` rules and stylesheet `media`
  attributes via `window.matchMedia()` so inactive rules do not overwrite active token values.
- Changed Focus Mode Code tab (`src/shell/panels/code.ts`): displays actual source-load failure
  reason and a `Retry` button on failed lazy fetches.
- Protocol (`src/runtime/protocol.ts`, `src/index.ts`): added `glimpse:inspect-element`
  (`HostMessage`), `glimpse:element-inspection` (`CanvasMessage`), and exported `ElementInspection`
  and `ElementRect` types.

### Build, Cache & CI

- Fixed `BuildCache.save`: retains the current `a11y/glimpse-a11y-*.js` (and `.map`) bundle across
  rebuilds instead of pruning it on every build; `buildA11yBundle` writes `.map` and `.js`
  atomically.
- Optimized `buildWithProject`: runs `buildA11yBundle`, `readShell`, and cached parallel
  `collectRelatedFiles` concurrently with `bundleUnits`; parallelizes `createRecord`; uses
  `copyFile` for cached chunks and shell assets during staging (~35% faster cold and warm builds).
- Fixed `src/dev.ts` and `src/discover.ts`: always ignore root `.glimpse-cache` and preserve
  isolated `cacheDir` across config reloads.
- Added composite GitHub Action `action.yml` (`build`, `audit` with SARIF upload via
  `github/codeql-action/upload-sarif@v4` and nested `working-directory` URI prefixing, `diff`, and
  `$GITHUB_STEP_SUMMARY` Markdown output).
- Narrowed `.github/workflows/release.yml` tag trigger to `v*.*.*`.

## [1.0.0] - 2026-12-22

- `breaking`: `false`
- `migration_required`: `false`
- `runtime_dependencies`: `["rolldown"]`
- Initial public Apache-2.0 release of `@workday/glimpse`:
  - CLI: `init`, `dev`, `build`, `audit`, `snapshot`, `diff`, `skill`, `help`.
  - Authoring: plain `**/*.glimpse.md` with `glimpse`, `glimpse-spec`, and `glimpse-catalog` fences.
  - Built-in renderers: `react`, `wc`, `html` plus custom renderers via `@workday/glimpse/renderer`.
  - Prebuilt workbench shell with Controls, Interactions, A11y (`axe-core`), Diff, Environment,
    Focus Mode, live dev/sandboxed editing, `llms.txt` / `.md` mirrors, WebMCP, and
    `window.$glimpse`.
