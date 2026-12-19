/**
 * Deterministic in-memory EmbeddingModel for tests. No network: vectors are derived
 * from a hash of the (prefixed) text, so the same text always gets the same vector
 * and 'document' and 'query' kinds differ when prefixes are set.
 */
import type { EmbedCallOptions, EmbeddingModel, EmbedResult, Prefixes } from '../types';

export interface FakeCall {
  texts: string[];
  options: EmbedCallOptions | undefined;
}

export interface FakeModelOptions {
  provider?: string;
  modelId?: string;
  /** Default 4. */
  dimensions?: number;
  /** Default 8. */
  maxBatch?: number;
  prefixes?: Prefixes;
  maxInputTokens?: number;
  /**
   * Scripted outcomes by call index: a non-null entry is thrown by that call,
   * null or a missing entry lets the call succeed.
   */
  script?: ReadonlyArray<unknown>;
  /**
   * Per-text rejection: when this returns a non-null value for any text of a call, the
   * call throws it (like a provider refusing one over-long input in a batch).
   */
  rejectText?: (text: string) => unknown;
  /** Replace the vectors a call returns (for width or count mismatch tests). */
  vectors?: (texts: string[]) => number[][];
  /** Delay each call by this many ms (honours the abort signal). */
  delayMs?: number;
}

export interface FakeModel extends EmbeddingModel {
  /** Every embed call in order, with the texts exactly as received. */
  readonly calls: FakeCall[];
}

/** FNV-1a over the text, then a small LCG: stable, non-zero values in [-1, 1). */
export function fakeVector(text: string, dimensions: number): number[] {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const out: number[] = [];
  for (let i = 0; i < dimensions; i++) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    out.push(h / 0x80000000 - 1 || 0.5);
  }
  return out;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function fakeModel(options: FakeModelOptions = {}): FakeModel {
  const dimensions = options.dimensions ?? 4;
  const calls: FakeCall[] = [];
  return {
    provider: options.provider ?? 'fake',
    modelId: options.modelId ?? 'fake-1',
    dimensions,
    maxBatch: options.maxBatch ?? 8,
    maxInputTokens: options.maxInputTokens,
    prefixes: options.prefixes,
    calls,
    async embed(texts: string[], callOptions?: EmbedCallOptions): Promise<EmbedResult> {
      const index = calls.length;
      calls.push({ texts: [...texts], options: callOptions });
      if (callOptions?.signal?.aborted) throw callOptions.signal.reason;
      if (options.delayMs) await sleep(options.delayMs, callOptions?.signal);
      const scripted = options.script?.[index];
      if (scripted !== undefined && scripted !== null) throw scripted;
      for (const t of texts) {
        const rejected = options.rejectText?.(t);
        if (rejected !== undefined && rejected !== null) throw rejected;
      }
      const prefix = options.prefixes?.[callOptions?.kind ?? 'document'] ?? '';
      const vectors = options.vectors
        ? options.vectors(texts)
        : texts.map((t) => fakeVector(prefix + t, dimensions));
      return { vectors, responseModel: options.modelId ?? 'fake-1', tokens: null, httpStatus: 200, retries: 0 };
    },
  };
}
