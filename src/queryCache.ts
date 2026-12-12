/**
 * Query-vector cache: LRU with optional TTL, keyed by space fingerprint, kind and
 * text, so vectors from another model, width, prefix or chunk setting are never
 * served. Entries hold promises, which gives in-flight dedup (concurrent identical
 * queries cost one upstream call); a rejected promise is evicted, so failures are
 * never cached. Callers always receive their own copy of the vector.
 */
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

/**
 * Embed one query in `space`, through `cache` when given. Throws when the model is
 * not the space's model, or returns other than one vector of the space's width.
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
  const cached = cache?.get(space, 'query', text);
  if (cached) return cached;
  const pending = model.embed([text], { kind: 'query', signal: options.signal }).then((r) => {
    const v = r.vectors[0];
    if (r.vectors.length !== 1 || !v) throw new Error(`vector count: expected 1 query vector, got ${r.vectors.length}`);
    if (v.length !== space.dimensions) throw new Error(`width mismatch: expected ${space.dimensions}-dim vectors, got ${v.length}`);
    return v;
  });
  if (!cache) return pending.then((v) => [...v]);
  cache.set(space, 'query', text, pending);
  return cache.get(space, 'query', text) ?? pending.then((v) => [...v]);
}
