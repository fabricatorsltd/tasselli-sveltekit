import { createRawSnippet } from 'svelte';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LinkPasswordHost from '../test/LinkPasswordHost.svelte';
import { anonymous, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import type { LinkPasswordProps } from './props.js';

const token = `${'s'.repeat(22)}.${'t'.repeat(43)}`;
const saved = { state: anonymous() };
const policy = { '/api/password-policy': { value: { minimumLength: 12, maximumLength: 128 } } };
const alertText = () => screen.getAllByRole('alert').map((element) => element.textContent).join('');
const status = () => [...document.querySelectorAll('.kit-feedback__status')].map((element) => element.textContent).join('');
const field = () => screen.queryByLabelText('New password') as HTMLInputElement | null;
const submit = () => screen.queryByRole('button', { name: 'Save password' });

function mount(client: FakeClient, flow: LinkPasswordProps = {}, extra: { token?: string } = {}) {
  render(LinkPasswordHost, { props: { config: { client }, flow, token: extra.token } });
  return userEvent.setup();
}

const openLink = (address: string) => history.replaceState(null, '', address);
afterEach(() => openLink('/'));

describe('LinkPassword', () => {
  it('takes the token from the fragment, shows the rule and sends nothing until the person submits', async () => {
    openLink(`/reset-password#token=${token}`);
    const client = fakeClient({ '/password-reset/complete': saved }, anonymous(), policy);
    mount(client);
    await waitFor(() => expect(screen.getByText('At least 12 characters, at most 128.')).toBeTruthy());
    expect(location.hash).toBe('');
    expect(client.calls).toEqual([]);
    expect(screen.getByRole('heading').textContent).toBe('Choose a new password');
    expect(field()!.getAttribute('autocomplete')).toBe('new-password');
  });

  it('saves once with the token and the password, then forgets both and tells the product', async () => {
    const client = fakeClient({ '/password-reset/complete': saved }, anonymous(), policy);
    const onDone = vi.fn();
    const user = mount(client, { onDone }, { token });
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
    expect(client.calls).toEqual([{ path: '/password-reset/complete', body: { token, newPassword: 'a good long password' }, method: 'POST' }]);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(field()).toBeNull();
    expect(screen.getByTestId('token').textContent).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading')));
  });

  it('keeps the link in memory after a policy refusal, clears the password and points the field at the reason', async () => {
    const client = fakeClient({
      '/password-reset/complete': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Authentication.PasswordPolicy', { status: 422, source: 'backend' })) : saved),
    });
    const user = mount(client, {}, { token });
    await user.type(field()!, 'short{Enter}');
    await waitFor(() => expect(alertText()).toBe('This password does not meet the rules. Choose another one.'));
    expect(field()!.value).toBe('');
    expect(field()!.getAttribute('aria-describedby')).toContain(screen.getAllByRole('alert')[0]!.id);
    expect(screen.getByTestId('token').textContent).toBe(token);
    await user.type(field()!, 'a');
    expect(field()!.getAttribute('aria-describedby')).not.toContain(screen.getAllByRole('alert')[0]!.id);
    expect(alertText()).toBe('This password does not meet the rules. Choose another one.');
    await user.clear(field()!);
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
    expect(client.calls.map((call) => (call.body as { token: string }).token)).toEqual([token, token]);
  });

  it('keeps the link after a password the BFF finds too long, and says so beside the field', async () => {
    const client = fakeClient({
      '/password-reset/complete': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Bff.PasswordTooLong', { status: 422, params: { field: 'newPassword' } })) : saved),
    });
    const user = mount(client, {}, { token });
    await user.type(field()!, 'long enough for this test{Enter}');
    await waitFor(() => expect(alertText()).toBe('This password is too long. Choose a shorter one.'));
    expect(field()!.getAttribute('aria-describedby')).toContain(screen.getAllByRole('alert')[0]!.id);
    expect(screen.getByTestId('token').textContent).toBe(token);
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
  });

  it.each([
    ['Authentication.PasswordWriteRefused', 409, 'Your password was not changed, and this link cannot be used again. Ask for new instructions.'],
    ['Authentication.InvalidProof', 400, 'This link does not work any more. It may be incomplete, expired or already used. Ask for new instructions.'],
    ['Bff.InvalidInput', 400, 'This link does not work any more. It may be incomplete, expired or already used. Ask for new instructions.'],
    ['Bff.OutcomeUnknown', 409, 'We could not tell whether your password was saved. Try signing in with it; if that does not work, ask for new instructions.'],
  ])('ends after %s: both inputs go and nothing can be sent again', async (code, httpStatus, text) => {
    const client = fakeClient({ '/password-reset/complete': () => Promise.reject(failure(code, { status: httpStatus, source: 'backend' })) });
    const user = mount(client, {}, { token });
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(alertText()).toBe(text));
    expect(field()).toBeNull();
    expect(submit()).toBeNull();
    expect(screen.getByTestId('token').textContent).toBe('');
    expect(client.count('/password-reset/complete')).toBe(1);
  });

  it('keeps the link after another 409, which keeps its own meaning', async () => {
    const client = fakeClient({
      '/password-reset/complete': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Authentication.Conflict', { status: 409, source: 'backend' })) : saved),
    });
    const user = mount(client, {}, { token });
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(alertText()).not.toBe(''));
    expect(field()).not.toBeNull();
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
  });

  it('marks an empty password and sends nothing; ignores a second submit while the first runs', async () => {
    let release!: () => void;
    const client = fakeClient({ '/password-reset/complete': () => new Promise((done) => (release = () => done(saved))) });
    const user = mount(client, {}, { token });
    await user.click(submit()!);
    expect(screen.getByText('Fill in this field.')).toBeTruthy();
    expect(client.calls).toEqual([]);
    await user.type(field()!, 'a');
    expect(screen.queryByText('Fill in this field.')).toBeNull();
    expect(field()!.getAttribute('aria-invalid')).toBeNull();
    await user.clear(field()!);
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(submit()!.getAttribute('aria-disabled')).toBe('true'));
    await user.click(submit()!);
    release();
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
    expect(client.count('/password-reset/complete')).toBe(1);
  });

  it('serves a registration wire: its operation, its password field, a given rule and title, a 204 with no value', async () => {
    openLink('/registration/complete#code=abc');
    const client = fakeClient({ '/registration/complete': { state: null } });
    const user = mount(client, { operation: '/registration/complete', passwordField: 'password', tokenParameter: 'code', rule: { min: 10, max: 64 }, title: 'Finish your registration' });
    expect(screen.getByRole('heading').textContent).toBe('Finish your registration');
    await waitFor(() => expect(screen.getByText('At least 10 characters, at most 64.')).toBeTruthy());
    expect(client.reads).toEqual([]);
    await user.type(field()!, 'a good long password{Enter}');
    await waitFor(() => expect(status()).toBe('Your password is saved. Sign in with it.'));
    expect(client.calls[0]).toEqual({ path: '/registration/complete', body: { token: 'abc', password: 'a good long password' }, method: 'POST' });
  });

  it('reads a token the product check refuses as invalid, and a page without a token as missing', async () => {
    openLink('/reset-password#token=bad');
    const client = fakeClient();
    mount(client, { validateToken: () => false });
    await waitFor(() => expect(alertText()).toContain('This link does not work any more.'));
    expect(field()).toBeNull();
    expect(client.calls).toEqual([]);
  });

  it('says the link is missing when the address has none', async () => {
    openLink('/reset-password');
    mount(fakeClient());
    await waitFor(() => expect(alertText()).toBe('This page needs the link from your email. Open the link from the email again, or ask for new instructions.'));
    expect(field()).toBeNull();
  });
});

describe('LinkPassword: password suffix', () => {
  type Control = { name: string; visible: boolean; toggle: () => void; setVisible: (visible: boolean) => void };
  // A show/hide button of the product's: each click records what the control said, then toggles it.
  function eye(seen: Array<{ name: string; visible: boolean }>) {
    return createRawSnippet<[Control]>((control) => ({
      render: () => `<button type="button" data-testid="eye">Show</button>`,
      setup: (element) => {
        element.addEventListener('click', () => {
          seen.push({ name: control().name, visible: control().visible });
          control().toggle();
        });
      },
    }));
  }

  it('renders the snippet after the new password and switches the input type when it toggles', async () => {
    const seen: Array<{ name: string; visible: boolean }> = [];
    const user = mount(fakeClient(), { passwordSuffix: eye(seen) as never }, { token });
    await waitFor(() => expect(field()).not.toBeNull());
    expect(field()!.autocomplete).toBe('new-password');
    expect(field()!.closest('.kit-field__control')?.querySelector('[data-testid="eye"]')).toBeTruthy();
    await user.click(screen.getByTestId('eye'));
    expect(field()!.type).toBe('text');
    await user.click(screen.getByTestId('eye'));
    expect(field()!.type).toBe('password');
    expect(seen).toEqual([
      { name: 'newPassword', visible: false },
      { name: 'newPassword', visible: true },
    ]);
  });

  it('hides the password as the attempt starts, and after a refusal clears it', async () => {
    let settle!: (value: unknown) => void;
    const client = fakeClient({ '/password-reset/complete': () => new Promise((_done, refuse) => (settle = refuse)) as never });
    const user = mount(client, { passwordSuffix: eye([]) as never }, { token });
    await waitFor(() => expect(field()).not.toBeNull());
    await user.type(field()!, 'short');
    await user.click(screen.getByTestId('eye'));
    expect(field()!.type).toBe('text');
    await user.click(submit()!);
    await waitFor(() => expect(client.count('/password-reset/complete')).toBe(1));
    expect(field()!.type).toBe('password');
    await user.click(screen.getByTestId('eye'));
    expect(field()!.type).toBe('text');
    settle(failure('Authentication.PasswordPolicy', { status: 422, source: 'backend' }));
    await waitFor(() => expect(alertText()).toBe('This password does not meet the rules. Choose another one.'));
    expect(field()!.value).toBe('');
    expect(field()!.type).toBe('password');
  });

  it('renders the password field as before without the snippet', async () => {
    mount(fakeClient(), {}, { token });
    await waitFor(() => expect(field()).not.toBeNull());
    expect(field()!.type).toBe('password');
    expect([...field()!.closest('.kit-field__control')!.children]).toEqual([field()]);
  });
});
