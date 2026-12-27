import { EmbedError } from '../types';

/**
 * Guard every provider's output before it leaves the provider. A wrong count would
 * misalign vectors with their chunks; a wrong width would corrupt the space; a
 * non-finite value poisons cosine search. All three fail loudly here, naming the
 * provider, instead of dying later as a database type error.
 *
 * The messages keep the "N-dim vectors", "vector count" and "non-finite" wording that classifyFailure keys on.
 */
export function assertVectors(
  vectors: unknown,
  expectedCount: number,
  expectedWidth: number,
  providerId: string,
  httpStatus: number | null = null
): number[][] {
  const fail = (message: string): never => {
    throw new EmbedError(message, { httpStatus, retries: 0, truncation: false });
  };
  if (!Array.isArray(vectors)) return fail(`${providerId}: response carried no vectors array`);
  if (vectors.length !== expectedCount) {
    return fail(
      `${providerId}: vector count mismatch: expected ${expectedCount} vectors but got ${vectors.length}; ` +
        `it would misalign vectors with their chunks`
    );
  }
  for (let i = 0; i < vectors.length; i++) {
    const vec: unknown = vectors[i];
    if (!Array.isArray(vec)) return fail(`${providerId}: vector ${i} is not an array`);
    if (vec.length !== expectedWidth) {
      return fail(
        `${providerId}: expected ${expectedWidth}-dim vectors but got ${vec.length}. ` +
          `The model's dimensions and the provider's answer disagree; refusing to return a corrupt space.`
      );
    }
    for (let j = 0; j < vec.length; j++) {
      if (typeof vec[j] !== 'number' || !Number.isFinite(vec[j])) {
        return fail(`${providerId}: vector ${i} has a non-finite value at position ${j}`);
      }
    }
  }
  return vectors as number[][];
}
