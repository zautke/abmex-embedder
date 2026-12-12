/**
 * In-memory VectorSink for tests and small uses. Rows are scoped by space
 * fingerprint, keyed by (itemId, chunkIndex); a changed content hash replaces the
 * stored row, an identical key is a conflict. Rows are copied in and out, so
 * callers cannot mutate stored vectors.
 */
import { chunkKeyId, type ChunkKey, type EmbeddingSpace, type VectorRow, type VectorSink, type WriteResult } from '../types';

export interface MemorySink extends VectorSink {
  /** Copies of every row stored in this space, by item then chunk index. */
  rows(space: EmbeddingSpace): VectorRow[];
}

const copy = (row: VectorRow): VectorRow => ({ ...row, vector: [...row.vector], ...(row.meta ? { meta: { ...row.meta } } : {}) });

/** Shared by both sinks' `truncate`: a non-integer or negative start would delete the wrong rows. */
function checkFromIndex(fromChunkIndex: number): void {
  if (!Number.isInteger(fromChunkIndex) || fromChunkIndex < 0) {
    throw new RangeError(`fromChunkIndex must be a non-negative integer, got ${fromChunkIndex}`);
  }
}

export function memorySink(): MemorySink {
  /** fingerprint → itemId → chunkIndex → row */
  const spaces = new Map<string, Map<string, Map<number, VectorRow>>>();

  const itemsOf = (space: EmbeddingSpace, create: boolean) => {
    let items = spaces.get(space.fingerprint);
    if (!items && create) spaces.set(space.fingerprint, (items = new Map()));
    return items;
  };

  return {
    async has(space: EmbeddingSpace, keys: ChunkKey[]): Promise<Set<string>> {
      const items = itemsOf(space, false);
      const found = new Set<string>();
      for (const key of keys) {
        if (items?.get(key.itemId)?.get(key.chunkIndex)?.contentHash === key.contentHash) found.add(chunkKeyId(key));
      }
      return found;
    },

    async write(space: EmbeddingSpace, rows: VectorRow[]): Promise<WriteResult> {
      // Validate the whole batch first so a bad row stores nothing.
      for (const row of rows) {
        if (row.vector.length !== space.dimensions) {
          throw new Error(`width mismatch: space ${space.fingerprint.slice(0, 12)} holds ${space.dimensions}-dim vectors, row ${row.itemId}#${row.chunkIndex} has ${row.vector.length}`);
        }
        if (!row.vector.every(Number.isFinite)) throw new Error(`non-finite value in vector of row ${row.itemId}#${row.chunkIndex}`);
      }
      const items = itemsOf(space, true)!;
      const result: WriteResult = { inserted: 0, conflicts: 0 };
      for (const row of rows) {
        let chunks = items.get(row.itemId);
        if (!chunks) items.set(row.itemId, (chunks = new Map()));
        if (chunks.get(row.chunkIndex)?.contentHash === row.contentHash) {
          result.conflicts++;
          continue;
        }
        chunks.set(row.chunkIndex, copy(row));
        result.inserted++;
      }
      return result;
    },

    async delete(space: EmbeddingSpace, itemIds: string[]): Promise<number> {
      const items = itemsOf(space, false);
      let removed = 0;
      for (const id of new Set(itemIds)) {
        removed += items?.get(id)?.size ?? 0;
        items?.delete(id);
      }
      return removed;
    },

    async truncate(space: EmbeddingSpace, itemId: string, fromChunkIndex: number): Promise<number> {
      checkFromIndex(fromChunkIndex);
      const items = itemsOf(space, false);
      const chunks = items?.get(itemId);
      if (!chunks) return 0;
      let removed = 0;
      for (const index of [...chunks.keys()]) {
        if (index >= fromChunkIndex) {
          chunks.delete(index);
          removed++;
        }
      }
      if (chunks.size === 0) items!.delete(itemId);
      return removed;
    },

    rows(space: EmbeddingSpace): VectorRow[] {
      const items = itemsOf(space, false);
      if (!items) return [];
      return [...items.values()].flatMap((chunks) => [...chunks.values()].sort((a, b) => a.chunkIndex - b.chunkIndex).map(copy));
    },
  };
}
