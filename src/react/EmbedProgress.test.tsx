// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EmbedProgress } from './EmbedProgress';
import { embedReport, makeFakeClient, space } from './testUtils';
import type { VectorStats } from '../types';

afterEach(cleanup);

const stats: VectorStats = { count: 8, minNorm: 1, maxNorm: 1, meanNorm: 1, nonFinite: 0, zeroVectors: 0 };
const ok = (batch: number, chunks = 100) => ({ type: 'batch.ok' as const, batch, chunks, tokens: chunks * 400, ms: 500, attempts: 1, stats });

function setup(over: { withCancel?: boolean; expectedChunks?: number; onDone?: (r: unknown) => void } = {}) {
  const client = makeFakeClient({ withCancel: over.withCancel });
  let t = 1_000_000;
  const now = () => t;
  const advance = (ms: number) => (t += ms);
  const view = render(
    <EmbedProgress client={client} runId="run-1" now={now} expectedChunks={over.expectedChunks} onDone={over.onDone} />
  );
  return { client, advance, ...view };
}

describe('EmbedProgress', () => {
  it('subscribes to the run once and shows a waiting state before any event', () => {
    const { client } = setup();
    expect(client.subscribe).toHaveBeenCalledTimes(1);
    expect(client.subscribe.mock.calls[0]![0]).toBe('run-1');
    expect(screen.getByRole('status').textContent).toMatch(/Waiting/);
  });

  it('renders batches, chunks embedded and skipped, rate and time remaining from events', () => {
    const { client, advance } = setup({ expectedChunks: 1000 });
    act(() => client.emit({ type: 'start', space }));
    advance(10_000);
    act(() => {
      client.emit(ok(1));
      client.emit(ok(2));
      client.emit({ type: 'progress', items: 10, chunks: 400, embedded: 200, skipped: 100 });
    });
    const live = screen.getByRole('status');
    expect(live.textContent).toContain('200 of 1,000 chunks');
    const text = document.body.textContent ?? '';
    expect(text).toMatch(/Batches done\s*2/);
    expect(text).toMatch(/Chunks embedded\s*200/);
    expect(text).toMatch(/Chunks skipped\s*100/);
    expect(text).toMatch(/Rate\s*20\.0 chunks\/s/);
    expect(text).toMatch(/Time remaining\s*about 40 s/);
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('20');
  });

  it('is indeterminate and gives no time estimate without an expected total', () => {
    const { client, advance } = setup();
    advance(5000);
    act(() => client.emit({ type: 'progress', items: 1, chunks: 50, embedded: 50, skipped: 0 }));
    expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
    expect(document.body.textContent).toMatch(/Time remaining\s*unknown/);
  });

  it('counts retries and failures by class, with the class named in text', () => {
    const { client } = setup();
    act(() => {
      client.emit({ type: 'batch.retry', batch: 3, attempt: 1, delayMs: 500, failure: 'rate_limit', message: '429' });
      client.emit({ type: 'batch.error', batch: 3, chunks: 100, failure: 'rate_limit', message: '429', httpStatus: 429 });
      client.emit({ type: 'batch.error', batch: 4, chunks: 100, failure: 'timeout', message: 'slow', httpStatus: null });
      client.emit({ type: 'batch.error', batch: 5, chunks: 100, failure: 'rate_limit', message: '429', httpStatus: 429 });
    });
    const failures = screen.getByRole('list', { name: 'Failed batches by class' });
    expect(failures.textContent).toContain('rate_limit: 2');
    expect(failures.textContent).toContain('timeout: 1');
    expect(document.body.textContent).toMatch(/Retries\s*1/);
    expect(document.body.textContent).toMatch(/Batches failed\s*3/);
  });

  it('puts progress in an aria-live polite region', () => {
    setup();
    const live = screen.getByRole('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
  });

  it('shows the final report on done, calls onDone once, and unsubscribes', () => {
    const onDone = vi.fn();
    const { client } = setup({ onDone });
    const report = embedReport();
    act(() => client.emit({ type: 'done', report }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith(report);
    expect(screen.getByRole('heading', { name: /Embedding complete/ })).toBeTruthy();
    const text = document.body.textContent ?? '';
    expect(text).toMatch(/Embedded\s*1,000/);
    expect(text).toMatch(/Skipped \(already stored\)\s*200/);
    expect(text).toMatch(/Inserted\s*1,000/);
    expect(text).toMatch(/Tokens\s*480,000/);
    expect(text).toMatch(/Duration\s*60\.0 s/);
    expect(client.unsubscribe).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
  });

  it('a done report with failures says the space is incomplete and lists the classes (deliberate failure)', () => {
    const { client } = setup();
    act(() =>
      client.emit({
        type: 'done',
        report: embedReport({ failedBatches: 2, failedChunks: 150, failures: { timeout: 1, width: 1 } }),
      })
    );
    expect(screen.getByRole('heading', { name: /finished with failures/ })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Failed batches by class' }).textContent).toContain('width: 1');
    expect(document.body.textContent).toMatch(/incomplete/);
  });

  it('an aborted report reads as cancelled, not as success (deliberate abort)', () => {
    const { client } = setup();
    act(() => client.emit({ type: 'done', report: embedReport({ aborted: true, embedded: 300 }) }));
    expect(screen.getByRole('heading', { name: /Embedding cancelled/ })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Embedding complete/ })).toBeNull();
  });

  it('unsubscribes when unmounted mid-run, and ignores events afterwards', () => {
    const { client, unmount } = setup();
    unmount();
    expect(client.unsubscribe).toHaveBeenCalledTimes(1);
    expect(() => client.emit(ok(1))).not.toThrow();
  });

  it('resubscribes for a new runId and drops the old run state', () => {
    const { client, rerender } = setup();
    act(() => client.emit({ type: 'progress', items: 1, chunks: 10, embedded: 10, skipped: 0 }));
    expect(document.body.textContent).toMatch(/Chunks embedded\s*10/);
    rerender(<EmbedProgress client={client} runId="run-2" />);
    expect(client.unsubscribe).toHaveBeenCalledTimes(1);
    expect(client.subscribe).toHaveBeenCalledTimes(2);
    expect(client.subscribe.mock.calls[1]![0]).toBe('run-2');
    expect(screen.getByRole('status').textContent).toMatch(/Waiting/);
  });

  it('Cancel calls client.cancel with the runId and shows cancelling', async () => {
    const { client } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel embedding' }));
    expect(client.cancel).toHaveBeenCalledWith('run-1');
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Cancelling/));
    expect((screen.queryByRole('button', { name: 'Cancel embedding' }) as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
  });

  it('shows a cancel failure and lets the user try again (deliberate failure)', async () => {
    const { client } = setup();
    client.cancel.mockRejectedValueOnce(new Error('no such run'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel embedding' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no such run');
    expect((screen.getByRole('button', { name: 'Cancel embedding' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('has no cancel button when the client cannot cancel', () => {
    setup({ withCancel: false });
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
  });
});
