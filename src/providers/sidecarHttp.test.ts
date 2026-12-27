import { describe, expect, it, vi } from 'vitest';
import { EmbedError } from '../types';
import { sidecarHttp } from './sidecarHttp';

const BASE = 'http://sidecar.test:8089';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const vec = (n: number, v = 0.5) => Array.from({ length: n }, () => v);
const health = (provider = 'openai/text-embedding-3-small') => json({ status: 'ok', provider, db: 'ok' });
const batch = (n: number, width = 1536, model = 'openai/text-embedding-3-small') =>
  json({ embeddings: Array.from({ length: n }, () => vec(width)), model, usage: { prompt_tokens: 5, total_tokens: 5 } });

/** Routes by path so a test can see exactly which endpoints were touched. */
function server(routes: { health?: () => Response; batch?: () => Response }) {
  return vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/health') return (routes.health ?? health)();
    if (path === '/embed/batch') return (routes.batch ?? (() => batch(1)))();
    return new Response('unexpected path ' + path, { status: 404 });
  });
}
const paths = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => new URL(c[0] as string).pathname);
const model = (f: ReturnType<typeof vi.fn>, expectModel?: string, id = 'text-embedding-3-small') =>
  sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch, expectModel }).embeddingModel(id);

describe('sidecarHttp', () => {
  it('requires a baseUrl', () => {
    expect(() => sidecarHttp({ baseUrl: '' })).toThrow(/baseUrl is required/);
  });

  it('declares the known width and refuses an unknown model without dimensions', () => {
    expect(sidecarHttp({ baseUrl: BASE }).embeddingModel('openai/text-embedding-3-small').dimensions).toBe(1536);
    expect(() => sidecarHttp({ baseUrl: BASE }).embeddingModel('mystery')).toThrow(/pass options.dimensions/);
  });

  it('posts {texts} to /embed/batch and never touches /store or /store/batch', async () => {
    const f = server({ batch: () => batch(2) });
    const m = model(f);
    await m.embed(['a', 'b']);
    await m.health!();
    await sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).listModels!();
    const touched = new Set(paths(f));
    expect([...touched].sort()).toEqual(['/embed/batch', '/health']);
    expect(touched.has('/store')).toBe(false);
    expect(touched.has('/store/batch')).toBe(false);
    const init = (f.mock.calls.find((c) => String(c[0]).endsWith('/embed/batch')) as unknown[])[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ texts: ['a', 'b'] });
  });

  it('returns vectors, model, tokens and status', async () => {
    const r = await model(server({})).embed(['a']);
    expect(r).toMatchObject({ responseModel: 'openai/text-embedding-3-small', tokens: 5, httpStatus: 200, retries: 0 });
    expect(r.vectors[0]).toHaveLength(1536);
  });

  it('strips the sidecar zero padding back to the declared width', async () => {
    const padded = [...vec(768), ...Array(768).fill(0)];
    const f = server({ batch: () => json({ embeddings: [padded], model: 'fastembed/BAAI/bge-base-en-v1.5' }) });
    const r = await model(f, undefined, 'fastembed/BAAI/bge-base-en-v1.5').embed(['a']);
    expect(r.vectors[0]).toHaveLength(768);
  });

  it('does not strip a non-zero tail: that is a width mismatch (negative test: width)', async () => {
    const f = server({ batch: () => json({ embeddings: [vec(1536)] }) });
    const err = await model(f, undefined, 'fastembed/BAAI/bge-base-en-v1.5').embed(['a']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/expected 768-dim vectors but got 1536/);
  });

  it('with expectModel, checks /health once before sending any text', async () => {
    const f = server({ batch: () => batch(1) });
    const m = model(f, 'text-embedding-3-small');
    await m.embed(['a']);
    await m.embed(['b']);
    expect(paths(f)).toEqual(['/health', '/embed/batch', '/embed/batch']);
  });

  it('throws on a /health mismatch before any text is sent (negative test: wrong model)', async () => {
    const f = server({ health: () => health('fastembed/BAAI/bge-base-en-v1.5') });
    const err = await model(f, 'openai/text-embedding-3-small').embed(['secret chunk']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/now runs fastembed\/BAAI\/bge-base-en-v1.5/);
    expect(paths(f)).toEqual(['/health']);
  });

  it('refuses a selected model other than expectModel before anything is sent (negative test: mislabelled space)', async () => {
    const f = server({ health: () => health('actual-model'), batch: () => batch(1, 1, 'actual-model') });
    const m = sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch, expectModel: 'actual-model' }).embeddingModel('different-model', { dimensions: 1 });
    await expect(m.embed(['a'])).rejects.toThrow(/different-model was selected, but this provider expects actual-model/);
    expect(paths(f)).toEqual([]);
    expect((await m.health!()).modelPresent).toBe(false);
  });

  it('checks again after a mismatch, so a fixed sidecar is picked up', async () => {
    let provider = 'fastembed/BAAI/bge-base-en-v1.5';
    const f = server({ health: () => health(provider) });
    const m = model(f, 'text-embedding-3-small');
    await expect(m.embed(['a'])).rejects.toBeInstanceOf(EmbedError);
    provider = 'openai/text-embedding-3-small';
    await expect(m.embed(['a'])).resolves.toBeTruthy();
  });

  it('refuses when /health is down or names no provider while a model is expected', async () => {
    const down = server({ health: () => new Response('x', { status: 502 }) });
    await expect(model(down, 'text-embedding-3-small').embed(['a'])).rejects.toMatchObject({ info: { httpStatus: 502 } });
    expect(paths(down)).toEqual(['/health']);
    const blank = server({ health: () => json({ status: 'ok' }) });
    await expect(model(blank, 'text-embedding-3-small').embed(['a'])).rejects.toThrow(/reports no provider/);
  });

  it('rejects a response whose model changed mid-run', async () => {
    const f = server({ batch: () => batch(1, 1536, 'fastembed/BAAI/bge-base-en-v1.5') });
    await expect(model(f, 'text-embedding-3-small').embed(['a'])).rejects.toThrow(/refusing to mix vectors/);
  });

  it('skips the health guard when no model is expected', async () => {
    const f = server({});
    await model(f).embed(['a']);
    expect(paths(f)).toEqual(['/embed/batch']);
  });

  it('fails on a count mismatch', async () => {
    const f = server({ batch: () => batch(1) });
    await expect(model(f).embed(['a', 'b'])).rejects.toThrow(/expected 2 vectors but got 1/);
  });

  it('surfaces a server error with its status', async () => {
    const f = server({ batch: () => new Response('boom', { status: 500 }) });
    await expect(model(f).embed(['a'])).rejects.toMatchObject({ info: { httpStatus: 500 } });
  });

  it('propagates a caller abort', async () => {
    const ac = new AbortController();
    const f = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason))));
    const p = model(f as unknown as ReturnType<typeof vi.fn>).embed(['a'], { signal: ac.signal });
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses an oversized batch and sends nothing for an empty one', async () => {
    const f = server({});
    const m = sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).embeddingModel('text-embedding-3-small', { maxBatch: 1 });
    await expect(m.embed(['a', 'b'])).rejects.toBeInstanceOf(EmbedError);
    expect((await m.embed([])).vectors).toEqual([]);
    expect(f).not.toHaveBeenCalled();
    expect(sidecarHttp({ baseUrl: BASE }).embeddingModel('text-embedding-3-small', { maxBatch: 99999 }).maxBatch).toBe(2048);
  });

  it('applies a prefix override by kind', async () => {
    const f = server({});
    const m = sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).embeddingModel('text-embedding-3-small', { prefixes: { document: '', query: 'q: ' } });
    await m.embed(['x'], { kind: 'query' });
    expect(JSON.parse(((f.mock.calls[0] as unknown[])[1] as RequestInit).body as string)).toEqual({ texts: ['q: x'] });
  });

  it('health and listModels read /health', async () => {
    const f = server({});
    expect(await model(f).health!()).toEqual({ ok: true, host: 'sidecar.test:8089', httpStatus: 200, modelPresent: true });
    expect(await model(f, undefined, 'fastembed/BAAI/bge-base-en-v1.5').health!()).toMatchObject({ modelPresent: false });
    expect(await sidecarHttp({ baseUrl: BASE, fetch: f as unknown as typeof fetch }).listModels!()).toEqual([
      { provider: 'sidecar', modelId: 'text-embedding-3-small', label: 'openai/text-embedding-3-small', dimensions: 1536 },
    ]);
    const down = vi.fn(async () => {
      throw new TypeError('refused');
    });
    expect(await model(down as unknown as ReturnType<typeof vi.fn>).health!()).toMatchObject({ ok: false, modelPresent: null });
  });

  it('destination defaults to external and can be overridden', () => {
    expect(sidecarHttp({ baseUrl: BASE }).destination!().kind).toBe('external');
    const lan = { kind: 'lan' as const, host: 'sidecar.test:8089', label: 'LAN fastembed' };
    expect(sidecarHttp({ baseUrl: BASE, destination: lan }).destination!()).toBe(lan);
  });
});
