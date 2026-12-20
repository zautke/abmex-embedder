# Changelog

## 0.2.0

- `@abmex/ui-v2` is now consumed from npm (0.19.0) instead of a local checkout link. `./react` installs from npm for everyone: `pnpm add @abmex/embedder @abmex/ui-v2 react react-dom`. The optional peer range is `>=0.19.0`.
- CI no longer builds `@abmex/ui-v2` from the design-system repository; `scripts/ci-ui-v2.sh` is removed. The test config no longer needs its React dedupe and react-aria inline workarounds, which existed only for the linked checkout.

## 0.1.0

First release.

- Pipeline: `embed()` streams a source, chunks it (cl100k, 512/64 by default), embeds through an `EmbeddingModelProvider`, and writes to a `VectorSink`. `estimate()` returns chunks, tokens and cost for the spend gate.
- Spaces: every write, read and query-cache entry is scoped by a space fingerprint, so vectors from different models or settings never mix. Rows are keyed by content hash; changed text replaces its row and a shortened item has its stale tail removed.
- Providers: `ollama`, `openai`, `sidecarHttp`, `fromAiSdk` (AI SDK embedding spec V4). Over-long input is an error, never truncated; error messages are redacted so input text and keys do not reach logs.
- `./postgres`: pgvector sink (`vector` or `halfvec`) with DDL helpers. `./eval`: recall@k, MRR, nDCG, leakage check, paired randomization test.
- `./react`: `EmbeddingModelPicker`, `EstimateConfirm`, `EmbedProgress`, `EmbedderPanel` on `@abmex/ui-v2` (ESM only; needs `@abmex/ui-v2` installed by the consumer).
- Packaging: ESM and CommonJS builds with `.d.ts` and `.d.cts`; publint and Are The Types Wrong clean.

### Commits
- 3ad6e36 fix: count the document prefix in tokens; allow cleanup-only runs
- b56f361 ci: allow the esbuild install script so a clean install succeeds
- 20d79a7 fix: review pass — stale-row removal, safer providers, spend gate, packaging
- 8187316 feat: core pipeline, providers, postgres sink, eval and react entries
- 0fc20b0 feat: scaffold package and freeze the contract in src/types.ts
- 6cde6a1 docs: approved design for @abmex/embedder
