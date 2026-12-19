# @abmex/embedder

A decoupled embedding pipeline. Text goes in, gets chunked, is embedded through an `EmbeddingModelProvider`, and the vectors go out to a pluggable `VectorSink`. The package knows nothing about your app: it reads no environment variables, has no default hosts or URLs, and needs no framework. Every URL, key and table name arrives as an argument.

Three rules shape the whole API:

1. **Text goes only where you point it.** There is no telemetry and no default endpoint. See [Privacy](#privacy).
2. **Nothing is sent before someone has seen what it will cost and where it goes.** See [The spend gate](#the-spend-gate).
3. **Vectors from different spaces never mix.** See [Spaces](#spaces-and-the-fingerprint-rule).

## Install

```sh
pnpm add @abmex/embedder
```

Node 20.3 or newer. The root entry has one runtime dependency (`js-tiktoken`, for chunking). `pg` (for `./postgres`) and `react` plus `@abmex/ui-v2` (for `./react`) are optional peer dependencies: install them only when you use those entry points.

## Quick start

Embed a few notes with an Ollama daemon into an in-memory sink, after an estimate that shows where the text goes:

```js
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

| Import | What it holds | Needs |
|---|---|---|
| `@abmex/embedder` | Types, chunker, `embed`, `estimate`, `createSpace`, providers, `memorySink`, retry, failure classes, vector statistics, query cache | nothing (`js-tiktoken` is a dependency) |
| `@abmex/embedder/postgres` | `postgresSink`, table and index DDL helpers for pgvector (`vector` or `halfvec`) | `pg` |
| `@abmex/embedder/react` | `EmbedderPanel`, `EmbeddingModelPicker`, `EstimateConfirm`, `EmbedProgress`, driven by an `EmbedderUiClient` you implement | `react` 19.2 or newer and `@abmex/ui-v2` (see [React](#react)) |
| `@abmex/embedder/eval` | recall@k, MRR, nDCG, the gold-set runner, a leakage check and a paired randomization test | nothing |

The root, `./postgres` and `./eval` entries ship ESM and CommonJS builds with matching types. `./react` is ESM only.

## Providers

Each provider function returns an `EmbeddingModelProvider`; `provider.embeddingModel(modelId, options)` returns the `EmbeddingModel` that `embed` takes.

```js
import { fromAiSdk, ollama, openai, sidecarHttp } from '@abmex/embedder';

// Ollama: POST /api/embed with truncate:false. baseUrl is required; there is no default host.
const local = ollama({ baseUrl: 'http://localhost:11434', keepAlive: '10m', timeoutMs: 60_000 });
const bge = local.embeddingModel('bge-m3:567m'); // 1024 wide, known to the package

// OpenAI, or any OpenAI-compatible server: POST {baseUrl}/embeddings.
const remote = openai({ apiKey: process.env.OPENAI_API_KEY, baseUrl: 'https://api.openai.com/v1' });
const small = remote.embeddingModel('text-embedding-3-small');
const cut = remote.embeddingModel('text-embedding-3-small', { dimensions: 512 }); // asks the API for a 512-wide cut

// The chatgpt-index sidecar: POST /embed/batch and GET /health only.
const sidecar = sidecarHttp({ baseUrl: 'http://localhost:8089', expectModel: 'text-embedding-3-small' });

// A model whose width the package does not know: declare it, it is never guessed.
const custom = local.embeddingModel('my-own:1b', { dimensions: 384 });

// Any Vercel AI SDK embedding model (spec V3 or V4). Structural typing: `ai` is not a dependency.
const sdkModel = {
  provider: 'example',
  modelId: 'example-embed',
  maxEmbeddingsPerCall: 16,
  doEmbed: async ({ values }) => ({ embeddings: values.map(() => new Array(8).fill(0.1)), usage: { tokens: values.length } }),
};
const wrapped = fromAiSdk(sdkModel, { dimensions: 8, timeoutMs: 30_000 });

console.log([bge, small, cut, custom, wrapped].map((m) => `${m.provider}/${m.modelId}@${m.dimensions}`));
console.log(sidecar.destination?.().kind); // 'external' until you say otherwise
```

| Provider | Call | Notes |
|---|---|---|
| Ollama | `ollama({ baseUrl, keepAlive?, timeoutMs?, fetch? })` | Always sends `truncate: false`, so over-long input fails with `EmbedError.info.truncation` instead of being clipped. Knows bge-m3, mxbai-embed-large, nomic-embed-text-v2-moe and embeddinggemma (width, prefixes, limits). |
| OpenAI and compatible servers | `openai({ apiKey, baseUrl, timeoutMs?, fetch? })` | `baseUrl` is required. Sends `dimensions` for text-embedding-3 models. Reads `Retry-After` (seconds or HTTP date) into `EmbedError.info.retryAfterSeconds`. |
| chatgpt-index sidecar | `sidecarHttp({ baseUrl, expectModel?, destination?, timeoutMs?, fetch? })` | Calls `POST /embed/batch` and `GET /health`, never `/store` or `/store/batch`. Set `expectModel`: a sidecar running another model throws before any text is sent. |
| Vercel AI SDK | `fromAiSdk(model, { dimensions, prefixes?, maxInputTokens?, maxBatch?, timeoutMs? })` | Returns an `EmbeddingModel` directly. |

Every provider enforces a per-request timeout (`timeoutMs`, default 120 s) and honours the `signal` you pass to `embed`. Every model prepends its own task prefixes by `kind` (`'document'` or `'query'`; callers never do), and checks the vector count, width and finiteness before returning, so a wrong answer is an `EmbedError`, never a silently corrupt space. A failed request's message carries the HTTP status and the server's message, never your input text. You can also implement `EmbeddingModelProvider` yourself; the contract is in `src/types.ts`.

## Privacy

Your text goes only where the provider you pass sends it, and nowhere else. The package has no telemetry, no default endpoint, reads no environment variables, and makes no network call of its own. Each provider reports where it sends text through `provider.destination()`: `kind: 'lan'` for a local-network host, `'external'` otherwise. The sidecar defaults to `'external'` because it forwards to whatever provider it is configured for; pass `destination` when you know better. Provider error messages never contain input text.

## The spend gate

`estimate()` chunks your source exactly as `embed()` would, drops chunks the sink already holds, counts tokens, prices them from a `prices` table you supply, and reports the `destination`, all without sending anything. Show that to the person who pays, and call `embed()` only after they confirm.

```js
import { embed, estimate, memorySink, openai } from '@abmex/embedder';

const provider = openai({ apiKey: process.env.OPENAI_API_KEY, baseUrl: 'https://api.openai.com/v1' });
const model = provider.embeddingModel('text-embedding-3-small');
const sink = memorySink();
const source = [{ id: 'a', text: 'First note.' }, { id: 'b', text: 'Second note.' }];

const plan = await estimate({
  source,
  model,
  sink,
  destination: provider.destination?.(),
  prices: { 'openai/text-embedding-3-small': { perMillionTokens: 0.02, currency: 'USD' } },
});
console.log(plan.toEmbed, 'chunks,', plan.tokens, 'tokens,', plan.cost?.toFixed(8), plan.currency, '->', plan.destination?.label);

const confirmed = plan.toEmbed > 0 && plan.destination?.kind === 'external'; // your own rule, or a person's click
if (confirmed) await embed({ source, model, sink });
```

The estimate is for one model and one set of chunk settings: if the choice changes, estimate again. The React components below enforce this order for you.

## Spaces and the fingerprint rule

Vectors are comparable only inside one **space**: the provider, model, vector width, chunk settings, prefixes and context header that produced them. `embed()` builds the space and scopes every sink read and write by its fingerprint (a SHA-256 of those fields), so vectors from different models or settings cannot mix. The query cache uses the same fingerprint, and `embedQuery` refuses a model that is not the space's own.

```js
import { createQueryCache, createSpace, embed, embedQuery, memorySink, ollama } from '@abmex/embedder';

const provider = ollama({ baseUrl: 'http://localhost:11434' });
const bge = provider.embeddingModel('bge-m3:567m');
const gemma = provider.embeddingModel('embeddinggemma:300m');
const sink = memorySink();
const source = [{ id: 'a', text: 'One note.' }];

await embed({ source, model: bge, sink });
await embed({ source, model: gemma, sink }); // same sink, a different space: nothing is replaced or mixed

const spaceBge = await createSpace(bge);
const spaceGemma = await createSpace(gemma);
console.log(spaceBge.fingerprint === spaceGemma.fingerprint); // false
console.log(sink.rows(spaceBge)[0].vector.length, sink.rows(spaceGemma)[0].vector.length); // 1024 768

// Query the space you embedded into, with the model that built it.
const cache = createQueryCache({ max: 500, ttlMs: 60_000 });
const q = await embedQuery(bge, spaceBge, 'which note?', cache);
console.log(q.length); // 1024
```

Never hand-write a fingerprint and never compare vectors across spaces. Changing a prefix, chunk size or context header makes a new space: re-embed.

## Postgres

`@abmex/embedder/postgres` stores vectors in a pgvector table you own. The sink does not create the table; `createTableSql` and `createIndexSql` return the statements and you decide when to run them. One table can hold several spaces: rows are filtered by the `scope` column, which defaults to the space fingerprint.

```js
import pg from 'pg';
import { createIndexSql, createTableSql, postgresSink } from '@abmex/embedder/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }); // you own the pool and close it
const config = {
  table: 'embeddings',
  columns: { itemId: 'item_id', chunkIndex: 'chunk_index', contentHash: 'content_hash', text: 'chunk_text', vector: 'embedding' },
  vectorType: 'halfvec',
  dimensions: 1024,
  scope: { column: 'space' },
};

console.log(createTableSql(config));
console.log(createIndexSql(config, { hnsw: { m: 16, efConstruction: 64 } }));
const sink = postgresSink({ ...config, pool }); // pass it to embed({ ..., sink })
console.log(typeof sink.write);
```

Item ids are compared in the type named by `itemType` (default `'text'`, exact match including case).
If your item column is a `uuid`, set `itemType: 'uuid'`: ids then match whatever their case, and
without it the first query fails with `operator does not exist: uuid = text`.

When a re-run finds that an item now has fewer chunks, the pipeline removes the stale tail rows
(`EmbedReport.removed`, event `truncate.ok`), so shortened text never leaves old vectors searchable.

## React

`@abmex/embedder/react` holds four components: `EmbedderPanel` (pick a model, review the estimate, confirm, watch the run) and its parts `EmbeddingModelPicker`, `EstimateConfirm` and `EmbedProgress`. They ship no URLs and no store: you implement `EmbedderUiClient` over your own API.

**`./react` needs `@abmex/ui-v2` and React 19.2 or newer installed by you.** The components are built on `@abmex/ui-v2`, which is an optional peer dependency of this package, not a dependency, and the root entry never imports it. `@abmex/ui-v2` is not published to npm yet, so `./react` cannot be installed from npm until it is; until then use it from a checkout where `@abmex/ui-v2` is linked. The other three entry points have no such requirement. `./react` is ESM only (`@abmex/ui-v2` has no CommonJS build).

```tsx
import { EmbedderPanel } from '@abmex/embedder/react';
import type { EmbedderUiClient } from '@abmex/embedder';

const client: EmbedderUiClient = {
  listModels: async () => [{ provider: 'ollama', modelId: 'bge-m3:567m', dimensions: 1024 }],
  estimate: async (selection) => (await fetch('/api/embed/estimate', { method: 'POST', body: JSON.stringify(selection) })).json(),
  // Called only after the user clicks the confirm button of the estimate screen, never before.
  start: async (selection) => (await fetch('/api/embed/start', { method: 'POST', body: JSON.stringify(selection) })).json(),
  subscribe: (runId, onEvent) => {
    const events = new EventSource(`/api/embed/${runId}/events`);
    events.onmessage = (message) => onEvent(JSON.parse(message.data));
    return () => events.close();
  },
  cancel: async (runId) => void (await fetch(`/api/embed/${runId}/cancel`, { method: 'POST' })),
};

export function EmbedPage() {
  return <EmbedderPanel client={client} onDone={(report) => console.log(report.embedded, 'chunks embedded')} />;
}
```

The spend gate in the UI: `client.start` runs from one place, the confirm button of `EstimateConfirm`. It is never called on render, when the estimate loads, from the keyboard on anything but that button, or twice for one estimate. If the selection changes, the old estimate disappears at once and the button returns only with the new estimate; a start already in flight cannot be cancelled away from under you. The estimate screen names the destination, marks an external one in text as well as colour, and treats an unknown destination as external.

## Failures and retries

`embed()` retries transient failures (timeout, rate limit, 5xx, network) with backoff and honours `Retry-After`; it never retries truncation, width, non-finite, client or aborted failures. `classifyFailure(error)` returns the class used in events and in `report.failures`: `timeout`, `rate_limit`, `server`, `client`, `truncation`, `network`, `width`, `non_finite`, `aborted`, `unknown`. A failed batch is counted in the report (`failedBatches`, `failedChunks`) and its chunks stay unstored, so running `embed()` again resumes exactly the missing chunks.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm check:package   # publint and Are the Types Wrong? on the packed tarball
```

Tests never call a real embedding endpoint: providers are tested with a mocked `fetch`. The Postgres integration test runs only when `EMBEDDER_TEST_DATABASE_URL` points at a database with pgvector. Releases publish from a GitHub release through npm trusted publishing (`.github/workflows/publish.yml`).

## License

MIT, copyright abmex.
