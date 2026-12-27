import { describe, expect, it, vi } from 'vitest';
import { classifyFailure } from '../failureClass';
import { EmbedError } from '../types';
import { assertVectors } from './assert';
import { fromAiSdk, type AiSdkEmbeddingModel } from './fromAiSdk';
import { ollama } from './ollama';
import { openai } from './openai';
import { sidecarHttp } from './sidecarHttp';
import { cleanBaseUrl, parseRetryAfter, requestJson } from './util';

// Edge cases found in review: error bodies that echo the input, a fetch that ignores its
// signal, junk Retry-After values, base URLs that are not plain http(s) roots.

const SECRET = 'my private conversation about the quarterly layoffs';

describe('error messages never carry the input text', () => {
  // A FastAPI-style 422 echoes the offending input under `detail[].input`.
  const echo422 = () => new Response(JSON.stringify({ detail: [{ type: 'string_type', loc: ['body', 'texts', 0], msg: 'Input should be a valid string', input: SECRET }] }), { status: 422 });
  // An OpenAI-compatible server whose message quotes the input.
  const quoted400 = () => new Response(JSON.stringify({ error: { message: `invalid input '${SECRET}' for model`, type: 'invalid_request_error' } }), { status: 400 });
  // Plain text echo, with JSON escaping applied to a text that needs it.
  const plain500 = () => new Response(`upstream choked on: ${SECRET}`, { status: 500 });

  const providers = {
    ollama: (fetch: typeof globalThis.fetch) => ollama({ baseUrl: 'http://o.test:1', fetch }).embeddingModel('bge-m3:567m'),
    openai: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'k', baseUrl: 'http://o.test:1', fetch }).embeddingModel('text-embedding-3-small'),
    sidecar: (fetch: typeof globalThis.fetch) => sidecarHttp({ baseUrl: 'http://o.test:1', fetch }).embeddingModel('text-embedding-3-small'),
  };

  for (const [name, make] of Object.entries(providers)) {
    for (const [label, body] of [['422 echo', echo422], ['quoted 400', quoted400], ['plain 500', plain500]] as const) {
      it(`${name}: ${label}`, async () => {
        const err = await make(vi.fn(async () => body()) as unknown as typeof fetch).embed([SECRET]).catch((e) => e);
        expect(err).toBeInstanceOf(EmbedError);
        expect(err.message).not.toContain(SECRET);
        expect(err.message).not.toContain('quarterly');
        expect(err.info.httpStatus).toBeGreaterThanOrEqual(400);
      });
    }
  }

  it('keeps the useful part of a JSON error', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'auth' } }), { status: 401 }));
    const err = await requestJson('http://x.test', {}, { label: 't', timeoutMs: 1000, fetch: f as unknown as typeof fetch, redact: [SECRET] }).catch((e) => e);
    expect(err.message).toBe('t: error 401: Incorrect API key provided');
  });

  it('keeps an Ollama-style {"error": "..."} string', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ error: 'the input length exceeds the context length' }), { status: 400 }));
    const err = await ollama({ baseUrl: 'http://o.test:1', fetch: f as unknown as typeof fetch }).embeddingModel('bge-m3:567m').embed(['x']).catch((e) => e);
    expect(err.message).toMatch(/exceeds the context length/);
    expect(err.info.truncation).toBe(true);
  });

  it('fromAiSdk redacts the text from a wrapped SDK error', async () => {
    const model: AiSdkEmbeddingModel = {
      provider: 'f',
      modelId: 'm',
      maxEmbeddingsPerCall: 8,
      doEmbed: async () => {
        throw Object.assign(new Error(`bad request for value "${SECRET}"`), { statusCode: 400 });
      },
    };
    const err = await fromAiSdk(model, { dimensions: 4 }).embed([SECRET]).catch((e) => e);
    expect(err.message).not.toContain(SECRET);
    expect(err.cause).toBeUndefined();
  });
});

describe('timeouts abort even a fetch that ignores its signal', () => {
  it('requestJson rejects at the deadline', async () => {
    const stuck = vi.fn(() => new Promise<Response>(() => {}));
    const err = await requestJson('http://x.test', {}, { label: 't', timeoutMs: 30, fetch: stuck as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/timeout after 30 ms/);
    expect(classifyFailure(err)).toBe('timeout');
  });

  it("requestJson rejects at the caller's abort", async () => {
    const stuck = vi.fn(() => new Promise<Response>(() => {}));
    const ac = new AbortController();
    const p = requestJson('http://x.test', {}, { label: 't', timeoutMs: 60_000, fetch: stuck as unknown as typeof fetch, signal: ac.signal });
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('fromAiSdk has a deadline too, and passes the combined signal to doEmbed', async () => {
    let seen: AbortSignal | undefined;
    const model: AiSdkEmbeddingModel = {
      provider: 'f',
      modelId: 'm',
      maxEmbeddingsPerCall: 8,
      doEmbed: ({ abortSignal }) => {
        seen = abortSignal;
        return new Promise(() => {}); // a model that never answers and ignores the signal
      },
    };
    const err = await fromAiSdk(model, { dimensions: 4, timeoutMs: 30 }).embed(['a']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(classifyFailure(err)).toBe('timeout');
    expect(seen?.aborted).toBe(true);
  });
});

describe('redirects', () => {
  it('are never followed: the texts only go to the configured host', async () => {
    const f = vi.fn(async (_u: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
    });
    const err = await requestJson('http://x.test', { method: 'POST', body: 'secret text' }, { label: 't', timeoutMs: 1000, fetch: f as unknown as typeof fetch }).catch((e) => e);
    expect(err.message).toBe('t: fetch failed: fetch failed (unexpected redirect)');
    expect(classifyFailure(err)).toBe('network');
  });
});

describe('Retry-After', () => {
  it('reads seconds and HTTP dates, and nothing else', () => {
    const now = Date.parse('2026-12-12T00:00:00Z');
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter('Sat, 12 Dec 2026 00:01:00 GMT', now)).toBe(60);
    for (const junk of ['-5', '1e3', 'Infinity', '12:00', '', '  ', '5 seconds', '0x10', '2026-12-12']) expect(parseRetryAfter(junk, now), junk).toBeNull();
  });
});

describe('cleanBaseUrl', () => {
  it('accepts only an http(s) root without query or fragment', () => {
    expect(cleanBaseUrl('https://h.test/v1/', 'x')).toBe('https://h.test/v1');
    for (const bad of ['file:///etc/passwd', 'ftp://h.test', 'h.test:11434', 'http://h.test?x=1', 'http://h.test#a']) {
      expect(() => cleanBaseUrl(bad, 'x'), bad).toThrow(TypeError);
    }
  });
});

describe('non-finite vectors', () => {
  it('are rejected with "non-finite" and classify as non_finite', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const err = (() => {
        try {
          assertVectors([[0.1, bad]], 1, 2, 'p');
        } catch (e) {
          return e as EmbedError;
        }
        throw new Error('expected a throw');
      })();
      expect(err.message).toMatch(/non-finite/);
      expect(classifyFailure(err)).toBe('non_finite');
    }
  });

  it('JSON null (what a NaN becomes on the wire) is rejected too', () => {
    expect(() => assertVectors([[0.1, null]], 1, 2, 'p')).toThrow(/non-finite/);
  });
});

describe('no provider has a default host', () => {
  it('every provider constructor throws without a baseUrl', () => {
    // @ts-expect-error missing required option on purpose
    expect(() => ollama({})).toThrow(/baseUrl is required/);
    // @ts-expect-error missing required option on purpose
    expect(() => openai({ apiKey: 'k' })).toThrow(/baseUrl is required/);
    // @ts-expect-error missing required option on purpose
    expect(() => sidecarHttp({})).toThrow(/baseUrl is required/);
  });
});

describe('sidecarHttp reaches only /health and /embed/batch', () => {
  it('whatever the call, no request path is /store', async () => {
    const urls: string[] = [];
    const f = vi.fn(async (u: string) => {
      urls.push(u);
      return u.endsWith('/health') ? new Response(JSON.stringify({ provider: 'openai/text-embedding-3-small' })) : new Response(JSON.stringify({ embeddings: [Array(1536).fill(0.1)], model: 'openai/text-embedding-3-small' }));
    });
    const p = sidecarHttp({ baseUrl: 'http://s.test:1', fetch: f as unknown as typeof fetch, expectModel: 'text-embedding-3-small' });
    const m = p.embeddingModel('text-embedding-3-small');
    await m.embed(['a']);
    await m.health?.();
    await p.listModels?.();
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(new URL(u).pathname).toMatch(/^\/(health|embed\/batch)$/);
  });
});
