import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AuthHost from '../test/AuthHost.svelte';
import StepUpHost from '../test/StepUpHost.svelte';
import { anonymous, authenticated, failure, fakeClient, secondFactor, type FakeClient, type Handler } from '../../tasselli-ui-core/test/fixtures.js';
import { kitMessagesIt } from './messages-it.js';
import type { CeremonyAnswer } from './ceremony.js';
import type { UiConfig } from './context.js';
import type { AuthFlowProps, StepUpDialogProps } from './props.js';

// The QR approval with the device key on the sign-in screen and in the step-up dialog; its polling is in
// approval.component.test.ts.

const signIn = '/login/second-factor/device-key-approval';
const stepUp = '/step-up/device-key-approval';
const poll = (path: string) => `${path}/complete`;
const link = (letter: string) => `https://phone.example/approve#${letter.repeat(43)}`;
const code = (letter = 'A', number = '42', expiresInSeconds = 120) => ({ state: null, value: { approvalId: letter.repeat(43), link: link(letter), number, expiresAt: '2026-01-01T00:02:00Z', expiresInSeconds, retryAfterSeconds: 2 } });
const waiting = (status = 'pending') => ({ state: null, value: { status, retryAfterSeconds: 2 } });
const reject = (name: string, status = 409) => Promise.reject(failure(name, { status }));
const image = 'data:image/png;base64,AAAA';
const pass = async (seconds: number) => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await tick();
};
const button = (name: string) => screen.getByRole('button', { name });
const live = () => document.querySelector('.kit-approval [role="status"]')!;
const status = () => document.querySelector('.kit-approval__status')?.textContent;
const number = () => document.querySelector('.kit-approval__number')?.textContent;
const anchor = () => document.querySelector<HTMLAnchorElement>('.kit-approval__open');
const picture = () => document.querySelector<HTMLImageElement>('.kit-approval__qr');
const alertText = () => [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent).join('');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

async function login(client: FakeClient, flow: AuthFlowProps = {}, config: UiConfig = {}) {
  const view = render(AuthHost, { props: { config: { client, ...config }, flow: { initialState: await client.state(), ...flow } } });
  await pass(0);
  return view;
}
const pendingLogin = (handlers: Record<string, Handler | CeremonyAnswer>, methods = ['deviceKeyApproval', 'recovery']) => fakeClient({ [signIn]: (_body, attempt) => code(attempt === 1 ? 'A' : 'B', attempt === 1 ? '42' : '77'), ...handlers }, { ...secondFactor(methods), flow: 'flow-1' } as never);

describe('AuthFlow: approval in the app', () => {
  it('asks for one code, shows the number, the QR code and the link, and signs in when the person approved', async () => {
    const answers = [waiting(), waiting('opened'), { state: authenticated(), value: { status: 'signedIn' } }];
    const client = pendingLogin({ [poll(signIn)]: (_body, attempt) => answers[attempt - 1]! });
    const onSignedIn = vi.fn();
    const qr = vi.fn(async () => image);
    await login(client, { onSignedIn }, { qr });
    expect(client.calls).toEqual([{ path: signIn, body: {}, method: 'POST' }]);
    expect([number(), status()]).toEqual(['42', 'Waiting for your phone']);
    expect(qr).toHaveBeenCalledExactlyOnceWith(link('A'));
    expect([picture()?.getAttribute('src'), picture()?.alt]).toEqual([image, 'QR code to scan with the app on your phone']);
    expect([anchor()?.href, anchor()?.target, anchor()?.rel, anchor()?.textContent]).toEqual([link('A'), '_blank', 'noopener noreferrer', 'Open in the app']);
    await pass(2);
    expect(status()).toBe('Waiting for your phone');
    await pass(2);
    expect(status()).toBe('Continue on your phone');
    await pass(2);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.kit-approval')).toBeNull();
    await pass(60);
    expect(client.count(poll(signIn))).toBe(3);
  });

  it('comes after an authenticator and before a recovery code, and asks for nothing until it is picked', async () => {
    const client = pendingLogin({}, ['deviceKeyApproval', 'totp', 'recovery']);
    await login(client);
    expect(screen.getAllByRole('radio').map((radio) => (radio as HTMLInputElement).labels![0]!.textContent!.trim())).toEqual(['Authenticator app', 'App on your phone', 'Recovery code']);
    expect(client.calls).toEqual([]);
    await fireEvent.click(screen.getByRole('radio', { name: 'App on your phone' }));
    await pass(0.4);
    expect(client.count(signIn)).toBe(1);
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
    await fireEvent.click(screen.getByRole('radio', { name: 'Recovery code' }));
    await pass(30);
    expect(client.count(poll(signIn)), 'no poll behind another method').toBe(0);
    expect(button('Verify')).toBeTruthy();
  });

  it('asks for nothing while the person passes over it with the arrow keys', async () => {
    const client = pendingLogin({ [poll(signIn)]: () => waiting() }, ['totp', 'deviceKeyApproval', 'recovery']);
    const { unmount } = await login(client);
    const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));
    await pick('App on your phone');
    await pass(0.3);
    await pick('Recovery code');
    await pass(5);
    await pick('App on your phone');
    await pass(0.3);
    unmount();
    await pass(5);
    expect(client.calls).toEqual([]);
  });

  it('is not there for a login that does not offer it', async () => {
    const client = pendingLogin({}, ['totp', 'recovery']);
    await login(client);
    expect(screen.queryByRole('radio', { name: 'App on your phone' })).toBeNull();
  });

  it('does not offer to remember the device with it', async () => {
    const client = pendingLogin({ [poll(signIn)]: () => waiting() });
    await login(client, { initialState: { ...(await client.state()), rememberFactorOffered: true, rememberFactorScope: 'anyNetwork' } as never });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it.each([
    ['Authentication.ApprovalRefused', 409, 'The request was refused. If you still want to continue, get a new code.', true],
    ['Authentication.ApprovalExpired', 409, 'This code expired. Get a new one to continue.', false],
    ['Authentication.InvalidProof', 400, 'This code can no longer be used. Get a new one to continue.', false],
  ])('after %s the code is gone, the screen says why, and "New code" asks for another', async (name, statusCode, text, refused) => {
    const client = pendingLogin({ [poll(signIn)]: (_body, attempt) => (attempt === 1 ? reject(name, statusCode) : waiting()) });
    await login(client, {}, { qr: () => image });
    await pass(2);
    expect([number(), anchor(), picture()]).toEqual([undefined, null, null]);
    expect(status()).toBe(text);
    expect(document.querySelector('.kit-approval__status--refused') !== null).toBe(refused);
    expect(alertText(), 'said once').toBe('');
    await pass(60);
    expect([client.count(signIn), client.count(poll(signIn))], 'no code is asked for by itself').toEqual([1, 1]);
    await fireEvent.click(button('New code'));
    await pass(0);
    expect([number(), status()]).toEqual(['77', 'Waiting for your phone']);
    await pass(2);
    expect(client.calls.at(-1)!.body).toEqual({ approvalId: 'B'.repeat(43) });
  });

  it('counts down outside the live region, which changes only with the number and the status', async () => {
    const client = pendingLogin({ [signIn]: code('A', '42', 65), [poll(signIn)]: () => waiting() });
    await login(client);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toBe('Expires in 1:05');
    const changes = vi.fn();
    const observer = new MutationObserver(changes);
    observer.observe(live(), { childList: true, characterData: true, subtree: true });
    await pass(6);
    expect(timer.textContent).toBe('Expires in 0:59');
    expect(live().contains(timer)).toBe(false);
    expect(changes).not.toHaveBeenCalled();
    observer.disconnect();
    await pass(59);
    expect(status()).toBe('This code expired. Get a new one to continue.');
    expect(screen.queryByRole('timer')).toBeNull();
  });

  it('asks for a new code while one waits, and polls only the new one', async () => {
    let arrive!: () => void;
    const client = pendingLogin({ [signIn]: (_body, attempt) => (attempt === 1 ? code() : new Promise((resolve) => (arrive = () => resolve(code('B', '77'))))), [poll(signIn)]: () => waiting() });
    await login(client);
    const again = button('New code');
    again.focus();
    await fireEvent.click(again);
    expect([number(), status()]).toEqual([undefined, 'Getting a code']);
    await fireEvent.click(again);
    arrive();
    await pass(2);
    expect(client.count(signIn), 'a second press while the code is on its way does nothing').toBe(2);
    expect(client.calls.filter((call) => call.path === poll(signIn)).map((call) => call.body)).toEqual([{ approvalId: 'B'.repeat(43) }]);
    expect(document.activeElement).toBe(again);
  });

  it('moves focus from the link to "New code" when the code goes', async () => {
    const client = pendingLogin({ [poll(signIn)]: () => reject('Authentication.ApprovalExpired') });
    await login(client);
    anchor()!.focus();
    await pass(2);
    expect(document.activeElement).toBe(button('New code'));
  });

  it('reveals the QR code where the link stands in its place, keeps it for the next code and takes focus to it', async () => {
    const client = pendingLogin({ [poll(signIn)]: (_body, attempt) => (attempt === 1 ? reject('Authentication.ApprovalExpired') : waiting()) });
    await login(client, {}, { qr: () => image });
    const root = () => document.querySelector('.kit-approval')!;
    expect(root().classList.contains('kit-approval--shown')).toBe(false);
    await fireEvent.click(screen.getByText('Show the QR code'));
    await pass(0);
    expect(root().classList.contains('kit-approval--shown')).toBe(true);
    expect(document.activeElement).toBe(picture());
    expect(screen.queryByText('Show the QR code')).toBeNull();
    expect(anchor(), 'the link stays').not.toBeNull();
    await pass(2);
    expect(document.activeElement, 'the code went').toBe(button('New code'));
    await fireEvent.click(button('New code'));
    await pass(0);
    expect(root().classList.contains('kit-approval--shown')).toBe(true);
  });

  it('shows the link when the renderer never answers, and has no code to reveal', async () => {
    await login(pendingLogin({ [poll(signIn)]: () => waiting() }), {}, { qr: () => new Promise<string>(() => {}) });
    expect(document.querySelector('.kit-approval--scan')).not.toBeNull();
    await pass(3);
    expect(document.querySelector('.kit-approval--scan')).toBeNull();
    expect(anchor()?.href).toBe(link('A'));
    expect(screen.queryByText('Show the QR code')).toBeNull();
  });

  it('without a renderer, or with one that fails or answers no image, shows the link alone', async () => {
    for (const qr of [undefined, () => 'https://elsewhere.example/qr.png', () => Promise.reject(new Error('no'))]) {
      const { unmount } = await login(pendingLogin({ [poll(signIn)]: () => waiting() }), {}, qr ? { qr } : {});
      expect(picture()).toBeNull();
      expect(anchor()?.href).toBe(link('A'));
      expect(document.querySelector('.kit-approval--scan')).toBeNull();
      unmount();
    }
  });

  it('cancels the login and stops', async () => {
    const client = pendingLogin({ [poll(signIn)]: () => waiting(), '/cancel': { state: anonymous() } });
    await login(client);
    await fireEvent.click(button('Cancel sign-in'));
    await pass(60);
    expect(client.calls.map((call) => call.path)).toEqual([signIn, '/cancel']);
    expect(screen.getByRole('heading').textContent).toBe('Sign in');
  });

  it('stops when it leaves the page', async () => {
    const client = pendingLogin({ [poll(signIn)]: () => waiting() });
    const { unmount } = await login(client);
    unmount();
    await pass(60);
    expect(client.count(poll(signIn))).toBe(0);
  });

  it('a login that is over goes back to the start with the reason', async () => {
    const client: FakeClient = pendingLogin({
      [poll(signIn)]: () => {
        client.setState(anonymous());
        return reject('Bff.FlowExpired');
      },
    });
    await login(client);
    await pass(2);
    expect(screen.getByRole('heading').textContent).toBe('Sign in');
    expect(alertText()).toContain('expired');
  });

  it('says why no code came, and keeps "New code"', async () => {
    const client = pendingLogin({ [signIn]: (_body, attempt) => (attempt === 1 ? reject('Authentication.AttemptsExceeded', 429) : code()) });
    await login(client);
    expect(alertText()).toContain('Too many attempts.');
    expect(status()).toBe('');
    await fireEvent.click(button('New code'));
    await pass(0);
    expect([number(), alertText()]).toEqual(['42', '']);
  });

  it('speaks Italian', async () => {
    const client = pendingLogin({ [poll(signIn)]: (_body, attempt) => (attempt === 1 ? waiting('opened') : reject('Authentication.ApprovalRefused')) });
    await login(client, {}, { messages: kitMessagesIt });
    expect(status()).toBe('In attesa del telefono');
    expect(screen.getByRole('timer').textContent).toBe('Scade tra 2:00');
    await pass(2);
    expect(status()).toBe('Continua sul telefono');
    await pass(2);
    expect(status()).toBe('La richiesta è stata rifiutata. Se vuoi ancora continuare, richiedi un nuovo codice.');
  });
});

describe('StepUpDialog: approval in the app', () => {
  const holder = (extra: Record<string, unknown> = {}) => authenticated({ stepUp: { assurance: 'multiFactor', methods: ['deviceKeyApproval'] }, reauthentication: { password: false, providers: [] }, ...extra });
  async function open(client: FakeClient, request: Record<string, unknown> = {}, dialog: StepUpDialogProps = {}) {
    const { component, unmount } = render(StepUpHost, { props: { config: { client }, dialog } });
    const answer = (component as unknown as { run: (request: unknown) => Promise<boolean> }).run(request);
    await pass(0);
    return { answer, unmount, modal: screen.getByRole('dialog', { name: 'Verify your identity' }) };
  }

  it('asks for a code, has no Verify button, starts focus on the approval and answers once the person approved', async () => {
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: (_body, attempt) => (attempt < 3 ? waiting(attempt === 1 ? 'pending' : 'opened') : { state: null }) }, holder());
    const { answer, modal } = await open(client);
    expect(within(modal).queryByRole('button', { name: 'Verify' })).toBeNull();
    expect(document.activeElement).toBe(within(modal).getByRole('group', { name: 'App on your phone' }));
    expect([number(), status()]).toEqual(['42', 'Waiting for your phone']);
    expect(client.calls[0]).toEqual({ path: stepUp, body: {}, method: 'POST' });
    await pass(6);
    await expect(answer).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the reason a provider verification was refused while it asks for its first code, until "New code"', async () => {
    sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session: 's1', expiresAt: Date.now() + 60_000 }));
    const client = fakeClient({ '/reauthentication/external/complete': () => reject('Authentication.ReauthenticationRejected', 400), [stepUp]: code(), [poll(stepUp)]: () => waiting() }, holder());
    render(StepUpHost, { props: { config: { client }, dialog: { reauthenticationProviders: ['google'] } } });
    await pass(1);
    expect(number()).toBe('42');
    expect(alertText()).toContain('The provider did not confirm it was you.');
    await fireEvent.click(button('New code'));
    await pass(0);
    expect(alertText()).toBe('');
  });

  it('waits before the first code when the person moved to it in the dialog', async () => {
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: () => waiting() }, holder({ reauthentication: { password: true, providers: [] }, stepUp: { assurance: 'primary', methods: ['deviceKeyApproval'] } }));
    await open(client);
    await fireEvent.click(screen.getByRole('radio', { name: 'App on your phone' }));
    await pass(0.3);
    expect(client.count(stepUp)).toBe(0);
    await pass(0.1);
    expect(client.count(stepUp)).toBe(1);
  });

  it('is begun for the account change the request names, also for a person whose only factor is the app', async () => {
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: () => waiting() }, holder({ reauthentication: { password: true, providers: [] } }));
    await open(client, { purpose: 'accountChange' });
    expect(client.calls[0]!.body).toEqual({ purpose: 'accountChange' });
    expect(screen.queryByRole('radio'), 'the password reaches no second factor').toBeNull();
  });

  it('is begun for the write a confirmation names', async () => {
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: () => waiting() }, holder());
    await open(client, { methods: ['deviceKeyApproval', 'totp'], originalRequestId: 'r'.repeat(24) });
    expect(client.calls[0]!.body).toEqual({ originalRequestId: 'r'.repeat(24) });
  });

  it('is not offered to a request that does not name it, nor for a level it does not reach', async () => {
    for (const request of [{ methods: ['totp'] }, { purpose: 'accountChange', accountChange: { level: 'phishingResistant' } }]) {
      const client = fakeClient({}, holder());
      const { unmount } = await open(client, request);
      expect(document.querySelector('.kit-approval')).toBeNull();
      expect(client.calls).toEqual([]);
      unmount();
    }
  });

  it('closes on Cancel while it waits: the request is not verified, and an approval that arrives later is not used', async () => {
    let release!: () => void;
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: () => new Promise((resolve) => (release = () => resolve({ state: null }))) }, holder());
    const onVerified = vi.fn();
    const { answer } = await open(client, {}, { onVerified });
    await pass(2);
    await fireEvent.click(button('Cancel'));
    await expect(answer).resolves.toBe(false);
    release();
    await pass(60);
    expect(onVerified).not.toHaveBeenCalled();
    expect(client.count(poll(stepUp))).toBe(1);
  });

  it('stops polling once closed, and each opening asks for one code, begun for its own request', async () => {
    const client = fakeClient({ [stepUp]: code(), [poll(stepUp)]: () => waiting() }, holder());
    const { component } = render(StepUpHost, { props: { config: { client } } });
    const run = (request: unknown) => (component as unknown as { run: (request: unknown) => Promise<boolean> }).run(request);
    const bodies = () => client.calls.filter((call) => call.path === stepUp).map((call) => call.body);
    const expected: unknown[] = [];
    for (const [request, body] of [[{}, {}], [{ purpose: 'accountChange' }, { purpose: 'accountChange' }], [{ methods: ['deviceKeyApproval'], originalRequestId: 'r'.repeat(24) }, { originalRequestId: 'r'.repeat(24) }], [{}, {}]]) {
      const answer = run(request);
      await pass(2);
      expected.push(body);
      expect(bodies()).toEqual(expected);
      await fireEvent.click(button('Cancel'));
      await expect(answer).resolves.toBe(false);
      const polls = client.count(poll(stepUp));
      await pass(60);
      expect(client.count(poll(stepUp))).toBe(polls);
    }
  });

  it('after a refusal keeps the dialog open for a new code', async () => {
    const client = fakeClient({ [stepUp]: (_body, attempt) => code(attempt === 1 ? 'A' : 'B', attempt === 1 ? '42' : '77'), [poll(stepUp)]: () => reject('Authentication.ApprovalRefused') }, holder());
    const { modal } = await open(client);
    await pass(2);
    expect(status()).toContain('The request was refused.');
    await fireEvent.click(within(modal).getByRole('button', { name: 'New code' }));
    await pass(0);
    expect(number()).toBe('77');
  });
});
