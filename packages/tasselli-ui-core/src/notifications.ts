// The notification inbox in the browser: the feed the bell and the inbox read, the two live sources that tell it when
// to read again, and the browser's own link check. Plain TypeScript; the browser globals (document, window,
// EventSource) are read only inside functions, so the module loads on the server and in workerd.
import type { KitMessageKey } from './messages.js';

/** A notification as the BFF answers it (`createNotifications` of `@tasselli/sveltekit-bff/notifications`). */
export interface NotificationItem {
  id: string;
  type: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  text: string;
  /** A local path or an allowlisted https URL the BFF checked; null when there is none. */
  link: string | null;
  locale: string;
  /** ISO 8601. */
  createdAt: string;
  read: boolean;
}

export interface NotificationPage {
  items: NotificationItem[];
  unread: number;
  unreadCapped: boolean;
  nextAfter: string | null;
}

export type NotificationSetting = 'on' | 'off' | 'immediate' | 'daily' | 'weekly';
export type NotificationChannel = 'inApp' | 'mail' | 'push';

export interface NotificationTypePreference {
  type: string;
  category: string | null;
  mandatory: boolean;
  /** `push` is there only for a type that allows it, from the Tasselli release after 0.40.0. */
  channels: { inApp: NotificationSetting; mail: NotificationSetting; push?: 'on' | 'off' };
}

export interface NotificationPreferences {
  /** `hour` 0 to 23 and `weekday` 1 (Monday) to 7 (Sunday), in the person's directory time zone. */
  digest: { enabled: boolean; hour: number; weekday: number };
  types: NotificationTypePreference[];
}

export interface NotificationScopeChoice {
  scope: string;
  label: string;
}

/**
 * The part of the presentation client (`createClient()` of `/client`) the notification screens call; the client
 * satisfies it as is. `get` takes the full path, `apiBase` included; `operation` adds `apiBase` itself and sends the
 * CSRF token. Writes answer 204, so their answer is not read.
 */
export interface NotificationClient {
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  operation(path: string, body?: unknown, options?: { method?: 'POST' | 'PUT' }): Promise<unknown>;
}

/** What a live source tells the feed. */
export interface NotificationLiveEvents {
  /** Something changed in the inbox. The notice says nothing more: the feed reads again. */
  notice(): void;
  /** The source is watching, the first time or again: notices sent while it was down are lost, so read again. */
  connected(): void;
}

/** A running live source; `stop` ends it for good. */
export interface NotificationLiveHandle {
  stop(): void;
}

/** Starts a live source for a scope (`undefined`: the scope the BFF's callback picks). */
export type NotificationLive = (scope: string | undefined, events: NotificationLiveEvents) => NotificationLiveHandle;

/** The part of `document` and `window` the feed and the live sources watch; tests pass their own. */
export interface NotificationPageEvents {
  /** False while the page is hidden (a background tab). */
  visible(): boolean;
  /** Calls `listener` when the page is shown again; answers the function that stops listening. */
  onVisible(listener: () => void): () => void;
  /** Calls `listener` when the window gets focus; answers the function that stops listening. */
  onFocus(listener: () => void): () => void;
}

/** The page of the browser, or a page that never changes where there is none (the server, workerd). */
export function browserPageEvents(): NotificationPageEvents {
  const doc = (globalThis as { document?: Document }).document;
  const win = (globalThis as { window?: Window }).window;
  return {
    visible: () => doc?.visibilityState !== 'hidden',
    onVisible(listener) {
      if (!doc) return () => {};
      const handle = () => {
        if (doc.visibilityState !== 'hidden') listener();
      };
      doc.addEventListener('visibilitychange', handle);
      return () => doc.removeEventListener('visibilitychange', handle);
    },
    onFocus(listener) {
      if (!win) return () => {};
      win.addEventListener('focus', listener);
      return () => win.removeEventListener('focus', listener);
    },
  };
}

export interface NotificationFeedOptions {
  /** The source that says when to read again. Without one the feed reads on start, on focus and when shown again. */
  live?: NotificationLive | undefined;
  /**
   * The scope to read, sent as `?scope=`; the product's `scope` callback on the server admits it or not. Default none:
   * the callback picks.
   */
  scope?: string | undefined;
  /** After a notice or a reconnect the feed waits a random 0 to `spreadMs` before it reads, so watchers spread their reads. Default 2000. */
  spreadMs?: number;
  /**
   * Where the BFF mounts its API, for the reads. Default `/api`. The writes go through the client's `operation`, which
   * adds the client's own `apiBase`: give both the same value.
   */
  apiBase?: string;
  /** Items per page, 1 to 50. Default 20. */
  pageSize?: number;
  /** Default: the browser's document and window. */
  page?: NotificationPageEvents;
}

export interface NotificationFeedState {
  /** The items read so far, newest first. Empty until a list reads them. */
  readonly items: readonly NotificationItem[];
  readonly unread: number;
  /** True when there are more unread items than `unread` counts (999). */
  readonly capped: boolean;
  /** True once a count arrived. */
  readonly counted: boolean;
  /** True once the first page arrived. */
  readonly listed: boolean;
  /** A list read is in flight. */
  readonly loading: boolean;
  /** True while there is a page after the items. */
  readonly more: boolean;
  /** The failure of the last read, cleared by the next read that succeeds. */
  readonly error: unknown;
  readonly scope: string | undefined;
}

export interface NotificationFeed {
  /** The Svelte store contract: calls `listener` now and after each change; answers the function that stops it. */
  subscribe(listener: (state: NotificationFeedState) => void): () => void;
  /** The state now. */
  current(): NotificationFeedState;
  /**
   * Starts reading: the count now, the live source, focus and visibility. Several callers may start one feed; answers
   * the function that releases this start, and the feed stops when the last one is released. Call it in the browser
   * only (`onMount`).
   */
  start(): () => void;
  /**
   * The list is on screen (the open bell, the inbox page): it is read now and after each notice, not only the count.
   * Answers the function that says it is gone.
   */
  showList(): () => void;
  /** Reads the count, and the list while it is shown. */
  refresh(): Promise<void>;
  /** Reads the next page. */
  loadMore(): Promise<void>;
  /** Marks one item read. Throws the failure, after putting the item back as it was. */
  markRead(id: string): Promise<void>;
  /**
   * Takes one item out of the inbox for good, which counts as reading it. Throws the failure, after putting the item back
   * in its place. Needs the Tasselli release after 0.40.0 and the `remove` route of the BFF.
   */
  remove(id: string): Promise<void>;
  /** Marks every item of the scope read. Throws the failure. */
  markAllRead(): Promise<void>;
  /** Reads another scope: the items go, the live source watches the new scope. */
  setScope(scope: string | undefined): void;
}

// What the presentation client of this Kit version says about its person, read structurally: `changes` counts the times
// the person became another one or nobody. A client without it keeps the inbox until a read answers 401.
interface PersonWatch {
  changes(): number;
  watch(listener: (signedIn: boolean) => void): () => void;
}
const personKey = Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person');

const unauthorized = (error: unknown) => typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 401;

const empty: NotificationFeedState = { items: [], unread: 0, capped: false, counted: false, listed: false, loading: false, more: false, error: undefined, scope: undefined };

/**
 * The inbox state the bell and the inbox read. It reads the count on start, on focus, when the page is shown again and
 * after a notice or a reconnect of the live source (after a random wait of up to `spreadMs`, many notices making one
 * read); the list only while one is shown. While the page is hidden it reads nothing and catches up when shown. The
 * items and the count belong to one person: they go when a read or a mark answers 401, and when the presentation client
 * sees that the person changed or signed out.
 */
export function createNotificationFeed(client: NotificationClient, options: NotificationFeedOptions = {}): NotificationFeed {
  if (!client || typeof client.get !== 'function' || typeof client.operation !== 'function') throw new TypeError('createNotificationFeed needs the client.');
  const apiBase = options.apiBase ?? '/api';
  const spreadMs = Math.max(0, options.spreadMs ?? 2000);
  const pageSize = options.pageSize ?? 20;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) throw new TypeError('pageSize is a whole number from 1 to 50.');
  let state: NotificationFeedState = { ...empty, scope: options.scope };
  const listeners = new Set<(state: NotificationFeedState) => void>();
  let starts = 0;
  let viewers = 0;
  // Every scope change starts a new generation: an answer of an older one is dropped.
  let generation = 0;
  // A read answered while a write of the scope was in flight, or sent before one that has ended, may predate it.
  // Such an answer is dropped: read again at once when no write is in flight, else when the last one ends.
  let writes = 0;
  let inflight = 0;
  let behind = false;
  let moreBehind = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A read the hidden page skipped: it runs when the page is shown again.
  let stale = false;
  let live: NotificationLiveHandle | undefined;
  let unlisten: Array<() => void> = [];
  let page: NotificationPageEvents | undefined;
  // The cursor of the page after the items, and whether a load more read past the first page.
  let after: string | null = null;
  let deep = false;
  // A removal failed without saying whether it was made: the next list read replaces every page, not only the first.
  let doubtful = false;
  // The ids as they stood before the first of the removals in flight: no list answer is taken meanwhile, so an item that
  // comes back finds its place here, the others that left included.
  let order: string[] | undefined;

  const set = (next: Partial<NotificationFeedState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener(state);
  };

  const person = (client as { [personKey]?: PersonWatch })[personKey];
  let seen = person?.changes() ?? 0;
  let unwatch: (() => void) | undefined;

  // Drops everything read so far, the reads and writes in flight included.
  function forget(next: Partial<NotificationFeedState>) {
    generation += 1;
    after = null;
    deep = false;
    doubtful = false;
    order = undefined;
    inflight = 0;
    behind = false;
    moreBehind = false;
    set({ ...empty, ...next });
  }

  // Forgets when the client saw another person, or nobody, since the last look.
  function changed(): boolean {
    if (!person || person.changes() === seen) return false;
    seen = person.changes();
    forget({ scope: state.scope });
    return true;
  }

  // Watches the person while someone uses the feed; `release` ends it once nobody does.
  function watchPerson() {
    changed();
    unwatch ??= person?.watch((signedIn) => {
      if (changed() && signedIn && (starts > 0 || viewers > 0)) void refresh();
    });
  }

  function release() {
    if (starts > 0 || viewers > 0 || listeners.size > 0) return;
    unwatch?.();
    unwatch = undefined;
  }

  // A read that failed: a 401 says these items are nobody's to see any more; any other failure keeps them.
  function failed(at: number, error: unknown) {
    changed();
    if (at !== generation) return;
    if (unauthorized(error)) forget({ scope: state.scope, error });
    else set({ loading: false, error });
  }

  const query = (extra: Record<string, string> = {}) => {
    const params = new URLSearchParams();
    if (state.scope !== undefined) params.set('scope', state.scope);
    for (const [name, value] of Object.entries(extra)) params.set(name, value);
    const text = params.toString();
    return text ? `?${text}` : '';
  };

  async function readCount(): Promise<void> {
    changed();
    const at = generation;
    const wrote = writes;
    try {
      const answer = await client.get<{ unread: number; capped: boolean }>(`${apiBase}/notifications/unread${query()}`);
      changed();
      if (at !== generation) return;
      if (inflight > 0) {
        behind = true;
        return;
      }
      if (wrote !== writes) return readCount();
      set({ unread: answer.unread, capped: answer.capped, counted: true, error: undefined });
    } catch (error) {
      changed();
      if (at !== generation) return;
      if (unauthorized(error)) forget({ scope: state.scope, error });
      else set({ error });
    }
  }

  // The first page again: new items go on top; after a load more, the older pages stay below it.
  async function readList(): Promise<void> {
    changed();
    const at = generation;
    const wrote = writes;
    set({ loading: true });
    try {
      const answer = await client.get<NotificationPage>(`${apiBase}/notifications${query({ limit: String(pageSize) })}`);
      changed();
      if (at !== generation) return;
      if (inflight > 0) {
        behind = true;
        set({ loading: false });
        return;
      }
      if (wrote !== writes) return readList();
      const fresh = new Set(answer.items.map((item) => item.id));
      const oldest = Date.parse(answer.items.at(-1)?.createdAt ?? '');
      // Older pages stay only under a first page that still holds one of the items: with none in common they may be
      // of another inbox, or leave a gap.
      const keep = deep && !doubtful && answer.nextAfter !== null && Number.isFinite(oldest) && state.items.some((item) => fresh.has(item.id));
      const kept = keep ? state.items.filter((item) => !fresh.has(item.id) && Date.parse(item.createdAt) <= oldest) : [];
      if (!keep) {
        deep = false;
        after = answer.nextAfter;
      }
      doubtful = false;
      set({
        items: [...answer.items, ...kept],
        unread: answer.unread,
        capped: answer.unreadCapped,
        counted: true,
        listed: true,
        loading: false,
        more: keep ? state.more : answer.nextAfter !== null,
        error: undefined,
      });
    } catch (error) {
      failed(at, error);
    }
  }

  async function loadMore(): Promise<void> {
    changed();
    if (!state.more || after === null || state.loading) return;
    const at = generation;
    const wrote = writes;
    set({ loading: true });
    try {
      const answer = await client.get<NotificationPage>(`${apiBase}/notifications${query({ after: after, limit: String(pageSize) })}`);
      changed();
      if (at !== generation) return;
      if (inflight > 0 || wrote !== writes) {
        set({ loading: false });
        if (inflight > 0) moreBehind = true;
        else return loadMore();
        return;
      }
      const known = new Set(state.items.map((item) => item.id));
      after = answer.nextAfter;
      deep = true;
      set({ items: [...state.items, ...answer.items.filter((item) => !known.has(item.id))], unread: answer.unread, capped: answer.unreadCapped, more: answer.nextAfter !== null, loading: false, error: undefined });
    } catch (error) {
      failed(at, error);
    }
  }

  // A write ends: the reads dropped while writes were in flight run once the last one ends.
  function ended(at: number) {
    if (at !== generation) return;
    inflight -= 1;
    writes += 1;
    if (inflight === 0) order = undefined;
    if (inflight > 0 || !(behind || moreBehind)) return;
    const more = moreBehind && viewers > 0;
    behind = false;
    moreBehind = false;
    void refresh().then(() => (more && page?.visible() !== false ? loadMore() : undefined));
  }

  async function refresh() {
    changed();
    if (page && !page.visible()) {
      stale = true;
      return;
    }
    stale = false;
    await (viewers > 0 ? readList() : readCount());
  }

  // Many notices within the wait make one read.
  function soon() {
    if (timer !== undefined || starts === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, Math.random() * spreadMs);
  }

  // Starts the live source of a scope; a source that refuses the scope (signalrLive without one) throws here,
  // before the caller changed anything.
  function watching(scope: string | undefined): NotificationLiveHandle | undefined {
    return options.live ? options.live(scope, { notice: soon, connected: soon }) : undefined;
  }

  function stopAll() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    live?.stop();
    live = undefined;
    for (const stop of unlisten) stop();
    unlisten = [];
  }

  return {
    subscribe(listener) {
      watchPerson();
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
        release();
      };
    },
    current: () => {
      changed();
      return state;
    },
    start() {
      watchPerson();
      if (starts === 0) {
        live = watching(state.scope);
        starts = 1;
        page = options.page ?? browserPageEvents();
        unlisten = [page.onFocus(() => void refresh()), page.onVisible(() => (stale ? void refresh() : undefined))];
        void refresh();
      } else starts += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        starts -= 1;
        if (starts === 0) stopAll();
        release();
      };
    },
    showList() {
      watchPerson();
      viewers += 1;
      void readList();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        viewers -= 1;
        release();
      };
    },
    refresh,
    loadMore,
    // A write answers for the scope it was sent in: after a scope change its outcome touches nothing.
    async markRead(id) {
      changed();
      const at = generation;
      const before = state.items.find((item) => item.id === id);
      if (before?.read) return;
      if (before) set({ items: state.items.map((item) => (item.id === id ? { ...item, read: true } : item)), unread: Math.max(0, state.unread - 1) });
      inflight += 1;
      try {
        await client.operation(`/notifications/${encodeURIComponent(id)}/read${query()}`, {});
        ended(at);
        if (!before && at === generation) void readCount();
      } catch (error) {
        ended(at);
        changed();
        if (at === generation && unauthorized(error)) forget({ scope: state.scope, error });
        else if (at === generation) {
          // Not read after all: the item shows unread again and the count comes from the BFF, not from arithmetic.
          if (before) set({ items: state.items.map((item) => (item.id === id ? { ...item, read: false } : item)) });
          void readCount();
        }
        throw error;
      }
    },
    async remove(id) {
      changed();
      const at = generation;
      const before = state.items.find((item) => item.id === id);
      const counted = before && !before.read ? 1 : 0;
      const places = (order ??= state.items.map((item) => item.id));
      if (before) set({ items: state.items.filter((item) => item.id !== id), unread: Math.max(0, state.unread - counted) });
      inflight += 1;
      try {
        await client.operation(`/notifications/${encodeURIComponent(id)}/remove${query()}`, {});
        // Read again when the count is not known from the item, or when the pages read so far are empty and others follow.
        if (at === generation && (!before || (state.items.length === 0 && state.more))) behind = true;
        ended(at);
      } catch (error) {
        changed();
        if (at === generation && unauthorized(error)) forget({ scope: state.scope, error });
        else if (at === generation) {
          if (before) {
            const next = state.items.findIndex((item) => places.indexOf(item.id) > places.indexOf(id));
            const place = next === -1 ? state.items.length : next;
            set({ items: [...state.items.slice(0, place), before, ...state.items.slice(place)], unread: state.unread + counted });
          }
          // Only a mandatory item is surely still there. Any other failure may hide a removal that was made, or an item that
          // is gone: the BFF says what the inbox holds.
          if ((error as { code?: unknown } | null)?.code !== 'Notifications.Mandatory') doubtful = true;
          behind = true;
        }
        ended(at);
        throw error;
      }
    },
    async markAllRead() {
      changed();
      const at = generation;
      inflight += 1;
      try {
        await client.operation(`/notifications/read-all${query()}`, {});
      } catch (error) {
        ended(at);
        changed();
        if (at === generation && unauthorized(error)) forget({ scope: state.scope, error });
        throw error;
      }
      changed();
      if (at === generation) set({ items: state.items.map((item) => (item.read ? item : { ...item, read: true })), unread: 0, capped: false });
      ended(at);
    },
    setScope(scope) {
      if (scope === state.scope) return;
      const next = starts > 0 ? watching(scope) : undefined;
      live?.stop();
      live = next;
      forget({ scope });
      if (starts === 0) return;
      void (viewers > 0 ? readList() : readCount());
    },
  };
}

/** A wait of `base` doubled per attempt up to `max`, of which the second half is random. */
export function backoff(attempt: number, base = 2000, max = 60_000): number {
  const full = Math.min(max, base * 2 ** Math.max(0, attempt));
  return full / 2 + Math.random() * (full / 2);
}

/** The hub error that stops watching: the scope has no reader for this person (NT 10.1). */
export const notificationsDeniedCode = 'Notifications.Denied';
/** The hub error after which `Watch` is sent again: the reader port failed, or a second `Watch` came within 2 s. */
export const notificationsUnavailableCode = 'Notifications.Unavailable';

/** The part of a `@microsoft/signalr` HubConnection `signalrLive` calls. */
export interface NotificationHubConnection {
  start(): Promise<void>;
  stop(): Promise<void>;
  on(method: string, handler: (...args: unknown[]) => void): void;
  off(method: string, handler: (...args: unknown[]) => void): void;
  invoke(method: string, ...args: unknown[]): Promise<unknown>;
}

/**
 * What `build` answers: the built connection, attached to the realtime client helper, and the helper's `stop` (of the
 * options `realtimeConnectionOptions` returned), which ends the connection, its renewal timer and its restarts.
 */
export interface NotificationHubBuild {
  connection: NotificationHubConnection;
  stop(): void | Promise<void>;
}

/**
 * Pass these to the realtime client helper (`realtimeConnectionOptions(hub, { prepare, ...events })` of the
 * presentation package's `/realtime-client`), so the source knows when the helper connected again, signed out or gave
 * up.
 */
export interface NotificationHubEvents {
  onReconnected(): void;
  onSignedOut(): void;
  onFailed(error: unknown): void;
}

export interface SignalrLiveOptions {
  /** The client method the hub sends a notice to. Default `inbox`. */
  method?: string;
  /** Called when watching stopped for good: `denied` (the hub refused the scope), `signed-out` or `failed`. */
  onStopped?: (reason: 'denied' | 'signed-out' | 'failed') => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : typeof error === 'string' ? error : '');

/**
 * The relay source: a SignalR connection to the notification hub through the BFF. `build` gets the events for the
 * realtime client helper and answers the built connection, already attached to the helper, with the helper's `stop`.
 * After every connect the source calls `Watch(scope)`; `Notifications.Unavailable` sends it again after a growing wait
 * of at least 2 s. `Notifications.Denied`, a sign-out, a helper that gave up and `stop()` end it through the helper's
 * `stop`, so neither the helper's restart after a close nor its renewal timer starts it again. The scope is required:
 * the hub has no default.
 */
export function signalrLive(build: (events: NotificationHubEvents) => NotificationHubBuild, options: SignalrLiveOptions = {}): NotificationLive {
  if (typeof build !== 'function') throw new TypeError('signalrLive needs build, the function that builds the hub connection.');
  const method = options.method ?? 'inbox';
  return (scope, events) => {
    if (typeof scope !== 'string' || scope === '') throw new TypeError('signalrLive needs the scope the feed reads: the hub has no default.');
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watching = false;
    let again = false;
    let attempt = 0;
    const handler = () => events.notice();

    const end = (reason: 'denied' | 'signed-out' | 'failed') => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      connection.off(method, handler);
      void halt().catch(() => undefined);
      options.onStopped?.(reason);
    };

    const later = (run: () => void) => {
      if (timer !== undefined) clearTimeout(timer);
      // The hub refuses a second Watch within 2 s: never sooner than that.
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, 2000 + backoff(attempt++, 1000, 58_000));
    };

    // One Watch at a time; a connect during one runs another after it, on the new connection.
    async function watch() {
      if (stopped) return;
      if (watching) {
        again = true;
        return;
      }
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      watching = true;
      again = false;
      try {
        await connection.invoke('Watch', scope);
        attempt = 0;
        if (!stopped) events.connected();
      } catch (error) {
        const message = messageOf(error);
        if (message.includes(notificationsDeniedCode)) end('denied');
        else if (message.includes(notificationsUnavailableCode) && !again) later(() => void watch());
        // Anything else: the connection dropped, and its reconnect watches again.
      } finally {
        watching = false;
      }
      if (again && !stopped) void watch();
    }

    async function begin() {
      try {
        await connection.start();
        attempt = 0;
        await watch();
      } catch {
        // A failed first start: the helper only restarts a connection that was open, so try again here. A sign-out
        // during the prepare has already stopped the source.
        if (!stopped) later(() => void begin());
      }
    }

    const built = build({
      onReconnected: () => void watch(),
      onSignedOut: () => end('signed-out'),
      onFailed: () => end('failed'),
    });
    if (!built || typeof built.stop !== 'function' || !built.connection) throw new TypeError('build answers { connection, stop }: the connection and the stop of the realtime helper options.');
    const { connection } = built;
    // A stop that throws or answers no promise still ends here, never in the caller.
    const halt = () => Promise.resolve().then(() => built.stop());
    connection.on(method, handler);
    void begin();
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        connection.off(method, handler);
        void halt().catch(() => undefined);
      },
    };
  };
}

/** The part of the browser's `EventSource` `eventSourceLive` uses. */
export interface NotificationEventSource {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export interface EventSourceLiveOptions {
  /** Default the browser's `EventSource`. */
  EventSource?: new (url: string) => NotificationEventSource;
  /** Default the browser's window focus. */
  page?: Pick<NotificationPageEvents, 'onFocus'>;
  /** Called on `denied`: the stream refused the session or the scope. The source waits for the next focus. */
  onDenied?: () => void;
}

/**
 * The fallback source: the BFF's notification stream (`event: inbox` per notice, `event: denied` when the session or
 * the scope is refused, a heartbeat, and `retry`). `url` is the stream route, for example `/api/notifications/stream`;
 * the scope is added as `?scope=`. The browser reconnects an ended stream after the server's `retry`; a stream that
 * failed for good (an error answer) opens again after a wait of 2 s doubling up to 60 s, half of it random. `denied`
 * closes it until the window gets focus.
 */
export function eventSourceLive(url: string, options: EventSourceLiveOptions = {}): NotificationLive {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) throw new TypeError('eventSourceLive needs the local path of the stream route.');
  return (scope, events) => {
    // workerd has an EventSource too: only a browser page opens the stream by default.
    const browser = globalThis as { window?: unknown; EventSource?: new (url: string) => NotificationEventSource };
    const Found = options.EventSource ?? (browser.window === undefined ? undefined : browser.EventSource);
    if (!Found) return { stop() {} };
    const Source = Found;
    const page = options.page ?? browserPageEvents();
    const target = scope === undefined ? url : `${url}${url.includes('?') ? '&' : '?'}scope=${encodeURIComponent(scope)}`;
    let source: NotificationEventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unfocus: (() => void) | undefined;
    let stopped = false;
    let attempt = 0;

    function open() {
      if (stopped) return;
      const current = new Source(target);
      source = current;
      current.addEventListener('open', () => {
        if (source !== current) return;
        attempt = 0;
        events.connected();
      });
      current.addEventListener('inbox', () => {
        if (source === current) events.notice();
      });
      current.addEventListener('denied', () => {
        if (source !== current) return;
        current.close();
        source = undefined;
        options.onDenied?.();
        unfocus?.();
        unfocus = page.onFocus(() => {
          unfocus?.();
          unfocus = undefined;
          open();
        });
      });
      current.addEventListener('error', () => {
        // CONNECTING: the browser reconnects after the server's retry. CLOSED: it gave up (an error answer).
        if (source !== current || current.readyState !== 2) return;
        source = undefined;
        timer = setTimeout(() => {
          timer = undefined;
          open();
        }, backoff(attempt++));
      });
    }

    open();
    return {
      stop() {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        unfocus?.();
        source?.close();
        source = undefined;
      },
    };
  };
}

/**
 * A link as the browser may follow it (NT 9.5): a path starting with a single `/` on this origin, or an https URL
 * without user info on this origin or an allowlisted one. Answers the URL to put in `href`, or null.
 */
export function checkedNotificationLink(link: string | null | undefined, origin: string, allowedOrigins: readonly string[] = []): string | null {
  if (typeof link !== 'string' || link === '' || /[\p{Cc}\p{Cf}\p{Z}\s\\]/u.test(link)) return null;
  if (link.startsWith('//')) return null;
  let url: URL;
  try {
    // A local link starts with one slash; anything else must be a whole URL, never a path relative to this page.
    url = link.startsWith('/') ? new URL(link, origin) : new URL(link);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (link.startsWith('/')) return url.origin === origin ? link : null;
  if (url.protocol !== 'https:') return null;
  return url.origin === origin || allowedOrigins.includes(url.origin) ? url.href : null;
}

const codeKeys: Readonly<Record<string, KitMessageKey>> = {
  'Bff.SignInRequired': 'kit.notifications.sign_in',
  'Bff.RouteRejected': 'kit.notifications.not_found',
  'Notifications.NotFound': 'kit.notifications.not_found',
  'Notifications.Mandatory': 'kit.notifications.mandatory_refused',
  'Notifications.InvalidSetting': 'kit.notifications.invalid_setting',
  'Bff.NetworkFailure': 'kit.error.network',
};

/** The catalog key for a failure of the notification routes, or undefined for one the screens report generically. */
export function notificationErrorKey(error: unknown): KitMessageKey | undefined {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? codeKeys[code] : undefined;
}
