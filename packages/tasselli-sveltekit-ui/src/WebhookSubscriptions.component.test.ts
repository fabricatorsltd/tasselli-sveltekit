import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { kitMessagesIt } from './messages-it.js';
import type { WebhookAction, WebhookAttempt, WebhookClient, WebhookDelivery, WebhookSubscription, WebhookType } from './webhooks.js';
import WebhookHost from '../test/WebhookHost.svelte';

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const isolate = (text: string) => `\u2068${text}\u2069`;
const secretValue = `whsec_${'A'.padEnd(43, '01234')}=`;
const otherSecret = `whsec_${'B'.padEnd(43, '01234')}=`;

const subscription = (n: number, extra: Partial<WebhookSubscription> = {}): WebhookSubscription => ({
  id: guid(n),
  url: `https://hooks.example/in/${n}?token=abc`,
  types: ['invoice.paid'],
  allTypes: false,
  description: `Billing ${n}`,
  state: 'enabled',
  disabledReason: null,
  createdAt: '2026-12-01T08:00:00Z',
  urlChangedAt: '2026-12-01T08:00:00Z',
  failingSince: null,
  pausedUntil: null,
  secrets: [{ id: guid(100 + n), createdAt: '2026-12-01T08:00:00Z', expiresAt: null }],
  version: 3,
  ...extra,
});

const types: WebhookType[] = [
  { key: 'invoice.paid', description: 'An invoice was paid.', example: null, deprecated: false, replacedBy: null },
  { key: 'invoice.voided', description: 'An invoice was voided.', example: null, deprecated: true, replacedBy: 'invoice.cancelled' },
];

const delivery = (n: number, extra: Partial<WebhookDelivery> = {}): WebhookDelivery => ({
  id: guid(200 + n),
  messageId: `msg_${n}`,
  type: 'invoice.paid',
  state: 'failed',
  endReason: 'expired',
  attempts: 3,
  createdAt: `2026-12-0${n}T08:00:00Z`,
  nextDue: null,
  lastClass: 'status',
  lastStatusCode: 500,
  completedAt: `2026-12-0${n}T09:00:00Z`,
  ...extra,
});

interface Call {
  path: string;
  body: unknown;
  method: string;
}

// The BFF as the screen sees it: reads by path (without the query), writes recorded and answered by `write`.
function fakeClient(reads: Record<string, unknown>, write: (call: Call) => unknown = () => ({})) {
  const got: string[] = [];
  const calls: Call[] = [];
  const client: WebhookClient = {
    async get<T>(path: string) {
      got.push(path);
      const found = reads[path] ?? reads[path.split('?')[0]!];
      const value = typeof found === 'function' ? (found as (path: string) => unknown)(path) : found;
      if (value && typeof value === 'object' && 'code' in value && 'status' in value) throw value;
      if (value === undefined) throw Object.assign(new Error(path), { code: 'Test.Unexpected', status: 404 });
      return structuredClone(value) as T;
    },
    async operation(path, body, options) {
      const call = { path, body, method: options?.method ?? 'POST' };
      calls.push(call);
      const answer = write(call);
      if (answer instanceof Error || (answer && typeof answer === 'object' && 'code' in answer && 'status' in answer)) throw answer;
      return answer;
    },
  };
  return { client, got, calls };
}

const formatInstant = (instant: string) => `at ${instant.slice(0, 10)}`;

function mount(list: WebhookSubscription[], write?: (call: Call) => unknown, more: Record<string, unknown> = {}, props: Record<string, unknown> = {}, config = {}) {
  const fake = fakeClient({ '/api/webhooks/subscriptions': { subscriptions: list }, '/api/webhooks/types': { types }, ...more }, write);
  const result = render(WebhookHost, { props: { config, webhooks: { client: fake.client, formatInstant, ...props } } });
  return { ...result, ...fake, user: userEvent.setup() };
}

const rowOf = (name: string) => screen.getByRole('row', { name: new RegExp(name) });
const refused = (code: string, status = 400) => ({ code, status });

// A host that puts a step-up on the Changes group: the BFF answers 409 Bff.StepUpRequired until the person verified.
const stepUpRefusal = () => refused('Bff.StepUpRequired', 409);

describe('WebhookSubscriptions: a host that steps up its changes', () => {
  // Answers the first write with the refusal and every later one with `then`; the handler verifies or declines.
  function steppedUp(list: WebhookSubscription[], then: (call: Call) => unknown, verified: boolean | 'none' = true) {
    const asked: unknown[] = [];
    let sent = 0;
    const config = verified === 'none' ? {} : { stepUp: async (request: unknown) => (asked.push(request), verified) };
    return { ...mount(list, (call) => (++sent === 1 ? stepUpRefusal() : then(call)), {}, {}, config), asked };
  }

  it('adds an endpoint after the step-up, sending the same body again, and shows the secret once', async () => {
    const { user, calls, asked } = steppedUp([], () => ({ subscription: subscription(9, { description: 'New' }), secret: { id: guid(300), value: secretValue } }));
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText(/^Address/), 'https://hooks.example/in');
    await user.click(within(dialog).getByRole('checkbox', { name: /Send every event/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    const shown = await screen.findByRole('dialog', { name: 'Your signing secret' });
    expect(within(shown).getByText(secretValue)).toBeTruthy();
    const body = { url: 'https://hooks.example/in', types: [], allTypes: true, description: null };
    expect(calls).toEqual([
      { path: '/webhooks/subscriptions', body, method: 'POST' },
      { path: '/webhooks/subscriptions', body, method: 'POST' },
    ]);
    expect(asked).toHaveLength(1);
    expect((asked[0] as { error: { code: string } }).error.code).toBe('Bff.StepUpRequired');
  });

  it('keeps the edit dialog open and sends nothing more when the person does not verify', async () => {
    const { user, calls, asked } = steppedUp([subscription(1)], () => subscription(1), false);
    await user.click(await screen.findByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog', { name: 'Edit the endpoint' });
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Verify your identity to continue.')).toBeTruthy();
    expect(asked).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('PATCH');
  });

  it('explains the refusal when no step-up handler is mounted', async () => {
    const { user, calls } = steppedUp([], () => ({}), 'none');
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText(/^Address/), 'https://hooks.example/in');
    await user.click(within(dialog).getByRole('checkbox', { name: /Send every event/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByText('Verify your identity to continue.')).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it('rotates after the step-up and shows the new secret once', async () => {
    const { user, calls, asked } = steppedUp([subscription(1)], () => ({ secret: { id: guid(301), value: otherSecret } }));
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'New secret' }));
    const shown = await screen.findByRole('dialog', { name: 'Your new signing secret' });
    expect(within(shown).getByText(otherSecret)).toBeTruthy();
    expect(asked).toHaveLength(1);
    expect(calls).toEqual([
      { path: `/webhooks/subscriptions/${guid(1)}/secrets`, body: {}, method: 'POST' },
      { path: `/webhooks/subscriptions/${guid(1)}/secrets`, body: {}, method: 'POST' },
    ]);
  });

  it('recovers across an address change after the step-up, with the same period', async () => {
    const { user, calls, asked } = steppedUp([subscription(1)], () => ({ inserted: 1, reset: 0, skipped: 0, hasMore: false }));
    await user.click(await screen.findByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog', { name: `Recover missed events for ${isolate('Billing 1')}` });
    await user.click(within(dialog).getByRole('checkbox', { name: /Include events that failed/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Recover' }));
    expect(await within(dialog).findByText(/1 queued/)).toBeTruthy();
    expect(asked).toHaveLength(1);
    expect(calls.map((call) => call.path)).toEqual([`/webhooks/subscriptions/${guid(1)}/recover-across-url-change`, `/webhooks/subscriptions/${guid(1)}/recover-across-url-change`]);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
  });
});

// A host that confirms its changes (`confirm`): the first send of each is answered with the host's challenge, the dialog
// verifies it through the BFF and the screen sends the same write again.
describe('WebhookSubscriptions: a host that confirms its changes', () => {
  const verifyPath = '/action-confirmations/verify';
  const challenged = (action: string, displayName: string) =>
    Object.assign(new Error('Bff.ActionConfirmationRequired'), {
      code: 'Bff.ActionConfirmationRequired',
      status: 403,
      source: 'bff',
      challenge: { originalRequestId: 'r'.repeat(24), action, reason: 'required', resource: { kind: 'webhook', displayName }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: '2026-12-19T10:05:00.000Z' },
    });

  interface Sent extends Call {
    confirmable: boolean;
  }

  // The BFF of a confirming host: every change is challenged until a verification, then answered with `then`.
  function confirming(list: WebhookSubscription[], then: (call: Sent) => unknown, capable = true, scope?: string, hiddenActions?: WebhookAction[]) {
    const sent: Sent[] = [];
    const verified: unknown[] = [];
    let open = true;
    const client = {
      async get<T>(path: string) {
        const found = ({ '/api/webhooks/subscriptions': { subscriptions: list }, '/api/webhooks/types': { types } } as Record<string, unknown>)[path.split('?')[0]!];
        if (found === undefined) throw Object.assign(new Error(path), { code: 'Test.Unexpected', status: 404 });
        return structuredClone(found) as T;
      },
      async state() {
        return { status: 'authenticated', csrf: 'csrf-1', identity: { userId: guid(900), features: { actionConfirmation: capable } } };
      },
      async operation(path: string, body: unknown, options: { method?: string; confirmable?: boolean } = {}) {
        if (path === verifyPath) {
          verified.push(body);
          open = false;
          return { state: null };
        }
        const call = { path, body, method: options.method ?? 'POST', confirmable: options.confirmable === true };
        sent.push(call);
        if (capable && open) throw challenged(path.endsWith('/secrets') ? 'webhooks.rotate-secret' : 'webhooks.change', 'hooks.example');
        open = true;
        const answer = then(call);
        if (answer && typeof answer === 'object' && 'code' in answer && 'status' in answer) throw answer;
        return answer;
      },
    };
    const fake = client as unknown as WebhookClient;
    const result = render(WebhookHost, { props: { config: {}, webhooks: { client: fake, formatInstant, confirm: true, ...(scope === undefined ? {} : { scope }), ...(hiddenActions ? { hiddenActions } : {}) } } });
    return { ...result, sent, verified, client: fake, user: userEvent.setup() };
  }

  const confirmIn = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Affects: \u2068hooks.example\u2069');
    await user.click(within(dialog).getByRole('button', { name: label }));
  };

  async function fillCreate(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText(/^Address/), 'https://hooks.example/in');
    await user.click(within(dialog).getByRole('checkbox', { name: /Send every event/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    return dialog;
  }

  it('adds an endpoint through the host\'s challenge, sends the same body again, and shows the secret once', async () => {
    const { user, sent, verified } = confirming([], () => ({ subscription: subscription(9, { description: 'New' }), secret: { id: guid(300), value: secretValue } }));
    await fillCreate(user);
    await confirmIn(user, 'Add');
    const shown = await screen.findByRole('dialog', { name: 'Your signing secret' });
    expect(within(shown).getByText(secretValue)).toBeTruthy();
    const body = { url: 'https://hooks.example/in', types: [], allTypes: true, description: null };
    expect(sent).toEqual([
      { path: '/webhooks/subscriptions', body, method: 'POST', confirmable: true },
      { path: '/webhooks/subscriptions', body, method: 'POST', confirmable: true },
    ]);
    expect(verified).toEqual([{ originalRequestId: 'r'.repeat(24) }]);
  });

  it('edits, rotates and recovers across an address change through the challenge, each write sent twice the same', async () => {
    const { user, sent } = confirming([subscription(1)], (call) =>
      call.path.endsWith('/secrets') ? { secret: { id: guid(301), value: otherSecret } } : call.path.endsWith('/recover-across-url-change') ? { inserted: 1, reset: 0, skipped: 0, hasMore: false } : subscription(1, { description: 'Edited', version: 4 }),
    );
    await user.click(await screen.findByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    const edit = screen.getByRole('dialog', { name: 'Edit the endpoint' });
    await user.click(within(edit).getByRole('button', { name: 'Save' }));
    await confirmIn(user, 'Save');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit the endpoint' })).toBeNull());

    await user.click(screen.getByRole('button', { name: `Create a new signing secret for ${isolate('Edited')}` }));
    await confirmIn(user, 'New secret');
    const shown = await screen.findByRole('dialog', { name: 'Your new signing secret' });
    expect(within(shown).getByText(otherSecret)).toBeTruthy();
    await user.click(within(shown).getByRole('button', { name: 'I have copied it' }));

    // The rotation read the list again: the host's list still names it Billing 1.
    await user.click(await screen.findByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const recover = screen.getByRole('dialog', { name: `Recover missed events for ${isolate('Billing 1')}` });
    await user.click(within(recover).getByRole('checkbox', { name: /Include events that failed/ }));
    await user.click(within(recover).getByRole('button', { name: 'Recover' }));
    await confirmIn(user, 'Recover');
    expect(await within(recover).findByText(/1 queued/)).toBeTruthy();

    expect(sent.map((call) => [call.method, call.path.split('/').at(-1), call.confirmable])).toEqual([
      ['PATCH', guid(1), true],
      ['PATCH', guid(1), true],
      ['POST', 'secrets', true],
      ['POST', 'secrets', true],
      ['POST', 'recover-across-url-change', true],
      ['POST', 'recover-across-url-change', true],
    ]);
    for (let index = 0; index < sent.length; index += 2) expect(sent[index + 1]!.body).toEqual(sent[index]!.body);
  });

  it('shows no secret when the outcome of a create cannot be told, and reads the list again', async () => {
    const { user } = confirming([], () => refused('Bff.ActionAlreadyCompleted', 409));
    await fillCreate(user);
    await confirmIn(user, 'Add');
    expect(await screen.findByText('The screen could not tell whether the change was made, so the list was read again. If you need the signing secret, make a new one.')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Your signing secret' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Add an endpoint' })).toBeNull();
  });

  it('gives no advice to make a new secret, and no button for one, when that is hidden', async () => {
    const { user } = confirming([], () => refused('Bff.ActionAlreadyCompleted', 409), true, undefined, ['rotate']);
    await fillCreate(user);
    await confirmIn(user, 'Add');
    expect(await screen.findByText('The screen could not tell whether the change was made, so the list was read again. If you were adding an endpoint, its signing secret can no longer be shown.')).toBeTruthy();
    cleanup();
    confirming([subscription(1)], () => ({}), true, undefined, ['rotate']);
    await screen.findByRole('row', { name: /Billing 1/ });
    expect(screen.queryByRole('button', { name: /signing secret/ })).toBeNull();
  });

  it('keeps the confirmation of a new secret when that is hidden meanwhile, and goes to the heading when it is cancelled', async () => {
    const { user, client, rerender } = confirming([subscription(1)], () => ({}));
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText(`Affects: ${isolate('hooks.example')}`);
    await rerender({ config: {}, webhooks: { client, formatInstant, confirm: true, hiddenActions: ['rotate'] } });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Webhooks' })));
  });

  it('reads a repeat the BFF already answered once as an unknown outcome too', async () => {
    const { user } = confirming([subscription(1)], () => refused('Bff.OneTimeResponseAlreadyDelivered', 409));
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    await confirmIn(user, 'New secret');
    expect(await screen.findByText(/could not tell whether the change was made/)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Your new signing secret' })).toBeNull();
  });

  it('reads a lost answer as an unknown outcome and sends the change to the scope it was first sent to', async () => {
    const { user, sent } = confirming([subscription(1)], () => refused('Bff.OutcomeUnknown', 409), true, 'team/7');
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText(`Affects: ${isolate('hooks.example')}`);
    await user.click(within(dialog).getByRole('button', { name: 'New secret' }));
    expect(await screen.findByText(/could not tell whether the change was made/)).toBeTruthy();
    expect(sent.map((call) => call.path)).toEqual([`/webhooks/subscriptions/${guid(1)}/secrets?scope=team%2F7`, `/webhooks/subscriptions/${guid(1)}/secrets?scope=team%2F7`]);
  });

  it('drops an open confirmation when the scope changes, and sends nothing more for the old one', async () => {
    const { user, sent, rerender, client } = confirming([subscription(1)], () => refused('Bff.OutcomeUnknown', 409), true, 'team/7');
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    await within(await screen.findByRole('alertdialog')).findByText(`Affects: ${isolate('hooks.example')}`);
    await rerender({ config: {}, webhooks: { client, formatInstant, confirm: true, scope: 'team/8' } });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent.map((call) => call.path)).toEqual([`/webhooks/subscriptions/${guid(1)}/secrets?scope=team%2F7`]);
  });

  it('keeps the classic confirmation when the host cannot challenge, and sends the write once without asking for the guard', async () => {
    const { user, sent } = confirming([], () => ({ subscription: subscription(9), secret: { id: guid(300), value: secretValue } }), false);
    await fillCreate(user);
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('dialog', { name: 'Your signing secret' })).toBeTruthy();
    expect(sent.map((call) => call.confirmable)).toEqual([false]);
  });
});

describe('WebhookSubscriptions: the list', () => {
  it('lists the endpoints with their status, event count and no token of the address', async () => {
    mount([subscription(1), subscription(2, { state: 'disabled', disabledReason: 'failing', allTypes: true, types: [], description: null }), subscription(3, { failingSince: '2026-12-02T10:00:00Z', pausedUntil: '2026-12-02T12:00:00Z', types: ['a.b', 'c.d'] })]);
    await screen.findByText('Billing 1');
    const first = rowOf('Billing 1');
    expect(within(first).getByText('Active')).toBeTruthy();
    expect(within(first).getByText('1 event')).toBeTruthy();
    expect(within(first).getByText('hooks.example/in/1...')).toBeTruthy();
    expect(document.body.textContent).not.toContain('token=abc');
    const second = rowOf('hooks.example/in/2');
    expect(within(second).getByText('Disabled')).toBeTruthy();
    expect(within(second).getByText('Disabled after it kept failing.')).toBeTruthy();
    expect(within(second).getByText('Every event')).toBeTruthy();
    const third = rowOf('Billing 3');
    expect(within(third).getByText('Failing since at 2026-12-02.')).toBeTruthy();
    expect(within(third).getByText('Paused until at 2026-12-02.')).toBeTruthy();
    expect(within(third).getByText('2 events')).toBeTruthy();
    expect(within(second).getByRole('button', { name: `Enable ${isolate('hooks.example/in/2...')}` })).toBeTruthy();
  });

  it('reads the scope it was given and shows the empty state', async () => {
    const { got } = mount([], undefined, { '/api/webhooks/subscriptions': { subscriptions: [] } }, { scope: 'team/7' });
    expect(await screen.findByText('No endpoints yet.')).toBeTruthy();
    expect(got).toEqual(['/api/webhooks/subscriptions?scope=team%2F7', '/api/webhooks/types?scope=team%2F7']);
  });

  it('says the list could not load and reads again on a retry', async () => {
    let attempts = 0;
    const { user } = mount([], undefined, { '/api/webhooks/subscriptions': () => (++attempts === 1 ? refused('Bff.SignInRequired', 401) : { subscriptions: [subscription(1)] }) });
    expect(await screen.findByText('The endpoints could not be loaded.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Sign in to continue.');
    expect((screen.getByRole('button', { name: 'Add an endpoint' }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Billing 1')).toBeTruthy();
  });
});

describe('WebhookSubscriptions: add and edit', () => {
  it('adds an endpoint, shows the secret once and forgets it when the dialog closes', async () => {
    const { user, calls } = mount([], (call) => (call.method === 'POST' ? { subscription: subscription(9, { description: 'New' }), secret: { id: guid(300), value: secretValue } } : {}));
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText(/^Address/), 'https://hooks.example/in');
    await user.type(within(dialog).getByLabelText('Description'), 'New');
    await user.click(within(dialog).getByRole('checkbox', { name: /invoice.paid/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ path: '/webhooks/subscriptions', body: { url: 'https://hooks.example/in', types: ['invoice.paid'], allTypes: false, description: 'New' }, method: 'POST' });
    const shown = await screen.findByRole('dialog', { name: 'Your signing secret' });
    expect(within(shown).getByText(secretValue)).toBeTruthy();
    expect(within(shown).getByText('Copy it now. It is shown once and cannot be read again.')).toBeTruthy();
    // The secret dialog is blocking: it has its own button, and nothing else closes it.
    await fireEvent.keyDown(shown, { key: 'Escape' });
    await user.click(within(shown).getByRole('button', { name: 'I have copied it' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Your signing secret' })).toBeNull());
    expect(document.body.textContent).not.toContain(secretValue);
    expect(await screen.findByText('New')).toBeTruthy();
    expect(await screen.findByText('Endpoint added.')).toBeTruthy();
  });

  it('sends every event when asked, and refuses an empty address or no event before any request', async () => {
    const { user, calls } = mount([], () => ({ subscription: subscription(9), secret: { id: guid(300), value: secretValue } }));
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(within(dialog).getByText('Fill in this field.')).toBeTruthy();
    expect(within(dialog).getByText('Choose at least one event, or send every event.')).toBeTruthy();
    expect(calls).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(/^Address/), 'https://hooks.example/in');
    await user.click(within(dialog).getByRole('checkbox', { name: /Send every event/ }));
    expect((within(dialog).getByRole('checkbox', { name: /invoice.paid/ }) as HTMLInputElement).disabled).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ url: 'https://hooks.example/in', types: [], allTypes: true, description: null });
  });

  it('keeps the dialog open and explains a refused address', async () => {
    const { user } = mount([], () => refused('Webhooks.InvalidUrl'));
    await screen.findByText('No endpoints yet.');
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText(/^Address/), 'http://hooks.example');
    await user.click(within(dialog).getByRole('checkbox', { name: /Send every event/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByText('This address was refused. Use a public https address that accepts POST requests.')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Your signing secret' })).toBeNull();
  });

  it('edits an endpoint with its address and version, and tells a conflict apart', async () => {
    let answers = 0;
    const { user, calls } = mount([subscription(1)], (call) => (++answers === 1 ? subscription(1, { description: 'Renamed', version: 4 }) : refused('Webhooks.Conflict', 409)), {});
    await user.click(await screen.findByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog', { name: 'Edit the endpoint' });
    const description = within(dialog).getByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Renamed');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ path: `/webhooks/subscriptions/${guid(1)}`, body: { url: 'https://hooks.example/in/1?token=abc', types: ['invoice.paid'], allTypes: false, description: 'Renamed', version: 3 }, method: 'PATCH' });
    expect(await screen.findByText('Renamed')).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: `Edit ${isolate('Renamed')}` }));
    await user.click(within(screen.getByRole('dialog', { name: 'Edit the endpoint' })).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This endpoint was changed meanwhile, is disabled, or is already verified. Reload the page and try again.')).toBeTruthy();
  });

  it('warns when the address changes, and lists the secrets with an end now only when there is more than one', async () => {
    const two = subscription(1, { secrets: [{ id: guid(101), createdAt: '2026-12-01T08:00:00Z', expiresAt: '2026-12-09T08:00:00Z' }, { id: guid(102), createdAt: '2026-12-08T08:00:00Z', expiresAt: null }] });
    const { user, calls } = mount([two], (call) => (call.method === 'DELETE' ? undefined : {}), { '/api/webhooks/subscriptions': { subscriptions: [two] } });
    await user.click(await screen.findByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog', { name: 'Edit the endpoint' });
    expect(within(dialog).getByText('Secret 1')).toBeTruthy();
    expect(within(dialog).getByText('Created at 2026-12-01. Ends at 2026-12-09.')).toBeTruthy();
    expect(within(dialog).queryByText(/messages waiting for the old address/)).toBeNull();
    await user.type(within(dialog).getByLabelText(/^Address/), '2');
    expect(within(dialog).getByText(/messages waiting for the old address/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'End Secret 1 now' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'End now' }));
    await waitFor(() => expect(calls).toEqual([{ path: `/webhooks/subscriptions/${guid(1)}/secrets/${guid(101)}`, body: undefined, method: 'DELETE' }]));
  });
});

describe('WebhookSubscriptions: switches and secrets', () => {
  it('disables after a confirmation with the version, and enables at once', async () => {
    const { user, calls } = mount([subscription(1)], (call) => subscription(1, call.path.endsWith('/disable') ? { state: 'disabled', disabledReason: 'person', version: 4 } : { version: 5 }));
    await user.click(within(await screen.findByRole('row', { name: /Billing 1/ })).getByRole('button', { name: `Disable ${isolate('Billing 1')}` }));
    expect(calls).toHaveLength(0);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ path: `/webhooks/subscriptions/${guid(1)}/disable`, body: { version: 3 }, method: 'POST' });
    expect(await screen.findByText('Disabled by a person.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `Enable ${isolate('Billing 1')}` })));
    await user.click(screen.getByRole('button', { name: `Enable ${isolate('Billing 1')}` }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ path: `/webhooks/subscriptions/${guid(1)}/enable`, body: { version: 4 }, method: 'POST' });
    expect(await screen.findByText('Endpoint enabled.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `Disable ${isolate('Billing 1')}` })));
  });

  it('rotates after a confirmation and shows the new secret once', async () => {
    const { user, calls } = mount([subscription(1)], () => ({ secret: { id: guid(301), value: otherSecret } }));
    await user.click(await screen.findByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'New secret' }));
    const shown = await screen.findByRole('dialog', { name: 'Your new signing secret' });
    expect(within(shown).getByText(otherSecret)).toBeTruthy();
    expect(calls).toEqual([{ path: `/webhooks/subscriptions/${guid(1)}/secrets`, body: {}, method: 'POST' }]);
    await user.click(within(shown).getByRole('button', { name: 'I have copied it' }));
    await waitFor(() => expect(document.body.textContent).not.toContain(otherSecret));
  });

  it('deletes after a confirmation and moves focus to the heading', async () => {
    const { user, calls } = mount([subscription(1), subscription(2)], () => undefined);
    await user.click(await screen.findByRole('button', { name: `Delete ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls).toEqual([{ path: `/webhooks/subscriptions/${guid(1)}`, body: undefined, method: 'DELETE' }]));
    await waitFor(() => expect(screen.queryByText('Billing 1')).toBeNull());
    expect(screen.getByText('Billing 2')).toBeTruthy();
    expect(await screen.findByText('Endpoint deleted.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Webhooks' }));
  });
});

describe('WebhookSubscriptions: test, log, redelivery and recovery', () => {
  const logPath = `/api/webhooks/subscriptions/${guid(1)}/deliveries`;

  it('sends a test message and opens the log', async () => {
    const { user, calls } = mount([subscription(1)], () => ({ deliveryId: guid(250) }), { [logPath]: { items: [delivery(1, { type: 'tasselli.webhook.ping', state: 'pending', endReason: null, attempts: 0, lastClass: null, lastStatusCode: null })], nextAfter: null } });
    await user.click(await screen.findByRole('button', { name: `Send a test message to ${isolate('Billing 1')}` }));
    await waitFor(() => expect(calls).toEqual([{ path: `/webhooks/subscriptions/${guid(1)}/test`, body: {}, method: 'POST' }]));
    const dialog = await screen.findByRole('dialog', { name: `Delivery log of ${isolate('Billing 1')}` });
    expect(await within(dialog).findByText('tasselli.webhook.ping')).toBeTruthy();
    expect(within(dialog).getAllByText('Waiting').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('Not sent yet')).toBeTruthy();
  });

  it('explains a test that is already pending', async () => {
    const { user } = mount([subscription(1)], () => refused('Webhooks.TestPending', 409));
    await user.click(await screen.findByRole('button', { name: `Send a test message to ${isolate('Billing 1')}` }));
    expect(await screen.findByText('A test or verification message is still waiting, or was sent less than a minute ago. Try again in a minute.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reads the log with its filter and pages, shows the attempts of one delivery and sends one again', async () => {
    const attempts: WebhookAttempt[] = [
      { number: 1, at: '2026-12-01T08:00:01Z', class: 'status', statusCode: 500, durationMilliseconds: 120, excerpt: 'oops' },
      { number: 2, at: '2026-12-01T08:05:00Z', class: 'unreachable', statusCode: null, durationMilliseconds: null, excerpt: null },
    ];
    const { user, calls, got } = mount([subscription(1)], () => ({}), {
      [logPath]: (path: string) => (path.includes('after=c1') ? { items: [delivery(1, { state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })], nextAfter: null } : path.includes('state=failed') ? { items: [delivery(2)], nextAfter: null } : { items: [delivery(3), delivery(2, { type: 'tasselli.webhook.ping' })], nextAfter: 'c1' }),
      [`/api/webhooks/deliveries/${guid(203)}`]: { delivery: delivery(3), attempts },
    });
    await user.click(await screen.findByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    const dialog = await screen.findByRole('dialog', { name: `Delivery log of ${isolate('Billing 1')}` });
    await within(dialog).findAllByText('Gave up after the maximum age.');
    expect(within(dialog).getAllByText('Refused with status 500').length).toBeGreaterThan(0);
    // A ping is never offered again; a failed event is.
    expect(within(dialog).getAllByRole('button', { name: /^Send the delivery of/ })).toHaveLength(1);
    await user.click(within(dialog).getByRole('button', { name: 'Load more' }));
    expect(await within(dialog).findByText('Accepted (200)')).toBeTruthy();
    expect(got.some((path) => path.includes('after=c1'))).toBe(true);
    await user.click(within(dialog).getAllByRole('button', { name: /^Details of the delivery/ })[0]!);
    expect(await within(dialog).findByText('Message msg_3')).toBeTruthy();
    expect(within(dialog).getByText('oops')).toBeTruthy();
    expect(within(dialog).getByText('120 ms')).toBeTruthy();
    expect(within(dialog).getByText('Not recorded')).toBeTruthy();
    await user.click(within(dialog).getAllByRole('button', { name: /^Send the delivery of/ })[0]!);
    await waitFor(() => expect(calls).toEqual([{ path: `/webhooks/deliveries/${guid(203)}/redeliver`, body: {}, method: 'POST' }]));
    expect(await within(dialog).findByText('Queued to be sent again.')).toBeTruthy();
    await user.selectOptions(within(dialog).getByLabelText('Show'), 'failed');
    await waitFor(() => expect(got.some((path) => path.includes('state=failed'))).toBe(true));
  });

  it('keeps focus in the log when the button of a delivery sent again goes', async () => {
    let state: WebhookDelivery['state'] = 'failed';
    const { user } = mount([subscription(1)], () => ((state = 'pending'), {}), { [logPath]: () => ({ items: [delivery(3, state === 'failed' ? {} : { state, endReason: null })], nextAfter: null }) });
    await user.click(await screen.findByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    await user.click(await screen.findByRole('button', { name: /^Send the delivery of/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Send the delivery of/ })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
  });

  it.each([['accepted', () => ({})], ['refused', () => refused('Webhooks.NotRedeliverable', 409)]] as const)('keeps focus in the log when a refresh takes the button before the delivery sent again is %s', async (_, answer) => {
    let state: WebhookDelivery['state'] = 'failed';
    let settle = () => {};
    const { client, calls } = fakeClient({ '/api/webhooks/subscriptions': { subscriptions: [subscription(1)] }, '/api/webhooks/types': { types }, [logPath]: () => ({ items: [delivery(3, state === 'failed' ? {} : { state, endReason: null })], nextAfter: null }) }, answer);
    const held: WebhookClient = { ...client, operation: async (...call) => (await new Promise<void>((resolve) => (settle = resolve)), client.operation(...call)) };
    render(WebhookHost, { props: { config: {}, webhooks: { client: held, formatInstant } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    const again = await screen.findByRole('button', { name: /^Send the delivery of/ });
    await user.click(again);
    state = 'pending';
    // The click of a refresh already under way, without the focus a click takes.
    screen.getByRole('button', { name: 'Refresh' }).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await waitFor(() => expect(again.isConnected).toBe(false));
    expect(document.activeElement).toBe(document.body);
    settle();
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
  });

  it('explains a delivery that cannot be sent again', async () => {
    const { user } = mount([subscription(1)], () => refused('Webhooks.NotRedeliverable', 409), { [logPath]: { items: [delivery(3)], nextAfter: null } });
    await user.click(await screen.findByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: /^Send the delivery of/ }));
    expect(await within(dialog).findByText('This delivery cannot be sent again right now.')).toBeTruthy();
  });

  it('recovers the events of a period, and across an address change when asked', async () => {
    const { user, calls } = mount([subscription(1)], () => ({ inserted: 2, reset: 1, skipped: 0, hasMore: true }));
    await user.click(await screen.findByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog', { name: `Recover missed events for ${isolate('Billing 1')}` });
    await user.selectOptions(within(dialog).getByLabelText('Events from the last'), 'week');
    const before = Date.now();
    await user.click(within(dialog).getByRole('button', { name: 'Recover' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.path).toBe(`/webhooks/subscriptions/${guid(1)}/recover`);
    const since = Date.parse((calls[0]!.body as { since: string }).since);
    expect(Math.abs(before - 7 * 86_400_000 - since)).toBeLessThan(5_000);
    expect(await within(dialog).findByText('2 queued, 1 sent again, 0 left as they were. More events are left. Run it again.')).toBeTruthy();
    await user.click(within(dialog).getByRole('checkbox', { name: /Include events that failed/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Recover' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.path).toBe(`/webhooks/subscriptions/${guid(1)}/recover-across-url-change`);
  });

  it('offers no recovery for a disabled endpoint', async () => {
    const { user } = mount([subscription(1, { state: 'disabled', disabledReason: 'person' })]);
    await user.click(await screen.findByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Enable the endpoint to recover events.')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Recover' })).toBeNull();
  });
});

describe('WebhookSubscriptions: endpoint verification', () => {
  const verifiedAt = '2026-12-20T08:00:00Z';
  const challengeId = guid(260);
  const challengePath = `/api/webhooks/deliveries/${challengeId}`;
  const challenge = (extra: Partial<WebhookDelivery> = {}) => ({ delivery: delivery(5, { id: challengeId, type: 'tasselli.webhook.challenge', ...extra }), attempts: [] });
  const verifyButton = (name = 'Billing 1') => screen.queryByRole('button', { name: `Verify ${isolate(name)}` });
  const testButton = (name = 'Billing 1') => screen.queryByRole('button', { name: `Send a test message to ${isolate(name)}` });

  afterEach(() => vi.useRealTimers());

  const statuses = () => screen.getAllByRole('status').map((element) => element.textContent);

  // Pressing the button, then the read of the delivery after each tick: the timers are the component's, the rest is real.
  const settle = (milliseconds = 0) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

  it('shows the three states: an older host has no button, a verified endpoint has none, an unverified one has one and no test', async () => {
    mount([subscription(1), subscription(2, { verifiedAt }), subscription(3, { state: 'unverified', verifiedAt: null })]);
    await screen.findByRole('row', { name: /Billing 3/ });
    expect(verifyButton('Billing 1')).toBeNull();
    expect(testButton('Billing 1')).toBeTruthy();
    expect(verifyButton('Billing 2')).toBeNull();
    expect(testButton('Billing 2')).toBeTruthy();
    const row = rowOf('Billing 3');
    expect(within(row).getByText('Not verified')).toBeTruthy();
    expect(within(row).getByText('Receives no events until it is verified. Add the signing secret at the endpoint, then press Verify.')).toBeTruthy();
    expect(within(row).getByRole('button', { name: `Verify ${isolate('Billing 3')}` }).getAttribute('aria-disabled')).not.toBe('true');
    expect(testButton('Billing 3')).toBeNull();
    expect(within(row).getByRole('button', { name: `Disable ${isolate('Billing 3')}` })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^Enable/ })).toBeNull();
  });

  it('offers Enable, with no hint to verify, for an endpoint left unverified on a host that turned verification off', async () => {
    const { user } = mount([subscription(1, { state: 'unverified' })], () => subscription(1, { version: 4 }));
    await screen.findByRole('row', { name: /Billing 1/ });
    const row = rowOf('Billing 1');
    expect(within(row).getByText('Not verified')).toBeTruthy();
    expect(within(row).queryByText(/press Verify/)).toBeNull();
    expect(verifyButton()).toBeNull();
    expect(within(row).queryByRole('button', { name: /^Disable/ })).toBeNull();
    await user.click(within(row).getByRole('button', { name: `Enable ${isolate('Billing 1')}` }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `Disable ${isolate('Billing 1')}` })));
  });

  it('offers the button for an enabled or disabled endpoint whose address has no proof yet, and no test for the disabled one', async () => {
    mount([subscription(1, { verifiedAt: null }), subscription(2, { state: 'disabled', disabledReason: 'person', verifiedAt: null })]);
    await screen.findByRole('row', { name: /Billing 2/ });
    expect(verifyButton('Billing 1')).toBeTruthy();
    expect(testButton('Billing 1')).toBeTruthy();
    expect(verifyButton('Billing 2')).toBeTruthy();
    expect(testButton('Billing 2')).toBeNull();
  });

  it('sends the challenge, waits with a disabled button and a status, and says when the endpoint is verified, moving focus to Disable', async () => {
    let verified = false;
    let reads = 0;
    const list = () => ({ subscriptions: [verified ? subscription(1, { verifiedAt }) : subscription(1, { state: 'unverified', verifiedAt: null })] });
    const { calls, got } = mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : {}), {
      '/api/webhooks/subscriptions': list,
      [challengePath]: () => (++reads < 3 ? challenge({ state: 'pending', endReason: null, attempts: 0, lastClass: null, lastStatusCode: null, completedAt: null }) : ((verified = true), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 }))),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    button.focus();
    await act(() => fireEvent.click(button));
    await settle();
    expect(calls).toEqual([{ path: `/webhooks/subscriptions/${guid(1)}/verify`, body: {}, method: 'POST' }]);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(within(rowOf('Billing 1')).getByText('Waiting for the endpoint to answer.')).toBeTruthy();
    expect(statuses()).toContain('Verification message sent. Waiting for the endpoint to answer.');
    // A second press while it waits sends nothing.
    await act(() => fireEvent.click(button));
    await settle();
    expect(calls).toHaveLength(1);
    await settle(2000);
    await settle(2000);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(got.filter((path) => path.startsWith(challengePath))).toHaveLength(2);
    await settle(2000);
    await settle();
    expect(statuses()).toContain('Endpoint verified.');
    expect(verifyButton()).toBeNull();
    expect(document.activeElement).toBe(within(rowOf('Billing 1')).getByRole('button', { name: `Disable ${isolate('Billing 1')}` }));
    expect(within(rowOf('Billing 1')).getByText('Active')).toBeTruthy();
    expect(testButton()).toBeTruthy();
  });

  it('says why the endpoint was not verified, keeps the text when a retry within the minute is refused, and accepts one after it', async () => {
    let reason: WebhookDelivery['endReason'] = 'unconfirmed';
    // As the server does: one challenge a minute, whatever became of the last one.
    let recent = false;
    const { calls } = mount([subscription(1, { state: 'unverified', verifiedAt: null })], () => (recent ? refused('Webhooks.TestPending', 409) : ((recent = true), { deliveryId: challengeId })), {
      [challengePath]: () => challenge({ state: 'failed', endReason: reason }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    const wrong = 'Verification failed: the endpoint answered, but did not send the challenge back. It must answer 200 with the same value in a "challenge" member. Then verify again.';
    expect(statuses()).toContain(wrong);
    expect(within(rowOf('Billing 1')).getByText(wrong)).toBeTruthy();
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    expect(within(rowOf('Billing 1')).queryByText('Waiting for the endpoint to answer.')).toBeNull();
    await act(() => fireEvent.click(button));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('A test or verification message is still waiting, or was sent less than a minute ago. Try again in a minute.');
    expect(within(rowOf('Billing 1')).getByText(wrong)).toBeTruthy();
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    recent = false;
    reason = 'attempted';
    await act(() => fireEvent.click(button));
    await settle();
    expect(within(rowOf('Billing 1')).queryByText(wrong)).toBeNull();
    await settle(2000);
    await settle();
    expect(within(rowOf('Billing 1')).getByText('Verification failed: the endpoint did not accept the message. Check the address and the signing secret, then verify again.')).toBeTruthy();
    expect(calls).toHaveLength(3);
  });

  it('stops waiting after about a minute and points to the log', async () => {
    const { got } = mount([subscription(1, { state: 'unverified', verifiedAt: null })], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : {}), {
      [challengePath]: challenge({ state: 'pending', endReason: null }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    for (let round = 0; round < 30; round++) await settle(2000);
    await settle();
    expect(within(rowOf('Billing 1')).getByText('No answer yet. The log shows the result when it arrives.')).toBeTruthy();
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    const reads = got.length;
    await settle(60_000);
    expect(got).toHaveLength(reads);
  });

  it('puts focus on Enable when a disabled endpoint is verified, as it stays disabled', async () => {
    let verified = false;
    const row = () => subscription(1, { state: 'disabled', disabledReason: 'person', verifiedAt: verified ? verifiedAt : null });
    mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : {}), {
      '/api/webhooks/subscriptions': () => ({ subscriptions: [row()] }),
      [challengePath]: () => ((verified = true), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    button.focus();
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(verifyButton()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: `Enable ${isolate('Billing 1')}` }));
  });

  it('stops waiting for a challenge when its endpoint is deleted', async () => {
    const { got, calls } = mount([subscription(1, { state: 'unverified', verifiedAt: null })], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : undefined), {
      [challengePath]: challenge({ state: 'pending', endReason: null }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle();
    await act(() => fireEvent.click(screen.getByRole('button', { name: `Delete ${isolate('Billing 1')}` })));
    await act(() => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' })));
    await settle();
    expect(calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
    expect(screen.queryByText('Billing 1')).toBeNull();
    const reads = got.length;
    await settle(70_000);
    expect(got).toHaveLength(reads);
    expect(statuses().join()).not.toContain('No answer yet');
  });

  it('reads nothing more once the screen is gone', async () => {
    const { got, unmount } = mount([subscription(1, { state: 'unverified', verifiedAt: null })], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : {}), {
      [challengePath]: challenge({ state: 'pending', endReason: null }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle();
    unmount();
    const reads = got.length;
    await settle(30_000);
    expect(got).toHaveLength(reads);
  });

  it('explains a challenge that is pending already, without waiting', async () => {
    const { user } = mount([subscription(1, { state: 'unverified', verifiedAt: null })], () => refused('Webhooks.TestPending', 409));
    await user.click(await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` }));
    expect(await screen.findByText('A test or verification message is still waiting, or was sent less than a minute ago. Try again in a minute.')).toBeTruthy();
    expect(within(rowOf('Billing 1')).queryByText('Waiting for the endpoint to answer.')).toBeNull();
    expect(screen.getByRole('button', { name: `Verify ${isolate('Billing 1')}` }).getAttribute('aria-disabled')).not.toBe('true');
  });

  it.each([
    ['Verify', { state: 'unverified', verifiedAt: null }],
    ['Enable', { state: 'disabled', disabledReason: 'person' }],
  ] as [string, Partial<WebhookSubscription>][])('explains a refused "%s" that somebody else did already, with the list read again and focus on Disable', async (action, extra) => {
    let list = [subscription(1, extra)];
    const { user } = mount([], () => ((list = [subscription(1, { verifiedAt, version: 4 })]), refused('Webhooks.Conflict', 409)), { '/api/webhooks/subscriptions': () => ({ subscriptions: list }) });
    await user.click(await screen.findByRole('button', { name: `${action} ${isolate('Billing 1')}` }));
    expect(await within(rowOf('Billing 1')).findByText('Active')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `Disable ${isolate('Billing 1')}` })));
    expect(screen.getByRole('alert').textContent).toBe('This endpoint was changed meanwhile, is disabled, or is already verified. Reload the page and try again.');
  });

  it('explains a refused "Disable" that somebody else did already, with focus on Enable once its dialog is gone with the row', async () => {
    let list = [subscription(1)];
    const { user } = mount([], () => ((list = [subscription(1, { state: 'disabled', disabledReason: 'person', version: 4 })]), refused('Webhooks.Conflict', 409)), { '/api/webhooks/subscriptions': () => ({ subscriptions: list }) });
    await user.click(await screen.findByRole('button', { name: `Disable ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disable' }));
    const enable = await screen.findByRole('button', { name: `Enable ${isolate('Billing 1')}` });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This endpoint was changed meanwhile, is disabled, or is already verified. Reload the page and try again.'));
    await waitFor(() => expect(document.activeElement).toBe(enable));
  });

  it('keeps a refused "Disable" in its dialog when the endpoint is still enabled', async () => {
    const { user } = mount([subscription(1, { version: 4 })], () => refused('Webhooks.Conflict', 409));
    await user.click(await screen.findByRole('button', { name: `Disable ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Disable' }));
    expect(await within(dialog).findByText(/^This endpoint was changed meanwhile/)).toBeTruthy();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(dialog.isConnected).toBe(true);
    expect(screen.getAllByText(/^This endpoint was changed meanwhile/)).toHaveLength(1);
  });

  it('puts focus on the heading when the endpoint of a refused action is gone from the list', async () => {
    let list = [subscription(1, { state: 'unverified', verifiedAt: null })];
    const { user } = mount([], () => ((list = []), refused('Webhooks.Conflict', 409)), { '/api/webhooks/subscriptions': () => ({ subscriptions: list }) });
    await user.click(await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` }));
    await waitFor(() => expect(screen.queryByText('Billing 1')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Webhooks' })));
    expect(screen.getByRole('alert').textContent).not.toBe('');
  });

  // An edit while the challenge is under way: the answer of the PATCH decides whether the challenge still counts.
  async function editDuringChallenge(answer: Partial<WebhookSubscription>) {
    let row = subscription(1, { state: 'unverified', verifiedAt: null });
    const { got } = mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : (row = { ...row, version: 4, ...answer })), {
      '/api/webhooks/subscriptions': () => ({ subscriptions: [row] }),
      [challengePath]: () => ((row = { ...row, state: 'enabled', verifiedAt }), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle();
    await act(() => fireEvent.click(screen.getByRole('button', { name: `Edit ${isolate('Billing 1')}` })));
    await act(() => fireEvent.click(within(screen.getByRole('dialog', { name: 'Edit the endpoint' })).getByRole('button', { name: 'Save' })));
    await settle();
    expect(statuses()).toContain('Endpoint saved.');
    await settle(2000);
    await settle();
    return got.filter((path) => path.startsWith(challengePath)).length;
  }

  it('keeps waiting for the challenge after an edit that leaves the address', async () => {
    expect(await editDuringChallenge({ types: ['invoice.voided'] })).toBe(1);
    expect(statuses()).toContain('Endpoint verified.');
    expect(within(rowOf('Billing 1')).getByText('Active')).toBeTruthy();
  });

  it('forgets the challenge after an edit of the address', async () => {
    expect(await editDuringChallenge({ url: 'https://hooks.example/new', urlChangedAt: '2026-12-21T08:00:00Z' })).toBe(0);
    expect(verifyButton()?.getAttribute('aria-disabled')).not.toBe('true');
  });

  it('keeps the list and the error on the page when the read after a proof fails', async () => {
    let proven = false;
    mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : refused('Webhooks.TestPending', 409)), {
      '/api/webhooks/subscriptions': () => (proven ? refused('Test.Unavailable', 503) : { subscriptions: [subscription(1, { verifiedAt: null })] }),
      [challengePath]: () => ((proven = true), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle();
    await act(() => fireEvent.click(testButton()!));
    await settle(2000);
    await settle();
    expect(statuses()).toContain('Endpoint verified.');
    expect(rowOf('Billing 1')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('A test or verification message is still waiting, or was sent less than a minute ago. Try again in a minute.');
  });

  it('leaves focus where the person moved it while the list was read after a proof', async () => {
    let proven = false;
    const log = () => screen.getByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` });
    mount([], () => ({ deliveryId: challengeId }), {
      '/api/webhooks/subscriptions': () => (proven && log().focus(), { subscriptions: [subscription(1, proven ? { verifiedAt } : { state: 'unverified', verifiedAt: null })] }),
      [challengePath]: () => ((proven = true), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    button.focus();
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(statuses()).toContain('Endpoint verified.');
    expect(document.activeElement).toBe(log());
  });

  it('does not blame the endpoint for a challenge that was never sent', async () => {
    mount([subscription(1, { state: 'unverified', verifiedAt: null })], () => ({ deliveryId: challengeId }), {
      [challengePath]: challenge({ state: 'failed', endReason: 'attempted', attempts: 0, lastClass: null, lastStatusCode: null }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(within(rowOf('Billing 1')).getByText('Verification did not finish. The log shows why. Then verify again.')).toBeTruthy();
  });

  it('stops waiting when the endpoint was deleted elsewhere, and reads the list again', async () => {
    let list = [subscription(1, { state: 'unverified', verifiedAt: null })];
    const { got } = mount([], () => ({ deliveryId: challengeId }), {
      '/api/webhooks/subscriptions': () => ({ subscriptions: list }),
      [challengePath]: () => ((list = []), refused('Webhooks.NotFound', 404)),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    button.focus();
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(screen.queryByText('Billing 1')).toBeNull();
    expect(statuses()).toContain('Endpoint deleted.');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Webhooks' }));
    const reads = got.length;
    await settle(60_000);
    expect(got).toHaveLength(reads);
  });

  it('warns in the edit dialog that a new address has to be verified, only when the host verifies', async () => {
    const { user } = mount([subscription(1, { verifiedAt }), subscription(2)]);
    const warning = 'The endpoint receives no events until the new address is verified.';
    for (const [name, shown] of [['Billing 1', true], ['Billing 2', false]] as const) {
      await user.click(await screen.findByRole('button', { name: `Edit ${isolate(name)}` }));
      const dialog = screen.getByRole('dialog', { name: 'Edit the endpoint' });
      expect(within(dialog).queryByText(warning)).toBeNull();
      await user.type(within(dialog).getByLabelText(/^Address/), '/new');
      expect(within(dialog).getByText(/^The address changed:/)).toBeTruthy();
      expect(within(dialog).queryByText(warning) !== null).toBe(shown);
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    }
  });

  // A challenge that failed at once, its text in the row; `writes` answers everything but the verification.
  async function failedChallenge(list: () => unknown, writes: (call: Call) => unknown = () => ({ secret: { id: guid(300), value: secretValue } })) {
    const result = mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : writes(call)), {
      '/api/webhooks/subscriptions': list,
      [challengePath]: challenge({ state: 'failed', endReason: 'unconfirmed' }),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(within(rowOf('Billing 1')).getByText(/^Verification failed/)).toBeTruthy();
    return result;
  }
  const press = async (name: string, inside?: HTMLElement) => {
    await act(() => fireEvent.click((inside ? within(inside) : screen).getByRole('button', { name })));
    await settle();
  };
  const pageAlert = () => document.querySelector('.kit-webhooks > .kit-feedback [role="alert"]')?.textContent;
  const unproven = subscription(1, { state: 'unverified', verifiedAt: null });

  it('drops the text of a failed challenge once the address is verified', async () => {
    await failedChallenge(() => ({ subscriptions: [unproven] }), () => subscription(1, { verifiedAt, version: 4 }));
    await press(`Edit ${isolate('Billing 1')}`);
    await press('Save', screen.getByRole('dialog', { name: 'Edit the endpoint' }));
    expect(within(rowOf('Billing 1')).getByText('Active')).toBeTruthy();
    expect(within(rowOf('Billing 1')).queryByText(/^Verification failed/)).toBeNull();
  });

  it('drops the challenge when a read of the list brings another address', async () => {
    let row = unproven;
    await failedChallenge(() => ({ subscriptions: [row] }));
    row = { ...unproven, url: 'https://hooks.example/new', urlChangedAt: '2026-12-21T08:00:00Z', version: 4 };
    await press(`Create a new signing secret for ${isolate('Billing 1')}`);
    await press('New secret', screen.getByRole('alertdialog'));
    expect(verifyButton()).toBeTruthy();
    expect(within(rowOf('Billing 1')).queryByText(/^Verification failed/)).toBeNull();
  });

  it.each(['Disable', 'Delete'])('clears an earlier error after a %s that succeeded', async (action) => {
    const { user } = mount([subscription(1)], (call) => (call.path.endsWith('/test') ? refused('Webhooks.TestPending', 409) : subscription(1, { state: 'disabled', disabledReason: 'person', version: 4 })));
    await user.click(await screen.findByRole('button', { name: `Send a test message to ${isolate('Billing 1')}` }));
    await waitFor(() => expect(pageAlert()).toMatch(/^A test or verification message/));
    await user.click(screen.getByRole('button', { name: `${action} ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: action }));
    await waitFor(() => expect(statuses()).toContain(`Endpoint ${action.toLowerCase()}d.`));
    expect(pageAlert()).toBe('');
  });

  it('clears the load error when the read after a proof brings the list back', async () => {
    let answer: unknown = { subscriptions: [unproven] };
    mount([], (call) => (call.path.endsWith('/verify') ? { deliveryId: challengeId } : { secret: { id: guid(300), value: secretValue } }), {
      '/api/webhooks/subscriptions': () => answer,
      [challengePath]: () => ((answer = { subscriptions: [subscription(1, { verifiedAt })] }), challenge({ state: 'delivered', endReason: null, lastClass: 'delivered', lastStatusCode: 200 })),
    });
    const button = await screen.findByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(button));
    await settle();
    answer = refused('Test.Unavailable', 503);
    await press(`Create a new signing secret for ${isolate('Billing 1')}`);
    await press('New secret', screen.getByRole('alertdialog'));
    expect(screen.queryByText('Billing 1')).toBeNull();
    expect(pageAlert()).not.toBe('');
    await settle(2000);
    await settle();
    expect(screen.getByText('Billing 1')).toBeTruthy();
    expect(pageAlert()).toBe('');
  });

  it('ignores the late refusal of a verification that an edit and a second one replaced', async () => {
    let refuse: (error: unknown) => void = () => {};
    let sent = 0;
    const row = { ...unproven, url: 'https://hooks.example/new', urlChangedAt: '2026-12-21T08:00:00Z', version: 4 };
    mount([unproven], (call) => {
      if (!call.path.endsWith('/verify')) return row;
      return ++sent === 2 ? new Promise((_, reject) => (refuse = reject)) : { deliveryId: guid(260 + sent) };
    }, {
      [`/api/webhooks/deliveries/${guid(261)}`]: challenge({ id: guid(261), state: 'failed', endReason: 'unconfirmed' }),
      [`/api/webhooks/deliveries/${guid(263)}`]: challenge({ id: guid(263), state: 'pending', endReason: null }),
    });
    await screen.findByRole('row', { name: /Billing 1/ });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const verifyName = `Verify ${isolate('Billing 1')}`;
    await press(verifyName);
    await settle(2000);
    expect(within(rowOf('Billing 1')).getByText(/^Verification failed/)).toBeTruthy();
    await press(verifyName);
    await press(`Edit ${isolate('Billing 1')}`);
    await press('Save', screen.getByRole('dialog', { name: 'Edit the endpoint' }));
    await press(verifyName);
    expect(sent).toBe(3);
    await act(async () => refuse(refused('Webhooks.TestPending', 409)));
    await settle();
    expect(within(rowOf('Billing 1')).queryByText(/^Verification failed/)).toBeNull();
    expect(within(rowOf('Billing 1')).getByText('Waiting for the endpoint to answer.')).toBeTruthy();
    expect(pageAlert()).toBe('');
  });

  it('explains a refused test before verification', async () => {
    const { user } = mount([subscription(1, { verifiedAt: null })], () => refused('Webhooks.NotVerified', 409));
    await user.click(await screen.findByRole('button', { name: `Send a test message to ${isolate('Billing 1')}` }));
    expect(await screen.findByText('Verify this endpoint first. It receives nothing until it has answered a verification message.')).toBeTruthy();
  });

  it('says an enable that came back unverified, with focus on Disable', async () => {
    const { user } = mount([subscription(1, { state: 'disabled', disabledReason: 'person', verifiedAt: null })], () => subscription(1, { state: 'unverified', verifiedAt: null, version: 4 }));
    await user.click(await screen.findByRole('button', { name: `Enable ${isolate('Billing 1')}` }));
    expect(await screen.findByText('Endpoint enabled. It receives nothing until it is verified.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: `Disable ${isolate('Billing 1')}` })));
    expect(within(rowOf('Billing 1')).getByText('Not verified')).toBeTruthy();
  });

  it('does not recover an unverified endpoint', async () => {
    const { user } = mount([subscription(1, { state: 'unverified', verifiedAt: null })]);
    await user.click(await screen.findByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Verify the endpoint to recover events.')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Recover' })).toBeNull();
  });

  it('says a reason or state it does not know without breaking, and the new reasons in words', async () => {
    mount([
      subscription(1, { state: 'disabled', disabledReason: 'host' }),
      subscription(2, { state: 'disabled', disabledReason: 'rejected' }),
      subscription(3, { state: 'disabled', disabledReason: 'unknown' }),
      subscription(4, { state: 'unknown' }),
    ]);
    await screen.findByRole('row', { name: /Billing 4/ });
    expect(within(rowOf('Billing 1')).getByText('Disabled by this service.')).toBeTruthy();
    expect(within(rowOf('Billing 2')).getByText('Disabled: the endpoint answered with a refusal that does not change.')).toBeTruthy();
    expect(within(rowOf('Billing 3')).getByText('Disabled for a reason this page does not show.')).toBeTruthy();
    const unknown = rowOf('Billing 4');
    expect(within(unknown).getByText('Unknown')).toBeTruthy();
    expect(within(unknown).queryByRole('button', { name: /^(Enable|Disable|Verify|Recover)/ })).toBeNull();
    expect(within(unknown).getByRole('button', { name: `Edit ${isolate('Billing 4')}` })).toBeTruthy();
  });

  it('says every end reason in the log, and offers to send again every event but not a challenge', async () => {
    const reasons: WebhookDelivery['endReason'][] = ['refused', 'unconfirmed', 'collapsed', 'unknown'];
    const items = [
      ...reasons.map((endReason, index) => delivery(index + 1, { type: 'invoice.paid', state: endReason === 'collapsed' ? 'delivered' : 'failed', endReason, attempts: 0, lastClass: null, lastStatusCode: null })),
      delivery(7, { state: 'delivered', endReason: 'collapsed', attempts: 2 }),
      delivery(6, { type: 'tasselli.webhook.challenge', state: 'failed', endReason: 'unconfirmed', attempts: 1, lastClass: 'delivered', lastStatusCode: 200 }),
    ];
    const { user } = mount([subscription(1)], undefined, { [`/api/webhooks/subscriptions/${guid(1)}/deliveries`]: { items, nextAfter: null } });
    await user.click(await screen.findByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    const dialog = await screen.findByRole('dialog', { name: `Delivery log of ${isolate('Billing 1')}` });
    await within(dialog).findByText('Stopped by this service.');
    expect(within(dialog).getAllByText('Ended because another message of the same kind reached the endpoint.')).toHaveLength(2);
    // A row that ended without an attempt is not on its way.
    expect(within(dialog).queryByText('Not sent yet')).toBeNull();
    expect(within(dialog).getAllByText('No attempt was made.')).toHaveLength(4);
    expect(within(dialog).getByText('Ended for a reason this page does not show.')).toBeTruthy();
    expect(within(dialog).getAllByText('The endpoint answered, but did not send the challenge back.')).toHaveLength(2);
    // The events can be sent again, the challenge cannot.
    expect(within(dialog).getAllByRole('button', { name: /^Send the delivery of/ })).toHaveLength(5);
  });

  it('speaks Italian for the unverified state and the button', async () => {
    mount([subscription(1, { state: 'unverified', verifiedAt: null })], undefined, {}, {}, { messages: kitMessagesIt });
    const row = await screen.findByRole('row', { name: /Billing 1/ });
    expect(within(row).getByText('Non verificato')).toBeTruthy();
    expect(within(row).getByRole('button', { name: `Verifica ${isolate('Billing 1')}` })).toBeTruthy();
  });
});

describe('WebhookSubscriptions: hidden actions', () => {
  const logPath = `/api/webhooks/subscriptions/${guid(1)}/deliveries`;
  const challengePath = `/api/webhooks/deliveries/${guid(260)}`;
  const settle = (milliseconds = 0) => act(() => vi.advanceTimersByTimeAsync(milliseconds));
  const statuses = () => screen.getAllByRole('status').map((element) => element.textContent);
  const heading = () => screen.getByRole('heading', { name: 'Webhooks' });

  // One row of each state that decides which buttons it has.
  const rows = () => [subscription(1), subscription(2, { state: 'disabled', disabledReason: 'person' }), subscription(3, { state: 'unverified', verifiedAt: null })];
  const show = async (hiddenActions?: WebhookAction[], list = rows(), write?: (call: Call) => unknown, more: Record<string, unknown> = {}) => {
    const result = mount(list, write, more, hiddenActions ? { hiddenActions } : {});
    await screen.findByRole('row', { name: /Billing 1/ });
    return result;
  };
  const shown = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent!.trim());
  // Every word of the markup, closed dialogs and accessible names included.
  const markup = () => document.querySelector('.kit-webhooks')!.parentElement!.innerHTML.replace(/<!--.*?-->/g, '');

  afterEach(() => vi.useRealTimers());

  // The name of the button, and what no markup may hold once it is hidden.
  const cases: Record<Exclude<WebhookAction, 'expireSecret' | 'recoverAcrossUrlChange' | 'redeliver'>, [button: RegExp, words: RegExp]> = {
    create: [/^Add an endpoint$/, /Add an endpoint|>\s*Add\s*</],
    update: [/^Edit /, /Edit \u2068|Edit the endpoint|>\s*(Edit|Save)\s*</],
    enable: [/^Enable /, /Enable \u2068|enable it|>\s*Enable\s*</],
    disable: [/^Disable /, /Disable \u2068|>\s*Disable\s*</],
    remove: [/^Delete /, /Delete \u2068|>\s*Delete\s*</],
    rotate: [/^Create a new signing secret/, /new signing secret for|>\s*New secret\s*</],
    test: [/^Send a test message/, /Send a test/],
    verify: [/^Verify /, /Verify/],
    recover: [/^Recover /, /Recover/],
    deliveries: [/^Open the delivery log/, /delivery log of|>\s*Log\s*</i],
  };

  it.each(Object.entries(cases) as [WebhookAction, [RegExp, RegExp]][])('leaves "%s" out of the markup, and every other button where it was', async (action, [button, words]) => {
    await show();
    const all = shown();
    expect(all.some((name) => button.test(name))).toBe(true);
    expect(markup()).toMatch(words);
    cleanup();
    await show([action]);
    expect(shown()).toEqual(all.filter((name) => !button.test(name)));
    expect(markup()).not.toMatch(words);
    expect(screen.getAllByRole('columnheader')).toHaveLength(4);
  });

  it('shows the same buttons without the prop, with none hidden and with a name it does not know', async () => {
    await show();
    const all = shown();
    for (const hidden of [[], ['archive', 'Delete', ''] as unknown as WebhookAction[]]) {
      cleanup();
      await show(hidden);
      expect(shown()).toEqual(all);
    }
  });

  it('goes by keyboard through the buttons that are left, in their order', async () => {
    const { user } = await show(['test', 'recover', 'rotate'], [subscription(1)]);
    screen.getByRole('button', { name: 'Add an endpoint' }).focus();
    const order: (string | null)[] = [];
    for (let press = 0; press < 4; press++) {
      await user.tab();
      order.push(document.activeElement!.getAttribute('aria-label'));
    }
    expect(order).toEqual([`Edit ${isolate('Billing 1')}`, `Disable ${isolate('Billing 1')}`, `Open the delivery log of ${isolate('Billing 1')}`, `Delete ${isolate('Billing 1')}`]);
  });

  it('with every action hidden is a list to read: no button, no dialog, no empty column', async () => {
    await show(Object.keys(cases) as WebhookAction[]);
    expect(screen.queryAllByRole('button').map((button) => button.textContent)).toEqual(['Before']);
    expect(document.querySelector('dialog')).toBeNull();
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent?.trim())).toEqual(['Endpoint', 'Events', 'Status']);
    expect(within(rowOf('Billing 1')).getAllByRole('cell')).toHaveLength(2);
    expect((document.querySelector('.kit-table') as HTMLElement).style.getPropertyValue('--kit-table-columns')).toBe('minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1.4fr)');
    expect(screen.getAllByRole('heading').map((element) => element.textContent)).toEqual(['Webhooks']);
    expect(screen.getByRole('table', { name: 'Webhooks' })).toBeTruthy();
    expect(document.querySelector('.kit-webhooks > .kit-feedback [role="alert"]')).not.toBeNull();
    expect(document.querySelector('.kit-webhooks > .kit-feedback [role="status"]')).not.toBeNull();
  });

  it('has no column for "Verify" alone where no row can be verified', async () => {
    const others = (Object.keys(cases) as WebhookAction[]).filter((action) => action !== 'verify');
    await show(others, [subscription(1)]);
    expect(screen.getAllByRole('columnheader')).toHaveLength(3);
    cleanup();
    await show(others);
    expect(screen.getAllByRole('columnheader')).toHaveLength(4);
    expect(shown()).toEqual(['Before', `Verify ${isolate('Billing 3')}`]);
  });

  it('with the log hidden, says a test is queued without naming the log, opens nothing and keeps focus', async () => {
    const { user, calls, got } = await show(['deliveries'], [subscription(1)], () => ({ deliveryId: guid(250) }));
    const button = screen.getByRole('button', { name: `Send a test message to ${isolate('Billing 1')}` });
    await user.click(button);
    await waitFor(() => expect(statuses()).toContain('Test message queued.'));
    expect(calls).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(got.some((path) => path.includes('/deliveries'))).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it.each([
    ['ended without a result', { state: 'failed', endReason: 'expired' }, 1, 'Verification did not finish. Verify again.'],
    ['still waits after a minute', { state: 'pending', endReason: null }, 30, 'No answer yet. Reload the page later to see whether the endpoint was verified.'],
  ] as const)('with the log hidden, a verification that %s does not point to it', async (_, extra, rounds, text) => {
    await show(['deliveries'], [subscription(1, { state: 'unverified', verifiedAt: null })], () => ({ deliveryId: guid(260) }), { [challengePath]: { delivery: delivery(5, { id: guid(260), type: 'tasselli.webhook.challenge', ...extra }), attempts: [] } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(() => fireEvent.click(screen.getByRole('button', { name: `Verify ${isolate('Billing 1')}` })));
    for (let round = 0; round < rounds; round++) await settle(2000);
    await settle();
    expect(statuses()).toContain(text);
    expect(within(rowOf('Billing 1')).getByText(text)).toBeTruthy();
  });

  it('puts focus on the heading when a verification takes its button away and "Enable" and "Disable" are hidden', async () => {
    let verifiedAt: string | null = null;
    await show(['enable', 'disable'], [], () => ({ deliveryId: guid(260) }), {
      '/api/webhooks/subscriptions': () => ({ subscriptions: [subscription(1, { state: verifiedAt ? 'enabled' : 'unverified', verifiedAt })] }),
      [challengePath]: () => ((verifiedAt = '2026-12-02T08:00:00Z'), { delivery: delivery(5, { id: guid(260), state: 'delivered', endReason: null }), attempts: [] }),
    });
    const button = screen.getByRole('button', { name: `Verify ${isolate('Billing 1')}` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    button.focus();
    await act(() => fireEvent.click(button));
    await settle(2000);
    await settle();
    expect(statuses()).toContain('Endpoint verified.');
    expect(document.activeElement).toBe(heading());
  });

  it('with "Enable" hidden, says that a disabled endpoint stays so and puts focus on the heading', async () => {
    const { user } = await show(['enable'], [subscription(1)], () => subscription(1, { state: 'disabled', disabledReason: 'person', version: 4 }));
    await user.click(screen.getByRole('button', { name: `Disable ${isolate('Billing 1')}` }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('No events are sent to it any more, and it cannot be enabled again on this page. Messages waiting for it are not sent.')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(statuses()).toContain('Endpoint disabled.'));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it('with "Disable" hidden, puts focus on the heading after "Enable"', async () => {
    const { user } = await show(['disable'], [subscription(1, { state: 'disabled', disabledReason: 'person' })], () => subscription(1, { version: 4 }));
    await user.click(screen.getByRole('button', { name: `Enable ${isolate('Billing 1')}` }));
    await waitFor(() => expect(statuses()).toContain('Endpoint enabled.'));
    expect(document.activeElement).toBe(heading());
  });

  it.each([
    ['verify', 'Billing 3'],
    ['enable', 'Billing 2'],
  ] as const)('with "%s" hidden, does not ask for it before a recovery', async (action, name) => {
    const { user } = await show([action]);
    await user.click(screen.getByRole('button', { name: `Recover missed events for ${isolate(name)}` }));
    expect(within(screen.getByRole('dialog')).getByText('Events are recovered only for an active endpoint.')).toBeTruthy();
  });

  it('with "verify" hidden, still says why an endpoint receives nothing', async () => {
    await show(['verify']);
    expect(within(rowOf('Billing 3')).getByText('Receives no events until it is verified.')).toBeTruthy();
  });

  it('hides the actions inside a dialog and keeps the rest of it', async () => {
    const secrets = [{ id: guid(101), createdAt: '2026-12-01T08:00:00Z', expiresAt: null }, { id: guid(102), createdAt: '2026-12-02T08:00:00Z', expiresAt: null }];
    const { user, calls } = await show(['expireSecret', 'redeliver', 'recoverAcrossUrlChange'], [subscription(1, { secrets })], () => ({ inserted: 1, reset: 0, skipped: 0, hasMore: false }), { [logPath]: { items: [delivery(3)], nextAfter: null } });
    await user.click(screen.getByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    const edit = screen.getByRole('dialog', { name: 'Edit the endpoint' });
    expect(within(edit).getByRole('region', { name: 'Signing secrets' })).toBeTruthy();
    expect(within(edit).getByText('Secret 2')).toBeTruthy();
    expect(markup()).not.toContain('End now');
    await user.click(within(edit).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: `Open the delivery log of ${isolate('Billing 1')}` }));
    const log = screen.getByRole('dialog');
    expect(await within(log).findByRole('button', { name: /^Details of the delivery/ })).toBeTruthy();
    expect(markup()).not.toContain('Send again');
    await user.click(within(log).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await user.click(screen.getByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    const recover = screen.getByRole('dialog');
    expect(within(recover).queryByRole('checkbox')).toBeNull();
    await user.click(within(recover).getByRole('button', { name: 'Recover' }));
    await waitFor(() => expect(calls.map((call) => call.path)).toEqual([`/webhooks/subscriptions/${guid(1)}/recover`]));
  });

  it('keeps an open secret in the page when its actions are hidden meanwhile, and drops it when it closes', async () => {
    const { user, client, rerender } = await show(undefined, [subscription(1)], () => ({ secret: { id: guid(301), value: otherSecret } }));
    await user.click(screen.getByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'New secret' }));
    await screen.findByRole('dialog', { name: 'Your new signing secret' });
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: ['create', 'rotate'] } });
    const dialog = screen.getByRole('dialog', { name: 'Your new signing secret' });
    expect(within(dialog).getByText(otherSecret)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'I have copied it' }));
    await waitFor(() => expect(markup()).not.toMatch(/whsec_|signing secret</));
    expect(document.activeElement).toBe(heading());
  });

  it.each([
    ['the form', 'Edit', 'update', 'Cancel'],
    ['the log', 'Open the delivery log of', 'deliveries', 'Close'],
    ['the recovery', 'Recover missed events for', 'recover', 'Close'],
  ] as const)('keeps %s open when its action is hidden meanwhile, and goes to the heading when it closes', async (_, button, action, close) => {
    const { user, client, rerender } = await show(undefined, [subscription(1)], undefined, { [logPath]: { items: [], nextAfter: null } });
    await user.click(screen.getByRole('button', { name: `${button} ${isolate('Billing 1')}` }));
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: ['create', action] } });
    await user.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: close }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it.each([
    ['disable', 'Disable'],
    ['rotate', 'Create a new signing secret for'],
    ['remove', 'Delete'],
  ] as const)('moves focus to the heading when the open confirmation of "%s" goes with its button', async (action, button) => {
    const { user, calls, client, rerender } = await show(undefined, [subscription(1)]);
    await user.click(screen.getByRole('button', { name: `${button} ${isolate('Billing 1')}` }));
    expect(screen.getByRole('alertdialog').contains(document.activeElement)).toBe(true);
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: [action] } });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(calls).toEqual([]);
  });

  it('moves focus to the secrets of the edit dialog when the open confirmation of "End now" goes', async () => {
    const secrets = [{ id: guid(101), createdAt: '2026-12-01T08:00:00Z', expiresAt: null }, { id: guid(102), createdAt: '2026-12-02T08:00:00Z', expiresAt: null }];
    const { user, client, rerender } = await show(undefined, [subscription(1, { secrets })]);
    await user.click(screen.getByRole('button', { name: `Edit ${isolate('Billing 1')}` }));
    await user.click(screen.getByRole('button', { name: 'End Secret 1 now' }));
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: ['expireSecret'] } });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Signing secrets' })));
  });

  it.each([
    ['"Send again" of the log', 'Open the delivery log of', 'redeliver', () => screen.findByRole('button', { name: /^Send the delivery of/ })],
    ['the address change of the recovery', 'Recover missed events for', 'recoverAcrossUrlChange', () => screen.findByRole('checkbox', { name: /Include events that failed/ })],
  ] as const)('moves focus to the open dialog when %s is hidden', async (_, button, action, control) => {
    const { user, client, rerender } = await show(undefined, [subscription(1)], undefined, { [logPath]: { items: [delivery(1)], nextAfter: null } });
    await user.click(screen.getByRole('button', { name: `${button} ${isolate('Billing 1')}` }));
    const focused = await control();
    focused.focus();
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: [action] } });
    expect(focused.isConnected).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
  });

  it('does not send the address change that was ticked before it was hidden', async () => {
    const { user, client, calls, rerender } = await show(undefined, [subscription(1)], () => ({ inserted: 1, reset: 0, skipped: 0, hasMore: false }));
    await user.click(screen.getByRole('button', { name: `Recover missed events for ${isolate('Billing 1')}` }));
    await user.click(screen.getByRole('checkbox', { name: /Include events that failed/ }));
    await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: ['recoverAcrossUrlChange'] } });
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Recover' }));
    await waitFor(() => expect(calls.map((call) => call.path)).toEqual([`/webhooks/subscriptions/${guid(1)}/recover`]));
  });

  it('leaves focus alone when another action is hidden', async () => {
    const { client, rerender } = await show(undefined, [subscription(1)]);
    for (const name of ['Before', `Edit ${isolate('Billing 1')}`]) {
      screen.getByRole('button', { name }).focus();
      await rerender({ config: {}, webhooks: { client, formatInstant, hiddenActions: name === 'Before' ? ['test'] : ['rotate'] } });
      await act(() => {});
      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    }
  });

  it('has no column for an action that no row can take', async () => {
    const only = (action: WebhookAction) => (Object.keys(cases) as WebhookAction[]).filter((other) => other !== action);
    const active = [subscription(1)];
    const waiting = [subscription(1, { state: 'unverified', verifiedAt: null })];
    const off = [subscription(1, { state: 'disabled', disabledReason: 'person' })];
    const unknown = [subscription(1, { state: 'unknown' as WebhookSubscription['state'] })];
    for (const [action, without, having] of [['enable', active, off], ['disable', off, active], ['test', waiting, active], ['recover', unknown, active]] as const) {
      await show(only(action), without);
      expect(screen.getAllByRole('columnheader'), action).toHaveLength(3);
      cleanup();
      await show(only(action), having);
      expect(screen.getAllByRole('columnheader'), action).toHaveLength(4);
      expect(shown(), action).toHaveLength(2);
      cleanup();
    }
  });

  describe('the limit reached', () => {
    const advice = 'You have reached the limit. Remove an endpoint, or a secret, first.';
    const adding = async (hiddenActions: WebhookAction[], config: Record<string, unknown>) => {
      const italian = config.messages === kitMessagesIt;
      const { user } = mount([subscription(1)], () => refused('Webhooks.LimitReached', 409), {}, { hiddenActions }, config);
      await screen.findByRole('row', { name: /Billing 1/ });
      await user.click(screen.getByRole('button', { name: italian ? 'Aggiungi un endpoint' : 'Add an endpoint' }));
      const dialog = screen.getByRole('dialog');
      await user.type(within(dialog).getAllByRole('textbox')[0]!, 'https://hooks.example/in');
      await user.click(within(dialog).getAllByRole('checkbox')[0]!);
      await user.click(within(dialog).getByRole('button', { name: italian ? 'Aggiungi' : 'Add' }));
      return { dialog };
    };

    it.each([
      ['both hidden', 'You have reached the limit.', ['remove', 'expireSecret'], {}],
      ['no edit dialog to end a secret in', 'You have reached the limit.', ['remove', 'update'], {}],
      ['only "Delete" left', 'You have reached the limit.', ['expireSecret'], {}],
      ['only "End now" left', 'You have reached the limit.', ['remove'], {}],
      ['another action hidden', advice, ['test'], {}],
      ['the Italian catalog', 'Hai raggiunto il limite.', ['remove', 'expireSecret'], { messages: kitMessagesIt }],
      ['a text of the application', 'Ask us for more.', ['remove', 'expireSecret'], { messages: { 'kit.webhooks.error_limit': 'Ask us for more.' } }],
      ['an errorMessage of the application', 'Write to support.', ['remove', 'expireSecret'], { errorMessage: () => 'Write to support.' }],
    ] as [string, string, WebhookAction[], Record<string, unknown>][])('with %s, says "%s"', async (_, text, hiddenActions, config) => {
      const { dialog } = await adding(hiddenActions, config);
      expect(await within(dialog).findByText(text)).toBeTruthy();
    });

    it('gives no advice in a confirmation either', async () => {
      const { user } = await show(['remove', 'expireSecret'], [subscription(1)], () => refused('Webhooks.LimitReached', 409));
      await user.click(screen.getByRole('button', { name: `Create a new signing secret for ${isolate('Billing 1')}` }));
      const dialog = screen.getByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'New secret' }));
      expect(await within(dialog).findByText('You have reached the limit.')).toBeTruthy();
    });
  });
});

describe('WebhookSubscriptions: language', () => {
  it('speaks Italian with the Italian catalog', async () => {
    mount([subscription(1)], undefined, {}, {}, { messages: kitMessagesIt });
    expect(await screen.findByRole('heading', { name: 'Webhook' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Aggiungi un endpoint' })).toBeTruthy();
    expect(await screen.findByText('Attivo')).toBeTruthy();
    expect(screen.getByText('1 evento')).toBeTruthy();
  });
});

describe('WebhookSubscriptions: a change of scope', () => {
  const lists = (path: string) => ({ subscriptions: [path.includes('scope=b') ? subscription(2) : subscription(1)] });
  const reads = { '/api/webhooks/subscriptions?scope=a': () => lists(''), '/api/webhooks/subscriptions?scope=b': () => lists('scope=b'), '/api/webhooks/types': { types } };

  it('reads the new scope and lets no late answer of the old one into it', async () => {
    let created!: (value: unknown) => void;
    const fake = fakeClient(reads, () => new Promise((resolve) => (created = resolve)));
    const props = { client: fake.client, formatInstant, scope: 'a' };
    const view = render(WebhookHost, { props: { webhooks: props } });
    const user = userEvent.setup();
    await screen.findByRole('row', { name: /Billing 1/ });
    await user.click(screen.getByRole('button', { name: 'Add an endpoint' }));
    const form = screen.getByRole('dialog');
    await user.type(within(form).getByLabelText(/^Address/), 'https://hooks.example/new');
    await user.click(within(form).getByRole('checkbox', { name: /^Send every event/ }));
    await user.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));

    await view.rerender({ webhooks: { ...props, scope: 'b' } });
    await screen.findByRole('row', { name: /Billing 2/ });
    expect(screen.queryByRole('row', { name: /Billing 1/ })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    created({ subscription: subscription(3), secret: { id: guid(300), value: secretValue } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('row', { name: /Billing 3/ })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.textContent).not.toContain(secretValue);
  });

  it('does not send a write that was still waiting for a verification', async () => {
    let verified!: (value: boolean) => void;
    const stepUp = () => new Promise<boolean>((resolve) => (verified = resolve));
    const fake = fakeClient(reads, () => refused('Bff.StepUpRequired', 409));
    const props = { client: fake.client, formatInstant, scope: 'a' };
    const view = render(WebhookHost, { props: { config: { stepUp }, webhooks: props } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: `Delete ${isolate('Billing 1')}` }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    await view.rerender({ config: { stepUp }, webhooks: { ...props, scope: 'b' } });
    await screen.findByRole('row', { name: /Billing 2/ });
    verified(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls).toHaveLength(1);
  });
});
