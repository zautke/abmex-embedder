/**
 * Embedding spaces: the identity of a set of comparable vectors. Uses Web Crypto
 * (`globalThis.crypto.subtle`) so it runs unchanged in Node 20+ and browsers; hashing
 * is therefore async.
 */
import { resolveChunkOptions } from './chunker';
import type { ChunkOptions, EmbeddingModel, EmbeddingSpace } from './types';

const encoder = new TextEncoder();

/** sha256 hex of the UTF-8 bytes of `text`. */
export async function contentHash(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** JSON with object keys sorted at every depth; `undefined` members are dropped as JSON.stringify does. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface CreateSpaceOptions {
  chunk?: ChunkOptions;
  /** Id of the context-header function, when one is used. */
  contextId?: string | null;
  label?: string;
}

/** Build the space a model and chunk/context settings embed into. Throws on invalid chunk settings. */
export async function createSpace(model: EmbeddingModel, options: CreateSpaceOptions = {}): Promise<EmbeddingSpace> {
  if (options.contextId === '') throw new Error('contextId must be a non-empty string or null');
  // NaN, Infinity and fractions would serialise ambiguously (NaN and Infinity both become
  // null in JSON), so two different models could share a fingerprint.
  if (!Number.isInteger(model.dimensions) || model.dimensions < 1) {
    throw new Error(`model.dimensions must be an integer >= 1, got ${model.dimensions}`);
  }
  for (const [name, v] of [['provider', model.provider], ['modelId', model.modelId]] as const) {
    if (typeof v !== 'string' || v === '') throw new Error(`model.${name} must be a non-empty string, got ${JSON.stringify(v)}`);
  }
  if (model.prefixes && (typeof model.prefixes.document !== 'string' || typeof model.prefixes.query !== 'string')) {
    throw new Error('model.prefixes must hold string document and query prefixes');
  }
  const fields = {
    provider: model.provider,
    modelId: model.modelId,
    dimensions: model.dimensions,
    chunk: resolveChunkOptions(options.chunk),
    prefixes: model.prefixes ? { document: model.prefixes.document, query: model.prefixes.query } : null,
    contextId: options.contextId ?? null,
  };
  const space: EmbeddingSpace = { ...fields, fingerprint: await contentHash(canonicalJson(fields)) };
  if (options.label !== undefined) space.label = options.label;
  return space;
}
