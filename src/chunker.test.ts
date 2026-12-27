import { describe, expect, it } from 'vitest';
import {
  CHUNK_STRATEGIES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_OVERLAP,
  chunkText,
  countTokens,
  edgeAlignmentAvailable,
  resolveChunkOptions,
} from './chunker';

const texts = (text: string, o?: Parameters<typeof chunkText>[1]) => chunkText(text, o).map((c) => c.text);

describe('defaults (tokens, 512/64)', () => {
  it('keeps the original parameters', () => {
    expect(DEFAULT_MAX_TOKENS).toBe(512);
    expect(DEFAULT_OVERLAP).toBe(64);
    expect(resolveChunkOptions()).toEqual({ strategy: 'tokens', maxTokens: 512, overlap: 64 });
  });

  it('maps the legacy token-window name to tokens so fingerprints match', () => {
    expect(resolveChunkOptions({ strategy: 'token-window' }).strategy).toBe('tokens');
  });

  it('yields no chunks for empty or whitespace-only text', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText('   \n\t ')).toEqual([]);
  });

  it('returns short text verbatim with index and token count', () => {
    expect(chunkText('hello world')).toEqual([{ index: 0, text: 'hello world', tokens: 2 }]);
  });

  it('splits long text into full windows with stride 448', () => {
    const long = 'word '.repeat(2000);
    const chunks = chunkText(long);
    expect(chunks.length).toBe(Math.ceil((countTokens(long) - 64) / 448));
    for (const c of chunks.slice(0, -1)) expect(c.tokens).toBe(512);
    chunks.forEach((c, i) => {
      expect(c.index).toBe(i);
      expect(c.tokens).toBe(countTokens(c.text));
    });
  });

  it('honours custom size and overlap', () => {
    const chunks = chunkText('word '.repeat(400), { maxTokens: 64, overlap: 8 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(0, -1)) expect(c.tokens).toBe(64);
  });

  it('is deterministic', () => {
    const t = 'alpha beta. '.repeat(500);
    expect(chunkText(t)).toEqual(chunkText(t));
  });
});

describe('invalid options (deliberate failures)', () => {
  it.each([
    [{ maxTokens: 32, overlap: 32 }, /must be </],
    [{ maxTokens: 0 }, /maxTokens/],
    [{ maxTokens: 3, overlap: 0 }, /maxTokens must be an integer >= 4/],
    [{ overlap: -1 }, /overlap/],
    [{ maxTokens: 1.5 }, /maxTokens/],
    [{ strategy: 'semantic' }, /unknown chunk strategy/],
  ])('%o throws', (o, re) => {
    expect(() => chunkText('x '.repeat(100), o)).toThrow(re);
  });
});

describe('special-token text', () => {
  it('chunks and counts literal <|endoftext|> as ordinary text without throwing', () => {
    const text = 'before <|endoftext|> after <|fim_prefix|>';
    expect(countTokens(text)).toBeGreaterThan(5);
    expect(texts(text)).toEqual([text]);
    const long = Array.from({ length: 700 }, (_, i) => `w${i} <|endoftext|>`).join(' ');
    for (const strategy of ['tokens', 'sentence', 'paragraph']) {
      const chunks = chunkText(long, { strategy });
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.map((c) => c.text).join('')).toContain('<|endoftext|>');
    }
  });
});

describe('sentence and paragraph strategies', () => {
  it('packs whole sentences and drops none', () => {
    const joined = texts('First one here. Second one here! Third one here? Fourth one.', {
      strategy: 'sentence', maxTokens: 12, overlap: 0,
    }).join(' ');
    for (const w of ['First', 'Second', 'Third', 'Fourth']) expect(joined).toContain(w);
  });

  it('falls back to a token window for an oversized sentence', () => {
    const chunks = chunkText('word '.repeat(600), { strategy: 'sentence', maxTokens: 100, overlap: 10 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(100);
  });

  it('keeps pending sentences when an oversized one follows', () => {
    const t = `Keepme short sentence. ${'filler '.repeat(300)}`;
    expect(texts(t, { strategy: 'sentence', maxTokens: 100, overlap: 10 }).join(' ')).toContain('Keepme');
  });

  it('splits paragraphs and terminates when overlap is close to the budget', () => {
    const t = Array.from({ length: 30 }, (_, i) => `Para ${i} with some words in it.`).join('\n\n');
    const chunks = chunkText(t, { strategy: 'paragraph', maxTokens: 20, overlap: 18 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThan(200);
  });
});

describe('multi-byte text at window edges', () => {
  const samples = { hebrew: 'רוזיליה, כולל תבשילים מסורתיים. ', cjk: '漢字仮名交じり文の例です。中文测试。 ', emoji: '👨‍👩‍👧‍👦🎉🧑🏽‍💻🚀 ' };
  for (const [name, unit] of Object.entries(samples)) {
    for (const overlap of [64, 0]) {
      it(`${name}, overlap ${overlap}: no U+FFFD, within budget, nothing lost`, () => {
        for (let shift = 0; shift < 3; shift++) {
          const text = 'a'.repeat(shift) + Array.from({ length: 300 }, (_, i) => `${i} ${unit}`).join('');
          const chunks = chunkText(text, { maxTokens: 512, overlap });
          expect(chunks.length).toBeGreaterThan(1);
          for (const c of chunks) {
            expect(c.text).not.toContain('�');
            expect(c.tokens).toBeLessThanOrEqual(512);
          }
          if (overlap === 0) expect(chunks.map((c) => c.text).join('')).toBe(text);
        }
      });
    }
  }
});

it('the installed tokenizer still exposes token bytes for edge alignment', () => {
  expect(edgeAlignmentAvailable()).toBe(true);
});

// Property check over adversarial Unicode (emoji, ZWJ sequences, astral letters, combining
// marks, CJK, special-token text) at small budgets, where window edges hit multi-token
// characters most often. Found two defects: a window measured from before the
// continuation-byte skip decoded to U+FFFD, and sentence/paragraph chunks exceeded
// maxTokens because unit counts were summed instead of measuring the joined text.
it('never emits U+FFFD, never exceeds maxTokens, and counts tokens exactly', () => {
  let seed = 999;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const alphabet = ['a', ' ', '\n', '.', 'é', '日本', '😀', '👩‍👩‍👧', '\u0301', '<|endoftext|>', '!', '\t', 'ß', '𝔘', '\n\n'];
  const bad: unknown[] = [];
  for (let n = 0; n < 200 && bad.length === 0; n++) {
    let text = '';
    for (let i = Math.floor(rnd() * 80); i > 0; i--) text += alphabet[Math.floor(rnd() * alphabet.length)];
    const maxTokens = 4 + Math.floor(rnd() * 8);
    const overlap = Math.floor(rnd() * maxTokens);
    for (const strategy of CHUNK_STRATEGIES) {
      for (const c of chunkText(text, { strategy, maxTokens, overlap })) {
        if (c.text.includes('\uFFFD') || c.tokens > maxTokens || c.tokens !== countTokens(c.text)) bad.push({ text, strategy, maxTokens, overlap, c });
      }
    }
  }
  expect(bad).toEqual([]);
}, 30_000);
