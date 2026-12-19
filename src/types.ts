/**
 * @abmex/embedder — frozen contract.
 *
 * Every module in this package is written against these types. The lead owns this
 * file; builders do not edit it. The package reads no environment variables and has
 * no host defaults: every URL, key and table name arrives as an argument.
 */

// ── Model contract ──────────────────────────────────────────────────────────

export type EmbedKind = 'document' | 'query';

export interface Prefixes {
  document: string;
  query: string;
}

/** Where text goes when it is embedded. Shown by the spend gate. */
export interface Destination {
  kind: 'lan' | 'external';
  host: string | null;
  label: string;
}

export interface ModelInfo {
  provider: string;
  modelId: string;
  label?: string;
  dimensions?: number;
  maxInputTokens?: number;
}

export interface ProviderHealth {
  ok: boolean;
  host: string | null;
  httpStatus: number | null;
  /** null = the provider cannot tell. */
  modelPresent: boolean | null;
}

export interface EmbedResult {
  /** One vector per input text, in input order, each `dimensions` wide. */
  vectors: number[][];
  /** Model name the provider reported, when it reports one. */
  responseModel: string | null;
  /** Provider-reported input tokens (its tokenizer), when reported. */
  tokens: number | null;
  httpStatus: number | null;
  /** Retries the provider itself made for this call (pipeline retries are separate). */
  retries: number;
}

export interface EmbedCallOptions {
  /**
   * 'document' (default) or 'query'. The MODEL applies its own `prefixes` for the
   * kind; callers and the pipeline never prepend prefixes themselves.
   */
  kind?: EmbedKind;
  signal?: AbortSignal;
}

export interface EmbeddingModel {
  readonly provider: string;
  readonly modelId: string;
  /** Width of every vector this model returns (after any Matryoshka truncation). */
  readonly dimensions: number;
  /** Largest number of texts per `embed` call. */
  readonly maxBatch: number;
  /** Input limit in the model's own tokens. Absent = unknown. */
  readonly maxInputTokens?: number;
  /** Tokenizer family, e.g. 'cl100k', 'xlm-roberta'. Absent = unknown. */
  readonly tokenizer?: string;
  /** Width before truncation, when `dimensions` is a Matryoshka cut. */
  readonly nativeDimensions?: number;
  /** Widths this model may be truncated to. */
  readonly matryoshka?: readonly number[];
  /** True when returned vectors are L2-normalized. Absent = unknown. */
  readonly normalized?: boolean;
  readonly prefixes?: Prefixes;
  /**
   * Must reject (throw EmbedError) rather than silently truncate over-long input,
   * and must assert vector count and width before returning.
   */
  embed(texts: string[], options?: EmbedCallOptions): Promise<EmbedResult>;
  health?(): Promise<ProviderHealth>;
}

export interface EmbeddingModelOptions {
  dimensions?: number;
  prefixes?: Prefixes;
  maxInputTokens?: number;
  maxBatch?: number;
}

/** The model contract of this package (hard requirement). */
export interface EmbeddingModelProvider {
  /** 'ollama' | 'openai' | 'sidecar' | any custom id. */
  readonly id: string;
  embeddingModel(modelId: string, options?: EmbeddingModelOptions): EmbeddingModel;
  listModels?(): Promise<ModelInfo[]>;
  destination?(): Destination;
}

/** A failed embed request, with what callers need to classify and retry it. */
export class EmbedError extends Error {
  constructor(
    message: string,
    readonly info: {
      httpStatus: number | null;
      retries: number;
      /** True when the provider rejected or would have truncated over-long input. */
      truncation: boolean;
      /** Seconds from a Retry-After header, when one was sent. */
      retryAfterSeconds?: number | null;
    }
  ) {
    super(message);
    this.name = 'EmbedError';
  }
}

// ── Chunking ────────────────────────────────────────────────────────────────

export interface ChunkOptions {
  /** Named strategy. Default 'tokens'. */
  strategy?: string;
  /** Chunk size in cl100k tokens, at least 4. Default 512. */
  maxTokens?: number;
  /** Overlap in cl100k tokens. Default 64. */
  overlap?: number;
}

export interface Chunk {
  index: number;
  text: string;
  /** cl100k token count of `text`. */
  tokens: number;
}

// ── Space: the identity of a set of comparable vectors ──────────────────────

/**
 * Vectors are comparable only inside one space. Every sink write, sink read and
 * query-cache entry is scoped by `fingerprint`, so vectors from different models,
 * widths, chunk settings, prefixes or context headers can never mix.
 * Build one with `createSpace()`; never hand-write `fingerprint`.
 */
export interface EmbeddingSpace {
  provider: string;
  modelId: string;
  dimensions: number;
  chunk: Required<ChunkOptions>;
  prefixes: Prefixes | null;
  /** Caller-chosen id of the context-header function, or null when none is used. */
  contextId: string | null;
  /** sha256 hex of the canonical JSON of the fields above. */
  fingerprint: string;
  /** Host-app label or row id for this space (e.g. a space uuid). Not part of the fingerprint. */
  label?: string;
}

// ── Source, rows and sinks ──────────────────────────────────────────────────

export interface SourceItem {
  id: string;
  text: string;
  meta?: Record<string, unknown>;
}

export interface ChunkKey {
  itemId: string;
  chunkIndex: number;
  /** sha256 hex of the text that was embedded (context header included). */
  contentHash: string;
}

/** Canonical string form of a ChunkKey, used in the Set returned by `VectorSink.has`. */
export function chunkKeyId(key: ChunkKey): string {
  return `${key.itemId}\u0000${key.chunkIndex}\u0000${key.contentHash}`;
}

export interface VectorRow extends ChunkKey {
  /** Raw chunk text (no context header, no prefix). */
  text: string;
  vector: number[];
  tokens: number;
  meta?: Record<string, unknown>;
}

export interface WriteResult {
  /** Rows actually inserted or replaced. */
  inserted: number;
  /** Rows skipped because an identical key was already stored. */
  conflicts: number;
}

export interface VectorSink {
  /** Which of these keys are already stored in this space. Returns `chunkKeyId` strings. */
  has(space: EmbeddingSpace, keys: ChunkKey[]): Promise<Set<string>>;
  /**
   * Store rows in this space. A row whose (itemId, chunkIndex) exists with a different
   * contentHash REPLACES the stored row; an identical key counts as a conflict.
   */
  write(space: EmbeddingSpace, rows: VectorRow[]): Promise<WriteResult>;
  /** Remove every row of these items from this space. Returns rows removed. */
  delete(space: EmbeddingSpace, itemIds: string[]): Promise<number>;
  /**
   * Remove this item's rows whose chunkIndex >= fromChunkIndex. The pipeline calls it
   * after chunking each item with the item's new chunk count, so an edit that
   * shortens an item cannot leave stale tail rows searchable. Returns rows removed.
   */
  truncate(space: EmbeddingSpace, itemId: string, fromChunkIndex: number): Promise<number>;
}

// ── Pipeline ────────────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Total attempts per batch. Default 5. */
  attempts?: number;
  /** First backoff in ms. Default 500. Doubles each attempt, with jitter. */
  baseMs?: number;
  /** Backoff ceiling in ms. Default 30000. A Retry-After header replaces the computed delay, clamped to maxMs (at most 2^31 - 1). */
  maxMs?: number;
}

export type FailureClass =
  | 'timeout'
  | 'rate_limit'
  | 'server'
  | 'client'
  | 'truncation'
  | 'network'
  | 'width'
  | 'non_finite'
  | 'aborted'
  | 'unknown';

export interface VectorStats {
  count: number;
  minNorm: number;
  maxNorm: number;
  meanNorm: number;
  nonFinite: number;
  zeroVectors: number;
}

export type EmbedEvent =
  | { type: 'start'; space: EmbeddingSpace }
  | { type: 'batch.ok'; batch: number; chunks: number; tokens: number; ms: number; attempts: number; stats: VectorStats }
  | { type: 'batch.retry'; batch: number; attempt: number; delayMs: number; failure: FailureClass; message: string }
  | { type: 'batch.error'; batch: number; chunks: number; failure: FailureClass; message: string; httpStatus: number | null }
  | { type: 'persist.ok'; batch: number; inserted: number; conflicts: number }
  | { type: 'truncate.ok'; itemId: string; fromChunkIndex: number; removed: number }
  | { type: 'progress'; items: number; chunks: number; embedded: number; skipped: number }
  | { type: 'done'; report: EmbedReport };

export interface EmbedOptions {
  /** Item ids must be unique within one run. */
  source: AsyncIterable<SourceItem> | Iterable<SourceItem>;
  model: EmbeddingModel;
  sink: VectorSink;
  chunk?: ChunkOptions;
  /** Header prepended to each chunk for embedding only; stored text stays raw. */
  context?: (item: SourceItem, chunk: Chunk) => string | Promise<string>;
  /** Required when `context` is set; becomes `space.contextId`. */
  contextId?: string;
  /** Host-app label carried on the space. */
  spaceLabel?: string;
  /** Parallel embed calls. Default 1. */
  concurrency?: number;
  /** Chunks per embed call. Default and ceiling: `model.maxBatch`. */
  batchSize?: number;
  /** Token budget per embed call (cl100k), when the provider limits request size. */
  batchTokens?: number;
  retry?: RetryOptions;
  signal?: AbortSignal;
  onEvent?: (event: EmbedEvent) => void;
}

export interface EmbedReport {
  space: EmbeddingSpace;
  items: number;
  chunks: number;
  /** Chunks already stored with the same content hash. */
  skipped: number;
  embedded: number;
  inserted: number;
  conflicts: number;
  /** Stale rows removed because an item now has fewer chunks. */
  removed: number;
  failedBatches: number;
  failedChunks: number;
  /** cl100k tokens of embedded chunks. */
  tokens: number;
  ms: number;
  failures: Partial<Record<FailureClass, number>>;
  aborted: boolean;
}

export interface PriceTable {
  /** Key: `${provider}/${modelId}` or bare `modelId`. */
  [model: string]: { perMillionTokens: number; currency: string };
}

export interface EstimateOptions {
  source: AsyncIterable<SourceItem> | Iterable<SourceItem>;
  model: EmbeddingModel;
  chunk?: ChunkOptions;
  context?: EmbedOptions['context'];
  contextId?: string;
  /** When given, already-stored chunks are excluded from the estimate. */
  sink?: VectorSink;
  prices?: PriceTable;
  destination?: Destination;
}

export interface EstimateReport {
  space: EmbeddingSpace;
  items: number;
  chunks: number;
  /** Chunks that would be embedded (after dedup against `sink`, when given). */
  toEmbed: number;
  tokens: number;
  /** null when no price is known for the model. */
  cost: number | null;
  currency: string | null;
  destination: Destination | null;
}

// ── UI port ─────────────────────────────────────────────────────────────────

export interface ModelSelection {
  provider: string;
  modelId: string;
  dimensions?: number;
}

/**
 * Everything the React components need from the host app. The package ships no
 * fetch URLs and no store; the host implements this over its own API.
 */
export interface EmbedderUiClient {
  listModels(): Promise<ModelInfo[]>;
  estimate(selection: ModelSelection): Promise<EstimateReport>;
  /** Called only after the user confirms the estimate. */
  start(selection: ModelSelection): Promise<{ runId: string }>;
  /** Returns an unsubscribe function. */
  subscribe(runId: string, onEvent: (event: EmbedEvent) => void): () => void;
  cancel?(runId: string): Promise<void>;
}
