import { describe, expect, it } from 'vitest';
import type { EmbeddingSpace } from '../types';
import { createIndexSql, createTableSql } from './ddl';
import type { PostgresTableConfig } from './sink';

const columns = {
  itemId: 'message_uuid',
  chunkIndex: 'chunk_index',
  contentHash: 'content_hash',
  text: 'chunk_text',
  vector: 'embedding',
  tokens: 'token_count',
  meta: 'meta',
};

const cev: PostgresTableConfig = {
  table: 'embeddings_768',
  columns,
  vectorType: 'halfvec',
  dimensions: 768,
  scope: { column: 'space_id', value: (s) => s.label! },
};

const space = {
  fingerprint: 'ab'.repeat(32),
  label: "7d4f2c1e-0000-4000-8000-00000000'001",
} as EmbeddingSpace;

describe('createTableSql', () => {
  it('types the item column from config.itemType, the type the sink compares ids in', () => {
    expect(createTableSql({ ...cev, itemType: 'uuid' })).toContain('"message_uuid" uuid NOT NULL');
    expect(createTableSql(cev)).toContain('"message_uuid" text NOT NULL');
    expect(createTableSql({ ...cev, itemType: 'uuid' }, { itemType: 'bigint' })).toContain('"message_uuid" bigint NOT NULL');
  });

  it('creates a table whose primary key is the sink conflict target', () => {
    expect(createTableSql(cev, { scopeType: 'uuid', itemType: 'uuid' })).toBe(
      'CREATE TABLE IF NOT EXISTS "embeddings_768" (\n' +
        '  "space_id" uuid NOT NULL,\n' +
        '  "message_uuid" uuid NOT NULL,\n' +
        '  "chunk_index" integer NOT NULL CHECK ("chunk_index" >= 0),\n' +
        '  "content_hash" text NOT NULL,\n' +
        '  "chunk_text" text NOT NULL,\n' +
        '  "embedding" halfvec(768) NOT NULL,\n' +
        '  "token_count" integer NOT NULL,\n' +
        '  "meta" jsonb,\n' +
        '  PRIMARY KEY ("space_id", "message_uuid", "chunk_index")\n' +
        ');'
    );
  });

  it('defaults scope and item to text, sizes the column to pad and omits optional columns', () => {
    const { tokens: _t, meta: _m, ...base } = columns;
    const sql = createTableSql({
      table: 'public.embeddings',
      columns: base,
      vectorType: 'halfvec',
      dimensions: 768,
      pad: 1536,
      scope: { column: 'model_id' },
    });
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "public"."embeddings"');
    expect(sql).toContain('"model_id" text NOT NULL');
    expect(sql).toContain('"message_uuid" text NOT NULL');
    expect(sql).toContain('"embedding" halfvec(1536) NOT NULL');
    expect(sql).not.toContain('token_count');
    expect(sql).not.toContain('jsonb');
  });

  it('refuses an unknown column type', () => {
    expect(() => createTableSql(cev, { scopeType: 'text; drop table x' as never })).toThrow(/scopeType/);
  });
});

describe('createIndexSql', () => {
  it('creates an HNSW cosine index over the whole table', () => {
    expect(createIndexSql(cev, { hnsw: { m: 16, efConstruction: 64 } })).toBe(
      'CREATE INDEX IF NOT EXISTS "embeddings_768_hnsw" ON "embeddings_768" ' +
        'USING hnsw ("embedding" halfvec_cosine_ops) WITH (m = 16, ef_construction = 64);'
    );
  });

  it('creates a partial index for one space, quoting the scope value as a literal', () => {
    const sql = createIndexSql(cev, { hnsw: { m: 16, efConstruction: 128 }, space, distance: 'ip' });
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "embeddings_768_hnsw_7d4f2c1e_0000_4000_8000_00000000_001" ON "embeddings_768" ' +
        'USING hnsw ("embedding" halfvec_ip_ops) WITH (m = 16, ef_construction = 128) ' +
        "WHERE (\"space_id\" = '7d4f2c1e-0000-4000-8000-00000000''001');"
    );
  });

  it('uses vector operator classes for vector columns, a numeric scope literal and a given name', () => {
    const sql = createIndexSql(
      { ...cev, vectorType: 'vector', scope: { column: 'model_id', value: () => 42 } },
      { hnsw: { m: 8, efConstruction: 16 }, space, distance: 'l2', name: 'idx_model_42' }
    );
    expect(sql).toBe(
      'CREATE INDEX IF NOT EXISTS "idx_model_42" ON "embeddings_768" USING hnsw ("embedding" vector_l2_ops) ' +
        'WITH (m = 8, ef_construction = 16) WHERE ("model_id" = 42);'
    );
  });

  it('keeps derived index names within 63 characters', () => {
    const sql = createIndexSql({ ...cev, scope: { column: 'space_id' } }, { hnsw: { m: 16, efConstruction: 64 }, space });
    const name = /INDEX IF NOT EXISTS "([^"]+)"/.exec(sql)![1]!;
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name.startsWith('embeddings_768_hnsw_abab')).toBe(true);
  });

  it('keeps the index names of different spaces apart on a long table name', () => {
    const name = (options: { space?: EmbeddingSpace }) =>
      /INDEX IF NOT EXISTS "([^"]+)"/.exec(createIndexSql({ ...cev, table: 'e'.repeat(60) }, { hnsw: { m: 16, efConstruction: 64 }, ...options }))![1]!;
    const names = [name({}), name({ space }), name({ space: { ...space, label: 'other' } as EmbeddingSpace })];
    expect(new Set(names).size).toBe(3);
    expect(names.every((n) => n.length <= 63)).toBe(true);
  });

  it('refuses HNSW options outside pgvector limits', () => {
    expect(() => createIndexSql(cev, { hnsw: { m: 1, efConstruction: 64 } })).toThrow(/m must/);
    expect(() => createIndexSql(cev, { hnsw: { m: 101, efConstruction: 1000 } })).toThrow(/m must/);
    expect(() => createIndexSql(cev, { hnsw: { m: 16, efConstruction: 31 } })).toThrow(/2 \* m/);
    expect(() => createIndexSql(cev, { hnsw: { m: 16, efConstruction: 1001 } })).toThrow(/ef_construction/);
  });

  it('refuses widths HNSW cannot index', () => {
    expect(() => createIndexSql({ ...cev, dimensions: 3072, vectorType: 'vector' }, { hnsw: { m: 16, efConstruction: 64 } })).toThrow(/2000/);
    expect(() => createIndexSql({ ...cev, dimensions: 4097 }, { hnsw: { m: 16, efConstruction: 64 } })).toThrow(/4000/);
    // 3072 fits as halfvec.
    expect(() => createIndexSql({ ...cev, dimensions: 3072 }, { hnsw: { m: 16, efConstruction: 64 } })).not.toThrow();
  });

  it('refuses a scope literal with a backslash or NUL', () => {
    const bad = { ...space, label: 'a\\b' } as EmbeddingSpace;
    expect(() => createIndexSql(cev, { hnsw: { m: 16, efConstruction: 64 }, space: bad })).toThrow(/literal/);
  });
});
