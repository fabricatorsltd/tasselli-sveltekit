import { createRawSnippet, tick } from 'svelte';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import ChangePasswordHost from '../test/ChangePasswordHost.svelte';
import { anonymous, authenticated, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import { kitMessagesIt } from './messages-it.js';
import type { UiConfig } from './context.js';
import type { ChangePasswordProps } from './props.js';

const saved = (value: Record<string, unknown> = { restrictionLifted: false, otherSessionsRevoked: 0 }) => ({ state: null, value });
const fresh = authenticated({
  accountChange: { mode: 'freshFactor', removalLevel: 'multiFactor', maximumAgeSeconds: 300 },
  factors: { password: true, totp: true, passkeys: 0, recoveryCodes: true },
  stepUp: { assurance: 'multiFactor', methods: ['totp'] },
  reauthentication: { password: false, providers: [] },
});
const alertText = () => screen.getAllByRole('alert').map((element) => element.textContent).join('');
const status = () => [...document.querySelectorAll('.kit-change-password .kit-feedback__status')].map((element) => element.textContent).join('');
const current = () => screen.getByLabelText('Current password') as HTMLInputElement;
const next = () => screen.getByLabelText('New password') as HTMLInputElement;
const submit = () => screen.getByRole('button', { name: 'Change password' });

async function mount(client: FakeClient, form: ChangePasswordProps = {}, extra: { dialog?: boolean; config?: UiConfig } = {}) {
  render(ChangePasswordHost, { props: { config: { client, ...extra.config }, form, dialog: extra.dialog } });
  const user = userEvent.setup();
  await screen.findByLabelText('Current password');
  return { user, send: async (old = 'old-password', replacement = 'a-new-password') => {
    await user.type(current(), old);
    await user.type(next(), replacement);
    await user.keyboard('{Enter}');
  } };
}

describe('ChangePassword', () => {
  it('sends the two passwords once, forgets them, says that other devices were signed out and tells the product', async () => {
    const client = fakeClient({ '/password/change': saved({ restrictionLifted: false, otherSessionsRevoked: 2 }) }, authenticated());
    const onChanged = vi.fn();
    const { send } = await mount(client, { onChanged });
    expect([current().autocomplete, next().autocomplete, current().type, next().type]).toEqual(['current-password', 'new-password', 'password', 'password']);
    expect(screen.getByText('At least 12 characters, at most 128.')).toBeTruthy();
    expect(client.calls).toEqual([]);
    await send();
    await waitFor(() => expect(status()).toBe('Your password is changed. Your other devices were signed out.'));
    expect(client.calls).toEqual([{ path: '/password/change', body: { currentPassword: 'old-password', newPassword: 'a-new-password' }, method: 'POST' }]);
    expect(onChanged).toHaveBeenCalledExactlyOnceWith({ restrictionLifted: false, otherSessionsRevoked: true });
    expect(screen.queryByLabelText('Current password')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Change your password' }));
  });

  it('asks for both passwords before it sends anything, and puts the focus on the first one missing', async () => {
    const client = fakeClient({}, authenticated());
    const { user } = await mount(client);
    await user.type(current(), 'old-password');
    await user.click(submit());
    await waitFor(() => expect(document.activeElement).toBe(next()));
    expect([current().getAttribute('aria-invalid'), next().getAttribute('aria-invalid')]).toEqual([null, 'true']);
    expect(client.calls).toEqual([]);
  });

  it('points at the password a refusal is about, clears both and gives the focus back', async () => {
    const refusals = [failure('Authentication.InvalidCredentials'), failure('Authentication.PasswordPolicy', { status: 422 })];
    const client = fakeClient({ '/password/change': (_body, attempt) => Promise.reject(refusals[attempt - 1]) }, authenticated());
    const { user, send } = await mount(client);
    await send();
    await waitFor(() => expect(alertText()).toBe('The current password is not right. Try again.'));
    const described = (input: HTMLInputElement) => (input.getAttribute('aria-describedby') ?? '').split(' ').some((id) => document.getElementById(id)?.getAttribute('role') === 'alert' && document.getElementById(id)?.textContent !== '');
    expect([described(current()), described(next()), current().value, next().value]).toEqual([true, false, '', '']);
    await waitFor(() => expect(document.activeElement).toBe(current()));
    await user.type(current(), 'x');
    expect(described(current())).toBe(false);
    await user.clear(current());
    await send();
    await waitFor(() => expect(alertText()).toBe('This password does not meet the rules. Choose another one.'));
    expect([described(current()), described(next())]).toEqual([false, true]);
    expect(document.activeElement).toBe(next());
  });

  it('keeps the words of a product for a refusal', async () => {
    const client = fakeClient({ '/password/change': () => Promise.reject(failure('Authentication.InvalidCredentials')) }, authenticated());
    const { send } = await mount(client, {}, { config: { errorMessage: () => 'Product says no.' } });
    await send();
    await waitFor(() => expect(alertText()).toBe('Product says no.'));
  });

  it('does not say that nothing changed when the answer never arrived', async () => {
    const client = fakeClient({ '/password/change': () => Promise.reject(failure('Bff.NetworkFailure', { status: 0, outcomeUnknown: true })) }, authenticated());
    const { send } = await mount(client);
    await send();
    await waitFor(() => expect(alertText()).toContain('We could not tell whether your password was changed.'));
  });

  const forcedState = (changeRequired: boolean) => authenticated({ password: { changeRequired, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } } });
  const lost = failure('Bff.ResponseInterrupted', { status: 502 });

  it('counts a forced change as done when its answer is lost and the same session no longer has to change', async () => {
    const after = (changeRequired: boolean, id = 's1', restriction: { kind: string } | null = null) => {
      const state = forcedState(changeRequired) as Extract<ReturnType<typeof forcedState>, { status: 'authenticated' }>;
      return { ...state, identity: { ...state.identity, session: { id, assurance: 'primary', restriction } } };
    };
    for (const [state, lifted] of [
      [after(false), true],
      // The host lifts the restriction after the change.
      [after(false, 's1', { kind: 'passwordChangeRequired' }), false],
      [after(true), undefined],
      // Another person signed in from another tab.
      [after(false, 's2'), undefined],
    ] as const) {
      document.body.innerHTML = '';
      const client: FakeClient = fakeClient({ '/password/change': () => (client.setState(state), Promise.reject(lost)) }, after(true));
      const onChanged = vi.fn();
      const { send } = await mount(client, { onChanged });
      await send();
      if (lifted === undefined) await waitFor(() => expect(alertText()).toContain('We could not tell'));
      else await waitFor(() => expect(status()).toBe('Your password is changed.'));
      expect(onChanged.mock.calls).toEqual(lifted === undefined ? [] : [[{ restrictionLifted: lifted, otherSessionsRevoked: false }]]);
      if (lifted !== undefined) expect(alertText()).toBe('');
    }
  });

  it('keeps the form when a later read of the state fails', async () => {
    const client = fakeClient({}, { status: 'unavailable', error: { code: 'Bff.BackendUnavailable', status: 503 }, csrf: 'c' });
    await mount(client, { initialState: authenticated() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByLabelText('Current password')).not.toBeNull();
    expect(screen.queryByText('Something went wrong. Try again.')).toBeNull();
  });

  it('keeps the passwords in their fields until the answer, and then empties them', async () => {
    let held: string[] = [];
    const client = fakeClient({ '/password/change': async () => {
      await tick();
      held = [current().value, next().value];
      throw failure('Authentication.InvalidCredentials');
    } }, authenticated());
    const { send } = await mount(client);
    await send();
    await waitFor(() => expect([current().value, next().value]).toEqual(['', '']));
    expect(held).toEqual(['old-password', 'a-new-password']);
  });

  it('shows no failure of the change when the callback of the product throws', async () => {
    const before = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const thrown = vi.fn();
    process.on('unhandledRejection', thrown);
    try {
      const client = fakeClient({ '/password/change': saved() }, authenticated());
      const { send } = await mount(client, { onChanged: () => { throw new Error('product'); } });
      await send();
      await waitFor(() => expect(status()).toBe('Your password is changed.'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(alertText()).toBe('');
      expect(thrown).toHaveBeenCalledOnce();
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of before) process.on('unhandledRejection', listener);
    }
  });

  it('asks for the second factor first where the host wants one for an account change', async () => {
    const client = fakeClient({ '/step-up/totp': { state: null }, '/step-up/totp/complete': { state: null }, '/password/change': saved() }, fresh);
    const { user, send } = await mount(client, {}, { dialog: true });
    await send();
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is changed.'));
    expect(client.calls.map(({ path, body }) => [path, body])).toEqual([
      ['/step-up/totp', { purpose: 'accountChange' }],
      ['/step-up/totp/complete', { code: '123456' }],
      ['/password/change', { currentPassword: 'old-password', newPassword: 'a-new-password' }],
    ]);
  });

  it('sends nothing when the person closes that verification, and keeps what was typed', async () => {
    const client = fakeClient({ '/password/change': saved() }, fresh);
    const stepUp = vi.fn(async () => false);
    const { send } = await mount(client, {}, { config: { stepUp } });
    await send();
    await waitFor(() => expect(submit().getAttribute('aria-disabled')).toBe('false'));
    expect(stepUp).toHaveBeenCalledExactlyOnceWith({ error: undefined, purpose: 'accountChange', accountChange: { level: 'multiFactor' } });
    expect([client.calls, current().value, next().value, alertText()]).toEqual([[], 'old-password', 'a-new-password', '']);
  });

  it('asks again for the account change when the host refuses the proof, and sends the change once more', async () => {
    const refused = failure('Bff.StepUpRequired', { status: 409 });
    const client = fakeClient({ '/password/change': (_body, attempt) => (attempt === 1 ? Promise.reject(refused) : Promise.resolve(saved())) }, fresh);
    const stepUp = vi.fn(async (_request: unknown) => true);
    const { send } = await mount(client, {}, { config: { stepUp } });
    await send();
    await waitFor(() => expect(status()).toBe('Your password is changed.'));
    expect(stepUp.mock.calls[1]![0]).toEqual({ error: refused, purpose: 'accountChange' });
    expect(client.count('/password/change')).toBe(2);
  });

  it('says why a forced change is asked, and shows no form without a password or a session', async () => {
    const forced = authenticated({ password: { changeRequired: true, policy: { minimumLength: 14, maximumLength: 64, minimumCharacterClasses: 0 } } });
    const client = fakeClient({ '/password/change': saved({ restrictionLifted: true, otherSessionsRevoked: 0 }) }, forced);
    const onChanged = vi.fn();
    const { send } = await mount(client, { onChanged });
    expect(screen.getByRole('note').textContent).toBe('Choose a new password before you go on.');
    expect(screen.getByText('At least 14 characters, at most 64.')).toBeTruthy();
    await send();
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ restrictionLifted: true, otherSessionsRevoked: false }));
    for (const [state, text] of [
      [authenticated({ factors: { password: false, totp: false, passkeys: 1, recoveryCodes: false } }), 'This account has no password, so there is none to change.'],
      [anonymous(), 'Sign in to continue.'],
    ] as const) {
      document.body.innerHTML = '';
      render(ChangePasswordHost, { props: { config: { client: fakeClient({}, state) } } });
      expect(await screen.findByText(text)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
    }
  });

  it('shows a password as text only through the product button, and hides it again to send it', async () => {
    let types: string[] = [];
    const client = fakeClient({ '/password/change': () => ((types = [current().type, next().type]), Promise.reject(failure('Authentication.InvalidCredentials'))) }, authenticated());
    const passwordSuffix = createRawSnippet<[{ name: string; toggle: () => void }]>((control) => ({
      render: () => `<button type="button">Show ${control().name}</button>`,
      setup: (element) => element.addEventListener('click', () => control().toggle()),
    }));
    const { user, send } = await mount(client, { passwordSuffix: passwordSuffix as never });
    await user.click(screen.getByRole('button', { name: 'Show newPassword' }));
    expect([current().type, next().type]).toEqual(['password', 'text']);
    await send();
    await waitFor(() => expect(client.count('/password/change')).toBe(1));
    expect(types).toEqual(['password', 'password']);
  });

  it('speaks Italian', async () => {
    render(ChangePasswordHost, { props: { config: { client: fakeClient({}, authenticated()), messages: kitMessagesIt } } });
    expect(await screen.findByLabelText('Password attuale')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cambia password' })).toBeTruthy();
  });
});
