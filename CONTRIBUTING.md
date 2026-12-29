# Contributing to Glimpse

Thank you for your interest in contributing to `@workday/glimpse`.

## Code of Conduct

By participating in this project, you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Development Setup

Requirements:

- Node.js `>=22.12.0` (see `.nvmrc`)
- Bun (required to run `npm run test:tear` simulation tests)
- Chrome or Chromium (optional, required for `test:browser` and `snapshot`/`diff`/`audit`)

```sh
npm install
npm run check
npm run test:tear
```

Available scripts:

- `npm run typecheck` — TypeScript type checking (`tsgo --noEmit`)
- `npm run lint` — type-aware `oxlint` with `--deny-warnings`
- `npm run format:check` — Prettier formatting check (`npm run format` to fix)
- `npm run test` — full Vitest suite
- `npm run test:unit` — Vitest without browser capture tests
- `npm run test:browser` — headless Chrome capture tests (`GLIMPSE_REQUIRE_BROWSER=1`)
- `npm run test:tear` — model-based simulation tests (`@anomaly/tear`)
- `npm run build` — compile `dist/`, prune public `.d.ts`, and bundle the prebuilt workbench shell
- `npm run check-package` — verify tarball contents, public types, and CLI smoke test

## Pull Requests

- Read [`ARCHITECTURE.md`](./ARCHITECTURE.md) before changing shell/preview boundaries, caching, or
  capture semantics.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles
  (for example `feat: ...`, `fix: ...`, `docs: ...`).
- Keep changes focused and include tests for behavioral changes.

## License

By contributing to Glimpse, you agree that your contributions will be licensed under the
[Apache License, Version 2.0](./LICENSE).
