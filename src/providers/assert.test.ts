import { describe, expect, it } from 'vitest';
import { EmbedError } from '../types';
import { classifyFailure } from '../failureClass';
import { assertVectors } from './assert';

describe('assertVectors', () => {
  it('returns the vectors when count, width and values are right', () => {
    const v = [[1, 2], [3, 4]];
    expect(assertVectors(v, 2, 2, 'p')).toBe(v);
  });

  it('accepts an empty batch', () => {
    expect(assertVectors([], 0, 8, 'p')).toEqual([]);
  });

  it('rejects a wrong count, naming both numbers', () => {
    const err = catchErr(() => assertVectors([[1, 2]], 2, 2, 'ollama'));
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/ollama: vector count mismatch: expected 2 vectors but got 1/);
    expect(err.info).toEqual({ httpStatus: null, retries: 0, truncation: false });
  });

  it('rejects a wrong width with the "-dim vectors" wording the failure classifier keys on', () => {
    const err = catchErr(() => assertVectors([[1, 2], [1, 2, 3]], 2, 2, 'openai'));
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/openai: expected 2-dim vectors but got 3/);
  });

  it('rejects NaN and Infinity', () => {
    expect(catchErr(() => assertVectors([[1, Number.NaN]], 1, 2, 'p')).message).toMatch(/non-finite/);
    expect(catchErr(() => assertVectors([[Number.POSITIVE_INFINITY, 1]], 1, 2, 'p')).message).toMatch(/non-finite/);
  });

  it('rejects a response that is not an array of arrays', () => {
    expect(catchErr(() => assertVectors(undefined, 1, 2, 'p'))).toBeInstanceOf(EmbedError);
    expect(catchErr(() => assertVectors(['ab'], 1, 2, 'p'))).toBeInstanceOf(EmbedError);
  });

  it('a wrong count or width classifies as width and a NaN as non_finite, so the pipeline never retries either', () => {
    for (const run of [() => assertVectors([[1]], 2, 1, 'p'), () => assertVectors([[1]], 1, 2, 'p')]) {
      expect(classifyFailure(catchErr(run))).toBe('width');
    }
    expect(classifyFailure(catchErr(() => assertVectors([[Number.NaN]], 1, 1, 'p')))).toBe('non_finite');
  });

  it('carries the http status when the caller has one', () => {
    expect(catchErr(() => assertVectors([], 1, 2, 'p', 200)).info.httpStatus).toBe(200);
  });
});

function catchErr(fn: () => unknown): EmbedError {
  try {
    fn();
  } catch (e) {
    return e as EmbedError;
  }
  throw new Error('expected a throw');
}
