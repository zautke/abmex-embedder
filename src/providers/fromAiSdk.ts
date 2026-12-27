import type { EmbedCallOptions, EmbedResult, EmbeddingModel, Prefixes } from '../types';
import { EmbedError } from '../types';
import { assertVectors } from './assert';
import { applyPrefix, checkBatch, normalizePrefixes, parseRetryAfter, redactSecrets, requireDimensions } from './util';

/**
 * The part of the Vercel AI SDK embedding model specification this adapter uses.
 *
 * Spec version: V4 (`EmbeddingModelV4`, vercel/ai main, `packages/provider/src/embedding-model/v4`,
 * read 2026-12-12; the `ai` package is at 7.x). V3 models have the same `doEmbed` shape and satisfy
 * this interface too. `ai` is NOT a dependency: this is structural typing, so any object with these
 * members works, from `@ai-sdk/openai`, `@ai-sdk/google`, a gateway, or a hand-written fake.
 */
export interface AiSdkEmbeddingModel {
  readonly specificationVersion?: string;
  readonly provider: string;
  readonly modelId: string;
  /** A number, Infinity for "no limit", undefined when unknown, or a promise of any of these. */
  readonly maxEmbeddingsPerCall: PromiseLike<number | undefined> | number | undefined;
  doEmbed(options: {
    values: string[];
    dimensions?: number;
    abortSignal?: AbortSignal;
  }): PromiseLike<{
    embeddings: number[][];
    usage?: { tokens: number };
    response?: { headers?: Record<string, string>; body?: unknown };
  }>;
}

export interface FromAiSdkOptions {
  /** Width of every vector the model returns. Required: the AI SDK does not declare it. */
  dimensions: number;
  prefixes?: Prefixes;
  maxInputTokens?: number;
  /** Texts per call. Default: the model's `maxEmbeddingsPerCall` when it is a finite number, else 96. */
  maxBatch?: number;
  /**
   * Also pass `dimensions` to `doEmbed`, asking the model for a Matryoshka cut. Off by default:
   * not every provider accepts it, and the width check catches a model that returned the wrong size.
   */
  requestDimensions?: boolean;
  /** Deadline per `doEmbed` call. Default 120000. The model gets a signal that fires at the deadline; a model that ignores it is abandoned. */
  timeoutMs?: number;
}

const DEFAULT_MAX_BATCH = 96;
const DEFAULT_TIMEOUT_MS = 120_000;
const TRUNCATION_RE = /maximum context length|too long|exceeds? .*(tokens|context)|input length/i;

/** What the AI SDK's APICallError carries; read structurally so `ai` is never imported. */
interface ApiCallErrorLike {
  statusCode?: number;
  responseHeaders?: Record<string, string>;
}

const isAbort = (err: unknown, signal?: AbortSignal): boolean =>
  signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');

/** Wrap any AI SDK embedding model as this package's EmbeddingModel. */
export function fromAiSdk(model: AiSdkEmbeddingModel, options: FromAiSdkOptions): EmbeddingModel {
  const dimensions = requireDimensions(options.dimensions, 'aisdk', model.modelId);
  const prefixes = normalizePrefixes(options.prefixes);
  const declared = typeof model.maxEmbeddingsPerCall === 'number' && Number.isFinite(model.maxEmbeddingsPerCall) ? model.maxEmbeddingsPerCall : undefined;
  const maxBatch = options.maxBatch ?? declared ?? DEFAULT_MAX_BATCH;

  return {
    provider: model.provider,
    modelId: model.modelId,
    dimensions,
    maxBatch,
    ...(options.maxInputTokens !== undefined && { maxInputTokens: options.maxInputTokens }),
    ...(prefixes && { prefixes }),

    async embed(texts: string[], call: EmbedCallOptions = {}): Promise<EmbedResult> {
      if (texts.length === 0) return { vectors: [], responseModel: null, tokens: null, httpStatus: null, retries: 0 };
      checkBatch(texts, maxBatch, 'aisdk');
      call.signal?.throwIfAborted();
      // maxEmbeddingsPerCall may be a promise, so it can only be settled here: never send more than the model takes.
      const limit = await model.maxEmbeddingsPerCall;
      if (typeof limit === 'number' && texts.length > limit) {
        throw new EmbedError(`aisdk: ${texts.length} texts exceed the model's maxEmbeddingsPerCall of ${limit}; set maxBatch to ${limit} or lower`, {
          httpStatus: null,
          retries: 0,
          truncation: false,
        });
      }

      call.signal?.throwIfAborted(); // the limit above may have taken a while

      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
      // A model that ignores its signal must not hold the run: race the deadline and the caller's abort.
      const stop = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      stop.catch(() => {});

      let result: Awaited<ReturnType<AiSdkEmbeddingModel['doEmbed']>>;
      try {
        result = await Promise.race([
          model.doEmbed({
            values: applyPrefix(texts, prefixes, call.kind ?? 'document'),
            ...(options.requestDimensions && { dimensions }),
            abortSignal: signal,
          }),
          stop,
        ]);
      } catch (err) {
        if (err instanceof EmbedError || isAbort(err, call.signal)) throw err;
        if (timeout.aborted) throw new EmbedError(`aisdk: timeout after ${timeoutMs} ms`, { httpStatus: null, retries: 0, truncation: false });
        const e = err as ApiCallErrorLike & Error;
        const status = typeof e.statusCode === 'number' ? e.statusCode : null;
        // The message only: an SDK error also carries the request values (the texts) and the response body.
        const message = redactSecrets(err instanceof Error ? err.message : String(err), texts);
        throw new EmbedError(`aisdk: ${message}`, {
          httpStatus: status,
          retries: 0,
          truncation: (status === 400 || status === 413) && TRUNCATION_RE.test(message),
          retryAfterSeconds: parseRetryAfter(e.responseHeaders?.['retry-after']),
        });
      }

      const body = result.response?.body as { model?: unknown } | null | undefined;
      return {
        vectors: assertVectors(result.embeddings, texts.length, dimensions, 'aisdk'),
        responseModel: typeof body?.model === 'string' ? body.model : null,
        tokens: result.usage?.tokens ?? null,
        httpStatus: null,
        retries: 0,
      };
    },
  };
}
