import { expect, it } from 'vitest';
import { vectorStats } from './vectorStats';

it('reports norms, non-finite and zero vectors', () => {
  expect(vectorStats([[3, 4], [0, 0], [1, NaN], [Infinity, 0], [0, 1]])).toEqual({
    count: 5, minNorm: 0, maxNorm: 5, meanNorm: 2, nonFinite: 2, zeroVectors: 1,
  });
});

it('is all zeros for an empty or all-non-finite batch', () => {
  const zero = { minNorm: 0, maxNorm: 0, meanNorm: 0, zeroVectors: 0 };
  expect(vectorStats([])).toEqual({ count: 0, nonFinite: 0, ...zero });
  expect(vectorStats([[NaN]])).toEqual({ count: 1, nonFinite: 1, ...zero });
});
