import { describe, expect, it, vi } from 'vitest';
import { EmbedError } from '../types';
import { fromAiSdk, type AiSdkEmbeddingModel } from './fromAiSdk';

const vec = (n: number) => Array.from({ length: n }, () => 0.25);

function fake(over: Partial<AiSdkEmbeddingModel> & { doEmbed?: AiSdkEmbeddingModel['doEmbed'] } = {}) {
  const doEmbed = vi.fn(
    over.doEmbed ?? (async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => vec(4)), usage: { tokens: 11 }, response: { body: { model: 'real-model' } } }))
  );
  const model = { specificationVersion: 'v4', provider: 'fake.embedding', modelId: 'fake-1', maxEmbeddingsPerCall: 8, ...over, doEmbed } as AiSdkEmbeddingModel;
  const args = (i: number) => doEmbed.mock.calls[i]![0] as { values: string[]; dimensions?: number; abortSignal?: AbortSignal };
  return { model, doEmbed, args };
}

describe('fromAiSdk', () => {
  it('maps identity and defaults maxBatch from maxEmbeddingsPerCall', () => {
    const m = fromAiSdk(fake().model, { dimensions: 4 });
    expect(m).toMatchObject({ provider: 'fake.embedding', modelId: 'fake-1', dimensions: 4, maxBatch: 8 });
  });

  it('falls back to 96 for Infinity, undefined or a promise, and honours an explicit maxBatch', () => {
    for (const limit of [Infinity, undefined, Promise.resolve(10)]) {
      expect(fromAiSdk(fake({ maxEmbeddingsPerCall: limit }).model, { dimensions: 4 }).maxBatch).toBe(96);
    }
    expect(fromAiSdk(fake().model, { dimensions: 4, maxBatch: 3 }).maxBatch).toBe(3);
  });

  it('requires a declared width', () => {
    expect(() => fromAiSdk(fake().model, { dimensions: 0 })).toThrow(/positive integer/);
    expect(() => fromAiSdk(fake().model, {} as never)).toThrow(/pass options.dimensions/);
  });

  it('applies prefixes by kind and passes the abort signal', async () => {
    const { model, args } = fake();
    const m = fromAiSdk(model, { dimensions: 4, prefixes: { document: 'd: ', query: 'q: ' }, maxInputTokens: 512 });
    expect(m.maxInputTokens).toBe(512);
    const ac = new AbortController();
    await m.embed(['a'], { signal: ac.signal });
    await m.embed(['a'], { kind: 'query' });
    expect(args(0).values).toEqual(['d: a']);
    // The model gets a signal that carries the caller's abort and the deadline.
    expect(args(0).abortSignal?.aborted).toBe(false);
    ac.abort();
    expect(args(0).abortSignal?.aborted).toBe(true);
    expect(args(1).values).toEqual(['q: a']);
    expect(args(1).abortSignal?.aborted).toBe(false);
  });

  it('returns vectors, tokens and the response model when the body names one', async () => {
    const r = await fromAiSdk(fake().model, { dimensions: 4 }).embed(['a', 'b']);
    expect(r.vectors).toHaveLength(2);
    expect(r).toMatchObject({ tokens: 11, responseModel: 'real-model', httpStatus: null, retries: 0 });
  });

  it('sends dimensions to doEmbed only when requestDimensions is set', async () => {
    const a = fake();
    await fromAiSdk(a.model, { dimensions: 4 }).embed(['x']);
    expect('dimensions' in a.args(0)).toBe(false);
    const b = fake();
    await fromAiSdk(b.model, { dimensions: 4, requestDimensions: true }).embed(['x']);
    expect(b.args(0).dimensions).toBe(4);
  });

  it('fails on a width mismatch (negative test: width)', async () => {
    const err = await fromAiSdk(fake().model, { dimensions: 8 }).embed(['a']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/expected 8-dim vectors but got 4/);
  });

  it('fails on a count mismatch and on NaN', async () => {
    const short = fake({ doEmbed: async () => ({ embeddings: [vec(4)] }) });
    await expect(fromAiSdk(short.model, { dimensions: 4 }).embed(['a', 'b'])).rejects.toThrow(/expected 2 vectors but got 1/);
    const nan = fake({ doEmbed: async () => ({ embeddings: [[1, NaN, 1, 1]] }) });
    await expect(fromAiSdk(nan.model, { dimensions: 4 }).embed(['a'])).rejects.toThrow(/non-finite/);
  });

  it('checks a promised maxEmbeddingsPerCall at call time', async () => {
    const { model, doEmbed } = fake({ maxEmbeddingsPerCall: Promise.resolve(2) });
    const err = await fromAiSdk(model, { dimensions: 4 }).embed(['a', 'b', 'c']).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/exceed the model's maxEmbeddingsPerCall of 2/);
    expect(doEmbed).not.toHaveBeenCalled();
  });

  it('wraps an APICallError-shaped failure with status, Retry-After and truncation', async () => {
    const rate = fake({ doEmbed: async () => { throw Object.assign(new Error('Too many requests'), { statusCode: 429, responseHeaders: { 'retry-after': '9' } }); } });
    const e1 = await fromAiSdk(rate.model, { dimensions: 4 }).embed(['a']).catch((e) => e);
    expect(e1).toBeInstanceOf(EmbedError);
    expect(e1.info).toMatchObject({ httpStatus: 429, retryAfterSeconds: 9, truncation: false });

    const long = fake({ doEmbed: async () => { throw Object.assign(new Error("maximum context length is 8192 tokens"), { statusCode: 400 }); } });
    expect((await fromAiSdk(long.model, { dimensions: 4 }).embed(['a']).catch((e) => e)).info.truncation).toBe(true);

    const net = fake({ doEmbed: async () => { throw new Error('socket hang up'); } });
    expect((await fromAiSdk(net.model, { dimensions: 4 }).embed(['a']).catch((e) => e)).info.httpStatus).toBeNull();
  });

  it('rethrows an abort untouched (negative test: aborted run)', async () => {
    const ac = new AbortController();
    const slow = fake({ doEmbed: ({ abortSignal }) => new Promise((_, rej) => abortSignal?.addEventListener('abort', () => rej(abortSignal.reason))) });
    const p = fromAiSdk(slow.model, { dimensions: 4 }).embed(['a'], { signal: ac.signal });
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });

    const pre = new AbortController();
    pre.abort();
    const f = fake();
    await expect(fromAiSdk(f.model, { dimensions: 4 }).embed(['a'], { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.doEmbed).not.toHaveBeenCalled();
  });

  it('returns an empty result for no texts', async () => {
    const f = fake();
    expect((await fromAiSdk(f.model, { dimensions: 4 }).embed([])).vectors).toEqual([]);
    expect(f.doEmbed).not.toHaveBeenCalled();
  });

  it('refuses a batch above maxBatch', async () => {
    await expect(fromAiSdk(fake().model, { dimensions: 4, maxBatch: 1 }).embed(['a', 'b'])).rejects.toBeInstanceOf(EmbedError);
  });
});
