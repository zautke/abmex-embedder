/**
 * Exponential backoff with full jitter. Retries only transient failure classes
 * (timeout, rate_limit, server, network); truncation, width, non_finite, client,
 * aborted and unknown failures are rethrown at once. A Retry-After value on an
 * EmbedError replaces the computed delay, clamped to maxMs: maxMs is the ceiling on
 * any single wait, so a server sending an absurd Retry-After (hours, or more than
 * setTimeout can hold, which Node would fire at once) cannot stall a run or turn it
 * into a retry storm.
 */
import { classifyFailure, isRetryable } from './failureClass';
import { EmbedError, type FailureClass, type RetryOptions } from './types';

export interface RetryInfo {
  /** The attempt that just failed (1-based). The next attempt is `attempt + 1`. */
  attempt: number;
  delayMs: number;
  failure: FailureClass;
  error: unknown;
}

export interface RetryControl {
  signal?: AbortSignal;
  onRetry?: (info: RetryInfo) => void;
  /** Jitter source in [0, 1). Default Math.random; injectable for tests. */
  random?: () => number;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

export function resolveRetryOptions(o: RetryOptions = {}): Required<RetryOptions> {
  const r = { attempts: o.attempts ?? 5, baseMs: o.baseMs ?? 500, maxMs: o.maxMs ?? 30_000 };
  if (!Number.isInteger(r.attempts) || r.attempts < 1) throw new Error(`retry.attempts must be an integer >= 1, got ${r.attempts}`);
  if (!(r.baseMs >= 0) || !(r.maxMs >= 0)) throw new Error('retry.baseMs and retry.maxMs must be >= 0');
  // setTimeout holds at most 2^31 - 1 ms; a larger delay fires immediately in Node and browsers.
  if (!(r.maxMs <= MAX_TIMER_MS)) throw new Error(`retry.maxMs must be at most ${MAX_TIMER_MS}, got ${r.maxMs}`);
  return r;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Delay before the attempt after `failedAttempt`: Retry-After (clamped to maxMs) when given, else full jitter in [0, min(maxMs, baseMs * 2^(n-1))). */
export function retryDelay(error: unknown, failedAttempt: number, o: Required<RetryOptions>, random: () => number = Math.random): number {
  const after = error instanceof EmbedError ? error.info.retryAfterSeconds : null;
  if (typeof after === 'number' && after >= 0) return Math.min(after * 1000, o.maxMs);
  return Math.floor(random() * Math.min(o.maxMs, o.baseMs * 2 ** (failedAttempt - 1)));
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
  control: RetryControl = {}
): Promise<T> {
  const o = resolveRetryOptions(options);
  const { signal, onRetry, random } = control;
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = classifyFailure(error);
      if (!isRetryable(failure) || attempt >= o.attempts) throw error;
      const delayMs = retryDelay(error, attempt, o, random);
      onRetry?.({ attempt, delayMs, failure, error });
      await sleep(delayMs, signal);
    }
  }
}
