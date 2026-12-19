# @abmex/embedder — design (2026-12-10)

## Intent
Turn the app-bound `src/server/embedder` (plus its UI) into a public, general-purpose
package: it takes text in, chunks and embeds it, and hands vectors to a sink. It knows
nothing about the host app. First consumers: claude-export-viewer (this repo), then
chatgpt-index (`/Volumes/MACDEV/chatgpt-index`).

## Goals
- `EmbeddingModelProvider` is the model contract (hard requirement).
- Egress is pluggable; Postgres/pgvector is ONE shipped sink.
- All embedding UI lives in the package, built on `@abmex/ui-v2`.
- No `process.env` reads, no host defaults, no Redux, no Next, no Drizzle in the package.
- Behaviour in this app is unchanged after the move (same tests, same UAT counts).

## Non-goals
- Search/retrieval (stays in the apps; `packages/search` is unrelated).
- Ingest/parsing of exports. Telemetry storage (the package only emits events).
- Replacing chatgpt-index's Python sidecar (the package can call it over HTTP).

## Anti-goals
- A package that needs this app's tables, env names or MUI to work.
- Silent vector corruption: mixed models, wrong width, truncated input.

## Approaches considered
- A. Move providers and chunker only. Rejected: every consumer rewrites the loop.
- Location: first drafted as `packages/embedder` inside claude-export-viewer; the user moved it to its own public repo.
- B. Core + generic loop, app keeps storage and UI. Rejected by the user: UI and a
  Postgres sink must ship in the package.
- **C (chosen). Full pipeline package with ports:** source → chunk → provider → sink,
  events out, React UI and a Postgres sink as optional entry points.

## Shape
Own public repo `zautke/abmex-embedder` (single package at the repo root), name `@abmex/embedder`, version 0.1.0, ESM + CJS via tsup
(tsup), `publishConfig.access: public`. Publish workflow copied from
abmex-design-system (`publish.yml`, npm trusted publishing on GitHub release).

Entry points:
| Entry | Contents | Peer deps |
|---|---|---|
| `.` | types, chunker, pipeline, providers, memory sink, failure classes, vector stats, query cache | `js-tiktoken` (dep) |
| `./postgres` | pgvector sink | `pg` |
| `./react` | UI | `react`, `@abmex/ui-v2` |
| `./eval` | recall@k, MRR, nDCG, gold-set runner | none |

### Model contract
```ts
interface EmbeddingModelProvider {
  readonly id: string;                       // 'ollama' | 'openai' | 'sidecar' | custom
  embeddingModel(modelId: string, opts?: { dimensions?: number }): EmbeddingModel;
  listModels?(): Promise<ModelInfo[]>;       // for the picker
  destination?(): Destination;               // lan/external label for the spend gate
}
interface EmbeddingModel {
  readonly provider: string; readonly modelId: string; readonly dimensions: number;
  readonly maxBatch: number; readonly prefixes?: { document: string; query: string };
  embed(texts: string[], o?: { kind?: 'document' | 'query'; signal?: AbortSignal }): Promise<EmbedResult>;
  health(): Promise<ProviderHealth>;
}
```
Built-in providers: `ollama({baseUrl, keepAlive, timeoutMs})`, `openai({apiKey, baseUrl})`,
`sidecarHttp({baseUrl, guards})`, and `fromAiSdk(model)` wrapping any AI SDK
`EmbeddingModel` (structural typing; `ai` is not a dependency). Every model asserts
vector width and count; Ollama keeps `truncate:false`.

### Pipeline
```ts
embed({ source, model, sink, chunk?, context?, concurrency?, batchSize?, retry?, signal?, onEvent? })
  : Promise<EmbedReport>
```
- `source`: `AsyncIterable<{ id: string; text: string; meta?: Record<string, unknown> }>`.
- chunk: existing chunker (cl100k 512/64 default, strategies kept), options per call.
- `context?: (item) => string`: header prepended for embedding only (poached from
  chatgpt-index); stored text stays raw.
- dedup: `sink.has(keys)` skips stored chunks (resume); optional content hash in the key.
- retry: exponential backoff, default 5 attempts, on 5xx/429/timeout/network.
- events: typed union (`estimate`, `batch.ok`, `batch.error`, `persist.ok`, `done`).
  The app maps these to its telemetry and OTel spans.
- `estimate({source, model, chunk})` returns chunks, tokens, cost (price table injected).

### Sink contract
```ts
interface VectorSink {
  has(keys: ChunkKey[]): Promise<Set<string>>;
  write(rows: VectorRow[]): Promise<{ inserted: number; conflicts: number }>;
}
```
`postgresSink({ pool, table, columns, vectorType: 'halfvec'|'vector', dimensions, pad?, scope? })`
covers both schemas: CEV (`embeddings_<dim>`, `space_id` scope) and chatgpt-index
(one `embeddings` table, zero-pad to 1536, `model_id` scope). `memorySink()` for tests
and small uses.

### UI (`./react`)
`EmbeddingModelPicker`, `EstimateConfirm` (the spend gate), `EmbedProgress` (batches, rate, ETA,
failure classes), composed as `EmbedderPanel`. Data comes from an injected
`EmbedderUiClient` (list models, estimate, start, subscribe to events); no fetch URLs,
no store. `@abmex/ui-v2` is not on npm yet (E404 on 2026-12-10), so until it is
published this repo consumes it by git path and `./react` cannot be installed from npm
by others.

### What stays in the app
`dnsLocal`, `embedderConfig.ts` (env → config objects), spaces tables and status
updates, `verify.ts`, telemetry mapping, API routes, an RTK-backed `EmbedderUiClient`,
and the knobs that are not about embedding.

## Order of work
1. Scaffold package; move types, chunker, failure classes, metrics, providers; app imports from the package.
2. Pipeline + memory sink + retry + context header + query cache; unit tests.
3. Postgres sink; `backfill.ts` becomes a thin caller; UAT re-embed parity.
4. `./eval`.
5. `./react` on ui-v2; `KnobsPanel` embedding sections replaced.
6. Publish workflow; chatgpt-index adoption is a separate PR in that repo.

## Left to the builder
File layout inside the package, event field names, test split.

## Open, owner = user
- First npm publish of `@abmex/embedder` (login needed once; trusted publishing after).
- `@abmex/ui-v2` publication timing.

## Amendment 2026-12-12 — audit recommendations folded in (contract: `src/types.ts`)
The chatgpt-index audits (kb `projects/abmex-embedder/audits/`) showed the failure this
package must make impossible: vectors from different models or settings mixing silently.
`src/types.ts` is now the frozen contract and supersedes the sketches above where they differ.

- **Space (R1).** `EmbeddingSpace` carries provider, model, width, chunk settings, prefixes
  and context id, with a sha256 `fingerprint`. Every sink call and query-cache entry is scoped by it.
- **Content hash and replace (R2).** `ChunkKey` includes `contentHash`. `VectorSink.write`
  replaces a row whose content changed and reports real `inserted`/`conflicts`; `delete` is required.
- **Model contract (R3, R4).** `EmbedResult` is defined; `health()` is optional;
  `fromAiSdk(model, {dimensions, prefixes, maxInputTokens})`. Models declare `maxInputTokens`,
  tokenizer, native width, Matryoshka widths and `normalized`; over-long input is an error, never truncated.
  Zero-padding is a Postgres sink option, not a model behaviour.
- **Prefixes and cache (R5).** The model applies its prefixes by `kind`; the query cache is
  keyed by space fingerprint, kind and text.
- **Retries and batching.** Backoff with jitter honours `Retry-After`; optional token-budget batching;
  vector statistics on every batch event.
- **chatgpt-index (R6).** It must migrate its table (model in the unique key, content hash,
  space-filtered queries) before adopting; that is a separate PR in that repo.
