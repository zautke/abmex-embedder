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

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; report: EstimateReport };

const n = (value: number) => value.toLocaleString('en-US');
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A missing destination is treated as external: the safe reading of "unknown". */
function describeDestination(d: Destination | null) {
  if (d === null) return { external: true, name: 'unknown destination', host: null, button: 'Send to unknown destination and embed' };
  const external = d.kind === 'external';
  return { external, name: d.label, host: d.host, button: external ? `Send to ${d.label} and embed` : `Embed on ${d.label}` };
}

export function EstimateConfirm({ client, selection, onConfirm, onCancel, className }: EstimateConfirmProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    let live = true;
    setLoad({ state: 'loading' });
    setConfirmError(null);
    client.estimate(selection).then(
      (report) => live && setLoad({ state: 'ready', report }),
      (err: unknown) => live && setLoad({ state: 'error', message: messageOf(err) })
    );
    return () => {
      live = false;
    };
    // The selection's fields, not its identity, decide when to re-estimate.
  }, [client, selection.provider, selection.modelId, selection.dimensions, attempt]);

  const confirm = async (report: EstimateReport) => {
    if (lock.current) return;
    lock.current = true;
    setConfirming(true);
    setConfirmError(null);
    try {
      await onConfirm(selection, report);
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
      {nothing && <Text as="p">Nothing to embed: every chunk is already stored for this model.</Text>}
      {confirmError && <div role="alert">Could not start: {confirmError}</div>}
      <div className="mt-3 flex gap-2">
        <Button variant="solid" isDisabled={nothing || confirming} onPress={() => confirm(report)}>
          {dest.button}
        </Button>
        {onCancel && (
          <Button variant="outline" onPress={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </section>
  );
}
