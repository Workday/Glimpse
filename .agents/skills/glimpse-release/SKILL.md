---
name: glimpse-release
description:
  Author agent-native CHANGELOG.md entries and cut a new @workday/glimpse release (version bump PR,
  verification, git tag vX.Y.Z, npm OIDC publish via release.yml, and optional floating v1 GitHub
  Action tag). Use when preparing, authoring, or deploying a Glimpse release.
---

# Glimpse Release & Changelog Skill

Use this skill whenever cutting a `@workday/glimpse` release or updating `CHANGELOG.md`.

## 1. Determine the Next Version

Inspect commits since the last `v*.*.*` tag:

```sh
git fetch origin --prune --tags
LAST_TAG="$(git describe --tags --match 'v*.*.*' --abbrev=0 origin/main)"
git log --oneline "${LAST_TAG}..origin/main"
```

Choose semver strictly from user-visible deltas since `$LAST_TAG`:

- **Major (`X.0.0`)**: breaking CLI, config, fence, protocol, or exported TypeScript API change.
- **Minor (`x.Y.0`)**: backward-compatible features (new CLI commands/flags, MCP tools, config/fence
  keys, exports).
- **Patch (`x.y.Z`)**: bug fixes, perf improvements, docs, or internal refactors only.

## 2. Authoring `CHANGELOG.md` (Agent-Only Terse Format)

`CHANGELOG.md` is bundled inside the published npm tarball
(`node_modules/@workday/glimpse/CHANGELOG.md`) and written **strictly for coding agents**, not
humans.

### Rules

1. **Zero fluff:** no marketing prose, no articles ("the", "a", "an") where unnecessary, no PR
   numbers/author credits, no emoji, no restating commit titles verbatim.
2. **Exact symbols & contracts:** name exact CLI flags, config keys, fence keys, MCP tool names,
   input/output shapes, limits, defaults, error conditions, and behavioral guarantees.
3. **Strict notation (must match the file header legend):**
   - `+` added | `~` changed | `!` fixed | `-` removed | `->` effect/output | `a|b`
     union/alternation | `k?` optional | `;` clause separator (never overload `|` as a separator!).
4. **Required release header (prepend right below the legend, newest first):**
   ```markdown
   ## X.Y.Z (YYYY-MM-DD)

   breaking:no|yes; migrate:none|<exact steps>; baselines:valid|recapture; deps:[rolldown]
   ```
   - `breaking`: `no` or `yes` (if `yes`, add a top `- **breaking**` bullet listing exact old -> new
     migrations).
   - `migrate`: `none` or terse action (`update X -> Y`).
   - `baselines`: `valid` unless `CAPTURE_VERSION` or snapshot/manifest hashes for existing examples
     changed (`recapture`).
   - `deps`: current `package.json` `"dependencies"` keys.
5. **Group under compact domain bullets** (include only domains with real changes): `cli`, `tools`,
   `config`, `fence`, `controls`, `capture/diff`, `html/runtime/shell`, `build/ci`.
6. **Compress ruthlessly without losing precision:** every line must answer _"what changed, what is
   the exact API/constraint, and what happens on edge/error cases?"_ in the fewest possible tokens.
7. **Keep `CHANGELOG.md` Prettier-clean** (`npm run format`).

### Example Entry

```markdown
## 1.2.0 (2027-01-15)

breaking:no; migrate:none; baselines:valid; deps:[rolldown]

- **cli**
  - - `glimpse audit --json-out <file>`: writes audit JSON to custom path (default
      `<outDir>/glimpse-a11y.json`).
- **config** (`glimpse.config.{ts,mts,mjs,js}`)
  - ~ `a11y.tags`: accepts custom axe tag strings (max 32 entries; throws on empty string at config
    load).
- **build/ci**
  - ! `build`: skips writing `.map` files when `dev:false`.
```

## 3. Prepare the Release PR (`chore/release-X.Y.Z`)

`main` is branch-protected — never push directly to `main`.

1. Confirm working tree is clean (`git status --short` must be empty), then branch from fresh
   `origin/main`:
   ```sh
   git status --short
   git checkout -b chore/release-X.Y.Z origin/main
   ```
2. Update `"version": "X.Y.Z"` in `package.json` (`src/version.ts` reads it dynamically; no other
   version constant exists) and check `"dependencies"` keys for the changelog `deps:[...]` header.
3. Prepend the new `## X.Y.Z (YYYY-MM-DD)` section to `CHANGELOG.md`.
4. Verify locally (every gate must pass):
   ```sh
   npm run format && npm run format:check
   npm run typecheck && npm run lint
   npm run test:unit && npm run test:tear
   npm run build && npm run check-package
   node dist/cli.js --version   # must print X.Y.Z
   ```
5. Commit and push the release branch:
   ```sh
   git add package.json CHANGELOG.md
   git commit -m "chore(release): vX.Y.Z"
   git push -u origin chore/release-X.Y.Z
   ```
6. Open the PR targeting `main` (title `chore(release): vX.Y.Z`, via T3 `pull_request_create`,
   `gh pr create --base main --head chore/release-X.Y.Z --title "chore(release): vX.Y.Z"`, or the
   GitHub web URL), wait for all CI checks (`Detect changes`, `Format check`, `Verify` 6-cell
   matrix, `Browser capture tests`) to pass, then squash-merge into `main`.

## 4. Tag & Deploy (`vX.Y.Z`)

`.github/workflows/release.yml` triggers ONLY on `v*.*.*` tags, verifies the tag matches
`package.json`'s `"version"`, re-runs the full test/browser/tear suite, publishes
`@workday/glimpse@X.Y.Z` to npm with `--provenance --access public` (OIDC Trusted Publishing), and
creates the GitHub Release (`gh release create --generate-notes`).

After the release PR is merged to `main`:

```sh
git fetch origin --prune --tags
git checkout main && git pull --ff-only origin main
test "$(node -p "require('./package.json').version")" = "X.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

Monitor the `Release` workflow at `https://github.com/Workday/Glimpse/actions/workflows/release.yml`
and verify `npm view @workday/glimpse version` prints `X.Y.Z`.

### Failure Recovery

- **Failed before `npm publish`:** fix on `main` via PR, delete the tag
  (`git push --delete origin vX.Y.Z && git tag -d vX.Y.Z`), and re-tag the fixed commit.
- **Failed after `npm publish` succeeded:** npm never allows republishing the same version — cut
  `X.Y.(Z+1)` instead.

### Optional: Floating Action Major Tag (`v1`)

Check whether `action.yml` changed since `$LAST_TAG`
(`git diff --name-only "${LAST_TAG}..origin/main" -- action.yml`). If it did (or on the first
release shipping `action.yml`), update the floating `v1` tag after `vX.Y.Z` succeeds:

- Because `.github/workflows/release.yml` only triggers on `v*.*.*`, moving `v1` does **not**
  trigger npm publish.
- Update with an annotated tag:
  ```sh
  git tag -fa v1 vX.Y.Z -m "v1 -> vX.Y.Z"
  git push -f origin v1
  ```
