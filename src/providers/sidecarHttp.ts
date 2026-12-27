import type { Destination, EmbedCallOptions, EmbedResult, EmbeddingModel, EmbeddingModelOptions, EmbeddingModelProvider, ModelInfo, ProviderHealth } from '../types';
import { EmbedError } from '../types';
import { assertVectors } from './assert';
import { applyPrefix, checkBatch, cleanBaseUrl, hostOf, normalizePrefixes, requestJson, requireDimensions } from './util';

export interface SidecarHttpOptions {
  /** Where the sidecar listens. Required: there is no default host. */
  baseUrl: string;
  /** Per-request timeout. Default 120000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /**
   * The model the sidecar must be running, in the form its /health reports it
   * ('openai/text-embedding-3-small' and 'text-embedding-3-small' are the same).
   * Checked against /health before the first text is sent, and against the `model`
   * of every response. A mismatch throws: the sidecar's own configuration decides
   * what it embeds, and it ignores any model name sent to it. Strongly recommended.
   */
  expectModel?: string;
  /**
   * Where the text really goes. The sidecar forwards to whatever provider it is
   * configured for, so the default is the fail-safe 'external'; pass a 'lan'
   * destination when you know it runs a local model.
   */
  destination?: Destination;
}

/** Widths of models the shared chatgpt-index sidecar is known to run. Anything else needs options.dimensions. */
export const SIDECAR_KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  'text-embedding-3-small': 1536,
  'fastembed/BAAI/bge-base-en-v1.5': 768,
};

/** The sidecar names its model 'openai/x'; a space built under OpenAI carries the bare 'x'. */
export const sidecarModelName = (id: string): string => id.trim().replace(/^openai\//i, '');

/** Sidecar request cap (the OpenAI per-request input cap it forwards to). */
const MAX_BATCH = 2048;

/** The sidecar zero-pads every vector to 1536 for its own halfvec schema; strip an all-zero tail back to the declared width. */
const unpad = (vec: unknown, width: number): unknown =>
  Array.isArray(vec) && vec.length > width && vec.slice(width).every((x) => x === 0) ? vec.slice(0, width) : vec;

interface HealthBody {
  provider?: unknown;
}
interface BatchBody {
  embeddings?: unknown;
  model?: string;
  usage?: { prompt_tokens?: number };
}

/**
 * A chatgpt-index style embedding sidecar over HTTP.
 *
 * Only `POST /embed/batch` and `GET /health` are ever called. The sidecar's /store and
 * /store/batch write through ITS OWN database pool, so using them from here would put
 * this package's vectors into the wrong database. They are not reachable from this code.
 */
export function sidecarHttp(options: SidecarHttpOptions): EmbeddingModelProvider {
  const baseUrl = cleanBaseUrl(options.baseUrl, 'sidecar');
  const timeoutMs = options.timeoutMs ?? 120_000;
  const host = hostOf(baseUrl);
  const http = { label: 'sidecar', timeoutMs, fetch: options.fetch };
  const expected = options.expectModel ? sidecarModelName(options.expectModel) : null;

  const readHealth = async (signal?: AbortSignal): Promise<{ status: number; provider: string | null }> => {
    const r = await requestJson(`${baseUrl}/health`, {}, { ...http, signal, timeoutMs: Math.min(timeoutMs, 5_000) });
    const p = (r.json as HealthBody | null)?.provider;
    return { status: r.status, provider: typeof p === 'string' && p.trim() ? p.trim() : null };
  };

  const mismatch = (reported: string): EmbedError =>
    new EmbedError(`sidecar now runs ${reported}, but ${options.expectModel} was expected; refusing to mix vectors from two models`, { httpStatus: null, retries: 0, truncation: false });

  // Only a successful check is remembered: after a mismatch or an outage the next call checks again.
  let verified: Promise<void> | null = null;
  const verifyModel = (signal?: AbortSignal): Promise<void> => {
    if (expected === null) return Promise.resolve();
    verified ??= (async () => {
      const { provider } = await readHealth(signal);
      if (provider === null) {
        throw new EmbedError('sidecar: /health reports no provider, cannot confirm the model it runs', { httpStatus: null, retries: 0, truncation: false });
      }
      if (sidecarModelName(provider) !== expected) throw mismatch(provider);
    })().catch((err) => {
      verified = null;
      throw err;
    });
    return verified;
  };

  return {
    id: 'sidecar',

    embeddingModel(modelId: string, opts: EmbeddingModelOptions = {}): EmbeddingModel {
      const name = sidecarModelName(modelId);
      const dimensions = requireDimensions(opts.dimensions ?? SIDECAR_KNOWN_DIMENSIONS[name], 'sidecar', modelId);
      const prefixes = normalizePrefixes(opts.prefixes);
      const maxBatch = Math.min(opts.maxBatch ?? MAX_BATCH, MAX_BATCH);

      return {
        provider: 'sidecar',
        modelId,
        dimensions,
        maxBatch,
        ...(opts.maxInputTokens !== undefined && { maxInputTokens: opts.maxInputTokens }),
        ...(prefixes && { prefixes }),

        async embed(texts: string[], call: EmbedCallOptions = {}): Promise<EmbedResult> {
          if (texts.length === 0) return { vectors: [], responseModel: null, tokens: null, httpStatus: null, retries: 0 };
          checkBatch(texts, maxBatch, 'sidecar');
          if (expected !== null && name !== expected) {
            throw new EmbedError(`sidecar: model ${modelId} was selected, but this provider expects ${options.expectModel}; its vectors would be stored under the wrong model`, { httpStatus: null, retries: 0, truncation: false });
          }
          await verifyModel(call.signal); // before any text is sent
          const res = await requestJson(
            `${baseUrl}/embed/batch`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ texts: applyPrefix(texts, prefixes, call.kind ?? 'document') }) },
            { ...http, signal: call.signal, redact: texts }
          );
          const body = (res.json ?? {}) as BatchBody;
          if (expected !== null && body.model && sidecarModelName(body.model) !== expected) throw mismatch(body.model);
          const raw = Array.isArray(body.embeddings) ? body.embeddings.map((v) => unpad(v, dimensions)) : body.embeddings;
          return {
            vectors: assertVectors(raw, texts.length, dimensions, 'sidecar', res.status),
            responseModel: body.model ?? null,
            tokens: body.usage?.prompt_tokens ?? null,
            httpStatus: res.status,
            retries: 0,
          };
        },

        async health(): Promise<ProviderHealth> {
          try {
            const { status, provider } = await readHealth();
            return { ok: true, host, httpStatus: status, modelPresent: provider === null ? null : sidecarModelName(provider) === name };
          } catch (err) {
            return { ok: false, host, httpStatus: err instanceof EmbedError ? err.info.httpStatus : null, modelPresent: null };
          }
        },
      };
    },

    /** The one model the sidecar runs right now, read from its /health. */
    async listModels(): Promise<ModelInfo[]> {
      const { provider } = await readHealth();
      if (provider === null) return [];
      const name = sidecarModelName(provider);
      const dimensions = SIDECAR_KNOWN_DIMENSIONS[name];
      return [{ provider: 'sidecar', modelId: name, label: provider, ...(dimensions !== undefined && { dimensions }) }];
    },

    destination(): Destination {
      return options.destination ?? { kind: 'external', host, label: `Sidecar at ${host ?? 'an unparsable host'}: forwards text to whatever provider it is configured for` };
    },
  };
}
