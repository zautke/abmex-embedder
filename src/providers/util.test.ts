import { describe, expect, it, vi } from 'vitest';
import { EmbedError } from '../types';
import { applyPrefix, checkBatch, cleanBaseUrl, isLanHost, normalizePrefixes, parseRetryAfter, requestJson, requireDimensions } from './util';

const spec = { label: 't', timeoutMs: 1000 };

describe('parseRetryAfter', () => {
  it('reads delta-seconds', () => expect(parseRetryAfter('7')).toBe(7));
  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('2026-12-12T00:00:00Z');
    expect(parseRetryAfter('Sat, 12 Dec 2026 00:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter('Fri, 11 Dec 2026 00:00:00 GMT', now)).toBe(0);
  });
  it('returns null for absent or junk', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
  });
});

describe('requestJson', () => {
  it('returns parsed JSON on 200', async () => {
    const f = vi.fn(async () => new Response('{"a":1}', { status: 200 }));
    const r = await requestJson('http://x.test/a', { method: 'POST' }, { ...spec, fetch: f });
    expect(r).toMatchObject({ status: 200, json: { a: 1 } });
  });

  it('turns a non-2xx into an EmbedError with status, flattened text and Retry-After', async () => {
    const f = vi.fn(async () => new Response('<html><b>busy</b></html>', { status: 429, headers: { 'retry-after': '3' } }));
    const err = await requestJson('http://x.test', {}, { ...spec, fetch: f }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toBe('t: error 429: busy');
    expect(err.info).toEqual({ httpStatus: 429, retries: 0, truncation: false, retryAfterSeconds: 3 });
  });

  it('flags truncation only on 400/413 bodies that match', async () => {
    const re = /too long/;
    const f400 = vi.fn(async () => new Response('input too long', { status: 400 }));
    const f500 = vi.fn(async () => new Response('input too long', { status: 500 }));
    expect((await requestJson('http://x.test', {}, { ...spec, fetch: f400, truncation: re }).catch((e) => e)).info.truncation).toBe(true);
    expect((await requestJson('http://x.test', {}, { ...spec, fetch: f500, truncation: re }).catch((e) => e)).info.truncation).toBe(false);
  });

  it('reports a network failure with no status', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('connection refused');
    });
    const err = await requestJson('http://x.test', {}, { ...spec, fetch: f }).catch((e) => e);
    expect(err.message).toBe('t: fetch failed: connection refused');
    expect(err.info.httpStatus).toBeNull();
  });

  it('reports a timeout as "timeout"', async () => {
    const f = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    const err = await requestJson('http://x.test', {}, { label: 't', timeoutMs: 20, fetch: f as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/timeout after 20 ms/);
  });

  it('rethrows the caller abort untouched, before and during the request', async () => {
    const pre = new AbortController();
    pre.abort(new Error('stop'));
    const f = vi.fn();
    await expect(requestJson('http://x.test', {}, { ...spec, fetch: f, signal: pre.signal })).rejects.toThrow('stop');
    expect(f).not.toHaveBeenCalled();

    const live = new AbortController();
    const g = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    const p = requestJson('http://x.test', {}, { ...spec, fetch: g as unknown as typeof fetch, signal: live.signal });
    live.abort(new Error('user cancelled'));
    const err = await p.catch((e) => e);
    expect(err).not.toBeInstanceOf(EmbedError);
    expect(err.message).toBe('user cancelled');
  });

  it('rejects a non-JSON 200', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 200 }));
    const err = await requestJson('http://x.test', {}, { ...spec, fetch: f }).catch((e) => e);
    expect(err.message).toMatch(/not JSON/);
  });
});

describe('helpers', () => {
  it('cleanBaseUrl strips trailing slashes and rejects empty or invalid input', () => {
    expect(cleanBaseUrl('http://h.test:1/', 'x')).toBe('http://h.test:1');
    expect(() => cleanBaseUrl('', 'x')).toThrow(/baseUrl is required/);
    expect(() => cleanBaseUrl('not a url', 'x')).toThrow(/not a valid URL/);
  });

  it('isLanHost accepts local names and private ranges only', () => {
    for (const h of ['localhost', 'adagio.local', 'adagio.local:11436', '10.1.2.3', '192.168.0.9', '172.20.0.1', '127.0.0.1', '[::1]', 'fd12::1']) {
      expect(isLanHost(h)).toBe(true);
    }
    for (const h of ['api.openai.com', '8.8.8.8', '172.32.0.1', 'example.com:443']) expect(isLanHost(h)).toBe(false);
  });

  it('normalizePrefixes maps empty prefixes to undefined', () => {
    expect(normalizePrefixes({ document: '', query: '' })).toBeUndefined();
    expect(normalizePrefixes(undefined)).toBeUndefined();
    expect(normalizePrefixes({ document: '', query: 'q: ' })).toEqual({ document: '', query: 'q: ' });
  });

  it('applyPrefix prepends by kind', () => {
    const p = { document: 'd: ', query: 'q: ' };
    expect(applyPrefix(['a'], p, 'document')).toEqual(['d: a']);
    expect(applyPrefix(['a'], p, 'query')).toEqual(['q: a']);
    expect(applyPrefix(['a'], undefined, 'query')).toEqual(['a']);
  });

  it('checkBatch refuses an oversized batch', () => {
    expect(() => checkBatch(['a', 'b'], 1, 'p')).toThrow(EmbedError);
    expect(() => checkBatch(['a'], 1, 'p')).not.toThrow();
  });

  it('requireDimensions refuses undefined, zero and fractions', () => {
    expect(requireDimensions(8, 'p', 'm')).toBe(8);
    expect(() => requireDimensions(undefined, 'p', 'm')).toThrow(/pass options.dimensions/);
    expect(() => requireDimensions(0, 'p', 'm')).toThrow(/positive integer/);
    expect(() => requireDimensions(1.5, 'p', 'm')).toThrow(/positive integer/);
  });
});

describe('failure classification of provider errors', () => {
  it('maps timeout, network, truncation, rate limit, server and abort to the classes the pipeline retries or not', async () => {
    const { classifyFailure } = await import('../failureClass');
    const run = (f: typeof fetch, extra: object = {}) => requestJson('http://x.test', {}, { ...spec, fetch: f, ...extra }).catch((e) => e);
    expect(classifyFailure(await run(vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch))).toBe('network');
    expect(classifyFailure(await run(vi.fn(async () => new Response('x', { status: 429 })) as unknown as typeof fetch))).toBe('rate_limit');
    expect(classifyFailure(await run(vi.fn(async () => new Response('x', { status: 503 })) as unknown as typeof fetch))).toBe('server');
    expect(classifyFailure(await run(vi.fn(async () => new Response('too long', { status: 400 })) as unknown as typeof fetch, { truncation: /too long/ }))).toBe('truncation');
    expect(classifyFailure(await run(vi.fn(async () => new Response('x', { status: 401 })) as unknown as typeof fetch))).toBe('client');
    const ac = new AbortController();
    ac.abort(new DOMException('cancelled', 'AbortError'));
    expect(classifyFailure(await run(vi.fn() as unknown as typeof fetch, { signal: ac.signal }))).toBe('aborted');
    const slow = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    expect(classifyFailure(await run(slow as unknown as typeof fetch, { timeoutMs: 10 }))).toBe('timeout');
  });
});
