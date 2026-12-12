import { EmbedError, type EmbedKind, type Prefixes } from '../types';

/** Shared plumbing for the HTTP providers. Internal: not exported from the package barrel. */

export interface RequestSpec {
  /** Prefix for error messages, e.g. 'ollama'. */
  label: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  /** The caller's abort signal. Its abort is rethrown untouched so it classifies as 'aborted'. */
  signal?: AbortSignal;
  /** Matches a 400/413 body that means "input too long". */
  truncation?: RegExp;
  /**
   * Strings (the input texts, an API key) that must never appear in an error message.
   * Servers sometimes echo the request back in an error body; every occurrence is replaced.
   */
  redact?: readonly string[];
}

export interface JsonResponse {
  status: number;
  headers: Headers;
  json: unknown;
}

const msg = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // undici reports every network failure as "fetch failed" and keeps the reason (ECONNREFUSED, an unexpected redirect) in `cause`.
  const cause = err.cause instanceof Error ? err.cause.message : '';
  return cause && !err.message.includes(cause) ? `${err.message} (${cause})` : err.message;
};

/** A Cloudflare 502 body is a whole HTML page: keep its text, not its markup. */
const flatten = (text: string): string => text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/** Shortest secret that is redacted: shorter strings would shred ordinary words out of the message. */
const MIN_REDACT = 6;

/** Replace every occurrence of each secret, raw or as it looks inside JSON, with a marker. */
export function redactSecrets(text: string, secrets: readonly string[] | undefined): string {
  let out = text;
  for (const secret of secrets ?? []) {
    if (secret.length < MIN_REDACT) continue;
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), flatten(secret)])) {
      if (form.length >= MIN_REDACT) out = out.split(form).join('[input]');
    }
  }
  return out;
}

/**
 * The human-readable part of an error body, safe to put in a message. A JSON body is
 * read for its message field only (OpenAI `error.message`, Ollama `error`, FastAPI
 * `detail[].msg`); the rest, which is where servers echo the request (`input`, `ctx`),
 * is dropped. Anything else is flattened to text. Secrets are redacted either way.
 */
export function errorText(body: string, secrets?: readonly string[]): string {
  const pick = (v: unknown): string | null => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) {
      const parts = v.map((x) => (x && typeof x === 'object' ? pick((x as { msg?: unknown }).msg ?? (x as { message?: unknown }).message) : pick(x))).filter((x): x is string => !!x);
      return parts.length > 0 ? parts.join('; ') : null;
    }
    if (v && typeof v === 'object') {
      const o = v as { message?: unknown; msg?: unknown; error?: unknown; detail?: unknown };
      return pick(o.message) ?? pick(o.msg) ?? pick(o.error) ?? pick(o.detail);
    }
    return null;
  };
  let text: string;
  try {
    const parsed: unknown = JSON.parse(body);
    text = parsed !== null && typeof parsed === 'object' ? (pick(parsed) ?? '') : flatten(body);
  } catch {
    text = flatten(body);
  }
  return redactSecrets(flatten(text), secrets).slice(0, 300);
}

/** Seconds from a Retry-After header: delta-seconds or an HTTP date. null when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (value == null || value.trim() === '') return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  // An HTTP date names a weekday and a month; Date.parse alone would also accept "-5" or "2026".
  if (!/[A-Za-z]/.test(v)) return null;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/**
 * One JSON request. Every failure leaves as an EmbedError (status, truncation flag and
 * Retry-After attached) except the caller's own abort, which is rethrown as is.
 */
export async function requestJson(url: string, init: RequestInit, spec: RequestSpec): Promise<JsonResponse> {
  spec.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(spec.timeoutMs);
  const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
  const doFetch = spec.fetch ?? globalThis.fetch;
  const fail = (message: string, httpStatus: number | null, extra: { truncation?: boolean; retryAfterSeconds?: number | null } = {}) =>
    new EmbedError(`${spec.label}: ${message}`, { httpStatus, retries: 0, truncation: false, ...extra });

  // A fetch that ignores its signal must not hold the run: race the deadline and the caller's abort.
  const stop = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  stop.catch(() => {}); // the race below consumes it; this keeps an unused rejection from surfacing

  let res: Response;
  let body: string;
  try {
    // redirect:'error': a 307/308 would re-send the texts to wherever the server points, which is not the provider the caller configured.
    res = await Promise.race([doFetch(url, { redirect: 'error', ...init, signal }), stop]);
    body = await Promise.race([res.text(), stop]);
  } catch (err) {
    if (spec.signal?.aborted) throw spec.signal.reason ?? err;
    if (timeout.aborted) throw fail(`timeout after ${spec.timeoutMs} ms`, null);
    throw fail(`fetch failed: ${redactSecrets(msg(err), spec.redact)}`, null);
  }

  if (!res.ok) {
    const text = errorText(body, spec.redact);
    throw fail(`error ${res.status}: ${text}`, res.status, {
      truncation: (res.status === 400 || res.status === 413) && (spec.truncation?.test(text) ?? false),
      retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after')),
    });
  }
  try {
    return { status: res.status, headers: res.headers, json: JSON.parse(body) as unknown };
  } catch {
    throw fail(`response was not JSON (status ${res.status})`, res.status);
  }
}

/** Strip trailing slashes and reject an unusable base URL at construction time. */
export function cleanBaseUrl(baseUrl: string, label: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new TypeError(`${label}: baseUrl is required (the package has no default host)`);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError(`${label}: baseUrl is not a valid URL: ${baseUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError(`${label}: baseUrl must be an http(s) URL: ${baseUrl}`);
  if (url.search !== '' || url.hash !== '') throw new TypeError(`${label}: baseUrl must not carry a query string or fragment: ${baseUrl}`);
  return baseUrl.trim().replace(/\/+$/, '');
}

export const hostOf = (baseUrl: string): string | null => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return null;
  }
};

/** True for a host on the local network: localhost, *.local (mDNS), or a private / loopback / link-local address. */
export function isLanHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h === '::1') return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(h) || h.startsWith('fe80:')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Both prefixes empty means "no prefixes": one identity, so spaces that differ only in `{'' , ''}` do not split. */
export function normalizePrefixes(p: Prefixes | undefined): Prefixes | undefined {
  return p && (p.document !== '' || p.query !== '') ? p : undefined;
}

/** The model, not the caller, prepends task prefixes. */
export function applyPrefix(texts: string[], prefixes: Prefixes | undefined, kind: EmbedKind): string[] {
  const prefix = prefixes?.[kind] ?? '';
  return prefix ? texts.map((t) => prefix + t) : texts;
}

/** Refuse a batch the model cannot take in one call. */
export function checkBatch(texts: string[], maxBatch: number, label: string): void {
  if (texts.length > maxBatch) {
    throw new EmbedError(`${label}: ${texts.length} texts exceed this model's maxBatch of ${maxBatch}`, {
      httpStatus: null,
      retries: 0,
      truncation: false,
    });
  }
}

/** Positive integer or throw: a bad `dimensions` must not reach a vector table. */
export function requireDimensions(value: number | undefined, label: string, modelId: string): number {
  if (value === undefined) {
    throw new TypeError(`${label}: unknown model '${modelId}'; pass options.dimensions so the vector width is declared, not guessed`);
  }
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${label}: dimensions must be a positive integer, got ${value}`);
  return value;
}
