import { createRawSnippet } from 'svelte';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConfirmEmailHost from '../test/ConfirmEmailHost.svelte';
import { anonymous, failure, fakeClient, type FakeClient } from '../../tasselli-ui-core/test/fixtures.js';
import { captureLinkToken, takeLinkToken } from './link.js';
import type { EmailConfirmationContext, EmailConfirmationProps } from './props.js';

const token = `${'s'.repeat(22)}.${'t'.repeat(43)}`;
const confirmed = { state: anonymous(), value: { next: '/welcome' } };
const alertText = () => screen.getAllByRole('alert').map((element) => element.textContent).join('');
const status = () => [...document.querySelectorAll('.kit-feedback__status')].map((element) => element.textContent).join('');
const button = () => screen.queryByRole('button', { name: 'Confirm email address' });

function mount(client: FakeClient, flow: EmailConfirmationProps = {}, extra: { token?: string } = {}) {
  render(ConfirmEmailHost, { props: { config: { client }, flow, token: extra.token } });
  return userEvent.setup();
}

function openLink(address: string) {
  history.replaceState(null, '', address);
}

afterEach(() => openLink('/'));

describe('EmailConfirmation', () => {
  it('takes the token from the fragment, removes it from the address and sends nothing until the person confirms', async () => {
    openLink(`/confirm-email?lang=en#token=${token}`);
    const client = fakeClient({ '/email-confirmation/complete': confirmed });
    mount(client);
    expect(screen.getByRole('heading').textContent).toBe('Confirm your email address');
    await waitFor(() => expect(screen.getByTestId('token').textContent).toBe(token));
    expect(location.hash).toBe('');
    expect(location.pathname + location.search).toBe('/confirm-email?lang=en');
    expect(client.calls).toEqual([]);
    expect(document.activeElement).toBe(document.body);
    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer');
  });

  it('confirms once on the button, forgets the token, announces it and moves focus to the heading', async () => {
    openLink(`/confirm-email#token=${token}`);
    const client = fakeClient({ '/email-confirmation/complete': confirmed });
    const onConfirmed = vi.fn();
    const user = mount(client, { onConfirmed });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
    expect(client.calls).toEqual([{ path: '/email-confirmation/complete', body: { token }, method: 'POST' }]);
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ next: '/welcome' });
    expect(screen.getByTestId('token').textContent).toBe('');
    expect(button()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading')));
  });

  it.each(['Authentication.InvalidProof', 'Bff.InvalidInput'])('reads a refused link (%s) the same way and offers no retry', async (code) => {
    const client = fakeClient({ '/email-confirmation/complete': () => Promise.reject(failure(code, { source: 'backend' })) });
    const user = mount(client, {}, { token });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(alertText()).toBe('This link does not work any more. It may be incomplete, expired or already used. Ask for a new email.'));
    expect(button()).toBeNull();
    expect(screen.getByTestId('token').textContent).toBe('');
  });

  it('keeps the link after a failure that is not a refusal, so the person can try again', async () => {
    const client = fakeClient({
      '/email-confirmation/complete': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Bff.NetworkFailure', { status: 0, traceId: 'c'.repeat(32) })) : confirmed),
    });
    const user = mount(client, {}, { token });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(alertText()).toBe('The server could not be reached. Check the connection and try again.'));
    expect(button()!.getAttribute('aria-describedby')).toBe(screen.getAllByRole('alert')[0]!.id);
    await user.click(button()!);
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
    expect(client.count('/email-confirmation/complete')).toBe(2);
  });

  it('says the link is missing when the address has no token, and offers no button', async () => {
    openLink('/confirm-email');
    const client = fakeClient();
    mount(client);
    await waitFor(() => expect(alertText()).toBe('This page needs the link from your email. Open the link from the email again, or ask for a new one.'));
    expect(button()).toBeNull();
    expect(client.calls).toEqual([]);
  });

  it('ignores a second press while the first is running', async () => {
    let release!: () => void;
    const client = fakeClient({ '/email-confirmation/complete': () => new Promise((done) => (release = () => done(confirmed))) });
    const user = mount(client, {}, { token });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(button()!.getAttribute('aria-disabled')).toBe('true'));
    await user.click(button()!);
    release();
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
    expect(client.count('/email-confirmation/complete')).toBe(1);
  });

  it('calls the operation and the fragment parameter the product names, and gives the snippets the outcome', async () => {
    openLink('/verify#code=abc');
    const client = fakeClient({ '/account/verify': confirmed });
    const seen: string[] = [];
    const footer = createRawSnippet<[EmailConfirmationContext]>((context) => ({
      render: () => '<p data-testid="footer"></p>',
      setup: () => void seen.push(context().outcome),
    }));
    const user = mount(client, { operation: '/account/verify', tokenParameter: 'code', headingLevel: 2, footer });
    expect(screen.getByRole('heading').tagName).toBe('H2');
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
    expect(client.calls[0]).toEqual({ path: '/account/verify', body: { token: 'abc' }, method: 'POST' });
    expect(seen[0]).toBe('ready');
  });
});

describe('EmailConfirmation: strict token and unknown outcome', () => {
  it('reads a token the product check refuses as an invalid link and sends nothing', async () => {
    openLink('/confirm-email#token=short');
    const client = fakeClient();
    mount(client, { validateToken: (value) => /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(value) });
    await waitFor(() => expect(alertText()).toContain('This link does not work any more.'));
    expect(button()).toBeNull();
    expect(client.calls).toEqual([]);
    expect(location.hash).toBe('');
  });

  it('stops after an outcome the BFF cannot know, and does not send the link again', async () => {
    const client = fakeClient({ '/email-confirmation/complete': () => Promise.reject(failure('Bff.OutcomeUnknown', { status: 409 })) });
    const user = mount(client, {}, { token });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(alertText()).toBe('We could not tell whether your address was confirmed. Try signing in; if that does not work, ask for a new email.'));
    expect(button()).toBeNull();
    expect(screen.getByTestId('token').textContent).toBe('');
    expect(client.count('/email-confirmation/complete')).toBe(1);
  });

  it('keeps the link after a conflict, which means "send again"', async () => {
    const client = fakeClient({
      '/email-confirmation/complete': (_body, attempt) => (attempt === 1 ? Promise.reject(failure('Authentication.Conflict', { status: 409, source: 'backend' })) : confirmed),
    });
    const user = mount(client, {}, { token });
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    await user.click(button()!);
    await waitFor(() => expect(alertText()).not.toBe(''));
    await user.click(button()!);
    await waitFor(() => expect(status()).toBe('Your email address is confirmed.'));
  });
});

describe('captureLinkToken', () => {
  it('takes the token at boot on the listed paths only, before anything else reads the address, and hands it over once', async () => {
    openLink(`/elsewhere#token=${token}`);
    captureLinkToken({ paths: ['/confirm-email'] });
    expect(location.hash, 'another page keeps its fragment').toBe(`#token=${token}`);
    openLink(`/confirm-email?lang=en#token=${token}`);
    captureLinkToken({ paths: ['/confirm-email'] });
    expect(location.href.endsWith('/confirm-email?lang=en')).toBe(true);
    const client = fakeClient({ '/email-confirmation/complete': confirmed });
    const user = mount(client);
    await waitFor(() => expect(button()?.getAttribute('aria-disabled')).toBe('false'));
    expect(takeLinkToken(), 'handed over once').toBe('');
    await user.click(button()!);
    await waitFor(() => expect(client.calls[0]?.body).toEqual({ token }));
  });

  it.each([
    ['a base path', '/app/confirm-email', ['/app/confirm-email']],
    ['a trailing slash in the address', '/confirm-email/', ['/confirm-email']],
    ['a trailing slash in the list', '/confirm-email', ['/confirm-email/']],
    ['a locale prefix tested by a function', '/de/confirm-email/', [(path: string) => /^\/[a-z]{2}\/confirm-email\/?$/.test(path)]],
  ] as const)('takes the token with %s', (_label, address, paths) => {
    openLink(`${address}?x=1#token=${token}`);
    captureLinkToken({ paths });
    expect(location.hash).toBe('');
    expect(location.pathname + location.search).toBe(`${address}?x=1`);
    expect(takeLinkToken()).toBe(token);
  });

  it('leaves the fragment of a page the list does not name', () => {
    for (const [address, paths] of [['/app/confirm-email', ['/confirm-email']], ['/confirm-email-other', ['/confirm-email']], ['/', ['/confirm-email']]] as const) {
      openLink(`${address}#token=${token}`);
      captureLinkToken({ paths });
      expect(location.hash, address).toBe(`#token=${token}`);
    }
    expect(takeLinkToken()).toBe(token);
  });

  it('is not handed to a page on another path', () => {
    openLink(`/confirm-email#token=${token}`);
    captureLinkToken({ paths: ['/confirm-email'] });
    openLink('/other');
    expect(takeLinkToken()).toBe('');
  });
});

describe('takeLinkToken', () => {
  it('reads the named parameter of the fragment and removes the fragment only when it held one', () => {
    openLink('/a?b=1#other=x');
    expect(takeLinkToken()).toBe('');
    expect(location.hash).toBe('#other=x');
    openLink(`/a?b=1#token=${token}&x=1`);
    expect(takeLinkToken()).toBe(token);
    expect(location.href.endsWith('/a?b=1')).toBe(true);
    openLink(`/a?token=${token}`);
    expect(takeLinkToken(), 'a token in the query is never read: it already reached the server logs').toBe('');
  });
});
