import { useEffect, useRef, useState } from 'react';
import { Button, Heading, StatusDot, Text } from '@abmex/ui-v2';
import type { Destination, EmbedderUiClient, EstimateReport, ModelSelection } from '../types';

export interface EstimateConfirmProps {
  /** The host's client; this component only calls `estimate()`. It can never start a run. */
  client: Pick<EmbedderUiClient, 'estimate'>;
  selection: ModelSelection;
  /**
   * The ONLY way a run begins. Called with the estimated selection after an explicit
   * click on the confirm button; never on render and never when the estimate loads.
   * The second argument is the estimate the user confirmed.
   */
  onConfirm: (selection: ModelSelection, report: EstimateReport) => void | Promise<void>;
  onCancel?: () => void;
  className?: string;
}

/** `key` names the selection an answer belongs to: an answer is only ever shown for the selection on screen. */
type Load =
  | { state: 'loading'; key: string }
  | { state: 'error'; key: string; message: string }
  | { state: 'ready'; key: string; selection: ModelSelection; report: EstimateReport };

const keyOf = (s: ModelSelection) => JSON.stringify([s.provider, s.modelId, s.dimensions ?? null]);

const n = (value: number) => value.toLocaleString('en-US');
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A missing destination is treated as external: the safe reading of "unknown". */
function describeDestination(d: Destination | null) {
  if (d === null) return { external: true, name: 'unknown destination', host: null, button: 'Send to unknown destination and embed' };
  const external = d.kind === 'external';
  return { external, name: d.label, host: d.host, button: external ? `Send to ${d.label} and embed` : `Embed on ${d.label}` };
}

export function EstimateConfirm({ client, selection, onConfirm, onCancel, className }: EstimateConfirmProps) {
  const key = keyOf(selection);
  const [answer, setAnswer] = useState<Load>({ state: 'loading', key });
  const [attempt, setAttempt] = useState(0);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  // The estimate that was confirmed. Confirming it again needs a fresh estimate (a new selection or a retry).
  const [confirmed, setConfirmed] = useState<EstimateReport | null>(null);
  const lock = useRef(false);
  // Derived, not stored: during the render after a selection change the old answer is already stale.
  const load: Load = answer.key === key ? answer : { state: 'loading', key };

  useEffect(() => {
    let live = true;
    const snapshot: ModelSelection = { provider: selection.provider, modelId: selection.modelId, ...(selection.dimensions !== undefined && { dimensions: selection.dimensions }) };
    setAnswer({ state: 'loading', key });
    setConfirmError(null);
    setConfirmed(null);
    client.estimate(snapshot).then(
      (report) => live && setAnswer({ state: 'ready', key, selection: snapshot, report }),
      (err: unknown) => live && setAnswer({ state: 'error', key, message: messageOf(err) })
    );
    return () => {
      live = false;
    };
    // The selection's fields, not its identity, decide when to re-estimate.
  }, [client, selection.provider, selection.modelId, selection.dimensions, attempt]);

  const confirm = async (estimated: ModelSelection, report: EstimateReport) => {
    if (lock.current || confirmed === report) return;
    lock.current = true;
    setConfirming(true);
    setConfirmError(null);
    try {
      await onConfirm(estimated, report);
      setConfirmed(report);
    } catch (err) {
      setConfirmError(messageOf(err));
    } finally {
      lock.current = false;
      setConfirming(false);
    }
  };

  if (load.state === 'loading') {
    return (
      <div role="status" className={className}>
        Estimating the cost of {selection.modelId}…
      </div>
    );
  }
  if (load.state === 'error') {
    return (
      <div className={className}>
        <div role="alert">Could not estimate: {load.message}</div>
        <Button variant="outline" size="sm" onPress={() => setAttempt((x) => x + 1)}>
          Retry
        </Button>
        {onCancel && (
          <Button variant="ghost" size="sm" onPress={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    );
  }

  const { report } = load;
  const dest = describeDestination(report.destination);
  const nothing = report.toEmbed === 0;
  const cost = report.cost === null ? 'Price unknown' : `${report.currency ?? ''} ${report.cost.toFixed(4)}`.trim();

  return (
    <section
      aria-labelledby="abmex-embedder-confirm-title"
      data-destination={dest.external ? 'external' : 'lan'}
      className={[className, dest.external ? 'border-2 border-warning rounded-base p-3' : 'border border-border rounded-base p-3']
        .filter(Boolean)
        .join(' ')}
    >
      <Heading id="abmex-embedder-confirm-title" level={3} size="md">
        Confirm embedding spend
      </Heading>
      <Text as="p">
        {selection.modelId} ({selection.provider}
        {selection.dimensions !== undefined ? `, ${selection.dimensions}-dim` : ''})
      </Text>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt>Items</dt>
        <dd>{n(report.items)}</dd>
        <dt>Chunks</dt>
        <dd>{n(report.chunks)}</dd>
        <dt>Chunks to embed</dt>
        <dd>{n(report.toEmbed)}</dd>
        <dt>Tokens</dt>
        <dd>{n(report.tokens)}</dd>
        <dt>Projected cost</dt>
        <dd>{cost}</dd>
        <dt>Destination</dt>
        <dd>
          <StatusDot tone={dest.external ? 'warning' : 'success'} />{' '}
          <strong>{dest.external ? 'External destination' : 'LAN'}</strong>: {dest.name}
          {dest.host ? ` (${dest.host})` : ''}
        </dd>
      </dl>
      {dest.external && (
        <div role="alert" className="mt-2">
          Chunk text leaves your network and is sent to {dest.name}
          {dest.host ? ` (${dest.host})` : ''}.
        </div>
      )}
      {nothing && (
        <Text as="p">
          Nothing to embed: every chunk is already stored for this model. Running now sends no text; it only removes
          stored rows of items that have become shorter.
        </Text>
      )}
      {confirmError && <div role="alert">Could not start: {confirmError}</div>}
      <div className="mt-3 flex gap-2">
        <Button variant="solid" isDisabled={confirming || confirmed === report} onPress={() => confirm(load.selection, report)}>
          {nothing ? 'Run cleanup only' : dest.button}
        </Button>
        {onCancel && (
          <Button variant="outline" isDisabled={confirming} onPress={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </section>
  );
}
