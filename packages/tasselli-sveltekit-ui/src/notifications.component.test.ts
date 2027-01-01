import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationBell from './NotificationBell.svelte';
import NotificationInbox from './NotificationInbox.svelte';
import NotificationPreferences from './NotificationPreferences.svelte';
import { kitMessages } from './messages.js';
import { kitMessagesIt } from './messages-it.js';
import { createNotificationFeed, type NotificationClient, type NotificationItem, type NotificationLiveEvents, type NotificationPage, type NotificationPreferences as Preferences } from './notifications.js';
import NotificationHost from '../test/NotificationHost.svelte';

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const entry = (n: number, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id: guid(n),
  type: 'app.notice',
  tone: 'info',
  title: `Notice ${n}`,
  text: `Text ${n}`,
  link: null,
  locale: 'en',
  createdAt: `2026-12-0${Math.min(n, 9)}T08:00:00Z`,
  read: false,
  ...extra,
});
const isolate = (text: string) => `\u2068${text}\u2069`;

interface Call {
  path: string;
  body: unknown;
  method: string;
}

// The BFF as the components see it: reads by path (without the query), writes recorded and answered by `write`.
function fakeClient(reads: Record<string, unknown | ((path: string) => unknown)>, write: (call: Call) => unknown = () => undefined) {
  const got: string[] = [];
  const calls: Call[] = [];
  const client: NotificationClient = {
    async get<T>(path: string) {
      got.push(path);
      const found = reads[path] ?? reads[path.split('?')[0]!];
      const value = typeof found === 'function' ? (found as (path: string) => unknown)(path) : found;
      if (value instanceof Error || (value && typeof value === 'object' && 'code' in value && 'status' in value)) throw value;
      if (value === undefined) throw Object.assign(new Error(path), { code: 'Test.Unexpected', status: 404 });
      return structuredClone(value) as T;
    },
    async operation(path, body, options) {
      const call = { path, body, method: options?.method ?? 'POST' };
      calls.push(call);
      const answer = write(call);
      if (answer) throw answer;
      return undefined;
    },
  };
  return { client, got, calls };
}

const page = (items: NotificationItem[], extra: Partial<NotificationPage> = {}): NotificationPage => ({ items, unread: items.filter((item) => !item.read).length, unreadCapped: false, nextAfter: null, ...extra });
const formatInstant = (instant: string) => `at ${instant.slice(0, 10)}`;
const italian = { messages: kitMessagesIt };

function liveSource() {
  let events: NotificationLiveEvents | undefined;
  return { live: (_scope: string | undefined, given: NotificationLiveEvents) => ((events = given), { stop() {} }), notice: () => events?.notice() };
}

beforeEach(() => {
  // A followed link would navigate jsdom away; the component's own handler still runs.
  document.addEventListener('click', prevent);
});
afterEach(() => document.removeEventListener('click', prevent));
function prevent(event: Event) {
  if ((event.target as Element | null)?.closest?.('a')) event.preventDefault();
}

describe('NotificationInbox', () => {
  function mount(items: NotificationItem[], extra: Partial<NotificationPage> = {}, more: Record<string, unknown> = {}, write?: (call: Call) => unknown, props: { removable?: boolean } = {}) {
    const fake = fakeClient({ '/api/notifications': page(items, extra), '/api/notifications/unread': { unread: 0, capped: false }, ...more }, write);
    const feed = createNotificationFeed(fake.client, { spreadMs: 0 });
    const result = render(NotificationInbox, { props: { feed, formatInstant, allowedOrigins: ['https://help.example.com'], ...props } });
    return { ...result, ...fake, feed, user: userEvent.setup() };
  }

  it('lists the items with their tone, read state, time and only the links the browser accepts, server text as text', async () => {
    mount([
      entry(3, { tone: 'warning', link: '/inbox/3', title: '<img src=x onerror="document.title=\'hit\'">' }),
      entry(2, { link: 'https://help.example.com/a', read: true }),
      entry(1, { tone: 'error', link: 'javascript:alert(1)' }),
    ]);
    const region = screen.getByRole('region', { name: 'Notifications' });
    const rows = await within(region).findAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByRole('img', { name: 'Warning' })).toBeTruthy();
    expect(within(rows[0]!).getByRole('link').getAttribute('href')).toBe('/inbox/3');
    expect(within(rows[0]!).getByRole('link').textContent).toBe('<img src=x onerror="document.title=\'hit\'">');
    expect(region.querySelector('img')).toBeNull();
    expect(within(rows[0]!).getByText('Unread')).toBeTruthy();
    expect(within(rows[0]!).getByText('at 2026-12-03').getAttribute('datetime')).toBe('2026-12-03T08:00:00Z');
    expect(within(rows[1]!).getByRole('link').getAttribute('href')).toBe('https://help.example.com/a');
    expect(within(rows[1]!).queryByText('Unread')).toBeNull();
    expect(within(rows[1]!).queryByRole('button')).toBeNull();
    expect(within(rows[2]!).queryByRole('link')).toBeNull();
    expect(within(rows[2]!).getByText('Notice 1')).toBeTruthy();
    expect(within(rows[2]!).getByRole('img', { name: 'Error' })).toBeTruthy();
  });

  it('marks one item read, keeps focus on it and says so', async () => {
    const { user, calls } = mount([entry(2), entry(1)]);
    const button = await screen.findByRole('button', { name: `Mark ${isolate('Notice 2')} as read` });
    await user.click(button);
    expect(calls).toEqual([{ path: `/notifications/${guid(2)}/read`, body: {}, method: 'POST' }]);
    const row = screen.getAllByRole('listitem')[0]!;
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Marked as read.');
  });

  it('puts an item back and explains a refused mark', async () => {
    const { user } = mount([entry(1)], {}, {}, () => ({ code: 'Notifications.NotFound', status: 404 }));
    await user.click(await screen.findByRole('button', { name: `Mark ${isolate('Notice 1')} as read` }));
    expect(await screen.findByText('These notifications are not available.')).toBeTruthy();
    expect(screen.getByRole('button', { name: `Mark ${isolate('Notice 1')} as read` })).toBeTruthy();
  });

  it('marks all read, then moves focus to the heading', async () => {
    const { user, calls } = mount([entry(2), entry(1)]);
    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));
    expect(calls.map((call) => call.path)).toEqual(['/notifications/read-all']);
    expect(screen.queryAllByText('Unread')).toHaveLength(0);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Notifications' }));
    expect(screen.getByRole('status').textContent).toBe('All notifications are marked as read.');
    expect(screen.getByRole('button', { name: 'Mark all as read' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('marks an item read when its link is followed', async () => {
    const { user, calls } = mount([entry(1, { link: '/inbox/1' })]);
    await user.click(await screen.findByRole('link', { name: 'Notice 1' }));
    expect(calls).toEqual([{ path: `/notifications/${guid(1)}/read`, body: {}, method: 'POST' }]);
  });

  it('loads more and, after the last page, focuses the first item it brought', async () => {
    const { user, got } = mount([entry(5), entry(4)], { nextAfter: 'c1' }, {
      '/api/notifications': (path: string) => (path.includes('after=c1') ? page([entry(3)]) : page([entry(5), entry(4)], { nextAfter: 'c1' })),
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(got.at(-1)).toBe('/api/notifications?after=c1&limit=20');
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(document.activeElement).toBe(rows[2]);
  });

  describe('with removable', () => {
    const removeButton = (n: number) => screen.findByRole('button', { name: `Remove ${isolate(`Notice ${n}`)}` });
    const removable = (items: NotificationItem[], write?: (call: Call) => unknown, more: Record<string, unknown> = {}) => mount(items, {}, more, write, { removable: true });

    it('offers no removal until the product turns it on', async () => {
      mount([entry(1)]);
      await screen.findByText('Notice 1');
      expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    });

    it('removes an item, says so, and moves focus to the next one, then the one before, then the heading', async () => {
      const { user, calls } = removable([entry(3), entry(2, { read: true }), entry(1)]);
      await user.click(await removeButton(2));
      expect(calls).toEqual([{ path: `/notifications/${guid(2)}/remove`, body: {}, method: 'POST' }]);
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Notification removed.'));
      expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(1));
      (await removeButton(1)).focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(3)));
      await user.click(await removeButton(3));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Notifications' })));
      expect(await screen.findByText('No notifications.')).toBeTruthy();
    });

    it('moves focus before the answer, puts a mandatory item back to be read first and returns focus to it', async () => {
      let refuse!: (error: unknown) => void;
      const items = [entry(2), entry(1)];
      const client: NotificationClient = {
        get: async <T>() => structuredClone(page(items)) as T,
        operation: () => new Promise((_, reject) => (refuse = reject)),
      };
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed: createNotificationFeed(client), removable: true } });
      await user.click(await removeButton(2));
      expect(screen.getAllByRole('listitem')).toHaveLength(1);
      expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(1));
      refuse({ code: 'Notifications.Mandatory', status: 409 });
      // The alert that is always in the page says it, and the item shows it.
      const alert = screen.getByRole('alert');
      await waitFor(() => expect(alert.textContent).toBe('This notification is required: read it first, then remove it.'));
      expect(within(screen.getAllByRole('listitem')[0]!).getByText(alert.textContent!)).toBeTruthy();
      expect(screen.getAllByRole('listitem').map((row) => row.dataset.id)).toEqual([guid(2), guid(1)]);
      await waitFor(() => expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(2)));
      expect(screen.getByRole('status').textContent).not.toBe('Notification removed.');
    });

    it('leaves focus where the person went when a mandatory item comes back', async () => {
      let refuse!: (error: unknown) => void;
      const client: NotificationClient = {
        get: async <T>() => structuredClone(page([entry(2), entry(1)])) as T,
        operation: () => new Promise((_, reject) => (refuse = reject)),
      };
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed: createNotificationFeed(client), removable: true } });
      await user.click(await removeButton(2));
      const all = screen.getByRole('button', { name: 'Mark all as read' });
      all.focus();
      refuse({ code: 'Notifications.Mandatory', status: 409 });
      await removeButton(2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.activeElement).toBe(all);
    });

    it('says that one notification could not be removed when the host or the BFF does not know it', async () => {
      for (const code of ['Notifications.NotFound', 'Bff.RouteRejected', 'Backend.RequestFailed']) {
        document.body.innerHTML = '';
        const { user } = removable([entry(1)], () => ({ code, status: 404 }));
        await user.click(await removeButton(1));
        await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The notification could not be removed.'));
        expect(await removeButton(1)).toBeTruthy();
      }
    });

    it('explains a failed removal under the list when the item is no longer there after the list is read again', async () => {
      let reads = 0;
      const { user } = removable([], () => ({ code: 'Bff.NetworkFailure', status: 0 }), { '/api/notifications': () => page(reads++ === 0 ? [entry(2), entry(1)] : [entry(1)]) });
      await user.click(await removeButton(2));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(kitMessages['kit.error.network']));
      expect(screen.getAllByRole('listitem').map((row) => row.dataset.id)).toEqual([guid(1)]);
      expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(1));
    });

    // Every text a live region of the inbox holds, in order.
    function heard(role: 'alert' | 'status') {
      const texts: string[] = [];
      const region = screen.getByRole(role);
      new MutationObserver(() => texts.push(region.textContent!)).observe(region, { childList: true, characterData: true, subtree: true });
      return texts;
    }

    it('says only the reason of a refusal, not that the list is read again', async () => {
      const { user, got } = removable([entry(2), entry(1)], () => ({ code: 'Notifications.Mandatory', status: 409 }));
      await removeButton(2);
      const status = heard('status');
      await user.click(await removeButton(2));
      await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''));
      await waitFor(() => expect(got).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByRole('status').textContent).toBe('');
      expect(status.filter((text) => text !== '')).toEqual([]);
    });

    it('says each of two removals answered one after the other', async () => {
      const settles: Array<() => void> = [];
      const client: NotificationClient = {
        get: async <T>() => structuredClone(page([entry(3), entry(2), entry(1)])) as T,
        operation: () => new Promise<void>((resolve) => settles.push(resolve)),
      };
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed: createNotificationFeed(client), removable: true } });
      await user.click(await removeButton(3));
      await user.click(await removeButton(2));
      const status = screen.getByRole('status');
      settles[0]!();
      await waitFor(() => expect(status.textContent).toBe('Notification removed.'));
      const texts = heard('status');
      settles[1]!();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(status.textContent).toBe('Notification removed.');
      expect(texts.length).toBeGreaterThan(0);
    });

    // An inbox whose write the test answers after the scope or the person changed.
    async function late(action: RegExp) {
      let signedIn: (value: boolean) => void = () => undefined;
      let changes = 0;
      let settle!: (error?: unknown) => void;
      let broken = false;
      let items = [entry(2), entry(1)];
      const client = {
        get: async () => {
          if (broken) throw { code: 'Bff.Unavailable', status: 503 };
          return structuredClone(page(items));
        },
        operation: () => new Promise<void>((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve()))),
        [Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person')]: { changes: () => changes, watch: (listener: (value: boolean) => void) => ((signedIn = listener), () => undefined) },
      } as unknown as NotificationClient;
      const feed = createNotificationFeed(client, { scope: 'a' });
      const stop = feed.start();
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed, removable: true } });
      await user.click(await screen.findByRole('button', { name: action }));
      return {
        stop,
        settle: async (error?: unknown) => {
          settle(error);
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
        scope: () => ((items = [entry(4)]), feed.setScope('b')),
        another: (is: boolean) => ((items = [entry(4)]), (changes += 1), signedIn(is)),
        breaks: () => (broken = true),
      };
    }
    const silent = () => [screen.getByRole('alert').textContent, screen.getByRole('status').textContent];

    it.each([
      ['a removal', /^Remove .*Notice 2/],
      ['a mark', /^Mark .*Notice 2/],
      ['a mark of all', /^Mark all/],
    ])('says nothing of %s answered after the scope or the person changed', async (_name, action) => {
      for (const error of [{ code: 'Notifications.Mandatory', status: 409 }, { code: 'Bff.SignInRequired', status: 401 }, undefined]) {
        for (const change of ['scope', 'person'] as const) {
          document.body.innerHTML = '';
          const { stop, settle, scope, another } = await late(action);
          if (change === 'scope') scope();
          else another(true);
          await screen.findByText('Notice 4');
          await settle(error);
          expect(silent()).toEqual(['', '']);
          stop();
        }
      }
    });

    it('asks a person whose removal answers 401 to sign in, also when the client saw the sign-out first, and not the next one', async () => {
      for (const first of [false, true]) {
        document.body.innerHTML = '';
        const { stop, settle, another } = await late(/^Remove .*Notice 2/);
        if (first) another(false);
        await settle({ code: 'Bff.SignInRequired', status: 401 });
        expect(silent()).toEqual(['Sign in to see your notifications.', '']);
        another(true);
        await screen.findByText('Notice 4');
        expect(silent()).toEqual(['', '']);
        stop();
      }
    });

    it('says that the list of the next person could not load, not that they must sign in', async () => {
      const { stop, settle, another, breaks } = await late(/^Remove .*Notice 2/);
      another(false);
      await settle({ code: 'Bff.SignInRequired', status: 401 });
      breaks();
      another(true);
      expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
      expect(silent()).toEqual(['The notifications could not be loaded.', '']);
      stop();
    });

    it('hands the focus to the heading when the list read again drops the item that held it', async () => {
      let refuse!: (error: unknown) => void;
      const client: NotificationClient = {
        get: async <T>(path: string) => structuredClone(path.includes('after=') ? page([entry(2), entry(1)]) : page([entry(4), entry(3)], { nextAfter: 'c1' })) as T,
        operation: () => new Promise((_, reject) => (refuse = reject)),
      };
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed: createNotificationFeed(client), removable: true } });
      await user.click(await screen.findByRole('button', { name: 'Load more' }));
      await user.click(await removeButton(2));
      expect((document.activeElement as HTMLElement).dataset.id).toBe(guid(1));
      refuse({ code: 'Bff.OutcomeUnknown', status: 503 });
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Notifications' })));
    });

    it('does not say that there is nothing while the next page is read', async () => {
      let settle!: () => void;
      const client: NotificationClient = {
        get: async <T>() => structuredClone(page([entry(2)], { nextAfter: 'c1' })) as T,
        operation: () => new Promise<void>((resolve) => (settle = resolve)),
      };
      const user = userEvent.setup();
      render(NotificationInbox, { props: { feed: createNotificationFeed(client), removable: true } });
      await user.click(await removeButton(2));
      expect(screen.queryByRole('listitem')).toBeNull();
      expect(screen.queryByText('No notifications.')).toBeNull();
      settle();
      expect(await removeButton(2)).toBeTruthy();
    });

    it('speaks Italian with the Italian catalog', async () => {
      const fake = fakeClient({ '/api/notifications': page([entry(1)]) }, () => ({ code: 'Notifications.Mandatory', status: 409 }));
      const user = userEvent.setup();
      render(NotificationHost, { props: { config: italian, inbox: { feed: createNotificationFeed(fake.client), removable: true } } });
      await user.click(await screen.findByRole('button', { name: `Rimuovi ${isolate('Notice 1')}` }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Questa notifica è obbligatoria: leggila prima di rimuoverla.'));
    });
  });

  it('says when there is nothing, and when the list could not load, with a retry', async () => {
    mount([]);
    expect(await screen.findByText('No notifications.')).toBeTruthy();
    document.body.innerHTML = '';
    let fail = true;
    const { user } = mount([], {}, { '/api/notifications': () => (fail ? { code: 'Bff.Unavailable', status: 503 } : page([entry(1)])) });
    expect(await screen.findByText('The notifications could not be loaded.')).toBeTruthy();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Notice 1')).toBeTruthy();
  });

  it('asks a signed-out person to sign in', async () => {
    mount([], {}, { '/api/notifications': { code: 'Bff.SignInRequired', status: 401 } });
    expect(await screen.findByText('Sign in to see your notifications.')).toBeTruthy();
  });

  it('speaks Italian with the Italian catalog', async () => {
    const fake = fakeClient({ '/api/notifications': page([entry(2), entry(1, { read: true })], { nextAfter: 'c' }) });
    const feed = createNotificationFeed(fake.client);
    render(NotificationHost, { props: { config: italian, inbox: { feed, formatInstant } } });
    const region = screen.getByRole('region', { name: 'Notifiche' });
    expect(await within(region).findByText('Non letta')).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Segna tutte come lette' })).toBeTruthy();
    expect(within(region).getByRole('button', { name: `Segna ${isolate('Notice 2')} come letta` })).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Carica altre' })).toBeTruthy();
    expect(within(region).getAllByRole('img', { name: 'Informazione' })).toHaveLength(2);
  });
});

describe('NotificationBell', () => {
  function mount(unread: { unread: number; capped: boolean }, items: NotificationItem[] = [entry(1)]) {
    const counts = { ...unread };
    const source = liveSource();
    const fake = fakeClient({ '/api/notifications/unread': () => counts, '/api/notifications': () => page(items, { unread: counts.unread }) });
    const feed = createNotificationFeed(fake.client, { live: source.live, spreadMs: 0 });
    const result = render(NotificationHost, { props: { bell: { feed, formatInstant } } });
    return { ...result, ...fake, feed, counts, source, user: userEvent.setup() };
  }
  const bellButton = () => screen.getByRole('button', { name: /^Notifications/ });

  it('names the unread count on the button and shows it as a badge', async () => {
    mount({ unread: 3, capped: false });
    await waitFor(() => expect(bellButton().getAttribute('aria-label')).toBe('Notifications, 3 unread'));
    expect(bellButton().querySelector('.kit-bell__badge')?.textContent).toBe('3');
    expect(bellButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('caps the count at 999+, and has no badge at zero', async () => {
    mount({ unread: 999, capped: true });
    await waitFor(() => expect(bellButton().getAttribute('aria-label')).toBe('Notifications, more than 999 unread'));
    expect(bellButton().querySelector('.kit-bell__badge')?.textContent).toBe('999+');
    document.body.innerHTML = '';
    mount({ unread: 0, capped: false });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications' }).querySelector('.kit-bell__badge')).toBeNull());
  });

  it('opens the inbox below the button, reads the list, and Escape closes it with focus back on the button', async () => {
    const { user, got } = mount({ unread: 1, capped: false });
    await waitFor(() => expect(bellButton().getAttribute('aria-label')).toBe('Notifications, 1 unread'));
    await user.click(bellButton());
    expect(bellButton().getAttribute('aria-expanded')).toBe('true');
    const panel = document.getElementById(bellButton().getAttribute('aria-controls')!)!;
    expect(await within(panel).findByText('Notice 1')).toBeTruthy();
    expect(got).toContain('/api/notifications?limit=20');
    await user.tab();
    expect(panel.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(bellButton().getAttribute('aria-expanded')).toBe('false');
    expect(bellButton().getAttribute('aria-controls')).toBeNull();
    expect(document.activeElement).toBe(bellButton());
  });

  it('closes on a press outside and when focus moves to another control', async () => {
    const { user } = mount({ unread: 1, capped: false });
    await user.click(bellButton());
    await fireEvent.pointerDown(screen.getByRole('button', { name: 'After' }));
    expect(bellButton().getAttribute('aria-expanded')).toBe('false');
    await user.click(bellButton());
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Before' }));
    expect(bellButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('announces a change of the count politely, not the first one', async () => {
    const { counts, source } = mount({ unread: 1, capped: false });
    const live = () => document.querySelector('.kit-bell__live')!;
    await waitFor(() => expect(bellButton().getAttribute('aria-label')).toBe('Notifications, 1 unread'));
    expect(live().getAttribute('role')).toBe('status');
    expect(live().textContent).toBe('');
    counts.unread = 4;
    source.notice();
    await waitFor(() => expect(live().textContent).toBe('4 unread notifications'));
    counts.unread = 1;
    source.notice();
    await waitFor(() => expect(live().textContent).toBe('1 unread notification'));
  });

  it('says nothing of a count once a read says nobody is signed in', async () => {
    let signedIn = true;
    const refused = () => Object.assign(new Error('401'), { code: 'Bff.SignInRequired', status: 401 });
    const fake = fakeClient({ '/api/notifications/unread': () => (signedIn ? { unread: unread++, capped: false } : refused()) });
    let unread = 1;
    const feed = createNotificationFeed(fake.client, { spreadMs: 0 });
    render(NotificationBell, { props: { feed } });
    await screen.findByRole('button', { name: 'Notifications, 1 unread' });
    await feed.refresh();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('2 unread notifications'));
    signedIn = false;
    await feed.refresh();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
    expect(screen.getByRole('button', { name: 'Notifications' }).textContent?.trim()).toBe('');
  });

  it('starts a new feed given to a mounted bell and releases the old one', async () => {
    const one = fakeClient({ '/api/notifications/unread': { unread: 1, capped: false } });
    const two = fakeClient({ '/api/notifications/unread': { unread: 6, capped: false } });
    const first = createNotificationFeed(one.client);
    const { rerender } = render(NotificationBell, { props: { feed: first } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeTruthy());
    await rerender({ feed: createNotificationFeed(two.client) });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications, 6 unread' })).toBeTruthy());
    expect(two.got).toEqual(['/api/notifications/unread']);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(two.got).toHaveLength(2));
    expect(one.got).toHaveLength(1);
  });

  it('removes from the open inbox when told, and stays open with focus inside', async () => {
    const counts = { unread: 1, capped: false };
    const fake = fakeClient({ '/api/notifications/unread': () => counts, '/api/notifications': page([entry(1)]) });
    const user = userEvent.setup();
    render(NotificationHost, { props: { bell: { feed: createNotificationFeed(fake.client), removable: true } } });
    await user.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    await user.click(await screen.findByRole('button', { name: `Remove ${isolate('Notice 1')}` }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Notifications' })));
    expect(screen.getByRole('button', { name: 'Notifications' }).getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
  });

  it('says nothing about the count while the open inbox speaks for the mark', async () => {
    const { user, counts } = mount({ unread: 1, capped: false });
    await waitFor(() => expect(bellButton().getAttribute('aria-label')).toBe('Notifications, 1 unread'));
    await user.click(bellButton());
    counts.unread = 0;
    await user.click(await screen.findByRole('button', { name: `Mark ${isolate('Notice 1')} as read` }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications' }).getAttribute('aria-expanded')).toBe('true'));
    expect(document.querySelector('.kit-bell__live')!.textContent).toBe('');
  });

  it('speaks Italian with the Italian catalog', async () => {
    const fake = fakeClient({ '/api/notifications/unread': { unread: 1, capped: false }, '/api/notifications': page([entry(1)]) });
    const feed = createNotificationFeed(fake.client);
    const user = userEvent.setup();
    render(NotificationHost, { props: { config: italian, bell: { feed, formatInstant } } });
    const button = await screen.findByRole('button', { name: 'Notifiche, 1 non letta' });
    await user.click(button);
    expect(await screen.findByRole('region', { name: 'Notifiche' })).toBeTruthy();
  });
});

describe('NotificationPreferences', () => {
  const settings = (): Preferences => ({
    digest: { enabled: true, hour: 8, weekday: 1 },
    types: [
      { type: 'app.comment', category: 'work', mandatory: false, channels: { inApp: 'on', mail: 'immediate' } },
      { type: 'tasselli.security.signed-in', category: null, mandatory: true, channels: { inApp: 'on', mail: 'off' } },
    ],
  });
  const scopes = { scopes: [{ scope: 'team:1', label: 'Team one' }, { scope: 'team:2', label: 'Team two' }] };

  function mount(props: Record<string, unknown> = {}, write?: (call: Call) => unknown, reads: Record<string, unknown> = {}) {
    const fake = fakeClient({ '/api/notifications/preferences': settings(), '/api/notifications/scopes': scopes, ...reads }, write);
    const onChange = vi.fn();
    const result = render(NotificationPreferences, { props: { client: fake.client, scope: 'team:1', timeZone: 'Europe/Rome', typeLabel: (item: { type: string }) => (item.type === 'app.comment' ? 'Comments' : undefined), onChange, ...props } });
    return { ...result, ...fake, onChange, user: userEvent.setup() };
  }

  it('shows each type by channel, and a mandatory type locked with its reason', async () => {
    const { got } = mount();
    const table = await screen.findByRole('table');
    expect(got).toContain('/api/notifications/preferences?scope=team%3A1');
    const rows = within(table).getAllByRole('row');
    expect(within(rows[0]!).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Notification', 'In the app', 'By email']);
    expect((within(rows[1]!).getByRole('switch', { name: 'Comments in the app' }) as HTMLInputElement).checked).toBe(true);
    expect((within(rows[1]!).getByRole('combobox', { name: 'Comments by email' }) as HTMLSelectElement).value).toBe('immediate');
    expect(within(rows[2]!).getByRole('rowheader').textContent).toContain('tasselli.security.signed-in');
    expect(within(rows[2]!).getByRole('rowheader').textContent).toContain('Required, cannot be turned off.');
    expect(within(rows[2]!).queryByRole('switch')).toBeNull();
    expect(within(rows[2]!).queryByRole('combobox')).toBeNull();
    expect(within(rows[2]!).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['On', 'Off']);
  });

  it('saves a channel change at once and says so', async () => {
    const { user, calls, onChange } = mount();
    await user.click(await screen.findByRole('switch', { name: 'Comments in the app' }));
    expect(calls).toEqual([{ path: '/notifications/preferences/app.comment?scope=team%3A1', body: { channel: 'inApp', setting: 'off' }, method: 'PUT' }]);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Comments by email' }), 'Weekly digest');
    expect(calls[1]).toEqual({ path: '/notifications/preferences/app.comment?scope=team%3A1', body: { channel: 'mail', setting: 'weekly' }, method: 'PUT' });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('puts a refused change back and explains it', async () => {
    const { user } = mount({}, () => ({ code: 'Notifications.InvalidSetting', status: 400 }));
    const toggle = (await screen.findByRole('switch', { name: 'Comments in the app' })) as HTMLInputElement;
    await user.click(toggle);
    expect(await screen.findByText('That choice is not available for this notification.')).toBeTruthy();
    expect((screen.getByRole('switch', { name: 'Comments in the app' }) as HTMLInputElement).checked).toBe(true);
  });

  it('takes back only the refused one of two edits in flight', async () => {
    const pending: Array<{ call: Call; settle: (error?: unknown) => void }> = [];
    const client: NotificationClient = {
      get: async <T>(path: string) => structuredClone(path.includes('/scopes') ? scopes : settings()) as T,
      operation: (path, body, options) => new Promise((resolve, reject) => pending.push({ call: { path, body, method: options?.method ?? 'POST' }, settle: (error) => (error ? reject(error) : resolve(undefined)) })),
    };
    const user = userEvent.setup();
    render(NotificationPreferences, { props: { client, typeLabel: () => 'Comments' } });
    await user.click(await screen.findByRole('switch', { name: 'Comments in the app' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Comments by email' }), 'Daily digest');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time of the digest' }), '18:00');
    expect(pending.map((entry) => entry.call.body)).toEqual([{ channel: 'inApp', setting: 'off' }, { channel: 'mail', setting: 'daily' }, { enabled: true, hour: 18, weekday: 1 }]);
    pending[0]!.settle({ code: 'Notifications.InvalidSetting', status: 400 });
    pending[1]!.settle();
    pending[2]!.settle();
    expect(await screen.findByText('That choice is not available for this notification.')).toBeTruthy();
    expect((screen.getByRole('switch', { name: 'Comments in the app' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Comments by email' }) as HTMLSelectElement).value).toBe('daily');
    expect((screen.getByRole('combobox', { name: 'Time of the digest' }) as HTMLSelectElement).value).toBe('18');
  });

  it('sends digest edits one at a time and ends on what the server holds', async () => {
    const pending: Array<{ body: unknown; settle: (error?: unknown) => void }> = [];
    const client: NotificationClient = {
      get: async <T>(path: string) => structuredClone(path.includes('/scopes') ? scopes : settings()) as T,
      operation: (_path, body) => new Promise((resolve, reject) => pending.push({ body, settle: (error) => (error ? reject(error) : resolve(undefined)) })),
    };
    const user = userEvent.setup();
    render(NotificationPreferences, { props: { client } });
    const hour = (await screen.findByRole('combobox', { name: 'Time of the digest' })) as HTMLSelectElement;
    const weekday = screen.getByRole('combobox', { name: 'Day of the weekly digest' }) as HTMLSelectElement;
    await user.selectOptions(hour, '18:00');
    await user.selectOptions(weekday, 'Friday');
    await user.selectOptions(hour, '20:00');
    // One request in flight; the two later edits wait and go as one, with both of them.
    expect(pending.map((entry) => entry.body)).toEqual([{ enabled: true, hour: 18, weekday: 1 }]);
    pending[0]!.settle();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.body).toEqual({ enabled: true, hour: 20, weekday: 5 });
    pending[1]!.settle({ code: 'Bff.Unavailable', status: 503 });
    // The server holds 18:00 on Monday: the screen goes back to it, not to the values before any edit.
    await waitFor(() => expect(hour.value).toBe('18'));
    expect(weekday.value).toBe('1');
    expect(pending).toHaveLength(2);
  });

  it('keeps the last edit when an earlier digest save fails and the later one goes through', async () => {
    const pending: Array<{ body: unknown; settle: (error?: unknown) => void }> = [];
    const client: NotificationClient = {
      get: async <T>(path: string) => structuredClone(path.includes('/scopes') ? scopes : settings()) as T,
      operation: (_path, body) => new Promise((resolve, reject) => pending.push({ body, settle: (error) => (error ? reject(error) : resolve(undefined)) })),
    };
    const user = userEvent.setup();
    render(NotificationPreferences, { props: { client } });
    const hour = (await screen.findByRole('combobox', { name: 'Time of the digest' })) as HTMLSelectElement;
    await user.selectOptions(hour, '18:00');
    await user.selectOptions(hour, '20:00');
    pending[0]!.settle({ code: 'Bff.Unavailable', status: 503 });
    await waitFor(() => expect(pending).toHaveLength(2));
    pending[1]!.settle();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'));
    expect(hour.value).toBe('20');
    expect(screen.queryByRole('alert')?.textContent ?? '').toBe('');
  });

  describe('push', () => {
    const withPush = (): Preferences => ({
      ...settings(),
      types: [
        { type: 'app.comment', category: 'work', mandatory: false, channels: { inApp: 'on', mail: 'immediate', push: 'on' } },
        { type: 'app.report', category: 'work', mandatory: false, channels: { inApp: 'on', mail: 'daily' } },
        { type: 'app.alarm', category: null, mandatory: true, channels: { inApp: 'on', mail: 'immediate', push: 'off' } },
      ],
    });
    const reads = { '/api/notifications/preferences': withPush() };

    it('has a column once a type allows it, a switch only for such a type, and the value of a mandatory one as text', async () => {
      mount({}, undefined, reads);
      const rows = within(await screen.findByRole('table')).getAllByRole('row');
      expect(within(rows[0]!).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Notification', 'In the app', 'By email', 'Push']);
      expect((within(rows[1]!).getByRole('switch', { name: 'Comments by push' }) as HTMLInputElement).checked).toBe(true);
      expect(within(rows[2]!).getAllByRole('switch')).toHaveLength(1);
      expect(within(rows[2]!).getAllByRole('cell')[2]!.textContent!.trim()).toBe('');
      expect(within(rows[3]!).queryByRole('switch')).toBeNull();
      expect(within(rows[3]!).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['On', 'Right away', 'Off']);
    });

    it('saves it as on or off, and puts a refused change back', async () => {
      let refused = false;
      const { user, calls } = mount({}, () => (refused ? { code: 'Notifications.InvalidSetting', status: 400 } : undefined), reads);
      const toggle = (await screen.findByRole('switch', { name: 'Comments by push' })) as HTMLInputElement;
      await user.click(toggle);
      expect(calls).toEqual([{ path: '/notifications/preferences/app.comment?scope=team%3A1', body: { channel: 'push', setting: 'off' }, method: 'PUT' }]);
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'));
      refused = true;
      await user.click(toggle);
      expect(await screen.findByText('That choice is not available for this notification.')).toBeTruthy();
      expect(toggle.checked).toBe(false);
    });

    it('speaks Italian with the Italian catalog', async () => {
      const fake = fakeClient({ ...reads, '/api/notifications/scopes': scopes });
      render(NotificationHost, { props: { config: { ...italian, client: fake.client as never }, preferences: {} } });
      expect(await screen.findByRole('switch', { name: 'app.comment con notifica push' })).toBeTruthy();
      expect(screen.getByRole('columnheader', { name: 'Push' })).toBeTruthy();
      expect(screen.getByRole('cell', { name: 'Disattivata' })).toBeTruthy();
    });
  });

  it('describes the digest switch with its help text', async () => {
    mount();
    const toggle = await screen.findByRole('switch', { name: 'Send digests' });
    expect(document.getElementById(toggle.getAttribute('aria-describedby')!)!.textContent).toBe('Notifications set to a daily or weekly digest arrive together in one email.');
  });

  it('edits the digest switch, hour and weekday with the whole setting, the time zone shown', async () => {
    const { user, calls } = mount();
    const hour = (await screen.findByRole('combobox', { name: 'Time of the digest' })) as HTMLSelectElement;
    expect(hour.value).toBe('8');
    expect(screen.getByText('Times are in the Europe/Rome time zone.').id).toBe(hour.getAttribute('aria-describedby')!.split(' ')[0]);
    await user.selectOptions(hour, '18:00');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Day of the weekly digest' }), 'Friday');
    await user.click(screen.getByRole('switch', { name: 'Send digests' }));
    expect(calls.map((call) => call.body)).toEqual([
      { enabled: true, hour: 18, weekday: 1 },
      { enabled: true, hour: 18, weekday: 5 },
      { enabled: false, hour: 18, weekday: 5 },
    ]);
    expect(calls.every((call) => call.path === '/notifications/preferences/digest?scope=team%3A1' && call.method === 'PUT')).toBe(true);
  });

  it('reads again when the product changes the scope, and sends no edit that waited for the old one', async () => {
    const sent: string[] = [];
    const settles: Array<() => void> = [];
    const got: string[] = [];
    const client: NotificationClient = {
      get: async <T>(path: string) => (got.push(path), structuredClone(path.includes('/scopes') ? scopes : settings()) as T),
      operation: (path) => new Promise<void>((resolve) => (sent.push(path), settles.push(resolve))),
    };
    const user = userEvent.setup();
    const view = render(NotificationPreferences, { props: { client, scope: 'team:1' } });
    const hour = await screen.findByRole('combobox', { name: 'Time of the digest' });
    await user.selectOptions(hour, '18:00');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Day of the weekly digest' }), 'Friday');
    await view.rerender({ client, scope: 'team:2' });
    await waitFor(() => expect(got).toContain('/api/notifications/preferences?scope=team%3A2'));
    settles[0]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual(['/notifications/preferences/digest?scope=team%3A1']);
  });

  it('shows UTC when the product names no time zone', async () => {
    mount({ timeZone: undefined });
    expect(await screen.findByText('Times are in the UTC time zone.')).toBeTruthy();
  });

  it('switches the scope from the selector and reads its settings', async () => {
    const onScopeChange = vi.fn();
    const { user, got } = mount({ onScopeChange });
    const selector = (await screen.findByRole('combobox', { name: 'Settings for' })) as HTMLSelectElement;
    expect([...selector.options].map((option) => option.textContent)).toEqual(['Team one', 'Team two']);
    await user.selectOptions(selector, 'Team two');
    expect(onScopeChange).toHaveBeenCalledWith('team:2');
    await waitFor(() => expect(got.at(-1)).toBe('/api/notifications/preferences?scope=team%3A2'));
  });

  it('has no selector for a single scope, and offers a retry when the settings could not load', async () => {
    let fail = true;
    const { user } = mount({}, undefined, {
      '/api/notifications/scopes': { scopes: [{ scope: 'team:1', label: 'Team one' }] },
      '/api/notifications/preferences': () => (fail ? { code: 'Bff.Unavailable', status: 503 } : settings()),
    });
    expect(await screen.findByText('The settings could not be loaded.')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Settings for' })).toBeNull();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });

  it('speaks Italian with the Italian catalog', async () => {
    const fake = fakeClient({ '/api/notifications/preferences': settings(), '/api/notifications/scopes': scopes });
    render(NotificationHost, { props: { config: { ...italian, client: fake.client as never }, preferences: { timeZone: 'Europe/Rome' } } });
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Notifica', "Nell'app", 'Per email']);
    expect(within(table).getByRole('switch', { name: "app.comment nell'app" })).toBeTruthy();
    expect(within(table).getByText('Obbligatoria, non si può disattivare.')).toBeTruthy();
    expect(screen.getByText('Gli orari sono nel fuso orario Europe/Rome.')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Giorno del riepilogo settimanale' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Lunedì' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Impostazioni per' })).toBeTruthy();
  });
});
