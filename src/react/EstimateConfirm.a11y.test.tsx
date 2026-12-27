// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EstimateConfirm } from './EstimateConfirm';
import { estimateReport, expectNoAxeViolations, makeFakeClient } from './testUtils';

afterEach(cleanup);

const sel = { provider: 'openai', modelId: 'text-embedding-3-small', dimensions: 1536 };

describe('EstimateConfirm accessibility', () => {
  it('has no axe violations in any state: loading, external, LAN, unknown destination, nothing to embed, failed', async () => {
    const states = [
      { name: 'external', estimate: estimateReport(), ready: /Send to OpenAI and embed/ },
      { name: 'lan', estimate: estimateReport({ destination: { kind: 'lan', host: 'adagio.local:11436', label: 'Ollama on adagio' }, cost: 0 }), ready: /Embed on Ollama on adagio/ },
      { name: 'unknown', estimate: estimateReport({ destination: null, cost: null, currency: null }), ready: /Send to unknown destination/ },
      { name: 'nothing', estimate: estimateReport({ toEmbed: 0 }), ready: /Run cleanup only/ },
    ];
    for (const s of states) {
      const { container } = render(<EstimateConfirm client={makeFakeClient({ estimate: s.estimate })} selection={sel} onConfirm={() => {}} onCancel={() => {}} />);
      await expectNoAxeViolations(container); // loading
      await screen.findByRole('button', { name: s.ready });
      await expectNoAxeViolations(container);
      cleanup();
    }
    const failing = render(<EstimateConfirm client={{ estimate: async () => { throw new Error('offline'); } }} selection={sel} onConfirm={() => {}} onCancel={() => {}} />);
    await screen.findByRole('alert');
    await expectNoAxeViolations(failing.container);
    cleanup();

    const startFails = render(<EstimateConfirm client={makeFakeClient()} selection={sel} onConfirm={async () => { throw new Error('503'); }} />);
    fireEvent.click(await screen.findByRole('button', { name: /Send to OpenAI and embed/ }));
    await screen.findByText(/Could not start: 503/);
    await expectNoAxeViolations(startFails.container);
  });

  it('the confirm and cancel buttons work from the keyboard, and nothing else does', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<EstimateConfirm client={makeFakeClient()} selection={sel} onConfirm={onConfirm} onCancel={onCancel} />);
    const confirm = await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    // Both are real buttons in the tab order, confirm first.
    for (const b of [confirm, cancel]) expect(b.tagName).toBe('BUTTON');
    expect(confirm.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(Number(confirm.getAttribute('tabindex') ?? 0)).toBeLessThanOrEqual(0);

    // Cancel by Space
    cancel.focus();
    fireEvent.keyDown(cancel, { key: ' ' });
    fireEvent.keyUp(cancel, { key: ' ' });
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onConfirm).not.toHaveBeenCalled();

    // Keys on the section or the body never confirm
    fireEvent.keyDown(screen.getByRole('region'), { key: 'Enter' });
    fireEvent.keyUp(screen.getByRole('region'), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();

    // Confirm by Enter
    confirm.focus();
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Enter' });
    fireEvent.keyUp(confirm, { key: 'Enter' });
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
  });

  it('a disabled confirm cannot be activated from the keyboard (start in flight)', async () => {
    const onConfirm = vi.fn(() => new Promise<void>(() => {}));
    render(<EstimateConfirm client={makeFakeClient({ estimate: estimateReport() })} selection={sel} onConfirm={onConfirm} />);
    const confirm = (await screen.findByRole('button', { name: /Send to OpenAI and embed/ })) as HTMLButtonElement;
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.disabled).toBe(true));
    fireEvent.keyDown(confirm, { key: 'Enter' });
    fireEvent.keyUp(confirm, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
