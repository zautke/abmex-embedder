// @vitest-environment jsdom
import { afterEach, describe, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EmbedderPanel } from './EmbedderPanel';
import { embedReport, expectNoAxeViolations, makeFakeClient } from './testUtils';

afterEach(cleanup);

describe('EmbedderPanel accessibility', () => {
  it('has no axe violations on the pick, estimate, run and done screens', async () => {
    const client = makeFakeClient();
    const { container } = render(<EmbedderPanel client={client} />);
    await expectNoAxeViolations(container); // loading models
    fireEvent.click(await screen.findByRole('button', { name: /Embedding model/ }));
    fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: /Text Embedding 3 Small/ }));
    await expectNoAxeViolations(container); // picked

    fireEvent.click(screen.getByRole('button', { name: 'Review estimate' }));
    await screen.findByRole('button', { name: /Send to OpenAI and embed/ });
    await expectNoAxeViolations(container); // estimate

    fireEvent.click(screen.getByRole('button', { name: /Send to OpenAI and embed/ }));
    await screen.findByRole('region', { name: /^Embedding$/ });
    await expectNoAxeViolations(container); // run

    act(() => client.emit({ type: 'done', report: embedReport() }));
    await waitFor(() => screen.getByRole('button', { name: 'Embed again' }));
    await expectNoAxeViolations(container); // done
  });
});
