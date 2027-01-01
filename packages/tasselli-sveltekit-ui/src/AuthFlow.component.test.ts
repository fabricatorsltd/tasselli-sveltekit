import { createRawSnippet, tick } from 'svelte';
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AuthHost from '../test/AuthHost.svelte';
import { anonymous, authenticated, failure, fakeClient, secondFactor, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import { kitMessagesIt } from './messages-it.js';
import type { AuthFlowProps } from './props.js';

const signedIn = { state: authenticated(), value: { status: 'signedIn' } };
const heading = () => screen.getByRole('heading');
const alertText = () => screen.getAllByRole('alert').map((element) => element.textContent).join('');
const status = () => [...document.querySelectorAll('.kit-feedback__status')].map((element) => element.textContent).join('');

function mount(client: FakeClient, flow: AuthFlowProps = {}, extra: { mode?: string; token?: string; config?: Record<string, unknown> } = {}) {
  render(AuthHost, { props: { config: { client, ...extra.config }, flow, mode: extra.mode as never, token: extra.token } });
  return userEvent.setup();
}

function stubPasskeys(get: () => Promise<unknown> = async () => ({ toJSON: () => ({ id: 'cred' }) })) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
}

afterEach(() => {
  Reflect.deleteProperty(window, 'PublicKeyCredential');
  Reflect.deleteProperty(window, 'isSecureContext');
  Reflect.deleteProperty(navigator, 'credentials');
});

describe('AuthFlow: an ended session', () => {
  it('says the access policy asked for a second factor, though the read after it is plainly anonymous, until the person acts', async () => {
    const client = fakeClient({ '/login/password': signedIn }, anonymous());
    const user = mount(client, { initialState: anonymous({ sessionError: 'expired-or-revoked', sessionErrorCode: 'Authentication.MfaLoginRequired' }) });
    expect(alertText()).toContain('A second factor is required here. Sign in again and use it.');
    await waitFor(() => expect(client.calls).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(alertText()).toContain('A second factor is required here. Sign in again and use it.');
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'correct horse{Enter}');
    await waitFor(() => expect(client.count('/login/password')).toBe(1));
    expect(alertText()).not.toContain('second factor');
  });

  it('says the session ended when its own read reports a refused refresh with no cause', async () => {
    mount(fakeClient({}, anonymous({ sessionError: 'expired-or-revoked' })));
    await waitFor(() => expect(alertText()).toContain('Your session ended. Sign in again.'));
  });

  it('says nothing for a plain anonymous state', async () => {
    mount(fakeClient());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryAllByRole('alert').map((element) => element.textContent).join('')).toBe('');
  });
});

describe('AuthFlow: a host that accepts only an email', () => {
  const invalid = () => screen.getByLabelText('Email').getAttribute('aria-invalid');

  it('words the password reset for the login the host accepts, and keeps the words of a product', async () => {
    const client = fakeClient();
    const open = (flow: AuthFlowProps, messages?: Record<string, string>) => mount(client, flow, { mode: 'reset-request', config: { messages } });
    open({ loginIdentifier: 'email' });
    expect(screen.getByText('Enter your email and we send instructions.')).toBeTruthy();
    cleanup();
    open({});
    expect(screen.getByText('Enter your username or email and we send instructions.')).toBeTruthy();
    cleanup();
    open({ loginIdentifier: 'email' }, { 'kit.auth.reset_text': 'Write your work address.' });
    expect(screen.getByText('Write your work address.')).toBeTruthy();
    cleanup();
    open({ loginIdentifier: 'email' }, { ...kitMessagesIt, 'kit.auth.reset_text': 'Scrivi il tuo indirizzo di lavoro.' });
    expect(screen.getByText('Scrivi il tuo indirizzo di lavoro.')).toBeTruthy();
  });

  it('asks for an email on every screen and does not send a username', async () => {
    const client = fakeClient({ '/password-reset/request': { state: null }, '/login/email-link': { state: null } });
    const user = mount(client, { loginIdentifier: 'email' });
    expect(screen.queryByLabelText('Username or email')).toBeNull();
    expect(screen.getByLabelText('Email').getAttribute('inputmode')).toBe('email');
    expect(screen.getByLabelText('Email').getAttribute('autocomplete')).toBe('username');
    await user.type(screen.getByLabelText('Email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'correct horse{Enter}');
    expect(invalid()).toBe('true');
    for (const [link, path] of [['Forgot your password?', '/password-reset/request'], ['Email me a sign-in link', '/login/email-link']] as const) {
      await user.click(screen.getByRole('button', { name: link }));
      await user.clear(screen.getByLabelText('Email'));
      await user.type(screen.getByLabelText('Email'), 'ada{Enter}');
      expect(invalid()).toBe('true');
      expect(screen.getByText('Type the full email address, such as name@example.com.')).toBeTruthy();
      expect(client.calls).toEqual([]);
      await user.type(screen.getByLabelText('Email'), '@example.com');
      expect(invalid()).toBeNull();
      await user.type(screen.getByLabelText('Email'), '{Enter}');
      await waitFor(() => expect(client.calls.map((call) => [call.path, call.body])).toEqual([[path, { login: 'ada@example.com' }]]));
      client.calls.length = 0;
      await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    }
  });

  it('says an empty field is empty, and does not ask for the passkeys of a username', async () => {
    stubPasskeys();
    const client = fakeClient();
    const user = mount(client, { loginIdentifier: 'email', passkeyByLogin: true });
    await user.type(screen.getByLabelText('Password'), 'correct horse{Enter}');
    expect(screen.getByText('Fill in this field.')).toBeTruthy();
    await user.type(screen.getByLabelText('Email'), 'ada');
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    expect(screen.getByText('Type the full email address, such as name@example.com.')).toBeTruthy();
    expect(client.calls).toEqual([]);
  });
});

describe('AuthFlow: password login', () => {
  it('shows the sign-in screen with labelled fields and does not take focus on load', () => {
    mount(fakeClient());
    expect(heading().textContent).toBe('Sign in');
    expect(heading().tagName).toBe('H1');
    expect(screen.getByLabelText('Username or email')).toBeTruthy();
    expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('password');
    expect(document.activeElement).toBe(document.body);
  });

  it('signs in, clears the password and tells the product', async () => {
    const client = fakeClient({ '/login/password': signedIn });
    const onSignedIn = vi.fn();
    const user = mount(client, { onSignedIn });
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'correct horse{Enter}');
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(onSignedIn.mock.calls[0]![0].status).toBe('authenticated');
    expect(client.calls).toEqual([{ path: '/login/password', body: { login: 'ada', password: 'correct horse' }, method: 'POST' }]);
    await waitFor(() => expect(status()).toBe('You are signed in.'));
    expect(screen.queryByLabelText('Password')).toBeNull();
  });

  it('sends a pasted password longer than 128 characters whole', async () => {
    const client = fakeClient({ '/login/password': signedIn });
    const user = mount(client);
    const long = 'p'.repeat(300);
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.click(screen.getByLabelText('Password'));
    await user.paste(long);
    expect(screen.getByLabelText('Password').hasAttribute('maxlength')).toBe(false);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(client.count('/login/password')).toBe(1));
    expect((client.calls[0]!.body as { password: string }).password).toBe(long);
  });

  it('marks empty fields beside them and sends nothing', async () => {
    const client = fakeClient({ '/login/password': signedIn });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getAllByText('Fill in this field.')).toHaveLength(2);
    expect(screen.getByLabelText('Username or email').getAttribute('aria-invalid')).toBe('true');
    expect(client.calls).toEqual([]);
  });

  it('drops the mark of an empty field as soon as the person types in it', async () => {
    const user = mount(fakeClient());
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.type(screen.getByLabelText('Username or email'), 'a');
    expect(screen.getAllByText('Fill in this field.')).toHaveLength(1);
    expect(screen.getByLabelText('Username or email').getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByLabelText('Password').getAttribute('aria-invalid')).toBe('true');
    await user.type(screen.getByLabelText('Password'), 'b');
    expect(screen.queryByText('Fill in this field.')).toBeNull();
    expect(screen.getByLabelText('Password').getAttribute('aria-invalid')).toBeNull();
  });

  it('keeps the person typing after a refusal: the name stays, the password goes, the reason is announced', async () => {
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials', { traceId: 'b'.repeat(32) })) });
    const user = mount(client);
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'nope{Enter}');
    await waitFor(() => expect(alertText()).toContain('The sign-in details are not right'));
    expect((screen.getByLabelText('Username or email') as HTMLInputElement).value).toBe('ada');
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('b'.repeat(32))).toBeTruthy();
  });

  it('ties a refusal to the fields that were sent, and only until the next attempt', async () => {
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) });
    const user = mount(client);
    const name = screen.getByLabelText('Username or email');
    const secret = screen.getByLabelText('Password');
    const describedBy = (element: HTMLElement) => (element.getAttribute('aria-describedby') ?? '').split(' ');
    expect(describedBy(name).some((ref) => document.getElementById(ref)?.getAttribute('role') === 'alert')).toBe(false);
    await user.type(name, 'ada');
    await user.type(secret, 'nope{Enter}');
    await waitFor(() => expect(alertText()).toContain('The sign-in details are not right'));
    for (const field of [name, secret]) {
      const line = describedBy(field).map((ref) => document.getElementById(ref)).find((element) => element?.getAttribute('role') === 'alert');
      expect(line?.textContent).toContain('The sign-in details are not right');
    }
    await user.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    const again = screen.getByLabelText('Username or email');
    expect(describedBy(again).some((ref) => document.getElementById(ref)?.getAttribute('role') === 'alert')).toBe(false);
  });

  it('unties a field the person edits from the refusal, and keeps the refusal on the page', async () => {
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) });
    const user = mount(client);
    const name = screen.getByLabelText('Username or email');
    const secret = screen.getByLabelText('Password');
    const tied = (element: HTMLElement) => (element.getAttribute('aria-describedby') ?? '').split(' ').some((ref) => document.getElementById(ref)?.getAttribute('role') === 'alert');
    await user.type(name, 'ada');
    await user.type(secret, 'nope{Enter}');
    await waitFor(() => expect(alertText()).toContain('The sign-in details are not right'));
    expect(tied(name) && tied(secret)).toBe(true);
    await user.type(name, 'x');
    expect(tied(name)).toBe(false);
    expect(tied(secret)).toBe(true);
    expect(alertText()).toContain('The sign-in details are not right');
  });

  it('maps a failure through the product callback before the Kit words', async () => {
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) });
    const user = mount(client, {}, { config: { errorMessage: (error: { code?: string }) => (error.code === 'Authentication.InvalidCredentials' ? 'Wrong details, friend.' : undefined) } });
    await user.type(screen.getByLabelText('Username or email'), 'a');
    await user.type(screen.getByLabelText('Password'), 'b{Enter}');
    await waitFor(() => expect(alertText()).toBe('Wrong details, friend.'));
  });

  it('reports an account that is not linked and hands the product its handle', async () => {
    const params = { registration: 'handle', registrationExpiresAt: 5 };
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.AccountNotLinked', { params })) });
    const onAccountNotLinked = vi.fn();
    const user = mount(client, { onAccountNotLinked });
    await user.type(screen.getByLabelText('Username or email'), 'a');
    await user.type(screen.getByLabelText('Password'), 'b{Enter}');
    await waitFor(() => expect(onAccountNotLinked).toHaveBeenCalledWith(params));
    expect(alertText()).toContain('No account is linked');
  });

  it('answers a state that is unavailable and does not send', async () => {
    const client = fakeClient({ '/login/password': signedIn }, { status: 'unavailable', csrf: 'c', error: { code: 'Bff.BackendUnavailable', status: 503 } });
    const user = mount(client);
    await waitFor(() => expect(alertText()).toBe('Sign-in is not available right now. Try again later.'));
    await user.type(screen.getByLabelText('Username or email'), 'a');
    await user.type(screen.getByLabelText('Password'), 'b{Enter}');
    expect(client.calls).toEqual([]);
  });

  it('says why when the access policy refuses the state, in both languages and without the rule', async () => {
    for (const [code, state, english, translated] of [
      ['Authentication.AccessDenied', 403, 'This is not allowed from where you are or in this situation. Contact your administrator if you need access.', "Da dove ti trovi o in questa situazione non è consentito. Se ti serve l'accesso, contatta l'amministratore."],
      ['Authentication.AccessPolicyUnavailable', 503, 'Access could not be checked right now. Try again in a moment.', "Non è stato possibile verificare l'accesso in questo momento. Riprova tra poco."],
    ] as const) {
      for (const [text, config] of [
        [english, {}],
        [translated, { messages: kitMessagesIt }],
        ['The words of the product', { errorMessage: () => 'The words of the product' }],
      ] as const) {
        const client = fakeClient({ '/login/password': signedIn }, { status: 'unavailable', csrf: 'c', error: { code, status: state } });
        const user = mount(client, {}, { config });
        await waitFor(() => expect(alertText()).toBe(text));
        await user.type(screen.getByLabelText('Password'), 'b{Enter}');
        expect(client.calls).toEqual([]);
        cleanup();
      }
    }
  });

  it('keeps the general text for any other code of an unavailable state', async () => {
    mount(fakeClient({}, { status: 'unavailable', csrf: 'c', error: { code: 'Authentication.AttemptsExceeded', status: 429 } }));
    await waitFor(() => expect(alertText()).toBe('Sign-in is not available right now. Try again later.'));
  });

  it('shows no sign-in form to someone already signed in', () => {
    mount(fakeClient({}, authenticated()), { initialState: authenticated() });
    expect(status()).toBe('You are signed in.');
    expect(screen.queryByLabelText('Password')).toBeNull();
  });

  it('takes the heading level and the product header and footer snippets', () => {
    const snippet = (text: string) => createRawSnippet<[{ title: string }]>((context) => ({ render: () => `<p data-testid="${text}">${text}:${context().title}</p>` }));
    mount(fakeClient(), { headingLevel: 2, header: snippet('header') as never, footer: snippet('footer') as never });
    expect(heading().tagName).toBe('H2');
    expect(screen.getByTestId('header').textContent).toBe('header:Sign in');
    expect(screen.getByTestId('footer').textContent).toBe('footer:Sign in');
  });

  it('keeps its live regions mounted', () => {
    mount(fakeClient());
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });
});

describe('AuthFlow: the second factor', () => {
  const login = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'pw{Enter}');
  };

  it('moves to the second step, names it, offers the methods and runs a code', async () => {
    const client = fakeClient({
      '/login/password': { state: secondFactor(['totp', 'recovery']), value: { status: 'secondFactorRequired' } },
      '/login/second-factor/totp': signedIn,
    });
    const onSignedIn = vi.fn();
    const user = mount(client, { onSignedIn });
    await login(user);
    await waitFor(() => expect(heading().textContent).toBe('Confirm it is you'));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    const group = screen.getByRole('group', { name: 'Second step' });
    expect(within(group).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent?.trim())).toEqual(['Authenticator app', 'Recovery code']);
    expect(screen.getByText(/^Valid until /)).toBeTruthy();
    await user.type(screen.getByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(client.calls.at(-1)).toEqual({ path: '/login/second-factor/totp', body: { code: '123456' }, method: 'POST' });
  });

  it('runs a recovery code through its own operation', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp', 'recovery']) }, '/login/second-factor/recovery': signedIn });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('radio', { name: 'Recovery code' }));
    await user.type(screen.getByRole('textbox', { name: 'Recovery code' }), 'abcd-efgh{Enter}');
    await waitFor(() => expect(client.count('/login/second-factor/recovery')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ code: 'abcd-efgh' });
  });

  it('sends a recovery code pasted in the groups SecurityPanel shows, as pasted: Tasselli strips the spaces', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp', 'recovery']) }, '/login/second-factor/recovery': signedIn });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('radio', { name: 'Recovery code' }));
    await user.click(screen.getByRole('textbox', { name: 'Recovery code' }));
    await user.paste('0123 4567 89AB CDEF 0123 4567 89AB CDEF');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(client.count('/login/second-factor/recovery')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ code: '0123 4567 89AB CDEF 0123 4567 89AB CDEF' });
  });

  it('keeps the screen after a wrong code, clears the field and says why', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) }, '/login/second-factor/totp': () => Promise.reject(failure('Authentication.InvalidProof')) });
    const user = mount(client);
    await login(user);
    const field = await screen.findByLabelText('Authenticator code');
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    expect(heading().textContent).toBe('Confirm it is you');
    expect((field as HTMLInputElement).value).toBe('');
  });

  it('goes back to sign-in when the second step ended on the server, keeping the reason', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) }, '/login/second-factor/totp': () => Promise.reject(failure('Authentication.InvalidProof')) });
    const user = mount(client);
    await login(user);
    const field = await screen.findByLabelText('Authenticator code');
    // The BFF ended the login (a repeated step): the state read after the failure says anonymous.
    client.setState(anonymous({ flowError: 'Authentication.InvalidProof' }));
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(alertText()).toContain('That code was not accepted');
  });

  it('goes back to sign-in with the access refusal when the policy denied the second factor', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) }, '/login/second-factor/totp': () => Promise.reject(failure('Authentication.AccessDenied', { status: 403, source: 'backend' })) });
    const user = mount(client);
    await login(user);
    const field = await screen.findByLabelText('Authenticator code');
    // The BFF spent the login with the refusal: the state read after the failure says anonymous, without a flow error.
    client.setState(anonymous());
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(alertText()).toContain('This is not allowed from where you are or in this situation.');
  });

  it('goes back to sign-in with the access refusal in Italian', async () => {
    const { kitMessagesIt } = await import('./messages-it.js');
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) }, '/login/second-factor/totp': () => Promise.reject(failure('Authentication.AccessDenied', { status: 403, source: 'backend' })) });
    const user = mount(client, {}, { config: { messages: kitMessagesIt } });
    await user.type(screen.getByLabelText('Nome utente o email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'pw{Enter}');
    const field = await screen.findByLabelText("Codice dell'app di autenticazione");
    client.setState(anonymous());
    await user.type(field, '000000{Enter}');
    await waitFor(() => expect(alertText()).toContain('Da dove ti trovi o in questa situazione non è consentito.'));
    expect(heading().textContent).toBe('Accedi');
  });

  it('lapses: says so and starts again with a cancel', async () => {
    const client = fakeClient({ '/login/password': { state: { ...secondFactor(['totp'], Date.now() + 40), flow: 'shown-flow' } }, '/cancel': { state: anonymous() } });
    const user = mount(client);
    await login(user);
    await waitFor(() => expect(alertText()).toBe('This sign-in expired. Start again.'));
    await user.click(screen.getByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(client.calls.find(({ path }) => path === '/cancel')?.body).toEqual({ flow: 'shown-flow' });
  });

  it('moves focus from the code to the heading when it lapses', async () => {
    const user = mount(fakeClient({ '/login/password': { state: secondFactor(['totp'], Date.now() + 400) } }));
    await login(user);
    const field = await screen.findByLabelText('Authenticator code');
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    field.focus();
    await waitFor(() => expect(field.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(alertText()).toBe('This sign-in expired. Start again.');
  });

  it('leaves focus outside the component where it is when the second step lapses', async () => {
    const user = mount(fakeClient({ '/login/password': { state: secondFactor(['totp'], Date.now() + 400) } }));
    await login(user);
    const field = await screen.findByLabelText('Authenticator code');
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    const outside = document.body.appendChild(document.createElement('button'));
    try {
      outside.focus();
      await waitFor(() => expect(field.isConnected).toBe(false));
      await tick();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('cancels the login on request', async () => {
    const client = fakeClient({ '/login/password': { state: { ...secondFactor(['totp']), flow: 'shown-flow' } }, '/cancel': { state: null } });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('button', { name: 'Cancel sign-in' }));
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(client.calls.find(({ path }) => path === '/cancel')?.body).toEqual({ flow: 'shown-flow' });
  });

  it('goes back locally when the server supplied no cancel scope', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) } });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('button', { name: 'Cancel sign-in' }));
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(client.count('/cancel')).toBe(0);
  });

  it('returns to sign-in with a message when the continuation is gone', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) }, '/login/second-factor/totp': () => Promise.reject(failure('Bff.FlowExpired', { status: 409 })) });
    const user = mount(client);
    await login(user);
    client.setState(anonymous());
    await user.type(await screen.findByLabelText('Authenticator code'), '1{Enter}');
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(alertText()).toContain('This step expired');
  });

  it('runs a passkey as the second step through the browser', async () => {
    const get = vi.fn(async () => ({ toJSON: () => ({ id: 'cred' }) }));
    stubPasskeys(get);
    const client = fakeClient({
      '/login/password': { state: secondFactor(['passkey', 'recovery']) },
      '/login/second-factor/passkey': { state: null, value: { publicKey: { challenge: 'AQ' }, expiresAt: 'x' } },
      '/login/second-factor/passkey/complete': signedIn,
    });
    const user = mount(client);
    await login(user);
    expect(await screen.findByText('Use your passkey when the browser asks.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Use a passkey' }));
    await waitFor(() => expect(client.count('/login/second-factor/passkey/complete')).toBe(1));
    expect(get).toHaveBeenCalledTimes(1);
    expect(client.calls.at(-1)!.body).toEqual({ credential: { id: 'cred', clientExtensionResults: {} } });
  });

  it('offers the second step a browser cannot run only as what it can', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['passkey']) } });
    const user = mount(client);
    await login(user);
    expect(await screen.findByText('None of the second steps this account asks for can be used in this browser.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel sign-in' })).toBeTruthy();
  });
});

describe('AuthFlow: passkeys in autofill', () => {
  const begun = (expiresAt = 'x') => ({ state: null, value: { publicKey: { challenge: 'AQ' }, expiresAt } });
  type Request = { mediation?: string; signal: AbortSignal };
  // A browser that offers passkeys in autofill: every request waits until `pick` answers the latest one.
  function stubAutofill(available = true) {
    const requests: Request[] = [];
    let answer: (credential: unknown) => void = () => {};
    stubPasskeys(((input: Request) => {
      requests.push(input);
      return new Promise((resolve) => (answer = resolve));
    }) as never);
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => available;
    return { requests, pick: () => answer({ toJSON: () => ({ id: 'cred' }) }) };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  afterEach(() => vi.useRealTimers());

  it('is off by default', async () => {
    const browser = stubAutofill();
    const client = fakeClient({ '/login/passkey': begun() });
    mount(client);
    await settle();
    expect(client.calls).toEqual([]);
    expect(browser.requests).toEqual([]);
    expect(screen.getByLabelText('Username or email').getAttribute('autocomplete')).toBe('username');
  });

  it('begins nothing where the browser cannot do it', async () => {
    stubAutofill(false);
    const client = fakeClient({ '/login/passkey': begun() });
    mount(client, { passkeyAutofill: true });
    await settle();
    expect(client.calls).toEqual([]);
  });

  it('signs in with the passkey the person picks, with the form usable until then', async () => {
    const browser = stubAutofill();
    const client = fakeClient({ '/login/passkey': begun(), '/login/passkey/complete': signedIn });
    const onSignedIn = vi.fn();
    mount(client, { passkeyAutofill: true, onSignedIn });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    expect(browser.requests[0]!.mediation).toBe('conditional');
    expect(screen.getByLabelText('Username or email').getAttribute('autocomplete')).toBe('username webauthn');
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).not.toBe('true');
    browser.pick();
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(client.calls.map((call) => call.path)).toEqual(['/login/passkey', '/login/passkey/complete']);
    await settle();
    expect(client.count('/login/passkey')).toBe(1);
  });

  it('ends the request when the password is sent, and starts again after a refusal', async () => {
    const browser = stubAutofill();
    const client = fakeClient({ '/login/passkey': begun(), '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) });
    const user = mount(client, { passkeyAutofill: true });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'wrong{Enter}');
    await waitFor(() => expect(browser.requests).toHaveLength(2));
    expect(browser.requests[0]!.signal.aborted).toBe(true);
    expect(browser.requests[1]!.signal.aborted).toBe(false);
    expect(alertText()).not.toBe('');
  });

  it('ends the request before the passkey button asks for one', async () => {
    const browser = stubAutofill();
    const client = fakeClient({ '/login/passkey': begun(), '/login/passkey/complete': signedIn });
    const user = mount(client, { passkeyAutofill: true });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(browser.requests).toHaveLength(2));
    expect(browser.requests[0]!.signal.aborted).toBe(true);
    expect(browser.requests[1]!.mediation).toBeUndefined();
    browser.pick();
    await waitFor(() => expect(client.count('/login/passkey/complete')).toBe(1));
  });

  it('ends the request on another screen and starts again on the way back', async () => {
    const browser = stubAutofill();
    const user = mount(fakeClient({ '/login/passkey': begun() }), { passkeyAutofill: true });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    await waitFor(() => expect(browser.requests[0]!.signal.aborted).toBe(true));
    await settle();
    expect(browser.requests).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    await waitFor(() => expect(browser.requests).toHaveLength(2));
  });

  it('stays silent and does not insist when the begin or the browser fails', async () => {
    stubPasskeys(async () => Promise.reject(new DOMException('no', 'NotAllowedError')));
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => true;
    const client = fakeClient({ '/login/passkey': begun() });
    mount(client, { passkeyAutofill: true });
    await waitFor(() => expect(client.count('/login/passkey')).toBe(1));
    await settle();
    expect(client.count('/login/passkey')).toBe(1);
    expect(alertText()).toBe('');
  });

  it('repeats a begin whose earlier send, under the same request id, got no answer', async () => {
    const browser = stubAutofill();
    const unknown = () => Promise.reject(failure('Bff.OutcomeUnknown', { status: 409 }));
    const client = fakeClient({ '/login/passkey': (_body: unknown, attempt: number) => (attempt === 1 ? Promise.reject(failure('Bff.NetworkFailure', { status: 503 })) : attempt === 2 ? unknown() : Promise.resolve(begun())), '/login/passkey/complete': signedIn });
    const user = mount(client, { passkeyAutofill: true });
    await waitFor(() => expect(client.count('/login/passkey')).toBe(1));
    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    expect(alertText()).toBe('');
    browser.pick();
    await waitFor(() => expect(client.count('/login/passkey/complete')).toBe(1));
  });

  it('starts again when the page comes back from the back/forward cache', async () => {
    const browser = stubAutofill();
    mount(fakeClient({ '/login/passkey': begun() }), { passkeyAutofill: true });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await waitFor(() => expect(browser.requests).toHaveLength(2));
    expect(browser.requests[0]!.signal.aborted).toBe(true);
  });

  it('begins nothing in a background tab until it is shown', async () => {
    const browser = stubAutofill();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const client = fakeClient({ '/login/passkey': begun() });
    mount(client, { passkeyAutofill: true });
    await settle();
    expect(client.calls).toEqual([]);
    visibility.mockRestore();
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(browser.requests).toHaveLength(1));
  });

  it('begins again when the challenge expires, in a visible page only', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const browser = stubAutofill();
    const client = fakeClient({ '/login/passkey': () => Promise.resolve(begun(new Date(Date.now() + 120_000).toISOString())) });
    mount(client, { passkeyAutofill: true });
    await waitFor(() => expect(browser.requests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(110_000);
    expect(browser.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => expect(browser.requests).toHaveLength(2));
    expect(browser.requests[0]!.signal.aborted).toBe(true);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await vi.advanceTimersByTimeAsync(400_000);
    expect(browser.requests).toHaveLength(2);
    visibility.mockRestore();
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(browser.requests).toHaveLength(3));
  });
});

describe('AuthFlow: passkey login', () => {
  it('shows the button only where WebAuthn works', () => {
    mount(fakeClient());
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
  });

  it('runs the ceremony and signs in', async () => {
    stubPasskeys();
    const client = fakeClient({ '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' }, expiresAt: 'x' } }, '/login/passkey/complete': signedIn });
    const onSignedIn = vi.fn();
    const user = mount(client, { onSignedIn });
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(client.calls.map((call) => call.path)).toEqual(['/login/passkey', '/login/passkey/complete']);
  });

  it('says when the browser cancels it and can be tried again', async () => {
    stubPasskeys(async () => Promise.reject(new DOMException('no', 'NotAllowedError')));
    const client = fakeClient({ '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } } });
    const user = mount(client);
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(alertText()).toBe('The passkey request was cancelled or timed out.'));
    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(client.count('/login/passkey')).toBe(2));
  });

  it('with passkeyByLogin and the login field empty, signs in with a discoverable passkey', async () => {
    stubPasskeys();
    const client = fakeClient({ '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } }, '/login/passkey/complete': signedIn });
    const user = mount(client, { passkeyByLogin: true });
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(client.count('/login/passkey/complete')).toBe(1));
    expect(client.calls.map((call) => call.path)).toEqual(['/login/passkey', '/login/passkey/complete']);
  });

  it('with passkeyByLogin and a login typed, asks for that person\'s passkeys', async () => {
    stubPasskeys();
    const options = { state: null, value: { publicKey: { challenge: 'AQ', allowCredentials: [{ type: 'public-key', id: 'AQID' }] }, expiresAt: 'x' } };
    const client = fakeClient({ '/login/passkey/identifier': options, '/login/passkey/identifier/complete': signedIn, '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } }, '/login/passkey/complete': signedIn });
    const user = mount(client, { passkeyByLogin: true });
    await user.type(screen.getByLabelText('Username or email'), ' ada ');
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(client.count('/login/passkey/identifier/complete')).toBe(1));
    expect(client.calls.map((call) => [call.path, call.body])).toEqual([
      ['/login/passkey/identifier', { login: 'ada' }],
      ['/login/passkey/identifier/complete', { credential: { id: 'cred', clientExtensionResults: {} } }],
    ]);
  });

  it('without passkeyByLogin a typed login is not sent: the passkey stays discoverable', async () => {
    stubPasskeys();
    const client = fakeClient({ '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } }, '/login/passkey/complete': signedIn });
    const user = mount(client);
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(client.count('/login/passkey/complete')).toBe(1));
    expect(client.calls.map((call) => [call.path, call.body])).toEqual([
      ['/login/passkey', {}],
      ['/login/passkey/complete', { credential: { id: 'cred', clientExtensionResults: {} } }],
    ]);
  });

  it('can be turned off', () => {
    stubPasskeys();
    mount(fakeClient(), { passkeys: false });
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
  });
});

describe('AuthFlow: email link', () => {
  it('requests a link, says so without revealing the account, and offers the code screen', async () => {
    const client = fakeClient({ '/login/email-link': { state: null } });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await waitFor(() => expect(heading().textContent).toBe('Sign in with an email link'));
    expect(screen.getByTestId('mode').textContent).toBe('email-link');
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    await user.type(screen.getByLabelText('Username or email'), 'ada{Enter}');
    await waitFor(() => expect(status()).toContain('If an account matches, an email is on its way.'));
    expect(client.calls[0]).toEqual({ path: '/login/email-link', body: { login: 'ada' }, method: 'POST' });
    await user.click(screen.getByRole('button', { name: 'I have a code' }));
    expect(heading().textContent).toBe('Enter your code');
    expect(screen.getByTestId('mode').textContent).toBe('email-link-complete');
  });

  it('completes with the code of the link, prefilled by the product, and signs in', async () => {
    const client = fakeClient({ '/login/email-link/complete': signedIn });
    const onSignedIn = vi.fn();
    const user = mount(client, { onSignedIn }, { mode: 'email-link-complete', token: ' tok-123 ' });
    expect((screen.getByLabelText('Code from the email') as HTMLInputElement).value).toBe(' tok-123 ');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(client.calls[0]!.body).toEqual({ token: 'tok-123' });
    expect(screen.getByTestId('token').textContent).toBe('');
  });

  it('goes to a second step when the login asks for one', async () => {
    const client = fakeClient({ '/login/email-link/complete': { state: secondFactor(['totp']) } });
    const user = mount(client, {}, { mode: 'email-link-complete', token: 'tok' });
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(heading().textContent).toBe('Confirm it is you'));
  });

  it('can be turned off', () => {
    mount(fakeClient(), { emailLink: false });
    expect(screen.queryByRole('button', { name: 'Email me a sign-in link' })).toBeNull();
  });
});

describe('AuthFlow: password reset', () => {
  it('requests, then completes with the policy rule as a hint, and says it is done', async () => {
    const client = fakeClient(
      { '/password-reset/request': { state: null }, '/password-reset/complete': { state: anonymous() } },
      anonymous(),
      { '/api/password-policy': { state: null, value: { minimumLength: 12, maximumLength: 128, minimumLengthWithSecondFactor: 8 } } },
    );
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    expect(heading().textContent).toBe('Reset your password');
    await user.type(screen.getByLabelText('Username or email'), 'ada@example.com{Enter}');
    await waitFor(() => expect(status()).toContain('If an account matches, instructions are on their way.'));
    await user.click(screen.getByRole('button', { name: 'I have a code' }));
    expect(heading().textContent).toBe('Choose a new password');
    await waitFor(() => expect(screen.getByText('At least 12 characters, at most 128.')).toBeTruthy());
    expect(client.reads).toEqual(['/api/password-policy']);
    await user.type(screen.getByLabelText('Code from the email'), 'abc');
    await user.type(screen.getByLabelText('New password'), 'a very long phrase{Enter}');
    await waitFor(() => expect(status()).toContain('Your password was changed.'));
    expect(client.calls.at(-1)).toEqual({ path: '/password-reset/complete', body: { token: 'abc', newPassword: 'a very long phrase' }, method: 'POST' });
    await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    expect(heading().textContent).toBe('Sign in');
  });

  it('does not cap the new password when the policy cannot be read', async () => {
    const client = fakeClient({ '/password-reset/complete': { state: anonymous() } });
    const user = mount(client, {}, { mode: 'reset-complete', token: 'abc' });
    const long = 'n'.repeat(200);
    await user.click(screen.getByLabelText('New password'));
    await user.paste(long);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(client.count('/password-reset/complete')).toBe(1));
    expect((client.calls[0]!.body as { newPassword: string }).newPassword).toBe(long);
  });

  it('works without the policy read and shows a refused code', async () => {
    const client = fakeClient({ '/password-reset/complete': () => Promise.reject(failure('Authentication.InvalidProof')) });
    const user = mount(client, {}, { mode: 'reset-complete', token: 'old' });
    await user.type(screen.getByLabelText('New password'), 'whatever long enough{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    expect(screen.queryByText(/At least/)).toBeNull();
    expect((screen.getByLabelText('New password') as HTMLInputElement).value).toBe('');
  });

  it('ends the reset after a refused write: the inputs go, no resubmit, new instructions are offered', async () => {
    const client = fakeClient({ '/password-reset/complete': () => Promise.reject(failure('Authentication.PasswordWriteRefused', { status: 409, source: 'backend' })) });
    const user = mount(client, {}, { mode: 'reset-complete', token: 'link-token' });
    await user.type(screen.getByLabelText('New password'), 'a good long password{Enter}');
    await waitFor(() => expect(alertText()).toBe('Your password was not changed, and this link cannot be used again. Ask for new instructions.'));
    expect(screen.queryByLabelText('New password')).toBeNull();
    expect(screen.queryByLabelText('Code from the link')).toBeNull();
    expect(screen.getByTestId('token').textContent).toBe('');
    expect(client.count('/password-reset/complete')).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Send new instructions' }));
    expect(screen.getByTestId('mode').textContent).toBe('reset-request');
  });

  it('can be turned off', () => {
    mount(fakeClient(), { passwordReset: false });
    expect(screen.queryByRole('button', { name: 'Forgot your password?' })).toBeNull();
  });
});

describe('AuthFlow: providers', () => {
  it('starts a provider login through the begin operation and follows the BFF path', async () => {
    const client = fakeClient({ '/oidc/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } });
    const navigate = vi.fn();
    const user = mount(client, { providers: ['google'], providerLabel: () => 'Google', navigate });
    await user.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/api/oidc/navigate'));
    // The page is leaving: the controls stay locked.
    expect(screen.getByRole('button', { name: 'Continue with Google' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps no typed password on the page it leaves for a provider', async () => {
    const client = fakeClient({ '/oidc/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } });
    const navigate = vi.fn();
    const user = mount(client, { providers: ['google'], navigate });
    await user.type(screen.getByLabelText('Password'), 'correct horse');
    await user.click(screen.getByRole('button', { name: 'Continue with google' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe(''));
  });

  it('takes the product path for a provider', async () => {
    const client = fakeClient({ '/auth/start/entra': { state: null, value: { navigate: '/api/oidc/navigate' } } });
    const navigate = vi.fn();
    const user = mount(client, { providers: ['entra'], providerPath: (id) => `/auth/start/${id}`, navigate });
    await user.click(screen.getByRole('button', { name: 'Continue with entra' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
  });

  it('does not follow an address that is not a path of this site', async () => {
    const client = fakeClient({ '/oidc/google/begin': { state: null, value: { navigate: 'https://evil.example/' } } });
    const navigate = vi.fn();
    const user = mount(client, { providers: ['google'], navigate });
    await user.click(screen.getByRole('button', { name: 'Continue with google' }));
    await waitFor(() => expect(alertText()).not.toBe(''));
    expect(navigate).not.toHaveBeenCalled();
  });

  for (const target of ['//evil.example/', '/\\evil.example/', '/\\/evil.example/', '/\t/evil.example/', 'javascript:alert(1)']) {
    it(`does not follow ${JSON.stringify(target)}, which leaves this origin`, async () => {
      const client = fakeClient({ '/oidc/google/begin': { state: null, value: { navigate: target } } });
      const navigate = vi.fn();
      const user = mount(client, { providers: ['google'], navigate });
      await user.click(screen.getByRole('button', { name: 'Continue with google' }));
      await waitFor(() => expect(alertText()).not.toBe(''));
      expect(navigate).not.toHaveBeenCalled();
    });
  }

  it('lets the product draw each provider row', async () => {
    const client = fakeClient({ '/oidc/google/begin': { state: null, value: { navigate: '/api/oidc/navigate' } } });
    const navigate = vi.fn();
    const row = createRawSnippet<[{ provider: string; label: string; start: () => void }]>((context) => ({
      render: () => `<button type="button" data-testid="row">${context().provider}:${context().label}</button>`,
      setup: (element) => {
        element.addEventListener('click', () => context().start());
      },
    }));
    const user = mount(client, { providers: ['google'], providerRow: row as never, navigate });
    expect(screen.getByTestId('row').textContent).toBe('google:google');
    await user.click(screen.getByTestId('row'));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
  });
});

describe('AuthFlow: returning from a provider', () => {
  it('finishes the login on its own and tells the product', async () => {
    const client = fakeClient({ '/login/oidc/complete': signedIn });
    const onSignedIn = vi.fn();
    mount(client, { onSignedIn }, { mode: 'oidc-return' });
    expect(heading().textContent).toBe('Finishing sign-in');
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(client.count('/login/oidc/complete')).toBe(1);
  });

  it('shows a flow that failed outside the page and goes back without calling complete', async () => {
    const client = fakeClient({ '/cancel': { state: anonymous() } }, anonymous({ flowError: 'Bff.OidcCallbackRejected', flow: 'shown-flow' }));
    const user = mount(client, {}, { mode: 'oidc-return' });
    await waitFor(() => expect(alertText()).toBe('The sign-in with your provider did not finish. Try again.'));
    expect(client.count('/login/oidc/complete')).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(client.calls.find(({ path }) => path === '/cancel')?.body).toEqual({ flow: 'shown-flow' });
  });

  it('says a provider login refused for a factor kept in the app should finish there, and a plain refusal keeps the provider message', async () => {
    mount(fakeClient({}, anonymous({ flowError: 'Authentication.MfaSetupRequired', flowErrorReason: 'factorElsewhere', flow: 'shown-flow' })), {}, { mode: 'oidc-return' });
    await waitFor(() => expect(alertText()).toBe("This account's second factor is in the app on your device. Finish this in the app, or contact your administrator."));
    document.body.innerHTML = '';
    mount(fakeClient({}, anonymous({ flowError: 'Authentication.MfaSetupRequired', flow: 'shown-flow' })), {}, { mode: 'oidc-return' });
    await waitFor(() => expect(alertText()).toBe('The sign-in with your provider did not finish. Try again.'));
  });

  it('offers a retry when finishing failed', async () => {
    let attempt = 0;
    const client = fakeClient({ '/login/oidc/complete': () => (++attempt === 1 ? Promise.reject(failure('Bff.NetworkFailure', { status: 0 })) : Promise.resolve(signedIn)) });
    const onSignedIn = vi.fn();
    const user = mount(client, { onSignedIn }, { mode: 'oidc-return' });
    await waitFor(() => expect(alertText()).toContain('The server could not be reached'));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
  });

  it('takes a second step after the provider when the login asks for one', async () => {
    const client = fakeClient({ '/login/oidc/complete': { state: secondFactor(['totp']) } });
    mount(client, {}, { mode: 'oidc-return' });
    await waitFor(() => expect(heading().textContent).toBe('Confirm it is you'));
  });
});

describe('AuthFlow: while a request runs', () => {
  function deferred() {
    let settle!: (value: unknown) => void;
    const promise = new Promise((resolve) => (settle = resolve));
    return { promise, settle };
  }

  it('keeps the links focusable and ignores them, so focus never falls to the page', async () => {
    const answer = deferred();
    const client = fakeClient({ '/login/password': () => answer.promise as never });
    const user = mount(client);
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'pw{Enter}');
    const forgot = screen.getByRole('button', { name: 'Forgot your password?' });
    expect(forgot.getAttribute('aria-disabled')).toBe('true');
    expect(forgot.hasAttribute('disabled')).toBe(false);
    await user.click(forgot);
    expect(document.activeElement).toBe(forgot);
    expect(heading().textContent).toBe('Sign in');
    answer.settle(signedIn);
    await waitFor(() => expect(status()).toBe('You are signed in.'));
  });

  it('keeps the method radios focusable and does not change the method', async () => {
    const answer = deferred();
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp', 'recovery']) }, '/login/second-factor/totp': () => answer.promise as never });
    const user = mount(client);
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'pw{Enter}');
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
    const group = screen.getByRole('group', { name: 'Second step' });
    expect(group.getAttribute('aria-disabled')).toBe('true');
    expect(group.hasAttribute('disabled')).toBe(false);
    const recovery = within(group).getByRole('radio', { name: 'Recovery code' }) as HTMLInputElement;
    await user.click(recovery);
    expect(document.activeElement).toBe(recovery);
    expect(recovery.checked).toBe(false);
    expect((within(group).getByRole('radio', { name: 'Authenticator app' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText('Authenticator code')).toBeTruthy();
    answer.settle(signedIn);
    await waitFor(() => expect(status()).toBe('You are signed in.'));
  });
});

describe('AuthFlow: password suffix', () => {
  type Control = { name: string; visible: boolean; toggle: () => void; setVisible: (visible: boolean) => void };
  // A show/hide button of the product's: each click records what the control said, then toggles it.
  function eye(seen: Array<{ name: string; visible: boolean }>) {
    return createRawSnippet<[Control]>((control) => ({
      render: () => `<button type="button" data-testid="eye-${control().name}">Show</button>`,
      setup: (element) => {
        element.addEventListener('click', () => {
          seen.push({ name: control().name, visible: control().visible });
          control().toggle();
        });
      },
    }));
  }
  const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

  it('renders the snippet after the password and switches the input type when it toggles', async () => {
    const seen: Array<{ name: string; visible: boolean }> = [];
    const user = mount(fakeClient(), { passwordSuffix: eye(seen) as never });
    expect(input('Password').type).toBe('password');
    expect(input('Password').autocomplete).toBe('current-password');
    expect(input('Password').closest('.kit-field__control')?.querySelector('[data-testid="eye-password"]')).toBeTruthy();
    expect(screen.queryByTestId('eye-login')).toBeNull();
    await user.click(screen.getByTestId('eye-password'));
    expect(input('Password').type).toBe('text');
    await user.click(screen.getByTestId('eye-password'));
    expect(input('Password').type).toBe('password');
    expect(seen).toEqual([
      { name: 'password', visible: false },
      { name: 'password', visible: true },
    ]);
  });

  it('hides the password again once a sign-in attempt clears it', async () => {
    const client = fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) });
    const user = mount(client, { passwordSuffix: eye([]) as never });
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(input('Password'), 'nope');
    await user.click(screen.getByTestId('eye-password'));
    expect(input('Password').type).toBe('text');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(alertText()).toContain('The sign-in details are not right'));
    expect(input('Password').value).toBe('');
    expect(input('Password').type).toBe('password');
  });

  it('gives the new password of the reset its own control, hidden after the attempt', async () => {
    const seen: Array<{ name: string; visible: boolean }> = [];
    const client = fakeClient({ '/password-reset/complete': () => Promise.reject(failure('Authentication.InvalidProof')) });
    const user = mount(client, { passwordSuffix: eye(seen) as never }, { mode: 'reset-complete', token: 'abc' });
    expect(input('New password').autocomplete).toBe('new-password');
    await user.click(screen.getByTestId('eye-newPassword'));
    expect(input('New password').type).toBe('text');
    expect(seen).toEqual([{ name: 'newPassword', visible: false }]);
    await user.type(input('New password'), 'a long phrase{Enter}');
    await waitFor(() => expect(alertText()).toContain('That code was not accepted'));
    expect(input('New password').type).toBe('password');
  });

  it('hides the password as the attempt starts, before the answer arrives', async () => {
    let settle!: (value: unknown) => void;
    const client = fakeClient({ '/login/password': () => new Promise((done) => (settle = done)) as never });
    const user = mount(client, { passwordSuffix: eye([]) as never });
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(input('Password'), 'pw');
    await user.click(screen.getByTestId('eye-password'));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(client.count('/login/password')).toBe(1));
    expect(input('Password').type).toBe('password');
    settle(signedIn);
    await waitFor(() => expect(status()).toBe('You are signed in.'));
  });

  it('hides the new password as the reset starts, before the answer arrives', async () => {
    let settle!: (value: unknown) => void;
    const client = fakeClient({ '/password-reset/complete': () => new Promise((done) => (settle = done)) as never });
    const user = mount(client, { passwordSuffix: eye([]) as never }, { mode: 'reset-complete', token: 'abc' });
    await user.type(input('New password'), 'a long phrase');
    await user.click(screen.getByTestId('eye-newPassword'));
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    await waitFor(() => expect(client.count('/password-reset/complete')).toBe(1));
    expect(input('New password').type).toBe('password');
    settle({ state: anonymous() });
  });

  it('hides and empties the password when the screen changes, by its own links or by a bound mode', async () => {
    const { component } = render(AuthHost, { props: { config: { client: fakeClient() }, flow: { passwordSuffix: eye([]) as never } } });
    const user = userEvent.setup();
    await user.type(input('Password'), 'pw');
    await user.click(screen.getByTestId('eye-password'));
    expect(input('Password').type).toBe('text');
    await user.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    expect(input('Password').type).toBe('password');
    await user.type(input('Password'), 'pw');
    await user.click(screen.getByTestId('eye-password'));
    expect(input('Password').type).toBe('text');
    component.setMode('email-link');
    await waitFor(() => expect(heading().textContent).toBe('Sign in with an email link'));
    component.setMode('login');
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    expect(input('Password').value).toBe('');
    expect(input('Password').type).toBe('password');
  });

  it('empties the code and the new password too when the product changes the screen, and keeps the login', async () => {
    const { component } = render(AuthHost, { props: { config: { client: fakeClient() }, mode: 'reset-complete', token: 'abc' } });
    const user = userEvent.setup();
    await user.type(input('New password'), 'secret');
    component.setMode('login');
    await waitFor(() => expect(heading().textContent).toBe('Sign in'));
    await user.type(input('Username or email'), 'ada');
    component.setMode('reset-complete');
    await waitFor(() => expect(input('New password').value).toBe(''));
    component.setMode('login');
    await waitFor(() => expect(input('Username or email').value).toBe('ada'));
  });

  it('renders the password field as before without the snippet', () => {
    mount(fakeClient());
    const field = input('Password');
    expect(field.type).toBe('password');
    expect([...field.closest('.kit-field__control')!.children]).toEqual([field]);
  });
});

describe('AuthFlow: remembering the device (Tasselli 0.34)', () => {
  const offered = (scope: 'zone' | 'anyNetwork', methods = ['totp', 'recovery']) => ({ ...secondFactor(methods), rememberFactorOffered: true as const, rememberFactorScope: scope });
  const login = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'pw{Enter}');
  };
  const checkbox = () => screen.queryByRole('checkbox');

  it('shows no checkbox when the host offers nothing', async () => {
    const client = fakeClient({ '/login/password': { state: secondFactor(['totp']) } });
    await login(mount(client));
    await screen.findByLabelText('Authenticator code');
    expect(checkbox()).toBeNull();
  });

  it.each([
    ['anyNetwork', undefined, 'Trust this browser'],
    ['zone', undefined, 'Remember this device on this network'],
    ['anyNetwork', 7, 'Trust this browser for 7 days'],
    ['zone', 7, 'Remember this device on this network for 7 days'],
    ['zone', 1, 'Remember this device on this network'],
  ] as const)('words the %s offer with %s days as "%s"', async (scope, days, label) => {
    const client = fakeClient({ '/login/password': { state: offered(scope, ['totp']) } });
    await login(mount(client, days === undefined ? {} : { rememberDays: days }));
    expect((await screen.findByRole('checkbox', { name: label })).hasAttribute('checked')).toBe(false);
  });

  it('puts the checkbox before the submit button in the DOM, so Tab reaches it first', async () => {
    const client = fakeClient({ '/login/password': { state: offered('zone', ['totp']) } });
    await login(mount(client));
    const box = await screen.findByRole('checkbox');
    const submit = screen.getByRole('button', { name: 'Verify' });
    expect(box.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const user = userEvent.setup();
    screen.getByLabelText('Authenticator code').focus();
    await user.tab();
    expect(document.activeElement).toBe(box);
    await user.tab();
    expect(document.activeElement).toBe(submit);
  });

  it('sends the flag with the code only when ticked', async () => {
    const client = fakeClient({ '/login/password': { state: offered('zone', ['totp']) }, '/login/second-factor/totp': signedIn });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('checkbox'));
    await user.type(screen.getByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(client.count('/login/second-factor/totp')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ code: '123456', rememberFactor: true });
  });

  it('leaves the flag out when it is not ticked', async () => {
    const client = fakeClient({ '/login/password': { state: offered('anyNetwork') }, '/login/second-factor/totp': signedIn });
    const user = mount(client);
    await login(user);
    await user.type(await screen.findByLabelText('Authenticator code'), '123456{Enter}');
    await waitFor(() => expect(client.count('/login/second-factor/totp')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ code: '123456' });
  });

  it('hides the checkbox for a recovery code and never sends the flag with one', async () => {
    const client = fakeClient({ '/login/password': { state: offered('anyNetwork') }, '/login/second-factor/recovery': signedIn });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('radio', { name: 'Recovery code' }));
    expect(checkbox()).toBeNull();
    await user.type(screen.getByRole('textbox', { name: 'Recovery code' }), 'abcd-efgh{Enter}');
    await waitFor(() => expect(client.count('/login/second-factor/recovery')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ code: 'abcd-efgh' });
  });

  it('sends the flag with a passkey', async () => {
    stubPasskeys();
    const client = fakeClient({
      '/login/password': { state: offered('zone', ['passkey']) },
      '/login/second-factor/passkey': { state: null, value: { publicKey: { challenge: 'AQ' }, expiresAt: 'x' } },
      '/login/second-factor/passkey/complete': signedIn,
    });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Use a passkey' }));
    await waitFor(() => expect(client.count('/login/second-factor/passkey/complete')).toBe(1));
    expect(client.calls.at(-1)!.body).toEqual({ credential: { id: 'cred', clientExtensionResults: {} }, rememberFactor: true });
  });

  it('asks the next sign-in of the same page to tick again, after a second step that ended elsewhere', async () => {
    const client = fakeClient({
      '/login/password': { state: offered('anyNetwork', ['totp']) },
      '/login/second-factor/totp': (): never => {
        client.setState(anonymous());
        throw failure('Bff.FlowExpired', { status: 409 });
      },
    });
    const user = mount(client);
    await login(user);
    await user.click(await screen.findByRole('checkbox'));
    // The read after the refusal finds no pending step: the page is at the login again.
    await user.type(screen.getByLabelText('Authenticator code'), '123456{Enter}');
    await screen.findByLabelText('Username or email');
    await login(user);
    expect((await screen.findByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  });

  it('words the offer in Italian', async () => {
    const { kitMessagesIt } = await import('./messages-it.js');
    mount(fakeClient(), { initialState: offered('anyNetwork', ['totp']), rememberDays: 7 }, { config: { messages: kitMessagesIt } });
    expect(await screen.findByRole('checkbox', { name: 'Considera attendibile questo browser per 7 giorni' })).toBeTruthy();
  });
});

describe('AuthFlow: saying it is busy', () => {
  const login = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Username or email'), 'ada');
    await user.type(screen.getByLabelText('Password'), 'correct horse{Enter}');
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const seen = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.map(([activity]) => activity);
  const held = () => {
    let release: (answer: unknown) => void = () => {};
    const promise = new Promise((resolve) => (release = resolve));
    return { handler: () => promise as never, release: (answer: unknown) => release(answer) };
  };

  it('says nothing at mount, then the start and the end, with onSignedIn before the end', async () => {
    const order: unknown[] = [];
    const onBusyChange = vi.fn((activity) => order.push(activity));
    const user = mount(fakeClient({ '/login/password': signedIn }), { onBusyChange, onSignedIn: () => order.push('signed in') });
    await settle();
    expect(order).toEqual([]);
    await login(user);
    await waitFor(() => expect(order).toEqual(['password', 'signed in', undefined]));
  });

  it('says the end of a refused step, also when it fails at once', async () => {
    const onBusyChange = vi.fn();
    const user = mount(fakeClient({ '/login/password': () => Promise.reject(failure('Authentication.InvalidCredentials')) }), { onBusyChange });
    await login(user);
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['password', undefined]));
  });

  it('names each way of signing in', async () => {
    stubPasskeys();
    const onBusyChange = vi.fn();
    const begun = { state: null, value: { publicKey: { challenge: 'AQ' } } };
    const sent = { state: null };
    const client = fakeClient({ '/login/passkey': begun, '/login/passkey/complete': sent, '/login/email-link': sent, '/login/email-link/complete': sent, '/password-reset/request': sent, '/password-reset/complete': sent });
    const user = mount(client, { onBusyChange }, { token: 'emailed' });
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['passkey', undefined]));

    onBusyChange.mockClear();
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await user.type(screen.getByLabelText('Username or email'), 'ada{Enter}');
    await user.click(await screen.findByRole('button', { name: 'I have a code' }));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['email-link', undefined, 'email-link', undefined]));

    onBusyChange.mockClear();
    await user.click(screen.getByRole('button', { name: 'Back to sign in' }));
    await user.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    await user.click(screen.getByRole('button', { name: 'Send instructions' }));
    await user.click(await screen.findByRole('button', { name: 'I have a code' }));
    await user.type(screen.getByLabelText('Code from the email'), 'emailed');
    await user.type(screen.getByLabelText('New password'), 'a new long password{Enter}');
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['password-reset', undefined, 'password-reset', undefined]));
  });

  it.each([
    ['totp', '/login/second-factor/totp'],
    ['recovery', '/login/second-factor/recovery'],
  ])('names the %s second step and the cancel', async (method, path) => {
    const onBusyChange = vi.fn();
    const client = fakeClient({ [path]: () => Promise.reject(failure('Authentication.InvalidProof')), '/cancel': { state: anonymous() } }, { ...secondFactor([method]), flow: 'f' });
    const user = mount(client, { onBusyChange, initialState: { ...secondFactor([method]), flow: 'f' } });
    await user.type(screen.getByRole('textbox'), '123456{Enter}');
    await waitFor(() => expect(seen(onBusyChange)).toEqual([method, undefined]));
    onBusyChange.mockClear();
    await user.click(screen.getByRole('button', { name: 'Cancel sign-in' }));
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['cancel', undefined]));
  });

  it('names a passkey second step', async () => {
    stubPasskeys();
    const onBusyChange = vi.fn();
    const client = fakeClient({ '/login/second-factor/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } }, '/login/second-factor/passkey/complete': signedIn }, secondFactor(['passkey']));
    const user = mount(client, { onBusyChange, initialState: secondFactor(['passkey']) });
    await user.click(await screen.findByRole('button', { name: 'Use a passkey' }));
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['passkey', undefined]));
  });

  it('stays quiet while an approval in the app is awaited', async () => {
    const onBusyChange = vi.fn();
    const waiting = held();
    const client = fakeClient({ '/login/second-factor/device-key-approval': waiting.handler }, secondFactor(['deviceKeyApproval']));
    mount(client, { onBusyChange, initialState: secondFactor(['deviceKeyApproval']) });
    await waitFor(() => expect(client.count('/login/second-factor/device-key-approval')).toBe(1));
    expect(onBusyChange).not.toHaveBeenCalled();
  });

  it('is not busy with a passkey waiting in the autofill until the person picks one', async () => {
    let pick: (credential: unknown) => void = () => {};
    stubPasskeys(() => new Promise((resolve) => (pick = resolve)));
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => true;
    const onBusyChange = vi.fn();
    const client = fakeClient({ '/login/passkey': { state: null, value: { publicKey: { challenge: 'AQ' } } }, '/login/passkey/complete': signedIn });
    mount(client, { passkeyAutofill: true, onBusyChange });
    await waitFor(() => expect(client.count('/login/passkey')).toBe(1));
    await settle();
    expect(onBusyChange).not.toHaveBeenCalled();
    pick({ toJSON: () => ({ id: 'cred' }) });
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['passkey', undefined]));
  });

  it('stays with the provider while the page leaves, until it comes back from the cache', async () => {
    const onBusyChange = vi.fn();
    const navigate = vi.fn();
    const client = fakeClient({ '/oidc/acme/begin': { state: null, value: { navigate: '/auth/oidc/acme' } } });
    const user = mount(client, { providers: ['acme'], navigate, onBusyChange });
    await user.click(screen.getByRole('button', { name: 'Continue with acme' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    await settle();
    expect(seen(onBusyChange)).toEqual(['provider']);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(seen(onBusyChange)).toEqual(['provider', undefined]);
  });

  it('is idle again, with the controls unlocked, when the page cannot leave', async () => {
    const onBusyChange = vi.fn();
    const navigate = vi.fn(() => {
      throw new Error('blocked');
    });
    const client = fakeClient({ '/oidc/acme/begin': { state: null, value: { navigate: '/auth/oidc/acme' } } });
    const user = mount(client, { providers: ['acme'], navigate, onBusyChange });
    await user.click(screen.getByRole('button', { name: 'Continue with acme' }));
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['provider', undefined]));
    expect(screen.getByRole('alert').textContent).not.toBe('');
    await user.click(screen.getByRole('button', { name: 'Continue with acme' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
  });

  it('keeps a running request when the page comes back from the cache', async () => {
    const onBusyChange = vi.fn();
    const waiting = held();
    const user = mount(fakeClient({ '/login/password': waiting.handler }), { onBusyChange });
    await login(user);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(seen(onBusyChange)).toEqual(['password']);
    waiting.release(signedIn);
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['password', undefined]));
  });

  it('names the finishing of a provider login', async () => {
    const onBusyChange = vi.fn();
    mount(fakeClient({ '/login/oidc/complete': signedIn }), { onBusyChange }, { mode: 'oidc-return' });
    await waitFor(() => expect(seen(onBusyChange)).toEqual(['provider', undefined]));
  });

  it('says idle once when it goes away while busy, and nothing after', async () => {
    const onBusyChange = vi.fn();
    const waiting = held();
    const user = mount(fakeClient({ '/login/password': waiting.handler }), { onBusyChange });
    await login(user);
    cleanup();
    expect(seen(onBusyChange)).toEqual(['password', undefined]);
    waiting.release(signedIn);
    await settle();
    expect(seen(onBusyChange)).toEqual(['password', undefined]);
  });

  it('says nothing when it goes away before it finished reading the state', async () => {
    const onBusyChange = vi.fn();
    const client = fakeClient({ '/login/oidc/complete': signedIn });
    mount(client, { onBusyChange }, { mode: 'oidc-return' });
    cleanup();
    await settle();
    expect(onBusyChange).not.toHaveBeenCalled();
  });

  it('goes on when the callback throws', async () => {
    const onSignedIn = vi.fn();
    const onBusyChange = vi.fn(() => {
      throw new Error('product');
    });
    const user = mount(fakeClient({ '/login/password': signedIn }), { onSignedIn, onBusyChange });
    await login(user);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(onBusyChange).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(status()).toBe('You are signed in.'));
  });
});
