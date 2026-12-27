import type { Destination, EmbedCallOptions, EmbedResult, EmbeddingModel, EmbeddingModelOptions, EmbeddingModelProvider, ModelInfo, ProviderHealth } from '../types';
import { EmbedError } from '../types';
import { assertVectors } from './assert';
import { applyPrefix, checkBatch, cleanBaseUrl, hostOf, isLanHost, normalizePrefixes, requestJson, requireDimensions } from './util';

export interface OpenAiOptions {
  apiKey: string;
  /**
   * Required: there is no default host. Either the API root with its version
   * ('https://api.openai.com/v1') or the bare host; `/v1` is added when missing.
   * Any OpenAI-compatible server works.
   */
  baseUrl: string;
  /** Per-request timeout. Default 120000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface KnownOpenAiModel {
  dimensions: number;
  /** True when the API accepts a `dimensions` parameter (text-embedding-3 and later). */
  supportsDimensions: boolean;
}

/** developers.openai.com embeddings reference and guide, checked 2026-12-12. */
export const OPENAI_KNOWN_MODELS: Readonly<Record<string, KnownOpenAiModel>> = {
  'text-embedding-3-small': { dimensions: 1536, supportsDimensions: true },
  'text-embedding-3-large': { dimensions: 3072, supportsDimensions: true },
  'text-embedding-ada-002': { dimensions: 1536, supportsDimensions: false },
};

/** 8192 tokens per input for every OpenAI embedding model, and 2048 inputs per request. */
const MAX_INPUT_TOKENS = 8192;
const MAX_BATCH = 2048;

/** The 400 body of an over-long input reads "maximum context length is 8192 tokens". */
const TRUNCATION_RE = /maximum context length|max(imum)? input|too long|exceeds? .*tokens|reduce your prompt/i;

interface EmbeddingsBody {
  data?: Array<{ embedding?: unknown; index?: number }>;
  model?: string;
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

export function openai(options: OpenAiOptions): EmbeddingModelProvider {
  if (!options.apiKey) throw new TypeError('openai: apiKey is required');
  const root = cleanBaseUrl(options.baseUrl, 'openai');
  const apiRoot = /\/v\d+$/.test(root) ? root : `${root}/v1`;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const host = hostOf(root);
  const headers = { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' };
  const http = { label: 'openai', timeoutMs, fetch: options.fetch, redact: [options.apiKey] };

  return {
    id: 'openai',

    embeddingModel(modelId: string, opts: EmbeddingModelOptions = {}): EmbeddingModel {
      const known = OPENAI_KNOWN_MODELS[modelId];
      const dimensions = requireDimensions(opts.dimensions ?? known?.dimensions, 'openai', modelId);
      const sendDimensions = known?.supportsDimensions === true && dimensions !== known.dimensions;
      if (known && !known.supportsDimensions && dimensions !== known.dimensions) {
        throw new TypeError(`openai: ${modelId} cannot be cut to ${dimensions}; its width is fixed at ${known.dimensions}`);
      }
      const prefixes = normalizePrefixes(opts.prefixes);
      const maxInputTokens = opts.maxInputTokens ?? (known ? MAX_INPUT_TOKENS : undefined);
      const maxBatch = opts.maxBatch ?? MAX_BATCH;

      return {
        provider: 'openai',
        modelId,
        dimensions,
        maxBatch,
        ...(maxInputTokens !== undefined && { maxInputTokens }),
        ...(known && { tokenizer: 'cl100k', normalized: true }),
        ...(known && dimensions !== known.dimensions && { nativeDimensions: known.dimensions }),
        ...(prefixes && { prefixes }),

        // A request is also capped at 300000 tokens summed over its inputs; the pipeline's batchTokens option keeps under it.
        async embed(texts: string[], call: EmbedCallOptions = {}): Promise<EmbedResult> {
          if (texts.length === 0) return { vectors: [], responseModel: null, tokens: null, httpStatus: null, retries: 0 };
          checkBatch(texts, maxBatch, 'openai');
          const body = {
            model: modelId,
            input: applyPrefix(texts, prefixes, call.kind ?? 'document'),
            encoding_format: 'float',
            ...(sendDimensions && { dimensions }),
          };
          const res = await requestJson(
            `${apiRoot}/embeddings`,
            { method: 'POST', headers, body: JSON.stringify(body) },
            { ...http, signal: call.signal, truncation: TRUNCATION_RE, redact: [options.apiKey, ...texts] }
          );
          const parsed = (res.json ?? {}) as EmbeddingsBody;
          // Order by the reported index: the API documents `index`, and a shuffled answer would misalign chunks.
          const data = [...(parsed.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
          return {
            vectors: assertVectors(data.map((d) => d.embedding), texts.length, dimensions, 'openai', res.status),
            responseModel: parsed.model ?? null,
            tokens: parsed.usage?.prompt_tokens ?? null,
            httpStatus: res.status,
            retries: 0,
          };
        },

        async health(): Promise<ProviderHealth> {
          try {
            const r = await requestJson(`${apiRoot}/models/${encodeURIComponent(modelId)}`, { headers }, { ...http, timeoutMs: Math.min(timeoutMs, 5_000) });
            return { ok: true, host, httpStatus: r.status, modelPresent: true };
          } catch (err) {
            const status = err instanceof EmbedError ? err.info.httpStatus : null;
            // A 404 means the server answered and does not have this model; anything else is not reachable-and-authorized.
            return status === 404 ? { ok: true, host, httpStatus: 404, modelPresent: false } : { ok: false, host, httpStatus: status, modelPresent: null };
          }
        },
      };
    },

    /** Models the server lists whose id looks like an embedding model; width comes from the known table only. */
    async listModels(): Promise<ModelInfo[]> {
      const r = await requestJson(`${apiRoot}/models`, { headers }, { ...http, timeoutMs: Math.min(timeoutMs, 10_000) });
      const data = ((r.json as { data?: Array<{ id?: string }> } | null)?.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
      return data
        .filter((id) => id in OPENAI_KNOWN_MODELS || /embed/i.test(id))
        .map((id) => {
          const known = OPENAI_KNOWN_MODELS[id];
          return { provider: 'openai', modelId: id, label: id, ...(known && { dimensions: known.dimensions, maxInputTokens: MAX_INPUT_TOKENS }) };
        });
    },

    destination(): Destination {
      const lan = host !== null && isLanHost(host);
      return { kind: lan ? 'lan' : 'external', host, label: lan ? `OpenAI-compatible server on the local network (${host})` : `OpenAI-compatible API at ${host ?? 'an unparsable host'}: text leaves the local network` };
    },
  };
}
