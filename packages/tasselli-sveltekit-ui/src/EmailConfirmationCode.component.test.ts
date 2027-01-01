import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmailCodeHost from '../test/EmailCodeHost.svelte';
import { authenticated, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import type { EmailCodeFormat, EmailConfirmationCodeProps } from './props.js';

const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const requested = (format: EmailCodeFormat = 'numeric', resendIn = 0) => ({ state: authenticated(), value: { mode: 'code', codeFormat: format, expiresAt: later(600), resendAt: later(resendIn) } });
const confirmed = { state: authenticated(), value: { confirmed: true, address: 'person@example.test' } };
const alertText = () => screen.getAllByRole('alert').map((element) => element.textContent).join('');
const status = () => [...document.querySelectorAll('.kit-feedback__status')].map((element) => element.textContent).join('');
const codeInput = () => screen.queryByLabelText('Confirmation code') as HTMLInputElement | null;
const fieldError = () => document.querySelector('.kit-field__error')?.textContent ?? '';

function mount(client: FakeClient, flow: EmailConfirmationCodeProps = {}) {
  render(EmailCodeHost, { props: { config: { client }, flow } });
  return userEvent.setup();
}

afterEach(() => vi.useRealTimers());

describe('EmailCodeInput', () => {
  it('is one input that a browser can fill from the mail, with the keyboard of its format', () => {
    for (const [format, inputmode, autocapitalize] of [['numeric', 'numeric', 'off'], ['alphanumeric', 'text', 'characters']] as const) {
      const { unmount } = render(EmailCodeHost, { props: { input: format } });
      const inputs = document.querySelectorAll('input');
      expect(inputs).toHaveLength(1);
      const input = screen.getByLabelText('Code');
      expect(input.getAttribute('autocomplete')).toBe('one-time-code');
      expect(input.getAttribute('inputmode')).toBe(inputmode);
      expect(input.getAttribute('autocapitalize')).toBe(autocapitalize);
      expect(input.getAttribute('spellcheck')).toBe('false');
      expect(input.getAttribute('maxlength')).toBe('7');
      expect(input.getAttribute('name')).toBe('code');
      unmount();
    }
  });

  it('shows what is typed as two groups of three and keeps only the characters of its format', async () => {
    render(EmailCodeHost, { props: { input: 'numeric' } });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Code'), '12a3456');
    expect(screen.getByTestId('value').textContent).toBe('123 456');
    expect(screen.getByTestId('code').textContent).toBe('123456');
  });

  it('takes a pasted code without its spaces and hyphens, upper-cased', async () => {
    render(EmailCodeHost, { props: { input: 'alphanumeric' } });
    const input = screen.getByLabelText('Code') as HTMLInputElement;
    input.focus();
    await fireEvent.paste(input, { clipboardData: { getData: () => ' ab-c 1_2.3 ' } });
    expect(input.value).toBe('ABC 123');
    expect(screen.getByTestId('code').textContent).toBe('ABC123');
  });
});

describe('EmailConfirmationCode', () => {
  it('asks for a code, then takes it in one input of the format and confirms once', async () => {
    const client = fakeClient({ '/email-confirmation/request': requested('alphanumeric'), '/email-confirmation/code': confirmed });
    const onConfirmed = vi.fn();
    const user = mount(client, { onConfirmed });
    expect(screen.getByRole('heading').textContent).toBe('Confirm your email address');
    expect(codeInput()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    await waitFor(() => expect(codeInput()).not.toBeNull());
    expect(codeInput()!.getAttribute('inputmode')).toBe('text');
    await waitFor(() => expect(document.activeElement).toBe(codeInput()));
    expect(document.body.textContent).not.toMatch(/sent|we emailed/i);
    await user.type(codeInput()!, 'ab3x9z');
    expect(codeInput()!.value).toBe('AB3 X9Z');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
    expect(client.calls.map((call) => [call.path, call.body])).toEqual([
      ['/email-confirmation/request', {}],
      ['/email-confirmation/code', { code: 'AB3X9Z' }],
    ]);
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ confirmed: true, address: 'person@example.test' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading')));
  });

  it('checks the code before sending it, and keeps the input after a wrong code', async () => {
    const client = fakeClient({
      '/email-confirmation/request': requested('numeric'),
      '/email-confirmation/code': () => Promise.reject(failure('Authentication.EmailConfirmationWrongCode', { source: 'backend' })),
    });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    await waitFor(() => expect(codeInput()).not.toBeNull());
    await user.type(codeInput()!, '12345');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(fieldError()).toBe('Enter the 6 digits of the code.');
    expect(codeInput()!.getAttribute('aria-invalid')).toBe('true');
    expect(client.count('/email-confirmation/code')).toBe(0);
    await user.type(codeInput()!, '6');
    expect(fieldError()).toBe('');
    expect(codeInput()!.getAttribute('aria-invalid')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(fieldError()).toBe('That code is not right. Check it and try again.'));
    expect(codeInput()).not.toBeNull();
    expect(client.calls.at(-1)!.body).toEqual({ code: '123456' });
    await user.type(codeInput()!, '{Backspace}');
    expect(fieldError()).toBe('');
    expect(codeInput()!.getAttribute('aria-invalid')).toBeNull();
  });

  it.each([
    ['Authentication.EmailConfirmationExhausted', 'Too many wrong codes. Ask for a new code.'],
    ['Authentication.EmailConfirmationExpired', 'This code does not work any more. Ask for a new code.'],
    ['Authentication.InvalidProof', 'This code does not work any more. Ask for a new code.'],
    ['Bff.ChallengeExpired', 'This code does not work any more. Ask for a new code.'],
  ])('after %s the code step ends and a new code can be asked for', async (code, message) => {
    const client = fakeClient({ '/email-confirmation/request': requested(), '/email-confirmation/resend': requested(), '/email-confirmation/code': () => Promise.reject(failure(code, { source: 'backend' })) });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    await waitFor(() => expect(codeInput()).not.toBeNull());
    await user.type(codeInput()!, '123456');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(alertText()).toBe(message));
    expect(codeInput()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send a new code' }));
    await waitFor(() => expect(codeInput()).not.toBeNull());
    expect(client.calls.at(-1)!.path).toBe('/email-confirmation/resend');
  });

  it('waits for the cooldown of the answer before a resend, and a 429 restarts it', async () => {
    const client = fakeClient({
      '/email-confirmation/request': requested('numeric', 3),
      '/email-confirmation/resend': () => Promise.reject(failure('Bff.ResendTooSoon', { status: 429, retryAfterSeconds: 2 })),
    });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    const resend = await screen.findByRole('button', { name: /^Send a new code \(\d s\)$/ });
    expect(resend.getAttribute('aria-disabled')).toBe('true');
    await user.click(resend);
    expect(client.count('/email-confirmation/resend')).toBe(0);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send a new code' }).getAttribute('aria-disabled')).toBe('false'), { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: 'Send a new code' }));
    await waitFor(() => expect(alertText()).toBe('Wait a moment before asking for a new code.'));
    expect(screen.getByRole('button', { name: /^Send a new code \(\d s\)$/ }).getAttribute('aria-disabled')).toBe('true');
  });

  it('waits to the exact end of a long wait, not for the seconds, which stop at 300, and names it in minutes', async () => {
    const limited = () => ({ status: 429, retryAfterSeconds: 300, retryAt: Date.now() + 900_000 });
    const client = fakeClient({ '/email-confirmation/resend': () => Promise.reject(failure('Authentication.AttemptsExceeded', limited())) });
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: requested().value as never };
    const user = mount(client, { page });
    await user.click(screen.getByRole('button', { name: 'Send a new code' }));
    const shown = async () => {
      expect((await screen.findByRole('button', { name: 'Send a new code (in 15 minutes)' })).getAttribute('aria-disabled')).toBe('true');
      expect(alertText()).toBe('You can ask for a new code in 15 minutes.');
    };
    await shown();
    cleanup();
    // The answer of a form action, after a post without JavaScript.
    mount(fakeClient(), { page, form: { step: 'request', error: { code: 'Authentication.AttemptsExceeded', ...limited() } } });
    await shown();
  });

  it('takes the wait out of the message when it is over', async () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: requested().value as never };
    vi.useFakeTimers();
    mount(fakeClient(), { page, form: { step: 'request', error: { code: 'Authentication.AttemptsExceeded', status: 429, retryAfterSeconds: 120 } } });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(alertText()).toBe('You can ask for a new code in 2 minutes.');
    await vi.advanceTimersByTimeAsync(21_000);
    expect(alertText()).toBe('');
    expect(screen.getByRole('button', { name: 'Send a new code' }).getAttribute('aria-disabled')).toBe('false');
  });

  it('does not stretch a short wait on a device with a wrong clock', async () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: requested().value as never };
    mount(fakeClient(), { page, form: { step: 'request', error: { code: 'Bff.ResendTooSoon', status: 429, retryAfterSeconds: 20, retryAt: Date.now() + 3_620_000 } } });
    expect(await screen.findByRole('button', { name: /^Send a new code \((20|19) s\)$/ })).toBeTruthy();
    expect(alertText()).toBe('Wait a moment before asking for a new code.');
  });

  it('reads an already used confirmation as confirmed, and a lost answer as unknown', async () => {
    for (const [code, expected] of [['Authentication.EmailConfirmationUsed', 'confirmed'], ['Bff.OutcomeUnknown', 'unknown']] as const) {
      const client = fakeClient({ '/email-confirmation/request': requested(), '/email-confirmation/code': () => Promise.reject(failure(code, { status: 409 })) });
      const user = mount(client);
      await user.click(screen.getByRole('button', { name: 'Email me a code' }));
      await waitFor(() => expect(codeInput()).not.toBeNull());
      await user.type(codeInput()!, '123456');
      await user.click(screen.getByRole('button', { name: 'Confirm' }));
      if (expected === 'confirmed') await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
      else await waitFor(() => expect(alertText()).toBe('We could not tell whether your address was confirmed. Reload the page to see where things stand.'));
      expect(codeInput()).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('starts at the code step the server holds, and in link mode asks to open the link', async () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: requested('alphanumeric').value as never };
    mount(fakeClient(), { page });
    expect(codeInput()!.getAttribute('autocapitalize')).toBe('characters');
    document.body.innerHTML = '';
    const client = fakeClient({ '/email-confirmation/request': { state: authenticated(), value: { mode: 'link', expiresAt: later(86_400), resendAt: later(0) } } });
    const user = mount(client);
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    await waitFor(() => expect(document.body.textContent).toContain('Open the link in the email to confirm your address.'));
    expect(codeInput()).toBeNull();
    expect(screen.getByRole('button', { name: 'Send a new email' })).not.toBeNull();
  });

  it('shows the answer of a form action after a post without JavaScript', () => {
    const page = { csrf: 'c'.repeat(43), requestIds: { request: 'r'.repeat(43), code: 'q'.repeat(43) }, confirmation: requested().value as never };
    mount(fakeClient(), { page, form: { step: 'code', error: { code: 'Authentication.EmailConfirmationWrongCode', status: 400 } } });
    expect(fieldError()).toBe('That code is not right. Check it and try again.');
    document.body.innerHTML = '';
    mount(fakeClient(), { page: { ...page, confirmation: null }, form: { step: 'code', value: { confirmed: true } } });
    expect(status()).toBe('Your email address is confirmed.');
  });
});
