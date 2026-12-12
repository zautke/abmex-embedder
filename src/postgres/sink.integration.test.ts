/**
 * Runs against a real Postgres with pgvector, only when EMBEDDER_TEST_DATABASE_URL is set.
 * Works inside its own schema `abmex_embedder_test_<random>` and drops it at the end,
 * including on failure. Synthetic text and vectors only.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  });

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
});
