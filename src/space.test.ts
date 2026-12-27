import { describe, expect, it } from 'vitest';
import { canonicalJson, contentHash, createSpace } from './space';
import { fakeModel } from './testing/fakeModel';

describe('contentHash', () => {
  it('is sha256 hex of UTF-8', async () => {
    expect(await contentHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await contentHash('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await contentHash('é')).not.toBe(await contentHash('e'));
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every depth and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });
});

describe('createSpace', () => {
  it('fills chunk defaults and is stable', async () => {
    const a = await createSpace(fakeModel());
    const b = await createSpace(fakeModel(), { chunk: { overlap: 64, maxTokens: 512, strategy: 'tokens' } });
    expect(a.chunk).toEqual({ strategy: 'tokens', maxTokens: 512, overlap: 64 });
    expect(a.prefixes).toBeNull();
    expect(a.contextId).toBeNull();
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it('pins the fingerprint: a change here would orphan every stored vector', async () => {
    // Expected values computed independently: sha256 (node:crypto) of the canonical JSON
    // written out by hand, keys sorted, null for absent prefixes and context.
    // {"chunk":{"maxTokens":512,"overlap":64,"strategy":"tokens"},"contextId":null,"dimensions":4,"modelId":"fake-1","prefixes":null,"provider":"fake"}
    expect((await createSpace(fakeModel())).fingerprint).toBe('f56d3b0e577b0175914903911bef13d95a0d003d3884bdbc758a65e01d5f2116');
    const model = fakeModel({ provider: 'ollama', modelId: 'bge-m3:567m', dimensions: 1024, prefixes: { query: 'q: ', document: '' } });
    const space = await createSpace(model, { chunk: { overlap: 32, strategy: 'sentence', maxTokens: 256 }, contextId: 'title-v1' });
    expect(space.fingerprint).toBe('b64372d901c9ec9bd2a8e6670c7f19fa9c839789a7fb1acc7c0bec403fa243e7');
  });

  it('treats absent and undefined optional fields alike, and the legacy strategy alias as tokens', async () => {
    const base = (await createSpace(fakeModel())).fingerprint;
    expect((await createSpace(fakeModel(), { contextId: undefined, chunk: { strategy: undefined } })).fingerprint).toBe(base);
    expect((await createSpace(fakeModel(), { contextId: null })).fingerprint).toBe(base);
    expect((await createSpace(fakeModel(), { chunk: { strategy: 'token-window' } })).fingerprint).toBe(base);
    // Extra keys on the model's prefixes object are not fingerprinted.
    const extra = { document: 'd', query: 'q', note: 'x' } as unknown as { document: string; query: string };
    expect((await createSpace(fakeModel({ prefixes: extra }))).fingerprint).toBe((await createSpace(fakeModel({ prefixes: { document: 'd', query: 'q' } }))).fingerprint);
  });

  it.each([
    ['NaN dimensions', { dimensions: Number.NaN }],
    ['Infinity dimensions', { dimensions: Infinity }],
    ['fractional dimensions', { dimensions: 1.5 }],
    ['zero dimensions', { dimensions: 0 }],
    ['empty modelId', { modelId: '' }],
    ['empty provider', { provider: '' }],
  ])('negative: refuses a model with %s', async (_, m) => {
    await expect(createSpace(fakeModel(m))).rejects.toThrow(/model\./);
  });

  it('label is carried but not fingerprinted', async () => {
    const a = await createSpace(fakeModel(), { label: 'x' });
    const b = await createSpace(fakeModel(), { label: 'y' });
    expect(a.label).toBe('x');
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it.each([
    ['model', { modelId: 'other' }, {}],
    ['provider', { provider: 'other' }, {}],
    ['width', { dimensions: 8 }, {}],
    ['prefixes', { prefixes: { document: 'd: ', query: 'q: ' } }, {}],
    ['chunk', {}, { chunk: { maxTokens: 256 } }],
    ['strategy', {}, { chunk: { strategy: 'sentence' } }],
    ['context', {}, { contextId: 'title-v1' }],
  ])('a different %s gives a different fingerprint', async (_, m, o) => {
    const base = await createSpace(fakeModel());
    expect((await createSpace(fakeModel(m), o)).fingerprint).not.toBe(base.fingerprint);
  });

  it('rejects invalid chunk settings and an empty contextId', async () => {
    await expect(createSpace(fakeModel(), { chunk: { overlap: 600 } })).rejects.toThrow(/overlap/);
    await expect(createSpace(fakeModel(), { contextId: '' })).rejects.toThrow(/contextId/);
  });
});
