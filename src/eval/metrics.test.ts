import { describe, expect, it } from 'vitest';
import { mrr, ndcgAtK, recallAtK, type Relevance } from './metrics';

describe('recallAtK', () => {
  it('counts the share of relevant ids found in the top k', () => {
    // Relevant {a, c, e}; top 3 of [a, b, c, d, e] holds a and c: 2/3.
    expect(recallAtK(['a', 'b', 'c', 'd', 'e'], ['a', 'c', 'e'], 3)).toBeCloseTo(2 / 3, 12);
    expect(recallAtK(['a', 'b', 'c', 'd', 'e'], ['a', 'c', 'e'], 5)).toBe(1);
    expect(recallAtK(['b', 'd'], ['a'], 2)).toBe(0);
  });

  it('ranks by first appearance, so repeated ids do not push others out', () => {
    // Distinct order is [x, a]; a is inside the top 2.
    expect(recallAtK(['x', 'x', 'x', 'a'], ['a'], 2)).toBe(1);
  });

  it('treats graded relevance above zero as relevant', () => {
    expect(recallAtK(['a', 'b'], { a: 3, b: 0, c: 1 }, 2)).toBe(0.5);
  });

  it('returns 0 for an empty gold set', () => {
    expect(recallAtK(['a'], [], 1)).toBe(0);
  });

  it('refuses a k that is not a positive integer', () => {
    expect(() => recallAtK(['a'], ['a'], 0)).toThrow(RangeError);
    expect(() => recallAtK(['a'], ['a'], 1.5)).toThrow(RangeError);
  });
});

describe('mrr (reciprocal rank of one query)', () => {
  it('is 1/rank of the first relevant id', () => {
    expect(mrr(['b', 'a', 'c'], ['a', 'c'])).toBe(0.5);
    expect(mrr(['a'], ['a'])).toBe(1);
    expect(mrr(['b', 'c', 'd'], ['d'])).toBeCloseTo(1 / 3, 12);
  });

  it('is 0 when nothing relevant is retrieved or it falls outside k', () => {
    expect(mrr(['b', 'c'], ['a'])).toBe(0);
    expect(mrr(['b', 'c', 'a'], ['a'], 2)).toBe(0);
  });

  it('uses distinct ranks', () => {
    expect(mrr(['b', 'b', 'a'], ['a'])).toBe(0.5);
  });

  it('ignores zero-grade documents', () => {
    expect(mrr(['b', 'a'], { b: 0, a: 2 })).toBe(0.5);
  });
});

describe('ndcgAtK', () => {
  it('matches a worked binary example', () => {
    // Ranked [a, b, c], relevant {a, c}, k 3.
    // DCG = 1/log2(2) + 0 + 1/log2(4) = 1 + 0.5 = 1.5
    // IDCG = 1/log2(2) + 1/log2(3) = 1 + 0.6309297535714575
    const expected = 1.5 / (1 + 1 / Math.log2(3));
    expect(ndcgAtK(['a', 'b', 'c'], ['a', 'c'], 3)).toBeCloseTo(expected, 12);
    expect(ndcgAtK(['a', 'b', 'c'], ['a', 'c'], 3)).toBeCloseTo(0.9197207891481876, 12);
  });

  it('matches a worked graded example with linear gain', () => {
    // Ranked [a, b, c], grades a=1, b=3, c=2, k 3.
    // DCG = 1/1 + 3/log2(3) + 2/2 = 2 + 1.8927892607143724 = 3.8927892607143724
    // Ideal [b, c, a]: IDCG = 3/1 + 2/log2(3) + 1/2 = 3.5 + 1.2618595071429148 = 4.761859507142915
    expect(ndcgAtK(['a', 'b', 'c'], { a: 1, b: 3, c: 2 }, 3)).toBeCloseTo(3.8927892607143724 / 4.761859507142915, 12);
  });

  it('is 1 for a perfect ranking and 0 for no relevant hit', () => {
    expect(ndcgAtK(['b', 'c', 'a'], { a: 1, b: 3, c: 2 }, 3)).toBe(1);
    expect(ndcgAtK(['x', 'y'], ['a'], 2)).toBe(0);
  });

  it('cuts the ideal ranking at k too', () => {
    // Three relevant, k 1, the first hit relevant: DCG = IDCG = 1.
    expect(ndcgAtK(['a', 'x'], ['a', 'b', 'c'], 1)).toBe(1);
  });

  it('refuses negative or non-finite grades', () => {
    expect(() => ndcgAtK(['a'], { a: -1 }, 1)).toThrow(RangeError);
    expect(() => ndcgAtK(['a'], { a: Number.NaN }, 1)).toThrow(RangeError);
  });
});

describe('edge cases', () => {
  it('an empty gold set scores 0 on every metric, never NaN', () => {
    for (const gold of [[], {}, { a: 0 }] as Relevance[]) {
      expect(recallAtK(['a'], gold, 3)).toBe(0);
      expect(mrr(['a'], gold)).toBe(0);
      expect(ndcgAtK(['a'], gold, 3)).toBe(0);
    }
  });

  it('k larger than the result list scores what was returned', () => {
    expect(recallAtK(['a'], ['a', 'b'], 100)).toBe(0.5);
    expect(mrr([], ['a'], 100)).toBe(0);
    // DCG 1 (a at rank 1); IDCG over both relevant ids: 1 + 1/log2(3).
    expect(ndcgAtK(['a'], ['a', 'b'], 100)).toBeCloseTo(1 / (1 + 1 / Math.log2(3)), 12);
  });

  it('duplicate ids in the gold list count once', () => {
    expect(recallAtK(['a'], ['a', 'a'], 1)).toBe(1);
    expect(ndcgAtK(['a'], ['a', 'a'], 2)).toBe(1);
  });

  it('a perfect ranking padded with duplicates still scores 1', () => {
    expect(ndcgAtK(['a', 'a', 'b'], ['a', 'b'], 2)).toBe(1);
    expect(recallAtK(['a', 'a', 'b'], ['a', 'b'], 2)).toBe(1);
  });
});
