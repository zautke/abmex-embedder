# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). Versions follow the org versioning protocol (`<major>.<minor>.<patch>.<build>`; npm publishes `<major>.<minor>.<patch>`).

## [Unreleased]

## [0.0.5] - 2026-12-26

### Fixed

- Findings of the review of `development` for `main`: `sidecarHttp` refuses a model id that differs from `expectModel` before any text is sent; a query that joined another caller's request in flight ends when its own signal aborts; `createIndexSql` keeps index names of different spaces apart on long table names. `fix/main-review-findings`
- main review findings (`fix/main-review-findings`)
  - 31 · [e8f17a0](https://github.com/zautke/abmex-embedder/commit/e8f17a041a3da7124c534f74a1926af5ebbbf60c) docs(changelog): task bullet for fix/main-review-findings
  - 32 · [b48c07d](https://github.com/zautke/abmex-embedder/commit/b48c07d3e85f19e29ab287c3536a3e3c3e46f87d) fix(sidecar): refuse a model id other than expectModel before any text is sent
  - 33 · [2c68ac1](https://github.com/zautke/abmex-embedder/commit/2c68ac1fc5309fa6ec203f94d7c08f1b37489b2e) fix(query-cache): a joined query is released by its own abort signal
  - 34 · [f0f115f](https://github.com/zautke/abmex-embedder/commit/f0f115f606ee586183a5c99230de384390ed4d8a) fix(postgres): index names of different spaces stay apart on long table names

## [0.0.4] - 2026-12-24

### Changed

- The development pin on `@abmex/ui-v2` moves from 0.0.20 to 0.0.39, so the React parts are built and tested against the current design system. The published peer range (`>=0.0.20`) is unchanged. `chore/ui-v2-pin`
- ui v2 pin (`chore/ui-v2-pin`)
  - 27 · [d129ee7](https://github.com/zautke/abmex-embedder/commit/d129ee74182773b697da57204af00a12d10afba4) docs(changelog): task bullet for chore/ui-v2-pin
  - 28 · [37b9a4f](https://github.com/zautke/abmex-embedder/commit/37b9a4f1410a646b216f4f0b7dd5b76bdfc08810) build(deps): development pin on @abmex/ui-v2 0.0.39

## [0.0.3] - 2026-12-20

### Added

- `ollama({ healthTimeoutMs })`: the model-list request behind `health()` and `listModels()` takes its own timeout (default 5000 ms, unchanged), for daemons whose model store is slow to list (`feat/ollama-health-timeout`)
  - 23 · [a9c5120](https://github.com/zautke/abmex-embedder/commit/a9c5120) docs(changelog): task bullet for the Ollama health timeout option
  - 24 · [3870af9](https://github.com/zautke/abmex-embedder/commit/3870af9) feat(ollama): healthTimeoutMs option for the model-list request

## [0.0.2] - 2026-12-20

### Changed

- Re-slot the npm version one place down (owner decision 2026-12-19/20, `X.Y.Z` becomes `0.X.Y`) so old merge bumps become patches and promotions become minors (`chore/version-reslot`)

  | Old | New | npm action |
  |---|---|---|
  | `0.1.0` | `0.0.1` | republished from its release commit `4284b9b` on the publish-source branch `chore/republish-0.0.1` (never merged); unpublish `0.1.0` |
  | `0.2.0` (never published) and the interim `0.1.1` (published by the `fix/semver-and-dev-publish` merge) | `0.0.2` | published from `development` on merge of this change; unpublish `0.1.1` |

  - `@abmex/ui-v2` moves to `0.0.20` (npm re-slot of `0.19.0`/`0.20.0`): dev dependency `^0.0.20`, optional peer `>=0.0.20`; `@abmex/themes@0.0.20` and `@abmex/ui-v2@0.0.20` are release-age exempt in `pnpm-workspace.yaml`
  - 21 · chore(release): 0.0.2

## [0.1.1] - 2026-12-20

### Changed

- Version scheme moved to the org protocol (patch per task merge, build per commit) and the publish workflow publishes on every merge into `development`, `main` or `release`; the 0.2.0 merge below is renumbered 0.1.1 because 0.2.0 was never published (`fix/semver-and-dev-publish`)
  - 15 · [4428a9d](https://github.com/zautke/abmex-embedder/commit/4428a9d) docs(changelog): Keep a Changelog format; task bullet for the version-scheme fix
  - 16 · [3d722e2](https://github.com/zautke/abmex-embedder/commit/3d722e2) ci(publish): publish on every merge into development, main or release
- Consume `@abmex/ui-v2` 0.19.0 from npm instead of a local checkout link (optional peer `>=0.19.0`); CI no longer builds ui-v2 from source and the linked-copy test workarounds are removed. Merged 2026-12-19 as 0.2.0 under the superseded rule (`chore/ui-v2-from-npm`)
  - 13 · [d890d21](https://github.com/zautke/abmex-embedder/commit/d890d21) chore: consume @abmex/ui-v2 from npm; release 0.2.0
- npm OIDC trusted-publishing workflow ported from the design system (`chore/publish-oidc-sync`)
  - 10 · [c78ab40](https://github.com/zautke/abmex-embedder/commit/c78ab40) ci: port OIDC publish workflow from design-system
  - 11 · [f800ad3](https://github.com/zautke/abmex-embedder/commit/f800ad3) ci(publish): keep default persisted GITHUB_TOKEN so the tags step can push

## [0.1.0] - 2026-12-19

### Added

- First release of `@abmex/embedder` (`feat/initial-package`):
  - Pipeline: `embed()` streams a source, chunks it (cl100k, 512/64 by default), embeds through an `EmbeddingModelProvider`, and writes to a `VectorSink`. `estimate()` returns chunks, tokens and cost for the spend gate.
  - Spaces: every write, read and query-cache entry is scoped by a space fingerprint, so vectors from different models or settings never mix. Rows are keyed by content hash; changed text replaces its row and a shortened item has its stale tail removed.
  - Providers: `ollama`, `openai`, `sidecarHttp`, `fromAiSdk` (AI SDK embedding spec V4). Over-long input is an error, never truncated; error messages are redacted so input text and keys do not reach logs.
  - `./postgres`: pgvector sink (`vector` or `halfvec`) with DDL helpers. `./eval`: recall@k, MRR, nDCG, leakage check, paired randomization test.
  - `./react`: `EmbeddingModelPicker`, `EstimateConfirm`, `EmbedProgress`, `EmbedderPanel` on `@abmex/ui-v2` (ESM only; needs `@abmex/ui-v2` installed by the consumer).
  - Packaging: ESM and CommonJS builds with `.d.ts` and `.d.cts`; publint and Are The Types Wrong clean.
  - 2 · [6cde6a1](https://github.com/zautke/abmex-embedder/commit/6cde6a1) docs: approved design for @abmex/embedder
  - 3 · [0fc20b0](https://github.com/zautke/abmex-embedder/commit/0fc20b0) feat: scaffold package and freeze the contract in src/types.ts
  - 4 · [8187316](https://github.com/zautke/abmex-embedder/commit/8187316) feat: core pipeline, providers, postgres sink, eval and react entries
  - 5 · [20d79a7](https://github.com/zautke/abmex-embedder/commit/20d79a7) fix: review pass — stale-row removal, safer providers, spend gate, packaging
  - 6 · [b56f361](https://github.com/zautke/abmex-embedder/commit/b56f361) ci: allow the esbuild install script so a clean install succeeds
  - 7 · [3ad6e36](https://github.com/zautke/abmex-embedder/commit/3ad6e36) fix: count the document prefix in tokens; allow cleanup-only runs
  - 8 · [aa34505](https://github.com/zautke/abmex-embedder/commit/aa34505) docs: changelog entry for 0.1.0

[Unreleased]: https://github.com/zautke/abmex-embedder/compare/v0.0.5...HEAD
[0.0.5]: https://github.com/zautke/abmex-embedder/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/zautke/abmex-embedder/releases/tag/v0.0.4
[0.0.3]: https://github.com/zautke/abmex-embedder/compare/%40abmex%2Fembedder%400.0.2...%40abmex%2Fembedder%400.0.3
[0.0.2]: https://github.com/zautke/abmex-embedder/compare/%40abmex%2Fembedder%400.1.1...%40abmex%2Fembedder%400.0.2
[0.1.1]: https://github.com/zautke/abmex-embedder/compare/v0.1.0...%40abmex%2Fembedder%400.1.1
[0.1.0]: https://github.com/zautke/abmex-embedder/tree/v0.1.0
