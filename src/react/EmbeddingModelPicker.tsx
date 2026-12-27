import { useEffect, useMemo, useState } from 'react';
import { Button, Header, ListBox, Select, Text } from '@abmex/ui-v2';
import type { EmbedderUiClient, ModelInfo, ModelSelection } from '../types';

export interface EmbeddingModelPickerProps {
  /** The host's client; the picker only calls `listModels()`. */
  client: Pick<EmbedderUiClient, 'listModels'>;
  /**
   * The chosen model, or null for none. Pass `undefined` (omit it) to let the picker
   * keep the choice itself. Mirrors ModelPicker's `selectedModel`.
   */
  selectedModel?: ModelSelection | null;
  /** Called with the chosen model. Choosing a model never starts anything. */
  onModelChange: (selection: ModelSelection) => void;
  disabled?: boolean;
  className?: string;
}

/** Selection round-trips through "provider::modelId", unique across providers. */
const keyOf = (m: { provider: string; modelId: string }) => `${m.provider}::${m.modelId}`;
const labelOf = (m: ModelInfo) => m.label ?? m.modelId;

function details(m: ModelInfo): string | null {
  const parts: string[] = [];
  if (m.dimensions !== undefined) parts.push(`${m.dimensions}-dim`);
  if (m.maxInputTokens !== undefined) parts.push(`${m.maxInputTokens.toLocaleString('en-US')} max tokens`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; models: ModelInfo[] };

export function EmbeddingModelPicker({ client, selectedModel, onModelChange, disabled = false, className }: EmbeddingModelPickerProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [internal, setInternal] = useState<ModelSelection | null>(null);
  const selected = selectedModel !== undefined ? selectedModel : internal;

  useEffect(() => {
    let live = true;
    setLoad({ state: 'loading' });
    client.listModels().then(
      (models) => live && setLoad({ state: 'ready', models }),
      (err: unknown) => live && setLoad({ state: 'error', message: err instanceof Error ? err.message : String(err) })
    );
    return () => {
      live = false;
    };
  }, [client, attempt]);

  const groups = useMemo(() => {
    if (load.state !== 'ready') return [];
    // Group by provider, keeping first-seen provider order; sort models by label within a group.
    const byProvider = new Map<string, ModelInfo[]>();
    for (const m of load.models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    return [...byProvider].map(([provider, models]) => ({
      provider,
      models: [...models].sort((a, b) => labelOf(a).localeCompare(labelOf(b))),
    }));
  }, [load]);

  if (load.state === 'loading') {
    return (
      <div role="status" className={className}>
        Loading models…
      </div>
    );
  }
  if (load.state === 'error') {
    return (
      <div className={className}>
        <div role="alert">Could not list models: {load.message}</div>
        <Button variant="outline" size="sm" onPress={() => setAttempt((n) => n + 1)}>
          Retry
        </Button>
      </div>
    );
  }
  if (load.models.length === 0) {
    return (
      <div role="status" className={className}>
        {disabled ? 'No connection. Configure a provider in Settings.' : 'No models found'}
      </div>
    );
  }

  const handleChange = (key: unknown) => {
    if (typeof key !== 'string') return;
    const info = load.models.find((m) => keyOf(m) === key);
    if (!info) return;
    const selection: ModelSelection = { provider: info.provider, modelId: info.modelId };
    if (info.dimensions !== undefined) selection.dimensions = info.dimensions;
    setInternal(selection);
    onModelChange(selection);
  };

  return (
    <Select
      aria-label="Embedding model"
      className={className}
      placeholder="Select an embedding model…"
      selectedKey={selected ? keyOf(selected) : null}
      onSelectionChange={handleChange}
      isDisabled={disabled}
    >
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <Select.ListBox>
          {groups.map((group, index) => (
            // No <Separator>: a listbox group may only contain options, so a divider is a border (axe: aria-required-children).
            <ListBox.Section key={group.provider} className={index > 0 ? 'mt-1 border-t border-border pt-1' : undefined}>
              <Header>{group.provider}</Header>
              {group.models.map((m) => {
                const detail = details(m);
                return (
                  <ListBox.Item key={keyOf(m)} id={keyOf(m)} textValue={labelOf(m)}>
                    <Text slot="label">{labelOf(m)}</Text>
                    {detail && (
                      <Text slot="description" tone="muted" size="sm">
                        {detail}
                      </Text>
                    )}
                  </ListBox.Item>
                );
              })}
            </ListBox.Section>
          ))}
        </Select.ListBox>
      </Select.Popover>
    </Select>
  );
}
