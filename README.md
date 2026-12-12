# @abmex/embedder

A decoupled embedding pipeline. Text goes in, gets chunked, is embedded through an `EmbeddingModelProvider`, and the vectors go out to a pluggable `VectorSink`. The package knows nothing about your app: it reads no environment variables, has no default hosts or URLs, and needs no framework. Every URL, key and table name arrives as an argument.

Vectors are only comparable inside one **space**: the provider, model, vector width, chunk settings, prefixes and context header that produced them. `embed()` builds the space for you and scopes every sink read and write by its fingerprint, so vectors from different models or settings cannot mix silently.

## Install

```sh
pnpm add @abmex/embedder
```

`pg` (for `./postgres`) and `react` (for `./react`) are optional peer dependencies. Install them only when you use those entry points.

## Quick start

Embed a few notes with a local Ollama daemon into an in-memory sink, after an estimate that shows where the text goes:

```ts
import { embed, estimate, memorySink, ollama } from '@abmex/embedder';

const provider = ollama({ baseUrl: 'http://localhost:11434' });
const model = provider.embeddingModel('bge-m3:567m');
const sink = memorySink();
const source = [{ id: 'note-1', text: 'Vectors are only comparable inside one space.' }];

// The spend gate: chunks and counts locally, sends nothing.
const plan = await estimate({ source, model, sink, destination: provider.destination?.() });
console.log(`${plan.toEmbed} chunks, ${plan.tokens} tokens -> ${plan.destination?.label}`);

// Only after you (or your user) accept the estimate:
const report = await embed({ source, model, sink, onEvent: (e) => e.type === 'progress' && console.log(e.embedded) });
console.log(report.embedded, 'embedded,', report.failedBatches, 'failed batches');
```

Run it again against the same sink and nothing is embedded twice: chunks whose content hash is already stored are skipped, and a changed text replaces its stored row.

## Entry points

| Import | What it holds | Peer deps |
|---|---|---|
| `@abmex/embedder` | Types, chunker, `embed`, `estimate`, `createSpace`, providers, `memorySink`, retry, failure classes, vector statistics, query cache | none (`js-tiktoken` is a dependency) |
| `@abmex/embedder/postgres` | `postgresSink`, table and index DDL helpers for pgvector (`vector` or `halfvec`) | `pg` |
| `@abmex/embedder/react` | `EmbedderPanel`, `EmbeddingModelPicker`, `EstimateConfirm`, `EmbedProgress`, driven by an `EmbedderUiClient` you implement | `react`, `@abmex/ui-v2` |
| `@abmex/embedder/eval` | recall@k, MRR, nDCG, the gold-set runner, a leakage check and a paired randomization test | none |

## Providers

Each provider function returns an `EmbeddingModelProvider`; `provider.embeddingModel(modelId, options)` returns the `EmbeddingModel` that `embed` takes.

| Provider | Call | Notes |
|---|---|---|
| Ollama | `ollama({ baseUrl, keepAlive?, timeoutMs?, fetch? })` | `/api/embed` with `truncate: false` always; over-long input fails with `EmbedError.info.truncation`. Knows bge-m3, mxbai-embed-large, nomic-embed-text-v2-moe and embeddinggemma (width, prefixes, limits). |
| OpenAI and compatible servers | `openai({ apiKey, baseUrl, timeoutMs?, fetch? })` | `baseUrl` is required. Passes `dimensions` for text-embedding-3 models. Reads `Retry-After` into `EmbedError.info.retryAfterSeconds`. |
| chatgpt-index sidecar | `sidecarHttp({ baseUrl, expectModel?, destination?, timeoutMs?, fetch? })` | Calls `POST /embed/batch` and `GET /health` only, never `/store`. Set `expectModel`: a sidecar running another model throws before any text is sent. |
| Vercel AI SDK | `fromAiSdk(model, { dimensions, prefixes?, maxInputTokens?, maxBatch? })` | Wraps any AI SDK embedding model (spec V4) by structural typing; `ai` is not a dependency. Returns an `EmbeddingModel` directly. |

A model not in a provider's built-in table needs its width declared: `provider.embeddingModel('my-model', { dimensions: 384 })`. The package refuses to guess it. `EmbeddingModelOptions` also overrides `prefixes`, `maxInputTokens` and `maxBatch`.

Every model prepends its own task prefixes by `kind` (`'document'` or `'query'`; callers never do), and checks the vector count, width and finiteness before returning (`assertVectors`). A wrong answer is an `EmbedError`, never a silently corrupt space.

You can also implement `EmbeddingModelProvider` yourself; the contract is in `src/types.ts`.

## Privacy and the spend gate

Your text goes only where the provider you pass sends it, and nowhere else. The package has no telemetry, no default endpoint, and makes no network call of its own. Each provider reports where it sends text through `provider.destination()`: `kind: 'lan'` for a local-network host, `'external'` otherwise. The sidecar defaults to `'external'` because it forwards to whatever it is configured for; pass `destination` when you know better.

`estimate()` is the spend gate. It chunks your source exactly as `embed()` would, drops chunks the sink already holds, counts tokens, prices them from a `prices` table you supply, and reports the `destination`, all without sending anything. Show that to the person who pays, and call `embed()` only after they confirm. The React `EmbedderPanel` enforces this order: its `start` callback runs only from the confirm button of the estimate screen.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Tests never call a real embedding endpoint: providers are tested with a mocked `fetch`. The Postgres integration test runs only when `EMBEDDER_TEST_DATABASE_URL` points at a database with pgvector.

## License

MIT, copyright abmex.
