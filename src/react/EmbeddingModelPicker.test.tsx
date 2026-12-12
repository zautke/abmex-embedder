// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EmbeddingModelPicker } from './EmbeddingModelPicker';
import { makeFakeClient } from './testUtils';

afterEach(cleanup);

async function openList() {
  const trigger = await screen.findByRole('button', { name: /Embedding model/ });
  fireEvent.click(trigger);
  return screen.findByRole('listbox');
}

describe('EmbeddingModelPicker', () => {
  it('shows a loading state, then lists models grouped by provider with dimensions and max tokens', async () => {
    const client = makeFakeClient();
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={() => {}} />);
    expect(screen.getByRole('status').textContent).toMatch(/Loading models/);
    const list = await openList();
    const groups = within(list).getAllByRole('group');
    expect(groups.map((g) => g.getAttribute('aria-label') ?? within(g).getByRole('presentation').textContent)).toEqual(
      expect.arrayContaining(['ollama', 'openai', 'custom'])
    );
    const bge = within(list).getByRole('option', { name: /BGE M3/ });
    expect(bge.textContent).toContain('1024-dim');
    expect(bge.textContent).toContain('8,192 max tokens');
    // A model with no dimensions or token limit shows neither, and is not blank.
    const bare = within(list).getByRole('option', { name: /no-details/ });
    expect(bare.textContent).not.toMatch(/dim|max tokens/);
    expect(client.listModels).toHaveBeenCalledTimes(1);
  });

  it('emits a ModelSelection (provider, modelId, dimensions) when a model is chosen, and does nothing else', async () => {
    const client = makeFakeClient();
    const onModelChange = vi.fn();
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={onModelChange} />);
    const list = await openList();
    fireEvent.click(within(list).getByRole('option', { name: /Text Embedding 3 Small/ }));
    expect(onModelChange).toHaveBeenCalledWith({ provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 });
    expect(client.estimate).not.toHaveBeenCalled();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('omits dimensions from the selection when the model does not report them', async () => {
    const client = makeFakeClient();
    const onModelChange = vi.fn();
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={onModelChange} />);
    const list = await openList();
    fireEvent.click(within(list).getByRole('option', { name: /no-details/ }));
    expect(onModelChange).toHaveBeenCalledWith({ provider: 'custom', modelId: 'no-details' });
  });

  it('is operable from the keyboard: Enter opens, arrows move, Enter selects', async () => {
    const client = makeFakeClient();
    const onModelChange = vi.fn();
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={onModelChange} />);
    const trigger = await screen.findByRole('button', { name: /Embedding model/ });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyUp(trigger, { key: 'Enter' });
    const list = await screen.findByRole('listbox');
    const first = within(list).getAllByRole('option')[0]!;
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: 'Enter' });
    fireEvent.keyUp(first, { key: 'Enter' });
    expect(onModelChange).toHaveBeenCalledTimes(1);
  });

  it('reflects selectedModel in the trigger', async () => {
    const client = makeFakeClient();
    render(
      <EmbeddingModelPicker
        client={client}
        selectedModel={{ provider: 'ollama', modelId: 'embeddinggemma:300m', dimensions: 768 }}
        onModelChange={() => {}}
      />
    );
    const trigger = await screen.findByRole('button', { name: /Embedding model/ });
    await waitFor(() => expect(trigger.textContent).toContain('embeddinggemma:300m'));
  });

  it('works uncontrolled: the choice shows in the trigger without a selectedModel prop', async () => {
    const client = makeFakeClient();
    render(<EmbeddingModelPicker client={client} onModelChange={() => {}} />);
    const list = await openList();
    fireEvent.click(within(list).getByRole('option', { name: /BGE M3/ }));
    const trigger = screen.getByRole('button', { name: /Embedding model/ });
    await waitFor(() => expect(trigger.textContent).toContain('BGE M3'));
  });

  it('shows "No models found" for an empty list', async () => {
    const client = makeFakeClient();
    client.listModels.mockResolvedValue([]);
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={() => {}} />);
    expect(await screen.findByText('No models found')).toBeTruthy();
  });

  it('shows the failure and a retry that lists again (deliberate failure)', async () => {
    const client = makeFakeClient();
    client.listModels.mockRejectedValueOnce(new Error('connection refused'));
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={() => {}} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('connection refused');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Embedding model/ })).toBeTruthy();
    expect(client.listModels).toHaveBeenCalledTimes(2);
  });

  it('disabled disables the trigger', async () => {
    const client = makeFakeClient();
    render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={() => {}} disabled />);
    const trigger = (await screen.findByRole('button', { name: /Embedding model/ })) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });

  it('ignores a list that arrives after unmount', async () => {
    const client = makeFakeClient();
    let resolve!: (m: never[]) => void;
    client.listModels.mockReturnValue(new Promise((r) => (resolve = r)));
    const { unmount } = render(<EmbeddingModelPicker client={client} selectedModel={null} onModelChange={() => {}} />);
    unmount();
    resolve([]);
    await Promise.resolve();
  });
});
