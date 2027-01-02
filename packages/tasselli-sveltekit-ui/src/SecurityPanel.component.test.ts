import { createRawSnippet } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SecurityHost from '../test/SecurityHost.svelte';
import { authenticated, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import type { CeremonyAuthState, CeremonyIdentity } from './ceremony.js';
import type { SecurityPanelProps } from './props.js';
import { kitMessagesIt } from './messages-it.js';

const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });
const factorList = [
  { id: 'f-1', name: 'Phone', method: 'totp', createdAt: '2026-03-01T10:00:00Z' },
  { id: 'f-2', name: null, method: 'passkey', createdAt: '2026-03-02T10:00:00Z' },
];
const withFactors = (overrides: Parameters<typeof authenticated>[0] = {}) =>
  authenticated({ factors: { password: true, totp: true, passkeys: 1, recoveryCodes: false }, ...overrides });
const plain = authenticated();

// The panel's feedback line: inside the open enrollment, else at the end of the panel.
const panelFeedback = '.kit-security > .kit-feedback, .kit-security__enrol > .kit-feedback';
const alertText = () => [...document.querySelectorAll(`:is(${panelFeedback}) .kit-feedback__error`)].map((element) => element.textContent).join('');
const statusText = () => [...document.querySelectorAll(`:is(${panelFeedback}) .kit-feedback__status`)].map((element) => element.textContent).join('');
const cancels = (client: FakeClient) => client.calls.filter((call) => call.path === '/cancel').map((call) => call.body);
const section = (name: string) => screen.getByRole('region', { name });
const factorReads = (client: FakeClient) => client.reads.filter((path) => path.endsWith('/factors'));

interface Setup {
  state?: CeremonyAuthState;
  handlers?: Parameters<typeof fakeClient>[0];
  factors?: unknown;
  config?: Record<string, unknown>;
  panel?: Partial<SecurityPanelProps>;
  dialog?: boolean | Record<string, unknown>;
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
    expect(client.reads).toEqual(['/api/factors', '/api/sessions']);
  });

  it('reads from the provider apiBase', async () => {
    const client = fakeClient({}, plain, { '/bff/factors': { state: null, value: [] } });
    render(SecurityHost, { props: { config: { client, apiBase: '/bff' } } });
    await waitFor(() => expect(client.reads).toEqual(['/bff/factors', '/bff/sessions']));
  });

  it('says when the list could not be read and tries again', async () => {
    const client = fakeClient({}, plain, { '/api/factors': failure('Bff.NetworkFailure') as never });
    render(SecurityHost, { props: { config: { client } } });
    expect(await screen.findByText('Your methods could not be loaded.')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(factorReads(client)).toHaveLength(2));
  });

  it('warns when the account needs a second method or signed in by recovery', async () => {
    mount({ state: authenticated({ mfa: { required: true, setupRequired: true, allowedFactors: ['totp'] } }) });
    expect(await screen.findByText('Your account needs a second sign-in method. Add one below.')).toBeTruthy();
  });

  it('sends the person to the app when the one factor is a device key there, and offers no method to add', async () => {
    stubPasskeys();
    const actions = createRawSnippet<[{ addTotp: (() => void) | undefined; addPasskey: (() => void) | undefined }]>((context) => ({
      render: () => `<p data-testid="add">${context().addTotp ? 'totp' : '-'}|${context().addPasskey ? 'passkey' : '-'}</p>`,
    }));
    const elsewhere = authenticated({ mfa: { required: true, setupRequired: true, allowedFactors: ['totp', 'passkey', 'deviceKey'], factorElsewhere: true } });
    mount({ state: elsewhere });
    expect(await screen.findByText('Your second sign-in method is in the app on your device, and a method cannot be added here. Finish setting up your account in the app.')).toBeTruthy();
    expect(screen.queryByText('Your account needs a second sign-in method. Add one below.')).toBeNull();
    await screen.findByText('You have no second sign-in method yet.');
    expect(screen.queryByRole('button', { name: 'Add an authenticator app' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
    document.body.innerHTML = '';
    mount({ state: elsewhere, panel: { actions: actions as never } });
    expect((await screen.findByTestId('add')).textContent).toBe('-|-');
  });

  it('ignores factorElsewhere outside a SetupRequired session', async () => {
    stubPasskeys();
    mount({ state: authenticated({ degradedRecovery: true, mfa: { required: true, setupRequired: false, allowedFactors: ['totp', 'passkey'], factorElsewhere: true } }) });
    expect(await screen.findByText('You signed in with a recovery code. Add a method and new recovery codes.')).toBeTruthy();
    expect(screen.queryByText('Your second sign-in method is in the app on your device, and a method cannot be added here. Finish setting up your account in the app.')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Add an authenticator app' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a passkey' })).toBeTruthy();
  });

  it('says it in Italian too', async () => {
    mount({ state: authenticated({ mfa: { required: true, setupRequired: true, allowedFactors: ['deviceKey'], factorElsewhere: true } }), config: { messages: kitMessagesIt } });
    expect(await screen.findByText(kitMessagesIt['kit.security.factor_elsewhere'])).toBeTruthy();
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
    expect(screen.getByRole('button', { name: 'Remove \u2068Phone\u2069' }).classList.contains('kit-button--danger')).toBe(true);
    expect(screen.getByRole('button', { name: 'Sign out everywhere' }).classList.contains('kit-button--danger')).toBe(true);
    expect(screen.getByRole('button', { name: 'Sign out other sessions' }).classList.contains('kit-button--neutral')).toBe(true);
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
    // Only the recovery codes download as a file.
    expect(within(region).queryByRole('button', { name: /^Download/ })).toBeNull();
    const code = within(region).getByLabelText('Authenticator code');
    await waitFor(() => expect(document.activeElement).toBe(code));
    expect(client.calls[0]).toEqual({ path: '/factors/totp/enrollment', body: { name: 'Authenticator app' }, method: 'POST' });

    client.setState(withFactors({ factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } }));
    await user.type(code, '123456{Enter}');
    await waitFor(() => expect(statusText()).toBe('The authenticator app is set up.'));
    expect(client.calls.at(-1)).toEqual({ path: '/factors/totp/enrollment/complete', body: { code: '123456' }, method: 'POST' });
    // The one-time key is gone from the page, and the list was read again.
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(factorReads(client)).toHaveLength(2);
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

  it('with primaryProof asks the handler for the password before the begin of a Primary session', async () => {
    const order: string[] = [];
    const stepUp = vi.fn(async () => (order.push('stepUp'), true));
    const { client, user } = mount({
      handlers: { '/factors/totp/enrollment': () => (order.push('begin'), Promise.resolve(enrollment)) },
      config: { stepUp },
      panel: { primaryProof: true },
    });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    expect(stepUp).toHaveBeenCalledWith({ error: undefined, factor: 'primary' });
    expect(order).toEqual(['stepUp', 'begin']);
    expect(client.count('/factors/totp/enrollment')).toBe(1);
  });

  it('with primaryProof and a mounted StepUpDialog, the dialog asks only for the password, then the begin runs', async () => {
    const order: string[] = [];
    const { client, user } = mount({
      state: withFactors({ factors: { password: true, totp: false, passkeys: 1, recoveryCodes: false }, stepUp: { assurance: 'multiFactor', methods: ['passkey'] } }),
      handlers: { '/reauthentication/password': () => (order.push('password'), Promise.resolve({ state: null })), '/factors/totp/enrollment': () => (order.push('begin'), Promise.resolve(enrollment)) },
      panel: { primaryProof: true },
      dialog: true,
    });
    await begin(user);
    const modal = await screen.findByRole('dialog', { name: 'Verify your identity' });
    expect(within(modal).queryByRole('radio')).toBeNull();
    await user.type(await within(modal).findByLabelText(/^Password/), 'pw{Enter}');
    await screen.findByLabelText('Authenticator code');
    expect(order).toEqual(['password', 'begin']);
    expect(client.calls.find((call) => call.path === '/reauthentication/password')?.body).toEqual({ password: 'pw' });
  });

  it('with primaryProof begins nothing when the person closes the password dialog', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': enrollment }, config: { stepUp: async () => false }, panel: { primaryProof: true } });
    await begin(user);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.count('/factors/totp/enrollment')).toBe(0);
    expect(alertText()).toBe('');
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });

  for (const [why, state, panel] of [
    ['without primaryProof', plain, {}],
    ['on a MultiFactor session', authenticated({ session: { id: 's1', assurance: 'multiFactor' } }), { primaryProof: true }],
    ['without password reauthentication', authenticated({ reauthentication: { password: false, providers: ['google'] } }), { primaryProof: true }],
  ] as const) {
    it(`asks for no password ${why}`, async () => {
      const stepUp = vi.fn(async () => true);
      const { client, user } = mount({ state, handlers: { '/factors/totp/enrollment': enrollment }, config: { stepUp }, panel });
      await begin(user);
      await screen.findByLabelText('Authenticator code');
      expect(stepUp).not.toHaveBeenCalled();
      expect(client.count('/factors/totp/enrollment')).toBe(1);
    });
  }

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
    expect(field.getAttribute('aria-describedby')).not.toContain(document.querySelector(`:is(${panelFeedback}) .kit-feedback__error`)!.id);
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    const line = document.querySelector(`:is(${panelFeedback}) .kit-feedback__error`)!;
    expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(line.id);
    await user.type(field, '1');
    expect(field.getAttribute('aria-describedby')?.split(' ')).not.toContain(line.id);
    expect(alertText()).toContain('That code was not accepted');
  });

  it('does not send an empty code', async () => {
    const { client, user } = mount({ handlers: { '/factors/totp/enrollment': enrollment } });
    await begin(user);
    await screen.findByLabelText('Authenticator code');
    await user.click(screen.getByRole('button', { name: 'Verify and turn on' }));
    expect(screen.getByText('Fill in this field.')).toBeTruthy();
    expect(client.count('/factors/totp/enrollment/complete')).toBe(0);
    await user.type(screen.getByLabelText('Authenticator code'), '1');
    expect(screen.queryByText('Fill in this field.')).toBeNull();
    expect(screen.getByLabelText('Authenticator code').getAttribute('aria-invalid')).toBeNull();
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
    expect(client.calls.at(-1)).toEqual({ path: '/factors/passkeys/enrollment/complete', body: { credential: { id: 'new-cred', clientExtensionResults: {} }, name: 'Passkey' }, method: 'POST' });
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

  it('with primaryProof asks for the password first and, when the browser then wants a press, keeps the options for it', async () => {
    let creates = 0;
    const create = vi.fn(async () => (++creates === 1 ? gesture() : { toJSON: () => ({ id: 'new-cred' }) }));
    stubPasskeys(create);
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({
      handlers: { '/factors/passkeys/enrollment': live(), '/factors/passkeys/enrollment/complete': { state: null, value: { signInAgainForMfa: false } } },
      config: { stepUp },
      panel: { primaryProof: true },
    });
    await begin(user);
    await user.click(await screen.findByRole('button', { name: 'Create the passkey' }));
    await waitFor(() => expect(client.count('/factors/passkeys/enrollment/complete')).toBe(1));
    expect(stepUp).toHaveBeenCalledWith({ error: undefined, factor: 'primary' });
    expect(client.count('/factors/passkeys/enrollment')).toBe(1);
    expect(screen.queryByText('Sign in again to use your new method when you sign in.')).toBeNull();
  });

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

describe('SecurityPanel: a provider proves the first factor (Tasselli 0.33)', () => {
  const providerOnly = authenticated({ factors: { password: false, totp: false, passkeys: 0, recoveryCodes: false }, reauthentication: { password: false, providers: ['google'] } });
  const totpBegin = { state: null, value: { sharedSecret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/App:ada?secret=JBSWY3DPEHPK3PXP', expiresAt: new Date(Date.now() + 600_000).toISOString() } };
  const back = (resume: Record<string, string>, session = 's1') => sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session, resume, expiresAt: Date.now() + 60_000 }));
  afterEach(() => sessionStorage.clear());

  it('asks the dialog, which sends a provider-only person to the provider with the enrollment to resume; nothing begins here', async () => {
    const navigate = vi.fn();
    const { client, user } = mount({
      state: providerOnly,
      handlers: { '/reauthentication/external/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
      dialog: { reauthenticationProviders: ['google'], providerLabel: () => 'Google', navigate },
    });
    await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Phone');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Continue with Google' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/api/oidc/navigate'));
    expect(JSON.parse(sessionStorage.getItem('kit.reauthentication')!)).toMatchObject({ provider: 'google', session: 's1', resume: { enrollment: 'totp', name: 'Phone' } });
    expect(client.count('/factors/totp/enrollment')).toBe(0);
  });

  it('back from the provider, has the BFF hold the proof and begins the authenticator app under it at once', async () => {
    back({ enrollment: 'totp', name: 'Phone' });
    const order: string[] = [];
    const { client } = mount({
      state: providerOnly,
      handlers: { '/reauthentication/external/complete': () => (order.push('complete'), Promise.resolve({ state: null })), '/factors/totp/enrollment': () => (order.push('begin'), Promise.resolve(totpBegin)) },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
    });
    await screen.findByLabelText('Authenticator code');
    expect(order).toEqual(['complete', 'begin']);
    expect(client.calls.find((call) => call.path === '/factors/totp/enrollment')?.body).toEqual({ name: 'Phone' });
    expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
  });

  it('back from the provider, begins the passkey and, when the browser wants a press, keeps the options for it', async () => {
    back({ enrollment: 'passkey', name: 'Laptop' });
    let creates = 0;
    const create = vi.fn(async () => (++creates === 1 ? Promise.reject(new DOMException('needs a press', 'NotAllowedError')) : { toJSON: () => ({ id: 'new-cred' }) }));
    stubPasskeys(create);
    const { client, user } = mount({
      state: providerOnly,
      handlers: {
        '/reauthentication/external/complete': { state: null },
        '/factors/passkeys/enrollment': { state: null, value: { publicKey: { challenge: 'AQ', user: { id: 'AQ' }, timeout: 30_000 }, expiresAt: new Date(Date.now() + 300_000).toISOString() } },
        '/factors/passkeys/enrollment/complete': { state: null, value: { signInAgainForMfa: false } },
      },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
    });
    await user.click(await screen.findByRole('button', { name: 'Create the passkey' }));
    await waitFor(() => expect(client.count('/factors/passkeys/enrollment/complete')).toBe(1));
    expect(client.calls.at(-1)?.body).toMatchObject({ name: 'Laptop' });
    expect(client.count('/factors/passkeys/enrollment')).toBe(1);
  });

  it('a refused completion begins nothing and says why; a marker of another session is dropped', async () => {
    back({ enrollment: 'totp', name: 'Phone' });
    const { client } = mount({
      state: providerOnly,
      handlers: { '/reauthentication/external/complete': () => Promise.reject(failure('Bff.FlowExpired', { status: 409 })) },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
    });
    await waitFor(() => expect(alertText()).toContain('expired'));
    expect(client.count('/factors/totp/enrollment')).toBe(0);

    back({ enrollment: 'totp', name: 'Phone' }, 'another-session');
    const other = fakeClient({}, providerOnly, { '/api/factors': { state: null, value: [] } });
    render(SecurityHost, { props: { config: { client: other }, panel: { primaryProof: true, reauthenticationProviders: ['google'] } } });
    await waitFor(() => expect(other.reads).toContain('/api/sessions'));
    expect(other.calls).toEqual([]);
    expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
  });

  it('back with a provider refusal the server read, shows its code on the name step and calls no completion', async () => {
    back({ enrollment: 'totp', name: 'Phone' });
    const refused = { ...providerOnly, oidc: { provider: 'google', purpose: 'reauthenticate', outcome: 'rejected' as const, code: 'Authentication.ReauthenticationRejected' } };
    const client = fakeClient({}, providerOnly, { '/api/factors': { state: null, value: [] } });
    render(SecurityHost, { props: { config: { client }, panel: { primaryProof: true, reauthenticationProviders: ['google'], initialState: refused } } });
    await waitFor(() => expect(alertText()).toContain('The provider did not confirm it was you.'));
    expect(client.calls).toEqual([]);
    expect(screen.getByLabelText('Name')).toBeTruthy();
    // Beside the form it refused, inside the enrollment, not after the sessions at the end of the panel.
    const error = document.querySelector('.kit-feedback__error')!;
    expect(error.closest('.kit-security__enrol')?.contains(screen.getByLabelText('Name'))).toBe(true);
    expect(document.querySelector('.kit-security > .kit-feedback')).toBeNull();
  });

  it('back with a provider refusal its own first read reports, shows its code and calls no completion', async () => {
    back({ enrollment: 'passkey', name: 'Laptop' });
    const { client } = mount({
      state: { ...providerOnly, oidc: { provider: 'google', purpose: 'reauthenticate', outcome: 'rejected', code: 'Authentication.ExternalRejected' } },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
    });
    await waitFor(() => expect(alertText()).not.toBe(''));
    expect(client.calls).toEqual([]);
  });

  it('with the providers on the panel but not on the dialog, a provider-only person still enrolls, as in 0.4.1', async () => {
    const { client, user } = mount({
      state: providerOnly,
      handlers: { '/factors/totp/enrollment': totpBegin },
      panel: { primaryProof: true, reauthenticationProviders: ['google'] },
      dialog: true,
    });
    await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Authenticator code');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(client.count('/factors/totp/enrollment')).toBe(1);
  });

  it('without the providers named, a provider-only person begins as before, with no question', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({ state: providerOnly, handlers: { '/factors/totp/enrollment': totpBegin }, config: { stepUp }, panel: { primaryProof: true } });
    await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Authenticator code');
    expect(stepUp).not.toHaveBeenCalled();
    expect(client.count('/factors/totp/enrollment')).toBe(1);
  });
});

describe('SecurityPanel: removing a method', () => {
  it('confirms, removes through the BFF, reads the list again and says so after the dialog closed', async () => {
    const client = fakeClient({ '/factors/remove': { state: null } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
    render(SecurityHost, { props: { config: { client }, dialog: true } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Remove \u2068Phone\u2069?' });
    client.setState(authenticated({ factors: { password: true, totp: false, passkeys: 1, recoveryCodes: false } }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.calls.at(-1)).toEqual({ path: '/factors/remove', body: { factorId: 'f-1' }, method: 'DELETE' });
    await waitFor(() => expect(statusText()).toBe('The method was removed.'));
    expect(factorReads(client)).toHaveLength(2);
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
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await user.type(await screen.findByLabelText(/^Password/), 'pw{Enter}');
    await waitFor(() => expect(client.count('/factors/remove')).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('SecurityPanel: the last way to sign in', () => {
  it('says why the method stays when the host refuses to remove it', async () => {
    const { user, client } = mount({ state: withFactors(), factors: factorList, handlers: { '/factors/remove': () => Promise.reject(failure('Authentication.LastLoginMethod', { status: 409 })) } });
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/This is your only way to sign in\. Add another one first/)).toBeTruthy();
    expect(client.count('/factors/remove')).toBe(1);
    expect(screen.getByText('Phone')).toBeTruthy();
  });
});

describe('SecurityPanel: renaming a method', () => {
  it('offers it only when the product asks', async () => {
    mount({ state: withFactors(), factors: factorList });
    await screen.findByText('Phone');
    expect(screen.queryByRole('button', { name: 'Rename \u2068Phone\u2069' })).toBeNull();
  });

  it('sends the new name, reads the list again and says so', async () => {
    const { client, user } = mount({ state: withFactors(), factors: factorList, handlers: { '/factors/rename': { state: null } }, panel: { renameFactors: true } });
    await user.click(await screen.findByRole('button', { name: 'Rename \u2068Phone\u2069' }));
    const field = screen.getByLabelText(/^Name/) as HTMLInputElement;
    expect(field.value).toBe('Phone');
    expect(document.activeElement).toBe(field);
    await user.clear(field);
    await user.keyboard('{Enter}');
    expect(screen.getByText('Fill in this field.')).toBeTruthy();
    expect(client.calls).toEqual([]);
    await user.type(field, '  Work phone {Enter}');
    await waitFor(() => expect(statusText()).toBe('The method was renamed.'));
    expect(client.calls).toEqual([{ path: '/factors/rename', body: { factorId: 'f-1', name: 'Work phone' }, method: 'POST' }]);
    expect(factorReads(client)).toHaveLength(2);
    expect(screen.queryByLabelText(/^Name/)).toBeNull();
  });

  it('keeps the form and what was typed when the BFF refuses, and Cancel closes it', async () => {
    const { user } = mount({ state: withFactors(), factors: factorList, handlers: { '/factors/rename': () => Promise.reject(refusal404) }, panel: { renameFactors: true } });
    await user.click(await screen.findByRole('button', { name: 'Rename \u2068Phone\u2069' }));
    await user.type(screen.getByLabelText(/^Name/), ' 2{Enter}');
    await waitFor(() => expect(screen.getAllByRole('alert').some((element) => element.textContent !== '')).toBe(true));
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe('Phone 2');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText(/^Name/)).toBeNull();
  });
  const refusal404 = Object.assign(new Error('Bff.RequestRejected'), { code: 'Bff.RequestRejected', status: 404 });

  it('isolates a name that could reorder the sentence around it', async () => {
    const { user } = mount({ state: withFactors(), factors: [{ ...factorList[0], name: '\u202eenohp' }], panel: { renameFactors: true } });
    expect(await screen.findByRole('button', { name: 'Rename \u2068enohp\u2069' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Remove \u2068enohp\u2069' }));
    expect(within(screen.getByRole('alertdialog')).getByText('Remove \u2068enohp\u2069?')).toBeTruthy();
  });

  it('shows when a method was last used, where the host says it', async () => {
    const list = [{ ...factorList[0], lastUsedAt: '2026-04-05T10:00:00Z' }, { ...factorList[1], lastUsedAt: null }];
    mount({ state: withFactors(), factors: list });
    expect(await screen.findByText(/last used .*2026/)).toBeTruthy();
    expect(screen.getAllByText(/last used/)).toHaveLength(1);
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

  const hex = ['0123456789ABCDEF0123456789ABCDEF', 'FEDCBA9876543210FEDCBA9876543210'];
  const grouped = ['0123 4567 89AB CDEF 0123 4567 89AB CDEF', 'FEDC BA98 7654 3210 FEDC BA98 7654 3210'];

  // jsdom has no object URLs and no navigation: both are stood in for, and the press on the hidden link is recorded.
  function stubDownloads() {
    const created: Blob[] = [];
    const clicked: { href: string; download: string; connected: boolean }[] = [];
    const create = vi.fn((blob: Blob) => (created.push(blob), `blob:test/${created.length}`));
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download, connected: this.isConnected });
    });
    return {
      created,
      clicked,
      create,
      revoke,
      restore: () => {
        click.mockRestore();
        Reflect.deleteProperty(URL, 'createObjectURL');
        Reflect.deleteProperty(URL, 'revokeObjectURL');
      },
    };
  }

  async function generate(panel: Partial<SecurityPanelProps> = {}) {
    const { client, user } = mount({ state: withFactors(), factors: factorList, handlers: { '/factors/recovery-codes': { state: null, value: { codes: hex } } }, panel });
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    await screen.findByRole('list', { name: 'Your recovery codes' });
    return { client, user };
  }

  it('shows a 32 character code in groups of four and copies it as shown', async () => {
    const { user } = await generate();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const items = within(screen.getByRole('list', { name: 'Your recovery codes' })).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(grouped);
    await user.click(screen.getByRole('button', { name: 'Copy the recovery codes' }));
    expect(writeText).toHaveBeenCalledWith(grouped.join('\n'));
  });

  it('downloads the codes as a text file with a header, revokes its address and says so', async () => {
    const downloads = stubDownloads();
    try {
      const { user } = await generate({ appName: 'Example', account: 'ada@example.com', recoveryCodesFilename: 'example-codes.txt', formatInstant: () => '2 Dec 2026, 10:00' });
      await user.click(screen.getByRole('button', { name: 'Download .txt with the recovery codes' }));
      expect(downloads.clicked).toEqual([{ href: 'blob:test/1', download: 'example-codes.txt', connected: true }]);
      expect(document.querySelector('a[download]')).toBeNull();
      const [blob] = downloads.created;
      expect(blob!.type).toBe('text/plain;charset=utf-8');
      expect(await blob!.text()).toBe(
        ['Example recovery codes', 'Account: ada@example.com', 'Generated: 2 Dec 2026, 10:00', 'Each code works once. Keep this file somewhere safe.', '', ...grouped, ''].join('\n'),
      );
      await waitFor(() => expect(downloads.revoke).toHaveBeenCalledWith('blob:test/1'));
      expect(screen.getByText('Download started: example-codes.txt').getAttribute('role')).toBe('status');
    } finally {
      downloads.restore();
    }
  });

  it('names the file generically, also for an empty name, and leaves out the lines the product does not give', async () => {
    const downloads = stubDownloads();
    try {
      const { user } = await generate({ recoveryCodesFilename: '', formatInstant: () => 'today' });
      await user.click(screen.getByRole('button', { name: 'Download .txt with the recovery codes' }));
      expect(downloads.clicked[0]!.download).toBe('recovery-codes.txt');
      expect(await downloads.created[0]!.text()).toBe(['Recovery codes', 'Generated: today', 'Each code works once. Keep this file somewhere safe.', '', ...grouped, ''].join('\n'));
    } finally {
      downloads.restore();
    }
  });

  it('revokes a download address still pending when the panel goes', async () => {
    const downloads = stubDownloads();
    try {
      const client = fakeClient({ '/factors/recovery-codes': { state: null, value: { codes: hex } } }, withFactors(), { '/api/factors': { state: null, value: factorList } });
      const { unmount } = render(SecurityHost, { props: { config: { client } } });
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
      await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
      // A plain click, so no timer runs before the unmount.
      (await screen.findByRole('button', { name: 'Download .txt with the recovery codes' })).click();
      expect(downloads.create).toHaveBeenCalledTimes(1);
      expect(downloads.revoke).not.toHaveBeenCalled();
      unmount();
      expect(downloads.revoke).toHaveBeenCalledWith('blob:test/1');
    } finally {
      downloads.restore();
    }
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

describe('SecurityPanel: a product without recovery codes', () => {
  // A person who made codes before, signed in with one of them: every text that could name the codes has its chance.
  const holder = withFactors({ degradedRecovery: true, factors: { password: true, totp: true, passkeys: 1, recoveryCodes: true } });
  const regions = () => screen.getAllByRole('region').map((region) => document.getElementById(region.getAttribute('aria-labelledby')!)?.textContent);
  const headings = () => screen.getAllByRole('heading').map((heading) => heading.textContent);

  it('leaves out the section and the summary row, and gives no advice about codes to a person who has some', async () => {
    const { client } = mount({ state: holder, factors: factorList, panel: { recoveryCodes: false } });
    await screen.findByText('Phone');
    await waitFor(() => expect(client.reads).toContain('/api/sessions'));
    expect(screen.getByRole('note').textContent).toBe('You signed in with a recovery code. Add a method.');
    expect([...document.querySelectorAll('dl dt')].map((term) => term.textContent)).toEqual(['Password', 'Authenticator app', 'Passkeys']);
    expect(document.querySelectorAll('dl > div')).toHaveLength(3);
    expect(regions()).toEqual(['Sign-in methods', 'Sessions']);
    expect(headings()).toEqual(['Sign-in methods', 'Sessions']);
    // Nothing else in the markup, closed dialogs and accessible names included, says a word about codes.
    screen.getByRole('note').remove();
    expect(document.querySelector('.kit-security')!.outerHTML).not.toMatch(/recovery|codes/i);
  });

  it('says it in Italian too', async () => {
    mount({ state: holder, factors: factorList, panel: { recoveryCodes: false }, config: { messages: kitMessagesIt } });
    await screen.findByText('Phone');
    expect(screen.getByRole('note').textContent).toBe("Hai effettuato l'accesso con un codice di recupero. Aggiungi un metodo.");
    screen.getByRole('note').remove();
    expect(document.querySelector('.kit-security')!.outerHTML).not.toMatch(/recuper|codic/i);
  });

  it('goes by keyboard from the last method to the sessions, with nothing between', async () => {
    const { user } = mount({ state: holder, factors: factorList, panel: { recoveryCodes: false } });
    await screen.findByText('Phone');
    screen.getByRole('button', { name: 'Remove \u2068Passkey\u2069' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sign out other sessions' }));
  });

  it('keeps new codes on screen when they are hidden meanwhile, and goes to the methods once they are saved', async () => {
    const client = fakeClient({ '/factors/recovery-codes': { state: null, value: { codes: ['aaaa-1111'] } } }, holder, { '/api/factors': { state: null, value: factorList } });
    const { rerender } = render(SecurityHost, { props: { config: { client } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    const list = await screen.findByRole('list', { name: 'Your recovery codes' });
    await rerender({ config: { client }, panel: { recoveryCodes: false } });
    expect(list.isConnected).toBe(true);
    await user.click(screen.getByRole('button', { name: 'I saved them' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Sign-in methods' })));
    expect(regions()).toEqual(['Sign-in methods', 'Sessions']);
  });

  it('still says what changed', async () => {
    const { user, client } = mount({ state: holder, factors: factorList, handlers: { '/factors/remove': { state: null, value: undefined } }, panel: { recoveryCodes: false } });
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(statusText()).toBe('The method was removed.'));
    expect(client.count('/factors/remove')).toBe(1);
  });

  it.each([
    ['by default', {}],
    ['when true', { recoveryCodes: true }],
  ])('shows both %s, with the advice to make new codes', async (_, panel) => {
    mount({ state: holder, factors: factorList, panel });
    await screen.findByText('Phone');
    expect(screen.getByRole('note').textContent).toBe('You signed in with a recovery code. Add a method and new recovery codes.');
    expect([...document.querySelectorAll('dl dt')].map((term) => term.textContent)).toEqual(['Password', 'Authenticator app', 'Passkeys', 'Recovery codes']);
    expect(regions()).toEqual(['Sign-in methods', 'Recovery codes', 'Sessions']);
    expect(screen.getByRole('button', { name: 'Generate recovery codes' })).toBeTruthy();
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

  it.each([
    ['the anonymous state', { state: { status: 'anonymous' as const, csrf: 'csrf-2' } }],
    ['no state', { state: null }],
  ])('shows nothing of the account after signing out everywhere answered %s, with no callback', async (_, answer) => {
    const { user } = mount({ handlers: { '/session/revoke-all': answer }, factors: [{ id: 'f1', name: 'Laptop key', method: 'passkey', createdAt: '2026-10-01T00:00:00Z' }] });
    await screen.findByText('Laptop key');
    await user.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(statusText()).toBe('Sign in to continue.'));
    expect(screen.queryByText('Laptop key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();
  });

  const live = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    profile: 'browser',
    clientId: 'browser',
    createdAt: '2026-11-20T08:00:00Z',
    lastRefreshedAt: '2026-11-30T18:30:00Z',
    absoluteExpiresAt: '2026-12-20T08:00:00Z',
    refreshExpiresAt: '2026-12-14T18:30:00Z',
    persistent: true,
    current: false,
    impersonation: false,
    loginInformation: null,
    ...extra,
  });
  const listed = [
    live('s1', { current: true, loginInformation: { userAgent: '<img src=x onerror="window.hit=1">', deviceName: null, clientVersion: null } }),
    live('s2', { profile: 'native', loginInformation: { userAgent: 'A'.repeat(512), deviceName: 'Work phone', clientVersion: '2.1' } }),
    live('s3', { impersonation: true }),
  ];
  const withSessions = (sessions: unknown, setup: Setup = {}) => {
    const client = fakeClient(setup.handlers ?? {}, setup.state ?? plain, { '/api/factors': { state: null, value: [] }, '/api/sessions': sessions as never });
    render(SecurityHost, { props: { config: { client, ...setup.config }, panel: setup.panel ?? {}, dialog: setup.dialog ?? false } });
    return { client, user: userEvent.setup() };
  };
  const rows = (region: HTMLElement) => [...region.querySelectorAll('li')];

  it('lists the live sessions, marks this device and a support session, and shows client text as text', async () => {
    withSessions({ state: null, value: { sessions: listed } });
    const region = await screen.findByRole('region', { name: 'Sessions' });
    await waitFor(() => expect(rows(region)).toHaveLength(3));
    const [mine, phone, support] = rows(region);
    expect(within(mine!).getByText('This device')).toBeTruthy();
    expect(within(mine!).getByText('Web browser', { selector: 'bdi' })).toBeTruthy();
    expect(within(mine!).getByText('<img src=x onerror="window.hit=1">')).toBeTruthy();
    expect(region.querySelector('img')).toBeNull();
    expect((window as { hit?: number }).hit).toBeUndefined();
    expect(within(phone!).getByText('Work phone', { selector: 'bdi' })).toBeTruthy();
    expect(within(phone!).getByText(`${'A'.repeat(87)}...`)).toBeTruthy();
    expect(within(support!).getByText('Support access')).toBeTruthy();
    expect(within(support!).queryByText('This device')).toBeNull();
    expect(within(support!).getByRole('button', { name: `Sign out \u2068Web browser\u2069 (Support access), signed in ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse('2026-11-20T08:00:00Z'))}` })).toBeTruthy();
    const created = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse('2026-11-20T08:00:00Z'));
    expect(within(phone!).getByText(new RegExp(`^Signed in ${created.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, last active`))).toBeTruthy();
    expect(within(mine!).getByRole('button', { name: 'Sign out on this device' })).toBeTruthy();
    expect(within(phone!).getByRole('button', { name: `Sign out \u2068Work phone\u2069, signed in ${created}` })).toBeTruthy();
    expect(screen.getByText('Sessions in your other apps are not listed. Signing out other sessions ends them too.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out other sessions' })).toBeTruthy();
  });

  it('isolates a device name with bidi controls in the dialog title and the accessible name', async () => {
    const { user } = withSessions({ state: null, value: { sessions: [listed[0], live('s4', { loginInformation: { userAgent: null, deviceName: '\u202eenohp', clientVersion: null } })] } });
    const region = await screen.findByRole('region', { name: 'Sessions' });
    await waitFor(() => expect(rows(region)).toHaveLength(2));
    const button = within(rows(region)[1]!).getByRole('button', { name: /^Sign out \u2068enohp\u2069, signed in / });
    await user.click(button);
    expect(within(screen.getByRole('alertdialog')).getByText('Sign out \u2068enohp\u2069?')).toBeTruthy();
  });

  it('says in a live region that the list is loading, failed or empty', async () => {
    let finish: (value: unknown) => void = () => {};
    const client = fakeClient({}, plain, { '/api/factors': { state: null, value: [] } });
    const get = client.get.bind(client);
    client.get = (async (path: string) => (path === '/api/sessions' ? new Promise<unknown>((resolve) => (finish = resolve)) : get(path))) as typeof client.get;
    render(SecurityHost, { props: { config: { client } } });
    const region = await screen.findByRole('region', { name: 'Sessions' });
    const status = within(region).getByRole('status');
    await waitFor(() => expect(status.textContent).toBe('Loading your sessions'));
    finish({ state: null, value: { sessions: [] } });
    await waitFor(() => expect(status.textContent).toBe('No session is listed.'));
    expect(within(region).getByRole('status')).toBe(status);
  });

  it('formats the instants with the provider formatter', async () => {
    withSessions({ state: null, value: { sessions: [listed[0]] } }, { config: { formatInstant: (instant: string) => `at ${instant.slice(0, 10)}` } });
    expect(await screen.findByText('Signed in at 2026-11-20, last active at 2026-11-30')).toBeTruthy();
  });

  it('shows no list and no failure when the host or the session offers none', async () => {
    for (const refusal of [failure('Backend.RequestFailed', { status: 404, source: 'backend' }), failure('Impersonation.ActorRefused', { status: 409, source: 'backend' }), failure('Authentication.SessionRestricted', { status: 403, source: 'backend' })]) {
      const { client } = withSessions(refusal);
      await waitFor(() => expect(client.reads).toContain('/api/sessions'));
      const region = await screen.findByRole('region', { name: 'Sessions' });
      await waitFor(() => expect(within(region).queryByText('Loading your sessions')).toBeNull());
      expect(rows(region)).toHaveLength(0);
      expect(within(region).queryByText('Your sessions could not be loaded.')).toBeNull();
      expect(within(region).getByRole('button', { name: 'Sign out everywhere' })).toBeTruthy();
      document.body.innerHTML = '';
    }
  });

  it('says when the sessions could not be read and tries again', async () => {
    const { client, user } = withSessions(failure('Bff.NetworkFailure'));
    const region = await screen.findByRole('region', { name: 'Sessions' });
    expect(await within(region).findByText('Your sessions could not be loaded.')).toBeTruthy();
    await user.click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(client.reads.filter((path) => path === '/api/sessions')).toHaveLength(2));
  });

  it('signs out another session after a confirmation and a step-up, rereads the list and says so', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = withSessions(
      { state: null, value: { sessions: listed } },
      { handlers: { '/session/revoke': (_body, attempt) => (attempt === 1 ? Promise.reject(refusal) : { state: plain }) }, config: { stepUp } },
    );
    const region = await screen.findByRole('region', { name: 'Sessions' });
    await waitFor(() => expect(rows(region)).toHaveLength(3));
    await user.click(within(rows(region)[1]!).getByRole('button', { name: /^Sign out \u2068Work phone\u2069/ }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Sign out \u2068Work phone\u2069?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(statusText()).toBe('The session was signed out.'));
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(client.calls.filter((call) => call.path === '/session/revoke').map((call) => call.body)).toEqual([{ sessionId: 's2' }, { sessionId: 's2' }]);
    expect(client.reads.filter((path) => path === '/api/sessions')).toHaveLength(2);
  });

  it('signs out this device from its own row and tells the product', async () => {
    const onSignedOut = vi.fn();
    const { client, user } = withSessions({ state: null, value: { sessions: listed } }, { handlers: { '/session/revoke': { state: { status: 'anonymous', csrf: 'csrf-2' } } }, panel: { onSignedOut } });
    await user.click(await screen.findByRole('button', { name: 'Sign out on this device' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Sign out on this device?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(client.calls.map((call) => [call.path, call.body])).toEqual([['/session/revoke', { sessionId: 's1' }]]);
  });

  it('keeps a long unbroken client text inside a narrow panel', async () => {
    withSessions({ state: null, value: { sessions: [live('s9', { loginInformation: { userAgent: 'B'.repeat(512), deviceName: 'C'.repeat(100), clientVersion: null } })] } });
    const region = await screen.findByRole('region', { name: 'Sessions' });
    await waitFor(() => expect(rows(region)).toHaveLength(1));
    const texts = [...rows(region)[0]!.querySelectorAll('bdi')].map((element) => Array.from(element.textContent ?? '').length);
    expect(texts).toEqual([60, 90]);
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

describe('SecurityPanel: the network the request comes from', () => {
  const network = () => document.querySelector('.kit-security__network');
  const withAccess = (access: CeremonyIdentity['access']) => withFactors({ access });

  it('names the recognized network', async () => {
    mount({ state: withAccess({ zone: { id: 'office', displayName: 'Main office' }, reason: null }) });
    await waitFor(() => expect(network()?.textContent).toBe('Recognized network: \u2068Main office\u2069'));
  });

  it('says when the address is outside every network', async () => {
    mount({ state: withAccess({ zone: null, reason: null }) });
    await waitFor(() => expect(network()?.textContent).toBe("Outside your organization's networks"));
  });

  it('shows nothing when the state has no access member', async () => {
    mount({ state: withFactors() });
    await screen.findByRole('region', { name: 'Sign-in methods' });
    expect(network()).toBeNull();
  });

  it('words the line in Italian', async () => {
    mount({ state: withAccess({ zone: { id: 'office', displayName: 'Sede' }, reason: null }), config: { messages: kitMessagesIt } });
    await waitFor(() => expect(network()?.textContent).toBe('Rete riconosciuta: \u2068Sede\u2069'));
    expect(kitMessagesIt['kit.security.network_outside']).toBe('Fuori dalle reti della tua organizzazione');
  });

  it('shows the name as text and isolates one with bidirectional characters', async () => {
    mount({ state: withAccess({ zone: { id: 'x', displayName: '<b>Sede</b> \u202e' }, reason: null }) });
    await waitFor(() => expect(network()?.textContent).toBe('Recognized network: \u2068<b>Sede</b> \u2069'));
    expect(network()?.querySelector('b')).toBeNull();
  });
});

describe('SecurityPanel: remembered devices (Tasselli 0.34)', () => {
  const remembered = (rememberedFactor: NonNullable<CeremonyIdentity['access']>['rememberedFactor']) => withFactors({ access: { zone: null, reason: null, rememberedFactor } });
  const region = () => screen.findByRole('region', { name: 'Remembered devices' });
  const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(Date.parse('2026-12-20T10:00:00Z'));

  it('shows nothing when the host has no remembered factor', async () => {
    mount({ state: withFactors() });
    await screen.findByRole('region', { name: 'Sign-in methods' });
    expect(screen.queryByRole('region', { name: 'Remembered devices' })).toBeNull();
  });

  it('says when this device is remembered, until when and where, and forgets only this one without a step-up', async () => {
    const after = remembered({ active: false, expiresAt: null, scope: null });
    const { client, user } = mount({
      state: remembered({ active: true, expiresAt: '2026-12-20T10:00:00Z', scope: 'zone' }),
      handlers: { '/remembered-factors/forget': { state: after, value: { revoked: 1 } } },
    });
    const panel = await region();
    expect(panel.querySelector('.kit-security__remembered')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(`This device is remembered until ${day}. It counts on your organization's networks only.`);
    await user.click(within(panel).getByRole('button', { name: 'Forget this device' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(statusText()).toBe('This device is forgotten.'));
    expect(client.calls.map((call) => call.path)).toEqual(['/remembered-factors/forget']);
    expect((await region()).querySelector('.kit-security__remembered')?.textContent?.trim()).toBe('This device is not remembered.');
    expect(screen.queryByRole('button', { name: 'Forget this device' })).toBeNull();
  });

  it('names an any-network grant and one the host cannot date', async () => {
    mount({ state: remembered({ active: true, expiresAt: null, scope: 'anyNetwork' }) });
    expect((await region()).querySelector('.kit-security__remembered')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('This device is remembered. It counts on any network.');
  });

  it('offers to forget all devices also when this one is not remembered, through the step-up', async () => {
    const { client, user } = mount({ state: remembered({ active: false, expiresAt: null, scope: null }), handlers: { '/remembered-factors/forget-all': { state: null, value: { revoked: 2 } } } });
    const panel = await region();
    expect(within(panel).queryByRole('button', { name: 'Forget this device' })).toBeNull();
    await user.click(within(panel).getByRole('button', { name: 'Forget all devices' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(statusText()).toBe('All devices are forgotten.'));
    expect(client.count('/remembered-factors/forget-all')).toBe(1);
  });

  it('words the section in Italian', async () => {
    mount({ state: remembered({ active: true, expiresAt: '2026-12-20T10:00:00Z', scope: 'anyNetwork' }), config: { messages: kitMessagesIt } });
    const panel = await screen.findByRole('region', { name: 'Dispositivi ricordati' });
    expect(panel.querySelector('.kit-security__remembered')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(`Questo dispositivo è ricordato fino al ${day}. Vale su qualsiasi rete.`);
    expect(within(panel).getByRole('button', { name: 'Dimentica questo dispositivo' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Dimentica tutti i dispositivi' })).toBeTruthy();
  });
});

describe('SecurityPanel: fresh factor for account changes (Tasselli 0.36)', () => {
  const accountChange = { mode: 'freshFactor', removalLevel: 'matchRemoved', maximumAgeSeconds: 300 };
  const fresh = withFactors({ stepUp: { assurance: 'multiFactor', methods: ['totp', 'passkey'] }, accountChange });
  const asked = (level: string) => ({ error: undefined, purpose: 'accountChange', accountChange: { level } });
  const removePhone = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
  };

  it('asks the step-up for the change before a removal, then removes once', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({ state: fresh, factors: factorList, handlers: { '/factors/remove': { state: null } }, config: { stepUp } });
    await removePhone(user);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(stepUp.mock.calls).toEqual([[asked('multiFactor')]]);
    expect(client.calls).toEqual([{ path: '/factors/remove', body: { factorId: 'f-1' }, method: 'DELETE' }]);
  });

  it('asks a person whose only factor is the app for it, and offers them new recovery codes', async () => {
    const stepUp = vi.fn(async () => true);
    const state = authenticated({ stepUp: { assurance: 'multiFactor', methods: ['deviceKeyApproval'] }, accountChange });
    const { user } = mount({ state, handlers: { '/factors/recovery-codes': { state: null, value: { codes: ['a'.repeat(32)] } } }, config: { stepUp } });
    await user.click(await screen.findByRole('button', { name: /recovery codes/i }));
    const confirm = screen.queryByRole('alertdialog');
    if (confirm) await user.click(within(confirm).getAllByRole('button').at(-1)!);
    await waitFor(() => expect(stepUp.mock.calls).toEqual([[asked('multiFactor')]]));
  });

  it('asks a passkey for a passkey removal under matchRemoved', async () => {
    stubPasskeys();
    const stepUp = vi.fn(async () => true);
    const { user } = mount({ state: fresh, factors: factorList, handlers: { '/factors/remove': { state: null } }, config: { stepUp } });
    await user.click(await screen.findByRole('button', { name: 'Remove \u2068Passkey\u2069' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(stepUp).toHaveBeenCalledWith(asked('phishingResistant')));
  });

  it('sends nothing when the person closes the step-up, and asks only once', async () => {
    const stepUp = vi.fn(async () => false);
    const { client, user } = mount({ state: fresh, factors: factorList, handlers: { '/factors/remove': { state: null } }, config: { stepUp } });
    await removePhone(user);
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('Verify your identity to continue.'));
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(client.calls).toEqual([]);
  });

  it('asks before new recovery codes and before an enrollment begins', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({
      state: withFactors({ factors: { password: true, totp: false, passkeys: 1, recoveryCodes: true }, stepUp: { assurance: 'multiFactor', methods: ['passkey'] }, accountChange }),
      factors: factorList,
      handlers: { '/factors/recovery-codes': { state: null, value: { codes: ['aaaa-1111'] } }, '/factors/totp/enrollment': { state: null, value: { sharedSecret: 'SECRET', provisioningUri: 'otpauth://totp/x?secret=SECRET' } } },
      config: { stepUp },
    });
    await user.click(await screen.findByRole('button', { name: 'Generate recovery codes' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Add an authenticator app' }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Authenticator code');
    expect(stepUp.mock.calls).toEqual([[asked('multiFactor')], [asked('multiFactor')]]);
    expect(client.calls.map((call) => call.path)).toEqual(['/factors/recovery-codes', '/factors/totp/enrollment']);
  });

  it('asks nothing before a change in Session mode, nor for a person without a factor', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({ state: withFactors(), factors: factorList, handlers: { '/factors/remove': { state: null } }, config: { stepUp } });
    await removePhone(user);
    await waitFor(() => expect(client.count('/factors/remove')).toBe(1));
    expect(stepUp).not.toHaveBeenCalled();
    document.body.innerHTML = '';
    const bare = mount({ state: authenticated({ accountChange }), handlers: { '/factors/totp/enrollment': { state: null, value: { sharedSecret: 'SECRET', provisioningUri: 'otpauth://totp/x?secret=SECRET' } } }, config: { stepUp } });
    await bare.user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
    await bare.user.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Authenticator code');
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('asks the step-up of a refused enrollment begin for the change, and in Session mode as before', async () => {
    for (const [state, request] of [
      [authenticated({ accountChange }), { error: refusal, purpose: 'accountChange' }],
      [authenticated(), { error: refusal }],
    ] as const) {
      let begins = 0;
      const stepUp = vi.fn(async () => true);
      const { user } = mount({ state, handlers: { '/factors/totp/enrollment': () => (++begins === 1 ? Promise.reject(refusal) : Promise.resolve({ state: null, value: { sharedSecret: 'SECRET', provisioningUri: 'otpauth://totp/x?secret=SECRET' } })) }, config: { stepUp } });
      await user.click(await screen.findByRole('button', { name: 'Add an authenticator app' }));
      await user.click(await screen.findByRole('button', { name: 'Continue' }));
      await screen.findByLabelText('Authenticator code');
      expect(stepUp.mock.calls).toEqual([[request]]);
      document.body.innerHTML = '';
    }
  });

  it('asks a custom handler once before the removal and once for its refusal without a purpose, then removes', async () => {
    let attempts = 0;
    const held = { ...fresh, stepUpProof: { expiresAt: new Date(Date.now() + 60_000).toISOString(), purpose: 'accountChange' } };
    let client: FakeClient;
    // The product's own handler: it verifies and the BFF then holds an account change proof.
    const stepUp = vi.fn(async () => {
      client.setState(held);
      return true;
    });
    const mounted = mount({
      state: fresh,
      factors: factorList,
      handlers: {
        '/factors/remove': () => {
          // The proof went with the removal: the BFF holds none after it.
          client.setState(fresh);
          return ++attempts === 1 ? Promise.reject(refusal) : Promise.resolve({ state: null });
        },
      },
      config: { stepUp },
    });
    client = mounted.client;
    await removePhone(mounted.user);
    await waitFor(() => expect(client.count('/factors/remove')).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(stepUp.mock.calls).toEqual([[asked('multiFactor')], [{ error: refusal, purpose: 'accountChange' }]]);
  });

  it('asks nothing before a change while the BFF already holds an account change proof', async () => {
    const stepUp = vi.fn(async () => true);
    const held = { ...fresh, stepUpProof: { expiresAt: new Date(Date.now() + 60_000).toISOString(), purpose: 'accountChange' } };
    const { client, user } = mount({ state: held, factors: factorList, handlers: { '/factors/remove': { state: null } }, config: { stepUp } });
    await removePhone(user);
    await waitFor(() => expect(client.count('/factors/remove')).toBe(1));
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('says from when a removal refused for a recent factor may be asked again', async () => {
    const availableAt = '2026-12-19T10:00:00Z';
    const stepUp = vi.fn(async () => true);
    const { user } = mount({ state: fresh, factors: factorList, handlers: { '/factors/remove': () => Promise.reject(failure('Authentication.RecentFactorCooldown', { status: 409, source: 'backend', params: { availableAt } })) }, config: { stepUp } });
    await removePhone(user);
    const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(availableAt));
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe(`A sign-in method added recently cannot remove this one before ${time}. Try again then, or confirm with an older method.`));
  });
});


describe('SecurityPanel: a method without "Remove"', () => {
  const remove = (name: string) => screen.queryByRole('button', { name: `Remove \u2068${name}\u2069` });
  const keepTotp = (factor: { method: string }) => factor.method !== 'totp';

  it('offers it on every row without the option', async () => {
    mount({ state: withFactors(), factors: factorList });
    expect(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' })).toBeTruthy();
    expect(remove('Passkey')).toBeTruthy();
  });

  it('hides the button of the refused row only, and keeps its details and rename', async () => {
    mount({ state: withFactors(), factors: factorList, panel: { canRemoveFactor: keepTotp, renameFactors: true } });
    expect(await screen.findByRole('button', { name: 'Remove \u2068Passkey\u2069' })).toBeTruthy();
    expect(remove('Phone')).toBeNull();
    expect(screen.getByText('Phone', { selector: 'strong' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rename \u2068Phone\u2069' })).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // What is left where the button was takes no place in the row.
    expect(screen.getByText('Phone', { selector: 'strong' }).closest('li')!.querySelector('.kit-confirm')!.matches(':not(:has(*))')).toBe(true);
  });

  // The function hides the button and nothing else: an open dialog stays, and the backend decides.
  const openThenLock = async (handlers: Setup['handlers'] = {}) => {
    const locked = new SvelteSet<string>();
    const mounted = mount({ state: withFactors(), factors: factorList, handlers, panel: { canRemoveFactor: (factor) => !locked.has(factor.id) } });
    await mounted.user.click(await screen.findByRole('button', { name: 'Remove \u2068Phone\u2069' }));
    locked.add('f-1');
    await waitFor(() => expect(remove('Phone')).toBeNull());
    return { ...mounted, dialog: screen.getByRole('alertdialog') };
  };

  it('leaves an open dialog open, and focus goes to the heading when it closes', async () => {
    const { client, user, dialog } = await openThenLock();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Sign-in methods' })));
    expect(client.count('/factors/remove')).toBe(0);
  });

  it('shows the refusal of the backend for a removal confirmed in that dialog', async () => {
    const { client, user, dialog } = await openThenLock({ '/factors/remove': () => Promise.reject(failure('Authentication.MfaRequired', { status: 409 })) });
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(client.count('/factors/remove')).toBe(1));
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).not.toBe(''));
  });
});

describe('SecurityPanel: a lost authenticator app, in a session opened with a recovery code', () => {
  const recovered = (extra: Parameters<typeof authenticated>[0] = {}) =>
    withFactors({ degradedRecovery: true, session: { id: 's1', assurance: 'recovery' }, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: true }, ...extra });
  const fresh = { accountChange: { mode: 'freshFactor', removalLevel: 'multiFactor', maximumAgeSeconds: 300 }, stepUp: { assurance: 'multiFactor', methods: ['totp'] } };
  const begun = { state: null, value: { sharedSecret: 'NEWKEY', provisioningUri: 'otpauth://totp/x?secret=NEWKEY' } };
  const replace = () => screen.queryByRole('button', { name: 'Replace the authenticator app' });

  it('is offered when the product or the host says so, in such a session, to a person who has an app', async () => {
    const says = { required: true, setupRequired: false, allowedFactors: ['totp', 'passkey'], recoveryReplacement: true as const };
    for (const [state, panel, offered] of [
      [recovered(), { recoveryReplacement: true }, true],
      [recovered(), {}, false],
      [recovered({ mfa: says }), {}, true],
      [recovered({ mfa: says }), { recoveryReplacement: false }, false],
      [withFactors({ mfa: says }), {}, false],
      [withFactors(), { recoveryReplacement: true }, false],
      [recovered({ factors: { password: true, totp: false, passkeys: 1, recoveryCodes: true } }), { recoveryReplacement: true }, false],
      [recovered({ mfa: { required: true, setupRequired: false, allowedFactors: ['passkey'] } }), { recoveryReplacement: true }, false],
    ] as const) {
      document.body.innerHTML = '';
      mount({ state, panel });
      await screen.findByText('You have no second sign-in method yet.');
      expect(replace() !== null).toBe(offered);
      // The line that says an app is there already is for a person who cannot replace it.
      if (offered) expect(screen.queryByText('An authenticator app is already set up.')).toBeNull();
    }
  });

  it('sets up the new app with no verification, in FreshFactor mode too, and says that the old one stopped', async () => {
    const stepUp = vi.fn(async () => true);
    const onChanged = vi.fn();
    const { client, user } = mount({ state: recovered(fresh), panel: { recoveryReplacement: true, onChanged }, config: { stepUp }, handlers: { '/factors/totp/enrollment': begun, '/factors/totp/enrollment/complete': { state: null, value: { signInAgainForMfa: false } } } });
    await waitFor(() => expect(replace()).not.toBeNull());
    await user.click(replace()!);
    const step = section('Replace your authenticator app');
    expect(within(step).getByText(/^Set up the app on the device you have now\./)).toBeTruthy();
    await user.click(within(step).getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(statusText()).toBe('The new authenticator app is set up, and the old one no longer works.'));
    expect(stepUp).not.toHaveBeenCalled();
    expect(client.calls.map(({ path }) => path)).toEqual(['/factors/totp/enrollment', '/factors/totp/enrollment/complete']);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(replace()).toBeNull();
    expect(screen.getByText('An authenticator app is already set up.')).toBeTruthy();
  });

  it('does not ask for a verification when the host refuses, and names the way on', async () => {
    const stepUp = vi.fn(async () => true);
    const { client, user } = mount({ state: recovered(), panel: { recoveryReplacement: true }, config: { stepUp }, handlers: { '/factors/totp/enrollment': () => Promise.reject(refusal) } });
    await waitFor(() => expect(replace()).not.toBeNull());
    await user.click(replace()!);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(alertText()).toBe('The app cannot be replaced from this session. Sign out and sign in again with another recovery code, or contact support.'));
    expect([stepUp.mock.calls.length, client.count('/factors/totp/enrollment')]).toEqual([0, 1]);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(alertText()).toBe('');
  });

  const toCode = async (user: ReturnType<typeof userEvent.setup>) => {
    await waitFor(() => expect(replace()).not.toBeNull());
    await user.click(replace()!);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
  };

  it('names the way on when the sign-in grew too old between the key and its code', async () => {
    for (const code of ['Authentication.StepUpRequired', 'Authentication.ReauthenticationRequired']) {
      document.body.innerHTML = '';
      const { user } = mount({ state: recovered(), panel: { recoveryReplacement: true }, handlers: { '/factors/totp/enrollment': begun, '/factors/totp/enrollment/complete': () => Promise.reject(failure(code, { status: 401, source: 'backend' })) } });
      await toCode(user);
      await waitFor(() => expect(alertText()).toBe('The app cannot be replaced from this session. Sign out and sign in again with another recovery code, or contact support.'));
    }
  });

  it('reads the methods again when the answer to the code is lost, and says what they show', async () => {
    const app = (id: string) => ({ state: null, value: [{ id, name: 'Phone', method: 'totp', createdAt: '2026-03-01T10:00:00Z' }] });
    for (const [later, other, says] of [
      [app('f-2'), false, 'done'],
      [app('f-1'), false, /^The old app was not replaced, so the new one does not work yet\. You can try again now\.$/],
      [new Error('unread'), false, /Keep it on your device.*Do not sign out yet/],
      // The session of another person: its app says nothing of this one.
      [app('f-9'), true, /Do not sign out yet/],
    ] as const) {
      document.body.innerHTML = '';
      const reads: Record<string, unknown> = { '/api/factors': app('f-1') };
      const onChanged = vi.fn();
      const client: FakeClient = fakeClient(
        {
          '/factors/totp/enrollment': begun,
          '/factors/totp/enrollment/complete': () => {
            reads['/api/factors'] = later;
            if (other) client.setState(recovered({ session: { id: 's2', assurance: 'recovery' } }));
            return Promise.reject(failure('Bff.NetworkFailure', { status: 0, outcomeUnknown: true }));
          },
        },
        recovered(),
        reads,
      );
      render(SecurityHost, { props: { config: { client }, panel: { recoveryReplacement: true, onChanged } } });
      await screen.findByText('Phone');
      await toCode(userEvent.setup());
      if (says === 'done') {
        await waitFor(() => expect(statusText()).toBe('The new authenticator app is set up, and the old one no longer works.'));
        expect(alertText()).toBe('');
        expect(replace()).toBeNull();
      } else {
        await waitFor(() => expect(alertText()).toMatch(says));
        expect(replace()).not.toBeNull();
      }
      expect(onChanged).toHaveBeenCalledTimes(says === 'done' ? 1 : 0);
      expect(screen.queryByText('NEWKEY')).toBeNull();
      expect(client.count('/factors/totp/enrollment/complete')).toBe(1);
    }
  });

  it('begins once more when a proof the BFF still held raised the session above the recovery code', async () => {
    for (const held of [true, false]) {
      document.body.innerHTML = '';
      const state = { ...recovered(), ...(held ? { stepUpProof: { expiresAt: new Date(Date.now() + 60_000).toISOString() } } : {}) };
      const { client, user } = mount({ state, panel: { recoveryReplacement: true }, handlers: { '/factors/totp/enrollment': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Authentication.FactorAlreadyExists', { status: 409 })) : Promise.resolve(begun)) } });
      await waitFor(() => expect(replace()).not.toBeNull());
      await user.click(replace()!);
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      if (held) expect(await screen.findByLabelText('Authenticator code')).toBeTruthy();
      else await waitFor(() => expect(alertText()).toContain('The app cannot be replaced from this session.'));
      expect(client.count('/factors/totp/enrollment')).toBe(held ? 2 : 1);
    }
  });

  it('gives its start to the actions of a product', async () => {
    const seen: unknown[] = [];
    const actions = createRawSnippet<[{ replaceTotp?: () => void; addTotp?: () => void }]>((context) => ({
      render: () => '<button type="button">Mine</button>',
      setup: (element) => {
        seen.push(typeof context().replaceTotp, typeof context().addTotp);
        element.addEventListener('click', () => context().replaceTotp?.());
      },
    }));
    const { user } = mount({ state: recovered(), panel: { recoveryReplacement: true, actions: actions as never } });
    await user.click(await screen.findByRole('button', { name: 'Mine' }));
    expect(section('Replace your authenticator app')).toBeTruthy();
    expect(seen).toEqual(['function', 'undefined']);
  });
});
