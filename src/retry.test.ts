import { describe, expect, it, vi } from 'vitest';
import { resolveRetryOptions, retryDelay, withRetry, type RetryInfo } from './retry';
import { EmbedError } from './types';

const ee = (httpStatus: number | null, extra: Partial<EmbedError['info']> = {}) =>
  new EmbedError(`HTTP ${httpStatus}`, { httpStatus, retries: 0, truncation: false, ...extra });

/** fn that throws the given errors in order, then returns 'ok'. */
function scripted(errors: unknown[]) {
  const fn = vi.fn(async (_attempt: number) => {
    const e = errors.shift();
    if (e !== undefined) throw e;
    return 'ok';
  });
  return fn;
}

describe('withRetry', () => {
  it('retries transient failures until success and reports each retry', async () => {
    const seen: RetryInfo[] = [];
    const fn = scripted([ee(503), ee(429), new TypeError('fetch failed'), new Error('timed out')]);
    await expect(withRetry(fn, { baseMs: 1 }, { onRetry: (i) => seen.push(i) })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(5);
    expect(seen.map((s) => [s.attempt, s.failure])).toEqual([[1, 'server'], [2, 'rate_limit'], [3, 'network'], [4, 'timeout']]);
  });

  it.each([
    ['truncation', ee(400, { truncation: true })],
    ['client', ee(400)],
    ['width', new Error('expected 4-dim vectors but got 3')],
    ['non_finite', new Error('ollama: vector 0 has a non-finite value at position 2')],
    ['aborted', new DOMException('x', 'AbortError')],
    ['unknown', new Error('boom')],
  ])('never retries %s', async (_, err) => {
    const fn = scripted([err]);
    await expect(withRetry(fn, { baseMs: 1 })).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up after `attempts` and rethrows the last error', async () => {
    const last = ee(500);
    const fn = scripted([ee(500), ee(500), last]);
    await expect(withRetry(fn, { attempts: 3, baseMs: 1 })).rejects.toBe(last);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('honours Retry-After over the computed delay', async () => {
    vi.useFakeTimers();
    try {
      const fn = scripted([ee(429, { retryAfterSeconds: 2 })]);
      const delays: number[] = [];
      const p = withRetry(fn, { baseMs: 1, maxMs: 10_000 }, { onRetry: (i) => delays.push(i.delayMs) });
      await vi.advanceTimersByTimeAsync(1999);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toBe('ok');
      expect(delays).toEqual([2000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting and rejects when the signal aborts during backoff', async () => {
    const ac = new AbortController();
    const fn = scripted([ee(503), ee(503)]);
    const p = withRetry(fn, { baseMs: 10_000, maxMs: 10_000 }, { signal: ac.signal, random: () => 0.99 });
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not call fn when the signal is already aborted', async () => {
    const fn = scripted([]);
    await expect(withRetry(fn, {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects invalid options', async () => {
    await expect(withRetry(scripted([]), { attempts: 0 })).rejects.toThrow(/attempts/);
  });
});

describe('retryDelay', () => {
  const o = resolveRetryOptions({ baseMs: 100, maxMs: 1000 });
  it('is full jitter over an exponentially growing, capped window', () => {
    expect(retryDelay(new Error(), 1, o, () => 0.999)).toBe(99);
    expect(retryDelay(new Error(), 3, o, () => 0.999)).toBe(399);
    expect(retryDelay(new Error(), 10, o, () => 0.999)).toBe(999);
    expect(retryDelay(new Error(), 3, o, () => 0)).toBe(0);
  });
  it('clamps Retry-After to maxMs, including absurd values', () => {
    const ra = (s: number) => ee(429, { retryAfterSeconds: s });
    expect(retryDelay(ra(0.5), 1, o)).toBe(500);
    expect(retryDelay(ra(86_400), 1, o)).toBe(1000);
    expect(retryDelay(ra(1e12), 1, o)).toBe(1000); // past setTimeout's range: would fire at once
    expect(retryDelay(ra(Infinity), 1, o)).toBe(1000);
    // Invalid values fall back to jitter.
    expect(retryDelay(ra(-5), 1, o, () => 0.5)).toBe(50);
    expect(retryDelay(ra(Number.NaN), 1, o, () => 0.5)).toBe(50);
  });
  it('keeps jitter inside [0, window) for huge attempt numbers', () => {
    expect(retryDelay(new Error(), 5000, o, () => 0.999)).toBe(999);
  });
  it('refuses a maxMs setTimeout cannot hold', () => {
    expect(() => resolveRetryOptions({ maxMs: 2 ** 31 })).toThrow(/maxMs/);
    expect(() => resolveRetryOptions({ maxMs: Infinity })).toThrow(/maxMs/);
  });
  it('defaults to 5 attempts, 500 ms, 30 s', () => expect(resolveRetryOptions()).toEqual({ attempts: 5, baseMs: 500, maxMs: 30_000 }));
});
