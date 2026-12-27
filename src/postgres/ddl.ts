import type { EmbeddingSpace } from '../types';
import { keyType, quoteIdent, resolveTable, type KeyColumnType, type PostgresTableConfig } from './sink';

export type { KeyColumnType };

/**
 * SQL for a table that satisfies `postgresSink(config)`. The item column takes
 * `options.itemType`, else `config.itemType` (keep them equal: the sink compares ids
 * in `config.itemType`). The host app decides whether and when to run it. Needs the pgvector extension (`CREATE EXTENSION vector`), which this
 * statement does not create.
 */
export function createTableSql(
  config: PostgresTableConfig,
  options: { scopeType?: KeyColumnType; itemType?: KeyColumnType } = {}
): string {
  const t = resolveTable(config);
  const lines = [
    `${t.scope} ${keyType('scopeType', options.scopeType)} NOT NULL`,
    `${t.item} ${options.itemType === undefined ? t.itemType : keyType('itemType', options.itemType)} NOT NULL`,
    `${t.chunkIndex} integer NOT NULL CHECK (${t.chunkIndex} >= 0)`,
    `${t.contentHash} text NOT NULL`,
    `${t.text} text NOT NULL`,
    `${t.vector} ${t.vectorType}(${t.width}) NOT NULL`,
    ...(t.tokens ? [`${t.tokens} integer NOT NULL`] : []),
    ...(t.meta ? [`${t.meta} jsonb`] : []),
    `PRIMARY KEY (${t.scope}, ${t.item}, ${t.chunkIndex})`,
  ];
  return `CREATE TABLE IF NOT EXISTS ${t.table} (\n  ${lines.join(',\n  ')}\n);`;
}

/** HNSW limits from pgvector: index width, m and ef_construction ranges. */
const HNSW_MAX_DIMS = { vector: 2000, halfvec: 4000 } as const;

function literal(v: string | number): string {
  if (typeof v === 'number') return String(v);
  // Doubling quotes is enough under standard_conforming_strings (the default since
  // Postgres 9.1); a backslash or NUL is refused rather than escaped for both settings.
  if (/[\\\u0000]/.test(v)) throw new Error(`scope value ${JSON.stringify(v)} cannot be written as an SQL literal`);
  return `'${v.replace(/'/g, "''")}'`;
}

export interface HnswIndexOptions {
  hnsw: { m: number; efConstruction: number };
  /** Distance the index serves. Default 'cosine'. */
  distance?: 'cosine' | 'l2' | 'ip';
  /**
   * When given, a partial index holding only this space's rows (`WHERE scope = value`).
   * The planner uses it only when the query repeats that predicate with the same value
   * known at plan time.
   */
  space?: EmbeddingSpace;
  /** Index name. Default `<table>_hnsw`, or `<table>_hnsw_<scope value>` for a partial index. */
  name?: string;
}

/** 32-bit FNV-1a as eight hex digits: a short, synchronous name suffix, not a security hash. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** SQL for an HNSW index over the sink table (whole table or one space). */
export function createIndexSql(config: PostgresTableConfig, options: HnswIndexOptions): string {
  const t = resolveTable(config);
  const { m, efConstruction } = options.hnsw;
  if (!Number.isInteger(m) || m < 2 || m > 100) throw new RangeError(`hnsw m must be an integer from 2 to 100, got ${m}`);
  if (!Number.isInteger(efConstruction) || efConstruction < 4 || efConstruction > 1000) {
    throw new RangeError(`hnsw ef_construction must be an integer from 4 to 1000, got ${efConstruction}`);
  }
  if (efConstruction < 2 * m) throw new RangeError(`hnsw ef_construction (${efConstruction}) must be at least 2 * m (${2 * m})`);
  const maxDims = HNSW_MAX_DIMS[t.vectorType];
  if (t.width > maxDims) {
    throw new RangeError(`HNSW indexes ${t.vectorType} up to ${maxDims} dimensions; this column has ${t.width}`);
  }
  const distance = options.distance ?? 'cosine';
  if (!['cosine', 'l2', 'ip'].includes(distance)) throw new Error(`distance must be cosine, l2 or ip, got ${JSON.stringify(distance)}`);
  const ops = `${t.vectorType}_${distance}_ops`;

  const scopeValue = options.space ? t.scopeValue(options.space) : null;
  let name = options.name;
  if (name === undefined) {
    const base = `${t.tableName}_hnsw`;
    name = base;
    if (scopeValue !== null) name += `_${String(scopeValue).toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
    // Postgres keeps 63 characters. When fewer than 16 of the space would survive, two spaces could
    // share a name and IF NOT EXISTS would skip the second index: end the name in a hash instead.
    if (name.length > 63) name = 63 - base.length > 16 ? name.slice(0, 63) : `${name.slice(0, 54)}_${fnv1a(name)}`;
  }
  const where = scopeValue === null ? '' : ` WHERE (${t.scope} = ${literal(scopeValue)})`;
  return (
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${t.table} USING hnsw (${t.vector} ${ops}) ` +
    `WITH (m = ${m}, ef_construction = ${efConstruction})${where};`
  );
}
