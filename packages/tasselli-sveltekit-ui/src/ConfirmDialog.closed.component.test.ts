import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import Host from '../test/Host.svelte';
import { authenticated, failure, fakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import type { CeremonyAnswer } from './ceremony.js';
import type { ConfirmDialogProps } from './confirm.js';

it('sends no confirmable write once the page closed the dialog during the verification', async () => {
  let verified!: (answer: CeremonyAnswer) => void;
  const client = fakeClient({ '/action-confirmations/verify': () => new Promise<CeremonyAnswer>((resolve) => (verified = resolve)) }, authenticated({ features: { actionConfirmation: true } }));
  const challenge = { originalRequestId: 'r1', action: 'project.delete', reason: 'required', resource: { kind: 'project', displayName: 'Acme' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: '2026-12-04T10:05:00.000Z' };
  const action = vi.fn().mockRejectedValueOnce(failure('Bff.ActionConfirmationRequired', { status: 403, challenge })).mockResolvedValue('deleted');
  const confirm = { title: 'Delete?', label: 'Delete', confirmable: true, open: true, action } as ConfirmDialogProps;
  const view = render(Host, { props: { confirm, config: { client } } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm' }).getAttribute('aria-disabled')).toBe('false'));
  await userEvent.setup().click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(client.calls).toHaveLength(1));
  await view.rerender({ confirm: { ...confirm, open: false }, config: { client } });
  verified({ state: null } as CeremonyAnswer);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(action).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Delete' }).getAttribute('aria-busy')).toBeNull();
});
