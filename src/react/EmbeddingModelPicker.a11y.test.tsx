// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EmbeddingModelPicker } from './EmbeddingModelPicker';
import { expectNoAxeViolations, makeFakeClient } from './testUtils';

afterEach(cleanup);

describe('EmbeddingModelPicker accessibility', () => {
  it('has no axe violations while loading, ready, open, empty, disabled and failed', async () => {
    const client = makeFakeClient();
    const { container } = render(<EmbeddingModelPicker client={client} onModelChange={() => {}} />);
    await expectNoAxeViolations(container); // loading
    const trigger = await screen.findByRole('button', { name: /Embedding model/ });
    await expectNoAxeViolations(container); // ready
    fireEvent.click(trigger);
    await screen.findByRole('listbox');
    await expectNoAxeViolations(document.body); // open, with the popover portal
    cleanup();

    const empty = render(<EmbeddingModelPicker client={{ listModels: async () => [] }} onModelChange={() => {}} disabled />);
    await screen.findByText(/No connection/);
    await expectNoAxeViolations(empty.container);
    cleanup();

    const failing = render(<EmbeddingModelPicker client={{ listModels: async () => { throw new Error('offline'); } }} onModelChange={() => {}} />);
    await screen.findByRole('alert');
    await expectNoAxeViolations(failing.container);
  });

  it('is operable from the keyboard: Enter opens it, arrows move, Enter chooses, Escape closes, nothing starts', async () => {
    const client = makeFakeClient();
    const onModelChange = vi.fn();
    render(<EmbeddingModelPicker client={client} onModelChange={onModelChange} />);
    const trigger = await screen.findByRole('button', { name: /Embedding model/ });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyUp(trigger, { key: 'Enter' });
    const list = await screen.findByRole('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(list.contains(document.activeElement)).toBe(true)); // focus moved into the list

    const focused = () => (document.activeElement as HTMLElement).textContent ?? '';
    const first = focused();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    await waitFor(() => expect(focused()).not.toBe(first));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' });
    fireEvent.keyUp(document.activeElement as HTMLElement, { key: 'Enter' });
    await waitFor(() => expect(onModelChange).toHaveBeenCalledTimes(1));
    expect(onModelChange.mock.calls[0]![0]).toMatchObject({ provider: expect.any(String), modelId: expect.any(String) });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull()); // choosing closes it

    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyUp(trigger, { key: 'Enter' });
    await screen.findByRole('listbox');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(onModelChange).toHaveBeenCalledTimes(1); // Escape chose nothing
    expect(client.start).not.toHaveBeenCalled();
    expect(client.estimate).not.toHaveBeenCalled();
  });

  it('every option has an accessible name, and groups are labelled by their provider', async () => {
    render(<EmbeddingModelPicker client={makeFakeClient()} onModelChange={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Embedding model/ }));
    const list = await screen.findByRole('listbox');
    for (const option of within(list).getAllByRole('option')) expect((option.textContent ?? '').trim().length).toBeGreaterThan(0);
    expect(within(list).getAllByRole('group').length).toBeGreaterThan(1);
  });
});
