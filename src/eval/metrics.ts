/**
 * Retrieval metrics over a ranked list of ids and a gold set.
 *
 * The gold set is either a list of relevant ids (binary relevance) or a record of
 * id to grade (graded relevance; a grade of 0 means "judged not relevant").
 *
 * Ranks count DISTINCT ids by first appearance. A search that returns several hits
 * for the same document (for example several chunks of one message) would otherwise
 * be flattered or penalised by its own duplicates. This follows the claude-export-viewer
 * eval code this module was ported from.
 */

export type Relevance = readonly string[] | Readonly<Record<string, number>>;

/** Map of relevant id to grade (> 0 only). Binary lists get grade 1. */
export function gradesOf(relevant: Relevance): Map<string, number> {
  const grades = new Map<string, number>();
  if (Array.isArray(relevant)) {
    for (const id of relevant as readonly string[]) grades.set(id, 1);
    return grades;
  }
  for (const [id, grade] of Object.entries(relevant)) {
    if (!Number.isFinite(grade) || grade < 0) {
      throw new RangeError(`relevance grade for "${id}" must be a finite number >= 0, got ${grade}`);
    }
    if (grade > 0) grades.set(id, grade);
  }
  return grades;
}

function checkK(k: number): void {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);
}

function topDistinct(ranked: readonly string[], k: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ranked) {
    if (out.length >= k) break;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Share of the relevant ids that appear in the top k. 0 when the gold set is empty. */
export function recallAtK(ranked: readonly string[], relevant: Relevance, k: number): number {
  checkK(k);
  const grades = gradesOf(relevant);
  if (grades.size === 0) return 0;
  const found = topDistinct(ranked, k).filter((id) => grades.has(id)).length;
  return found / grades.size;
}

/**
 * Reciprocal rank of one query: 1 / rank of the first relevant id, or 0 when none
 * is retrieved within `k` (default: the whole list). Mean it over queries for MRR.
 */
export function mrr(ranked: readonly string[], relevant: Relevance, k: number = Number.MAX_SAFE_INTEGER): number {
  checkK(k);
  const grades = gradesOf(relevant);
  const top = topDistinct(ranked, k);
  const i = top.findIndex((id) => grades.has(id));
  return i < 0 ? 0 : 1 / (i + 1);
}

/**
 * Normalised discounted cumulative gain at k, with linear gain (gain = grade,
 * discount = log2(rank + 1)), the trec_eval default. Binary relevance uses grade 1.
 * 0 when the gold set is empty.
 */
export function ndcgAtK(ranked: readonly string[], relevant: Relevance, k: number): number {
  checkK(k);
  const grades = gradesOf(relevant);
  if (grades.size === 0) return 0;
  const dcg = topDistinct(ranked, k).reduce((sum, id, i) => sum + (grades.get(id) ?? 0) / Math.log2(i + 2), 0);
  const ideal = [...grades.values()].sort((x, y) => y - x).slice(0, k);
  const idcg = ideal.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0);
  return dcg / idcg;
}
