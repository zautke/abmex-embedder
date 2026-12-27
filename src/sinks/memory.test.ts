import { beforeEach, describe, expect, it } from 'vitest';
import { createSpace } from '../space';
import { fakeModel } from '../testing/fakeModel';
import { chunkKeyId, type EmbeddingSpace, type VectorRow } from '../types';
import { memorySink, type MemorySink } from './memory';

const row = (itemId: string, chunkIndex: number, contentHash: string, vector = [1, 0, 0, 0]): VectorRow => ({
  itemId, chunkIndex, contentHash, text: `${itemId}-${chunkIndex}`, vector, tokens: 1,
});

let sink: MemorySink;
let space: EmbeddingSpace;
let other: EmbeddingSpace;
beforeEach(async () => {
  sink = memorySink();
  space = await createSpace(fakeModel());
  other = await createSpace(fakeModel({ modelId: 'other' }));
});

describe('memorySink', () => {
  it('inserts, then counts identical keys as conflicts', async () => {
    expect(await sink.write(space, [row('a', 0, 'h0'), row('a', 1, 'h1')])).toEqual({ inserted: 2, conflicts: 0 });
    expect(await sink.write(space, [row('a', 0, 'h0'), row('b', 0, 'h')])).toEqual({ inserted: 1, conflicts: 1 });
    expect(sink.rows(space)).toHaveLength(3);
  });

  it('replaces a row whose content hash changed', async () => {
    await sink.write(space, [row('a', 0, 'old', [1, 0, 0, 0])]);
    expect(await sink.write(space, [row('a', 0, 'new', [0, 1, 0, 0])])).toEqual({ inserted: 1, conflicts: 0 });
    expect(sink.rows(space)).toEqual([row('a', 0, 'new', [0, 1, 0, 0])]);
  });

  it('has() matches on the full key including content hash', async () => {
    await sink.write(space, [row('a', 0, 'h0')]);
    const keys = [{ itemId: 'a', chunkIndex: 0, contentHash: 'h0' }, { itemId: 'a', chunkIndex: 0, contentHash: 'changed' }, { itemId: 'z', chunkIndex: 0, contentHash: 'h0' }];
    expect(await sink.has(space, keys)).toEqual(new Set([chunkKeyId(keys[0]!)]));
  });

  it('scopes every call by space', async () => {
    await sink.write(space, [row('a', 0, 'h0')]);
    expect(await sink.has(other, [{ itemId: 'a', chunkIndex: 0, contentHash: 'h0' }])).toEqual(new Set());
    expect(sink.rows(other)).toEqual([]);
    expect(await sink.delete(other, ['a'])).toBe(0);
    expect(sink.rows(space)).toHaveLength(1);
  });

  it('delete removes every row of the items and returns the count', async () => {
    await sink.write(space, [row('a', 0, 'h'), row('a', 1, 'h'), row('b', 0, 'h')]);
    expect(await sink.delete(space, ['a', 'a', 'missing'])).toBe(2);
    expect(sink.rows(space).map((r) => r.itemId)).toEqual(['b']);
  });

  it('negative: rejects a width mismatch or non-finite vector and stores nothing from that batch', async () => {
    await expect(sink.write(space, [row('a', 0, 'h'), row('b', 0, 'h', [1, 2, 3])])).rejects.toThrow(/width mismatch/);
    await expect(sink.write(space, [row('c', 0, 'h', [1, NaN, 0, 0])])).rejects.toThrow(/non-finite/);
    expect(sink.rows(space)).toEqual([]);
  });

  it('truncate removes only this item\'s rows at or after the index, in this space', async () => {
    const five = [0, 1, 2, 3, 4].map((i) => row('a', i, 'h'));
    await sink.write(space, [...five, row('b', 3, 'h')]);
    await sink.write(other, five);
    expect(await sink.truncate(space, 'a', 2)).toBe(3);
    expect(sink.rows(space).map((r) => `${r.itemId}#${r.chunkIndex}`)).toEqual(['a#0', 'a#1', 'b#3']);
    expect(sink.rows(other)).toHaveLength(5);
    expect(await sink.truncate(space, 'a', 2)).toBe(0);
    expect(await sink.truncate(space, 'missing', 0)).toBe(0);
    expect(await sink.truncate(space, 'a', 0)).toBe(2);
    expect(sink.rows(space).map((r) => r.itemId)).toEqual(['b']);
  });

  it('negative: truncate refuses a negative or fractional start', async () => {
    await sink.write(space, [row('a', 0, 'h')]);
    await expect(sink.truncate(space, 'a', -1)).rejects.toThrow(RangeError);
    await expect(sink.truncate(space, 'a', 0.5)).rejects.toThrow(RangeError);
    expect(sink.rows(space)).toHaveLength(1);
  });

  it('copies rows in and out', async () => {
    const r = row('a', 0, 'h');
    await sink.write(space, [r]);
    r.vector[0] = 99;
    sink.rows(space)[0]!.vector[0] = 42;
    expect(sink.rows(space)[0]!.vector[0]).toBe(1);
  });
});
