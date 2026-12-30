import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Host from '../test/Host.svelte';
import StepUpHost from '../test/StepUpHost.svelte';
import { authenticated, failure, fakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import type { ActionCall, ConfirmDialogProps } from './confirm.js';
import type { ActionChallenge } from './ceremony.js';
import type { StepUpRequest, UiConfig } from './context.js';
import { kitMessagesIt } from './messages-it.js';

// Tasselli 0.34 action confirmation in the dialog: the capability from the checked state, the challenge the first run
// answers, the verification and the write sent again.

const capable = authenticated({ features: { actionConfirmation: true } });
const original = 'r'.repeat(24);
const challenge = (members: Partial<ActionChallenge> = {}): ActionChallenge => ({
  originalRequestId: original,
  action: 'project.delete',
  reason: 'required',
  resource: { kind: 'project', displayName: 'Billing API' },
  count: 1,
  phrase: { text: 'Billing API', caseSensitive: false },
  assurance: null,
  methods: [],
  attemptsLeft: 5,
  expiresAt: '2026-12-04T10:05:00.000Z',
  ...members,
});
const challenged = (members: Partial<ActionChallenge> = {}) => Object.assign(new Error('Bff.ActionConfirmationRequired'), { name: 'AppRequestError', code: 'Bff.ActionConfirmationRequired', status: 403, source: 'bff', challenge: challenge(members) });
const completed = () => failure('Bff.ActionAlreadyCompleted', { status: 409 });
const verifyPath = '/action-confirmations/verify';
const ok = { state: null };

function mount(props: Partial<ConfirmDialogProps>, config: UiConfig = {}) {
  const action = props.action ?? vi.fn(async () => 'deleted');
  const confirm = { title: 'Delete project?', label: 'Delete', description: 'This removes it for everyone.', confirmable: true, action, ...props } as ConfirmDialogProps;
  render(Host, { props: { confirm, config } });
  return { action: action as ReturnType<typeof vi.fn>, trigger: screen.getByRole('button', { name: confirm.label }), user: userEvent.setup() };
}

// The sequence of answers an action gives: each call takes the next one (a throw for an error).
function answers(...items: (unknown | Error)[]) {
  const queue = [...items];
  return vi.fn(async (_call?: ActionCall) => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  });
}

const dialogOf = () => screen.getByRole('alertdialog');
const confirmButton = () => within(dialogOf()).getByRole('button', { name: 'Confirm' });
const alertText = () => within(dialogOf()).getByRole('alert').textContent;

beforeEach(() => sessionStorage.clear());
afterEach(() => sessionStorage.clear());

describe('ConfirmDialog confirmable: the challenge', () => {
  it('opens and runs the action at once, with no generic confirmation, and shows what the host says', async () => {
    const client = fakeClient({}, capable);
    const action = answers(challenged());
    const { user, trigger } = mount({ action }, { client });
    await user.click(trigger);
    const field = await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith({ confirmable: true });
    expect(within(dialogOf()).getByText('Affects: \u2068Billing API\u2069')).toBeTruthy();
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it('never puts focus on a destructive Confirm when the challenge arrives', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const action = answers(challenged({ phrase: null }), challenged({ phrase: null, reason: 'changed' }), 'x');
    const { user, trigger } = mount({ action, tone: 'danger' }, { client });
    await user.click(trigger);
    const target = await within(dialogOf()).findByText('Affects: \u2068Billing API\u2069');
    await waitFor(() => expect(document.activeElement).toBe(target));
    await user.keyboard('{Enter}');
    expect(action).toHaveBeenCalledTimes(1);
    expect(client.calls).toEqual([]);
    await user.click(confirmButton());
    await within(dialogOf()).findByText('This changed while you were confirming. Check it and confirm again.');
    await waitFor(() => expect(document.activeElement).toBe(within(dialogOf()).getByText('Affects: \u2068Billing API\u2069')));
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('puts focus on Cancel when a destructive challenge has no text, and on Confirm when the tone is neutral', async () => {
    const nameless = { phrase: null, resource: { kind: 'project', displayName: ' ' } };
    const danger = mount({ action: answers(challenged(nameless)), tone: 'danger' }, { client: fakeClient({}, capable) });
    await danger.user.click(danger.trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await waitFor(() => expect(document.activeElement).toBe(within(dialogOf()).getByRole('button', { name: 'Cancel' })));
    cleanup();
    const neutral = mount({ action: answers(challenged({ phrase: null })) }, { client: fakeClient({}, capable) });
    await neutral.user.click(neutral.trigger);
    await waitFor(() => expect(document.activeElement).toBe(confirmButton()));
  });

  it('names how many more targets there are', async () => {
    const { user, trigger } = mount({ action: answers(challenged({ count: 3 })) }, { client: fakeClient({}, capable) });
    await user.click(trigger);
    expect(await within(dialogOf()).findByText('Affects: \u2068Billing API\u2069 and 2 more')).toBeTruthy();
  });

  it('verifies the typed phrase, then runs the action again and reports its result', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const action = answers(challenged(), 'deleted');
    const onDone = vi.fn();
    const { user, trigger } = mount({ action, onDone }, { client });
    await user.click(trigger);
    const field = await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    await user.type(field, 'billing');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    await user.type(field, ' api');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('false');
    await user.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.calls).toEqual([{ path: verifyPath, body: { originalRequestId: original, phrase: 'billing api' }, method: 'POST' }]);
    expect(action).toHaveBeenCalledTimes(2);
    expect(action).toHaveBeenLastCalledWith({ confirmable: true });
    expect(onDone).toHaveBeenCalledWith('deleted');
  });

  it('asks for nothing to type when the challenge has no phrase, and confirms with Enter in the field when it has one', async () => {
    const open = fakeClient({ [verifyPath]: ok }, capable);
    const first = mount({ action: answers(challenged({ phrase: null }), 'x') }, { client: open });
    await first.user.click(first.trigger);
    await waitFor(() => expect(within(dialogOf()).getByText('Affects: \u2068Billing API\u2069')).toBeTruthy());
    expect(within(dialogOf()).queryByRole('textbox')).toBeNull();
    expect(confirmButton().getAttribute('aria-disabled')).toBe('false');
    await first.user.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(open.calls[0]!.body).toEqual({ originalRequestId: original });
  });

  it('matches a case-sensitive phrase exactly', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const { user, trigger } = mount({ action: answers(challenged({ phrase: { text: 'Billing API', caseSensitive: true } }), 'x') }, { client });
    await user.click(trigger);
    const field = await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    await user.type(field, 'billing api');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    await user.clear(field);
    await user.type(field, 'Billing API{Enter}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows a fresh challenge with the reason, and starts the phrase over', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const action = answers(challenged({ phrase: null }), challenged({ reason: 'changed', phrase: { text: 'Billing API', caseSensitive: false } }), 'x');
    const { user, trigger } = mount({ action }, { client });
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    const field = await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    expect(within(dialogOf()).getByText('This changed while you were confirming. Check it and confirm again.')).toBeTruthy();
    expect((field as HTMLInputElement).value).toBe('');
    for (const [reason, text] of [
      ['stale', 'Your sign-in is too old for this action. Confirm again and verify your identity.'],
      ['expired', 'The earlier confirmation is no longer valid. Confirm again.'],
    ] as const) {
      cleanup();
      const again = mount({ action: answers(challenged({ reason })) }, { client: fakeClient({}, capable) });
      await again.user.click(again.trigger);
      expect(await screen.findByText(text)).toBeTruthy();
    }
  });
});

describe('ConfirmDialog confirmable: text from the host', () => {
  const described = () => dialogOf().getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');

  it('isolates the resource name and the phrase, so a right-to-left override cannot reorder the sentence', async () => {
    const name = '\u202egnp.exe';
    const { user, trigger } = mount({ action: answers(challenged({ resource: { kind: 'file', displayName: name }, phrase: { text: name, caseSensitive: true } })) }, { client: fakeClient({}, capable) });
    await user.click(trigger);
    expect(await within(dialogOf()).findByText('Affects: \u2068gnp.exe\u2069')).toBeTruthy();
    expect(within(dialogOf()).getByLabelText('Type \u2068gnp.exe\u2069 to confirm')).toBeTruthy();
  });

  it('accepts the phrase typed as it is shown, without the bidi controls the isolate removed', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const { user, trigger } = mount({ action: answers(challenged({ phrase: { text: '\u202egnp.exe', caseSensitive: true } }), 'x') }, { client });
    await user.click(trigger);
    const field = await within(dialogOf()).findByLabelText('Type \u2068gnp.exe\u2069 to confirm');
    await user.type(field, 'gnp.ex');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    await user.type(field, 'e');
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.calls[0]!.body).toEqual({ originalRequestId: original, phrase: 'gnp.exe' });
  });

  it('leaves a blank resource name out instead of showing an empty "Affects:"', async () => {
    const one = mount({ action: answers(challenged({ resource: { kind: 'project', displayName: '  ' }, phrase: null })) }, { client: fakeClient({}, capable) });
    await one.user.click(one.trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    expect(within(dialogOf()).queryByText(/Affects/)).toBeNull();
    cleanup();
    const many = mount({ action: answers(challenged({ resource: { kind: 'project', displayName: '' }, count: 3, phrase: null })) }, { client: fakeClient({}, capable) });
    await many.user.click(many.trigger);
    expect(await within(dialogOf()).findByText('Affects 3 items')).toBeTruthy();
  });

  it('describes the dialog with the error, the target and the fresh-challenge notice', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const { user, trigger } = mount({ action: answers(challenged({ phrase: null }), challenged({ reason: 'changed', phrase: null })) }, { client });
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    expect(described()).toContain('Affects: \u2068Billing API\u2069');
    expect(described()).not.toContain('changed while');
    await user.click(confirmButton());
    await within(dialogOf()).findByText('This changed while you were confirming. Check it and confirm again.');
    expect(described()).toContain('Affects: \u2068Billing API\u2069');
    expect(described()).toContain('This changed while you were confirming. Check it and confirm again.');
    expect(dialogOf().getAttribute('aria-describedby')).toContain('-error');
  });
});

describe('ConfirmDialog confirmable: failures', () => {
  it('counts down a mistyped phrase and keeps the field', async () => {
    const mismatch = failure('Authentication.ActionPhraseMismatch', { params: { attemptsLeft: 4 } });
    const client = fakeClient({ [verifyPath]: () => Promise.reject(mismatch) }, capable);
    const { user, trigger, action } = mount({ action: answers(challenged()) }, { client });
    await user.click(trigger);
    const field = await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    await user.type(field, 'Billing API');
    await user.click(confirmButton());
    await waitFor(() => expect(alertText()).toBe('That does not match. 4 attempts left.'));
    expect((field as HTMLInputElement).value).toBe('Billing API');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('says a verification that was not made, and does not run the action', async () => {
    const stepUp = vi.fn(async () => false);
    const client = fakeClient({ [verifyPath]: () => Promise.reject(failure('Bff.StepUpRequired', { status: 409 })) }, capable);
    const { user, trigger, action } = mount({ action: answers(challenged({ phrase: null })), stepUp }, { client });
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    await waitFor(() => expect(alertText()).toBe('Verify your identity to continue.'));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('asks the step-up handler for the methods that meet the assurance, with what a provider return resumes', async () => {
    const requests: StepUpRequest[] = [];
    const stepUp = vi.fn(async (request: StepUpRequest) => (requests.push(request), true));
    let attempt = 0;
    const client = fakeClient({ [verifyPath]: () => (++attempt === 1 ? Promise.reject(failure('Bff.StepUpRequired', { status: 409 })) : Promise.resolve(ok)) }, capable);
    const { user, trigger, action } = mount(
      { action: answers(challenged({ phrase: null, assurance: { level: 'multiFactor', maximumAgeSeconds: 300 }, methods: ['totp', 'passkey'] }), 'x'), stepUp, resume: '/projects/delete/resume', resumeKey: 'row-1' },
      { client },
    );
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.methods).toEqual(['totp', 'passkey']);
    expect(requests[0]!.resume).toEqual({ kind: 'action', operation: '/projects/delete/resume', originalRequestId: original, key: 'row-1' });
    expect(client.count(verifyPath)).toBe(2);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('limits a step-up dialog to those methods', async () => {
    const strong = authenticated({ features: { actionConfirmation: true }, stepUp: { assurance: 'strong', methods: ['totp'] }, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } });
    let attempt = 0;
    const client = fakeClient({ [verifyPath]: () => (++attempt === 1 ? Promise.reject(failure('Bff.StepUpRequired', { status: 409 })) : Promise.resolve(ok)), '/step-up/totp': ok }, strong);
    const action = answers(challenged({ phrase: null, assurance: { level: 'multiFactor', maximumAgeSeconds: 300 }, methods: ['totp'] }), 'x');
    render(StepUpHost, { props: { config: { client }, confirm: { title: 'Delete project?', label: 'Delete', confirmable: true, action } as ConfirmDialogProps } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    const stepUpDialog = await screen.findByRole('dialog', { name: 'Verify your identity' });
    // The password is a first-factor method: a request limited to the authenticator code offers only that.
    await waitFor(() => expect(within(stepUpDialog).getByText('Enter the code from your authenticator app.')).toBeTruthy());
    expect(within(stepUpDialog).queryByLabelText(/^Password/)).toBeNull();
  });

  it('starts over with a fresh challenge when the held one expired', async () => {
    const client = fakeClient({ [verifyPath]: () => Promise.reject(failure('Authentication.ActionChallengeExpired', { status: 409 })) }, capable);
    const action = answers(challenged({ phrase: null }), challenged({ phrase: null }));
    const { user, trigger } = mount({ action }, { client });
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirmButton());
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(await within(dialogOf()).findByText('The earlier confirmation is no longer valid. Confirm again.')).toBeTruthy();
    expect(confirmButton().getAttribute('aria-disabled')).toBe('false');
  });

  it('treats a write the host says is already committed as a success without a value', async () => {
    for (const where of ['first', 'after']) {
      const client = fakeClient({ [verifyPath]: ok }, capable);
      const action = where === 'first' ? answers(completed()) : answers(challenged({ phrase: null }), completed());
      const onDone = vi.fn();
      cleanup();
      const { user, trigger } = mount({ action, onDone }, { client });
      await user.click(trigger);
      if (where === 'after') {
        await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }).getAttribute('aria-disabled')).toBe('false'));
        await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
      }
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(onDone).toHaveBeenCalledWith(undefined);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
  });

  it('stops at a loop, and at a host that cannot confirm, with a clear message and no Confirm', async () => {
    const loop = mount({ action: answers(challenged({ phrase: null }), failure('Bff.ConfirmationLoop', { status: 409 })), title: 'Delete project?' }, { client: fakeClient({ [verifyPath]: ok }, capable) });
    await loop.user.click(loop.trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    await loop.user.click(confirmButton());
    await waitFor(() => expect(alertText()).toBe('This kept changing, so it was not confirmed. Reload the page and try again.'));
    expect(within(dialogOf()).queryByRole('button', { name: 'Confirm' })).toBeNull();
    // Confirm held focus when it went: focus moves to Cancel instead of the page.
    await waitFor(() => expect(document.activeElement).toBe(within(dialogOf()).getByRole('button', { name: 'Cancel' })));
    await loop.user.click(within(dialogOf()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows a refused first call, and tells the page', async () => {
    const onError = vi.fn();
    const refusal = failure('Bff.ActionConfirmationUnavailable', { status: 409 });
    const { user, trigger } = mount({ action: answers(refusal), onError }, { client: fakeClient({}, capable) });
    await user.click(trigger);
    await waitFor(() => expect(alertText()).toBe('This action cannot be confirmed right now. Try again later or contact support.'));
    expect(onError).toHaveBeenCalledWith(refusal);
    expect(within(dialogOf()).queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('sends nothing more after a cancel', async () => {
    const client = fakeClient({ [verifyPath]: ok }, capable);
    const { user, trigger, action } = mount({ action: answers(challenged()) }, { client });
    await user.click(trigger);
    await within(dialogOf()).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    await user.click(within(dialogOf()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(action).toHaveBeenCalledTimes(1);
    expect(client.calls).toEqual([]);
  });
});

describe('ConfirmDialog confirmable: without the capability', () => {
  for (const [label, client] of [
    ['an older host: no features member', fakeClient({}, authenticated())],
    ['a host without the guard: the flag off', fakeClient({}, authenticated({ features: { actionConfirmation: false } }))],
  ] as const) {
    it(`keeps the classic flow on ${label}: a confirmation first, then the action with no argument`, async () => {
      const action = answers('done');
      const onDone = vi.fn();
      const { user, trigger } = mount({ action, onDone, typed: { phrase: 'Acme' } }, { client });
      await user.click(trigger);
      const field = await within(dialogOf()).findByLabelText('Type Acme to confirm');
      expect(action).not.toHaveBeenCalled();
      await user.type(field, 'acme');
      await user.click(confirmButton());
      await waitFor(() => expect(onDone).toHaveBeenCalledWith('done'));
      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith();
    });
  }

  it('fails without any client instead of falling back to the classic flow, and runs nothing', async () => {
    const onError = vi.fn();
    const { user, trigger, action } = mount({ action: answers('done'), onError, typed: { phrase: 'Acme' } });
    await user.click(trigger);
    await waitFor(() => expect(alertText()).toBe('Something went wrong. Try again.'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(TypeError);
    expect(action).not.toHaveBeenCalled();
    expect(within(dialogOf()).queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('uses its own client before the provider\'s, as the ceremony components do', async () => {
    const own = fakeClient({ [verifyPath]: ok }, capable);
    const provider = fakeClient({}, authenticated());
    const action = answers(challenged({ phrase: null }), 'deleted');
    const onDone = vi.fn();
    const { user, trigger } = mount({ action, onDone, client: own }, { client: provider });
    await user.click(trigger);
    await waitFor(() => expect(confirmButton().getAttribute('aria-disabled')).toBe('false'));
    expect(action).toHaveBeenCalledWith({ confirmable: true });
    await user.click(confirmButton());
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('deleted'));
    expect(own.calls.map((call) => call.path)).toEqual([verifyPath]);
    expect(provider.calls).toEqual([]);
  });

  it('never skips a confirmable dialog with Shift', async () => {
    const action = answers('done');
    const { user, trigger } = mount({ action, shiftSkip: true }, { client: fakeClient({}, authenticated()) });
    trigger.focus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await screen.findByRole('alertdialog', { name: 'Delete project?' });
    expect(action).not.toHaveBeenCalled();
  });

  it('shows a state that cannot be read, and the classic dialog behind it', async () => {
    const client = fakeClient({}, capable);
    client.state = async () => {
      throw failure('Bff.NetworkFailure', { status: 0 });
    };
    const { user, trigger, action } = mount({ action: answers('done') }, { client });
    await user.click(trigger);
    await waitFor(() => expect(alertText()).toBe('The server could not be reached. Check the connection and try again.'));
    expect(action).not.toHaveBeenCalled();
    expect(confirmButton()).toBeTruthy();
  });
});

describe('ConfirmDialog confirmable: back from a provider verification', () => {
  const session = 's1';
  const marker = (extra: Record<string, string> = {}) =>
    sessionStorage.setItem('kit.reauthentication', JSON.stringify({ provider: 'google', session, resume: { kind: 'action', operation: '/projects/delete/resume', originalRequestId: original, ...extra }, expiresAt: Date.now() + 60_000 }));

  it('completes the proof, sends the held write again for its challenge, and goes on through the resume', async () => {
    marker();
    const client = fakeClient(
      {
        '/reauthentication/external/complete': ok,
        '/projects/delete/resume': (_body, attempt) => (attempt === 1 ? Promise.reject(challenged({ phrase: { text: 'Billing API', caseSensitive: false } })) : Promise.resolve({ state: null, value: 'deleted' })),
        [verifyPath]: ok,
      },
      capable,
    );
    const action = answers('never');
    const onDone = vi.fn();
    mount({ action, onDone, resume: '/projects/delete/resume' }, { client });
    const field = await within(await screen.findByRole('alertdialog', { name: 'Delete project?' })).findByLabelText('Type \u2068Billing API\u2069 to confirm');
    expect(client.calls.map((call) => call.path)).toEqual(['/reauthentication/external/complete', '/projects/delete/resume']);
    expect(client.calls[1]!.body).toEqual({ originalRequestId: original });
    expect(sessionStorage.getItem('kit.reauthentication')).toBeNull();
    // The page has no body of its own: the write goes through the resume, never through `action`.
    const user = userEvent.setup();
    await user.type(field, 'Billing API');
    await user.click(confirmButton());
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ state: null, value: 'deleted' }));
    expect(client.calls.map((call) => call.path)).toEqual(['/reauthentication/external/complete', '/projects/delete/resume', verifyPath, '/projects/delete/resume']);
    expect(action).not.toHaveBeenCalled();
  });

  it('shows the provider\'s refusal, and leaves another dialog\'s return alone', async () => {
    marker();
    const refused = authenticated({ features: { actionConfirmation: true } });
    const state = { ...refused, oidc: { provider: 'google', purpose: 'reauthenticate', outcome: 'rejected', code: 'Authentication.ReauthenticationRejected' } } as typeof refused;
    const client = fakeClient({}, state);
    mount({ action: answers('never'), resume: '/projects/delete/resume' }, { client });
    await waitFor(() => expect(alertText()).toBe('The provider did not confirm it was you. Try again.'));
    expect(client.calls).toEqual([]);

    marker({ key: 'row-2' });
    const other = fakeClient({}, capable);
    mount({ action: answers('never'), resume: '/projects/delete/resume', resumeKey: 'row-1', title: 'Delete row 1?', label: 'Delete row 1' }, { client: other });
    await Promise.resolve();
    expect(screen.queryByRole('alertdialog', { name: 'Delete row 1?' })).toBeNull();
    expect(sessionStorage.getItem('kit.reauthentication')).not.toBeNull();
    expect(other.calls).toEqual([]);
  });
});

describe('ConfirmDialog confirmable in Italian', () => {
  const italian = { messages: kitMessagesIt };

  it('words the challenge, the notice, the mismatch and the refusals in Italian', async () => {
    const mismatch = failure('Authentication.ActionPhraseMismatch', { params: { attemptsLeft: 2 } });
    const client = fakeClient({ [verifyPath]: () => Promise.reject(mismatch) }, capable);
    const { user, trigger } = mount({ action: answers(challenged({ count: 2, reason: 'changed' })), title: 'Eliminare il progetto?', label: 'Elimina' }, { client, ...italian });
    await user.click(trigger);
    const modal = await screen.findByRole('alertdialog', { name: 'Eliminare il progetto?' });
    const field = await within(modal).findByLabelText('Scrivi \u2068Billing API\u2069 per confermare');
    expect(within(modal).getByText('Riguarda: \u2068Billing API\u2069 e altri 1')).toBeTruthy();
    expect(within(modal).getByText('Questo è cambiato mentre confermavi. Controllalo e conferma di nuovo.')).toBeTruthy();
    await user.type(field, 'billing api');
    await user.click(within(modal).getByRole('button', { name: 'Conferma' }));
    await waitFor(() => expect(within(modal).getByRole('alert').textContent).toBe('Non corrisponde. Tentativi rimasti: 2.'));
  });

  it('says it in Italian when a loop or an unavailable host stops the confirmation', async () => {
    for (const [code, text] of [
      ['Bff.ConfirmationLoop', 'Continuava a cambiare, quindi non è stata confermata. Ricarica la pagina e riprova.'],
      ['Bff.ActionConfirmationUnavailable', 'Questa azione non può essere confermata in questo momento. Riprova più tardi o contatta l\'assistenza.'],
    ] as const) {
      cleanup();
      const { user, trigger } = mount({ action: answers(failure(code, { status: 409 })), title: 'Eliminare?', label: 'Elimina' }, { client: fakeClient({}, capable), ...italian });
      await user.click(trigger);
      const modal = await screen.findByRole('alertdialog', { name: 'Eliminare?' });
      await waitFor(() => expect(within(modal).getByRole('alert').textContent).toBe(text));
    }
  });

  it('shows the preparation status in Italian while the first run waits', async () => {
    let release: (value: unknown) => void = () => {};
    const action = vi.fn(() => new Promise((resolve) => (release = resolve)));
    const { user, trigger } = mount({ action, title: 'Eliminare?', label: 'Elimina' }, { client: fakeClient({}, capable), ...italian });
    await user.click(trigger);
    const modal = await screen.findByRole('alertdialog', { name: 'Eliminare?' });
    await waitFor(() => expect(within(modal).getByRole('status').textContent).toBe('Preparazione della conferma'));
    release('done');
  });
});
