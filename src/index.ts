/** @abmex/embedder core entry point. */
export * from './types';
export { CHUNK_STRATEGIES, DEFAULT_MAX_TOKENS, DEFAULT_OVERLAP, ENCODING, chunkText, countTokens, edgeAlignmentAvailable, resolveChunkOptions } from './chunker';
export type { ChunkStrategy } from './chunker';
export { canonicalJson, contentHash, createSpace } from './space';
export type { CreateSpaceOptions } from './space';
export { classifyFailure, isRetryable } from './failureClass';
export { vectorStats } from './vectorStats';
export { resolveRetryOptions, retryDelay, withRetry } from './retry';
export type { RetryControl, RetryInfo } from './retry';
export { memorySink } from './sinks/memory';
export type { MemorySink } from './sinks/memory';
export { createQueryCache, embedQuery } from './queryCache';
export type { QueryCache, QueryCacheOptions } from './queryCache';
export { embed } from './pipeline';
export { estimate, priceFor } from './estimate';
export * from './providers/index';
