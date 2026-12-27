import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryCache, embedQuery } from './queryCache';
import { createSpace } from './space';
import { fakeModel, fakeVector } from './testing/fakeModel';

afterEach(() => vi.useRealTimers());

describe('createQueryCache', () => {
  it('keys by space, kind and text', async () => {
    const cache = createQueryCache({ max: 10 });
    const a = await createSpace(fakeModel());
    const b = await createSpace(fakeModel({ modelId: 'b' }));
    cache.set(a, 'query', 'x', [1, 2]);
    expect(await cache.get(a, 'query', 'x')).toEqual([1, 2]);
    expect(cache.get(b, 'query', 'x')).toBeUndefined();
    expect(cache.get(a, 'document', 'x')).toBeUndefined();
    expect(cache.get(a, 'query', 'y')).toBeUndefined();
  });

  it('evicts least recently used past max', async () => {
    const cache = createQueryCache({ max: 2 });
    const s = await createSpace(fakeModel());
    cache.set(s, 'query', '1', [1]);
    cache.set(s, 'query', '2', [2]);
    cache.get(s, 'query', '1');
    cache.set(s, 'query', '3', [3]);
    expect(cache.size).toBe(2);
    expect(cache.get(s, 'query', '2')).toBeUndefined();
    expect(await cache.get(s, 'query', '1')).toEqual([1]);
  });

  it('expires entries after ttlMs', async () => {
    vi.useFakeTimers();
    const cache = createQueryCache({ max: 5, ttlMs: 1000 });
    const s = await createSpace(fakeModel());
    cache.set(s, 'query', 'x', [1]);
    vi.advanceTimersByTime(999);
    expect(cache.get(s, 'query', 'x')).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(cache.get(s, 'query', 'x')).toBeUndefined();
  });

  it('hands out copies', async () => {
    const cache = createQueryCache({ max: 5 });
    const s = await createSpace(fakeModel());
    cache.set(s, 'query', 'x', [1]);
    (await cache.get(s, 'query', 'x'))![0] = 9;
    expect(await cache.get(s, 'query', 'x')).toEqual([1]);
  });

  it.each([[{ max: 0 }], [{ max: 2.5 }], [{ max: NaN }], [{ max: 1, ttlMs: 0 }]])('negative: rejects %o', (o) => {
    expect(() => createQueryCache(o)).toThrow();
  });
});

describe('embedQuery', () => {
  it('embeds with kind query, so the model applies its query prefix', async () => {
    const model = fakeModel({ prefixes: { document: 'd: ', query: 'q: ' } });
    const space = await createSpace(model);
    expect(await embedQuery(model, space, 'hi')).toEqual(fakeVector('q: hi', 4));
    expect(model.calls[0]!.options?.kind).toBe('query');
  });

  it('dedups concurrent identical queries and serves repeats from the cache', async () => {
    const model = fakeModel({ delayMs: 5 });
    const space = await createSpace(model);
    const cache = createQueryCache({ max: 5 });
    const [a, b] = await Promise.all([embedQuery(model, space, 'q', cache), embedQuery(model, space, 'q', cache)]);
    await embedQuery(model, space, 'q', cache);
    expect(a).toEqual(b);
    expect(model.calls).toHaveLength(1);
  });

  it('never caches a failure', async () => {
    const model = fakeModel({ script: [new Error('HTTP 503')] });
    const space = await createSpace(model);
    const cache = createQueryCache({ max: 5 });
    await expect(embedQuery(model, space, 'q', cache)).rejects.toThrow(/503/);
    await Promise.resolve();
    expect(cache.size).toBe(0);
    await expect(embedQuery(model, space, 'q', cache)).resolves.toHaveLength(4);
  });

  it('negative: refuses a model from another space and a wrong-width result', async () => {
    const space = await createSpace(fakeModel());
    await expect(embedQuery(fakeModel({ modelId: 'other' }), space, 'q')).rejects.toThrow(/does not belong/);
    const bad = fakeModel({ vectors: () => [[1, 2]] });
    await expect(embedQuery(bad, space, 'q')).rejects.toThrow(/width mismatch/);
  });

  it('negative: refuses a model whose prefixes differ from the space (vectors would not compare)', async () => {
    const space = await createSpace(fakeModel({ prefixes: { document: 'd: ', query: 'q: ' } }));
    const model = fakeModel({ prefixes: { document: 'd: ', query: 'search: ' } });
    await expect(embedQuery(model, space, 'q')).rejects.toThrow(/prefixes/);
    await expect(embedQuery(fakeModel(), space, 'q')).rejects.toThrow(/prefixes/);
    expect(model.calls).toHaveLength(0);
  });

  it('negative: refuses and never caches a non-finite query vector', async () => {
    const space = await createSpace(fakeModel());
    const cache = createQueryCache({ max: 5 });
    const bad = fakeModel({ vectors: () => [[1, Number.NaN, 0, 0]] });
    await expect(embedQuery(bad, space, 'q', cache)).rejects.toThrow(/non-finite/);
    await Promise.resolve();
    expect(cache.size).toBe(0);
  });

  it('a caller sharing an in-flight query is not failed by the first caller aborting', async () => {
    const model = fakeModel({ delayMs: 20 });
    const space = await createSpace(model);
    const cache = createQueryCache({ max: 5 });
    const ac = new AbortController();
    const first = embedQuery(model, space, 'q', cache, { signal: ac.signal });
    const second = embedQuery(model, space, 'q', cache);
    ac.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toEqual(fakeVector('q', 4));
    expect(model.calls).toHaveLength(2);
  });

  it('a caller sharing an in-flight query is released by its own abort; the request goes on', async () => {
    const model = fakeModel({ delayMs: 20 });
    const space = await createSpace(model);
    const cache = createQueryCache({ max: 5 });
    const ac = new AbortController();
    const first = embedQuery(model, space, 'q', cache);
    let firstDone = false;
    void first.then(() => { firstDone = true; });
    const second = embedQuery(model, space, 'q', cache, { signal: ac.signal });
    ac.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(firstDone).toBe(false);
    await expect(first).resolves.toEqual(fakeVector('q', 4));
    await expect(embedQuery(model, space, 'q', cache, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(model.calls).toHaveLength(1);
  });
});
