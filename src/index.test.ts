import { expect, it } from 'vitest';
import * as core from './index';

it('exports the public core API', () => {
  for (const name of ['embed', 'estimate', 'createSpace', 'contentHash', 'chunkText', 'countTokens', 'classifyFailure', 'vectorStats', 'withRetry', 'memorySink', 'createQueryCache', 'embedQuery', 'EmbedError', 'chunkKeyId']) {
    expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
  }
});
