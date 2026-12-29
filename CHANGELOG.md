# @workday/glimpse changelog

`+` add; `~` change; `!` fix; `-` remove; `->` effect; `a|b` union; `k?` optional

## 1.1.0 (2026-12-29)

breaking:no; migrate:none; baselines:valid; deps:[rolldown]

- **cli**
  - `+` `glimpse mcp [--config <f>] [--url <u>] [--baseline <d>] [--chrome <p>]`: NDJSON JSON-RPC
    2.0 stdio (`stdout` protocol-only; logs + `console.{log,info,debug,dir}` -> `stderr`; 4MiB/line;
    streaming UTF-8). Instant `initialize` (`2025-06-18|2025-03-26|2024-11-05`), `ping`,
    `tools/list`, `tools/call`. Lazy CDP Chrome -> `window.$glimpse`. Omit `--url` -> starts
    loopback `glimpse dev` (`.glimpse-cache/mcp-*`); pass `--url` -> connects to any `http(s)`
    Glimpse site (no local config). Auto-accepts JS dialogs; resets Chrome on
    `closed|timeout|oversized`; waits for nav + `$glimpse` on `glimpse_open_doc`,
    `glimpse_open_example` (remounts `framework`), `glimpse_batch` (resumes post-nav steps).
    Annotations: `destructiveHint:true` only on `glimpse_accept_baseline` (others `false`);
    `openWorldHint:false`.
- **tools** (`window.$glimpse`, WebMCP, `glimpse mcp`)
  - `+` `glimpse_inspect_element({selector, example?, framework?, styles?})`: `selector`<=500;
    `styles`<=40 (kebab|camelCase) ->
    `{example, framework, env:{theme,dir}, selector, found, matchCount, hint?, tag?, id?, classes?, text?, role?, name?, states?, focused?, rect?:{x,y,width,height}, styles?, attributes?}`.
    Queries light DOM & open shadow roots separately (cross-shadow combinator -> `found:false` +
    `hint`); skips `[data-glimpse-internal]`; redacts password `value`.
  - `~` `glimpse_open_example`: cross-doc nav keeps `?fw=<framework>`.
  - `~` `glimpse_batch`: stops in-page on `{navigating:true}`, sets `navigating:true`.
- **config** (`glimpse.config.{ts,mts,mjs,js}`)
  - `+` `siteUrl?:string`: `http(s)` root incl `basePath` (no creds/query/hash) -> `rel=canonical`,
    `og:url`.
  - `+` `ogImage?:string`: `http(s)` URL or relative path vs `siteUrl` (throws on config load if
    relative without `siteUrl` or `..`; not copied to `outDir`, host separately) -> `og:image`,
    `twitter:image`, `twitter:card=summary_large_image`.
  - `!` `importConfig`: atomic temp+rename in `.glimpse-cache/config/`.
- **fence** (` ```glimpse ` YAML)
  - `+` `wrap?:boolean` (default `true`): `wrap:false` skips entire `preview` module
    (`setup`,`wrap`,`wrapReact`) in standard+sandbox previews; changes manifest hash.
- **controls** (`src/controls.ts`)
  - `+` 1-hop relative `import`/`import type` inside `config.root`
    (`.js`/`.mjs`->`.ts`/`.tsx`/`.d.ts`, dotted extensionless `./Button.types`, sibling types,
    cross-file intersections in per-file scopes, `extends`,`Pick`,`Omit`). Unresolved refs (2nd-hop,
    `ReactNode`) -> default-value inference; known non-scalars (functions, arrays, interfaces) ->
    skipped.
  - `+` `Control.description?:string` (<=300) from leading `/** */` JSDoc (ignores
    `/* */`,`/*** */`,`@tags`) -> Controls tooltip + `llms.txt`/`.md`.
- **capture/diff**
  - `~` Failed `StateCapture`: diagnostic WebP (3s cap -> `null` on timeout/dead page);
    `visual: Capture['visual']|null` (decoders still accept `visual:null`).
  - `~` `screenshot`: skips writing unchanged WebP screenshots to `outDir` when hash or perceptual
    diff matches verified baseline (reuses `{hash, path}`).
  - `!` `resolveDiffState`: selects failed states even if `visual.before===visual.after`.
- **html/runtime/shell**
  - `+` `Alt+.` shortcut: exits focused preview iframe (Docs -> reveals current doc in nav tree
    preserving return focus; Focus -> Focus bar; Diff -> Diff header); captured inside preview via
    `glimpse:exit-preview` (no-op when inert/dialog open).
  - `~` Generated pages: always emit `og:type=website`, `og:site_name`, `og:title`, `twitter:card`,
    `twitter:title` (+ `twitter:description` if description set).
  - `!` `collectCssTokens`: skips `@media` rules and `<style>`/`<link>` sheets whose `media` fails
    `window.matchMedia()`.
  - `~` Focus Code tab: shows source-load error reason + `Retry`.
  - `+` Protocol/exports: `glimpse:inspect-element`, `glimpse:element-inspection`,
    `glimpse:exit-preview`, `ElementInspection`, `ElementRect`.
- **build/ci**
  - `!` `BuildCache.save`: keeps current `a11y/glimpse-a11y-*.js`(+`.map`), prunes stale;
    `buildA11yBundle` writes atomically (`.map` then `.js`).
  - `~` `build`: overlaps a11y+shell+cached parallel related-files with bundling; parallel record
    creation; `copyFile` staging (~35% faster).
  - `!` `dev`/`discover`: always skip root `.glimpse-cache`; keep isolated `cacheDir` on reload;
    `dev` drains bounded oversized POST bodies (up to `max(2*limit, 2MiB)` / 200ms) before HTTP 413.
  - `+` `action.yml`: composite GitHub Action (`build`, `audit`+SARIF via `upload-sarif@v4`+nested
    `working-directory` URI prefixing+`category`, `diff`, `$GITHUB_STEP_SUMMARY`).
  - `~` `release.yml`: tag trigger `v*` -> `v*.*.*`.

## 1.0.0 (2026-12-22)

breaking:no; migrate:none; baselines:initial; deps:[rolldown]

- `+` Initial Apache-2.0 release: CLI (`init`,`dev`,`build`,`audit`,`snapshot`,`diff`,`skill`,
  `help`), `**/*.glimpse.md`, renderers (`react`,`wc`,`html`, custom), prebuilt workbench,
  `llms.txt`/`.md`, WebMCP, `window.$glimpse`.
