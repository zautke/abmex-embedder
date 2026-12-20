import { describe, expect, it, vi } from 'vitest';
import { EmbedError } from '../types';
import { OLLAMA_KNOWN_MODELS, lookupOllamaModel, ollama } from './ollama';

const BASE = 'http://ollama.test:11434';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const vec = (n: number, v = 0.1) => Array.from({ length: n }, () => v);
const bodyOf = (f: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(((f.mock.calls[call] as unknown[])[1] as RequestInit).body as string);

describe('ollama provider', () => {
  it('requires a baseUrl', () => {
    expect(() => ollama({ baseUrl: '' })).toThrow(/baseUrl is required/);
  });

  it('declares width, limits and tokenizer for a known model', () => {
    const m = ollama({ baseUrl: BASE }).embeddingModel('bge-m3:567m');
    expect(m).toMatchObject({ provider: 'ollama', modelId: 'bge-m3:567m', dimensions: 1024, maxInputTokens: 8192, tokenizer: 'xlm-roberta', normalized: true });
    expect(m.prefixes).toBeUndefined();
  });

  it('resolves a bare family name to the known tag', () => {
    expect(ollama({ baseUrl: BASE }).embeddingModel('bge-m3').dimensions).toBe(1024);
    expect(lookupOllamaModel('mxbai-embed-large')?.dimensions).toBe(1024);
    expect(lookupOllamaModel('bge-m3:q4')).toBeUndefined();
  });

  it('refuses an unknown model unless dimensions are declared', () => {
    const p = ollama({ baseUrl: BASE });
    expect(() => p.embeddingModel('my-own:1b')).toThrow(/pass options.dimensions/);
    expect(p.embeddingModel('my-own:1b', { dimensions: 384 }).dimensions).toBe(384);
  });

  it('sends truncate:false and the model, omits keep_alive and dimensions by default', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(1024)], model: 'bge-m3:567m', prompt_eval_count: 4 }));
    const m = ollama({ baseUrl: BASE, fetch: f }).embeddingModel('bge-m3:567m');
    const r = await m.embed(['hello']);
    expect((f.mock.calls[0] as unknown[])[0]).toBe(`${BASE}/api/embed`);
    expect(bodyOf(f)).toEqual({ model: 'bge-m3:567m', input: ['hello'], truncate: false });
    expect(r).toMatchObject({ responseModel: 'bge-m3:567m', tokens: 4, httpStatus: 200, retries: 0 });
    expect(r.vectors[0]).toHaveLength(1024);
  });

  it('sends keep_alive when configured', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(1024)] }));
    await ollama({ baseUrl: BASE, keepAlive: '-1m', fetch: f }).embeddingModel('bge-m3:567m').embed(['x']);
    expect(bodyOf(f).keep_alive).toBe('-1m');
  });

  const prefixCases: Array<[string, string, string]> = [
    ['bge-m3:567m', '', ''],
    ['nomic-embed-text-v2-moe:latest', 'search_document: ', 'search_query: '],
    ['mxbai-embed-large:335m', '', 'Represent this sentence for searching relevant passages: '],
    ['embeddinggemma:300m', 'title: none | text: ', 'task: search result | query: '],
  ];
  it.each(prefixCases)('%s applies its own prefixes by kind', async (modelId, doc, query) => {
    const dim = OLLAMA_KNOWN_MODELS[modelId]!.dimensions;
    const f = vi.fn(async () => json({ embeddings: [vec(dim)] }));
    const m = ollama({ baseUrl: BASE, fetch: f }).embeddingModel(modelId);
    await m.embed(['hi']);
    await m.embed(['hi'], { kind: 'query' });
    expect(bodyOf(f, 0).input).toEqual([`${doc}hi`]);
    expect(bodyOf(f, 1).input).toEqual([`${query}hi`]);
  });

  it('lets EmbeddingModelOptions override the prefixes and limits', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(1024)] }));
    const m = ollama({ baseUrl: BASE, fetch: f }).embeddingModel('bge-m3:567m', { prefixes: { document: 'D ', query: 'Q ' }, maxInputTokens: 100, maxBatch: 2 });
    expect(m).toMatchObject({ maxInputTokens: 100, maxBatch: 2, prefixes: { document: 'D ', query: 'Q ' } });
    await m.embed(['a'], { kind: 'query' });
    expect(bodyOf(f).input).toEqual(['Q a']);
  });

  it('asks the daemon for a Matryoshka cut and reports the native width', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(256)] }));
    const m = ollama({ baseUrl: BASE, fetch: f }).embeddingModel('nomic-embed-text-v2-moe:latest', { dimensions: 256 });
    expect(m).toMatchObject({ dimensions: 256, nativeDimensions: 768, matryoshka: [768, 256] });
    expect(m.normalized).toBeUndefined();
    await m.embed(['x']);
    expect(bodyOf(f).dimensions).toBe(256);
  });

  it('fails on a width mismatch (negative test: width)', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(768)] }));
    const err = await ollama({ baseUrl: BASE, fetch: f }).embeddingModel('bge-m3:567m').embed(['x']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/expected 1024-dim vectors but got 768/);
  });

  it('fails on a count mismatch', async () => {
    const f = vi.fn(async () => json({ embeddings: [vec(1024)] }));
    const err = await ollama({ baseUrl: BASE, fetch: f }).embeddingModel('bge-m3:567m').embed(['a', 'b']).catch((e) => e);
    expect(err.message).toMatch(/expected 2 vectors but got 1/);
  });

  it('classifies over-long input as truncation, without retrying (negative test: over-long)', async () => {
    const f = vi.fn(async () => json({ error: 'the input length exceeds the context length' }, 400));
    const err = await ollama({ baseUrl: BASE, fetch: f }).embeddingModel('mxbai-embed-large:335m').embed(['x'.repeat(9999)]).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.info).toMatchObject({ httpStatus: 400, retries: 0, truncation: true });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('surfaces a 5xx with its status', async () => {
    const f = vi.fn(async () => new Response('upstream down', { status: 503 }));
    const err = await ollama({ baseUrl: BASE, fetch: f }).embeddingModel('bge-m3:567m').embed(['x']).catch((e) => e);
    expect(err.info).toMatchObject({ httpStatus: 503, truncation: false });
  });

  it('propagates a caller abort untouched (negative test: aborted run)', async () => {
    const ac = new AbortController();
    const f = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    const p = ollama({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).embeddingModel('bge-m3:567m').embed(['x'], { signal: ac.signal });
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('returns an empty result for no texts and refuses an oversized batch', async () => {
    const f = vi.fn();
    const m = ollama({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).embeddingModel('bge-m3:567m', { maxBatch: 1 });
    expect((await m.embed([])).vectors).toEqual([]);
    await expect(m.embed(['a', 'b'])).rejects.toBeInstanceOf(EmbedError);
    expect(f).not.toHaveBeenCalled();
  });

  it('listModels reports installed models of known width via /api/tags', async () => {
    const f = vi.fn(async () => json({ models: [{ name: 'bge-m3:567m' }, { name: 'llama3:8b' }, { model: 'embeddinggemma:300m' }] }));
    const list = await ollama({ baseUrl: BASE, fetch: f }).listModels!();
    expect((f.mock.calls[0] as unknown[])[0]).toBe(`${BASE}/api/tags`);
    expect(list.map((m) => [m.modelId, m.dimensions])).toEqual([['bge-m3:567m', 1024], ['embeddinggemma:300m', 768]]);
  });

  it('health checks reachability and model presence', async () => {
    const up = vi.fn(async () => json({ models: [{ name: 'bge-m3:567m' }] }));
    const p = ollama({ baseUrl: BASE, fetch: up });
    expect(await p.embeddingModel('bge-m3:567m').health!()).toEqual({ ok: true, host: 'ollama.test:11434', httpStatus: 200, modelPresent: true });
    expect((await p.embeddingModel('mxbai-embed-large:335m').health!()).modelPresent).toBe(false);

    const down = vi.fn(async () => {
      throw new TypeError('refused');
    });
    expect(await ollama({ baseUrl: BASE, fetch: down }).embeddingModel('bge-m3:567m').health!()).toEqual({ ok: false, host: 'ollama.test:11434', httpStatus: null, modelPresent: null });

    const bad = vi.fn(async () => new Response('x', { status: 502 }));
    expect(await ollama({ baseUrl: BASE, fetch: bad }).embeddingModel('bge-m3:567m').health!()).toMatchObject({ ok: false, httpStatus: 502 });
  });

  it('destination is lan for a local host and external otherwise', () => {
    expect(ollama({ baseUrl: 'http://adagio.local:11436' }).destination!()).toMatchObject({ kind: 'lan', host: 'adagio.local:11436' });
    expect(ollama({ baseUrl: 'https://ollama.example.com' }).destination!()).toMatchObject({ kind: 'external', host: 'ollama.example.com' });
  });

  describe('healthTimeoutMs', () => {
    const slowTags = (ms: number) =>
      vi.fn((_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(json({ models: [{ name: 'bge-m3:567m' }] })), ms);
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); });
        })
      );

    it('defaults to 5000 ms: a model list answering in 150 ms is healthy', async () => {
      const m = ollama({ baseUrl: BASE, fetch: slowTags(150) as unknown as typeof fetch }).embeddingModel('bge-m3:567m');
      await expect(m.health!()).resolves.toMatchObject({ ok: true, modelPresent: true });
    });

    it('negative: a list slower than healthTimeoutMs reports unhealthy', async () => {
      const m = ollama({ baseUrl: BASE, healthTimeoutMs: 50, fetch: slowTags(300) as unknown as typeof fetch }).embeddingModel('bge-m3:567m');
      await expect(m.health!()).resolves.toMatchObject({ ok: false });
    });

    it('a raised healthTimeoutMs lets a slow list through', async () => {
      const m = ollama({ baseUrl: BASE, healthTimeoutMs: 1_000, fetch: slowTags(300) as unknown as typeof fetch }).embeddingModel('bge-m3:567m');
      await expect(m.health!()).resolves.toMatchObject({ ok: true, modelPresent: true });
    });

    it('refuses a non-positive healthTimeoutMs', () => {
      expect(() => ollama({ baseUrl: BASE, healthTimeoutMs: 0 })).toThrow(/healthTimeoutMs/);
    });
  });
});
