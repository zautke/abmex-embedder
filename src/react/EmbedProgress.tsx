import { useEffect, useReducer, useRef, useState } from 'react';
import { Button, Heading, ProgressBar, StatusDot, Text } from '@abmex/ui-v2';
import type { EmbedEvent, EmbedReport, EmbedderUiClient, FailureClass } from '../types';

export interface EmbedProgressProps {
  /** The host's client; this component only calls `subscribe()` and, when present, `cancel()`. */
  client: Pick<EmbedderUiClient, 'subscribe' | 'cancel'>;
  runId: string;
  /** Chunks the run is expected to embed (the estimate's `toEmbed`). Enables percent and time remaining. */
  expectedChunks?: number;
  /** Called once with the final report. */
  onDone?: (report: EmbedReport) => void;
  /** Clock, in ms. Defaults to Date.now. */
  now?: () => number;
  className?: string;
}

interface RunState {
  startedAt: number;
  lastEventAt: number;
  batchesOk: number;
  batchesFailed: number;
  retries: number;
  /** Failed batches per class, counted from `batch.error`. */
  failures: Partial<Record<FailureClass, number>>;
  embedded: number;
  skipped: number;
  report: EmbedReport | null;
}

type Action = { type: 'reset'; at: number } | { type: 'event'; event: EmbedEvent; at: number };

const fresh = (at: number): RunState => ({
  startedAt: at,
  lastEventAt: at,
  batchesOk: 0,
  batchesFailed: 0,
  retries: 0,
  failures: {},
  embedded: 0,
  skipped: 0,
  report: null,
});

function reduce(state: RunState, action: Action): RunState {
  if (action.type === 'reset') return fresh(action.at);
  const { event, at } = action;
  const next = { ...state, lastEventAt: at };
  switch (event.type) {
    case 'batch.ok':
      return { ...next, batchesOk: state.batchesOk + 1 };
    case 'batch.retry':
      return { ...next, retries: state.retries + 1 };
    case 'batch.error':
      return {
        ...next,
        batchesFailed: state.batchesFailed + 1,
        failures: { ...state.failures, [event.failure]: (state.failures[event.failure] ?? 0) + 1 },
      };
    case 'progress':
      return { ...next, embedded: event.embedded, skipped: event.skipped };
    case 'done':
      return { ...next, report: event.report };
    default:
      return next;
  }
}

const n = (value: number) => value.toLocaleString('en-US');
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function duration(totalSeconds: number): string {
  const s = Math.round(totalSeconds);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function FailureList({ failures }: { failures: Partial<Record<FailureClass, number>> }) {
  const entries = Object.entries(failures).filter(([, count]) => (count ?? 0) > 0);
  if (entries.length === 0) return null;
  return (
    <ul aria-label="Failed batches by class">
      {entries.map(([failure, count]) => (
        <li key={failure}>
          {failure}: {count}
        </li>
      ))}
    </ul>
  );
}

export function EmbedProgress({ client, runId, expectedChunks, onDone, now = Date.now, ...rest }: EmbedProgressProps) {
  const [state, dispatch] = useReducer(reduce, undefined, () => fresh(now()));
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const nowRef = useRef(now);
  nowRef.current = now;

  useEffect(() => {
    dispatch({ type: 'reset', at: nowRef.current() });
    setCancelling(false);
    setCancelError(null);
    let live = true;
    let off: (() => void) | null = null;
    const unsubscribe = () => {
      const fn = off;
      off = null;
      fn?.();
    };
    off = client.subscribe(runId, (event) => {
      if (!live) return;
      dispatch({ type: 'event', event, at: nowRef.current() });
      if (event.type === 'done') {
        onDoneRef.current?.(event.report);
        unsubscribe();
      }
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [client, runId]);

  const cancel = async () => {
    if (!client.cancel || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      await client.cancel(runId);
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : String(err));
      setCancelling(false);
    }
  };

  const { report } = state;

  if (report) {
    const incomplete = report.failedBatches > 0 || report.failedChunks > 0;
    const title = report.aborted ? 'Embedding cancelled' : incomplete ? 'Embedding finished with failures' : 'Embedding complete';
    const tone = report.aborted || incomplete ? 'warning' : 'success';
    return (
      <section aria-labelledby="abmex-embedder-progress-title" className={rest.className}>
        <Heading id="abmex-embedder-progress-title" level={3} size="md">
          <StatusDot tone={tone} /> {title}
        </Heading>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt>Items</dt>
          <dd>{n(report.items)}</dd>
          <dt>Chunks</dt>
          <dd>{n(report.chunks)}</dd>
          <dt>Embedded</dt>
          <dd>{n(report.embedded)}</dd>
          <dt>Skipped (already stored)</dt>
          <dd>{n(report.skipped)}</dd>
          <dt>Inserted</dt>
          <dd>{n(report.inserted)}</dd>
          <dt>Conflicts</dt>
          <dd>{n(report.conflicts)}</dd>
          <dt>Stale rows removed</dt>
          <dd>{n(report.removed)}</dd>
          <dt>Failed batches</dt>
          <dd>{n(report.failedBatches)}</dd>
          <dt>Failed chunks</dt>
          <dd>{n(report.failedChunks)}</dd>
          <dt>Tokens</dt>
          <dd>{n(report.tokens)}</dd>
          <dt>Duration</dt>
          <dd>{seconds(report.ms)}</dd>
        </dl>
        <FailureList failures={report.failures} />
        {(incomplete || report.aborted) && (
          <Text as="p">The space is incomplete: embed again to resume the missing chunks. Chunks already stored are skipped.</Text>
        )}
      </section>
    );
  }

  const elapsedSec = (state.lastEventAt - state.startedAt) / 1000;
  const rate = elapsedSec > 0 ? state.embedded / elapsedSec : 0;
  const remaining = expectedChunks !== undefined ? Math.max(expectedChunks - state.embedded, 0) : null;
  const eta = remaining !== null && rate > 0 ? duration(remaining / rate) : null;
  const percent = expectedChunks && expectedChunks > 0 ? Math.min(Math.round((state.embedded / expectedChunks) * 100), 100) : null;
  const started = state.embedded > 0 || state.batchesOk > 0 || state.batchesFailed > 0;
  const summary = cancelling
    ? 'Cancelling…'
    : !started
      ? 'Waiting for the first batch…'
      : `Embedded ${n(state.embedded)}${expectedChunks !== undefined ? ` of ${n(expectedChunks)}` : ''} chunks`;

  return (
    <section aria-labelledby="abmex-embedder-progress-title" className={rest.className}>
      <Heading id="abmex-embedder-progress-title" level={3} size="md">
        Embedding
      </Heading>
      <div role="status" aria-live="polite">
        {summary}
      </div>
      {percent !== null ? (
        <ProgressBar aria-label="Embedding progress" value={percent} />
      ) : (
        <ProgressBar aria-label="Embedding progress" isIndeterminate />
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt>Batches done</dt>
        <dd>{n(state.batchesOk)}</dd>
        <dt>Batches failed</dt>
        <dd>{n(state.batchesFailed)}</dd>
        <dt>Retries</dt>
        <dd>{n(state.retries)}</dd>
        <dt>Chunks embedded</dt>
        <dd>{n(state.embedded)}</dd>
        <dt>Chunks skipped</dt>
        <dd>{n(state.skipped)}</dd>
        <dt>Rate</dt>
        <dd>{rate > 0 ? `${rate.toFixed(1)} chunks/s` : 'unknown'}</dd>
        <dt>Time remaining</dt>
        <dd>{eta ? `about ${eta}` : 'unknown'}</dd>
      </dl>
      <FailureList failures={state.failures} />
      {cancelError && <div role="alert">Could not cancel: {cancelError}</div>}
      {client.cancel && (
        <Button variant="outline" isDisabled={cancelling} onPress={cancel}>
          Cancel embedding
        </Button>
      )}
    </section>
  );
}
