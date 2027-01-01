// @vitest-environment node
// Server rendering: every component renders on the server with no window or document, so a module-level browser access
// would throw here. The output carries the labels, the roles and the state a first paint needs.
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Button from './Button.svelte';
import ChangePassword from './ChangePassword.svelte';
import ConfirmDialog from './ConfirmDialog.svelte';
import CopyValue from './CopyValue.svelte';
import DataTable from './DataTable.svelte';
import AccessibilityPanel from './AccessibilityPanel.svelte';
import AuthFlow from './AuthFlow.svelte';
import Dialog from './Dialog.svelte';
import EmailConfirmation from './EmailConfirmation.svelte';
import EmailConfirmationCode from './EmailConfirmationCode.svelte';
import Field from './Field.svelte';
import LinkPassword from './LinkPassword.svelte';
import NotificationBell from './NotificationBell.svelte';
import NotificationInbox from './NotificationInbox.svelte';
import NotificationPreferences from './NotificationPreferences.svelte';
import Notice from './Notice.svelte';
import SecurityPanel from './SecurityPanel.svelte';
import Select from './Select.svelte';
import SessionEndNotice from './SessionEndNotice.svelte';
import StepUpDialog from './StepUpDialog.svelte';
import Toast from './Toast.svelte';
import UiProvider from './UiProvider.svelte';
import WebhookSubscriptions from './WebhookSubscriptions.svelte';
import WorkflowActions from './WorkflowActions.svelte';
import WorkflowEditor from './WorkflowEditor.svelte';
import { createNotificationFeed } from './notifications.js';
import { createToaster } from './toast.js';

const text = (value: string) => createRawSnippet(() => ({ render: () => `<p>${value}</p>` }));

describe('server rendering', () => {
  it('has no browser globals in the test environment', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
  });

  it('renders a closed Dialog without the open attribute, labelled', () => {
    const { body } = render(Dialog, { props: { title: 'Rename', description: 'Pick a name.', open: true, children: text('Body') } });
    expect(body).toContain('<dialog');
    expect(body).not.toMatch(/<dialog[^>]*\sopen/);
    expect(body).toContain('aria-labelledby');
    expect(body).toContain('Rename');
    expect(body).toContain('aria-label="Close"');
  });

  it('renders of SessionEndNotice only its empty live regions, and reads nothing', () => {
    const state = vi.fn();
    const known = { status: 'authenticated', csrf: 'c', identity: { userId: 'u', session: { id: 's', assurance: 'primary', endsAt: '2020-01-01T00:00:00Z' }, serverTime: '2020-01-01T00:00:00Z' } } as never;
    const { body } = render(SessionEndNotice, { props: { client: { state }, state: known, signInHref: '/sign-in' } });
    expect(body.replace(/<[^>]*>/g, '').trim()).toBe('');
    expect(body).toContain('role="status"');
    expect(body).toContain('role="alert"');
    expect(state).not.toHaveBeenCalled();
  });

  it('renders ConfirmDialog with its trigger and the shift hint', () => {
    const { body } = render(ConfirmDialog, { props: { title: 'Delete?', label: 'Delete', action: () => {}, shiftSkip: true } });
    expect(body).toContain('Delete');
    expect(body).toContain('Hold Shift to skip this confirmation.');
    expect(body).toContain('aria-haspopup="dialog"');
  });

  it('renders ConfirmDialog without the hint by default', () => {
    const { body } = render(ConfirmDialog, { props: { title: 'Delete?', label: 'Delete', action: () => {} } });
    expect(body).not.toContain('Hold Shift');
  });

  it('renders Button as a button that submits nothing', () => {
    const children = createRawSnippet(() => ({ render: () => '<span>Save</span>' }));
    expect(render(Button, { props: { children } }).body).toMatch(/<button type="button"[^>]*>.*Save/s);
  });

  it('renders Field, Select, DataTable and Notice with their roles and labels', () => {
    expect(render(Field, { props: { label: 'Email', name: 'email', error: 'Invalid.' } }).body).toMatch(/<label[^>]*for="[^"]+"[^>]*>Email/);
    expect(render(Select, { props: { label: 'Letter', options: [{ value: 'a', label: 'Alpha' }], value: 'a' } }).body).toContain('<option');
    const cell = createRawSnippet<[{ id: string }, { id: string }]>(() => ({ render: () => '<span>x</span>' }));
    const table = render(DataTable<{ id: string }>, { props: { columns: [{ id: 'a', header: 'A' }], rows: [{ id: '1' }], key: (row: { id: string }) => row.id, cell, label: 'T' } }).body;
    expect(table).toContain('role="table"');
    expect(table).toContain('role="columnheader"');
    expect(render(Notice, { props: { kind: 'error', text: 'Failed' } }).body).toContain('role="alert"');
  });

  it('writes a style attribute for a DataTable only when it has a template', () => {
    const cell = createRawSnippet<[{ id: string }, { id: string }]>(() => ({ render: () => '<span>x</span>' }));
    const table = { columns: [{ id: 'a', header: 'A' }, { id: 'b', header: 'B' }], rows: [{ id: '1' }], key: (row: { id: string }) => row.id, cell, label: 'T' };
    expect(render(DataTable<{ id: string }>, { props: table }).body).not.toMatch(/\sstyle=/);
    expect(render(DataTable<{ id: string }>, { props: { ...table, template: '2fr 1fr' } }).body).toContain('style="--kit-table-columns: 2fr 1fr; --kit-table-flow: row;"');
  });

  it('renders CopyValue with its value, named buttons and an empty status region', () => {
    const { body } = render(CopyValue, { props: { name: 'the key', value: 'JBSW', download: { filename: 'key.txt', content: () => 'JBSW' } } });
    expect(body).toMatch(/<code[^>]*>JBSW<\/code>/);
    expect(body).toContain('aria-label="Copy the key"');
    expect(body).toContain('aria-label="Download .txt with the key"');
    expect(body).toMatch(/<span[^>]*role="status"[^>]*><\/span>/);
  });

  it('renders the Toast live regions empty, whatever the toaster holds', () => {
    const toaster = createToaster();
    const { body } = render(Toast, { props: { toaster } });
    expect(body).toContain('aria-live="polite"');
    expect(body).toContain('aria-live="assertive"');
    expect(body).not.toContain('kit-toast__text');
  });

  it('renders StepUpDialog closed, with its live regions and no client call', () => {
    const { body } = render(StepUpDialog, { props: { client: { state: () => Promise.reject(new Error('no call on the server')) } as never } });
    expect(body).toContain('Verify your identity');
    expect(body).toMatch(/<dialog[^>]*aria-labelledby/);
    expect(body).toContain('role="alert"');
    expect(body).toContain('role="status"');
    expect(body).not.toMatch(/<dialog[^>]*\sopen/);
  });

  it('never calls onBusyChange on the server', () => {
    const onBusyChange = vi.fn();
    render(AuthFlow, { props: { initialState: { status: 'anonymous', csrf: 'c' }, mode: 'oidc-return', onBusyChange } });
    expect(onBusyChange).not.toHaveBeenCalled();
  });

  it('renders AuthFlow for the server: the screen of the given state, no passkey button, no second step clock', () => {
    const login = render(AuthFlow, { props: { initialState: { status: 'anonymous', csrf: 'c' }, providers: ['google'] } }).body;
    expect(login).toContain('<h1');
    expect(login).toContain('Sign in');
    expect(login).toMatch(/<label[^>]*for="[^"]+"[^>]*>Username or email/);
    expect(login).toContain('Continue with google');
    expect(login).not.toContain('Sign in with a passkey');
    expect(login).toContain('role="alert"');
    const second = render(AuthFlow, { props: { initialState: { status: 'second-factor-required', csrf: 'c', methods: ['totp', 'recovery'], expiresAt: Date.now() + 60_000 } } }).body;
    expect(second).toContain('Confirm it is you');
    expect(second).toContain('Authenticator code');
    expect(second).not.toContain('Valid until');
    expect(render(AuthFlow, { props: { initialState: { status: 'unavailable', csrf: 'c', error: { code: 'x', status: 503 } } } }).body).toContain('Sign-in is not available right now.');
  });

  it('never lets the browser submit a sign-in before hydration: every form is a POST with a disabled submit', () => {
    const states = [
      { status: 'anonymous', csrf: 'c' },
      { status: 'second-factor-required', csrf: 'c', methods: ['totp', 'recovery'], expiresAt: Date.now() + 60_000 },
    ] as const;
    const pages = [
      ...states.map((initialState) => render(AuthFlow, { props: { initialState: initialState as never } }).body),
      ...(['email-link', 'email-link-complete', 'reset-request', 'reset-complete'] as const).map((mode) => render(AuthFlow, { props: { initialState: states[0], mode } }).body),
    ];
    for (const body of pages) {
      expect(body).toContain('<form');
      expect(body.match(/<form[^>]*>/g)?.filter((form) => !form.includes('method="POST"'))).toEqual([]);
      expect(body.match(/<button[^>]*type="submit"[^>]*>/g)?.filter((button) => !/\sdisabled/.test(button))).toEqual([]);
    }
  });

  it('gives every form of the package a method, since a form without one puts its fields in the address', () => {
    const forms = Object.entries(import.meta.glob<string>('./*.svelte', { query: '?raw', import: 'default', eager: true })).flatMap(([file, source]) =>
      [...source.matchAll(/<form\b[^>]*>/g)].map(([form]) => ({ file, form })),
    );
    expect(forms.length).toBeGreaterThan(10);
    expect(forms.filter(({ form }) => !form.includes('method="POST"'))).toEqual([]);
  });

  it('renders EmailConfirmation for the server: no button until the page reads its link, a message without JavaScript, no referrer', () => {
    const { body, head } = render(EmailConfirmation, { props: { token: 'x'.repeat(66) } });
    expect(body).toContain('Confirm your email address');
    expect(body).not.toContain('<button');
    expect(body).toContain('<noscript><p class="kit-confirm-email__text');
    expect(body).toContain('This page needs JavaScript to confirm your address.');
    expect(body).not.toContain('x'.repeat(66));
    expect(body).toContain('role="alert"');
    expect(head).toContain('<meta name="referrer" content="no-referrer"');
  });

  it('renders ChangePassword for the server: its heading, and no form that would send a password before the page starts', () => {
    const { body } = render(ChangePassword, { props: {} });
    expect(body).toContain('Change your password');
    expect(body).not.toContain('<form');
    expect(body).toContain('role="alert"');
  });

  it('renders LinkPassword for the server: no form until the page reads its link, a message without JavaScript, no referrer', () => {
    const { body, head } = render(LinkPassword, { props: { token: 'x'.repeat(66) } });
    expect(body).toContain('Choose a new password');
    expect(body).not.toContain('<input');
    expect(body).not.toContain('<button');
    expect(body).toContain('This page needs JavaScript to set your password.');
    expect(body).not.toContain('x'.repeat(66));
    expect(head).toContain('<meta name="referrer" content="no-referrer"');
  });

  it('renders SecurityPanel for the server: the summary of the given state, no list read, no secret', () => {
    const identity = { factors: { password: true, totp: true, passkeys: 2, recoveryCodes: false }, mfa: { required: false, setupRequired: false, allowedFactors: ['totp', 'passkey'] } };
    const { body } = render(SecurityPanel, { props: { initialState: { status: 'authenticated', csrf: 'c', identity: identity as never } } });
    expect(body).toContain('Sign-in methods');
    expect(body).toContain('2 registered');
    expect(body).toContain('Loading your methods');
    expect(body).not.toContain('Add a passkey');
    expect(body).toContain('role="alert"');
    expect(body.match(/Recovery codes/g)).toHaveLength(2);
    expect(render(SecurityPanel, { props: { recoveryCodes: false, initialState: { status: 'authenticated', csrf: 'c', identity: identity as never } } }).body).not.toContain('ecovery');
  });

  it('renders WebhookSubscriptions for the server without the hidden actions, their dialogs included', () => {
    const { body } = render(WebhookSubscriptions, { props: {} });
    expect(body).toContain('Add an endpoint');
    expect(body.match(/<dialog/g)).toHaveLength(4);
    const less = render(WebhookSubscriptions, { props: { hiddenActions: ['create', 'update', 'rotate', 'deliveries', 'recover'] } }).body;
    expect(less).toContain('Webhooks');
    expect(less).not.toMatch(/<dialog|Add an endpoint/);
  });

  it('renders WorkflowEditor for the server without a workflow, and WorkflowActions with its view', () => {
    const editor = render(WorkflowEditor, { props: {} }).body;
    expect(editor).toContain('Workflows');
    expect(editor).toContain('Loading');
    const state = { key: 'new', label: 'New', category: 0, marks: [], retired: false };
    const { body } = render(WorkflowActions, { props: { view: { state, transitions: [{ key: 'close', label: 'Close', to: state, allowed: false, message: 'Not yet.' }] }, onMove: () => undefined } });
    expect(body).toMatch(/<button[^>]*aria-disabled="true"/);
    expect(body).toContain('Not yet.');
  });

  it('renders AccessibilityPanel for the server with the preferences the server rendered', () => {
    const { body } = render(AccessibilityPanel, { props: { initial: { textScale: 150, motion: 'reduced' } } });
    expect(body).toContain('Larger text');
    expect(body).toMatch(/<input[^>]*type="radio"[^>]*value="150"[^>]*checked/);
    expect(body).toContain('role="switch"');
    expect(body).toContain('role="status"');
    expect(body).not.toContain('Copy to this device');
  });

  it('renders under a provider with the product copy', () => {
    const { body } = render(UiProvider, { props: { messages: { 'kit.dialog.close': 'Chiudi' }, children: createRawSnippet(() => ({ render: () => '<i></i>' })) } });
    expect(body).toContain('<i></i>');
  });

  it('renders EmailConfirmationCode as forms that post without JavaScript, with the token and request ids of the page', () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: { mode: 'code' as const, codeFormat: 'numeric' as const, expiresAt: '2030-01-01T00:00:00Z', resendAt: '2030-01-01T00:00:00Z' } };
    const { body } = render(EmailConfirmationCode, { props: { page } });
    expect(body).toMatch(/<form[^>]*method="POST"[^>]*action="\?\/code"/);
    expect(body).toMatch(/<form[^>]*method="POST"[^>]*action="\?\/request"/);
    expect(body).toContain(`name="csrf" value="${page.csrf}"`);
    expect(body).toContain(`name="requestId" value="${page.requestIds.code}"`);
    expect(body).toContain(`name="requestId" value="${page.requestIds.request}"`);
    expect(body).toMatch(/<input[^>]*name="code"[^>]*autocomplete="one-time-code"[^>]*inputmode="numeric"/);
    expect(body).toMatch(/<button[^>]*type="submit"/);
    const start = render(EmailConfirmationCode, { props: { page: { ...page, confirmation: null } } }).body;
    expect(start).not.toContain('name="code"');
    expect(start).toContain('Email me a code');
  });

  it('renders the code input for a post without JavaScript: up to 32 characters, and the failure of the last post focused', () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: { mode: 'code' as const, codeFormat: 'numeric' as const, expiresAt: '2030-01-01T00:00:00Z', resendAt: '2030-01-01T00:00:00Z' } };
    const fresh = render(EmailConfirmationCode, { props: { page } }).body;
    expect(fresh).toMatch(/<input[^>]*name="code"[^>]*maxlength="32"/);
    expect(fresh).not.toContain('autofocus');
    const wrong = render(EmailConfirmationCode, { props: { page, form: { step: 'code', error: { code: 'Authentication.EmailConfirmationWrongCode', status: 400 } } } }).body;
    expect(wrong).toMatch(/<input[^>]*name="code"[^>]*autofocus/);
    expect(wrong).toContain('That code is not right. Check it and try again.');
    const spent = render(EmailConfirmationCode, { props: { page, form: { step: 'code', error: { code: 'Authentication.EmailConfirmationExpired', status: 400 } } } }).body;
    expect(spent).toMatch(/<h2[^>]*tabindex="-1"[^>]*autofocus/);
    expect(spent).not.toContain('name="code"');
  });

  it('renders the notification bell, inbox and settings on the server without reading anything', () => {
    const reads: string[] = [];
    const client = { get: async <T>(path: string) => (reads.push(path), undefined as T), operation: async () => undefined };
    const feed = createNotificationFeed(client);
    const bell = render(NotificationBell, { props: { feed } }).body;
    expect(bell).toContain('aria-label="Notifications"');
    expect(bell).toContain('aria-expanded="false"');
    expect(bell).toContain('role="status"');
    const inbox = render(NotificationInbox, { props: { feed } }).body;
    expect(inbox).toContain('Notifications');
    expect(inbox).toContain('role="alert"');
    const settings = render(NotificationPreferences, { props: { client } }).body;
    expect(settings).toContain('Loading the settings');
    expect(reads).toEqual([]);
  });
});
