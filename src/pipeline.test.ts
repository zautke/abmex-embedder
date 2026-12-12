import { describe, expect, it } from 'vitest';
import { embed } from './pipeline';
import { memorySink } from './sinks/memory';
import { fakeModel, fakeVector } from './testing/fakeModel';
import { EmbedError, type EmbedEvent, type SourceItem, type VectorSink } from './types';

const items = (n: number, text = (i: number) => `item number ${i}`): SourceItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: `i${i}`, text: text(i) }));
const http = (status: number, extra: Partial<EmbedError['info']> = {}) =>
  new EmbedError(`HTTP ${status}`, { httpStatus: status, retries: 0, truncation: false, ...extra });
const fast = { baseMs: 1, maxMs: 2 };

describe('embed', () => {
  it('embeds every chunk, writes raw text and emits events in order', async () => {
    const model = fakeModel({ maxBatch: 2 });
    const sink = memorySink();
    const events: EmbedEvent[] = [];
    const r = await embed({ source: items(5), model, sink, onEvent: (e) => events.push(e), spaceLabel: 'L' });
    expect(r).toMatchObject({ items: 5, chunks: 5, embedded: 5, inserted: 5, conflicts: 0, skipped: 0, failedBatches: 0, aborted: false });
    expect(r.space.label).toBe('L');
    expect(model.calls.map((c) => c.texts.length)).toEqual([2, 2, 1]);
    expect(model.calls.every((c) => c.options?.kind === 'document')).toBe(true);
    const rows = sink.rows(r.space);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ itemId: 'i0', chunkIndex: 0, text: 'item number 0', vector: fakeVector('item number 0', 4) });
    expect(events[0]!.type).toBe('start');
    expect(events.at(-1)).toEqual({ type: 'done', report: r });
    const ok = events.find((e) => e.type === 'batch.ok');
    expect(ok).toMatchObject({ batch: 1, chunks: 2, attempts: 1, stats: { count: 2, nonFinite: 0 } });
    expect(events.filter((e) => e.type === 'persist.ok')).toHaveLength(3);
    expect(events.filter((e) => e.type === 'progress').at(-1)).toMatchObject({ items: 5, chunks: 5, embedded: 5 });
  });

  it('accepts an async iterable and reads it lazily', async () => {
    let produced = 0;
    async function* source() {
      for (let i = 0; i < 50; i++) {
        produced++;
        yield { id: `a${i}`, text: `async ${i}` };
      }
    }
    const model = fakeModel({ maxBatch: 5 });
    const seenAtFirstCall: number[] = [];
    const wrapped = { ...model, embed: (t: string[], o?: Parameters<typeof model.embed>[1]) => (seenAtFirstCall.push(produced), model.embed(t, o)) };
    const r = await embed({ source: source(), model: wrapped, sink: memorySink() });
    expect(r.embedded).toBe(50);
    expect(seenAtFirstCall[0]).toBeLessThan(50);
  });

  it('a re-run skips stored chunks; a changed text replaces its row', async () => {
    const model = fakeModel();
    const sink = memorySink();
    await embed({ source: items(3), model, sink });
    const again = await embed({ source: items(3, (i) => (i === 1 ? 'edited' : `item number ${i}`)), model, sink });
    expect(again).toMatchObject({ chunks: 3, skipped: 2, embedded: 1, inserted: 1, conflicts: 0 });
    expect(model.calls.at(-1)!.texts).toEqual(['edited']);
    expect(sink.rows(again.space).find((r) => r.itemId === 'i1')!.text).toBe('edited');
  });

  describe('stale tail rows when an item shrinks', () => {
    const chunk = { maxTokens: 4, overlap: 0 };
    const words = (n: number, w = 'word') => Array.from({ length: n }, () => w).join(' ');
    const ids = (rows: { itemId: string; chunkIndex: number }[]) => rows.map((r) => `${r.itemId}#${r.chunkIndex}`);

    it('removes the old tail (5 chunks -> 2), keeping other items and other spaces', async () => {
      const sink = memorySink();
      const model = fakeModel();
      const other = fakeModel({ modelId: 'other' });
      const first = await embed({ source: [{ id: 'a', text: words(20) }, { id: 'b', text: words(20) }], model, sink, chunk });
      const otherRun = await embed({ source: [{ id: 'a', text: words(20) }], model: other, sink, chunk });
      expect(first.chunks).toBe(10);
      const events: EmbedEvent[] = [];
      const second = await embed({ source: [{ id: 'a', text: words(8, 'edit') }], model, sink, chunk, onEvent: (e) => events.push(e) });
      expect(second.chunks).toBe(2);
      expect(first.removed).toBe(0);
      expect(second.removed).toBe(3);
      expect(events.filter((e) => e.type === 'truncate.ok')).toEqual([{ type: 'truncate.ok', itemId: 'a', fromChunkIndex: 2, removed: 3 }]);
      expect(ids(sink.rows(second.space))).toEqual(['a#0', 'a#1', 'b#0', 'b#1', 'b#2', 'b#3', 'b#4']);
      expect(sink.rows(second.space).filter((r) => r.itemId === 'a').every((r) => r.text.trim().startsWith('edit'))).toBe(true);
      expect(sink.rows(otherRun.space)).toHaveLength(5);
    });

    it('an item that becomes empty loses all its rows', async () => {
      const sink = memorySink();
      const model = fakeModel();
      await embed({ source: [{ id: 'a', text: words(12) }], model, sink, chunk });
      const r = await embed({ source: [{ id: 'a', text: '   ' }], model, sink, chunk });
      expect(sink.rows(r.space)).toEqual([]);
    });

    it('negative: a failed re-embed leaves the old leading rows, never no rows', async () => {
      const sink = memorySink();
      await embed({ source: [{ id: 'a', text: words(20) }], model: fakeModel(), sink, chunk });
      const failing = fakeModel({ script: [http(400)] });
      const r = await embed({ source: [{ id: 'a', text: words(8, 'edit') }], model: failing, sink, chunk, retry: fast });
      expect(r.failedBatches).toBe(1);
      const rows = sink.rows(r.space);
      expect(ids(rows)).toEqual(['a#0', 'a#1']);
      expect(rows.every((x) => x.text.trim().startsWith('word'))).toBe(true);
    });

    it('calls truncate once per item with its new chunk count, before embedding it', async () => {
      const inner = memorySink();
      const log: string[] = [];
      const sink: VectorSink = {
        ...inner,
        truncate: async (s, id, from) => (log.push(`truncate ${id} ${from}`), inner.truncate(s, id, from)),
      };
      const model = fakeModel();
      const spy = { ...model, embed: (t: string[], o?: Parameters<typeof model.embed>[1]) => (log.push(`embed ${t.length}`), model.embed(t, o)) };
      await embed({ source: [{ id: 'x', text: words(8) }, { id: 'y', text: '' }], model: spy, sink, chunk });
      expect(log).toEqual(['truncate x 2', 'truncate y 0', 'embed 2']);
    });

    it('negative: a truncate failure rejects the run', async () => {
      const sink: VectorSink = { ...memorySink(), truncate: async () => { throw new Error('db down'); } };
      await expect(embed({ source: items(2), model: fakeModel(), sink })).rejects.toThrow('db down');
    });

    it('an aborted run truncates nothing', async () => {
      const inner = memorySink();
      let truncates = 0;
      const sink: VectorSink = { ...inner, truncate: async (...a) => (truncates++, inner.truncate(...a)) };
      await embed({ source: items(3), model: fakeModel(), sink, signal: AbortSignal.abort() });
      expect(truncates).toBe(0);
    });
  });

  it('splits long items into chunks with their own keys', async () => {
    const sink = memorySink();
    const r = await embed({ source: [{ id: 'long', text: 'word '.repeat(1200) }], model: fakeModel(), sink, chunk: { maxTokens: 256, overlap: 32 } });
    expect(r.chunks).toBeGreaterThan(4);
    expect(sink.rows(r.space).map((x) => x.chunkIndex)).toEqual([...Array(r.chunks).keys()]);
    expect(r.space.chunk).toEqual({ strategy: 'tokens', maxTokens: 256, overlap: 32 });
  });

  it('context header is embedded and hashed, stored text stays raw', async () => {
    const model = fakeModel();
    const sink = memorySink();
    const r = await embed({ source: items(1), model, sink, context: (item) => `[${item.id}] `, contextId: 'id-v1' });
    expect(model.calls[0]!.texts).toEqual(['[i0] item number 0']);
    const [row] = sink.rows(r.space);
    expect(row!.text).toBe('item number 0');
    expect(row!.vector).toEqual(fakeVector('[i0] item number 0', 4));
    expect(r.space.contextId).toBe('id-v1');
  });

  it('negative: context without contextId throws before any embed call', async () => {
    const model = fakeModel();
    await expect(embed({ source: items(1), model, sink: memorySink(), context: () => 'x' })).rejects.toThrow(/contextId is required/);
    await expect(embed({ source: items(1), model, sink: memorySink(), contextId: 'x' })).rejects.toThrow(/without a context/);
    expect(model.calls).toHaveLength(0);
  });

  it('batchSize is capped at model.maxBatch; batchTokens closes batches early', async () => {
    const m1 = fakeModel({ maxBatch: 3 });
    await embed({ source: items(7), model: m1, sink: memorySink(), batchSize: 100 });
    expect(m1.calls.map((c) => c.texts.length)).toEqual([3, 3, 1]);
    const m2 = fakeModel({ maxBatch: 100 });
    await embed({ source: items(6), model: m2, sink: memorySink(), batchTokens: 8 }); // 3 tokens each
    expect(m2.calls.map((c) => c.texts.length)).toEqual([2, 2, 2]);
    const m3 = fakeModel();
    await embed({ source: [{ id: 'big', text: 'word '.repeat(40) }], model: m3, sink: memorySink(), batchTokens: 5 });
    expect(m3.calls).toHaveLength(1); // one chunk over budget still goes alone
  });

  it('retries transient failures and reports attempts', async () => {
    const events: EmbedEvent[] = [];
    const model = fakeModel({ script: [http(503), http(429)] });
    const r = await embed({ source: items(1), model, sink: memorySink(), retry: fast, onEvent: (e) => events.push(e) });
    expect(r.embedded).toBe(1);
    expect(events.filter((e) => e.type === 'batch.retry').map((e) => (e as { failure: string }).failure)).toEqual(['server', 'rate_limit']);
    expect(events.find((e) => e.type === 'batch.ok')).toMatchObject({ attempts: 3 });
  });

  it('negative: a failed batch is counted and reported, and the run continues', async () => {
    const events: EmbedEvent[] = [];
    const model = fakeModel({ maxBatch: 2, script: [http(400)] });
    const sink = memorySink();
    const r = await embed({ source: items(4), model, sink, retry: fast, onEvent: (e) => events.push(e) });
    expect(model.calls).toHaveLength(2); // client errors are never retried
    expect(r).toMatchObject({ failedBatches: 1, failedChunks: 2, embedded: 2, inserted: 2, failures: { client: 1 } });
    expect(events.find((e) => e.type === 'batch.error')).toMatchObject({ batch: 1, chunks: 2, failure: 'client', httpStatus: 400 });
    expect(sink.rows(r.space).map((x) => x.itemId)).toEqual(['i2', 'i3']);
  });

  it('negative: one over-long chunk is isolated by splitting; only it is reported failed', async () => {
    const events: EmbedEvent[] = [];
    const tooLong = () => new EmbedError('input too long', { httpStatus: 400, retries: 0, truncation: true });
    const model = fakeModel({ maxBatch: 8, rejectText: (t) => (t === 'item number 5' ? tooLong() : null) });
    const sink = memorySink();
    const r = await embed({ source: items(8), model, sink, retry: fast, onEvent: (e) => events.push(e) });
    expect(r).toMatchObject({ chunks: 8, embedded: 7, inserted: 7, failedBatches: 1, failedChunks: 1, failures: { truncation: 1 } });
    expect(sink.rows(r.space).map((x) => x.itemId)).toEqual(['i0', 'i1', 'i2', 'i3', 'i4', 'i6', 'i7']);
    const errors = events.filter((e) => e.type === 'batch.error');
    expect(errors).toEqual([{ type: 'batch.error', batch: 1, chunks: 1, failure: 'truncation', message: 'input too long', httpStatus: 400 }]);
    // 8 bad -> 4 ok + 4 bad -> (2 bad -> 1 ok + 1 bad) + 2 ok: 7 calls; item 5 is sent 4 times.
    expect(model.calls.map((c) => c.texts.length)).toEqual([8, 4, 4, 2, 1, 1, 2]);
    // Every split reports under the original batch number, and the ok parts sum to the batch.
    const oks = events.filter((e) => e.type === 'batch.ok');
    expect(oks.every((e) => e.batch === 1)).toBe(true);
    expect(oks.reduce((n, e) => n + (e as { chunks: number }).chunks, 0)).toBe(7);
  });

  it('negative: a single-chunk truncation fails without splitting', async () => {
    const model = fakeModel({ script: [http(400, { truncation: true })] });
    const r = await embed({ source: items(1), model, sink: memorySink(), retry: fast });
    expect(model.calls).toHaveLength(1);
    expect(r).toMatchObject({ failedBatches: 1, failedChunks: 1, failures: { truncation: 1 } });
  });

  it('negative: exhausted retries fail the batch with its class', async () => {
    const model = fakeModel({ script: [http(503), http(503)] });
    const r = await embed({ source: items(1), model, sink: memorySink(), retry: { ...fast, attempts: 2 } });
    expect(r).toMatchObject({ failedBatches: 1, failures: { server: 1 }, embedded: 0 });
  });

  it.each([
    ['width', () => [[1, 2, 3]], 'width'],
    ['count', () => [] as number[][], 'width'],
    ['missing vector', () => [null as unknown as number[]], 'width'],
    ['NaN', () => [[1, NaN, 0, 0]], 'non_finite'],
    ['Infinity', () => [[1, -Infinity, 0, 0]], 'non_finite'],
    ['non-number', () => [[1, '0.5' as unknown as number, 0, 0]], 'non_finite'],
  ])('negative: a %s result fails the batch once, unretried, and writes nothing', async (_, vectors, failure) => {
    const model = fakeModel({ vectors });
    const sink = memorySink();
    const r = await embed({ source: items(1), model, sink, retry: fast });
    expect(model.calls).toHaveLength(1);
    expect(r).toMatchObject({ failedBatches: 1, failures: { [failure]: 1 }, inserted: 0 });
    expect(sink.rows(r.space)).toEqual([]);
  });

  it('negative: a sink write error fails that batch only', async () => {
    const inner = memorySink();
    let calls = 0;
    const sink: VectorSink = { ...inner, write: async (s, rows) => (++calls === 1 ? Promise.reject(new Error('HTTP 503 db')) : inner.write(s, rows)) };
    const r = await embed({ source: items(4), model: fakeModel({ maxBatch: 2 }), sink });
    expect(r).toMatchObject({ failedBatches: 1, failedChunks: 2, inserted: 2 });
  });

  it('runs up to `concurrency` embed calls in parallel', async () => {
    let active = 0;
    let peak = 0;
    const model = fakeModel({ maxBatch: 1 });
    const slow = { ...model, embed: async (t: string[], o?: Parameters<typeof model.embed>[1]) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((res) => setTimeout(res, 5));
      active--;
      return model.embed(t, o);
    } };
    const r = await embed({ source: items(9), model: slow, sink: memorySink(), concurrency: 3 });
    expect(r.embedded).toBe(9);
    expect(peak).toBe(3);
  });

  it('negative: abort stops the run, keeps already-written rows and reports aborted', async () => {
    const ac = new AbortController();
    const model = fakeModel({ maxBatch: 1, delayMs: 5 });
    const sink = memorySink();
    const events: EmbedEvent[] = [];
    const r = await embed({
      source: items(20), model, sink, signal: ac.signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === 'persist.ok' && e.batch === 2) ac.abort();
      },
    });
    expect(r.aborted).toBe(true);
    expect(r.inserted).toBe(2);
    expect(sink.rows(r.space)).toHaveLength(2);
    expect(model.calls.length).toBeLessThan(20);
    expect(r.failedBatches).toBe(0);
    expect(events.at(-1)!.type).toBe('done');
  });

  it('an already-aborted signal embeds nothing', async () => {
    const model = fakeModel();
    const r = await embed({ source: items(3), model, sink: memorySink(), signal: AbortSignal.abort() });
    expect(r.aborted).toBe(true);
    expect(model.calls).toHaveLength(0);
  });

  it('a throwing event listener does not break the run', async () => {
    const r = await embed({ source: items(2), model: fakeModel(), sink: memorySink(), onEvent: () => { throw new Error('ui bug'); } });
    expect(r.inserted).toBe(2);
  });

  it('chunks with literal special tokens embed without throwing', async () => {
    const r = await embed({ source: [{ id: 's', text: 'talk about <|endoftext|> tokens' }], model: fakeModel(), sink: memorySink() });
    expect(r.embedded).toBe(1);
  });

  it.each([[{ concurrency: 0 }], [{ batchSize: 0 }], [{ batchTokens: -1 }]])('negative: rejects %o', async (o) => {
    await expect(embed({ source: items(1), model: fakeModel(), sink: memorySink(), ...o })).rejects.toThrow(/integer >= 1/);
  });
});
