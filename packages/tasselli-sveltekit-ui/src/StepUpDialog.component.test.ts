import { createRawSnippet } from 'svelte';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import StackHost from '../test/StackHost.svelte';
import StepUpHost from '../test/StepUpHost.svelte';
import { authenticated, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import { currentReturnPath } from './stepup.js';

const ok = { state: null };
const password = authenticated();
const strongIdentity = {
  stepUp: { assurance: 'strong', methods: ['passkey', 'totp'] },
  reauthentication: { password: true, providers: [] },
  factors: { password: true, totp: true, passkeys: 1, recoveryCodes: true },
};
const strong = authenticated(strongIdentity);
const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });

const dialog = () => screen.getByRole('dialog', { name: 'Verify your identity' });
const alert = () => within(dialog()).getByRole('alert');

// A browser with WebAuthn: the dialog offers passkeys only where `supportsPasskeys()` is true.
function stubPasskeys(get: () => Promise<unknown>) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
}

afterEach(() => {
  Reflect.deleteProperty(window, 'PublicKeyCredential');
  Reflect.deleteProperty(window, 'isSecureContext');
  Reflect.deleteProperty(navigator, 'credentials');
});

describe('StepUpDialog', () => {
  it('offers the password, labelled and described, and focuses the field', async () => {
    const client = fakeClient({}, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const modal = await screen.findByRole('dialog', { name: 'Verify your identity' });
    expect(modal.getAttribute('aria-describedby')).toContain('-description');
    const field = await within(modal).findByLabelText(/^Password/);
    expect(field.getAttribute('type')).toBe('password');
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(within(modal).queryByRole('radio')).toBeNull();
  });

  it('verifies with the password and closes', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    const onVerified = vi.fn();
    const onCancel = vi.fn();
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { onVerified, onCancel } } });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/^Password/), 's3cret');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(client.calls).toEqual([{ path: '/reauthentication/password', body: { password: 's3cret' }, method: 'POST' }]);
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('sends a pasted password longer than 128 characters whole', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    const long = 'q'.repeat(300);
    const field = await screen.findByLabelText(/^Password/);
    await user.click(field);
    await user.paste(long);
    expect(field.hasAttribute('maxlength')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(client.calls).toEqual([{ path: '/reauthentication/password', body: { password: long }, method: 'POST' }]));
  });

  it('does not send an empty password and says so beside the field', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const field = await screen.findByLabelText(/^Password/);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.getByText('Fill in this field.')).toBeTruthy());
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(client.calls).toEqual([]);
  });

  it('drops the mark of the empty password as soon as the person types', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    const field = await screen.findByLabelText(/^Password/);
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.getByText('Fill in this field.')).toBeTruthy());
    await user.type(field, 'p');
    expect(screen.queryByText('Fill in this field.')).toBeNull();
    expect(field.getAttribute('aria-invalid')).toBeNull();
  });

  it('submits with Enter in the field', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(client.count('/reauthentication/password')).toBe(1));
  });

  it('keeps the dialog open on a wrong password, says why and clears the field', async () => {
    const client = fakeClient({ '/reauthentication/password': () => Promise.reject(failure('Authentication.InvalidProof', { traceId: 'a'.repeat(32) })) }, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    const field = await screen.findByLabelText(/^Password/);
    await user.type(field, 'wrong');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(alert().textContent).toContain('That code was not accepted'));
    expect((field as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(dialog()).getByText('a'.repeat(32))).toBeTruthy();
  });

  it('uses the product words for a failure when the provider has them', async () => {
    const client = fakeClient({ '/reauthentication/password': () => Promise.reject(failure('Authentication.InvalidProof')) }, password);
    render(StepUpHost, { props: { config: { client, errorMessage: () => 'Product says no.' }, open: true } });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/^Password/), 'x');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(alert().textContent).toBe('Product says no.'));
  });

  it('lets the person choose among methods and sends the authenticator code with the first Verify', async () => {
    const client = fakeClient({ '/step-up/totp': ok, '/step-up/totp/complete': ok }, authenticated({ ...strongIdentity, stepUp: { assurance: 'primary', methods: ['passkey', 'totp'] } }));
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    const group = await screen.findByRole('group', { name: 'Verification method' });
    // jsdom has no WebAuthn, so the passkey is not offered here.
    expect(within(group).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent?.trim())).toEqual(['Password', 'Authenticator app']);
    expect(client.calls).toEqual([]);
    await user.click(within(group).getByRole('radio', { name: 'Authenticator app' }));
    // The challenge begins as the method is chosen, and the field shows with its instruction under the choice.
    const code = await screen.findByLabelText('Authenticator code');
    expect(screen.getByText('Enter the code from your authenticator app.')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Authenticator app' })).toBeTruthy();
    await waitFor(() => expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp']));
    await user.type(code, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp', '/step-up/totp/complete']);
    expect(client.calls[1]).toEqual({ path: '/step-up/totp/complete', body: { code: '123456' }, method: 'POST' });
  });

  it('puts the second factors first when the write or the host asks for one, and keeps the password in the choice', async () => {
    const stepUpAt = (assurance: string) => authenticated({ ...strongIdentity, stepUp: { assurance, methods: ['totp'] } });
    const refused = (reason?: string) => failure('Bff.StepUpRequired', { status: 409, ...(reason ? { params: { reason } } : {}) });
    const order = async (state: ReturnType<typeof authenticated>, error: unknown) => {
      const client = fakeClient({ '/step-up/totp': ok }, state);
      render(StepUpHost, { props: { config: { client }, confirm: { title: 'Delete?', label: 'Delete', shiftSkip: false, action: () => Promise.reject(error) } } });
      await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
      const group = await screen.findByRole('group', { name: 'Verification method' });
      const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
      const names = radios.map((radio) => radio.closest('label')!.textContent!.trim());
      expect(radios[0]!.checked).toBe(true);
      cleanup();
      return names;
    };
    const second = ['Authenticator app', 'Password'];
    const first = ['Password', 'Authenticator app'];
    expect(await order(stepUpAt('primary'), refused('Authentication.StepUpRequired'))).toEqual(second);
    expect(await order(stepUpAt('multiFactor'), refused())).toEqual(second);
    expect(await order(stepUpAt('primary'), refused())).toEqual(first);
    expect(await order(stepUpAt('multiFactor'), refused('Authentication.ReauthenticationRequired'))).toEqual(first);
  });

  it('shows the code field with the instruction for an authenticator-only account and verifies on the first press', async () => {
    const totpOnly = authenticated({ stepUp: { assurance: 'multiFactor', methods: ['totp'] }, reauthentication: { password: false, providers: [] }, factors: { password: false, totp: true, passkeys: 0, recoveryCodes: false } });
    const client = fakeClient({ '/step-up/totp': ok, '/step-up/totp/complete': ok }, totpOnly);
    const onVerified = vi.fn();
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { onVerified } } });
    const user = userEvent.setup();
    const code = await screen.findByLabelText('Authenticator code');
    expect(screen.getByText('Enter the code from your authenticator app.')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Verification method' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(code));
    await waitFor(() => expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp']));
    await user.type(code, '654321{Enter}');
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp', '/step-up/totp/complete']);
  });

  it('shows a failed challenge begin and begins it again on Verify', async () => {
    const totpOnly = authenticated({ stepUp: { assurance: 'multiFactor', methods: ['totp'] }, reauthentication: { password: false, providers: [] }, factors: { password: false, totp: true, passkeys: 0, recoveryCodes: false } });
    let begins = 0;
    const client = fakeClient({ '/step-up/totp': () => (++begins === 1 ? Promise.reject(failure('Bff.NetworkFailure', { status: 0 })) : ok), '/step-up/totp/complete': ok }, totpOnly);
    const onVerified = vi.fn();
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { onVerified } } });
    const user = userEvent.setup();
    await waitFor(() => expect(alert().textContent).toContain('The server could not be reached'));
    await user.type(screen.getByLabelText('Authenticator code'), '654321{Enter}');
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp', '/step-up/totp', '/step-up/totp/complete']);
  });

  it('offers only the methods a request names, the first factor counting as `primary`', async () => {
    const client = fakeClient({}, strong);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const user = userEvent.setup();
    const onlyCode = component.run({ methods: ['totp'] });
    await screen.findByText('Enter the code from your authenticator app.');
    expect(screen.queryByRole('group', { name: 'Verification method' })).toBeNull();
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await onlyCode).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const primary = component.run({ methods: ['primary'] });
    expect(await screen.findByLabelText(/^Password/)).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Verification method' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await primary).toBe(false);
  });

  it('says there is no method when a request names methods the account has none of', async () => {
    const client = fakeClient({}, password);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ methods: ['totp'] });
    expect(await screen.findByText('No verification method is available for this account.')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });

  it('opens for a request that names its methods even with a fresh proof held, since the host judges the proof', async () => {
    const client = fakeClient({}, { ...password, stepUpProof: { expiresAt: new Date(Date.now() + 50_000).toISOString() } });
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ methods: ['primary'] });
    expect(await screen.findByRole('dialog')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });

  it('keeps the code after a wrong code, and begins a new challenge for the next code after an expired one', async () => {
    let attempt = 0;
    const client = fakeClient(
      {
        '/step-up/totp': ok,
        '/step-up/totp/complete': () => (++attempt === 3 ? ok : Promise.reject(failure(attempt === 1 ? 'Authentication.InvalidProof' : 'Bff.ChallengeExpired'))),
      },
      strong,
    );
    const onVerified = vi.fn();
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { onVerified } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Authenticator app' }));
    await user.type(await screen.findByLabelText('Authenticator code'), '111111{Enter}');
    await waitFor(() => expect(alert().textContent).toContain('That code was not accepted'));
    expect((screen.getByLabelText('Authenticator code') as HTMLInputElement).value).toBe('111111');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(alert().textContent).toContain('This step expired'));
    expect((screen.getByLabelText('Authenticator code') as HTMLInputElement).value).toBe('');
    expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp', '/step-up/totp/complete', '/step-up/totp/complete']);
    await user.type(screen.getByLabelText('Authenticator code'), '222222{Enter}');
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.calls.map((call) => call.path)).toEqual(['/step-up/totp', '/step-up/totp/complete', '/step-up/totp/complete', '/step-up/totp', '/step-up/totp/complete']);
  });

  it('runs a passkey ceremony through the browser', async () => {
    const credential = { toJSON: () => ({ id: 'cred' }) };
    const get = vi.fn(async () => credential);
    stubPasskeys(get);
    const client = fakeClient({ '/step-up/passkey': { state: null, value: { publicKey: { challenge: 'AQ' }, expiresAt: 'x' } }, '/step-up/passkey/complete': ok }, strong);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Passkey' }));
    expect(screen.getByText('Use your passkey when the browser asks.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(get).toHaveBeenCalledTimes(1);
    expect(client.calls.at(-1)).toEqual({ path: '/step-up/passkey/complete', body: { credential: { id: 'cred', clientExtensionResults: {} } }, method: 'POST' });
  });

  it('says so when the browser cancels the passkey request', async () => {
    stubPasskeys(async () => Promise.reject(new DOMException('no', 'NotAllowedError')));
    const client = fakeClient({ '/step-up/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } } }, strong);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Passkey' }));
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(alert().textContent).toBe('The passkey request was cancelled or timed out.'));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('says that no method is available and offers only Cancel', async () => {
    const client = fakeClient({}, authenticated({ reauthentication: { password: false, providers: ['google'] }, stepUp: { assurance: 'strong', methods: ['recovery'] } }));
    const onCancel = vi.fn();
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { onCancel } } });
    expect(await screen.findByText('No verification method is available for this account.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Verify' }).getAttribute('aria-disabled')).toBe('true');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('reports a state that could not be read instead of an empty dialog', async () => {
    const client = fakeClient({}, password);
    client.state = async () => Promise.reject(failure('Bff.NetworkFailure'));
    render(StepUpHost, { props: { config: { client }, open: true } });
    await waitFor(() => expect(alert().textContent).toContain('The server could not be reached'));
    expect(screen.queryByText('No verification method is available for this account.')).toBeNull();
  });

  it('keeps its live regions mounted while it loads', async () => {
    const client = fakeClient({}, password);
    render(StepUpHost, { props: { config: { client }, open: true } });
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getByRole('alert')).toBeTruthy();
    expect(within(modal).getByRole('status')).toBeTruthy();
  });

  it('answers run() with true after a verification and false after Cancel', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const user = userEvent.setup();
    const first = component.run();
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    expect(await first).toBe(true);
    const second = component.run();
    await screen.findByLabelText(/^Password/);
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await second).toBe(false);
  });

  it('offers only the password with its own description for a primary request, and every method again afterwards', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, strong);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const user = userEvent.setup();
    const first = component.run({ factor: 'primary' });
    const field = await screen.findByLabelText(/^Password/);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(dialog().textContent).toContain('Enter your password so this session also counts the method you are adding');
    await user.type(field, 'pw{Enter}');
    expect(await first).toBe(true);
    expect(client.calls).toEqual([{ path: '/reauthentication/password', body: { password: 'pw' }, method: 'POST' }]);
    const second = component.run();
    expect(await screen.findByRole('radio', { name: 'Authenticator app' })).toBeTruthy();
    expect(dialog().textContent).toContain('This action needs a recent verification.');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await second).toBe(false);
  });

  describe('a provider (Tasselli 0.33)', () => {
    const providerOnly = authenticated({ factors: { password: false, totp: false, passkeys: 0, recoveryCodes: false }, reauthentication: { password: false, providers: ['google'] } });
    afterEach(() => sessionStorage.clear());

    it('reads no state on mount without a return marker of its own', async () => {
      const client = fakeClient({}, providerOnly);
      const state = vi.spyOn(client, 'state');
      render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'] } } });
      await new Promise((done) => setTimeout(done, 20));
      expect(state).not.toHaveBeenCalled();
    });

    it('is not offered unless the product names it, even when the state lists it', async () => {
      const client = fakeClient({}, providerOnly);
      render(StepUpHost, { props: { config: { client }, open: true } });
      expect(await screen.findByText('No verification method is available for this account.')).toBeTruthy();
    });

    it('is offered for a primary request, begins at the BFF, keeps the return marker with what the asker resumes, and leaves the page', async () => {
      const navigate = vi.fn();
      const client = fakeClient({ '/reauthentication/external/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } }, providerOnly);
      const { component } = render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google', 'microsoft'], providerLabel: (id: string) => (id === 'google' ? 'Google' : id), navigate } } });
      const asked = component.run({ factor: 'primary', resume: { enrollment: 'totp', name: 'Phone' } });
      expect(await within(await screen.findByRole('dialog')).findByText('You will continue at Google and come back here.')).toBeTruthy();
      expect(dialog().textContent).toContain('Verify again so this session also counts the method you are adding');
      expect(screen.queryByRole('radio')).toBeNull();
      await userEvent.setup().click(screen.getByRole('button', { name: 'Continue with Google' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/api/oidc/navigate'));
      expect(client.calls).toEqual([{ path: '/reauthentication/external/google/begin', body: { returnPath: '/' }, method: 'POST' }]);
      const marker = JSON.parse(sessionStorage.getItem('kit.reauthentication')!);
      expect(marker).toMatchObject({ provider: 'google', session: 's1', resume: { enrollment: 'totp', name: 'Phone' } });
      expect(screen.getByRole('button', { name: 'Cancel' }).getAttribute('aria-disabled')).toBe('true');
      let settled = false;
      void asked.then(() => (settled = true));
      await Promise.resolve();
      expect(settled, 'the page leaves with the request').toBe(false);
    });

    it('comes back to this page, query included, through the Kit begin, and to its own page through a product begin', async () => {
      history.pushState(null, '', '/orders/42?tab=billing&step=2');
      try {
        const navigate = vi.fn();
        const answer = { state: null, value: { navigate: '/api/oidc/navigate' } };
        const client = fakeClient({ '/reauthentication/external/google/begin': answer, '/product/google/begin': answer }, providerOnly);
        const first = render(StepUpHost, { props: { config: { client }, open: true, dialog: { reauthenticationProviders: ['google'], navigate } } });
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Continue with google' }));
        await waitFor(() => expect(navigate).toHaveBeenCalled());
        expect(client.calls.at(-1)).toEqual({ path: '/reauthentication/external/google/begin', body: { returnPath: '/orders/42?tab=billing&step=2' }, method: 'POST' });
        first.unmount();
        sessionStorage.clear();
        render(StepUpHost, { props: { config: { client }, open: true, dialog: { reauthenticationProviders: ['google'], navigate, providerPath: (id: string) => `/product/${id}/begin` } } });
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Continue with google' }));
        await waitFor(() => expect(client.calls.at(-1)?.path).toBe('/product/google/begin'));
        expect(client.calls.at(-1)!.body).toEqual({});
      } finally {
        history.pushState(null, '', '/');
      }
    });

    it('names no page to come back to when the address holds a character the BFF refuses, however long it is', () => {
      try {
        history.pushState(null, '', `/orders/${'a'.repeat(400)}?f=1`);
        expect(currentReturnPath()).toBe(`/orders/${'a'.repeat(400)}?f=1`);
        history.pushState(null, '', `/orders/${'a'.repeat(400)}?f=[1]`);
        expect(currentReturnPath()).toBeUndefined();
      } finally {
        history.pushState(null, '', '/');
      }
    });

    it('answers a request at once while the BFF holds a fresh proof, and asks again once it is nearly spent', async () => {
      const fresh = { ...providerOnly, stepUpProof: { expiresAt: new Date(Date.now() + 50_000).toISOString() } };
      const client = fakeClient({}, fresh);
      const { component } = render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'] } } });
      expect(await component.run({ factor: 'primary', resume: { enrollment: 'totp', name: 'Phone' } })).toBe(true);
      expect(await component.run()).toBe(true);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(client.calls).toEqual([]);
      client.setState({ ...providerOnly, stepUpProof: { expiresAt: new Date(Date.now() + 2_000).toISOString() } });
      const late = component.run();
      expect(await screen.findByRole('dialog')).toBeTruthy();
      await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await late).toBe(false);
    });

    it('opens for a step-up that asks for more than the first factor even with a fresh proof held', async () => {
      const strongAsk = authenticated({ stepUp: { assurance: 'multiFactor', methods: ['totp'] }, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } });
      const client = fakeClient({}, { ...strongAsk, stepUpProof: { expiresAt: new Date(Date.now() + 50_000).toISOString() } });
      const { component } = render(StepUpHost, { props: { config: { client } } });
      const asked = component.run();
      expect(await screen.findByRole('dialog')).toBeTruthy();
      await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await asked).toBe(false);
    });

    it('sits beside the password as a choice, and an address off this site is not followed', async () => {
      const navigate = vi.fn();
      const client = fakeClient({ '/reauthentication/external/google/begin': { state: null, value: { navigate: '//evil.example/x' } } }, authenticated({ reauthentication: { password: true, providers: ['google'] } }));
      render(StepUpHost, { props: { config: { client }, open: true, dialog: { reauthenticationProviders: ['google'], navigate } } });
      const user = userEvent.setup();
      await user.click(await screen.findByRole('radio', { name: 'google' }));
      await user.click(screen.getByRole('button', { name: 'Continue with google' }));
      await waitFor(() => expect(alert().textContent).not.toBe(''));
      expect(navigate).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
    });

    it('a navigation that throws unlocks the controls, shows the failure and takes the marker back', async () => {
      const navigate = vi.fn(() => {
        throw new Error('refused by the product');
      });
      const client = fakeClient({ '/reauthentication/external/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } }, providerOnly);
      render(StepUpHost, { props: { config: { client }, open: true, dialog: { reauthenticationProviders: ['google'], providerLabel: () => 'Google', navigate } } });
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));
      await waitFor(() => expect(alert().textContent).not.toBe(''));
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Cancel' }).getAttribute('aria-disabled')).not.toBe('true');
      expect(screen.getByRole('button', { name: 'Continue with Google' }).getAttribute('aria-disabled')).not.toBe('true');
      expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('back with a provider refusal the state reports, shows its code and calls no completion', async () => {
      sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session: 's1', expiresAt: Date.now() + 60_000 }));
      const onVerified = vi.fn();
      const client = fakeClient({}, { ...providerOnly, oidc: { provider: 'google', purpose: 'reauthenticate', outcome: 'rejected', code: 'Authentication.ReauthenticationRejected' } });
      render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'], onVerified } } });
      await waitFor(() => expect(alert().textContent).toContain('The provider did not confirm it was you.'));
      expect(client.calls).toEqual([]);
      expect(onVerified).not.toHaveBeenCalled();
    });

    it('a primary request with resume that no method here can serve answers at once without opening', async () => {
      const client = fakeClient({}, providerOnly);
      const { component } = render(StepUpHost, { props: { config: { client } } });
      expect(await component.run({ factor: 'primary', resume: { enrollment: 'totp', name: 'Phone' } })).toBe(false);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('back on a page for a plain request, has the BFF hold the proof and reports the verification', async () => {
      sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session: 's1', expiresAt: Date.now() + 60_000 }));
      const onVerified = vi.fn();
      const client = fakeClient({ '/reauthentication/external/complete': ok }, providerOnly);
      render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'], onVerified } } });
      await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
      expect(client.calls).toEqual([{ path: '/reauthentication/external/complete', body: {}, method: 'POST' }]);
      expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('back with a refused provider answer, opens on the failure; a marker of another session or with a resume is not its own', async () => {
      sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session: 's1', expiresAt: Date.now() + 60_000 }));
      const client = fakeClient({ '/reauthentication/external/complete': () => Promise.reject(failure('Bff.FlowExpired', { status: 409 })) }, providerOnly);
      render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'] } } });
      await waitFor(() => expect(alert().textContent).toContain('expired'));

      for (const marker of [{ provider: 'google', session: 'other', expiresAt: Date.now() + 60_000 }, { provider: 'google', session: 's1', resume: { enrollment: 'totp', name: 'x' }, expiresAt: Date.now() + 60_000 }]) {
        sessionStorage.setItem('kit.reauthentication', JSON.stringify(marker));
        const other = fakeClient({}, providerOnly);
        render(StepUpHost, { props: { config: { client: other }, dialog: { reauthenticationProviders: ['google'] } } });
        await new Promise((done) => setTimeout(done, 20));
        expect(other.calls).toEqual([]);
      }
      expect(sessionStorage.getItem('kit.reauthentication'), 'the resume marker stays for its asker').not.toBeNull();
    });
  });

  it('serves concurrent requests one after the other', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const user = userEvent.setup();
    const results = [component.run(), component.run()];
    const order: string[] = [];
    void results[0]!.then(() => order.push('first'));
    void results[1]!.then(() => order.push('second'));
    await user.type(await screen.findByLabelText(/^Password/), 'one{Enter}');
    await waitFor(() => expect(order).toEqual(['first']));
    await user.type(await screen.findByLabelText(/^Password/), 'two{Enter}');
    expect(await Promise.all(results)).toEqual([true, true]);
    expect(client.calls.map((call) => call.body)).toEqual([{ password: 'one' }, { password: 'two' }]);
  });
});

describe('StepUpDialog: password suffix', () => {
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

  it('renders the snippet after the password and switches the input type when it toggles', async () => {
    const seen: Array<{ name: string; visible: boolean }> = [];
    const client = fakeClient({ '/reauthentication/password': () => Promise.reject(failure('Authentication.InvalidProof')) }, password);
    render(StepUpHost, { props: { config: { client }, open: true, dialog: { passwordSuffix: eye(seen) as never } } });
    const user = userEvent.setup();
    const field = (await screen.findByLabelText(/^Password/)) as HTMLInputElement;
    expect(field.autocomplete).toBe('current-password');
    expect(field.closest('.kit-field__control')?.querySelector('[data-testid="eye"]')).toBeTruthy();
    await user.click(screen.getByTestId('eye'));
    expect(field.type).toBe('text');
    await user.click(screen.getByTestId('eye'));
    expect(field.type).toBe('password');
    expect(seen).toEqual([
      { name: 'password', visible: false },
      { name: 'password', visible: true },
    ]);
    // A refused password is cleared, and hidden again.
    await user.click(screen.getByTestId('eye'));
    await user.type(field, 'wrong');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(alert().textContent).toContain('That code was not accepted'));
    expect(field.value).toBe('');
    expect(field.type).toBe('password');
  });

  it('hides the password as the attempt starts, and shows it hidden when the dialog opens again', async () => {
    let settle!: (value: unknown) => void;
    const client = fakeClient({ '/reauthentication/password': () => new Promise((done) => (settle = done)) as never }, password);
    const { component } = render(StepUpHost, { props: { config: { client }, dialog: { passwordSuffix: eye([]) as never } } });
    const user = userEvent.setup();
    const first = component.run();
    let field = (await screen.findByLabelText(/^Password/)) as HTMLInputElement;
    await user.type(field, 'pw');
    await user.click(screen.getByTestId('eye'));
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(client.count('/reauthentication/password')).toBe(1));
    expect(field.type).toBe('password');
    settle(ok);
    expect(await first).toBe(true);
    const second = component.run();
    await user.click(await screen.findByTestId('eye'));
    field = screen.getByLabelText(/^Password/) as HTMLInputElement;
    expect(field.type).toBe('text');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await second).toBe(false);
    component.run();
    await waitFor(() => expect((screen.getByLabelText(/^Password/) as HTMLInputElement).type).toBe('password'));
  });

  it('renders the password field as before without the snippet', async () => {
    render(StepUpHost, { props: { config: { client: fakeClient({}, password) }, open: true } });
    const field = (await screen.findByLabelText(/^Password/)) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect([...field.closest('.kit-field__control')!.children]).toEqual([field]);
  });
});

describe('StepUpDialog as the provider step-up handler', () => {
  const confirm = (action: () => unknown) => ({ title: 'Delete invoice?', label: 'Delete', action });

  it('is what a ConfirmDialog refused for a step-up opens, and the action then runs again once', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, password);
    let calls = 0;
    const action = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw refusal;
      return 'deleted';
    });
    const onDone = vi.fn();
    render(StepUpHost, { props: { config: { client }, confirm: { ...confirm(action), onDone } } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('deleted'));
    expect(action).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('leaves the confirmation open with the step-up message when the person cancels', async () => {
    const client = fakeClient({}, password);
    const action = vi.fn(() => {
      throw refusal;
    });
    render(StepUpHost, { props: { config: { client }, confirm: confirm(action) } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Verify your identity' })).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Verify your identity' })).toBeNull());
    expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('Verify your identity to continue.');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('does not replace a step-up handler the provider was given', async () => {
    const client = fakeClient({}, password);
    const stepUp = vi.fn(async () => false);
    let calls = 0;
    render(StepUpHost, {
      props: {
        config: { client, stepUp },
        confirm: confirm(() => {
          calls += 1;
          throw refusal;
        }),
      },
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(stepUp).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Verify your identity' })).toBeNull();
    expect(calls).toBe(1);
  });

  it('answers false to a waiting request when it unmounts, so the confirmation stops working and explains', async () => {
    const client = fakeClient({}, password);
    const action = vi.fn(() => {
      throw refusal;
    });
    const view = render(StackHost, { props: { config: { client }, older: false, confirm: confirm(action) } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await screen.findByRole('dialog', { name: 'Newer check' });
    await view.rerender({ newer: false });
    const confirmation = screen.getByRole('alertdialog');
    await waitFor(() => expect(within(confirmation).getByRole('alert').textContent).toBe('Verify your identity to continue.'));
    expect(confirmation.querySelector('.kit-confirm__status')?.textContent).toBe('');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('answers false at once to requests queued behind one that was waiting when it unmounted', async () => {
    const client = fakeClient({}, password);
    const view = render(StepUpHost, { props: { config: { client } } });
    const first = view.component.run();
    const second = view.component.run();
    await screen.findByRole('dialog', { name: 'Verify your identity' });
    view.unmount();
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
  });

  it('gives the handler back to the older dialog when the newer one unmounts', async () => {
    const client = fakeClient({}, password);
    const action = vi.fn(() => {
      throw refusal;
    });
    const view = render(StackHost, { props: { config: { client }, confirm: confirm(action) } });
    await view.rerender({ newer: false });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('dialog', { name: 'Older check' })).toBeTruthy();
  });

  it('keeps the newer dialog when the older one unmounts first', async () => {
    const client = fakeClient({}, password);
    const action = vi.fn(() => {
      throw refusal;
    });
    const view = render(StackHost, { props: { config: { client }, confirm: confirm(action) } });
    await view.rerender({ older: false });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('dialog', { name: 'Newer check' })).toBeTruthy();
  });

  it('does not register when told not to', async () => {
    const client = fakeClient({}, password);
    render(StepUpHost, { props: { config: { client }, dialog: { register: false }, confirm: confirm(() => { throw refusal; }) } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('Verify your identity to continue.'));
    expect(screen.queryByRole('dialog', { name: 'Verify your identity' })).toBeNull();
  });
});

describe('StepUpDialog for an account change (Tasselli 0.36)', () => {
  const confirm = (action: () => unknown) => ({ title: 'Remove the method?', label: 'Remove', action });
  const changeRefusal = (params: Record<string, string>) => Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409, params: { purpose: 'accountChange', ...params } });
  const factorless = authenticated({ factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false } });

  it('begins the authenticator step-up with the purpose, offers no password and says what it is for', async () => {
    const client = fakeClient({ '/step-up/totp': ok, '/step-up/totp/complete': ok }, strong);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ purpose: 'accountChange', accountChange: { level: 'multiFactor' } });
    expect(await screen.findByText('Confirm it is you to change your password or sign-in methods.')).toBeTruthy();
    // jsdom has no WebAuthn: the authenticator is the one method left, so no choice is shown.
    expect(screen.queryByRole('group', { name: 'Verification method' })).toBeNull();
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
    await waitFor(() => expect(client.calls).toEqual([{ path: '/step-up/totp', body: { purpose: 'accountChange' }, method: 'POST' }]));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Authenticator code'), '123456{Enter}');
    expect(await asked).toBe(true);
    expect(client.calls[1]).toEqual({ path: '/step-up/totp/complete', body: { code: '123456' }, method: 'POST' });
  });

  it('sends no purpose on a plain request, and a held account change proof does not serve it', async () => {
    const held = { ...strong, stepUpProof: { expiresAt: new Date(Date.now() + 60_000).toISOString(), purpose: 'accountChange' } };
    const client = fakeClient({ '/step-up/totp': ok, '/step-up/totp/complete': ok }, held);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ methods: ['totp'] });
    await screen.findByLabelText('Authenticator code');
    await waitFor(() => expect(client.calls).toEqual([{ path: '/step-up/totp', body: {}, method: 'POST' }]));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });

  it('answers an account change request at once while the BFF holds an account change proof, and never a plain one', async () => {
    const at = new Date(Date.now() + 60_000).toISOString();
    const client = fakeClient({}, { ...strong, stepUpProof: { expiresAt: at, purpose: 'accountChange' } });
    const { component } = render(StepUpHost, { props: { config: { client } } });
    expect(await component.run({ purpose: 'accountChange' })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    client.setState({ ...authenticated({ stepUp: { assurance: 'primary', methods: ['totp'] }, reauthentication: { password: false, providers: [] }, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } }), stepUpProof: { expiresAt: at } });
    const asked = component.run({ purpose: 'accountChange' });
    expect(await screen.findByRole('dialog', { name: 'Verify your identity' })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });

  it('opens on a refusal with the level and methods it names, and the change runs again once', async () => {
    const client = fakeClient({ '/step-up/totp': ok, '/step-up/totp/complete': ok }, strong);
    let calls = 0;
    const action = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw changeRefusal({ level: 'multiFactor', methods: 'totp' });
      return 'removed';
    });
    const onDone = vi.fn();
    render(StepUpHost, { props: { config: { client }, confirm: { ...confirm(action), onDone } } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('removed'));
    expect(client.calls.map((call) => call.body)).toEqual([{ purpose: 'accountChange' }, { code: '123456' }]);
  });

  it('says to make the change in the app only with the device key hint, and in neutral words otherwise', async () => {
    const elsewhere = authenticated({ ...strongIdentity, mfa: { required: true, setupRequired: true, allowedFactors: ['deviceKey'], factorElsewhere: true } });
    for (const [state, text] of [
      [elsewhere, 'This change needs your second factor, which is in the app on your device. Make the change in the app.'],
      [strong, 'This browser cannot run the verification this change needs. Make the change on a device where you can verify, or contact your administrator.'],
    ] as const) {
      const client = fakeClient({}, state);
      const action = vi.fn(() => {
        throw changeRefusal({ level: 'multiFactor', methods: '' });
      });
      render(StepUpHost, { props: { config: { client }, confirm: confirm(action) } });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Remove' }));
      await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
      expect(await screen.findByText(text)).toBeTruthy();
      expect(screen.queryByLabelText('Authenticator code')).toBeNull();
      expect(screen.queryByText('No verification method is available for this account.')).toBeNull();
      expect(client.calls).toEqual([]);
      document.body.innerHTML = '';
    }
  });

  it('says a passkey is needed when this browser cannot run one for a phishing-resistant change', async () => {
    const client = fakeClient({}, strong);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ purpose: 'accountChange', accountChange: { level: 'phishingResistant' } });
    expect(await screen.findByText('This change needs your passkey, and this browser cannot use passkeys. Make the change in a browser or on a device that can.')).toBeTruthy();
    expect(screen.queryByLabelText('Authenticator code')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });

  it('offers the password with the purpose to a person without a factor whose session is too old', async () => {
    const client = fakeClient({ '/reauthentication/password': ok }, factorless);
    let calls = 0;
    const action = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw changeRefusal({ level: 'primary', methods: '' });
      return 'enrolled';
    });
    const onDone = vi.fn();
    render(StepUpHost, { props: { config: { client }, confirm: { ...confirm(action), onDone } } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('enrolled'));
    expect(client.calls).toEqual([{ path: '/reauthentication/password', body: { password: 'pw', purpose: 'accountChange' }, method: 'POST' }]);
  });

  it('offers only a passkey for a phishing-resistant change', async () => {
    stubPasskeys(() => Promise.reject(new DOMException('no', 'NotAllowedError')));
    const client = fakeClient({}, strong);
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const asked = component.run({ purpose: 'accountChange', accountChange: { level: 'phishingResistant' } });
    expect(await screen.findByText('Use your passkey when the browser asks.')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Verification method' })).toBeNull();
    expect(client.calls).toEqual([]);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await asked).toBe(false);
  });
});

describe('StepUpDialog: an answer of an earlier opening', () => {
  it('leaves no return marker and no navigation when closed while a provider verification with a resume begins', async () => {
    sessionStorage.clear();
    let answer!: () => void;
    const client = fakeClient(
      { '/reauthentication/external/google/begin': () => new Promise((resolve) => (answer = () => resolve({ state: null, value: { navigate: '/api/oidc/navigate' } }))) },
      authenticated({ reauthentication: { password: false, providers: ['google'] }, stepUp: { assurance: 'primary', methods: [] } }),
    );
    const navigate = vi.fn();
    const { component } = render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'], navigate }, open: false } });
    void component.run({ factor: 'primary', resume: { enrollment: 'totp', name: 'Phone' } });
    await userEvent.setup().click(await screen.findByRole('button', { name: /google/i }));
    await waitFor(() => expect(client.count('/reauthentication/external/google/begin')).toBe(1));
    component.close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessionStorage.length).toBe(0);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(['a verification', 'a refusal'])('ignores %s that arrives after the dialog was closed and asked again', async (kind) => {
    let settle!: () => void;
    const client = fakeClient(
      {
        '/reauthentication/password': () =>
          new Promise((resolve, reject) => (settle = () => (kind === 'a refusal' ? reject(failure('Authentication.InvalidProof')) : resolve(ok)))),
      },
      password,
    );
    const onVerified = vi.fn();
    const { component } = render(StepUpHost, { props: { config: { client }, dialog: { onVerified }, open: false } });
    const user = userEvent.setup();
    const first = component.run();
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(client.count('/reauthentication/password')).toBe(1));
    // The product closes it while the password is checked, then another action asks.
    component.close();
    expect(await first).toBe(false);
    let answered: boolean | undefined;
    void component.run().then((value) => (answered = value));
    await user.type(await screen.findByLabelText(/^Password/), 'new');
    settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).value).toBe('new');
    expect(within(dialog()).getByRole('alert').textContent).toBe('');
    expect(answered).toBeUndefined();
    expect(onVerified).not.toHaveBeenCalled();
  });
});
