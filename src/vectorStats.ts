import type { VectorStats } from './types';

/**
 * Per-batch vector sanity: L2 norms over finite vectors, plus counts of vectors with
 * any NaN/Infinity and of all-zero vectors. Norm fields are 0 when no vector is finite.
 */
export function vectorStats(vectors: readonly (readonly number[])[]): VectorStats {
  let nonFinite = 0;
  let zeroVectors = 0;
  let min = Infinity;
  let max = 0;
  let sum = 0;
  let finiteCount = 0;
  for (const v of vectors) {
    let sumSq = 0;
    let finite = true;
    for (const x of v) {
      if (!Number.isFinite(x)) finite = false;
      else sumSq += x * x;
    }
    if (!finite) {
      nonFinite++;
      continue;
    }
    if (sumSq === 0) zeroVectors++;
    const norm = Math.sqrt(sumSq);
    min = Math.min(min, norm);
    max = Math.max(max, norm);
    sum += norm;
    finiteCount++;
  }
  return {
    count: vectors.length,
    minNorm: finiteCount ? min : 0,
    maxNorm: max,
    meanNorm: finiteCount ? sum / finiteCount : 0,
    nonFinite,
    zeroVectors,
  };
}
