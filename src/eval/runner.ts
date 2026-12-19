import type { SourceItem } from '../types';
import { gradesOf, mrr, ndcgAtK, recallAtK, type Relevance } from './metrics';

export interface EvalCase {
  id: string;
  query: string;
  /** Relevant ids (binary) or id to grade (graded; 0 = judged not relevant). */
  relevant: Relevance;
}

export interface EvalOptions {
  cases: readonly EvalCase[];
  /** Ranked ids for a query, best first. Supplied by the caller. */
  search: (query: string) => Promise<string[]>;
  k: number;
}

export interface CaseResult {
  id: string;
  query: string;
  retrieved: string[];
  recall: number;
  reciprocalRank: number;
  ndcg: number;
  /** Wall time of the search call. */
  ms: number;
}

export interface EvalReport {
  k: number;
  cases: CaseResult[];
  aggregate: { n: number; recall: number; mrr: number; ndcg: number };
}

const mean = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length);

/** Run every case through `search` (one at a time) and score it at `k`. */
export async function runEval({ cases, search, k }: EvalOptions): Promise<EvalReport> {
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate eval case id "${c.id}"`);
    ids.add(c.id);
    if (gradesOf(c.relevant).size === 0) throw new Error(`eval case "${c.id}" has no relevant document`);
  }
  // Validates k before any search runs.
  recallAtK([], ['_'], k);

  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = performance.now();
    const retrieved = await search(c.query);
    const ms = performance.now() - started;
    results.push({
      id: c.id,
      query: c.query,
      retrieved,
      recall: recallAtK(retrieved, c.relevant, k),
      reciprocalRank: mrr(retrieved, c.relevant, k),
      ndcg: ndcgAtK(retrieved, c.relevant, k),
      ms,
    });
  }
  return {
    k,
    cases: results,
    aggregate: {
      n: results.length,
      recall: mean(results.map((r) => r.recall)),
      mrr: mean(results.map((r) => r.reciprocalRank)),
      ndcg: mean(results.map((r) => r.ndcg)),
    },
  };
}

export interface Leak {
  caseId: string;
  /** Relevant documents whose text contains the query verbatim. */
  documentIds: string[];
}

const normalise = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Flag cases whose query appears verbatim (case and whitespace folded) in one of their
 * relevant documents. Such a case measures string matching, not retrieval; the
 * chatgpt-index gold set used conversation titles as queries and leaked this way.
 * Relevant ids missing from the corpus are not flagged.
 */
export function leakageCheck(
  cases: readonly EvalCase[],
  corpus: Iterable<Pick<SourceItem, 'id' | 'text'>> | Readonly<Record<string, string>>
): Leak[] {
  const texts = new Map<string, string>();
  if (Symbol.iterator in corpus) {
    for (const doc of corpus as Iterable<Pick<SourceItem, 'id' | 'text'>>) texts.set(doc.id, normalise(doc.text));
  } else {
    for (const [id, text] of Object.entries(corpus)) texts.set(id, normalise(text));
  }
  const leaks: Leak[] = [];
  for (const c of cases) {
    const q = normalise(c.query);
    if (q === '') continue;
    const documentIds = [...gradesOf(c.relevant).keys()].filter((id) => texts.get(id)?.includes(q));
    if (documentIds.length > 0) leaks.push({ caseId: c.id, documentIds });
  }
  return leaks;
}

export interface RandomizationResult {
  /** mean(a) - mean(b). */
  meanDifference: number;
  /** Two-sided p-value, (count + 1) / (iterations + 1). */
  pValue: number;
  iterations: number;
}

/** mulberry32: small seeded PRNG so a test result can be reproduced. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired randomization (sign-flip permutation) test on per-case scores of two runs over
 * the same cases, in the same order (Smucker, Allan and Carterette 2007). Each iteration
 * flips the sign of every paired difference with probability 1/2; the p-value is the share
 * of iterations whose |mean difference| is at least the observed one.
 */
export function pairedRandomizationTest(
  a: readonly number[],
  b: readonly number[],
  { iterations = 10000, seed = 1 }: { iterations?: number; seed?: number } = {}
): RandomizationResult {
  if (a.length !== b.length) throw new RangeError(`runs differ in length: ${a.length} vs ${b.length}`);
  if (a.length === 0) throw new RangeError('runs are empty');
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError(`iterations must be a positive integer, got ${iterations}`);
  }
  const diffs = a.map((x, i) => x - b[i]!);
  if (!diffs.every(Number.isFinite)) throw new RangeError('scores must be finite numbers');
  const observed = Math.abs(mean(diffs));
  // Tolerance so that float noise does not make an equal permuted mean count as smaller.
  const threshold = observed - 1e-12;
  const random = mulberry32(seed);
  let count = 0;
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    for (const d of diffs) sum += random() < 0.5 ? -d : d;
    if (Math.abs(sum / diffs.length) >= threshold) count++;
  }
  return { meanDifference: mean(diffs), pValue: (count + 1) / (iterations + 1), iterations };
}
