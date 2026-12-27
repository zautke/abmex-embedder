/**
 * Query-vector cache: LRU with optional TTL, keyed by space fingerprint, kind and
 * text, so vectors from another model, width, prefix or chunk setting are never
 * served. Entries hold promises, which gives in-flight dedup (concurrent identical
 * queries cost one upstream call); a rejected promise is evicted, so failures are
 * never cached. Callers always receive their own copy of the vector.
 */
import { classifyFailure } from './failureClass';
import { canonicalJson } from './space';
import type { EmbedKind, EmbeddingModel, EmbeddingSpace } from './types';

export interface QueryCacheOptions {
  /** Most entries kept. Integer >= 1. */
  max: number;
  /** Entry lifetime in ms. Absent = no expiry. */
  ttlMs?: number;
}

export interface QueryCache {
  get(space: EmbeddingSpace, kind: EmbedKind, text: string): Promise<number[]> | undefined;
  set(space: EmbeddingSpace, kind: EmbedKind, text: string, vector: number[] | Promise<number[]>): void;
  readonly size: number;
  clear(): void;
}

const keyOf = (space: EmbeddingSpace, kind: EmbedKind, text: string) => `${space.fingerprint}\u0000${kind}\u0000${text}`;

export function createQueryCache(options: QueryCacheOptions): QueryCache {
  const { max, ttlMs } = options;
  if (!Number.isInteger(max) || max < 1) throw new Error(`query cache max must be an integer >= 1, got ${max}`);
  if (ttlMs !== undefined && !(ttlMs > 0)) throw new Error(`query cache ttlMs must be > 0, got ${ttlMs}`);
  const entries = new Map<string, { value: Promise<number[]>; expires: number }>();

  return {
    get(space, kind, text) {
      const key = keyOf(space, kind, text);
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expires <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key); // refresh LRU position
      entries.set(key, entry);
      return entry.value.then((v) => [...v]);
    },
    set(space, kind, text, vector) {
      const key = keyOf(space, kind, text);
      const value = Promise.resolve(vector).then((v) => [...v]);
      const entry = { value, expires: ttlMs === undefined ? Infinity : Date.now() + ttlMs };
      value.catch(() => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > max) entries.delete(entries.keys().next().value!);
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}

/** `shared`, or a rejection as soon as `signal` aborts; the shared request itself goes on. */
function untilAborted<T>(shared: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return shared;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Embed one query in `space`, through `cache` when given. Throws when the model is
 * not the space's model (provider, model id, width and prefixes: the model applies its
 * own query prefix, so a different prefix gives incomparable vectors), or returns other
 * than one finite vector of the space's width. A caller that joined another caller's
 * in-flight request is not failed by that caller's abort: it retries on its own. Its own
 * abort releases it at once.
 */
export async function embedQuery(
  model: EmbeddingModel,
  space: EmbeddingSpace,
  text: string,
  cache?: QueryCache,
  options: { signal?: AbortSignal } = {}
): Promise<number[]> {
  if (model.provider !== space.provider || model.modelId !== space.modelId || model.dimensions !== space.dimensions) {
    throw new Error(`model ${model.provider}/${model.modelId}@${model.dimensions} does not belong to space ${space.provider}/${space.modelId}@${space.dimensions}`);
  }
  const prefixes = model.prefixes ? { document: model.prefixes.document, query: model.prefixes.query } : null;
  if (canonicalJson(prefixes) !== canonicalJson(space.prefixes)) {
    throw new Error(`model ${model.provider}/${model.modelId} prefixes ${canonicalJson(prefixes)} differ from the space's ${canonicalJson(space.prefixes)}`);
  }
  const cached = cache?.get(space, 'query', text);
  if (cached) {
    return untilAborted(cached, options.signal).catch((error: unknown) => {
      // The shared request was aborted by whoever started it, not by this caller.
      if (classifyFailure(error) === 'aborted' && !options.signal?.aborted) return embedQuery(model, space, text, cache, options);
      throw error;
    });
  }
  const pending = model.embed([text], { kind: 'query', signal: options.signal }).then((r) => {
    const v = r.vectors[0];
    if (r.vectors.length !== 1 || !v) throw new Error(`vector count: expected 1 query vector, got ${r.vectors.length}`);
    if (v.length !== space.dimensions) throw new Error(`width mismatch: expected ${space.dimensions}-dim vectors, got ${v.length}`);
    if (!v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('non-finite value in the query vector');
    return v;
  });
  if (!cache) return pending.then((v) => [...v]);
  cache.set(space, 'query', text, pending);
  return cache.get(space, 'query', text) ?? pending.then((v) => [...v]);
}
