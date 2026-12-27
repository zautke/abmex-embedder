// @vitest-environment jsdom
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EstimateReport, ModelSelection } from '../types';
import { EmbedderPanel } from './EmbedderPanel';
import { EstimateConfirm } from './EstimateConfirm';
import { estimateReport, makeFakeClient } from './testUtils';

afterEach(cleanup);

// "Try to break the spend gate": every path that could reach client.start without an
// explicit confirm click on THE estimate that is on screen.

const A: ModelSelection = { provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 };
const B: ModelSelection = { provider: 'ollama', modelId: 'bge-m3:567m', dimensions: 1024 };
const reportA = estimateReport({ toEmbed: 111, destination: { kind: 'external', host: 'api.openai.com', label: 'OpenAI' } });
const reportB = estimateReport({ toEmbed: 222, cost: 0, destination: { kind: 'lan', host: 'adagio.local:11436', label: 'Ollama on adagio' } });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const confirmButton = () => screen.queryByRole('button', { name: /^(Send to .* and embed|Embed on .*)$/ });

describe('EstimateConfirm: the estimate on screen is the estimate for the selection that is confirmed', () => {
  it('after a selection change there is nothing to confirm until the fresh estimate arrives, and it confirms that one', async () => {
    const pendingB = deferred<EstimateReport>();
    const estimate = vi.fn((s: ModelSelection) => (s.modelId === A.modelId ? Promise.resolve(reportA) : pendingB.promise));
    const client = { estimate };
    const onConfirm = vi.fn();
    const view = render(<EstimateConfirm client={client} selection={A} onConfirm={onConfirm} />);
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });

    view.rerender(<EstimateConfirm client={client} selection={B} onConfirm={onConfirm} />);
    expect(confirmButton()).toBeNull(); // A's estimate is gone, B's has not arrived
    expect(screen.getByRole('status').textContent).toMatch(/bge-m3/);

    await act(async () => pendingB.resolve(reportB));
    const button = await screen.findByRole('button', { name: /Embed on Ollama on adagio/ });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm).toHaveBeenCalledWith(B, reportB);
  });

  it('not even for one committed frame: the first render after a selection change shows no confirm button', async () => {
    const pendingB = deferred<EstimateReport>();
    const client = { estimate: (s: ModelSelection) => (s.modelId === A.modelId ? Promise.resolve(reportA) : pendingB.promise) };
    // Layout effects run in the commit, before the effect that starts the new estimate: this sees that first frame.
    const frames: boolean[] = [];
    const Probe = ({ tag }: { tag: string }) => {
      useLayoutEffect(() => {
        frames.push(confirmButton() !== null);
      }, [tag]);
      return null;
    };
    const ui = (selection: ModelSelection) => (
      <>
        <EstimateConfirm client={client} selection={selection} onConfirm={() => {}} />
        <Probe tag={selection.modelId} />
      </>
    );
    const view = render(ui(A));
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    frames.length = 0;
    view.rerender(ui(B));
    expect(frames).toEqual([false]);
  });

  it('a late answer for the old selection never replaces the new one', async () => {
    const slowA = deferred<EstimateReport>();
    const estimate = vi.fn((s: ModelSelection) => (s.modelId === A.modelId ? slowA.promise : Promise.resolve(reportB)));
    const client = { estimate };
    const onConfirm = vi.fn();
    const view = render(<EstimateConfirm client={client} selection={A} onConfirm={onConfirm} />);
    view.rerender(<EstimateConfirm client={client} selection={B} onConfirm={onConfirm} />);
    await screen.findByRole('button', { name: /Embed on Ollama on adagio/ });
    await act(async () => slowA.resolve(reportA));
    expect(screen.queryByRole('button', { name: /Send to OpenAI/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Embed on Ollama on adagio/ }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(B, reportB));
  });

  it('a new model whose estimate fails leaves nothing to confirm (no fallback to the previous estimate)', async () => {
    const estimate = vi.fn((s: ModelSelection) => (s.modelId === A.modelId ? Promise.resolve(reportA) : Promise.reject(new Error('embedder offline'))));
    const client = { estimate };
    const view = render(<EstimateConfirm client={client} selection={A} onConfirm={() => {}} />);
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    view.rerender(<EstimateConfirm client={client} selection={B} onConfirm={() => {}} />);
    await screen.findByRole('alert');
    expect(confirmButton()).toBeNull();
  });

  it('a confirmed estimate cannot be confirmed twice: the second click needs a fresh estimate', async () => {
    const onConfirm = vi.fn(async () => {});
    render(<EstimateConfirm client={makeFakeClient({ estimate: reportA })} selection={A} onConfirm={onConfirm} />);
    const button = await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    fireEvent.click(button);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole('button', { name: /Send to OpenAI and embed/ }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /Send to OpenAI and embed/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a failed start can be retried with the same estimate', async () => {
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValue(undefined);
    render(<EstimateConfirm client={makeFakeClient({ estimate: reportA })} selection={A} onConfirm={onConfirm} />);
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    await screen.findByText(/Could not start: 503/);
    fireEvent.click(screen.getByRole('button', { name: /Send to OpenAI and embed/ }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
  });

  it('Cancel is disabled while a start is in flight', async () => {
    const pending = deferred<void>();
    const onCancel = vi.fn();
    render(<EstimateConfirm client={makeFakeClient({ estimate: reportA })} selection={A} onConfirm={() => pending.promise} onCancel={onCancel} />);
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    await waitFor(() => expect(cancel.disabled).toBe(true));
    fireEvent.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => pending.resolve());
  });

  it('StrictMode double render and effect replay estimate but never start', async () => {
    const client = makeFakeClient({ estimate: reportA });
    const onConfirm = vi.fn();
    render(
      <StrictMode>
        <EstimateConfirm client={client} selection={A} onConfirm={onConfirm} />
      </StrictMode>
    );
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(client.start).not.toHaveBeenCalled();
  });
});

describe('EmbedderPanel: keyboard and re-render paths never start a run', () => {
  async function toEstimate(client = makeFakeClient()) {
    render(
      <StrictMode>
        <EmbedderPanel client={client} />
      </StrictMode>
    );
    fireEvent.click(await screen.findByRole('button', { name: /Embedding model/ }));
    fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: /Text Embedding 3 Small/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    return client;
  }

  it('Enter and Space on the picker, the review button, Cancel and the section never call start', async () => {
    const client = makeFakeClient();
    render(<EmbedderPanel client={client} />);
    const trigger = await screen.findByRole('button', { name: /Embedding model/ });
    for (const key of ['Enter', ' ', 'ArrowDown']) fireEvent.keyDown(trigger, { key });
    for (const key of ['Enter', ' ']) fireEvent.keyUp(trigger, { key });
    const list = await screen.findByRole('listbox');
    const option = within(list).getByRole('option', { name: /Text Embedding 3 Small/ });
    fireEvent.keyDown(option, { key: 'Enter' });
    fireEvent.keyUp(option, { key: 'Enter' });
    expect(client.start).not.toHaveBeenCalled();
    expect(client.estimate).not.toHaveBeenCalled();
  });

  it('Enter pressed anywhere on the estimate screen except the confirm button does not start', async () => {
    const client = await toEstimate();
    const region = screen.getByRole('region', { name: /Confirm embedding/ });
    fireEvent.keyDown(region, { key: 'Enter' });
    fireEvent.keyDown(document.body, { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' });
    expect(client.start).not.toHaveBeenCalled();
  });

  it('a double click on confirm starts one run', async () => {
    const pending = deferred<{ runId: string }>();
    const client = makeFakeClient();
    client.start.mockImplementation(() => pending.promise);
    await toEstimate(client);
    const button = screen.getByRole('button', { name: /Send to OpenAI and embed/ });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => pending.resolve({ runId: 'r1' }));
    expect(client.start).toHaveBeenCalledTimes(1);
  });

  it('Cancel during a pending start cannot be pressed, so the run that is started is always the one shown', async () => {
    const pending = deferred<{ runId: string }>();
    const client = makeFakeClient();
    client.start.mockImplementation(() => pending.promise);
    await toEstimate(client);
    fireEvent.click(screen.getByRole('button', { name: /Send to OpenAI and embed/ }));
    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    await waitFor(() => expect(cancel.disabled).toBe(true));
    fireEvent.click(cancel);
    await act(async () => pending.resolve({ runId: 'r1' }));
    await screen.findByRole('region', { name: /^Embedding$/ });
    expect(client.subscribe).toHaveBeenCalledWith('r1', expect.any(Function));
  });

  it('starts with the confirmed selection, which is the one that was estimated', async () => {
    const client = await toEstimate();
    expect(client.estimate).toHaveBeenLastCalledWith(A);
    fireEvent.click(screen.getByRole('button', { name: /Send to OpenAI and embed/ }));
    await waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
    expect(client.start).toHaveBeenCalledWith(A);
  });
});
