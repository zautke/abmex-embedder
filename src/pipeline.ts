/**
 * The embedding pipeline: stream source items, chunk them, skip chunks the sink
 * already stores, embed the rest in batches (with retry and bounded concurrency),
 * check every result, and write rows to the sink. Emits an EmbedEvent at each step.
 *
 * The source is read lazily: at most about `concurrency + 1` batches plus one
 * dedup group of chunks are held in memory at a time.
 *
 * Item ids must be unique within one run. Two items with the same id would truncate
 * and overwrite each other's rows in whatever order their batches finish; the pipeline
 * does not track every id it has seen (that would be unbounded memory).
 */
import { chunkText, countTokens } from './chunker';
import { classifyFailure } from './failureClass';
import { withRetry } from './retry';
import { contentHash, createSpace } from './space';
import { vectorStats } from './vectorStats';
import {
  chunkKeyId,
  EmbedError,
  type Chunk,
  type ChunkKey,
  type EmbedEvent,
  type EmbedOptions,
  type EmbedReport,
  type EmbeddingModel,
  type EmbeddingSpace,
  type FailureClass,
  type SourceItem,
  type VectorRow,
  type VectorSink,
} from './types';

/** A chunk ready to embed: its key, the raw text to store and the text to send. */
export interface PreparedChunk {
  item: SourceItem;
  chunk: Chunk;
  key: ChunkKey;
  /** Context header + chunk text (no model prefix; the model adds that). */
  embedText: string;
  /** cl100k tokens of `embedText`. */
  tokens: number;
}

/** Shared by embed() and estimate(): validate the context pair and build the space. */
export async function spaceFor(
  model: EmbeddingModel,
  o: Pick<EmbedOptions, 'chunk' | 'context' | 'contextId' | 'spaceLabel'>
): Promise<EmbeddingSpace> {
  if (o.context && !o.contextId) throw new Error('contextId is required when context is given (it becomes part of the space fingerprint)');
  if (o.contextId && !o.context) throw new Error('contextId was given without a context function');
  return createSpace(model, { chunk: o.chunk, contextId: o.contextId ?? null, label: o.spaceLabel });
}

/**
 * Chunk each item lazily. The context header is prepended verbatim (include your own
 * separator) to the text that is embedded and hashed; the stored text stays raw.
 * `onItem` runs once per item after it is chunked and before its first chunk is
 * yielded, with the item's chunk count.
 */
export async function* prepareChunks(
  source: AsyncIterable<SourceItem> | Iterable<SourceItem>,
  space: EmbeddingSpace,
  context: EmbedOptions['context'],
  onItem: (item: SourceItem, chunkCount: number) => void | Promise<void>
): AsyncGenerator<PreparedChunk> {
  // The model prepends its document prefix to every input, so it counts toward cost
  // and the batch token budget. It is counted here only; the text handed to the model
  // stays unprefixed so the prefix is never applied twice.
  const prefix = space.prefixes?.document ?? '';
  for await (const item of source) {
    const chunks = chunkText(item.text, space.chunk);
    await onItem(item, chunks.length);
    for (const chunk of chunks) {
      const header = context ? await context(item, chunk) : '';
      const embedText = header + chunk.text;
      yield {
        item,
        chunk,
        embedText,
        tokens: header || prefix ? countTokens(prefix + embedText) : chunk.tokens,
        key: { itemId: item.id, chunkIndex: chunk.index, contentHash: await contentHash(embedText) },
      };
    }
  }
}

/** Groups of up to `groupSize` prepared chunks, minus those `sink.has` reports stored. */
export async function* unstoredGroups(
  chunks: AsyncIterable<PreparedChunk>,
  space: EmbeddingSpace,
  sink: VectorSink | undefined,
  groupSize: number,
  onSkipped: (n: number) => void
): AsyncGenerator<PreparedChunk[]> {
  let group: PreparedChunk[] = [];
  const filter = async (g: PreparedChunk[]) => {
    if (!sink) return g;
    const stored = await sink.has(space, g.map((c) => c.key));
    const left = g.filter((c) => !stored.has(chunkKeyId(c.key)));
    onSkipped(g.length - left.length);
    return left;
  };
  for await (const c of chunks) {
    group.push(c);
    if (group.length >= groupSize) {
      yield await filter(group);
      group = [];
    }
  }
  if (group.length) yield await filter(group);
}

const positiveInt = (name: string, v: number) => {
  if (!Number.isInteger(v) || v < 1) throw new Error(`${name} must be an integer >= 1, got ${v}`);
  return v;
};

/**
 * Assert one finite vector of the space's width per chunk. Count and width errors
 * classify as 'width', NaN or Infinity as 'non_finite'; neither is retried.
 */
function assertShape(vectors: unknown, count: number, dimensions: number): asserts vectors is number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`vector count mismatch: sent ${count} texts, got ${Array.isArray(vectors) ? vectors.length : 'no'} vectors`);
  }
  for (const v of vectors as unknown[]) {
    if (!Array.isArray(v) || v.length !== dimensions) {
      throw new Error(`width mismatch: expected ${dimensions}-dim vectors, got ${Array.isArray(v) ? v.length : typeof v}`);
    }
    if (!v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('non-finite value in a returned vector');
  }
}

const now = () => performance.now();

export async function embed(options: EmbedOptions): Promise<EmbedReport> {
  const { model, sink, signal, onEvent } = options;
  const space = await spaceFor(model, options);
  const batchSize = Math.min(positiveInt('batchSize', options.batchSize ?? model.maxBatch), positiveInt('model.maxBatch', model.maxBatch));
  const concurrency = positiveInt('concurrency', options.concurrency ?? 1);
  const batchTokens = options.batchTokens === undefined ? Infinity : positiveInt('batchTokens', options.batchTokens);

  const t0 = now();
  const report: EmbedReport = {
    space, items: 0, chunks: 0, skipped: 0, embedded: 0, inserted: 0, conflicts: 0, removed: 0,
    failedBatches: 0, failedChunks: 0, tokens: 0, ms: 0, failures: {}, aborted: false,
  };
  // A throwing listener must not break a paid run; its errors are dropped.
  const emit = (e: EmbedEvent) => {
    try {
      onEvent?.(e);
    } catch {
      /* listener errors are ignored */
    }
  };
  const progress = () => emit({ type: 'progress', items: report.items, chunks: report.chunks, embedded: report.embedded, skipped: report.skipped });
  const fail = (batch: number, chunks: number, failure: FailureClass, error: unknown) => {
    report.failures[failure] = (report.failures[failure] ?? 0) + 1;
    report.failedBatches++;
    report.failedChunks += chunks;
    emit({
      type: 'batch.error', batch, chunks, failure,
      message: error instanceof Error ? error.message : String(error),
      httpStatus: error instanceof EmbedError ? error.info.httpStatus : null,
    });
  };

  emit({ type: 'start', space });

  /**
   * Embed and persist one batch. On a 'truncation' failure of more than one chunk the
   * batch is split in halves and each half runs again under the same batch number, so
   * only the over-long chunk(s) end in batch.error; every other chunk is embedded and
   * written. Each split re-sends its texts once (a provider that rejects over-long
   * input charges nothing for the rejected call); a batch of n chunks with one bad
   * chunk costs at most about 2 * log2(n) extra calls.
   */
  async function runBatch(batch: number, chunks: PreparedChunk[]): Promise<void> {
    const started = now();
    let attempts = 1;
    let vectors: number[][];
    try {
      const result = await withRetry(
        async (attempt) => {
          attempts = attempt;
          const r = await model.embed(chunks.map((c) => c.embedText), { kind: 'document', signal });
          assertShape(r.vectors, chunks.length, space.dimensions);
          return r;
        },
        options.retry,
        {
          signal,
          onRetry: (i) => emit({ type: 'batch.retry', batch, attempt: i.attempt, delayMs: i.delayMs, failure: i.failure, message: i.error instanceof Error ? i.error.message : String(i.error) }),
        }
      );
      vectors = result.vectors;
    } catch (error) {
      // An abort is not a batch failure: the run stops and the report says aborted.
      if (signal?.aborted) return;
      const failure = classifyFailure(error);
      if (failure === 'truncation' && chunks.length > 1) {
        const mid = Math.ceil(chunks.length / 2);
        await runBatch(batch, chunks.slice(0, mid));
        if (!signal?.aborted) await runBatch(batch, chunks.slice(mid));
        return;
      }
      return fail(batch, chunks.length, failure, error);
    }
    const tokens = chunks.reduce((n, c) => n + c.tokens, 0);
    report.embedded += chunks.length;
    report.tokens += tokens;
    emit({ type: 'batch.ok', batch, chunks: chunks.length, tokens, ms: now() - started, attempts, stats: vectorStats(vectors) });
    if (signal?.aborted) return; // nothing is written once an abort is observed

    const rows: VectorRow[] = chunks.map((c, i) => ({
      ...c.key, text: c.chunk.text, vector: vectors[i]!, tokens: c.chunk.tokens, ...(c.item.meta ? { meta: c.item.meta } : {}),
    }));
    try {
      const w = await sink.write(space, rows);
      report.inserted += w.inserted;
      report.conflicts += w.conflicts;
      emit({ type: 'persist.ok', batch, inserted: w.inserted, conflicts: w.conflicts });
    } catch (error) {
      fail(batch, chunks.length, classifyFailure(error), error);
    }
    progress();
  }

  const inFlight = new Set<Promise<void>>();
  let batchNo = 0;
  const dispatch = async (chunks: PreparedChunk[]) => {
    const p = runBatch(++batchNo, chunks).finally(() => inFlight.delete(p));
    inFlight.add(p);
    if (inFlight.size >= concurrency) await Promise.race(inFlight);
  };

  let pending: PreparedChunk[] = [];
  let pendingTokens = 0;
  try {
    // Stale tail rows are removed per item right after chunking, before any of its
    // chunks is embedded. Rows at index >= the new chunk count can never be replaced
    // by this run, so removing them first is correct whatever happens next; rows
    // below it stay (old content) until the new vector is written, because write()
    // replaces in place. So a failed or aborted embed leaves the item with its old
    // leading rows, never with no rows. Trade-off chosen: until the re-run succeeds,
    // a shortened item is searchable by its old leading chunks (stale but present)
    // rather than the old tail being kept too. A truncate failure rejects embed():
    // continuing would report success with stale rows still searchable.
    const prepared = prepareChunks(options.source, space, options.context, async (item, count) => {
      report.items++;
      if (signal?.aborted) return;
      const removed = await sink.truncate(space, item.id, count);
      report.removed += removed;
      if (removed > 0) emit({ type: 'truncate.ok', itemId: item.id, fromChunkIndex: count, removed });
    });
    const counted = (async function* () {
      for await (const c of prepared) {
        report.chunks++;
        yield c;
      }
    })();
    for await (const group of unstoredGroups(counted, space, sink, batchSize, (n) => (report.skipped += n))) {
      if (signal?.aborted) break;
      for (const c of group) {
        // Close the batch when it is full by count or the next chunk would exceed the token budget.
        if (pending.length && (pending.length >= batchSize || pendingTokens + c.tokens > batchTokens)) {
          await dispatch(pending);
          pending = [];
          pendingTokens = 0;
        }
        pending.push(c);
        pendingTokens += c.tokens;
      }
      if (!group.length) progress();
    }
    if (pending.length && !signal?.aborted) await dispatch(pending);
  } finally {
    await Promise.allSettled(inFlight);
  }

  report.aborted = signal?.aborted ?? false;
  report.ms = now() - t0;
  emit({ type: 'done', report });
  return report;
}
