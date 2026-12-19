// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EmbedProgress } from './EmbedProgress';
import { embedReport, expectNoAxeViolations, makeFakeClient } from './testUtils';

afterEach(cleanup);

describe('EmbedProgress accessibility', () => {
  it('has no axe violations while waiting, running, failing, and when finished complete, incomplete or cancelled', async () => {
    const client = makeFakeClient();
    const { container } = render(<EmbedProgress client={client} runId="r" expectedChunks={100} />);
    await expectNoAxeViolations(container); // waiting
    act(() => client.emit({ type: 'batch.retry', batch: 1, attempt: 1, delayMs: 10, failure: 'rate_limit', message: 'slow down' }));
    act(() => client.emit({ type: 'batch.error', batch: 2, chunks: 4, failure: 'server', message: 'boom', httpStatus: 500 }));
    act(() => client.emit({ type: 'progress', items: 3, chunks: 30, embedded: 30, skipped: 0 }));
    await expectNoAxeViolations(container); // running with a failure list
    cleanup();

    for (const report of [embedReport(), embedReport({ failedBatches: 2, failedChunks: 8, failures: { server: 2 } }), embedReport({ aborted: true })]) {
      const c = makeFakeClient();
      const view = render(<EmbedProgress client={c} runId="r" />);
      act(() => c.emit({ type: 'done', report }));
      await expectNoAxeViolations(view.container);
      cleanup();
    }

    const noBar = render(<EmbedProgress client={makeFakeClient({ withCancel: false })} runId="r" />); // indeterminate bar
    await expectNoAxeViolations(noBar.container);
  });

  it('the progress bar is named and exposes its value', async () => {
    const client = makeFakeClient();
    render(<EmbedProgress client={client} runId="r" expectedChunks={100} />);
    act(() => client.emit({ type: 'progress', items: 1, chunks: 50, embedded: 50, skipped: 0 }));
    const bar = screen.getByRole('progressbar', { name: 'Embedding progress' });
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
  });

  it('Cancel embedding works from the keyboard and is announced as cancelling', async () => {
    const client = makeFakeClient();
    render(<EmbedProgress client={client} runId="run-9" />);
    const cancel = screen.getByRole('button', { name: 'Cancel embedding' });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: 'Enter' });
    fireEvent.keyUp(cancel, { key: 'Enter' });
    await waitFor(() => expect(client.cancel).toHaveBeenCalledWith('run-9'));
    expect(screen.getByRole('status').textContent).toMatch(/Cancelling/);
    expect((screen.getByRole('button', { name: 'Cancel embedding' }) as HTMLButtonElement).disabled).toBe(true);
    expect(vi.mocked(client.start)).not.toHaveBeenCalled();
  });
});
