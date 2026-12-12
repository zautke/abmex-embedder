import { useState } from 'react';
import { Button } from '@abmex/ui-v2';
import type { EmbedReport, EmbedderUiClient, ModelSelection } from '../types';
import { EmbedProgress } from './EmbedProgress';
import { EmbeddingModelPicker } from './EmbeddingModelPicker';
import { EstimateConfirm } from './EstimateConfirm';

export interface EmbedderPanelProps {
  client: EmbedderUiClient;
  /** Called once with the final report of a run. */
  onDone?: (report: EmbedReport) => void;
  className?: string;
}

type Stage =
  | { name: 'pick' }
  | { name: 'estimate'; selection: ModelSelection }
  | { name: 'run'; runId: string; expectedChunks: number };

/**
 * Pick a model, review the estimate and confirm, then watch the run.
 * `client.start` is called from exactly one place: the confirm handler of EstimateConfirm.
 */
export function EmbedderPanel({ client, onDone, className }: EmbedderPanelProps) {
  const [stage, setStage] = useState<Stage>({ name: 'pick' });
  const [selected, setSelected] = useState<ModelSelection | null>(null);
  const [done, setDone] = useState(false);

  if (stage.name === 'estimate') {
    return (
      <div className={className}>
        <EstimateConfirm
          client={client}
          selection={stage.selection}
          onCancel={() => setStage({ name: 'pick' })}
          onConfirm={async (selection, report) => {
            const { runId } = await client.start(selection);
            setDone(false);
            setStage({ name: 'run', runId, expectedChunks: report.toEmbed });
          }}
        />
      </div>
    );
  }

  if (stage.name === 'run') {
    return (
      <div className={className}>
        <EmbedProgress
          client={client}
          runId={stage.runId}
          expectedChunks={stage.expectedChunks}
          onDone={(report) => {
            setDone(true);
            onDone?.(report);
          }}
        />
        {done && (
          <Button variant="outline" onPress={() => setStage({ name: 'pick' })}>
            Embed again
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className={className}>
      <EmbeddingModelPicker client={client} selectedModel={selected} onModelChange={setSelected} />
      <Button variant="solid" isDisabled={!selected} onPress={() => selected && setStage({ name: 'estimate', selection: selected })}>
        Review estimate
      </Button>
    </div>
  );
}
