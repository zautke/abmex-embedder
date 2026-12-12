import { expect, it } from 'vitest';
import * as evalEntry from './eval/index';
import * as core from './index';
import * as postgres from './postgres/index';
import * as providers from './providers/index';

it('exports the public core API', () => {
  for (const name of ['embed', 'estimate', 'createSpace', 'contentHash', 'chunkText', 'countTokens', 'classifyFailure', 'vectorStats', 'withRetry', 'memorySink', 'createQueryCache', 'embedQuery', 'EmbedError', 'chunkKeyId']) {
    expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
  }
});

// Pinned so an internal helper cannot leak into the public surface unnoticed. A new
// public export is added here on purpose. The providers barrel is owned and pinned
// separately; it is re-exported whole.
it('exports exactly the public surface from each entry point', () => {
  const own = Object.keys(core).filter((k) => !(k in providers)).sort();
  expect(own).toEqual([
    'CHUNK_STRATEGIES', 'DEFAULT_MAX_TOKENS', 'DEFAULT_OVERLAP', 'ENCODING', 'EmbedError', 'canonicalJson', 'chunkKeyId',
    'chunkText', 'classifyFailure', 'contentHash', 'countTokens', 'createQueryCache', 'createSpace', 'edgeAlignmentAvailable',
    'embed', 'embedQuery', 'estimate', 'isRetryable', 'memorySink', 'priceFor', 'resolveChunkOptions', 'resolveRetryOptions',
    'retryDelay', 'vectorStats', 'withRetry',
  ]);
  for (const k of Object.keys(providers)) expect(core, k).toHaveProperty(k);
  expect(Object.keys(postgres).sort()).toEqual(['createIndexSql', 'createTableSql', 'postgresSink']);
  expect(Object.keys(evalEntry).sort()).toEqual(['gradesOf', 'leakageCheck', 'mrr', 'ndcgAtK', 'pairedRandomizationTest', 'recallAtK', 'runEval']);
});

it('does not export test helpers or pipeline internals', () => {
  for (const name of ['fakeModel', 'fakeVector', 'prepareChunks', 'unstoredGroups', 'spaceFor', 'checkFromIndex', 'quoteIdent', 'quoteTable', 'resolveTable', 'keyType']) {
    expect(core, name).not.toHaveProperty(name);
    expect(postgres, name).not.toHaveProperty(name);
  }
});
