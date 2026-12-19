// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EstimateConfirm } from './EstimateConfirm';
import { estimateReport, makeFakeClient } from './testUtils';

afterEach(cleanup);

const sel = { provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 };

describe('EstimateConfirm', () => {
  it('estimates on render but never confirms or starts anything by itself', async () => {
    const client = makeFakeClient();
    const onConfirm = vi.fn();
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} />);
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    expect(client.estimate).toHaveBeenCalledTimes(1);
    expect(client.estimate).toHaveBeenCalledWith(sel);
    expect(client.start).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('shows chunks, tokens, cost and an external destination, named, with text (not colour) marking it', async () => {
    const client = makeFakeClient();
    render(<EstimateConfirm client={client} selection={sel} onConfirm={() => {}} />);
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    const region = screen.getByRole('region', { name: /Confirm embedding/ });
    expect(region.textContent).toContain('1,200'); // chunks
    expect(region.textContent).toContain('1,000'); // to embed
    expect(region.textContent).toContain('480,000'); // tokens
    expect(region.textContent).toContain('USD 0.0096');
    expect(region.textContent).toContain('External destination');
    expect(region.textContent).toContain('OpenAI');
    expect(region.textContent).toContain('api.openai.com');
    expect(region.getAttribute('data-destination')).toBe('external');
    expect(screen.getByRole('alert').textContent).toMatch(/leaves your network/);
  });

  it('shows a LAN destination as LAN, with no external warning', async () => {
    const client = makeFakeClient({
      estimate: estimateReport({ destination: { kind: 'lan', host: 'adagio.local:11436', label: 'Ollama on adagio' }, cost: 0 }),
    });
    render(<EstimateConfirm client={client} selection={sel} onConfirm={() => {}} />);
    const button = await screen.findByRole('button', { name: /Embed on Ollama on adagio/ });
    expect(button).toBeTruthy();
    const region = screen.getByRole('region', { name: /Confirm embedding/ });
    expect(region.getAttribute('data-destination')).toBe('lan');
    expect(region.textContent).toContain('LAN');
    expect(region.textContent).toContain('adagio.local:11436');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('treats an unknown destination as external', async () => {
    const client = makeFakeClient({ estimate: estimateReport({ destination: null }) });
    render(<EstimateConfirm client={client} selection={sel} onConfirm={() => {}} />);
    await screen.findByRole('button', { name: /Send to unknown destination and embed/ });
    expect(screen.getByRole('region', { name: /Confirm embedding/ }).getAttribute('data-destination')).toBe('external');
    expect(screen.getByRole('alert').textContent).toMatch(/unknown/i);
  });

  it('says so when no price is known', async () => {
    const client = makeFakeClient({ estimate: estimateReport({ cost: null, currency: null }) });
    render(<EstimateConfirm client={client} selection={sel} onConfirm={() => {}} />);
    await screen.findByRole('button', { name: /and embed/ });
    expect(screen.getByRole('region', { name: /Confirm embedding/ }).textContent).toContain('Price unknown');
  });

  it('calls onConfirm with the selection only on an explicit click, and only once', async () => {
    const client = makeFakeClient();
    let release!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((r) => (release = r)));
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} />);
    const button = await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(sel, estimateReport());
    release();
  });

  it('shows a confirm failure and lets the user try again', async () => {
    const client = makeFakeClient({ estimate: estimateReport({ destination: { kind: 'lan', host: null, label: 'Local' } }) });
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error('start refused')).mockResolvedValue(undefined);
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} />);
    fireEvent.click(await screen.findByRole('button', { name: /Embed on Local/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('start refused');
    fireEvent.click(screen.getByRole('button', { name: /Embed on Local/ }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
  });

  it('with nothing to embed, offers a cleanup-only run that still needs an explicit click', async () => {
    const client = makeFakeClient({ estimate: estimateReport({ toEmbed: 0, cost: 0 }) });
    const onConfirm = vi.fn();
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} />);
    await screen.findByText(/Nothing to embed.*sends no text/);
    expect(screen.queryByRole('button', { name: /and embed/ })).toBeNull();
    const button = screen.getByRole('button', { name: 'Run cleanup only' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
  });

  it('has no confirm button while estimating, and shows a retryable error when the estimate fails (deliberate failure)', async () => {
    const client = makeFakeClient();
    client.estimate.mockRejectedValueOnce(new Error('embedder unreachable'));
    const onConfirm = vi.fn();
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} />);
    expect(screen.getByRole('status').textContent).toMatch(/Estimating/);
    expect(screen.queryByRole('button', { name: /and embed/ })).toBeNull();
    expect((await screen.findByRole('alert')).textContent).toContain('embedder unreachable');
    expect(screen.queryByRole('button', { name: /and embed/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: /and embed/ });
    expect(client.estimate).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('re-estimates when the selection changes and ignores the stale answer', async () => {
    const client = makeFakeClient();
    let resolveFirst!: (r: ReturnType<typeof estimateReport>) => void;
    client.estimate.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)));
    const { rerender } = render(<EstimateConfirm client={client} selection={sel} onConfirm={() => {}} />);
    const other = { provider: 'ollama', modelId: 'bge-m3:567m', dimensions: 1024 };
    client.estimate.mockResolvedValueOnce(
      estimateReport({ destination: { kind: 'lan', host: 'h', label: 'Second' }, tokens: 7 })
    );
    rerender(<EstimateConfirm client={client} selection={other} onConfirm={() => {}} />);
    await screen.findByRole('button', { name: /Embed on Second/ });
    resolveFirst(estimateReport({ destination: { kind: 'external', host: 'x', label: 'First' } }));
    await Promise.resolve();
    expect(screen.queryByRole('button', { name: /First/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Embed on Second/ })).toBeTruthy();
  });

  it('Cancel calls onCancel and nothing else', async () => {
    const client = makeFakeClient();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<EstimateConfirm client={client} selection={sel} onConfirm={onConfirm} onCancel={onCancel} />);
    await screen.findByRole('button', { name: /and embed/ });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(client.start).not.toHaveBeenCalled();
  });
});
