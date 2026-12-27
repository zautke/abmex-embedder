import type { Pool } from 'pg';
import {
  chunkKeyId,
  type ChunkKey,
  type EmbeddingSpace,
  type VectorRow,
  type VectorSink,
  type WriteResult,
} from '../types';

/** Column names of the sink table. `tokens` and `meta` are optional columns. */
export interface PostgresColumns {
  itemId: string;
  chunkIndex: string;
  contentHash: string;
  text: string;
  vector: string;
  tokens?: string;
  meta?: string;
}

/** Column types allowed for the scope and item columns. */
export type KeyColumnType = 'text' | 'uuid' | 'bigint' | 'integer';
export const KEY_TYPES: readonly KeyColumnType[] = ['text', 'uuid', 'bigint', 'integer'];

export function keyType(name: string, t: KeyColumnType | undefined): KeyColumnType {
  const v = t ?? 'text';
  if (!KEY_TYPES.includes(v)) throw new Error(`${name} must be one of ${KEY_TYPES.join(', ')}, got ${JSON.stringify(t)}`);
  return v;
}

/** Everything about the table, without the connection. Shared with the DDL helpers. */
export interface PostgresTableConfig {
  /** `table` or `schema.table`. */
  table: string;
  columns: PostgresColumns;
  /**
   * SQL type of the item column. Default 'text'. Item ids are compared IN THE DATABASE,
   * in this type, and `has()` always answers with the caller's own id strings:
   * - 'text': exact, case-sensitive string equality. Item ids are arbitrary strings, so
   *   'Ab' and 'ab' are two different items. Nothing is folded.
   * - 'uuid': Postgres uuid equality, so 'ABC…' finds a row stored as 'abc…' (the
   *   database stores uuids lower-case) and is not re-embedded. An id that is not a
   *   valid uuid makes the query fail loudly.
   * - 'bigint' / 'integer': numeric equality ('007' finds 7).
   * Must match the real column type: a 'text' setting over a uuid column fails on the
   * first query with "operator does not exist: uuid = text" instead of silently missing.
   */
  itemType?: KeyColumnType;
  vectorType: 'halfvec' | 'vector';
  /** Width every written vector must have. */
  dimensions: number;
  /** Zero-pad vectors up to this width (the column width). Must be >= dimensions. */
  pad?: number;
  /**
   * How one table holds several spaces: rows are filtered by `column = value(space)`.
   * Default value: the space fingerprint.
   */
  scope: { column: string; value?: (space: EmbeddingSpace) => string | number };
}

export interface PostgresSinkConfig extends PostgresTableConfig {
  /** A `pg` Pool (or anything with its `query`). The caller owns it and closes it. */
  pool: Pick<Pool, 'query'>;
}

/** Postgres's limit on bind parameters per statement. */
const MAX_PARAMS = 65535;
/** pgvector's largest column width for vector and halfvec. */
const MAX_COLUMN_DIMS = 16000;
const IDENT = /^[a-z_][a-z0-9_]*$/;

export function quoteIdent(name: string): string {
  // 63 bytes is Postgres's identifier limit; a longer name would be truncated silently.
  if (typeof name !== 'string' || !IDENT.test(name) || name.length > 63) {
    throw new Error(`invalid SQL identifier ${JSON.stringify(name)}: must match ^[a-z_][a-z0-9_]*$ and be at most 63 characters`);
  }
  return `"${name}"`;
}

export function quoteTable(table: string): string {
  const parts = String(table).split('.');
  if (parts.length > 2) throw new Error(`invalid SQL identifier ${JSON.stringify(table)}: use table or schema.table`);
  return parts.map(quoteIdent).join('.');
}

/** Validated, quoted form of a table config. Internal to `./postgres`. */
export function resolveTable(config: PostgresTableConfig) {
  if (config.vectorType !== 'halfvec' && config.vectorType !== 'vector') {
    throw new Error(`vectorType must be 'halfvec' or 'vector', got ${JSON.stringify(config.vectorType)}`);
  }
  const { dimensions, pad } = config;
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_COLUMN_DIMS) {
    throw new RangeError(`dimensions must be an integer from 1 to ${MAX_COLUMN_DIMS}, got ${dimensions}`);
  }
  if (pad !== undefined && (!Number.isInteger(pad) || pad < dimensions || pad > MAX_COLUMN_DIMS)) {
    throw new RangeError(`pad must be an integer from dimensions (${dimensions}) to ${MAX_COLUMN_DIMS}, got ${pad}`);
  }
  const c = config.columns;
  return {
    table: quoteTable(config.table),
    /** Bare table name, for derived identifiers such as index names. */
    tableName: config.table.split('.').pop()!,
    scope: quoteIdent(config.scope.column),
    item: quoteIdent(c.itemId),
    itemType: keyType('itemType', config.itemType),
    chunkIndex: quoteIdent(c.chunkIndex),
    contentHash: quoteIdent(c.contentHash),
    text: quoteIdent(c.text),
    vector: quoteIdent(c.vector),
    tokens: c.tokens === undefined ? null : quoteIdent(c.tokens),
    meta: c.meta === undefined ? null : quoteIdent(c.meta),
    vectorType: config.vectorType,
    dimensions,
    /** Width of the stored column. */
    width: pad ?? dimensions,
    scopeValue(space: EmbeddingSpace): string | number {
      const v = config.scope.value ? config.scope.value(space) : space.fingerprint;
      if (!((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)))) {
        throw new Error(`scope value must be a non-empty string or a finite number, got ${JSON.stringify(v)}`);
      }
      return v;
    },
  };
}

/**
 * A `VectorSink` over a pgvector table. One table can hold several spaces, separated by
 * the scope column. The table needs a unique constraint on (scope, item, chunk index);
 * `createTableSql` in this entry point makes one.
 */
export function postgresSink(config: PostgresSinkConfig): VectorSink {
  const t = resolveTable(config);
  const { pool } = config;

  const insertColumns = [t.scope, t.item, t.chunkIndex, t.contentHash, t.text, t.vector, t.tokens, t.meta].filter(
    (c): c is string => c !== null
  );
  const perRow = insertColumns.length;
  const rowsPerStatement = Math.floor(MAX_PARAMS / perRow);
  const updated = insertColumns.slice(3).map((c) => `${c} = EXCLUDED.${c}`).join(', ');

  function vectorLiteral(row: VectorRow): string {
    const v = row.vector;
    if (!Array.isArray(v) || v.length !== t.dimensions) {
      throw new RangeError(`width mismatch: vector of ${row.itemId}#${row.chunkIndex} has width ${v?.length}, sink expects ${t.dimensions}`);
    }
    for (const x of v) {
      if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new RangeError(`vector of ${row.itemId}#${row.chunkIndex} holds a non-finite value`);
      }
    }
    const padded = t.width > v.length ? v.concat(new Array<number>(t.width - v.length).fill(0)) : v;
    return `[${padded.join(',')}]`;
  }

  function rowParams(scope: string | number, row: VectorRow): unknown[] {
    if (!Number.isInteger(row.chunkIndex) || row.chunkIndex < 0) {
      throw new RangeError(`chunkIndex of ${row.itemId} must be a non-negative integer, got ${row.chunkIndex}`);
    }
    const params: unknown[] = [scope, row.itemId, row.chunkIndex, row.contentHash, row.text, vectorLiteral(row)];
    if (t.tokens) {
      if (!Number.isInteger(row.tokens) || row.tokens < 0) {
        throw new RangeError(`tokens of ${row.itemId}#${row.chunkIndex} must be a non-negative integer, got ${row.tokens}`);
      }
      params.push(row.tokens);
    }
    if (t.meta) params.push(row.meta === undefined ? null : JSON.stringify(row.meta));
    return params;
  }

  function upsertSql(rowCount: number): string {
    const tuples: string[] = [];
    for (let r = 0; r < rowCount; r++) {
      const base = r * perRow;
      const slots = insertColumns.map((col, i) => {
        const p = `$${base + i + 1}`;
        if (col === t.vector) return `${p}::${t.vectorType}`;
        if (col === t.meta) return `${p}::jsonb`;
        return p;
      });
      tuples.push(`(${slots.join(', ')})`);
    }
    return (
      `INSERT INTO ${t.table} AS cur (${insertColumns.join(', ')}) VALUES ${tuples.join(', ')} ` +
      `ON CONFLICT (${t.scope}, ${t.item}, ${t.chunkIndex}) DO UPDATE SET ${updated} ` +
      `WHERE cur.${t.contentHash} IS DISTINCT FROM EXCLUDED.${t.contentHash} RETURNING 1`
    );
  }

  return {
    async has(space: EmbeddingSpace, keys: ChunkKey[]): Promise<Set<string>> {
      const found = new Set<string>();
      if (keys.length === 0) return found;
      const scope = t.scopeValue(space);
      const wanted = new Set(keys.map(chunkKeyId));
      const itemIds = [...new Set(keys.map((k) => k.itemId))];
      // The database matches each caller id in the column's type and hands back the
      // caller's own string (k.id), never its stored form, so keys always line up.
      const { rows } = await pool.query(
        `SELECT k.id AS item, t.${t.chunkIndex} AS chunk_index, t.${t.contentHash} AS content_hash ` +
          `FROM unnest($2::text[]) AS k(id) JOIN ${t.table} AS t ` +
          `ON t.${t.scope} = $1 AND t.${t.item} = k.id::${t.itemType}`,
        [scope, itemIds]
      );
      for (const r of rows as { item: string; chunk_index: number; content_hash: string }[]) {
        const id = chunkKeyId({ itemId: r.item, chunkIndex: Number(r.chunk_index), contentHash: r.content_hash });
        if (wanted.has(id)) found.add(id);
      }
      return found;
    },

    async write(space: EmbeddingSpace, rows: VectorRow[]): Promise<WriteResult> {
      if (rows.length === 0) return { inserted: 0, conflicts: 0 };
      const scope = t.scopeValue(space);
      // One statement cannot touch the same key twice (ON CONFLICT DO UPDATE refuses it),
      // so the last row per (item, chunk) wins and the dropped ones count as conflicts.
      const byKey = new Map<string, VectorRow>();
      for (const row of rows) {
        const key = `${row.itemId}\u0000${row.chunkIndex}`;
        byKey.delete(key);
        byKey.set(key, row);
      }
      const unique = [...byKey.values()];
      // Validate every row before the first statement runs.
      const params = unique.map((row) => rowParams(scope, row));

      let inserted = 0;
      // Batches over the parameter limit go in several statements; each is idempotent, so a
      // retry after a partial failure is safe.
      for (let start = 0; start < params.length; start += rowsPerStatement) {
        const slice = params.slice(start, start + rowsPerStatement);
        const result = await pool.query(upsertSql(slice.length), slice.flat());
        inserted += result.rowCount ?? result.rows.length;
      }
      return { inserted, conflicts: rows.length - inserted };
    },

    async delete(space: EmbeddingSpace, itemIds: string[]): Promise<number> {
      if (itemIds.length === 0) return 0;
      const scope = t.scopeValue(space);
      const result = await pool.query(
        `DELETE FROM ${t.table} WHERE ${t.scope} = $1 AND ${t.item} = ANY($2::${t.itemType}[])`,
        [scope, [...new Set(itemIds)]]
      );
      return result.rowCount ?? 0;
    },

    async truncate(space: EmbeddingSpace, itemId: string, fromChunkIndex: number): Promise<number> {
      if (!Number.isInteger(fromChunkIndex) || fromChunkIndex < 0) {
        throw new RangeError(`fromChunkIndex must be a non-negative integer, got ${fromChunkIndex}`);
      }
      const scope = t.scopeValue(space);
      const result = await pool.query(
        `DELETE FROM ${t.table} WHERE ${t.scope} = $1 AND ${t.item} = $2::${t.itemType} AND ${t.chunkIndex} >= $3`,
        [scope, itemId, fromChunkIndex]
      );
      return result.rowCount ?? 0;
    },
  };
}
