import { createClient } from '@tasselli/presentation/client';
import { realtimeConnectionOptions } from '@tasselli/presentation/realtime-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backoff,
  createNotificationFeed,
  eventSourceLive,
  notificationErrorKey,
  signalrLive,
  type NotificationClient,
  type NotificationEventSource,
  type NotificationHubConnection,
  type NotificationHubEvents,
  type NotificationItem,
  type NotificationLiveEvents,
  type NotificationPage,
  type NotificationPageEvents,
} from './notifications.js';

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const entry = (n: number, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id: guid(n),
  type: 'app.notice',
  tone: 'info',
  title: `Notice ${n}`,
  text: `Text ${n}`,
  link: null,
  locale: 'en',
  createdAt: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
  read: false,
  ...extra,
});

// The BFF as the client sees it: reads answered by path, writes recorded; `fail` makes the next call of a path throw.
function fakeClient(pages: Record<string, NotificationPage> = {}) {
  const reads: string[] = [];
  const writes: Array<{ path: string; body: unknown; method: string }> = [];
  const fail = new Map<string, unknown>();
  let unread = { unread: 3, capped: false };
  const client: NotificationClient = {
    async get<T>(path: string) {
      reads.push(path);
      const failure = fail.get(path.split('?')[0]!);
      if (failure) {
        fail.delete(path.split('?')[0]!);
        throw failure;
      }
      if (path.startsWith('/api/notifications/unread')) return unread as T;
      const page = pages[path] ?? pages[path.split('&after')[0]!.split('?')[0]!];
      if (!page) throw Object.assign(new Error(path), { code: 'Test.NoPage' });
      return page as T;
    },
    async operation(path, body, options) {
      writes.push({ path, body, method: options?.method ?? 'POST' });
      const failure = fail.get(path.split('?')[0]!);
      if (failure) {
        fail.delete(path.split('?')[0]!);
        throw failure;
      }
      return undefined;
    },
  };
  return { client, reads, writes, fail, setUnread: (next: typeof unread) => (unread = next) };
}

function fakePage(visible = true) {
  const focus = new Set<() => void>();
  const shown = new Set<() => void>();
  const page: NotificationPageEvents & { focus(): void; show(): void; hide(): void; listeners(): number } = {
    visible: () => visible,
    onFocus: (listener) => (focus.add(listener), () => focus.delete(listener)),
    onVisible: (listener) => (shown.add(listener), () => shown.delete(listener)),
    focus: () => focus.forEach((listener) => listener()),
    show: () => {
      visible = true;
      shown.forEach((listener) => listener());
    },
    hide: () => (visible = false),
    listeners: () => focus.size + shown.size,
  };
  return page;
}

function fakeLive() {
  const started: Array<{ scope: string | undefined; events: NotificationLiveEvents; stopped: boolean }> = [];
  const live = (scope: string | undefined, events: NotificationLiveEvents) => {
    const record = { scope, events, stopped: false };
    started.push(record);
    return { stop: () => void (record.stopped = true) };
  };
  return { live, started };
}

describe('createNotificationFeed', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads the count on start, with the scope, and the list only while one is shown', async () => {
    const { client, reads } = fakeClient({ '/api/notifications': { items: [entry(2), entry(1)], unread: 2, unreadCapped: false, nextAfter: null } });
    const feed = createNotificationFeed(client, { scope: 'team:1', page: fakePage() });
    const stop = feed.start();
    await vi.runAllTimersAsync();
    expect(reads).toEqual(['/api/notifications/unread?scope=team%3A1']);
    expect(feed.current()).toMatchObject({ unread: 3, counted: true, listed: false });
    const hide = feed.showList();
    await vi.runAllTimersAsync();
    expect(reads.at(-1)).toBe('/api/notifications?scope=team%3A1&limit=20');
    expect(feed.current()).toMatchObject({ unread: 2, listed: true, more: false, loading: false });
    expect(feed.current().items.map((item) => item.id)).toEqual([guid(2), guid(1)]);
    hide();
    stop();
  });

  it('sends no scope when none is given, so the product callback picks', async () => {
    const { client, reads } = fakeClient();
    createNotificationFeed(client, { page: fakePage(), apiBase: '/bff' }).start();
    await vi.runAllTimersAsync();
    expect(reads).toEqual(['/bff/notifications/unread']);
  });

  it('turns many notices within the spread into one read, after a random wait no longer than spreadMs', async () => {
    const { client, reads } = fakeClient();
    const { live, started } = fakeLive();
    const feed = createNotificationFeed(client, { live, scope: 's', spreadMs: 1000, page: fakePage() });
    feed.start();
    await vi.runAllTimersAsync();
    reads.length = 0;
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    for (let i = 0; i < 5; i++) started[0]!.events.notice();
    started[0]!.events.connected();
    await vi.advanceTimersByTimeAsync(499);
    expect(reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toEqual(['/api/notifications/unread?scope=s']);
    started[0]!.events.notice();
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(2);
  });

  it('reads on focus, reads nothing while hidden, and catches up when shown again', async () => {
    const { client, reads } = fakeClient();
    const { live, started } = fakeLive();
    const page = fakePage();
    const feed = createNotificationFeed(client, { live, spreadMs: 0, page });
    feed.start();
    await vi.runAllTimersAsync();
    page.focus();
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(2);
    page.hide();
    started[0]!.events.notice();
    page.focus();
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(2);
    page.show();
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(3);
    page.show();
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(3);
  });

  it('pages with load more, and keeps the loaded pages below a fresh first page', async () => {
    const first: NotificationPage = { items: [entry(5), entry(4)], unread: 5, unreadCapped: false, nextAfter: 'c1' };
    const { client, reads } = fakeClient({
      '/api/notifications?limit=2': first,
      '/api/notifications?after=c1&limit=2': { items: [entry(3), entry(2)], unread: 5, unreadCapped: false, nextAfter: 'c2' },
    });
    const feed = createNotificationFeed(client, { pageSize: 2, page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    await feed.loadMore();
    expect(reads.at(-1)).toBe('/api/notifications?after=c1&limit=2');
    expect(feed.current().items.map((item) => item.title)).toEqual(['Notice 5', 'Notice 4', 'Notice 3', 'Notice 2']);
    expect(feed.current().more).toBe(true);
    // A new item arrives: the first page moves by one, the deeper items stay, without duplicates.
    Object.assign(first, { items: [entry(6), entry(5)], nextAfter: 'c1b' });
    await feed.refresh();
    expect(feed.current().items.map((item) => item.title)).toEqual(['Notice 6', 'Notice 5', 'Notice 4', 'Notice 3', 'Notice 2']);
    expect(feed.current().more).toBe(true);
  });

  it('marks one item read at once and puts it back when the write fails', async () => {
    const { client, writes, fail } = fakeClient({ '/api/notifications': { items: [entry(2), entry(1)], unread: 2, unreadCapped: false, nextAfter: null } });
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    await feed.markRead(guid(2));
    expect(writes).toEqual([{ path: `/notifications/${guid(2)}/read?scope=a`, body: {}, method: 'POST' }]);
    expect(feed.current()).toMatchObject({ unread: 1 });
    expect(feed.current().items[0]!.read).toBe(true);
    await feed.markRead(guid(2));
    expect(writes).toHaveLength(1);
    const refused = { code: 'Notifications.NotFound', status: 404 };
    fail.set(`/notifications/${guid(1)}/read`, refused);
    await expect(feed.markRead(guid(1))).rejects.toBe(refused);
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ unread: 3 });
    expect(feed.current().items[1]!.read).toBe(false);
  });

  it('reads the list again when an answer sent before a mark arrives after it, instead of showing the item unread', async () => {
    const answers: Array<(page: NotificationPage) => void> = [];
    const client: NotificationClient = {
      async get<T>(path: string) {
        if (path.includes('/unread')) return { unread: 1, capped: false } as T;
        return new Promise<T>((resolve) => answers.push((page) => resolve(structuredClone(page) as T)));
      },
      operation: async () => undefined,
    };
    const unread = { items: [entry(1)], unread: 1, unreadCapped: false, nextAfter: null };
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    void feed.refresh();
    await vi.runAllTimersAsync();
    expect(answers).toHaveLength(2);
    answers[1]!(unread);
    await vi.runAllTimersAsync();
    await feed.markRead(guid(1));
    answers[0]!(unread);
    await vi.runAllTimersAsync();
    expect(feed.current().items[0]!.read).toBe(true);
    expect(answers).toHaveLength(3);
    answers[2]!({ ...unread, items: [entry(1, { read: true })], unread: 0 });
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ unread: 0, loading: false });
    expect(feed.current().items[0]!.read).toBe(true);
  });

  it('drops a list answer that arrives while a mark is in flight and reads the list once the mark ends', async () => {
    const answers: Array<(page: NotificationPage) => void> = [];
    let settle!: () => void;
    const client: NotificationClient = {
      async get<T>(path: string) {
        if (path.includes('/unread')) return { unread: 1, capped: false } as T;
        return new Promise<T>((resolve) => answers.push((page) => resolve(structuredClone(page) as T)));
      },
      operation: () => new Promise((resolve) => (settle = () => resolve(undefined))),
    };
    const unread = { items: [entry(1)], unread: 1, unreadCapped: false, nextAfter: null };
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    answers[0]!(unread);
    await vi.runAllTimersAsync();
    const marking = feed.markRead(guid(1));
    void feed.refresh();
    await vi.runAllTimersAsync();
    answers[1]!(unread);
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ unread: 0, loading: false });
    expect(feed.current().items[0]!.read).toBe(true);
    expect(answers).toHaveLength(2);
    settle();
    await marking;
    await vi.runAllTimersAsync();
    expect(answers).toHaveLength(3);
    answers[2]!({ ...unread, items: [entry(1, { read: true })], unread: 0 });
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ unread: 0, loading: false });
    expect(feed.current().items[0]!.read).toBe(true);
  });

  it('loads the next page again when its answer was sent before a mark all read', async () => {
    const answers: Array<{ path: string; answer: (page: NotificationPage) => void }> = [];
    const client: NotificationClient = {
      async get<T>(path: string) {
        if (path.includes('/unread')) return { unread: 2, capped: false } as T;
        return new Promise<T>((resolve) => answers.push({ path, answer: (page) => resolve(structuredClone(page) as T) }));
      },
      operation: async () => undefined,
    };
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    answers[0]!.answer({ items: [entry(2)], unread: 2, unreadCapped: false, nextAfter: 'c1' });
    await vi.runAllTimersAsync();
    const more = feed.loadMore();
    await vi.runAllTimersAsync();
    await feed.markAllRead();
    answers[1]!.answer({ items: [entry(1)], unread: 2, unreadCapped: false, nextAfter: null });
    await vi.runAllTimersAsync();
    expect(answers).toHaveLength(3);
    expect(answers[2]!.path).toContain('after=c1');
    answers[2]!.answer({ items: [entry(1, { read: true })], unread: 0, unreadCapped: false, nextAfter: null });
    await more;
    expect(feed.current()).toMatchObject({ unread: 0, loading: false, more: false });
    expect(feed.current().items.map((item) => [item.id, item.read])).toEqual([
      [guid(2), true],
      [guid(1), true],
    ]);
  });

  // A feed on a list of `items`, whose reads and removals the test answers one by one.
  async function removing(items: NotificationItem[], nextAfter: string | null = null) {
    const unread = items.filter((item) => !item.read).length;
    const reads: Array<{ path: string; answer: (items: NotificationItem[], nextAfter?: string | null) => void }> = [];
    const removals: Array<{ path: string; settle: (error?: unknown) => void }> = [];
    const client: NotificationClient = {
      async get<T>(path: string) {
        if (path.includes('/unread')) return { unread, capped: false } as T;
        return new Promise<T>((resolve) =>
          reads.push({ path, answer: (found, next = null) => resolve(structuredClone({ items: found, unread: found.filter((item) => !item.read).length, unreadCapped: false, nextAfter: next }) as T) }),
        );
      },
      operation: (path) => new Promise((resolve, reject) => removals.push({ path, settle: (error) => (error ? reject(error) : resolve(undefined)) })),
    };
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    reads[0]!.answer(items, nextAfter);
    await vi.runAllTimersAsync();
    return { feed, reads, removals, shown: () => feed.current().items.map((item) => item.title) };
  }

  it('removes an item at once, and lowers the count only for an unread one', async () => {
    const { feed, reads, removals, shown } = await removing([entry(3), entry(2, { read: true }), entry(1)]);
    const read = feed.remove(guid(2));
    expect(shown()).toEqual(['Notice 3', 'Notice 1']);
    expect(feed.current().unread).toBe(2);
    const unread = feed.remove(guid(3));
    expect(shown()).toEqual(['Notice 1']);
    expect(feed.current().unread).toBe(1);
    expect(removals.map((removal) => removal.path)).toEqual([`/notifications/${guid(2)}/remove?scope=a`, `/notifications/${guid(3)}/remove?scope=a`]);
    for (const removal of removals) removal.settle();
    await Promise.all([read, unread]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 1']);
    expect(reads).toHaveLength(1);
  });

  it('puts a refused removal back in its place, whatever else left the list meanwhile, and reads the list again', async () => {
    const { feed, reads, removals, shown } = await removing([entry(4), entry(3), entry(2), entry(1)]);
    const refused = { code: 'Notifications.Mandatory', status: 409 };
    const one = feed.remove(guid(3));
    const two = feed.remove(guid(2));
    removals[0]!.settle(refused);
    await expect(one).rejects.toBe(refused);
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 1']);
    expect(feed.current().unread).toBe(3);
    expect(reads).toHaveLength(1);
    removals[1]!.settle();
    await two;
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(2);
    reads[1]!.answer([entry(4), entry(3), entry(1)]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 1']);
    // The last one goes back to the end.
    const last = feed.remove(guid(1));
    removals[2]!.settle(refused);
    await expect(last).rejects.toBe(refused);
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 1']);
  });

  // Two pages of two: 4 and 3 on the first, 2 and 1 on the second, 3 shown as read.
  async function twoPages() {
    const made = await removing([entry(4), entry(3, { read: true })], 'c1');
    const more = made.feed.loadMore();
    made.reads[1]!.answer([entry(2), entry(1)]);
    await more;
    return made;
  }

  it.each([
    ['a lost answer', { code: 'Bff.OutcomeUnknown', status: 503 }],
    ['a 404', { code: 'Notifications.NotFound', status: 404 }],
  ])('after %s the list read again replaces every page, so a removal that was made is not shown nor counted twice', async (_name, failure) => {
    const { feed, reads, removals, shown } = await twoPages();
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 2', 'Notice 1']);
    const removal = feed.remove(guid(2));
    removals[0]!.settle(failure);
    await expect(removal).rejects.toBe(failure);
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(3);
    // The host holds 4, 3 and 1: two are unread.
    reads[2]!.answer([entry(4), entry(3, { read: true })], 'c9');
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 4', 'Notice 3']);
    expect(feed.current()).toMatchObject({ unread: 1, more: true });
    const more = feed.loadMore();
    expect(reads[3]!.path).toContain('after=c9');
    reads[3]!.answer([entry(1)]);
    await more;
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 1']);
    // The pages loaded after that stay below the next first page, as always.
    void feed.refresh();
    reads[4]!.answer([entry(4), entry(3, { read: true })], 'c9');
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 1']);
  });

  it('puts two mandatory items of a later page back in their order, whichever is refused first, and keeps the page', async () => {
    const refused = { code: 'Notifications.Mandatory', status: 409 };
    for (const [first, second] of [[1, 2], [2, 1]] as const) {
      for (const answered of [[0, 1], [1, 0]] as const) {
        const { feed, reads, removals, shown } = await twoPages();
        const both = [feed.remove(guid(first)), feed.remove(guid(second))];
        for (const removal of both) removal.catch(() => undefined);
        for (const index of answered) removals[index]!.settle(refused);
        await Promise.allSettled(both);
        expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 2', 'Notice 1']);
        reads[2]!.answer([entry(4), entry(3, { read: true })], 'c9');
        await vi.runAllTimersAsync();
        expect(shown()).toEqual(['Notice 4', 'Notice 3', 'Notice 2', 'Notice 1']);
      }
    }
  });

  it('does not bring a removed item back with a list answer from before the removal', async () => {
    const { feed, reads, removals, shown } = await removing([entry(2), entry(1)]);
    void feed.refresh();
    void feed.refresh();
    await vi.runAllTimersAsync();
    const removal = feed.remove(guid(2));
    // One stale answer comes while the removal is in flight, the other after it.
    reads[1]!.answer([entry(2), entry(1)]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 1']);
    removals[0]!.settle();
    await removal;
    reads[2]!.answer([entry(2), entry(1)]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 1']);
    expect(reads).toHaveLength(5);
    for (const read of reads.slice(3)) read.answer([entry(1)]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 1']);
    expect(feed.current()).toMatchObject({ unread: 1, loading: false });
  });

  it('keeps the next page after a removal, and does not bring the item back with it', async () => {
    const { feed, reads, removals, shown } = await removing([entry(4), entry(3)], 'c1');
    const more = feed.loadMore();
    const removal = feed.remove(guid(3));
    removals[0]!.settle();
    await removal;
    reads[1]!.answer([entry(3), entry(2)], 'c2');
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 4']);
    expect(reads[2]!.path).toContain('after=c1');
    reads[2]!.answer([entry(2), entry(1)]);
    await more;
    expect(shown()).toEqual(['Notice 4', 'Notice 2', 'Notice 1']);
    expect(feed.current().more).toBe(false);
  });

  it('reads the list again when the last item shown is removed and others follow', async () => {
    const { feed, reads, removals, shown } = await removing([entry(2)], 'c1');
    const removal = feed.remove(guid(2));
    removals[0]!.settle();
    await removal;
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(2);
    expect(reads[1]!.path).not.toContain('after=');
    reads[1]!.answer([entry(1)]);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 1']);
    expect(feed.current().more).toBe(false);
    const last = feed.remove(guid(1));
    removals[1]!.settle();
    await last;
    await vi.runAllTimersAsync();
    expect(reads).toHaveLength(2);
  });

  it('lets a refused removal touch nothing of a scope chosen meanwhile, and empties on a 401', async () => {
    const { feed, reads, removals, shown } = await removing([entry(1)]);
    const refused = { code: 'Notifications.Mandatory', status: 409 };
    const old = feed.remove(guid(1));
    feed.setScope('b');
    await vi.runAllTimersAsync();
    reads[1]!.answer([entry(3), entry(2)]);
    await vi.runAllTimersAsync();
    removals[0]!.settle(refused);
    await expect(old).rejects.toBe(refused);
    await vi.runAllTimersAsync();
    expect(shown()).toEqual(['Notice 3', 'Notice 2']);
    expect(reads).toHaveLength(2);
    const ended = { code: 'Bff.SignInRequired', status: 401 };
    const nobody = feed.remove(guid(3));
    removals[1]!.settle(ended);
    await expect(nobody).rejects.toBe(ended);
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ items: [], unread: 0, counted: false, listed: false, error: ended });
    expect(reads).toHaveLength(2);
  });

  it('reads the count again after removing an item it does not hold', async () => {
    const { client, reads, writes } = fakeClient();
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.start();
    await vi.runAllTimersAsync();
    await feed.remove(guid(9));
    await vi.runAllTimersAsync();
    expect(writes).toEqual([{ path: `/notifications/${guid(9)}/remove`, body: {}, method: 'POST' }]);
    expect(reads).toEqual(['/api/notifications/unread', '/api/notifications/unread']);
  });

  it('marks all read in the scope', async () => {
    const { client, writes } = fakeClient({ '/api/notifications': { items: [entry(2), entry(1, { read: true })], unread: 1, unreadCapped: false, nextAfter: null } });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    await feed.markAllRead();
    expect(writes).toEqual([{ path: '/notifications/read-all', body: {}, method: 'POST' }]);
    expect(feed.current()).toMatchObject({ unread: 0, capped: false });
    expect(feed.current().items.every((item) => item.read)).toBe(true);
  });

  it('reads the count again after a failed mark instead of guessing it', async () => {
    const { client, reads, fail, setUnread } = fakeClient({ '/api/notifications': { items: [entry(1)], unread: 1, unreadCapped: false, nextAfter: null } });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    setUnread({ unread: 7, capped: false });
    fail.set(`/notifications/${guid(1)}/read`, { code: 'Bff.Unavailable', status: 503 });
    await expect(feed.markRead(guid(1))).rejects.toMatchObject({ code: 'Bff.Unavailable' });
    await vi.runAllTimersAsync();
    expect(reads.at(-1)).toBe('/api/notifications/unread');
    expect(feed.current()).toMatchObject({ unread: 7 });
    expect(feed.current().items[0]!.read).toBe(false);
  });

  it('lets a write that settles after a scope change touch nothing of the new scope', async () => {
    const answers: Record<string, NotificationPage> = {
      '/api/notifications?scope=a&limit=20': { items: [entry(1), entry(2)], unread: 2, unreadCapped: false, nextAfter: null },
      '/api/notifications?scope=b&limit=20': { items: [entry(3)], unread: 5, unreadCapped: false, nextAfter: null },
    };
    let settle!: (error?: unknown) => void;
    const reads: string[] = [];
    const client: NotificationClient = {
      async get<T>(path: string) {
        reads.push(path);
        if (path.includes('/unread')) return { unread: path.includes('scope=b') ? 5 : 2, capped: false } as T;
        return structuredClone(answers[path]) as T;
      },
      operation: () => new Promise((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve(undefined)))),
    };
    const feed = createNotificationFeed(client, { scope: 'a', page: fakePage() });
    feed.start();
    feed.showList();
    await vi.runAllTimersAsync();
    const marking = feed.markRead(guid(1));
    feed.setScope('b');
    await vi.runAllTimersAsync();
    const before = reads.length;
    settle({ code: 'Bff.Unavailable', status: 503 });
    await expect(marking).rejects.toMatchObject({ code: 'Bff.Unavailable' });
    await vi.runAllTimersAsync();
    expect(feed.current()).toMatchObject({ scope: 'b', unread: 5 });
    expect(feed.current().items.map((item) => [item.id, item.read])).toEqual([[guid(3), false]]);
    expect(reads.length).toBe(before);
    const all = feed.markAllRead();
    feed.setScope('a');
    await vi.runAllTimersAsync();
    settle();
    await all;
    expect(feed.current()).toMatchObject({ scope: 'a', unread: 2 });
    expect(feed.current().items.every((item) => !item.read)).toBe(true);
  });

  it('starts nothing when the live source refuses the scope, at start and at a scope change', async () => {
    const { client } = fakeClient();
    const page = fakePage();
    const hub = fakeHub();
    const feed = createNotificationFeed(client, { live: signalrLive(hub.build), page });
    expect(() => feed.start()).toThrow(TypeError);
    expect(page.listeners()).toBe(0);
    feed.setScope('a');
    const stop = feed.start();
    expect(page.listeners()).toBe(2);
    expect(() => feed.setScope(undefined)).toThrow(TypeError);
    expect(feed.current().scope).toBe('a');
    stop();
    expect(page.listeners()).toBe(0);
  });

  it('keeps a read failure as the error and clears it on the next good read', async () => {
    const { client, fail } = fakeClient();
    const feed = createNotificationFeed(client, { page: fakePage() });
    const refusal = { code: 'Bff.SignInRequired', status: 401 };
    fail.set('/api/notifications/unread', refusal);
    feed.start();
    await vi.runAllTimersAsync();
    expect(feed.current().error).toBe(refusal);
    await feed.refresh();
    expect(feed.current().error).toBeUndefined();
  });

  it('drops the answers of the old scope, watches the new one and stops everything at the last release', async () => {
    const { client } = fakeClient();
    const { live, started } = fakeLive();
    const page = fakePage();
    const feed = createNotificationFeed(client, { live, scope: 'a', page });
    const one = feed.start();
    const two = feed.start();
    expect(started).toHaveLength(1);
    feed.setScope('b');
    expect(started.map((record) => [record.scope, record.stopped])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    expect(feed.current()).toMatchObject({ scope: 'b', items: [], counted: false });
    one();
    one();
    expect(started[1]!.stopped).toBe(false);
    two();
    expect(started[1]!.stopped).toBe(true);
    expect(page.listeners()).toBe(0);
  });

  it('calls a store subscriber at once and after each change', async () => {
    const { client } = fakeClient();
    const feed = createNotificationFeed(client, { page: fakePage() });
    const seen: number[] = [];
    const off = feed.subscribe((state) => seen.push(state.unread));
    feed.start();
    await vi.runAllTimersAsync();
    off();
    expect(seen).toEqual([0, 3]);
  });

  it('refuses a missing client and a page size outside 1 to 50', () => {
    expect(() => createNotificationFeed(undefined as never)).toThrow(TypeError);
    expect(() => createNotificationFeed(fakeClient().client, { pageSize: 51 })).toThrow(TypeError);
  });
});

// A SignalR connection the test drives: Watch answers from `watch`, the helper events come from `build`.
function fakeHub(watch: () => Promise<unknown> = async () => undefined) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const invoked: unknown[][] = [];
  let events!: NotificationHubEvents;
  const state = { started: 0, stopped: 0, startFails: 0 };
  const connection: NotificationHubConnection = {
    async start() {
      state.started += 1;
      if (state.startFails > 0) {
        state.startFails -= 1;
        throw new Error('Failed to start');
      }
    },
    async stop() {
      state.stopped += 1;
    },
    on: (method, handler) => void handlers.set(method, handler),
    off: (method) => void handlers.delete(method),
    invoke: async (...args) => {
      invoked.push(args);
      return watch();
    },
  };
  const build = (given: NotificationHubEvents) => {
    events = given;
    return { connection, stop: () => connection.stop() };
  };
  return { build, handlers, invoked, state, events: () => events };
}

const hubError = (code: string) => new Error(`An unexpected error occurred invoking 'Watch' on the server. HubException: ${code}`);

describe('signalrLive', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const events = () => ({ notice: vi.fn(), connected: vi.fn() });

  it('starts, watches the scope, reports the connect and passes each notice of the inbox method', async () => {
    const hub = fakeHub();
    const seen = events();
    signalrLive(hub.build)('team:1', seen);
    await vi.runAllTimersAsync();
    expect(hub.state.started).toBe(1);
    expect(hub.invoked).toEqual([['Watch', 'team:1']]);
    expect(seen.connected).toHaveBeenCalledTimes(1);
    hub.handlers.get('inbox')!({ v: 1 });
    expect(seen.notice).toHaveBeenCalledTimes(1);
  });

  it('listens on another method name when told', async () => {
    const hub = fakeHub();
    signalrLive(hub.build, { method: 'changed' })('s', events());
    expect([...hub.handlers.keys()]).toEqual(['changed']);
  });

  it('sends Watch again after Notifications.Unavailable, never sooner than 2 s', async () => {
    let calls = 0;
    const hub = fakeHub(async () => {
      calls += 1;
      if (calls === 1) throw hubError('Notifications.Unavailable');
    });
    const seen = events();
    signalrLive(hub.build)('s', seen);
    await vi.advanceTimersByTimeAsync(1999);
    expect(hub.invoked).toHaveLength(1);
    expect(seen.connected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hub.invoked).toHaveLength(2);
    expect(seen.connected).toHaveBeenCalledTimes(1);
  });

  it('stops on Notifications.Denied and says why', async () => {
    const hub = fakeHub(async () => Promise.reject(hubError('Notifications.Denied')));
    const onStopped = vi.fn();
    signalrLive(hub.build, { onStopped })('s', events());
    await vi.runAllTimersAsync();
    expect(hub.state.stopped).toBe(1);
    expect(hub.handlers.size).toBe(0);
    expect(onStopped).toHaveBeenCalledWith('denied');
    hub.events().onReconnected();
    await vi.runAllTimersAsync();
    expect(hub.invoked).toHaveLength(1);
  });

  it('watches again after each reconnect of the helper, one Watch at a time', async () => {
    let release!: () => void;
    const hub = fakeHub(() => new Promise<void>((resolve) => (release = resolve)));
    const seen = events();
    signalrLive(hub.build)('s', seen);
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.invoked).toHaveLength(1);
    hub.events().onReconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.invoked).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.invoked).toHaveLength(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.connected).toHaveBeenCalledTimes(2);
  });

  it('starts again after a failed first start, and stops for good on a sign-out or when the helper gives up', async () => {
    const hub = fakeHub();
    hub.state.startFails = 1;
    const onStopped = vi.fn();
    signalrLive(hub.build, { onStopped })('s', events());
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.invoked).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(hub.state.started).toBe(2);
    expect(hub.invoked).toHaveLength(1);
    hub.events().onSignedOut();
    expect(onStopped).toHaveBeenCalledWith('signed-out');
    const other = fakeHub();
    signalrLive(other.build, { onStopped })('s', events());
    other.events().onFailed(new Error('gone'));
    expect(onStopped).toHaveBeenLastCalledWith('failed');
  });

  it('stops the connection and its handler on stop, and needs a scope', async () => {
    const hub = fakeHub();
    const handle = signalrLive(hub.build)('s', events());
    await vi.runAllTimersAsync();
    handle.stop();
    await vi.runAllTimersAsync();
    expect(hub.state.stopped).toBe(1);
    expect(hub.handlers.size).toBe(0);
    expect(() => signalrLive(fakeHub().build)(undefined, events())).toThrow(TypeError);
    expect(() => signalrLive(undefined as never)).toThrow(TypeError);
  });
});

// A connection that behaves as @microsoft/signalr's toward the realtime client helper: stop() closes it, which the
// helper hears through onclose.
function helperConnection(watch: () => Promise<unknown> = async () => undefined) {
  const closes: Array<(error?: Error) => void> = [];
  const counts = { starts: 0, stops: 0, prepares: 0 };
  const connection = {
    async start() {
      counts.starts += 1;
    },
    async stop() {
      counts.stops += 1;
      for (const close of closes) close(undefined);
    },
    on() {},
    off() {},
    invoke: async () => watch(),
    onclose: (callback: (error?: Error) => void) => void closes.push(callback),
    onreconnecting() {},
    onreconnected() {},
  };
  const build = (events: NotificationHubEvents) => {
    const options = realtimeConnectionOptions('notifications', {
      prepare: async () => ((counts.prepares += 1), { expiresAt: Date.now() + 120_000 }),
      restartDelaysMs: [10, 10, 10],
      renewBeforeMs: 0,
      jitterMs: 0,
      ...events,
    });
    options.attach(connection);
    return { connection, stop: options.stop };
  };
  return { build, counts, close: (error?: Error) => closes.forEach((close) => close(error)) };
}

describe('signalrLive with the realtime client helper', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('starts nothing again after stop: no restart after the close and no renewal', async () => {
    const hub = helperConnection();
    const handle = signalrLive(hub.build)('s', { notice() {}, connected() {} });
    await wait(30);
    expect(hub.counts.starts).toBe(1);
    handle.stop();
    await wait(200);
    expect(hub.counts.starts).toBe(1);
    expect(hub.counts.stops).toBeGreaterThanOrEqual(1);
  });

  it('starts nothing again after Notifications.Denied', async () => {
    const hub = helperConnection(async () => Promise.reject(hubError('Notifications.Denied')));
    const onStopped = vi.fn();
    signalrLive(hub.build, { onStopped })('s', { notice() {}, connected() {} });
    await wait(200);
    expect(onStopped).toHaveBeenCalledWith('denied');
    expect(hub.counts.starts).toBe(1);
    hub.close(new Error('Server closed'));
    await wait(100);
    expect(hub.counts.starts).toBe(1);
  });

  it('still starts again after a close it did not cause, and watches on the new start', async () => {
    let watches = 0;
    const hub = helperConnection(async () => void (watches += 1));
    signalrLive(hub.build)('s', { notice() {}, connected() {} });
    await wait(30);
    hub.close(new Error('Server closed'));
    await wait(200);
    expect(hub.counts.starts).toBe(2);
    expect(watches).toBe(2);
  });

  it('takes a helper stop that throws or answers no promise', async () => {
    const hub = fakeHub();
    const handle = signalrLive((events) => ({ ...hub.build(events), stop: () => { throw new Error('sync'); } }))('s', { notice() {}, connected() {} });
    await wait(10);
    expect(() => handle.stop()).not.toThrow();
    await wait(10);
  });

  it('refuses a build that does not answer the helper stop', () => {
    expect(() => signalrLive(() => ({}) as never)('s', { notice() {}, connected() {} })).toThrow(TypeError);
  });
});

// An EventSource the test drives: `emit` dispatches a named event, `readyState` is set by the test.
class FakeSource implements NotificationEventSource {
  static made: FakeSource[] = [];
  readyState = 0;
  closed = false;
  private listeners = new Map<string, Array<(event: Event) => void>>();
  constructor(readonly url: string) {
    FakeSource.made.push(this);
  }
  addEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type));
  }
}

describe('eventSourceLive', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSource.made = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens the stream with the scope and passes the open and each inbox event', () => {
    const seen = { notice: vi.fn(), connected: vi.fn() };
    eventSourceLive('/api/notifications/stream', { EventSource: FakeSource, page: fakePage() })('team:1', seen);
    const source = FakeSource.made[0]!;
    expect(source.url).toBe('/api/notifications/stream?scope=team%3A1');
    source.emit('open');
    source.emit('inbox');
    source.emit('inbox');
    expect(seen.connected).toHaveBeenCalledTimes(1);
    expect(seen.notice).toHaveBeenCalledTimes(2);
    eventSourceLive('/s?x=1', { EventSource: FakeSource, page: fakePage() })(undefined, seen);
    expect(FakeSource.made[1]!.url).toBe('/s?x=1');
  });

  it('closes on denied and opens again only at the next focus', () => {
    const page = fakePage();
    const onDenied = vi.fn();
    eventSourceLive('/stream', { EventSource: FakeSource, page, onDenied })('s', { notice: vi.fn(), connected: vi.fn() });
    FakeSource.made[0]!.emit('denied');
    expect(FakeSource.made[0]!.closed).toBe(true);
    expect(onDenied).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    expect(FakeSource.made).toHaveLength(1);
    page.focus();
    expect(FakeSource.made).toHaveLength(2);
    page.focus();
    expect(FakeSource.made).toHaveLength(2);
  });

  it('leaves a reconnecting stream to the browser and opens a failed one again after 1 to 2 s, then longer', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    eventSourceLive('/stream', { EventSource: FakeSource, page: fakePage() })('s', { notice: vi.fn(), connected: vi.fn() });
    const first = FakeSource.made[0]!;
    first.readyState = 0;
    first.emit('error');
    vi.advanceTimersByTime(60_000);
    expect(FakeSource.made).toHaveLength(1);
    first.readyState = 2;
    first.emit('error');
    vi.advanceTimersByTime(1998);
    expect(FakeSource.made).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(FakeSource.made).toHaveLength(2);
    const second = FakeSource.made[1]!;
    second.readyState = 2;
    second.emit('error');
    vi.advanceTimersByTime(3000);
    expect(FakeSource.made).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(FakeSource.made).toHaveLength(3);
    // An open resets the wait.
    FakeSource.made[2]!.emit('open');
    FakeSource.made[2]!.readyState = 2;
    FakeSource.made[2]!.emit('error');
    vi.advanceTimersByTime(2000);
    expect(FakeSource.made).toHaveLength(4);
  });

  it('stops for good, and refuses a stream path that is not local', () => {
    const page = fakePage();
    const handle = eventSourceLive('/stream', { EventSource: FakeSource, page })('s', { notice: vi.fn(), connected: vi.fn() });
    FakeSource.made[0]!.emit('denied');
    handle.stop();
    page.focus();
    expect(FakeSource.made).toHaveLength(1);
    expect(page.listeners()).toBe(0);
    expect(() => eventSourceLive('https://elsewhere.test/stream')).toThrow(TypeError);
    expect(() => eventSourceLive('//elsewhere.test/stream')).toThrow(TypeError);
  });

  it('does nothing where there is no EventSource (the server)', () => {
    const handle = eventSourceLive('/stream')('s', { notice: vi.fn(), connected: vi.fn() });
    expect(() => handle.stop()).not.toThrow();
  });
});

describe('backoff and failures', () => {
  it('waits half of the doubled base plus up to the other half, capped', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect([0, 1, 2, 5, 10].map((attempt) => backoff(attempt))).toEqual([1000, 2000, 4000, 30_000, 30_000]);
    vi.spyOn(Math, 'random').mockReturnValue(1);
    expect(backoff(10)).toBe(60_000);
    vi.restoreAllMocks();
  });

  it('names the catalog key of the inbox refusals', () => {
    expect(notificationErrorKey({ code: 'Notifications.Mandatory' })).toBe('kit.notifications.mandatory_refused');
    expect(notificationErrorKey({ code: 'Bff.RouteRejected' })).toBe('kit.notifications.not_found');
    expect(notificationErrorKey({ code: 'Bff.SignInRequired' })).toBe('kit.notifications.sign_in');
    expect(notificationErrorKey({ code: 'Other' })).toBeUndefined();
    expect(notificationErrorKey(new Error('x'))).toBeUndefined();
  });
});

describe('the inbox of one person', () => {
  const firstPerson = '11111111-1111-4111-8111-111111111111';
  const nextPerson = '22222222-2222-4222-8222-222222222222';
  const signInRequired = () => Object.assign(new Error('401'), { code: 'Bff.SignInRequired', status: 401 });
  const first = (items: NotificationItem[], nextAfter: string | null = null): NotificationPage => ({ items, unread: items.length, unreadCapped: false, nextAfter });
  const titles = (feed: ReturnType<typeof createNotificationFeed>) => feed.current().items.map((item) => item.title);

  // The presentation client over a BFF whose person the test changes. `held` keeps reads waiting until `answer`.
  function bff(pages: Record<string, NotificationPage>) {
    let person: string | null = firstPerson;
    let waiting: Array<() => void> = [];
    const switches = { held: false };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const state = () => (person ? { status: 'authenticated', identity: { userId: person }, csrf: 't' } : { status: 'anonymous', csrf: 't' });
    const client = createClient({
      fetch: async (input, init) => {
        const path = String(input);
        if (path.startsWith('/api/state')) return json(state());
        if (init?.method === 'POST') {
          person = path === '/api/logout' ? null : nextPerson;
          return json({ state: state() });
        }
        if (!person) return json({ code: 'Bff.SignInRequired', source: 'bff' }, 401);
        const page = pages[person];
        const body = path.includes('/unread') ? { unread: page!.unread, capped: false } : path.includes('after=') ? first([entry(1)]) : page;
        if (switches.held) await new Promise<void>((resolve) => waiting.push(resolve));
        return json(body);
      },
    });
    return {
      client,
      switches,
      become: (next: string | null) => (person = next),
      answer: () => {
        switches.held = false;
        for (const resolve of waiting.splice(0)) resolve();
      },
    };
  }
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it('empties the list and the count as soon as the client signs the person out, pages loaded with load more included', async () => {
    const { client } = bff({ [firstPerson]: first([entry(3), entry(2)], 'c1') });
    const feed = createNotificationFeed(client, { page: fakePage() });
    const stop = feed.start();
    feed.showList();
    await settle();
    await feed.loadMore();
    expect(titles(feed)).toEqual(['Notice 3', 'Notice 2', 'Notice 1']);
    await client.operation('/logout');
    expect(feed.current()).toMatchObject({ items: [], unread: 0, counted: false, listed: false, more: false });
    stop();
  });

  it('shows the next person none of the previous items, a late answer included', async () => {
    const { client, switches, answer } = bff({ [firstPerson]: first([entry(3), entry(2)], 'c1'), [nextPerson]: first([entry(9)], 'c9') });
    const feed = createNotificationFeed(client, { page: fakePage() });
    await client.state();
    const stop = feed.start();
    feed.showList();
    await settle();
    await feed.loadMore();
    switches.held = true;
    const late = feed.refresh();
    await settle();
    await client.operation('/logout');
    switches.held = false;
    await client.operation('/login/password');
    await settle();
    answer();
    await late;
    await settle();
    expect(titles(feed)).toEqual(['Notice 9']);
    stop();
  });

  it('empties at once when a read that does not renew the session finds another person, and reads for them once', async () => {
    const { client, become, switches, answer } = bff({ [firstPerson]: first([entry(3), entry(2)]), [nextPerson]: first([entry(9)]) });
    await client.state();
    const feed = createNotificationFeed(client, { page: fakePage() });
    const stop = feed.start();
    feed.showList();
    await settle();
    expect(titles(feed)).toEqual(['Notice 3', 'Notice 2']);
    let emptied = 0;
    feed.subscribe((state) => (emptied += Number(!state.listed && !state.loading)));
    emptied = 0;
    become(nextPerson);
    switches.held = true;
    await client.state({ renew: false });
    expect(feed.current()).toMatchObject({ items: [], unread: 0, counted: false });
    answer();
    await settle();
    expect(titles(feed)).toEqual(['Notice 9']);
    // The same person again, by any read, is no news.
    await client.state({ renew: false });
    await client.state();
    await settle();
    expect([titles(feed), emptied]).toEqual([['Notice 9'], 1]);
    // The person of the page is back: what the other one had is gone as well.
    become(firstPerson);
    await client.state({ renew: false });
    expect(titles(feed)).toEqual([]);
    await settle();
    expect(titles(feed)).toEqual(['Notice 3', 'Notice 2']);
    stop();
  });

  it('empties when the other person signed out again', async () => {
    const { client, become } = bff({ [firstPerson]: first([entry(3)]), [nextPerson]: first([entry(9)]) });
    await client.state();
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.showList();
    await settle();
    become(nextPerson);
    await client.state({ renew: false });
    await settle();
    expect(titles(feed)).toEqual(['Notice 9']);
    become(null);
    await client.state();
    expect(titles(feed)).toEqual([]);
  });

  it('catches up with a change of person it had nobody watching for', async () => {
    const { client } = bff({ [firstPerson]: first([entry(3)]) });
    const feed = createNotificationFeed(client, { page: fakePage() });
    await client.state();
    await feed.refresh();
    expect(feed.current()).toMatchObject({ unread: 1, counted: true });
    await client.operation('/logout');
    expect(feed.current()).toMatchObject({ unread: 0, counted: false });
  });

  it('empties on a 401 read, for a sign-out the client did not see', async () => {
    const { client, become } = bff({ [firstPerson]: first([entry(3)]) });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.showList();
    await settle();
    become(null);
    await feed.refresh();
    expect(feed.current()).toMatchObject({ items: [], unread: 0, counted: false, listed: false });
    expect(notificationErrorKey(feed.current().error)).toBe('kit.notifications.sign_in');
  });

  it('keeps no older page under a first page that shares nothing with what is shown', async () => {
    const { client, become } = bff({ [firstPerson]: first([entry(3), entry(2)], 'c1'), [nextPerson]: first([entry(9)], 'c9') });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.showList();
    await settle();
    await feed.loadMore();
    become(nextPerson);
    await feed.refresh();
    expect(titles(feed)).toEqual(['Notice 9']);
  });

  it('empties on a mark that answers 401', async () => {
    const { client, fail } = fakeClient({ '/api/notifications': first([entry(2), entry(1)]) });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.showList();
    await settle();
    const refused = signInRequired();
    fail.set(`/notifications/${guid(2)}/read`, refused);
    await expect(feed.markRead(guid(2))).rejects.toBe(refused);
    expect(feed.current()).toMatchObject({ items: [], unread: 0, counted: false });
  });

  it.each([
    ['an access policy refusal', Object.assign(new Error('403'), { code: 'Authentication.AccessDenied', status: 403 })],
    ['a network failure', Object.assign(new Error('offline'), { code: 'Bff.NetworkFailure', status: 0 })],
  ])('keeps the items of the same person on %s', async (_, error) => {
    const { client, fail } = fakeClient({ '/api/notifications': first([entry(2), entry(1)]) });
    const feed = createNotificationFeed(client, { page: fakePage() });
    feed.showList();
    await settle();
    fail.set('/api/notifications', error);
    await feed.refresh();
    expect(feed.current()).toMatchObject({ unread: 2, listed: true, error });
    expect(titles(feed)).toEqual(['Notice 2', 'Notice 1']);
  });
});
