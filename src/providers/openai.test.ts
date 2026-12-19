import { describe, expect, it, vi } from 'vitest';
import { EmbedError } from '../types';
import { openai } from './openai';

const BASE = 'https://api.openai.test/v1';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const vec = (n: number, v = 0.1) => Array.from({ length: n }, () => v);
const reqOf = (f: ReturnType<typeof vi.fn>, call = 0) => {
  const [url, init] = f.mock.calls[call] as [string, RequestInit];
  return { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
};
const ok = (n: number, dims: number, extra: object = {}) =>
  json({ object: 'list', model: 'text-embedding-3-small', data: Array.from({ length: n }, (_, i) => ({ object: 'embedding', index: i, embedding: vec(dims, i + 1) })), usage: { prompt_tokens: 9, total_tokens: 9 }, ...extra });

describe('openai provider', () => {
  it('requires a baseUrl and an apiKey', () => {
    expect(() => openai({ apiKey: 'k', baseUrl: '' })).toThrow(/baseUrl is required/);
    expect(() => openai({ apiKey: '', baseUrl: BASE })).toThrow(/apiKey is required/);
  });

  it('declares the known models', () => {
    const m = openai({ apiKey: 'k', baseUrl: BASE }).embeddingModel('text-embedding-3-small');
    expect(m).toMatchObject({ provider: 'openai', dimensions: 1536, maxBatch: 2048, maxInputTokens: 8192, tokenizer: 'cl100k', normalized: true });
    expect(openai({ apiKey: 'k', baseUrl: BASE }).embeddingModel('text-embedding-3-large').dimensions).toBe(3072);
  });

  it('posts to /v1/embeddings with bearer auth and no dimensions at the native width', async () => {
    const f = vi.fn(async () => ok(2, 1536));
    const r = await openai({ apiKey: 'sk-test', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-small').embed(['a', 'b']);
    const q = reqOf(f);
    expect(q.url).toBe('https://api.openai.test/v1/embeddings');
    expect(q.headers.Authorization).toBe('Bearer sk-test');
    expect(q.body).toEqual({ model: 'text-embedding-3-small', input: ['a', 'b'], encoding_format: 'float' });
    expect(r).toMatchObject({ responseModel: 'text-embedding-3-small', tokens: 9, httpStatus: 200, retries: 0 });
    expect(r.vectors).toHaveLength(2);
  });

  it('adds /v1 to a bare host and tolerates a trailing slash', async () => {
    const f = vi.fn(async () => ok(1, 4));
    await openai({ apiKey: 'k', baseUrl: 'http://vllm.local:8000/', fetch: f }).embeddingModel('bge', { dimensions: 4 }).embed(['x']);
    expect(reqOf(f).url).toBe('http://vllm.local:8000/v1/embeddings');
  });

  it('passes dimensions for a model that supports it, and reports the native width', async () => {
    const f = vi.fn(async () => ok(1, 256));
    const m = openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-large', { dimensions: 256 });
    expect(m).toMatchObject({ dimensions: 256, nativeDimensions: 3072 });
    await m.embed(['x']);
    expect(reqOf(f).body.dimensions).toBe(256);
  });

  it('refuses to cut a model that cannot be cut', () => {
    expect(() => openai({ apiKey: 'k', baseUrl: BASE }).embeddingModel('text-embedding-ada-002', { dimensions: 256 })).toThrow(/cannot be cut/);
  });

  it('does not send dimensions to an unknown OpenAI-compatible model, but still checks the width', async () => {
    const f = vi.fn(async () => ok(1, 3));
    const m = openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('custom-embed', { dimensions: 4 });
    const err = await m.embed(['x']).catch((e) => e);
    expect(reqOf(f).body.dimensions).toBeUndefined();
    expect(err.message).toMatch(/expected 4-dim vectors but got 3/);
  });

  it('refuses an unknown model without declared dimensions', () => {
    expect(() => openai({ apiKey: 'k', baseUrl: BASE }).embeddingModel('custom-embed')).toThrow(/pass options.dimensions/);
  });

  it('reorders by the reported index', async () => {
    const f = vi.fn(async () => json({ data: [{ index: 1, embedding: [2, 2] }, { index: 0, embedding: [1, 1] }], usage: { prompt_tokens: 2 } }));
    const r = await openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('x', { dimensions: 2 }).embed(['a', 'b']);
    expect(r.vectors).toEqual([[1, 1], [2, 2]]);
  });

  it('applies a prefix override by kind', async () => {
    const f = vi.fn(async () => ok(1, 1536));
    const m = openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-small', { prefixes: { document: '', query: 'q: ' } });
    await m.embed(['x'], { kind: 'query' });
    expect(reqOf(f).body.input).toEqual(['q: x']);
  });

  it('parses Retry-After on a 429 (negative test: rate limit)', async () => {
    const f = vi.fn(async () => json({ error: { message: 'rate limit' } }, 429, { 'retry-after': '12' }));
    const err = await openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-small').embed(['x']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.info).toMatchObject({ httpStatus: 429, retryAfterSeconds: 12, truncation: false });
  });

  it('flags over-long input as truncation (negative test: over-long)', async () => {
    const f = vi.fn(async () => json({ error: { message: "This model's maximum context length is 8192 tokens, however you requested 9000 tokens" } }, 400));
    const err = await openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-small').embed(['x']).catch((e) => e);
    expect(err.info).toMatchObject({ httpStatus: 400, truncation: true });
  });

  it('fails on a count mismatch', async () => {
    const f = vi.fn(async () => ok(1, 1536));
    const err = await openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).embeddingModel('text-embedding-3-small').embed(['a', 'b']).catch((e) => e);
    expect(err.message).toMatch(/expected 2 vectors but got 1/);
  });

  it('propagates a caller abort', async () => {
    const ac = new AbortController();
    const f = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    const p = openai({ apiKey: 'k', baseUrl: BASE, fetch: f as unknown as typeof fetch }).embeddingModel('text-embedding-3-small').embed(['x'], { signal: ac.signal });
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('listModels keeps known and embedding-looking ids', async () => {
    const f = vi.fn(async () => json({ data: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'nomic-embed' }] }));
    const list = await openai({ apiKey: 'k', baseUrl: BASE, fetch: f }).listModels!();
    expect((f.mock.calls[0] as unknown[])[0]).toBe('https://api.openai.test/v1/models');
    expect(list.map((m) => [m.modelId, m.dimensions])).toEqual([['text-embedding-3-small', 1536], ['nomic-embed', undefined]]);
  });

  it('health distinguishes present, absent and unreachable', async () => {
    const mk = (res: () => Response | Promise<Response>) => openai({ apiKey: 'k', baseUrl: BASE, fetch: vi.fn(async () => res()) }).embeddingModel('text-embedding-3-small');
    expect(await mk(() => json({ id: 'x' })).health!()).toMatchObject({ ok: true, modelPresent: true, host: 'api.openai.test' });
    expect(await mk(() => json({ error: 'nf' }, 404)).health!()).toMatchObject({ ok: true, modelPresent: false, httpStatus: 404 });
    expect(await mk(() => json({ error: 'bad key' }, 401)).health!()).toMatchObject({ ok: false, httpStatus: 401, modelPresent: null });
  });

  it('destination is external for a public host and lan for a local server', () => {
    expect(openai({ apiKey: 'k', baseUrl: BASE }).destination!()).toMatchObject({ kind: 'external', host: 'api.openai.test' });
    expect(openai({ apiKey: 'k', baseUrl: 'http://vllm.local:8000' }).destination!().kind).toBe('lan');
  });
});
