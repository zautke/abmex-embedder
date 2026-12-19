import { describe, expect, it } from 'vitest';
import { classifyFailure, isRetryable } from './failureClass';
import { EmbedError } from './types';

const ee = (httpStatus: number | null, truncation = false, message = 'x') => new EmbedError(message, { httpStatus, retries: 0, truncation });

describe('classifyFailure', () => {
  it.each([
    ['AbortError', new DOMException('aborted', 'AbortError'), 'aborted'],
    ['TimeoutError', new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'timeout'],
    ['truncation flag', ee(400, true), 'truncation'],
    ['429', ee(429), 'rate_limit'],
    ['408', ee(408), 'timeout'],
    ['503', ee(503), 'server'],
    ['400', ee(400), 'client'],
    ['413', ee(413), 'client'],
    ['EmbedError no status, network text', ee(null, false, 'fetch failed'), 'network'],
    ['fetch failed', new TypeError('fetch failed'), 'network'],
    ['cause code', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network'],
    ['ETIMEDOUT code', Object.assign(new Error('connect'), { code: 'ETIMEDOUT' }), 'timeout'],
    ['timeout text', new Error('request timed out'), 'timeout'],
    ['width text', new Error('expected 768-dim vectors but got 1024'), 'width'],
    ['width mismatch', new Error('width mismatch: expected 4, got 3'), 'width'],
    ['pipeline non-finite', new Error('non-finite value in a returned vector'), 'non_finite'],
    ['provider non-finite', ee(200, false, 'ollama: vector 0 has a non-finite value at position 3'), 'non_finite'],
    ['postgres sink non-finite', new RangeError('vector of m1#0 holds a non-finite value'), 'non_finite'],
    ['vector count', new Error('vector count mismatch: sent 2 texts, got 1 vectors'), 'width'],
    ['postgres sink width', new RangeError('width mismatch: vector of m1#0 has width 4, sink expects 3'), 'width'],
    ['too long', new Error('input is too long for this model'), 'truncation'],
    ['HTTP in text', new Error('ollama: HTTP 503 model busy'), 'server'],
    ['bare 512 is not a status', new Error('chunk of 512 tokens failed'), 'unknown'],
    ['string', 'boom', 'unknown'],
    ['undefined', undefined, 'unknown'],
  ])('%s', (_, err, cls) => expect(classifyFailure(err)).toBe(cls));
});

describe('isRetryable', () => {
  it('retries transient classes only', () => {
    for (const c of ['timeout', 'rate_limit', 'server', 'network'] as const) expect(isRetryable(c)).toBe(true);
    for (const c of ['truncation', 'width', 'non_finite', 'client', 'aborted', 'unknown'] as const) expect(isRetryable(c)).toBe(false);
  });
});
