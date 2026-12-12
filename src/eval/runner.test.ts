import { describe, expect, it } from 'vitest';
import { leakageCheck, pairedRandomizationTest, runEval, type EvalCase } from './runner';

const cases: EvalCase[] = [
  { id: 'q1', query: 'alpha', relevant: ['a'] },
  { id: 'q2', query: 'beta', relevant: { b: 2, c: 1 } },
];

describe('runEval', () => {
  it('scores each case and averages the scores', async () => {
    const results: Record<string, string[]> = { alpha: ['x', 'a'], beta: ['b', 'c'] };
    const report = await runEval({ cases, k: 2, search: async (q) => results[q] ?? [] });

    expect(report.k).toBe(2);
    expect(report.cases.map((c) => c.id)).toEqual(['q1', 'q2']);
    const [q1, q2] = report.cases;
    expect(q1).toMatchObject({ recall: 1, reciprocalRank: 0.5, retrieved: ['x', 'a'] });
    // q1 nDCG = (1/log2(3)) / 1
    expect(q1!.ndcg).toBeCloseTo(1 / Math.log2(3), 12);
    expect(q2).toMatchObject({ recall: 1, reciprocalRank: 1, ndcg: 1 });
    expect(q1!.ms).toBeGreaterThanOrEqual(0);

    expect(report.aggregate.n).toBe(2);
    expect(report.aggregate.recall).toBe(1);
    expect(report.aggregate.mrr).toBe(0.75);
    expect(report.aggregate.ndcg).toBeCloseTo((1 / Math.log2(3) + 1) / 2, 12);
  });

  it('refuses a case with no relevant document', async () => {
    await expect(
      runEval({ cases: [{ id: 'bad', query: 'q', relevant: { a: 0 } }], k: 5, search: async () => [] })
    ).rejects.toThrow(/bad/);
  });

  it('refuses duplicate case ids', async () => {
    await expect(
      runEval({ cases: [cases[0]!, cases[0]!], k: 5, search: async () => [] })
    ).rejects.toThrow(/duplicate/i);
  });

  it('passes search failures through', async () => {
    await expect(
      runEval({ cases, k: 5, search: async () => { throw new Error('search down'); } })
    ).rejects.toThrow('search down');
  });

  it('returns zeros for an empty case list', async () => {
    const report = await runEval({ cases: [], k: 5, search: async () => [] });
    expect(report.aggregate).toEqual({ n: 0, recall: 0, mrr: 0, ndcg: 0 });
  });
});

describe('leakageCheck', () => {
  it('flags a query that appears verbatim in one of its relevant documents', () => {
    const corpus = [
      { id: 'a', text: 'Notes: How To Bake Bread\nfirst, flour' },
      { id: 'b', text: 'unrelated' },
      { id: 'c', text: 'how to bake bread at altitude' },
    ];
    const leaks = leakageCheck(
      [
        // Title used as the query: leaked in a (case and spacing differ) and in c.
        { id: 'title', query: '  how to   bake bread ', relevant: ['a', 'b', 'c'] },
        { id: 'clean', query: 'sourdough starter', relevant: ['a'] },
        // c contains the text but has grade 0, so it is not a relevant document.
        { id: 'graded', query: 'bake bread', relevant: { b: 1, c: 0 } },
      ],
      corpus
    );
    expect(leaks).toEqual([{ caseId: 'title', documentIds: ['a', 'c'] }]);
  });

  it('accepts the corpus as a record of id to text', () => {
    expect(leakageCheck([{ id: 'q', query: 'x', relevant: ['d'] }], { d: 'has x inside' })).toEqual([
      { caseId: 'q', documentIds: ['d'] },
    ]);
  });

  it('ignores relevant ids missing from the corpus and empty queries', () => {
    expect(leakageCheck([{ id: 'q', query: '   ', relevant: ['d'] }], { d: 'text' })).toEqual([]);
    expect(leakageCheck([{ id: 'q', query: 'text', relevant: ['zz'] }], { d: 'text' })).toEqual([]);
  });
});

describe('pairedRandomizationTest', () => {
  it('computes the exact two-sided p-value when every sign flip is enumerable in expectation', () => {
    // Diffs [1, 1, 1, 1]: observed mean 1. Only the all-plus and all-minus sign patterns
    // reach |mean| >= 1, so the true p is 2/16 = 0.125.
    const r = pairedRandomizationTest([1, 1, 1, 1], [0, 0, 0, 0], { iterations: 20000, seed: 7 });
    expect(r.meanDifference).toBe(1);
    expect(r.pValue).toBeGreaterThan(0.11);
    expect(r.pValue).toBeLessThan(0.14);
    expect(r.iterations).toBe(20000);
  });

  it('gives p = 1 for identical runs', () => {
    const r = pairedRandomizationTest([0.2, 0.5], [0.2, 0.5], { iterations: 100, seed: 1 });
    expect(r.meanDifference).toBe(0);
    expect(r.pValue).toBe(1);
  });

  it('gives a small p for a large consistent difference', () => {
    const a = Array.from({ length: 30 }, () => 0.9);
    const b = Array.from({ length: 30 }, (_, i) => 0.1 + (i % 3) * 0.01);
    const r = pairedRandomizationTest(a, b, { iterations: 5000, seed: 3 });
    expect(r.pValue).toBeLessThan(0.001);
  });

  it('is deterministic for a seed', () => {
    const a = [0.1, 0.9, 0.4, 0.7, 0.3];
    const b = [0.2, 0.5, 0.4, 0.6, 0.1];
    const one = pairedRandomizationTest(a, b, { iterations: 1000, seed: 42 });
    const two = pairedRandomizationTest(a, b, { iterations: 1000, seed: 42 });
    expect(one).toEqual(two);
  });

  it('refuses runs of different length, empty runs and bad iteration counts', () => {
    expect(() => pairedRandomizationTest([1], [1, 2])).toThrow(RangeError);
    expect(() => pairedRandomizationTest([], [])).toThrow(RangeError);
    expect(() => pairedRandomizationTest([1], [1], { iterations: 0 })).toThrow(RangeError);
  });
});
