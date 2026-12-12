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
    for (const c of ['truncation', 'width', 'client', 'aborted', 'unknown'] as const) expect(isRetryable(c)).toBe(false);
  });
});
