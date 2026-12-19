/**
 * Local cost estimate before any text leaves the machine: chunk the source exactly
 * as embed() would, drop chunks the sink already stores, and price the cl100k tokens
 * of what remains. Nothing is sent to the model.
 */
import { prepareChunks, spaceFor, unstoredGroups } from './pipeline';
import type { EstimateOptions, EstimateReport, PriceTable } from './types';

/** Price for a model: `${provider}/${modelId}` first, then bare `modelId`. */
export function priceFor(prices: PriceTable | undefined, provider: string, modelId: string) {
  return prices?.[`${provider}/${modelId}`] ?? prices?.[modelId] ?? null;
}

export async function estimate(options: EstimateOptions): Promise<EstimateReport> {
  const { model } = options;
  const space = await spaceFor(model, options);
  let items = 0;
  let chunks = 0;
  let toEmbed = 0;
  let tokens = 0;
  const prepared = prepareChunks(options.source, space, options.context, () => {
    items++;
  });
  const counted = (async function* () {
    for await (const c of prepared) {
      chunks++;
      yield c;
    }
  })();
  for await (const group of unstoredGroups(counted, space, options.sink, Math.max(1, model.maxBatch), () => {})) {
    toEmbed += group.length;
    for (const c of group) tokens += c.tokens;
  }
  const price = priceFor(options.prices, model.provider, model.modelId);
  return {
    space, items, chunks, toEmbed, tokens,
    cost: price ? (tokens / 1_000_000) * price.perMillionTokens : null,
    currency: price?.currency ?? null,
    destination: options.destination ?? null,
  };
}
