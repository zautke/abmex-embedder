/** Classify any thrown value into a stable FailureClass for retry decisions, events and reports. */
import { EmbedError, type FailureClass } from './types';

const NETWORK_CODES = /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ETIMEDOUT|UND_ERR_\w+)$/;
const NETWORK_TEXT = /fetch failed|network ?error|failed to fetch|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket hang up|other side closed/i;

function fromStatus(status: number): FailureClass | null {
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 500 && status <= 599) return 'server';
  if (status >= 400 && status <= 499) return 'client';
  return null;
}

/** Error code from `err.code` or one level of `err.cause.code` (undici wraps socket errors). */
function errorCode(err: unknown): string | null {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

export function classifyFailure(err: unknown): FailureClass {
  const name = err instanceof Error || err instanceof DOMException ? err.name : '';
  if (name === 'AbortError') return 'aborted';
  if (name === 'TimeoutError') return 'timeout';
  if (err instanceof EmbedError) {
    if (err.info.truncation) return 'truncation';
    const byStatus = err.info.httpStatus === null ? null : fromStatus(err.info.httpStatus);
    if (byStatus) return byStatus;
  }
  const code = errorCode(err);
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'timeout';
  if (code && NETWORK_CODES.test(code)) return 'network';

  const msg = err instanceof Error ? err.message : String(err);
  // Vector-content checks come first: their wording is fixed by this package's own asserts.
  if (/non-finite|not a finite number/i.test(msg)) return 'non_finite';
  if (/-dim vectors|width mismatch|vector count/i.test(msg)) return 'width';
  if (/timed? ?out|timeout/i.test(msg)) return 'timeout';
  if (NETWORK_TEXT.test(msg)) return 'network';
  if (/too (long|many tokens)|maximum context length|exceeds? .*(token|context)|truncat/i.test(msg)) return 'truncation';
  const http = /\b(?:http|status)\s*:?\s*(\d{3})\b/i.exec(msg);
  if (http) return fromStatus(Number(http[1])) ?? 'unknown';
  return 'unknown';
}

const RETRYABLE: ReadonlySet<FailureClass> = new Set(['timeout', 'rate_limit', 'server', 'network']);

/** Only transient classes are retried; truncation, width, non_finite, client, aborted and unknown are not. */
export const isRetryable = (failure: FailureClass): boolean => RETRYABLE.has(failure);
