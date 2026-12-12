import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { chunkKeyId, type EmbeddingSpace, type VectorRow } from '../types';
import { postgresSink, type PostgresSinkConfig } from './sink';

interface Call {
  sql: string;
  params: unknown[];
}

/** A pool that records every query and answers with `respond`. */
function fakePool(respond: (call: Call) => { rows: unknown[]; rowCount?: number } = () => ({ rows: [] })) {
  const calls: Call[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const call = { sql, params };
      calls.push(call);
      const r = respond(call);
      return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
    },
  };
  return { pool: pool as unknown as Pool, calls };
}

const space: EmbeddingSpace = {
  provider: 'fake',
  modelId: 'm',
  dimensions: 3,
  chunk: { strategy: 'tokens', maxTokens: 512, overlap: 64 },
  prefixes: null,
  contextId: null,
  fingerprint: 'f'.repeat(64),
  label: '7d4f2c1e-0000-4000-8000-000000000001',
};

const columns = {
  itemId: 'message_uuid',
  chunkIndex: 'chunk_index',
  contentHash: 'content_hash',
  text: 'chunk_text',
  vector: 'embedding',
  tokens: 'token_count',
  meta: 'meta',
};

function config(pool: Pool, over: Partial<PostgresSinkConfig> = {}): PostgresSinkConfig {
  return {
    pool,
    table: 'embeddings_3',
    columns,
    vectorType: 'halfvec',
    dimensions: 3,
    scope: { column: 'space_id' },
    ...over,
  };
}

const row = (itemId: string, chunkIndex: number, vector = [0.1, 0.2, 0.3], contentHash = 'h'): VectorRow => ({
  itemId,
  chunkIndex,
  contentHash,
  text: `text ${itemId} ${chunkIndex}`,
  vector,
  tokens: 4,
});

describe('postgresSink configuration', () => {
  it('refuses identifiers outside ^[a-z_][a-z0-9_]*$', () => {
    const { pool } = fakePool();
    expect(() => postgresSink(config(pool, { table: 'Embeddings' }))).toThrow(/identifier/);
    expect(() => postgresSink(config(pool, { table: 'a.b.c' }))).toThrow(/identifier/);
    expect(() => postgresSink(config(pool, { columns: { ...columns, text: 'x"; drop table y; --' } }))).toThrow(/identifier/);
    expect(() => postgresSink(config(pool, { scope: { column: '1abc' } }))).toThrow(/identifier/);
    expect(() => postgresSink(config(pool, { table: 'a'.repeat(64) }))).toThrow(/identifier/);
  });

  it('refuses a bad width, a pad narrower than the width and an unknown vector type', () => {
    const { pool } = fakePool();
    expect(() => postgresSink(config(pool, { dimensions: 0 }))).toThrow(RangeError);
    expect(() => postgresSink(config(pool, { dimensions: 2.5 }))).toThrow(RangeError);
    expect(() => postgresSink(config(pool, { pad: 2 }))).toThrow(RangeError);
    expect(() => postgresSink(config(pool, { vectorType: 'bit' as never }))).toThrow(/vectorType/);
  });

  it('accepts a schema-qualified table and quotes every part', async () => {
    const { pool, calls } = fakePool();
    await postgresSink(config(pool, { table: 'my_schema.embeddings_3' })).delete(space, ['a']);
    expect(calls[0]!.sql).toContain('"my_schema"."embeddings_3"');
  });
});

describe('postgresSink.has', () => {
  it('queries by scope and item ids and returns only keys stored with the same hash', async () => {
    const { pool, calls } = fakePool(() => ({
      rows: [
        { item: 'a', chunk_index: 0, content_hash: 'h' },
        { item: 'a', chunk_index: 1, content_hash: 'old' },
        { item: 'b', chunk_index: 0, content_hash: 'h' },
      ],
    }));
    const sink = postgresSink(config(pool));
    const keys = [
      { itemId: 'a', chunkIndex: 0, contentHash: 'h' },
      { itemId: 'a', chunkIndex: 1, contentHash: 'h' },
      { itemId: 'c', chunkIndex: 0, contentHash: 'h' },
    ];
    const found = await sink.has(space, keys);
    expect(found).toEqual(new Set([chunkKeyId(keys[0]!)]));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toBe(
      'SELECT k.id AS item, t."chunk_index" AS chunk_index, t."content_hash" AS content_hash ' +
        'FROM unnest($2::text[]) AS k(id) JOIN "embeddings_3" AS t ON t."space_id" = $1 AND t."message_uuid" = k.id::text'
    );
    // Default scope value is the space fingerprint; item ids are deduplicated.
    expect(calls[0]!.params).toEqual([space.fingerprint, ['a', 'c']]);
  });

  it('compares item ids in the configured column type and answers with the caller\'s own ids', async () => {
    // The database stores uuids lower-case; the join returns the caller's string (k.id).
    const upper = '7D4F2C1E-0000-4000-8000-00000000000A';
    const { pool, calls } = fakePool(() => ({ rows: [{ item: upper, chunk_index: 0, content_hash: 'h' }] }));
    const sink = postgresSink(config(pool, { itemType: 'uuid' }));
    const key = { itemId: upper, chunkIndex: 0, contentHash: 'h' };
    expect(await sink.has(space, [key])).toEqual(new Set([chunkKeyId(key)]));
    expect(calls[0]!.sql).toContain('t."message_uuid" = k.id::uuid');
    expect(calls[0]!.params).toEqual([space.fingerprint, [upper]]);
  });

  it('refuses an unknown itemType', () => {
    const { pool } = fakePool();
    expect(() => postgresSink(config(pool, { itemType: 'text; drop table x' as never }))).toThrow(/itemType/);
  });

  it('uses the caller scope value function', async () => {
    const { pool, calls } = fakePool();
    const sink = postgresSink(config(pool, { scope: { column: 'space_id', value: (s) => s.label! } }));
    await sink.has(space, [{ itemId: 'a', chunkIndex: 0, contentHash: 'h' }]);
    expect(calls[0]!.params[0]).toBe(space.label);
  });

  it('refuses a scope value that is not a string or finite number', async () => {
    const { pool } = fakePool();
    const sink = postgresSink(config(pool, { scope: { column: 'space_id', value: () => undefined as never } }));
    await expect(sink.has(space, [{ itemId: 'a', chunkIndex: 0, contentHash: 'h' }])).rejects.toThrow(/scope value/);
  });

  it('runs no query for no keys', async () => {
    const { pool, calls } = fakePool();
    expect(await postgresSink(config(pool)).has(space, [])).toEqual(new Set());
    expect(calls).toHaveLength(0);
  });
});

describe('postgresSink.write', () => {
  it('writes a batch in one upsert that replaces only changed content and counts real results', async () => {
    // Two rows go in; the database reports one row written (the other was identical).
    const { pool, calls } = fakePool(() => ({ rows: [{ '?column?': 1 }] }));
    const sink = postgresSink(config(pool));
    const result = await sink.write(space, [row('a', 0), { ...row('a', 1), meta: { role: 'human' } }]);

    expect(result).toEqual({ inserted: 1, conflicts: 1 });
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0]!;
    expect(sql).toContain(
      'INSERT INTO "embeddings_3" AS cur ("space_id", "message_uuid", "chunk_index", "content_hash", "chunk_text", "embedding", "token_count", "meta")'
    );
    expect(sql).toContain('VALUES ($1, $2, $3, $4, $5, $6::halfvec, $7, $8::jsonb), ($9, $10, $11, $12, $13, $14::halfvec, $15, $16::jsonb)');
    expect(sql).toContain('ON CONFLICT ("space_id", "message_uuid", "chunk_index") DO UPDATE SET');
    expect(sql).toContain('"embedding" = EXCLUDED."embedding"');
    expect(sql).toContain('WHERE cur."content_hash" IS DISTINCT FROM EXCLUDED."content_hash"');
    expect(sql).toContain('RETURNING 1');
    expect(params).toEqual([
      space.fingerprint, 'a', 0, 'h', 'text a 0', '[0.1,0.2,0.3]', 4, null,
      space.fingerprint, 'a', 1, 'h', 'text a 1', '[0.1,0.2,0.3]', 4, '{"role":"human"}',
    ]);
  });

  it('leaves out the optional columns when they are not configured, and casts to vector', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [{}] }));
    const { tokens: _t, meta: _m, ...base } = columns;
    await postgresSink(config(pool, { columns: base, vectorType: 'vector' })).write(space, [row('a', 0)]);
    expect(calls[0]!.sql).toContain('VALUES ($1, $2, $3, $4, $5, $6::vector)');
    expect(calls[0]!.sql).not.toContain('token_count');
    expect(calls[0]!.params).toHaveLength(6);
  });

  it('refuses a vector whose width differs from dimensions, before any query', async () => {
    const { pool, calls } = fakePool();
    const sink = postgresSink(config(pool));
    await expect(sink.write(space, [row('a', 0, [1, 2])])).rejects.toThrow(/width 2.*3/);
    await expect(sink.write(space, [row('a', 0, [1, 2, 3, 4])])).rejects.toThrow(/width 4.*3/);
    expect(calls).toHaveLength(0);
  });

  it('refuses non-finite values, a bad chunk index and a bad token count', async () => {
    const { pool, calls } = fakePool();
    const sink = postgresSink(config(pool));
    await expect(sink.write(space, [row('a', 0, [1, Number.NaN, 3])])).rejects.toThrow(/finite/);
    await expect(sink.write(space, [row('a', -1)])).rejects.toThrow(/chunkIndex/);
    await expect(sink.write(space, [{ ...row('a', 0), tokens: 1.5 }])).rejects.toThrow(/tokens/);
    expect(calls).toHaveLength(0);
  });

  it('zero-pads up to pad and still refuses anything wider than dimensions', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [{}] }));
    const sink = postgresSink(config(pool, { pad: 5 }));
    await sink.write(space, [row('a', 0, [1, 2, 3])]);
    expect(calls[0]!.params[5]).toBe('[1,2,3,0,0]');
    await expect(sink.write(space, [row('a', 0, [1, 2, 3, 4, 5, 6])])).rejects.toThrow(/width 6/);
  });

  it('keeps the last of two rows with the same key in one batch and counts the other as a conflict', async () => {
    const { pool, calls } = fakePool((c) => ({ rows: Array.from({ length: c.params.length / 8 }, () => ({})) }));
    const result = await postgresSink(config(pool)).write(space, [row('a', 0, [1, 1, 1], 'h1'), row('a', 0, [2, 2, 2], 'h2')]);
    expect(calls[0]!.params).toHaveLength(8);
    expect(calls[0]!.params[3]).toBe('h2');
    expect(result).toEqual({ inserted: 1, conflicts: 1 });
  });

  it('splits a large batch so no statement exceeds 65535 parameters', async () => {
    const { pool, calls } = fakePool((c) => ({ rows: Array.from({ length: c.params.length / 8 }, () => ({})) }));
    const rows = Array.from({ length: 20000 }, (_, i) => row(`item${i}`, 0));
    const result = await postgresSink(config(pool)).write(space, rows);
    expect(calls.length).toBe(3);
    for (const c of calls) expect(c.params.length).toBeLessThanOrEqual(65535);
    expect(calls.reduce((n, c) => n + c.params.length / 8, 0)).toBe(20000);
    expect(result).toEqual({ inserted: 20000, conflicts: 0 });
  });

  it('runs no query for no rows', async () => {
    const { pool, calls } = fakePool();
    expect(await postgresSink(config(pool)).write(space, [])).toEqual({ inserted: 0, conflicts: 0 });
    expect(calls).toHaveLength(0);
  });
});

describe('postgresSink.delete', () => {
  it('deletes by scope and item ids and returns the rows removed', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [], rowCount: 3 }));
    const removed = await postgresSink(config(pool)).delete(space, ['a', 'b', 'a']);
    expect(removed).toBe(3);
    expect(calls[0]!.sql).toBe('DELETE FROM "embeddings_3" WHERE "space_id" = $1 AND "message_uuid" = ANY($2::text[])');
    expect(calls[0]!.params).toEqual([space.fingerprint, ['a', 'b']]);
  });

  it('casts the id array to the configured item type', async () => {
    const { pool, calls } = fakePool();
    await postgresSink(config(pool, { itemType: 'uuid' })).delete(space, ['A']);
    expect(calls[0]!.sql).toContain('= ANY($2::uuid[])');
  });

  it('runs no query for no item ids', async () => {
    const { pool, calls } = fakePool();
    expect(await postgresSink(config(pool)).delete(space, [])).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('postgresSink.truncate', () => {
  it('deletes this item\'s rows from the index on, in this space, and returns the count', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [], rowCount: 3 }));
    expect(await postgresSink(config(pool, { itemType: 'uuid' })).truncate(space, 'A', 2)).toBe(3);
    expect(calls[0]!.sql).toBe(
      'DELETE FROM "embeddings_3" WHERE "space_id" = $1 AND "message_uuid" = $2::uuid AND "chunk_index" >= $3'
    );
    expect(calls[0]!.params).toEqual([space.fingerprint, 'A', 2]);
  });

  it('negative: refuses a negative or fractional start before any query', async () => {
    const { pool, calls } = fakePool();
    const sink = postgresSink(config(pool));
    await expect(sink.truncate(space, 'a', -1)).rejects.toThrow(RangeError);
    await expect(sink.truncate(space, 'a', 1.5)).rejects.toThrow(RangeError);
    await expect(sink.truncate(space, 'a', Number.NaN)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});
