import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import SessionEndHost from '../test/SessionEndHost.svelte';
import type { CeremonyAuthState } from './ceremony.js';
import { kitMessagesIt } from './messages-it.js';

const minute = 60_000;
const signedIn = (minutes: number, id = 's1', userId = 'u1') => {
  const now = Date.now();
  return { status: 'authenticated', csrf: 'c', binding: id, identity: { userId, session: { id, assurance: 'primary', endsAt: new Date(now + minutes * minute).toISOString().replace('Z', '0001+00:00') }, serverTime: new Date(now).toISOString().replace('Z', '4321+00:00') } } as unknown as CeremonyAuthState;
};
const client = (state: () => CeremonyAuthState) => ({ state: vi.fn(async () => state()) });
const notice = () => screen.queryByRole('region', { name: 'End of the session' });

describe('SessionEndNotice', () => {
  it('shows nothing before the first threshold, and the hours and minutes left after it', async () => {
    const state = signedIn(80.5);
    const { rerender } = render(SessionEndHost, { props: { notice: { state, client: client(() => state), warnAtMs: [60 * minute] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notice()).toBeNull();
    await rerender({ notice: { state, client: client(() => state), warnAtMs: [120 * minute] } });
    await waitFor(() => expect(notice()?.textContent).toContain('Your session ends in 1 hour and 20 minutes.'));
  });

  it('calls the page instead of a link that leaves it, and announces the shortest threshold as an alert', async () => {
    const onSignIn = vi.fn();
    const state = signedIn(1.5);
    render(SessionEndHost, { props: { notice: { state, client: client(() => state), onSignIn, signInHref: '/sign-in' } } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in again' }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Sign in here' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Your session ends in 1 minute.'));
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('does not offer the sign-in of the page once another person signed in, since the client sends nothing for it then', async () => {
    const other = signedIn(60, 's2', 'u2');
    render(SessionEndHost, { props: { notice: { state: signedIn(5), client: client(() => other), onSignIn: vi.fn(), signInHref: '/sign-in' } } });
    await waitFor(() => expect(notice()?.textContent).toContain('Another person has signed in'));
    expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Sign in here' }).getAttribute('href')).toBe('/sign-in');
  });

  it('offers no sign-in when the page names none', async () => {
    const state = signedIn(5);
    render(SessionEndHost, { props: { notice: { state, client: client(() => state) } } });
    await waitFor(() => expect(notice()).not.toBeNull());
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('keeps a form somebody wrote in when the data of the page is of another person, until it is emptied', async () => {
    const form = document.createElement('form');
    form.method = 'post';
    form.innerHTML = '<input aria-label="Order" />';
    document.body.append(form);
    // The DOM of the tests has no scrolling.
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    const press = () => {
      const event = new SubmitEvent('submit', { bubbles: true, cancelable: true });
      form.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const { rerender } = render(SessionEndHost, { props: { notice: { state: signedIn(60) } } });
    await userEvent.setup().type(screen.getByLabelText('Order'), 'Ten boxes');
    expect(press()).toBe(false);
    await rerender({ notice: { state: signedIn(90, 's2', 'u2') } });
    expect(notice()).toBeNull();
    expect(press()).toBe(true);
    await waitFor(() => expect(notice()?.textContent).toContain('Another person has signed in'));
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    form.reset();
    expect(press()).toBe(false);
    form.remove();
  });

  it('says the end, that the session was closed and that another person signed in, each with its reason', async () => {
    for (const [answer, text, reason] of [
      [signedIn(-1), 'Your session has ended.', 'time'],
      [{ status: 'anonymous', csrf: 'c' } as CeremonyAuthState, 'You are no longer signed in.', 'signedOut'],
      [signedIn(60, 's2', 'u2'), 'Another person has signed in in this browser.', 'otherPerson'],
    ] as const) {
      const onEnd = vi.fn();
      const { unmount } = render(SessionEndHost, { props: { notice: { state: signedIn(5), client: client(() => answer), onEnd } } });
      await waitFor(() => expect(notice()?.textContent).toContain(text));
      expect(onEnd.mock.calls).toEqual([[{ reason }]]);
      unmount();
    }
  });

  it('goes away when the page gets the state of a new sign-in, and takes the texts of the provider', async () => {
    const state = signedIn(5);
    let current = state;
    const config = { client: client(() => current) as never, messages: kitMessagesIt };
    const { rerender } = render(SessionEndHost, { props: { config, notice: { state } } });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Fine della sessione' }).textContent).toMatch(/La sessione termina tra [45] minuti\./));
    current = signedIn(60, 's2');
    await rerender({ config, notice: { state: current } });
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
  });

  it('works with the state alone, without a client', async () => {
    render(SessionEndHost, { props: { notice: { state: signedIn(5) } } });
    await waitFor(() => expect(notice()?.textContent).toMatch(/Your session ends in [45] minutes\./));
  });

  it('does not take the state of the page for news when the page hands over the same object again', async () => {
    const old = signedIn(5);
    let offline = false;
    const asked = client(() => {
      if (offline) throw new Error('offline');
      return signedIn(60, 's2');
    });
    const { rerender } = render(SessionEndHost, { props: { notice: { state: old, client: asked } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(notice()).toBeNull());
    offline = true;
    // New thresholds start the watch again; the client has answered since with a newer state than the one of the page.
    await rerender({ notice: { state: old, client: asked, warnAtMs: [7 * minute] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notice()).toBeNull();
  });
});
