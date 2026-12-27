/**
 * Text chunker, ported from claude-export-viewer's embedder.
 *
 * Token counts are cl100k_base (the encoding text-embedding-3-small uses and the one
 * the cost estimate is denominated in). Every vector in one space shares its chunk
 * settings because they are part of the space fingerprint.
 *
 * Literal special-token text such as "<|endoftext|>" is encoded as ordinary text:
 * js-tiktoken's default encode() throws on it, which used to crash a whole batch on
 * any message that talks about tokenizers.
 */
import { getEncoding, type Tiktoken } from 'js-tiktoken';
import type { Chunk, ChunkOptions } from './types';

export const DEFAULT_MAX_TOKENS = 512;
export const DEFAULT_OVERLAP = 64;
export const ENCODING = 'cl100k_base';
const MIN_MAX_TOKENS = 4;
/** 'tokens' is a sliding token window; 'sentence' and 'paragraph' pack whole units. */
export const CHUNK_STRATEGIES = ['tokens', 'sentence', 'paragraph'] as const;
export type ChunkStrategy = (typeof CHUNK_STRATEGIES)[number];

/** Strategy names used by earlier releases, mapped so their spaces fingerprint identically. */
const STRATEGY_ALIASES: Record<string, ChunkStrategy> = { 'token-window': 'tokens' };

let encoder: Tiktoken | null = null;
const getEncoder = (): Tiktoken => (encoder ??= getEncoding(ENCODING));

/** Encode with no special-token handling: "<|endoftext|>" is plain text. */
const encodeOrdinary = (text: string): number[] => getEncoder().encode(text, [], []);

/** Fill defaults, normalise the strategy name and validate. Throws on invalid settings. */
export function resolveChunkOptions(options: ChunkOptions = {}): Required<ChunkOptions> {
  const raw = options.strategy ?? 'tokens';
  const strategy = STRATEGY_ALIASES[raw] ?? raw;
  if (!(CHUNK_STRATEGIES as readonly string[]).includes(strategy)) {
    throw new Error(`unknown chunk strategy '${raw}' (known: ${CHUNK_STRATEGIES.join(', ')})`);
  }
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlap = options.overlap ?? DEFAULT_OVERLAP;
  // One code point is at most 4 UTF-8 bytes, so at most 4 byte-level tokens: a smaller
  // budget cannot hold every character and would emit U+FFFD.
  if (!Number.isInteger(maxTokens) || maxTokens < MIN_MAX_TOKENS) {
    throw new Error(`maxTokens must be an integer >= ${MIN_MAX_TOKENS}, got ${maxTokens}`);
  }
  if (!Number.isInteger(overlap) || overlap < 0) throw new Error(`overlap must be an integer >= 0, got ${overlap}`);
  if (overlap >= maxTokens) throw new Error(`overlap (${overlap}) must be < maxTokens (${maxTokens})`);
  return { strategy, maxTokens, overlap };
}

type TokenBytes = (token: number) => Uint8Array;

/**
 * Raw bytes of a token. js-tiktoken keeps them in a private `textMap`; null when a
 * future version drops it (edge alignment then falls back to the plain window, and
 * a test pinned to `edgeAlignmentAvailable()` fails loudly on that upgrade).
 */
function tokenBytes(): TokenBytes | null {
  const map = (getEncoder() as unknown as { textMap?: Map<number, Uint8Array> }).textMap;
  return map instanceof Map ? (t) => map.get(t) ?? new Uint8Array(0) : null;
}

export const edgeAlignmentAvailable = (): boolean => tokenBytes() !== null;

const isContinuation = (b: number | undefined): boolean => b !== undefined && (b & 0xc0) === 0x80;

/** True when tokens[start:end] ends inside a multi-byte UTF-8 sequence. */
function endsMidCharacter(tokens: number[], start: number, end: number, bytesOf: TokenBytes): boolean {
  const tail: number[] = [];
  for (let i = end - 1; i >= start && tail.length < 4; i--) {
    const b = bytesOf(tokens[i]!);
    for (let j = b.length - 1; j >= 0 && tail.length < 4; j--) tail.unshift(b[j]!);
  }
  for (let k = tail.length - 1; k >= 0; k--) {
    if (isContinuation(tail[k])) continue;
    const lead = tail[k]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return tail.length - k < need;
  }
  return false;
}

/**
 * Sliding token window, stride = maxTokens - overlap. Window edges are pulled back to
 * code-point boundaries so no chunk contains U+FFFD, loses a character, or exceeds
 * maxTokens. Text whose edges never split a character chunks exactly like a plain
 * token window. Text that fits in one window is returned verbatim.
 */
function chunkTokenWindow(text: string, maxTokens: number, overlap: number): string[] {
  const enc = getEncoder();
  const tokens = encodeOrdinary(text);
  if (tokens.length <= maxTokens) return [text];

  const chunks: string[] = [];
  const bytesOf = tokenBytes();
  let start = 0;
  let prevEnd = 0;
  while (start < tokens.length) {
    if (bytesOf) {
      // Skip leading continuation bytes only where the previous chunk already covered them.
      while (start < prevEnd && isContinuation(bytesOf(tokens[start]!)[0])) start++;
    }
    // The window is measured from the start AFTER the skip: measured from before it, a
    // small window could shrink below one character and decode to U+FFFD.
    let end = Math.min(start + maxTokens, tokens.length);
    const pullBack = () => {
      while (bytesOf && end > start + 1 && endsMidCharacter(tokens, start, end, bytesOf)) end--;
    };
    pullBack();
    let chunk = enc.decode(tokens.slice(start, end));
    // Re-encoding a decoded slice can merge differently; never exceed the budget, and
    // keep the shortened end on a character boundary too.
    while (bytesOf && end > start + 1 && encodeOrdinary(chunk).length > maxTokens) {
      end--;
      pullBack();
      chunk = enc.decode(tokens.slice(start, end));
    }
    chunks.push(chunk);
    if (end >= tokens.length) break;
    prevEnd = end;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

/**
 * Pack whole units (sentences or paragraphs) up to the budget, never splitting one.
 * An oversized unit falls back to a token window over that unit alone. Overlap is
 * carried as trailing units worth about `overlap` tokens, never the whole chunk.
 */
function chunkByUnits(units: string[], maxTokens: number, overlap: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  const joined = (parts: string[]) => parts.join(' ').trim();
  // Measured on the joined text: the joining spaces and merges across unit edges change
  // the count, so a sum of per-unit counts can exceed maxTokens.
  const fits = (parts: string[]) => encodeOrdinary(joined(parts)).length <= maxTokens;

  const flush = (carry: boolean) => {
    if (current.length === 0) return;
    chunks.push(joined(current));
    const carried: string[] = [];
    let carriedTokens = 0;
    if (carry && overlap > 0) {
      for (let i = current.length - 1; i >= 1 && carriedTokens < overlap; i--) {
        carried.unshift(current[i]!);
        carriedTokens += encodeOrdinary(current[i]!).length;
      }
    }
    current = carried;
  };

  for (const unit of units) {
    if (encodeOrdinary(unit).length > maxTokens) {
      flush(false);
      chunks.push(...chunkTokenWindow(unit, maxTokens, overlap));
      continue;
    }
    if (current.length && !fits([...current, unit])) {
      flush(true);
      // Drop carried overlap units until the new unit fits beside them.
      while (current.length && !fits([...current, unit])) current.shift();
    }
    current.push(unit);
  }
  flush(false);
  return chunks.filter((c) => c.length > 0);
}

const SENTENCE_RE = /[^.!?\n]+(?:[.!?]+|\n+|$)/g;

function splitText(text: string, o: Required<ChunkOptions>): string[] {
  if (o.strategy === 'sentence') {
    const sentences = (text.match(SENTENCE_RE) ?? []).map((s) => s.trim()).filter(Boolean);
    return sentences.length ? chunkByUnits(sentences, o.maxTokens, o.overlap) : [text];
  }
  if (o.strategy === 'paragraph') {
    const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return paragraphs.length ? chunkByUnits(paragraphs, o.maxTokens, o.overlap) : [text];
  }
  return chunkTokenWindow(text, o.maxTokens, o.overlap);
}

/** Split text into chunks. Empty or whitespace-only text yields no chunks. */
export function chunkText(text: string, options: ChunkOptions = {}): Chunk[] {
  const o = resolveChunkOptions(options);
  if (!text || !text.trim()) return [];
  return splitText(text, o).map((t, index) => ({ index, text: t, tokens: encodeOrdinary(t).length }));
}

/** cl100k token count; never throws on special-token text. */
export function countTokens(text: string): number {
  return encodeOrdinary(text).length;
}
