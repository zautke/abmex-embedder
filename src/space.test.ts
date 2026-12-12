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
