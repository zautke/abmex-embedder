/**
 * Runs against a real Postgres with pgvector, only when EMBEDDER_TEST_DATABASE_URL is set.
 * Works inside its own schema `abmex_embedder_test_<random>` and drops it at the end,
 * including on failure. Synthetic text and vectors only.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embed } from '../pipeline';
import { createSpace } from '../space';
import { fakeModel } from '../testing/fakeModel';
import { chunkKeyId, type EmbeddingSpace, type VectorRow } from '../types';
import { createIndexSql, createTableSql, postgresSink, type PostgresSinkConfig } from './index';

const url = process.env.EMBEDDER_TEST_DATABASE_URL;
const schema = `abmex_embedder_test_${randomBytes(6).toString('hex')}`;

const spaceA = { fingerprint: 'a'.repeat(64), label: 'space-a' } as EmbeddingSpace;
const spaceB = { fingerprint: 'b'.repeat(64), label: 'space-b' } as EmbeddingSpace;

const row = (itemId: string, chunkIndex: number, vector: number[], contentHash = 'h1'): VectorRow => ({
  itemId,
  chunkIndex,
  contentHash,
  text: `synthetic ${itemId}/${chunkIndex}/${contentHash}`,
  vector,
  tokens: 3,
  meta: { synthetic: true },
});

describe.skipIf(!url)('postgresSink against Postgres', () => {
  let pool: pg.Pool;
  let config: PostgresSinkConfig;

  beforeAll(async () => {
    const database = new URL(url!).pathname.replace(/^\//, '');
    if (database === 'claude_index') throw new Error('refusing to run against the production database claude_index');
    pool = new pg.Pool({ connectionString: url, max: 2 });
    const ext = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector'`);
    if (ext.rowCount !== 1) throw new Error('pgvector extension is not installed in this database');
    await pool.query(`CREATE SCHEMA "${schema}"`);
    config = {
      pool,
      table: `${schema}.embeddings`,
      columns: {
        itemId: 'item_id',
        chunkIndex: 'chunk_index',
        contentHash: 'content_hash',
        text: 'chunk_text',
        vector: 'embedding',
        tokens: 'tokens',
        meta: 'meta',
      },
      vectorType: 'halfvec',
      dimensions: 3,
      pad: 4,
      scope: { column: 'space_id' },
    };
    await pool.query(createTableSql(config));
    await pool.query(createIndexSql(config, { hnsw: { m: 16, efConstruction: 64 } }));
    await pool.query(createIndexSql(config, { hnsw: { m: 16, efConstruction: 64 }, space: spaceA }));
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      const left = await pool.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
      expect(left.rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it('inserts, skips identical keys, replaces changed content and reports real counts', async () => {
    const sink = postgresSink(config);
    const first = await sink.write(spaceA, [row('m1', 0, [1, 0, 0]), row('m1', 1, [0, 1, 0]), row('m2', 0, [0, 0, 1])]);
    expect(first).toEqual({ inserted: 3, conflicts: 0 });

    const again = await sink.write(spaceA, [row('m1', 0, [1, 0, 0]), row('m1', 1, [0, 0.5, 0.5], 'h2')]);
    expect(again).toEqual({ inserted: 1, conflicts: 1 });

    const stored = await pool.query(
      `SELECT content_hash, chunk_text, embedding::text AS v, vector_dims(embedding::vector) AS dims, meta
       FROM "${schema}".embeddings WHERE space_id = $1 AND item_id = 'm1' AND chunk_index = 1`,
      [spaceA.fingerprint]
    );
    expect(stored.rows[0]).toEqual({
      content_hash: 'h2',
      chunk_text: 'synthetic m1/1/h2',
      v: '[0,0.5,0.5,0]',
      dims: 4,
      meta: { synthetic: true },
    });
  });

  it('answers has() per space and per content hash', async () => {
    const sink = postgresSink(config);
    const keys = [
      { itemId: 'm1', chunkIndex: 0, contentHash: 'h1' },
      { itemId: 'm1', chunkIndex: 1, contentHash: 'h1' }, // replaced by h2 above
      { itemId: 'm1', chunkIndex: 1, contentHash: 'h2' },
      { itemId: 'nope', chunkIndex: 0, contentHash: 'h1' },
    ];
    expect(await sink.has(spaceA, keys)).toEqual(new Set([chunkKeyId(keys[0]!), chunkKeyId(keys[2]!)]));
    expect(await sink.has(spaceB, keys)).toEqual(new Set());
  });

  it('keeps spaces apart in one table', async () => {
    const sink = postgresSink(config);
    expect(await sink.write(spaceB, [row('m1', 0, [1, 0, 0])])).toEqual({ inserted: 1, conflicts: 0 });
    const counts = await pool.query(
      `SELECT space_id, count(*)::int AS n FROM "${schema}".embeddings GROUP BY space_id ORDER BY space_id`
    );
    expect(counts.rows).toEqual([
      { space_id: spaceA.fingerprint, n: 3 },
      { space_id: spaceB.fingerprint, n: 1 },
    ]);
  });

  it('writes a batch larger than the parameter limit', async () => {
    const sink = postgresSink(config);
    const rows = Array.from({ length: 9000 }, (_, i) => row(`bulk${i}`, 0, [i / 9000, 0.5, 1]));
    expect(await sink.write(spaceB, rows)).toEqual({ inserted: 9000, conflicts: 0 });
    expect(await sink.write(spaceB, rows)).toEqual({ inserted: 0, conflicts: 9000 });
  }, 30_000); // about 4 s over the LAN, close to the 5 s default

  it('refuses a vector of the wrong width without writing', async () => {
    const sink = postgresSink(config);
    await expect(sink.write(spaceA, [row('bad', 0, [1, 2, 3, 4])])).rejects.toThrow(/width 4/);
    const r = await pool.query(`SELECT 1 FROM "${schema}".embeddings WHERE item_id = 'bad'`);
    expect(r.rowCount).toBe(0);
  });

  it('serves a cosine nearest-neighbour query over the padded column', async () => {
    const r = await pool.query(
      `SELECT item_id, chunk_index FROM "${schema}".embeddings WHERE space_id = $1
       ORDER BY embedding <=> $2::halfvec LIMIT 1`,
      [spaceA.fingerprint, '[0,0,1,0]']
    );
    expect(r.rows[0]).toEqual({ item_id: 'm2', chunk_index: 0 });
  });

  it('deletes by space and item', async () => {
    const sink = postgresSink(config);
    expect(await sink.delete(spaceA, ['m1', 'missing'])).toBe(2);
    expect(await sink.delete(spaceA, ['m1'])).toBe(0);
    const r = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".embeddings WHERE item_id = 'm1'`);
    expect(r.rows[0].n).toBe(1); // spaceB's copy stays
  });

  it('truncates one item from an index on, leaving other items and spaces', async () => {
    const sink = postgresSink(config);
    const five = [0, 1, 2, 3, 4].map((i) => row('t1', i, [1, 0, 0]));
    await sink.write(spaceA, [...five, row('t2', 3, [1, 0, 0])]);
    await sink.write(spaceB, five);
    expect(await sink.truncate(spaceA, 't1', 2)).toBe(3);
    expect(await sink.truncate(spaceA, 't1', 2)).toBe(0);
    const left = await pool.query(
      `SELECT space_id = $1 AS a, item_id, chunk_index FROM "${schema}".embeddings WHERE item_id IN ('t1', 't2') ORDER BY 1 DESC, 2, 3`,
      [spaceA.fingerprint]
    );
    expect(left.rows.map((r) => `${r.a ? 'A' : 'B'}:${r.item_id}#${r.chunk_index}`)).toEqual([
      'A:t1#0', 'A:t1#1', 'A:t2#3', 'B:t1#0', 'B:t1#1', 'B:t1#2', 'B:t1#3', 'B:t1#4',
    ]);
  });

  it('text item ids are exact: case-distinct ids are different items', async () => {
    const sink = postgresSink(config);
    await sink.write(spaceA, [row('CaseItem', 0, [1, 0, 0])]);
    const upper = { itemId: 'CaseItem', chunkIndex: 0, contentHash: 'h1' };
    const lower = { itemId: 'caseitem', chunkIndex: 0, contentHash: 'h1' };
    expect(await sink.has(spaceA, [upper, lower])).toEqual(new Set([chunkKeyId(upper)]));
    expect(await sink.truncate(spaceA, 'caseitem', 0)).toBe(0);
    expect(await sink.delete(spaceA, ['caseitem'])).toBe(0);
  });

  it('uuid item ids match in any case and has() answers with the caller\'s own id', async () => {
    const uuidConfig: PostgresSinkConfig = { ...config, table: `${schema}.embeddings_uuid`, itemType: 'uuid' };
    await pool.query(createTableSql(uuidConfig));
    const sink = postgresSink(uuidConfig);
    const lower = '7d4f2c1e-0000-4000-8000-00000000000a';
    const upper = lower.toUpperCase();
    expect(await sink.write(spaceA, [row(upper, 0, [1, 0, 0]), row(upper, 1, [0, 1, 0])])).toEqual({ inserted: 2, conflicts: 0 });
    const stored = await pool.query(`SELECT item_id::text AS id FROM "${schema}".embeddings_uuid LIMIT 1`);
    expect(stored.rows[0].id).toBe(lower); // Postgres stores the canonical lower-case form
    const key = { itemId: upper, chunkIndex: 0, contentHash: 'h1' };
    expect(await sink.has(spaceA, [key])).toEqual(new Set([chunkKeyId(key)]));
    expect(await sink.write(spaceA, [row(upper, 0, [1, 0, 0])])).toEqual({ inserted: 0, conflicts: 1 });
    expect(await sink.truncate(spaceA, lower, 1)).toBe(1);
    expect(await sink.delete(spaceA, [upper])).toBe(1);
    // A 'text' setting over a uuid column fails loudly instead of silently missing.
    const wrong = postgresSink({ ...uuidConfig, itemType: 'text' });
    await expect(wrong.has(spaceA, [key])).rejects.toThrow(/operator does not exist: uuid = text/);
  });

  it('a pipeline re-run over a shortened item leaves no stale rows (5 chunks -> 2)', async () => {
    const sink = postgresSink(config);
    const model = fakeModel({ dimensions: 3 });
    const chunk = { maxTokens: 4, overlap: 0 };
    const words = (n: number, w: string) => Array.from({ length: n }, () => w).join(' ');
    const first = await embed({ source: [{ id: 'p1', text: words(20, 'word') }, { id: 'p2', text: words(20, 'word') }], model, sink, chunk });
    expect(first).toMatchObject({ chunks: 10, inserted: 10 });
    const second = await embed({ source: [{ id: 'p1', text: words(8, 'edit') }], model, sink, chunk });
    expect(second).toMatchObject({ chunks: 2, inserted: 2, failedBatches: 0 });
    const space = await createSpace(model, { chunk });
    const r = await pool.query(
      `SELECT item_id, count(*)::int AS n FROM "${schema}".embeddings WHERE space_id = $1 AND item_id IN ('p1', 'p2') GROUP BY 1 ORDER BY 1`,
      [space.fingerprint]
    );
    expect(r.rows).toEqual([{ item_id: 'p1', n: 2 }, { item_id: 'p2', n: 5 }]);
  });
});
