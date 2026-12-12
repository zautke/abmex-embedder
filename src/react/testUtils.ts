// Test helpers shared by the React component tests. Not exported from the package.
import { vi } from 'vitest';
import type {
  EmbedEvent,
  EmbedReport,
  EmbedderUiClient,
  EmbeddingSpace,
  EstimateReport,
  ModelInfo,
  ModelSelection,
} from '../types';

export const MODELS: ModelInfo[] = [
  { provider: 'ollama', modelId: 'bge-m3:567m', label: 'BGE M3', dimensions: 1024, maxInputTokens: 8192 },
  { provider: 'ollama', modelId: 'embeddinggemma:300m', dimensions: 768, maxInputTokens: 2048 },
  { provider: 'openai', modelId: 'text-embedding-3-small', label: 'Text Embedding 3 Small', dimensions: 1536, maxInputTokens: 8191 },
  { provider: 'custom', modelId: 'no-details' },
];

export const space: EmbeddingSpace = {
  provider: 'ollama',
  modelId: 'bge-m3:567m',
  dimensions: 1024,
  chunk: { strategy: 'tokens', maxTokens: 512, overlap: 64 },
  prefixes: null,
  contextId: null,
  fingerprint: 'f'.repeat(64),
};

export function estimateReport(over: Partial<EstimateReport> = {}): EstimateReport {
  return {
    space,
    items: 40,
    chunks: 1200,
    toEmbed: 1000,
    tokens: 480000,
    cost: 0.0096,
    currency: 'USD',
    destination: { kind: 'external', host: 'api.openai.com', label: 'OpenAI' },
    ...over,
  };
}

export function embedReport(over: Partial<EmbedReport> = {}): EmbedReport {
  return {
    space,
    items: 40,
    chunks: 1200,
    skipped: 200,
    embedded: 1000,
    inserted: 1000,
    conflicts: 0,
    removed: 0,
    failedBatches: 0,
    failedChunks: 0,
    tokens: 480000,
    ms: 60000,
    failures: {},
    aborted: false,
    ...over,
  };
}

export interface FakeClient extends EmbedderUiClient {
  listModels: ReturnType<typeof vi.fn<() => Promise<ModelInfo[]>>>;
  estimate: ReturnType<typeof vi.fn<(s: ModelSelection) => Promise<EstimateReport>>>;
  start: ReturnType<typeof vi.fn<(s: ModelSelection) => Promise<{ runId: string }>>>;
  unsubscribe: ReturnType<typeof vi.fn<() => void>>;
  subscribe: ReturnType<typeof vi.fn<(runId: string, cb: (e: EmbedEvent) => void) => () => void>>;
  cancel: ReturnType<typeof vi.fn<(runId: string) => Promise<void>>>;
  /** Push an event to the current subscriber. */
  emit(event: EmbedEvent): void;
}

export function makeFakeClient(over: { estimate?: EstimateReport; withCancel?: boolean } = {}): FakeClient {
  let listener: ((e: EmbedEvent) => void) | null = null;
  const unsubscribe = vi.fn<() => void>(() => {
    listener = null;
  });
  const client = {
    listModels: vi.fn(async () => MODELS),
    estimate: vi.fn(async (_s: ModelSelection) => over.estimate ?? estimateReport()),
    start: vi.fn(async (_s: ModelSelection) => ({ runId: 'run-1' })),
    unsubscribe,
    subscribe: vi.fn((_runId: string, cb: (e: EmbedEvent) => void) => {
      listener = cb;
      return unsubscribe;
    }),
    cancel: vi.fn(async (_runId: string) => {}),
    emit(event: EmbedEvent) {
      listener?.(event);
    },
  } as FakeClient;
  if (over.withCancel === false) delete (client as { cancel?: unknown }).cancel;
  return client;
}

/**
 * Run axe-core over a rendered subtree and fail with a readable list of violations.
 * color-contrast needs real layout and styles, which jsdom does not have: it is checked in a browser, not here.
 * `region` is a page-level rule that does not apply to a component.
 */
export async function expectNoAxeViolations(node: Element): Promise<void> {
  const axe = (await import('axe-core')).default;
  const { violations } = await axe.run(node, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n${v.nodes.map((n) => `  ${n.html}`).join('\n')}`).join('\n');
  if (violations.length > 0) throw new Error(`axe found ${violations.length} violation(s):\n${report}`);
}
