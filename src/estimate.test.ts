import { describe, expect, it } from 'vitest';
import { countTokens } from './chunker';
import { estimate, priceFor } from './estimate';
import { embed } from './pipeline';
import { memorySink } from './sinks/memory';
import { fakeModel } from './testing/fakeModel';

const items = [{ id: 'a', text: 'hello world' }, { id: 'b', text: 'word '.repeat(1000) }, { id: 'c', text: '  ' }];

describe('estimate', () => {
  it('counts items, chunks and tokens and prices them without calling the model', async () => {
    const model = fakeModel({ provider: 'openai', modelId: 'text-embedding-3-small' });
    const r = await estimate({
      source: items, model,
      prices: { 'openai/text-embedding-3-small': { perMillionTokens: 0.02, currency: 'USD' } },
      destination: { kind: 'external', host: 'api.openai.com', label: 'OpenAI' },
    });
    expect(model.calls).toHaveLength(0);
    expect(r.items).toBe(3);
    expect(r.chunks).toBe(4); // 1 + 3 + 0
    expect(r.toEmbed).toBe(4);
    expect(r.tokens).toBeGreaterThan(countTokens('word '.repeat(1000)));
    expect(r.cost).toBeCloseTo((r.tokens / 1e6) * 0.02, 12);
    expect(r.currency).toBe('USD');
    expect(r.destination?.kind).toBe('external');
  });

  it('cost is null when no price is known', async () => {
    const r = await estimate({ source: items, model: fakeModel() });
    expect([r.cost, r.currency, r.destination]).toEqual([null, null, null]);
  });

  it('excludes chunks the sink already stores, and matches what embed() then sends', async () => {
    const model = fakeModel();
    const sink = memorySink();
    await embed({ source: items.slice(0, 1), model, sink });
    const r = await estimate({ source: items, model, sink });
    expect(r.chunks).toBe(4);
    expect(r.toEmbed).toBe(3);
    const run = await embed({ source: items, model, sink });
    expect(run.embedded).toBe(r.toEmbed);
    expect(run.tokens).toBe(r.tokens);
  });

  it('counts context-header tokens and requires contextId', async () => {
    const context = () => 'Title: something long here\n\n';
    const plain = await estimate({ source: items, model: fakeModel() });
    const withCtx = await estimate({ source: items, model: fakeModel(), context, contextId: 'title-v1' });
    expect(withCtx.tokens).toBeGreaterThan(plain.tokens);
    expect(withCtx.space.fingerprint).not.toBe(plain.space.fingerprint);
    await expect(estimate({ source: items, model: fakeModel(), context })).rejects.toThrow(/contextId/);
  });

  it('counts the model\'s document prefix in tokens, once per chunk', async () => {
    const prefixes = { document: 'search_document: ', query: 'search_query: ' };
    const plain = await estimate({ source: items, model: fakeModel() });
    const prefixed = await estimate({ source: items, model: fakeModel({ prefixes }) });
    expect(prefixed.chunks).toBe(plain.chunks);
    expect(prefixed.tokens).toBeGreaterThanOrEqual(plain.tokens + plain.chunks);
  });

  it('priceFor prefers provider/model, then bare model', () => {
    const prices = { m: { perMillionTokens: 1, currency: 'USD' }, 'p/m': { perMillionTokens: 2, currency: 'EUR' } };
    expect(priceFor(prices, 'p', 'm')?.perMillionTokens).toBe(2);
    expect(priceFor(prices, 'q', 'm')?.perMillionTokens).toBe(1);
    expect(priceFor(prices, 'q', 'z')).toBeNull();
  });

  it('never mutates the sink: no truncate, write or delete', async () => {
    const inner = memorySink();
    const refuse = async () => { throw new Error('estimate must not mutate the sink'); };
    const sink = { ...inner, truncate: refuse, write: refuse, delete: refuse };
    const r = await estimate({ source: [{ id: 'a', text: 'hello there' }], model: fakeModel(), sink });
    expect(r.toEmbed).toBe(1);
  });
});
