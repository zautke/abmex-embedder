// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EmbedderPanel } from './EmbedderPanel';
import { embedReport, makeFakeClient } from './testUtils';

afterEach(cleanup);

async function pick(name: RegExp) {
  fireEvent.click(await screen.findByRole('button', { name: /Embedding model/ }));
  const list = await screen.findByRole('listbox');
  fireEvent.click(within(list).getByRole('option', { name }));
}

describe('EmbedderPanel', () => {
  it('starts on the picker; nothing is estimated or started until asked', async () => {
    const client = makeFakeClient();
    render(<EmbedderPanel client={client} />);
    await screen.findByRole('button', { name: /Embedding model/ });
    expect((screen.getByRole('button', { name: 'Review estimate' }) as HTMLButtonElement).disabled).toBe(true);
    expect(client.estimate).not.toHaveBeenCalled();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('picking a model estimates only after "Review estimate", and still never starts', async () => {
    const client = makeFakeClient();
    render(<EmbedderPanel client={client} />);
    await pick(/Text Embedding 3 Small/);
    expect(client.estimate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    await screen.findByRole('region', { name: /Confirm embedding/ });
    expect(client.estimate).toHaveBeenCalledWith({ provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 });
    expect(client.start).not.toHaveBeenCalled();
    expect(client.subscribe).not.toHaveBeenCalled();
  });

  it('starts exactly once, after the confirm click, then shows progress for the run', async () => {
    const client = makeFakeClient();
    render(<EmbedderPanel client={client} />);
    await pick(/Text Embedding 3 Small/);
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    const confirm = await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    expect(client.start).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(client.subscribe).toHaveBeenCalledTimes(1));
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledWith({ provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 });
    expect(client.subscribe.mock.calls[0]![0]).toBe('run-1');
    expect(screen.getByRole('heading', { name: 'Embedding' })).toBeTruthy();
  });

  it('Cancel on the estimate returns to the picker and starts nothing', async () => {
    const client = makeFakeClient();
    render(<EmbedderPanel client={client} />);
    await pick(/BGE M3/);
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    await screen.findByRole('region', { name: /Confirm embedding/ });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Review estimate' })).toBeTruthy();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('a start failure stays on the estimate with the error and does not subscribe (deliberate failure)', async () => {
    const client = makeFakeClient();
    client.start.mockRejectedValueOnce(new Error('queue full'));
    render(<EmbedderPanel client={client} />);
    await pick(/Text Embedding 3 Small/);
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    expect((await screen.findByRole('alert', {}, { timeout: 2000 })).textContent).toBeTruthy();
    expect(document.body.textContent).toContain('queue full');
    expect(client.subscribe).not.toHaveBeenCalled();
  });

  it('on done calls onDone with the report and offers a fresh run that needs a new confirm', async () => {
    const client = makeFakeClient();
    const onDone = vi.fn();
    render(<EmbedderPanel client={client} onDone={onDone} />);
    await pick(/Text Embedding 3 Small/);
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    await waitFor(() => expect(client.subscribe).toHaveBeenCalled());
    const report = embedReport();
    act(() => client.emit({ type: 'done', report }));
    expect(onDone).toHaveBeenCalledWith(report);
    fireEvent.click(screen.getByRole('button', { name: 'Embed again' }));
    expect(await screen.findByRole('button', { name: 'Review estimate' })).toBeTruthy();
    expect(client.start).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes when the panel unmounts mid-run', async () => {
    const client = makeFakeClient();
    const { unmount } = render(<EmbedderPanel client={client} />);
    await pick(/Text Embedding 3 Small/);
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    await waitFor(() => expect(client.subscribe).toHaveBeenCalled());
    unmount();
    expect(client.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
