import { createRawSnippet } from 'svelte';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SecurityHost from '../test/SecurityHost.svelte';
import { authenticated, failure, fakeClient, type FakeClient } from '../test/fixtures.js';
import type { CeremonyAuthState } from './ceremony.js';
import type { SecurityPanelProps } from './props.js';

const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });
const factorList = [
  { id: 'f-1', name: 'Phone', method: 'totp', createdAt: '2026-03-01T10:00:00Z' },
  { id: 'f-2', name: null, method: 'passkey', createdAt: '2026-03-02T10:00:00Z' },
];
const withFactors = (overrides: Parameters<typeof authenticated>[0] = {}) =>
  authenticated({ factors: { password: true, totp: true, passkeys: 1, recoveryCodes: false }, ...overrides });
const plain = authenticated();

const alertText = () => [...document.querySelectorAll('.kit-security > .kit-feedback .kit-feedback__error')].map((element) => element.textContent).join('');
const statusText = () => [...document.querySelectorAll('.kit-security > .kit-feedback .kit-feedback__status')].map((element) => element.textContent).join('');
const cancels = (client: FakeClient) => client.calls.filter((call) => call.path === '/cancel').map((call) => call.body);
const section = (name: string) => screen.getByRole('region', { name });

interface Setup {
  state?: CeremonyAuthState;
  handlers?: Parameters<typeof fakeClient>[0];
  factors?: unknown;
  config?: Record<string, unknown>;
  panel?: Partial<SecurityPanelProps>;
  dialog?: boolean;
}

function mount({ state = plain, handlers = {}, factors = [], config = {}, panel = {}, dialog = false }: Setup = {}) {
  const client = fakeClient(handlers, state, { '/api/factors': { state: null, value: factors } });
  render(SecurityHost, { props: { config: { client, ...config }, panel, dialog } });
  return { client, user: userEvent.setup() };
}

function stubPasskeys(create: () => Promise<unknown> = async () => ({ toJSON: () => ({ id: 'new-cred' }) })) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create } });
}

afterEach(() => {
  Reflect.deleteProperty(window, 'PublicKeyCredential');
  Reflect.deleteProperty(window, 'isSecureContext');
  Reflect.deleteProperty(navigator, 'credentials');
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('SecurityPanel: what the person has', () => {
  it('summarizes the factors of the state and lists them from the BFF read', async () => {
    const { client } = mount({ state: withFactors({ factors: { password: true, totp: true, passkeys: 2, recoveryCodes: true } }), factors: factorList });
    const methods = await screen.findByRole('region', { name: 'Sign-in methods' });
    await waitFor(() => expect(within(methods).getByText('Phone')).toBeTruthy());
    const summary = [...methods.querySelectorAll('dl div')].map((row) => row.textContent);
    expect(summary).toEqual(['PasswordSet up', 'Authenticator appSet up', 'Passkeys2 registered', 'Recovery codesSet up']);
    // An unnamed factor is called by its method; the method and the date are shown.
    expect(within(methods).getByText('Passkey', { selector: 'strong' })).toBeTruthy();
    // The date is shown in the browser's zone, so the expectation is built the same way.
    const added = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(Date.parse('2026-03-01T10:00:00Z'));
    expect(within(methods).getByText(new RegExp(`added ${added}`))).toBeTruthy();
    expect(client.reads).toEqual(['/api/factors']);
  });

  it('reads from the provider apiBase', async () => {
    const client = fakeClient({}, plain, { '/bff/factors': { state: null, value: [] } });
    render(SecurityHost, { props: { config: { client, apiBase: '/bff' } } });
    await waitFor(() => expect(client.reads).toEqual(['/bff/factors']));
  });

  it('says when the list could not be read and tries again', async () => {
    const client = fakeClient({}, plain, { '/api/factors': failure('Bff.NetworkFailure') as never });
    render(SecurityHost, { props: { config: { client } } });
    expect(await screen.findByText('Your methods could not be loaded.')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(client.reads).toHaveLength(2));
  });

  it('warns when the account needs a second method or signed in by recovery', async () => {
    mount({ state: authenticated({ mfa: { required: true, setupRequired: true, allowedFactors: ['totp'] } }) });
    expect(await screen.findByText('Your account needs a second sign-in method. Add one below.')).toBeTruthy();
  });

  it('offers an authenticator only when none is set up, and says so otherwise', async () => {
    mount({ state: withFactors(), factors: factorList });
    await screen.findByText('Phone');
    expect(screen.queryByRole('button', { name: 'Add an authenticator app' })).toBeNull();
    expect(screen.getByText('An authenticator app is already set up.')).toBeTruthy();
  });

  it('explains that passkeys need the browser when it lacks them', async () => {
    mount();
    await waitFor(() => expect(screen.getByText('Passkeys are not available in this browser.')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
  });

  it('lists nothing and offers no change while the state is refused', async () => {
    const { client } = mount({ state: { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 }, csrf: 'csrf-1' }, factors: factorList });
    await screen.findByRole('region', { name: 'Sign-in methods' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.reads).toEqual([]);
    expect(screen.queryByText('Phone')).toBeNull();
    expect(screen.queryAllByRole('button').map((button) => button.textContent?.trim())).toEqual([]);
  });

  it('takes sections at the level the product asks for', async () => {
    mount({ panel: { headingLevel: 3 } });
    expect((await screen.findByRole('heading', { name: 'Sign-in methods' })).tagName).toBe('H3');
  });
});

describe('SecurityPanel: the product draws parts', () => {
  it('replaces the empty list line', async () => {
    const empty = createRawSnippet(() => ({ render: () => '<p data-testid="empty">Nothing yet</p>' }));
    mount({ panel: { empty: empty as never } });
    expect((await screen.findByTestId('empty')).textContent).toBe('Nothing yet');
    expect(screen.queryByText('You have no second sign-in method yet.')).toBeNull();
  });

  it('draws each method row and keeps the Kit remove button beside it', async () => {
    const row = createRawSnippet<[{ factor: { id: string }; label: string; method: string; added: string }]>((context) => ({
      render: () => `<span data-testid="row">${context().factor.id}|${context().label}|${context().method}</span>`,
    }));
    mount({ state: withFactors(), factors: factorList, panel: { factorRow: row as never } });
    await waitFor(() => expect(screen.getAllByTestId('row').map((element) => element.textContent)).toEqual(['f-1|Phone|Authenticator app', 'f-2|Passkey|Passkey']));
    expect(screen.getByRole('button', { name: 'Remove Phone' })).toBeTruthy();
  });

  it('draws the add actions with what can be added now', async () => {
    const actions = createRawSnippet<[{ addTotp: (() => void) | undefined; addPasskey: (() => void) | undefined; busy: boolean }]>((context) => ({
      render: () => `<button type="button" data-testid="add" data-passkey="${context().addPasskey ? 'yes' : 'no'}">Add an app</button>`,
      setup: (element) => {
        element.addEventListener('click', () => context().addTotp?.());
      },
    }));
    const { user } = mount({ panel: { actions: actions as never } });
    const add = await screen.findByTestId('add');
    expect(add.dataset.passkey).toBe('no');
    expect(screen.queryByRole('button', { name: 'Add an authenticator app' })).toBeNull();
    await user.click(add);
    expect(await screen.findByRole('region', { name: 'Set up an authenticator app' })).toBeTruthy();
  });
});

describe('SecurityPanel: authenticator app', () => {
  const enrollment = { state: null, value: { sharedSecret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/App:ada?secret=JBSWY3DPEHPK3PXP', expiresAt: new Date(Date.now() + 600_000).toISOString() } };

  async function begin(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    const field = screen.getByLabelText('Name');
    expect((field as HTMLInputElement).value).toBe('Authenticator app');
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
  }

  it('enrolls: the key and address as text without a QR renderer, then the code', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': enrollment, '/factors/totp/enrollment/complete': { state: null, value: { signInAgainForMfa: false } } } });
    await begin(user);
    const region = await screen.findByRole('region', { name: 'Set up an authenticator app' });
    expect(within(region).getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    expect(within(region).getByText(/otpauth:\/\/totp/)).toBeTruthy();
    expect(within(region).queryByRole('img')).toBeNull();
    expect(within(region).getByRole('button', { name: 'Copy the key' })).toBeTruthy();
    const code = within(region).getByLabelText('Authenticator code');
    await waitFor(() => expect(document.activeElement).toBe(code));
    expect(client.calls[0]).toEqual({ path: '/factors/totp/enrollment', body: { name: 'Authenticator app' }, method: 'POST' });

    client.setState(withFactors({ factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } }));
    await user.type(code, '123456{Enter}');
    await waitFor(() => expect(statusText()).toBe('The authenticator app is set up.'));
    expect(client.calls.at(-1)).toEqual({ path: '/factors/totp/enrollment/complete', body: { code: '123456' }, method: 'POST' });
    // The one-time key is gone from the page, and the list was read again.
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(client.reads).toHaveLength(2);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Sign-in methods'));
  });

  it('draws the QR code the product renderer answers and still shows the key', async () => {
    const qr = vi.fn(async () => 'data:image/svg+xml;base64,PHN2Zy8+');
    const { user } = mount({ handlers: { '/factors/totp/enrollment': enrollment }, config: { qr } });
    await begin(user);
    const image = await screen.findByRole('img', { name: 'QR code for your authenticator app' });
    expect(image.getAttribute('src')).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    expect(qr).toHaveBeenCalledWith('otpauth://totp/App:ada?secret=JBSWY3DPEHPK3PXP');
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    expect(screen.queryByText(/otpauth:\/\/totp/)).toBeNull();
  });

  it('falls back to text when the renderer answers something that is not an image or throws', async () => {
    for (const qr of [async () => 'https://evil.example/qr.png', async () => Promise.reject(new Error('no encoder')), async () => 'javascript:alert(1)']) {
      const { user } = mount({ handlers: { '/factors/totp/enrollment': enrollment }, config: { qr } });
      await begin(user);
      await screen.findByLabelText('Authenticator code');
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.getByText(/otpauth:\/\/totp/)).toBeTruthy();
      document.body.innerHTML = '';
    }
  });

  it('asks for a verification when the begin is refused, and runs it again once the person verified', async () => {
    let attempts = 0;
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({
      handlers: {
        '/factors/totp/enrollment': () => (++attempts === 1 ? Promise.reject(refusal) : Promise.resolve(enrollment)),
      },
      config: { stepUp },
    });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(client.count('/factors/totp/enrollment')).toBe(2);
  });

  it('shows the step-up message and delivers nothing when the person does not verify', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': () => Promise.reject(refusal) }, config: { stepUp: async () => false } });
    await begin(user);
    await waitFor(() => expect(alertText()).toBe('Verify your identity to continue.'));
    expect(screen.queryByLabelText('Authenticator code')).toBeNull();
    expect(client.count('/factors/totp/enrollment')).toBe(1);
  });

  it('shows the step-up message when nothing can verify the person', async () => {
    const { user } = mount({ handlers: { '/factors/totp/enrollment': () => Promise.reject(refusal) } });
    await begin(user);
    await waitFor(() => expect(alertText()).toBe('Verify your identity to continue.'));
  });

  it('keeps the code step after a wrong code and clears the field', async () => {
    const { user } = mount({ handlers: { '/factors/totp/enrollment': enrollment, '/factors/totp/enrollment/complete': () => Promise.reject(failure('Authentication.InvalidProof')) } });
    await begin(user);
    const code = await screen.findByLabelText('Authenticator code');
    await user.type(code, '000000{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    expect((code as HTMLInputElement).value).toBe('');
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
  });

  it('ties a refused code to the code field', async () => {
    const { user } = mount({ handlers: { '/factors/totp/enrollment': enrollment, '/factors/totp/enrollment/complete': () => Promise.reject(failure('Authentication.InvalidProof')) } });
    await begin(user);
    const field = await screen.findByLabelText('Authenticator code');
    expect(field.getAttribute('aria-describedby')).not.toContain(document.querySelector('.kit-security > .kit-feedback .kit-feedback__error')!.id);
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    const line = document.querySelector('.kit-security > .kit-feedback .kit-feedback__error')!;
    expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(line.id);
  });

  it('does not send an empty code', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': enrollment } });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    await user.click(screen.getByRole('button', { name: 'Verify and turn on' }));
    expect(screen.getByText('Fill in this field.')).toBeTruthy();
    expect(client.count('/factors/totp/enrollment/complete')).toBe(0);
  });

  it('drops the secret and the challenge when cancelled', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': enrollment, '/cancel': { state: null } } });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(client.count('/cancel')).toBe(1));
    expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(screen.getByRole('button', { name: 'Add an authenticator app' })).toBeTruthy();
  });

  it('drops the challenge when the panel goes away half way through', async () => {
    const client = fakeClient({ '/factors/totp/enrollment': enrollment, '/cancel': { state: null } }, plain, { '/api/factors': { state: null, value: [] } });
    const view = render(SecurityHost, { props: { config: { client } } });
    await begin(userEvent.setup());
    await screen.findByLabelText('Authenticator code');
    view.unmount();
    await waitFor(() => expect(client.count('/cancel')).toBe(1));
    expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
  });

  // The BFF context is shared by the browser's tabs: a panel that has not yet noticed another session in it scopes its
  // cancel to the session that began the enrollment, and the BFF drops nothing under any other.
  for (const ending of ['Cancel', 'unmount'] as const) {
    it(`scopes the ${ending === 'Cancel' ? 'cancel' : 'teardown'} to the session that began the enrollment, not the one the BFF holds now`, async () => {
      const client = fakeClient({ '/factors/totp/enrollment': enrollment, '/cancel': { state: null } }, plain, { '/api/factors': { state: null, value: [] } });
      const view = render(SecurityHost, { props: { config: { client } } });
      const user = userEvent.setup();
      await begin(user);
      await screen.findByLabelText('Authenticator code');
      client.setState(authenticated({ session: { id: 's2', assurance: 'primary' } }));
      if (ending === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
      else view.unmount();
      await waitFor(() => expect(client.count('/cancel')).toBe(1));
      expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
    });
  }

  // A new backend binding under the same session holds work the panel never began: the cancel names the binding the
  // panel saw, and the BFF drops nothing under another.
  for (const ending of ['Cancel', 'unmount'] as const) {
    it(`scopes the ${ending === 'Cancel' ? 'cancel' : 'teardown'} to the binding that began the enrollment when only the binding changed`, async () => {
      const client = fakeClient({ '/factors/totp/enrollment': enrollment, '/cancel': { state: null } }, plain, { '/api/factors': { state: null, value: [] } });
      const view = render(SecurityHost, { props: { config: { client } } });
      const user = userEvent.setup();
      await begin(user);
      await screen.findByLabelText('Authenticator code');
      client.setState(authenticated({}, 'csrf-2', 'binding-2'));
      if (ending === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
      else view.unmount();
      await waitFor(() => expect(client.count('/cancel')).toBe(1));
      expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
    });
  }

  it('sends no cancel when the state it began under named no binding', async () => {
    const { client, user } = mount({ state: authenticated({}, 'csrf-1', null), handlers: { '/factors/totp/enrollment': enrollment, '/cancel': { state: null } } });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.count('/cancel')).toBe(0);
  });

  it('runs no begin again when a verification ends after the panel is gone, and sends only its teardown cancel', async () => {
    let verify: (value: boolean) => void = () => {};
    const client = fakeClient({ '/factors/totp/enrollment': () => Promise.reject(refusal), '/cancel': { state: null } }, plain, { '/api/factors': { state: null, value: [] } });
    const view = render(SecurityHost, { props: { config: { client, stepUp: () => new Promise<boolean>((resolve) => (verify = resolve)) } } });
    await begin(userEvent.setup());
    await waitFor(() => expect(client.count('/factors/totp/enrollment')).toBe(1));
    view.unmount();
    verify(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.count('/factors/totp/enrollment')).toBe(1);
    expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
  });

  it('scopes a cancel before any begin to the session the enrollment started under', async () => {
    const { client, user } = mount({ handlers: { '/cancel': { state: null } } });
    await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(client.count('/cancel')).toBe(1));
    expect(cancels(client)).toEqual([{ session: 's1', binding: 'binding-1' }]);
  });

  it('calls nothing when the panel goes away with no enrollment running', async () => {
    const client = fakeClient({ '/cancel': { state: null } }, plain, { '/api/factors': { state: null, value: [] } });
    const view = render(SecurityHost, { props: { config: { client } } });
    await screen.findByRole('button', { name: 'Add an authenticator app' });
    view.unmount();
    await Promise.resolve();
    expect(client.count('/cancel')).toBe(0);
  });

  it('reports a one-time key that was already delivered', async () => {
    const { user } = mount({ handlers: { '/factors/totp/enrollment': () => Promise.reject(failure('Bff.OneTimeResponseAlreadyDelivered', { status: 409 })) } });
    await begin(user);
    await waitFor(() => expect(alertText()).toContain('already shown once'));
  });

  it('copies the key and says so, or says to copy it by hand', async () => {
    const { user } = mount({ handlers: { '/factors/totp/enrollment': enrollment } });
    // user-event installs its own clipboard when it is set up: the stand-in goes in after.
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await begin(user);
    await user.click(await screen.findByRole('button', { name: 'Copy the key' }));
    expect(writeText).toHaveBeenCalledWith('JBSWY3DPEHPK3PXP');
    await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy());
    writeText.mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy the key' }));
    await waitFor(() => expect(screen.getByText('Copy failed. Select the text and copy it by hand.')).toBeTruthy());
  });
});

describe('SecurityPanel: passkey', () => {
  const options = { state: null, value: { publicKey: { challenge: 'AQ', user: { id: 'AQ' } }, expiresAt: 'x' } };

  async function begin(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Passkey');
    await user.click(screen.getByRole('button', { name: 'Add a passkey', description: '' }).closest('form')!.querySelector('button[type=submit]')!);
  }

  it('creates the passkey and completes with the credential and its name', async () => {
    const create = vi.fn(async () => ({ toJSON: () => ({ id: 'new-cred' }) }));
    stubPasskeys(create);
    const { client, user } = mount({ handlers: { '/factors/passkeys/enrollment': options, '/factors/passkeys/enrollment/complete': { state: null, value: { signInAgainForMfa: true } } } });
    await begin(user);
    await waitFor(() => expect(statusText()).toBe('The passkey was added.'));
    expect(create).toHaveBeenCalledTimes(1);
    expect(client.calls.at(-1)).toEqual({ path: '/factors/passkeys/enrollment/complete', body: { credential: { id: 'new-cred' }, name: 'Passkey' }, method: 'POST' });
    expect(screen.getByText('Sign in again to use your new method when you sign in.')).toBeTruthy();
  });

  it('creates the passkey by itself once after a verification, with no second begin', async () => {
    const create = vi.fn(async () => ({ toJSON: () => ({ id: 'new-cred' }) }));
    stubPasskeys(create);
    let attempts = 0;
    const { client, user } = mount({
      handlers: { '/factors/passkeys/enrollment': () => (++attempts === 1 ? Promise.reject(refusal) : Promise.resolve(options)), '/factors/passkeys/enrollment/complete': { state: null, value: {} } },
      config: { stepUp: async () => true },
    });
    await begin(user);
    await waitFor(() => expect(statusText()).toBe('The passkey was added.'));
    expect(create).toHaveBeenCalledTimes(1);
    expect(client.count('/factors/passkeys/enrollment')).toBe(2);
    expect(client.count('/factors/passkeys/enrollment/complete')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Create the passkey' })).toBeNull();
  });

  const live = () => ({ state: null, value: { publicKey: { challenge: 'AQ', user: { id: 'AQ' }, timeout: 30_000 }, expiresAt: new Date(Date.now() + 300_000).toISOString() } });
  const gesture = () => Promise.reject(new DOMException('needs a press', 'NotAllowedError'));

  it('asks for a press when the browser refuses the automatic attempt after a verification, and the press reuses the options', async () => {
    let creates = 0;
    const create = vi.fn(async () => (++creates === 1 ? gesture() : { toJSON: () => ({ id: 'new-cred' }) }));
    stubPasskeys(create);
    let attempts = 0;
    const { client, user } = mount({
      handlers: { '/factors/passkeys/enrollment': () => (++attempts === 1 ? Promise.reject(refusal) : Promise.resolve(live())), '/factors/passkeys/enrollment/complete': { state: null, value: {} } },
      config: { stepUp: async () => true },
    });
    await begin(user);
    const press = await screen.findByRole('button', { name: 'Create the passkey' });
    expect(create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(press));
    await user.click(press);
    await waitFor(() => expect(client.count('/factors/passkeys/enrollment/complete')).toBe(1));
    expect(create).toHaveBeenCalledTimes(2);
    expect(client.count('/factors/passkeys/enrollment')).toBe(2);
  });

  for (const ending of ['session', 'expiry'] as const) {
    it(`drops held options on ${ending === 'session' ? 'a session change' : 'expiry'}, and nothing completes`, async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const create = vi.fn(async () => gesture());
        stubPasskeys(create);
        let attempts = 0;
        const { client, user } = mount({
          handlers: {
            '/factors/passkeys/enrollment': () => (++attempts === 1 ? Promise.reject(refusal) : Promise.resolve(live())),
            '/factors/passkeys/enrollment/complete': { state: null, value: {} },
            '/cancel': { state: null },
          },
          config: { stepUp: async () => true },
        });
        await begin(user);
        const press = await screen.findByRole('button', { name: 'Create the passkey' });
        if (ending === 'session') client.setState({ status: 'anonymous', csrf: 't' } as unknown as CeremonyAuthState);
        else vi.setSystemTime(Date.now() + 300_000);
        await user.click(press);
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Create the passkey' })).toBeNull());
        expect(statusText()).toBe('This step expired. Start again.');
        expect(create).toHaveBeenCalledTimes(1);
        expect(client.count('/factors/passkeys/enrollment/complete')).toBe(0);
        expect(client.count('/factors/passkeys/enrollment')).toBe(2);
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Only an expiry under the same session cancels: after a session change the BFF context is the new session's.
        await waitFor(() => expect(client.count('/cancel')).toBe(ending === 'expiry' ? 1 : 0));
        expect(cancels(client)).toEqual(ending === 'expiry' ? [{ session: 's1', binding: 'binding-1' }] : []);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it('says when the person cancelled the browser prompt and lets them try again', async () => {
    stubPasskeys(async () => Promise.reject(new DOMException('no', 'NotAllowedError')));
    const { user } = mount({ handlers: { '/factors/passkeys/enrollment': options } });
    await begin(user);
    await waitFor(() => expect(alertText()).toBe('The passkey request was cancelled or timed out.'));
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });
});

describe('SecurityPanel: removing a method', () => {
  it('confirms, removes through the BFF, reads the list again and says so after the dialog closed', async () => {
    const client = fakeClient({ '/factors/remove': { state: null } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
    render(SecurityHost, { props: { config: { client }, dialog: true } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Remove Phone' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Remove Phone?' });
    client.setState(authenticated({ factors: { password: true, totp: false, passkeys: 1, recoveryCodes: false } }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.calls.at(-1)).toEqual({ path: '/factors/remove', body: { factorId: 'f-1' }, method: 'DELETE' });
    await waitFor(() => expect(statusText()).toBe('The method was removed.'));
    expect(client.reads).toHaveLength(2);
  });

  it('runs the step-up dialog when the removal is refused, then removes', async () => {
    let attempts = 0;
    const client = fakeClient(
      { '/factors/remove': () => (++attempts === 1 ? Promise.reject(refusal) : Promise.resolve({ state: null })), '/reauthentication/password': { state: null } },
      withFactors(),
      { '/api/factors': { state: null, value: factorList } },
    );
    render(SecurityHost, { props: { config: { client }, dialog: true } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Remove Phone' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(client.count('/factors/remove')).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('SecurityPanel: recovery codes', () => {
  it('needs a second factor first', async () => {
    mount();
    expect(await screen.findByText('Set up an authenticator app or a passkey first.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Generate recovery codes' })).toBeNull();
  });

  it('shows the codes once, lets the person copy them, and forgets them when saved', async () => {
    const client = fakeClient({ '/factors/recovery-codes': { state: null, value: { codes: ['aaaa-1111', 'bbbb-2222'] } } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
    render(SecurityHost, { props: { config: { client } } });
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    const list = await screen.findByRole('list', { name: 'Your recovery codes' });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['aaaa-1111', 'bbbb-2222']);
    expect(screen.getByText('Save these codes now. They are shown only once.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Copy the recovery codes' }));
    expect(writeText).toHaveBeenCalledWith('aaaa-1111\nbbbb-2222');
    await user.click(screen.getByRole('button', { name: 'I saved them' }));
    expect(document.body.textContent).not.toContain('aaaa-1111');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Recovery codes'));
    expect(screen.getByRole('button', { name: 'Generate recovery codes' })).toBeTruthy();
  });

  it('shows every code, even when two are the same', async () => {
    const client = fakeClient({ '/factors/recovery-codes': { state: null, value: { codes: ['aaaa-1111', 'aaaa-1111', 'cccc-3333'] } } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
    render(SecurityHost, { props: { config: { client } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    const list = await screen.findByRole('list', { name: 'Your recovery codes' });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['aaaa-1111', 'aaaa-1111', 'cccc-3333']);
  });

  it('warns that existing codes stop working when some exist', async () => {
    mount({ state: withFactors({ factors: { password: true, totp: true, passkeys: 0, recoveryCodes: true } }) });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    expect(screen.getByText('Your current codes stop working.')).toBeTruthy();
  });

  it('shows the failure and no codes when the answer carries none', async () => {
    const client = fakeClient({ '/factors/recovery-codes': { state: null, value: {} } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
    render(SecurityHost, { props: { config: { client } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('Something went wrong. Try again.'));
    expect(screen.queryByRole('list', { name: 'Your recovery codes' })).toBeNull();
  });
});

describe('SecurityPanel: sessions', () => {
  it('signs out the other sessions and says so', async () => {
    const { client, user } = mount({ handlers: { '/session/revoke-others': { state: null } } });
    await user.click(await screen.findByRole('button', { name: 'Sign out other sessions' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(statusText()).toBe('Your other sessions were signed out.'));
    expect(client.count('/session/revoke-others')).toBe(1);
  });

  it('tells the product when every session, this one included, was ended', async () => {
    const onSignedOut = vi.fn();
    const { client, user } = mount({ handlers: { '/session/revoke-all': { state: null } }, panel: { onSignedOut } });
    await user.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(client.count('/session/revoke-all')).toBe(1);
  });

  it('can leave the section out', async () => {
    mount({ panel: { sessions: false } });
    await screen.findByRole('region', { name: 'Sign-in methods' });
    expect(screen.queryByRole('region', { name: 'Sessions' })).toBeNull();
  });
});

describe('SecurityPanel: live regions', () => {
  it('keeps the failure and progress regions mounted from the start', () => {
    mount();
    expect(document.querySelector('.kit-feedback__error[role="alert"]')).not.toBeNull();
    expect(document.querySelector('.kit-feedback__status[role="status"]')).not.toBeNull();
    expect(section).toBeTruthy();
  });
});
