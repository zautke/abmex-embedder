import type { Destination, EmbedCallOptions, EmbedResult, EmbeddingModel, EmbeddingModelOptions, EmbeddingModelProvider, ModelInfo, Prefixes, ProviderHealth } from '../types';
import { EmbedError } from '../types';
import { assertVectors } from './assert';
import { applyPrefix, checkBatch, cleanBaseUrl, hostOf, isLanHost, normalizePrefixes, requestJson, requireDimensions } from './util';

export interface OllamaOptions {
  /** Where the Ollama daemon listens, e.g. its LAN address. Required: there is no default host. */
  baseUrl: string;
  /** Sent as `keep_alive` on every request (e.g. '-1m' keeps the model resident). Absent = the daemon's default. */
  keepAlive?: string | number;
  /** Per-request timeout. Default 120000. */
  timeoutMs?: number;
  /**
   * Timeout of the model-list request (`/api/tags`) behind `health()` and `listModels()`.
   * Default 5000. Raise it for a daemon whose model store is slow to list (for example a
   * models folder on a network or host-shared mount); embedding requests use `timeoutMs`.
   */
  healthTimeoutMs?: number;
  fetch?: typeof fetch;
}

interface KnownOllamaModel {
  /** Native vector width. Measured against a live daemon (CEV, 2026-07-14), not inferred from the names. */
  dimensions: number;
  /** Task prefixes the model was trained with. Ollama's /api/embed injects none. */
  prefixes?: Prefixes;
  /** Context window in the model's tokens (ollama.com model pages, checked 2026-12-12). */
  maxInputTokens: number;
  tokenizer?: string;
  /** Widths the model's Matryoshka training supports. */
  matryoshka?: readonly number[];
}

const GEMMA_PREFIXES: Prefixes = { document: 'title: none | text: ', query: 'task: search result | query: ' };

/**
 * Models with known width, prefixes and limits, keyed by the tag a daemon lists.
 * A different prefix changes stored vectors: re-embed that space. Override per call
 * through EmbeddingModelOptions.
 */
export const OLLAMA_KNOWN_MODELS: Readonly<Record<string, KnownOllamaModel>> = {
  'bge-m3:567m': { dimensions: 1024, maxInputTokens: 8192, tokenizer: 'xlm-roberta' },
  'mxbai-embed-large:335m': {
    dimensions: 1024,
    maxInputTokens: 512,
    tokenizer: 'bert',
    prefixes: { document: '', query: 'Represent this sentence for searching relevant passages: ' },
  },
  'nomic-embed-text-v2-moe:latest': {
    dimensions: 768,
    maxInputTokens: 512,
    prefixes: { document: 'search_document: ', query: 'search_query: ' },
    matryoshka: [768, 256],
  },
  'embeddinggemma:300m': { dimensions: 768, maxInputTokens: 2048, tokenizer: 'gemma', prefixes: GEMMA_PREFIXES, matryoshka: [768, 512, 256, 128] },
  // QAT int8 build: about 5x the throughput of bge-m3 on a CPU host (CEV, measured 2026-10-28).
  'embeddinggemma:300m-qat-q8_0': { dimensions: 768, maxInputTokens: 2048, tokenizer: 'gemma', prefixes: GEMMA_PREFIXES, matryoshka: [768, 512, 256, 128] },
};

/** Exact tag first; otherwise a bare or `:latest` name matches the known tag of the same family. */
export function lookupOllamaModel(modelId: string): KnownOllamaModel | undefined {
  const exact = OLLAMA_KNOWN_MODELS[modelId];
  if (exact) return exact;
  const [family, tag] = modelId.split(':');
  if (tag !== undefined && tag !== 'latest') return undefined;
  const key = Object.keys(OLLAMA_KNOWN_MODELS).find((k) => k.split(':')[0] === family && !k.includes('qat'));
  return key ? OLLAMA_KNOWN_MODELS[key] : undefined;
}

/** Ollama's wording for over-long input when truncate is false: "the input length exceeds the context length". */
const TRUNCATION_RE = /input length exceeds|context length|too long|truncat/i;

interface TagsBody {
  models?: Array<{ name?: string; model?: string }>;
}
interface EmbedBody {
  embeddings?: unknown;
  model?: string;
  prompt_eval_count?: number;
}

export function ollama(options: OllamaOptions): EmbeddingModelProvider {
  const baseUrl = cleanBaseUrl(options.baseUrl, 'ollama');
  const timeoutMs = options.timeoutMs ?? 120_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
  if (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs <= 0) throw new Error('ollama: healthTimeoutMs must be a positive number');
  const host = hostOf(baseUrl);
  const http = { label: 'ollama', timeoutMs, fetch: options.fetch };

  const tags = async (): Promise<{ status: number; models: Array<{ name?: string; model?: string }> }> => {
    const r = await requestJson(`${baseUrl}/api/tags`, {}, { ...http, timeoutMs: Math.min(timeoutMs, healthTimeoutMs) });
    return { status: r.status, models: (r.json as TagsBody | null)?.models ?? [] };
  };
  const present = (models: Array<{ name?: string; model?: string }>, id: string): boolean =>
    models.some((m) => [m.name, m.model].some((n) => n === id || n === `${id}:latest`));

  return {
    id: 'ollama',

    embeddingModel(modelId: string, opts: EmbeddingModelOptions = {}): EmbeddingModel {
      const known = lookupOllamaModel(modelId);
      const nativeDimensions = known?.dimensions;
      const dimensions = requireDimensions(opts.dimensions ?? nativeDimensions, 'ollama', modelId);
      // A cut below the native width is asked of the daemon; a width above it can only be a wrong declaration.
      const truncated = nativeDimensions !== undefined && dimensions < nativeDimensions;
      const prefixes = normalizePrefixes(opts.prefixes ?? known?.prefixes);
      const maxInputTokens = opts.maxInputTokens ?? known?.maxInputTokens;
      const maxBatch = opts.maxBatch ?? 64;

      return {
        provider: 'ollama',
        modelId,
        dimensions,
        maxBatch,
        ...(maxInputTokens !== undefined && { maxInputTokens }),
        ...(known?.tokenizer && { tokenizer: known.tokenizer }),
        ...(nativeDimensions !== undefined && dimensions !== nativeDimensions && { nativeDimensions }),
        ...(known?.matryoshka && { matryoshka: known.matryoshka }),
        // Ollama returns unit-length vectors; whether a cut is renormalized is not documented, so claim it only uncut.
        ...(known && !truncated && { normalized: true }),
        ...(prefixes && { prefixes }),

        async embed(texts: string[], call: EmbedCallOptions = {}): Promise<EmbedResult> {
          if (texts.length === 0) return { vectors: [], responseModel: null, tokens: null, httpStatus: null, retries: 0 };
          checkBatch(texts, maxBatch, 'ollama');
          const body = {
            model: modelId,
            input: applyPrefix(texts, prefixes, call.kind ?? 'document'),
            // truncate:false always. The default (true) silently clips input at the context
            // window and returns a vector for text the model never saw.
            truncate: false,
            ...(options.keepAlive !== undefined && { keep_alive: options.keepAlive }),
            ...(truncated && { dimensions }),
          };
          const res = await requestJson(
            `${baseUrl}/api/embed`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
            { ...http, signal: call.signal, truncation: TRUNCATION_RE, redact: texts }
          );
          const parsed = (res.json ?? {}) as EmbedBody;
          return {
            vectors: assertVectors(parsed.embeddings, texts.length, dimensions, 'ollama', res.status),
            responseModel: parsed.model ?? null,
            tokens: parsed.prompt_eval_count ?? null,
            httpStatus: res.status,
            retries: 0,
          };
        },

        async health(): Promise<ProviderHealth> {
          try {
            const t = await tags();
            return { ok: true, host, httpStatus: t.status, modelPresent: present(t.models, modelId) };
          } catch (err) {
            return { ok: false, host, httpStatus: err instanceof EmbedError ? err.info.httpStatus : null, modelPresent: null };
          }
        },
      };
    },

    /** Installed models whose width is known. Any other model still works through embeddingModel(id, { dimensions }). */
    async listModels(): Promise<ModelInfo[]> {
      const { models } = await tags();
      const out: ModelInfo[] = [];
      for (const m of models) {
        const id = m.name ?? m.model;
        const known = id ? lookupOllamaModel(id) : undefined;
        if (id && known) out.push({ provider: 'ollama', modelId: id, label: id, dimensions: known.dimensions, maxInputTokens: known.maxInputTokens });
      }
      return out;
    },

    destination(): Destination {
      const lan = host !== null && isLanHost(host);
      return { kind: lan ? 'lan' : 'external', host, label: lan ? `Ollama on the local network (${host})` : `Ollama at ${host ?? 'an unparsable host'}: leaves the local network` };
    },
  };
}
