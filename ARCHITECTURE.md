# Glimpse architecture

Glimpse builds a documentation site from Markdown and plain example files. The workbench owns
navigation, controls and agent tools. Each live example runs in a preview iframe. The same preview
runtime drives interactive docs and headless capture.

## Shell and Focus Mode

The package build bundles the workbench in `src/shell/` with `@ui-sdk/web` and `@ui-sdk/core`. The
package check keeps both SDKs out of runtime dependencies and checks for unresolved SDK imports.
`glimpse build` copies the prebuilt shell from `dist/shell/`. The shell runs without React, leaving
React previews free to use the project's own version. Static builds omit `shell-dev.js` and load the
browser compiler in `shell-playground.js` on demand.

On a component page, the compact Agent Rail copies page or example Markdown and offers prompts for
tasks such as adapting an example or auditing accessibility. The example copy includes live props,
edits and declared interaction states.

A link ending in `?focus=1#<example>` opens Focus Mode. CSS hides the surrounding docs and expands
the active example in place. Switching modes leaves the iframe mounted and preserves its state. By
default, the workbench opens as a horizontal panel below the preview. It can also dock on the right.

Agent changes to controls, source or CSS appear live in Focus Mode. **Agent remix** tracks them per
example and framework. **Keep** leaves the changes in the preview. **Revert** restores the previous
controls or edit. Neither action saves a source file.

## Preview isolation and live edits

Treat repository examples as trusted code. On a static site, the original `canvas.html` preview
shares the shell's origin. Its iframe separates styles, document state and framework instances. For
ordinary canvas messages, the shell and preview check the sender window and expected origin.
`src/runtime/protocol.ts` validates message shapes and limits payloads.

The build renders Markdown through `src/markdown.ts`, which escapes raw HTML and checks URL schemes.
The file helpers in `src/paths.ts` check resolved paths, file types and size limits before serving
project files. Bundling also permits dependencies from ancestor `node_modules` directories.

### Local development

On loopback, `glimpse dev` serves the shell at `http://127.0.0.1:4173` by default. The preview
server hosts the canvas, preview bundles and external `.map` source maps on a separate origin. It
tries the next port (`4174` by default) and falls back to an available port. Both servers send
`Cache-Control: no-store`.

The local server compiles live edits with Rolldown. The canvas mounts them on the preview origin.
The same-origin policy separates the preview from the shell. The canvas restricts `frame-ancestors`
to the shell origin, and the shell restricts its own ancestors to `'self'`. Edited code retains
ordinary browser privileges on the preview origin, including network access.

Only the shell server accepts requests to compile edits, save source or accept baselines. These
POSTs require a loopback bind, a valid loopback `Host`, JSON and the session's `X-Glimpse-Token`.
When present, `Origin` and the Fetch Metadata header `Sec-Fetch-Site` must indicate the same origin.
Binding to a non-loopback address disables these operations and the separate preview server.

The workbench sends the SHA-256 digest of the original source as `expectedBaseHash` on save. The
server resolves the variant inside the project and checks the supplied hash against the file on disk
before writing atomically. A stale hash or a concurrent save to that file returns HTTP 409.

Live reload uses `fs.watch`. On `EMFILE` or another watch failure, the server falls back to polling
up to 4,096 entries at most 32 levels deep. It retries failed watches on rebuild and stops polling
once native watches recover.

### Static sites

The browser compiles live edits using the published playground assets. It mounts the result in a new
`<iframe sandbox="allow-scripts">` with an opaque origin. Edited code cannot access the shell's DOM
or storage. A strict Content Security Policy blocks script-initiated network requests and remote
resource loads (`default-src 'none'`, `connect-src 'none'`). The shell transfers the compiled bundle
and exchanges preview messages over a dedicated `MessageChannel` after a nonce handshake. Static
sites expose no file writes.

## Bundling, CSS and build scale

`@workday/glimpse` ships a Node.js ESM CLI for Node 22.12.0 or later. Rolldown is its only required
runtime dependency. It bundles the config, preview runtime and example entries, splitting shared
code into chunks.

- **Renderers.** React, Web Components (including vanilla DOM) and HTML are built in. To add a
  framework, register a renderer in `renderers` and implement `mount`, `update` and `unmount` using
  `@workday/glimpse/renderer`. The longest matching file suffix wins.
- **Styles.** The optional `cssTransform(css, file)` hook returns CSS synchronously or
  asynchronously. It runs before Glimpse scopes local classes in `*.module.css` and exports a class
  name map. Plain CSS retains its selectors.
- **Cache.** The v4 build cache stores each distinct module record once in a shared `modules` table.
  Each build unit records its dependency graph as indices into that table. Glimpse rebuilds units
  that share modules with a stale unit together to avoid duplicate module instances. Development and
  static builds use separate caches.
- **Source delivery.** The shell loads metadata from `glimpse-data.json` and fetches example source
  on demand from `sources/<docId>.json`. At build time, Glimpse follows relative imports within the
  project and includes resolved dependencies as `relatedFiles`. It limits traversal depth, file
  count, resolution attempts and total bytes per example file.

## Capture, diff and audit

A capture target is one live example, framework and environment. Glimpse combines light and dark
themes with LTR and RTL at 1280 × 800.

### Tier 1. Reuse verified results

`glimpse build` writes a hash for each target to `glimpse-manifest.json`. It covers the module
graph, compiled output, runtime, configuration, global CSS order, example fence (including
`states:`) and environment.

`snapshot` and `diff` reuse a successful baseline entry when its `manifestHash` and `captureVersion`
match, the declared states match and every initial and state image verifies against its SHA-256
digest. `captureVersion` fingerprints the capture revision, Chrome flags, platform, architecture and
deterministic setup. A fully reusable run skips Chrome.

### Tier 2. Capture and compare

Glimpse drives headless Chrome through the Chrome DevTools Protocol. It fixes the clock and random
seed, requests reduced motion and blocks external network requests. It records the initial view and
replays each declared state from a fresh mount. The initial view and each successful state get a
WebP screenshot at `img/<ab>/<sha256>.webp`. Failed states record a failure without an image.
Behavioral records include the normalized accessibility tree, rounded bounding boxes, focus and step
results.

`snapshot` writes `glimpse-snapshot.json` and images to the baseline directory. During `diff`,
identical image hashes skip pixel comparison. For different hashes, Chrome decodes both images and
compares pixels using the same perceptual YIQ function as the workbench's Pixels view
(`src/diff-report.ts`). The per-pixel threshold defaults to `0.1`. If no pixel exceeds it and the
dimensions match, Glimpse reuses the baseline image. The workbench reads `glimpse-diff.json` and the
referenced images from the output directory and draws highlights on demand.

### Accessibility audits

Installing the optional `axe-core` peer enables the shared audit runner in the workbench and CLI
unless `a11y.enabled` is `false`. The default tags cover WCAG 2.0 and 2.1 A/AA and 2.2 AA.
Page-level rules such as landmark requirements are disabled for isolated components.

`glimpse audit --baseline <dir>` reads `<dir>/glimpse-a11y.json` for Tier 1 reuse. Each requested
state, including the initial view, needs a result without execution errors and a matching
`manifestHash`. The report must match both `captureVersion` and `axeVersion`. The latter
fingerprints the audit bundle, selected tags and disabled rules. A Chrome version change detected
during a partial run triggers a fresh run for reused targets.

`snapshot --audit` and `diff --audit` run axe in the same browser pass as fresh captures. When
screenshots are reusable but audit results are missing or stale, Glimpse runs just the audits for
those targets. `snapshot --audit` writes `glimpse-a11y.json` alongside the baseline. `diff --audit`
and `audit` write it to the site output directory.

## Agent Skills

Project skill publishing defaults to `skills: false`. Set `skills: true` to discover
`skills/*/SKILL.md`, or supply a glob or an array of globs to select files. Each skill needs a
frontmatter `name` matching its parent directory and a `description`. The build publishes a rendered
page, the original file, and a shareable Skills overview page at `skills/index.html` (plus
`skills/index.md`), which can be customized with an authored `skills/index.glimpse.md`.
Independently, `glimpse skill` prints the package's own `skills/glimpse/SKILL.md`.

## WebMCP and the preview agent

The shell registers tools through `document.modelContext` or `navigator.modelContext` when
`registerTool` is available. The same tools are available through `window.$glimpse` without native
WebMCP support.

| Task                   | Tools                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| Browse                 | `glimpse_list_components`, `glimpse_open_doc`, `glimpse_open_example`                    |
| Read source and tokens | `glimpse_get_source`, `glimpse_list_tokens`                                              |
| Drive previews         | `glimpse_set_controls`, `glimpse_reset_controls`, `glimpse_set_env`, `glimpse_run_state` |
| Inspect and audit      | `glimpse_inspect_ax`, `glimpse_get_preview_html`, `glimpse_audit_a11y`                   |
| Edit and hand off      | `glimpse_edit_example`, `glimpse_reset_edit`, `glimpse_get_prompt`                       |
| Review diffs           | `glimpse_get_diff`, `glimpse_accept_baseline` (dev only)                                 |
| Read skills            | `glimpse_list_skills`, `glimpse_get_skill`                                               |
| Run a sequence         | `glimpse_batch`                                                                          |

The shell registers `snapshot`, `query` and `act` only when the active preview reports `agent: true`
in `glimpse:ready` for the current example and framework. The canvas derives this flag from
`window.glimpseAgent`. The shell forwards calls to that preview and withdraws the tools when the
active preview no longer qualifies. Declared states can also use `act` steps.
