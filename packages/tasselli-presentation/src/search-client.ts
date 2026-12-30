// Browser helpers for search and usage memory behind the BFF's routes (`createSearch` of `@tasselli/sveltekit-bff/search`):
// `createSearchClient` asks for results and for the person's frequent and recent items, and `createUsageRecorder` tells
// the host which items the person uses, in batches. Neither renders anything: the product (or the command palette of
// `@tasselli/sveltekit-ui`) decides how results look. The browser's own `document`, `window` and timers are the
// defaults and can be replaced in the options (tests do).

/** A usage kind as it travels: `page`, `action` or `record`. */
export type UsageKind = 'page' | 'action' | 'record';

/** One search result. `link` is a relative path; `title` and `subtitle` are plain text, never markup. */
export interface SearchResult {
  type: string;
  id: string;
  title: string;
  subtitle: string | null;
  link: string;
  /** The final score the host ranked by. The results arrive in rank order; the score is for tie-breaking and tests. */
  score: number;
  group: string;
}

export interface SearchAnswer {
  results: SearchResult[];
  /** Ids of the providers that timed out or failed. Show "some results could not be loaded", never the ids. */
  incomplete: string[];
  truncated: boolean;
}

/** One remembered item. A record's id is `{type}:{id}` of the search result it was recorded from. */
export interface UsageItem {
  kind: UsageKind;
  id: string;
  title: string;
  subtitle: string | null;
  link: string;
}

export interface UsageList {
  items: UsageItem[];
  /** True when the person turned usage memory off. */
  optedOut: boolean;
  /** True when the host could not decide which items the person may still see, so it showed none. */
  incomplete: boolean;
}

/** The part of the client from `/client` the helpers use. */
export interface SearchHttp {
  operation(path: string, body?: unknown, options?: { signal?: AbortSignal; ephemeral?: boolean }): Promise<unknown>;
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  keepalive(path: string, body?: unknown): boolean;
  /** The signed-in person the client last saw, or null. The recorder keeps a person's uses for that person only. */
  owner(): string | null;
}

export interface SearchClientOptions {
  /** The BFF API base of the client. Default `/api`; the routes are `<apiBase>/search` and `<apiBase>/usage/...`. */
  apiBase?: string;
  /** Texts shorter than this, after trimming, are not searched. Default 2: the host's default `MinimumQueryLength`. 1 to 10. */
  minimumLength?: number;
  /** Texts longer than this are not searched. Default 200: the host's default `MaximumQueryLength`. 16 to 500. */
  maximumLength?: number;
  /** The wait after the last keystroke before a search is sent. Default 120. 0 to 2000. */
  debounceMs?: number;
}

export interface SearchOptions {
  /** The most results to ask for; the host's own cap applies. */
  limit?: number;
  /** Ends this search when it aborts, as `cancel` does if no newer search has replaced it. */
  signal?: AbortSignal;
}

export interface UsageReadOptions {
  kind?: UsageKind;
  /** 1 to 50; the host's `MaximumReadLimit` applies. */
  limit?: number;
  signal?: AbortSignal;
}

export interface UsageKey {
  kind: UsageKind;
  id: string;
}

export interface SearchClient {
  /**
   * Searches after the debounce and answers the checked results. A newer call, `cancel` and `stop` end an older one by
   * aborting its request; the older call then resolves `undefined`, as does a text below `minimumLength` (or above
   * `maximumLength`) and every call after the host answered 404 ("this host has no search"). Any other failure rejects
   * with the `AppRequestError` of `/client`: 429 and 503 are the person's to retry by typing again.
   */
  search(text: string, options?: SearchOptions): Promise<SearchAnswer | undefined>;
  /** Aborts the search in flight and the one waiting for its debounce. */
  cancel(): void;
  /** The person's most used items, best first. Resolves `undefined` after the host answered 404 to a usage call. */
  frequent(options?: UsageReadOptions): Promise<UsageList | undefined>;
  /** The person's most recently used items, newest first. */
  recent(options?: UsageReadOptions): Promise<UsageList | undefined>;
  /** Forgets these items of the current scope. */
  forget(items: readonly UsageKey[]): Promise<void>;
  /** Forgets everything remembered in the current scope. */
  forgetAll(): Promise<void>;
  /** The person's usage memory switch: false after they turned it off, in every scope. A session of staff acting as them answers 409. */
  usageEnabled(): Promise<boolean>;
  setUsageEnabled(enabled: boolean): Promise<void>;
  /** True after a 404 stopped search, and after a 404 stopped usage. */
  readonly unavailable: { search: boolean; usage: boolean };
}

const maximumItems = 200;
const maximumUsageItems = 50;
const usageIdPattern = /^[A-Za-z0-9._:-]{1,200}$/;
const kinds = new Set<string>(['page', 'action', 'record']);

const statusOf = (error: unknown) => (error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined);
const codeOf = (error: unknown) => (error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined);
const accessRefused = (error: unknown) =>
  (statusOf(error) === 403 && codeOf(error) === 'Authentication.AccessDenied') || (statusOf(error) === 503 && codeOf(error) === 'Authentication.AccessPolicyUnavailable');
const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const malformed = () => Object.assign(new Error('Bff.InvalidResponse'), { status: 502, code: 'Bff.InvalidResponse' });
const relative = (link: unknown): link is string => typeof link === 'string' && link.length > 0 && link.length <= 2048 && link[0] === '/' && !link.startsWith('//') && !link.startsWith('/\\') && !/\p{Cc}/u.test(link);

function checkedResult(value: unknown): SearchResult | undefined {
  if (!isObject(value)) return undefined;
  const { type, id, title, subtitle, link, score, group } = value;
  if (typeof type !== 'string' || typeof id !== 'string' || typeof title !== 'string' || title === '' || typeof group !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) return undefined;
  if (!(subtitle === null || subtitle === undefined || (typeof subtitle === 'string' && subtitle !== '')) || !relative(link)) return undefined;
  return { type, id, title, subtitle: subtitle ?? null, link, score, group };
}

function checkedAnswer(value: unknown): SearchAnswer {
  if (!isObject(value) || !Array.isArray(value.results) || value.results.length > maximumItems || !Array.isArray(value.incomplete) || typeof value.truncated !== 'boolean') throw malformed();
  return { results: value.results.flatMap((item) => checkedResult(item) ?? []), incomplete: value.incomplete.filter((id): id is string => typeof id === 'string'), truncated: value.truncated };
}

function checkedItem(value: unknown): UsageItem | undefined {
  if (!isObject(value)) return undefined;
  const { kind, id, title, subtitle, link } = value;
  if (typeof kind !== 'string' || !kinds.has(kind) || typeof id !== 'string' || !usageIdPattern.test(id) || typeof title !== 'string' || title === '') return undefined;
  if (!(subtitle === null || subtitle === undefined || (typeof subtitle === 'string' && subtitle !== '')) || !relative(link)) return undefined;
  return { kind: kind as UsageKind, id, title, subtitle: subtitle ?? null, link };
}

function checkedList(value: unknown): UsageList {
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > maximumUsageItems || typeof value.optedOut !== 'boolean' || typeof value.incomplete !== 'boolean') throw malformed();
  return { items: value.items.flatMap((item) => checkedItem(item) ?? []), optedOut: value.optedOut, incomplete: value.incomplete };
}

function checkedKeys(items: readonly UsageKey[]): UsageKey[] {
  if (!Array.isArray(items) || items.length < 1 || items.length > 32) throw new TypeError('Name 1 to 32 items.');
  return items.map((item) => {
    if (!item || !kinds.has(item.kind) || typeof item.id !== 'string' || !usageIdPattern.test(item.id)) throw new TypeError('An item is a kind of page, action or record and an id of 1 to 200 of A-Z, a-z, 0-9, ".", "_", ":" and "-".');
    return { kind: item.kind, id: item.id };
  });
}

function integer(name: string, value: number | undefined, fallback: number, low: number, high: number): number {
  const chosen = value ?? fallback;
  if (typeof chosen !== 'number' || !Number.isInteger(chosen) || chosen < low || chosen > high) throw new TypeError(`${name} is an integer from ${low} to ${high}.`);
  return chosen;
}

function usageQuery(options: UsageReadOptions | undefined): string {
  const parts: string[] = [];
  if (options?.kind !== undefined) {
    if (!kinds.has(options.kind)) throw new TypeError('kind is page, action or record.');
    parts.push(`kind=${options.kind}`);
  }
  if (options?.limit !== undefined) parts.push(`limit=${integer('limit', options.limit, 1, 1, 50)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * Search and the usage lists. Throws `TypeError` for a `minimumLength`, `maximumLength` or `debounceMs` outside its range.
 * A host without the routes answers 404: the client then stops asking (`unavailable`), and the product shows its local
 * items only.
 */
export function createSearchClient(client: SearchHttp, options: SearchClientOptions = {}): SearchClient {
  if (!client || typeof client.operation !== 'function' || typeof client.get !== 'function') throw new TypeError('createSearchClient needs the client from /client.');
  const apiBase = options.apiBase ?? '/api';
  const minimum = integer('minimumLength', options.minimumLength, 2, 1, 10);
  const maximum = integer('maximumLength', options.maximumLength, 200, 16, 500);
  const debounce = integer('debounceMs', options.debounceMs, 120, 0, 2_000);
  const unavailable = { search: false, usage: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: ((value: undefined) => void) | undefined;
  let controller: AbortController | undefined;
  // Counts the searches, so an abort of an older one's signal never cancels a newer one.
  let ticket = 0;

  function cancel() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    waiting?.(undefined);
    waiting = undefined;
    controller?.abort();
    controller = undefined;
  }

  async function usage<T>(call: () => Promise<T>): Promise<T | undefined> {
    if (unavailable.usage) return undefined;
    try {
      return await call();
    } catch (error) {
      if (statusOf(error) === 404) {
        unavailable.usage = true;
        return undefined;
      }
      throw error;
    }
  }

  const read = (path: 'frequent' | 'recent') => (readOptions?: UsageReadOptions) =>
    usage(async () => checkedList(await client.get<unknown>(`${apiBase}/usage/${path}${usageQuery(readOptions)}`, { signal: readOptions?.signal })));

  return {
    unavailable,
    cancel,
    search(text, searchOptions) {
      // A newer call replaces whatever the older one was doing, even when this one is skipped.
      cancel();
      const normalized = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';
      if (unavailable.search || normalized.length < minimum || normalized.length > maximum) return Promise.resolve(undefined);
      const limit = searchOptions?.limit === undefined ? undefined : integer('limit', searchOptions.limit, 1, 1, 200);
      const signal = searchOptions?.signal;
      if (signal?.aborted) return Promise.resolve(undefined);
      const mine = ++ticket;
      signal?.addEventListener('abort', () => ticket === mine && cancel(), { once: true });
      return new Promise<SearchAnswer | undefined>((resolve, reject) => {
        waiting = resolve;
        timer = setTimeout(() => {
          timer = undefined;
          waiting = undefined;
          const own = new AbortController();
          controller = own;
          // Ephemeral: a search keeps no request id, so the searches of a person typing never push out a held write's.
          client.operation('/search', limit === undefined ? { query: normalized } : { query: normalized, limit }, { signal: own.signal, ephemeral: true }).then(
            (answer) => {
              if (own.signal.aborted) return resolve(undefined);
              try {
                resolve(checkedAnswer(answer));
              } catch (error) {
                reject(error);
              }
            },
            (error: unknown) => {
              // Aborted by a newer search, `cancel` or `stop`: the caller no longer waits for this one.
              if (own.signal.aborted || isAbort(error)) return resolve(undefined);
              if (statusOf(error) === 404) {
                unavailable.search = true;
                return resolve(undefined);
              }
              reject(error);
            },
          ).finally(() => {
            if (controller === own) controller = undefined;
          });
        }, debounce);
      });
    },
    frequent: read('frequent'),
    recent: read('recent'),
    async forget(items) {
      const keys = checkedKeys(items);
      await usage(() => client.operation('/usage/forget', { items: keys }));
    },
    async forgetAll() {
      await usage(() => client.operation('/usage/forget', { all: true }));
    },
    async usageEnabled() {
      const answer = await usage(() => client.get<unknown>(`${apiBase}/usage/settings`));
      if (answer === undefined) return false;
      if (!isObject(answer) || typeof answer.enabled !== 'boolean') throw malformed();
      return answer.enabled;
    },
    async setUsageEnabled(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled is a boolean.');
      await usage(() => client.operation('/usage/settings', { enabled }));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The usage recorder

/** The part of `document` the recorder uses. */
export interface RecorderDocument {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** The part of `window` the recorder uses. */
export interface RecorderWindow {
  addEventListener(type: 'pagehide', listener: () => void): void;
  removeEventListener(type: 'pagehide', listener: () => void): void;
}

export interface UsageRecorderOptions {
  /** The BFF API base of the client. Default `/api`. */
  apiBase?: string;
  /** A batch is sent as soon as it holds this many events. Default 16, 1 to 32. */
  maxBatch?: number;
  /** The most time an event waits in the queue. Default 10000, 1000 to 60000. */
  flushInterval?: number;
  /** Replacements for the browser's own objects. */
  document?: RecorderDocument;
  window?: RecorderWindow;
}

export interface UsageRecorder {
  /**
   * Remembers that the person used this item: a page or action by its stable product key (`orders.list`, `invoice.create`,
   * never a URL with a query), a record as `{type}:{id}` of its search result. Never throws and never waits: an event that
   * breaks the id grammar, or that arrives while the person is opted out or the host has no usage memory, is dropped.
   */
  record(kind: UsageKind, id: string): void;
  /** Sends what is queued now. Resolves when the batch was answered; a failure is retried once, in the background. */
  flush(): Promise<void>;
  /** The person's opt-out switch as the page knows it: false drops the queue and records nothing until it is true again. */
  setEnabled(enabled: boolean): void;
  /** Ends the recorder: removes its listeners and timers and sends what is queued with `keepalive`. */
  stop(): void;
}

const queueCap = 64;
const keepaliveEvents = 32;
const keepaliveBytes = 8 * 1024;
const retryFloorMs = 2_000;
const retrySpanMs = 8_000;
const maxPauseMs = 5 * 60_000;

/**
 * Batches the person's uses into the host's usage memory:
 *
 * - events wait in memory, once per kind and id, at most 64 (the oldest are dropped);
 * - a batch goes out when it holds `maxBatch` events, `flushInterval` after the first event waited, and when the page
 *   becomes hidden;
 * - a failed batch is retried once after 2 to 10 seconds (with jitter) and then dropped; 400 is dropped at once, and
 *   401, 403 and 404 stop the recorder (the person is signed out, has no scope, or the host has no usage memory);
 * - the access policy's refusal (403 `Authentication.AccessDenied`, 503 `Authentication.AccessPolicyUnavailable`: the session
 *   is kept) drops the batch and any that waits for its retry, sends them no second time and pauses the recorder: twice
 *   `flushInterval`, then four times, up to 5 minutes, with jitter. Events recorded meanwhile wait in the queue;
 * - on `pagehide` the rest goes out with `keepalive`, at most 32 events and 8 KiB, and is never retried;
 * - the person's setting is read once, before the first batch: a person who opted out (or whose session is staff acting as
 *   them, which answers 409) records nothing;
 * - the events belong to the person `client.owner()` named when they were recorded: when another person (or nobody) is
 *   signed in, everything held is dropped before any batch, retry or keepalive, and the setting is read again for the new
 *   person. Events recorded before any state named a person go to the first person named; events recorded after a
 *   sign-out are never sent under the next person. A batch the client answers
 *   with `Bff.StaleResponse` (the person changed during the call) is dropped with everything held, never retried.
 *
 * Throws `TypeError` for a `maxBatch` or `flushInterval` outside its range.
 */
export function createUsageRecorder(client: SearchHttp, options: UsageRecorderOptions = {}): UsageRecorder {
  if (!client || typeof client.operation !== 'function' || typeof client.get !== 'function' || typeof client.keepalive !== 'function' || typeof client.owner !== 'function') throw new TypeError('createUsageRecorder needs the client from /client.');
  const apiBase = options.apiBase ?? '/api';
  const maxBatch = integer('maxBatch', options.maxBatch, 16, 1, 32);
  const flushInterval = integer('flushInterval', options.flushInterval, 10_000, 1_000, 60_000);
  const doc = options.document ?? (globalThis as { document?: RecorderDocument }).document;
  const win = options.window ?? (globalThis as { window?: RecorderWindow }).window;
  // Oldest first; a repeated event moves to the end, since only its newest use matters.
  const queue = new Map<string, UsageKey>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The failed batches waiting for their one retry, with the timer of each.
  const retries = new Map<ReturnType<typeof setTimeout>, UsageKey[]>();
  let setting: Promise<boolean> | undefined;
  let enabled = true;
  // The host's answer turned recording off (not the product's `setEnabled(false)`): it was that person's answer.
  let refusedByHost = false;
  // The person the queue and the retries belong to; null until a state names one.
  let holder: string | null = null;
  // Counts the changes of person, so an answer about an earlier one is told apart.
  let generation = 0;
  // A state has named a person: from then on, null is a sign-out, not "not read yet".
  let named = false;
  let stopped = false;
  let ended = false;
  let sending: Promise<void> | undefined;
  // The access policy's refusals in a row, and when the pause after the last one ends.
  let refusals = 0;
  let resumeAt = 0;

  const keyOf = (item: UsageKey) => `${item.kind}\u0000${item.id}`;

  function end() {
    stopped = true;
    queue.clear();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    dropRetries();
  }

  function dropRetries() {
    for (const held of retries.keys()) clearTimeout(held);
    retries.clear();
  }

  // True while the events held belong to the person signed in now. When another person (or nobody) is, nothing held may
  // be sent under their session: it is dropped, and the switch is read again for whoever is signed in.
  function owned(): boolean {
    const who = client.owner();
    const adopt = holder === null && !named;
    if (who !== null) named = true;
    if (holder === who || adopt) {
      holder = who;
      return true;
    }
    holder = who;
    generation += 1;
    discard();
    setting = undefined;
    refusals = resumeAt = 0;
    if (refusedByHost) {
      refusedByHost = false;
      enabled = true;
    }
    return false;
  }

  // Everything held is dropped: the person changed under a call.
  function discard() {
    queue.clear();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    dropRetries();
  }

  // 401 (signed out), 403 (no scope) and 404 (no usage memory) will not change by sending again. The access policy's refusal
  // will, once the person is back on an allowed network.
  const fatal = (error: unknown) => [401, 403, 404].includes(statusOf(error) as number) && !accessRefused(error);

  const paused = () => Date.now() < resumeAt;
  function pause() {
    refusals += 1;
    resumeAt = Date.now() + Math.min(maxPauseMs, flushInterval * 2 ** Math.min(refusals, 6) * (0.5 + Math.random()));
  }

  // The person's switch, read once. A 409 is staff acting as the person: nothing is recorded. Another failure leaves
  // the host to decide, which ignores the writes of a person who opted out.
  function allowed(): Promise<boolean> {
    if (setting) return setting;
    if (paused()) return Promise.resolve(false);
    const asked = generation;
    setting = client.get<unknown>(`${apiBase}/usage/settings`).then(
      (answer) => {
        const on = !(isObject(answer) && answer.enabled === false);
        // An answer about a person who is no longer the one held decides nothing for the next.
        if (generation !== asked) return on;
        if (!on) {
          refuse();
          refusedByHost = true;
        }
        return on;
      },
      (error: unknown) => {
        if (generation === asked && accessRefused(error)) {
          // Not an answer about the person: it is read again after the pause, before anything is sent.
          setting = undefined;
          pause();
          return false;
        }
        if (generation === asked && (statusOf(error) === 409 || fatal(error))) end();
        return !stopped;
      },
    );
    return setting;
  }

  // The person opted out: nothing queued is kept, and nothing more is recorded until `setEnabled(true)`.
  function refuse() {
    enabled = false;
    refusedByHost = false;
    discard();
  }

  function schedule() {
    if (stopped || timer !== undefined || queue.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, Math.max(flushInterval, resumeAt - Date.now()));
  }

  function take(): UsageKey[] {
    const batch = [...queue.values()].slice(0, maxBatch);
    for (const item of batch) queue.delete(keyOf(item));
    return batch;
  }

  async function transmit(events: UsageKey[], again: boolean): Promise<void> {
    if (!owned()) return;
    try {
      // The events route reads no request id, so a batch holds none in the client's shared map.
      await client.operation('/usage/events', { events }, { ephemeral: true });
      refusals = 0;
    } catch (error) {
      if (fatal(error)) return end();
      if (accessRefused(error)) return pause();
      // The person changed while the batch was out: it and everything else held were the previous person's.
      if (codeOf(error) === 'Bff.StaleResponse') return discard();
      // A 400 is a batch the host refuses: sending it again would be refused again.
      if (statusOf(error) === 400 || stopped || again) return;
      // Once, 2 to 10 seconds later; a second failure drops the batch.
      const held: ReturnType<typeof setTimeout> = setTimeout(() => {
        retries.delete(held);
        // A pause that began meanwhile drops the batch, as it drops the refused one.
        if (!stopped && enabled && !paused()) void transmit(events, true);
      }, retryFloorMs + Math.random() * retrySpanMs);
      retries.set(held, events);
    }
  }

  // `full` sends only complete batches (the size trigger); otherwise everything queued goes out, a batch at a time.
  async function flush(full = false): Promise<void> {
    if (stopped || !enabled) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    // One send at a time, so a batch never overtakes an earlier one.
    while (sending) await sending.catch(() => undefined);
    const due = () => queue.size >= (full ? maxBatch : 1) && !paused();
    if (stopped || !enabled) return;
    if (!due() || !(await allowed()) || stopped || !enabled) return schedule();
    // Another flush may have started while the setting was read: it goes first. (Read through a function: the compiler
    // takes `sending` as still unset after the loop above.)
    const inFlight = (): Promise<void> | undefined => sending;
    for (let held = inFlight(); held; held = inFlight()) await held.catch(() => undefined);
    if (stopped || !enabled) return;
    if (!due()) return schedule();
    const run = (async () => {
      while (due() && !stopped && enabled) await transmit(take(), false);
    })();
    sending = run;
    try {
      await run;
    } finally {
      if (sending === run) sending = undefined;
      schedule();
    }
  }

  function leave() {
    if (stopped || !enabled || !owned()) return;
    const pending = [...[...retries.values()].flat(), ...queue.values()];
    dropRetries();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    queue.clear();
    // The newest events, trimmed to the keepalive budget; what does not fit is lost.
    const unique = new Map(pending.map((item) => [keyOf(item), item]));
    let events = [...unique.values()].slice(-keepaliveEvents);
    const size = (list: UsageKey[]) => new TextEncoder().encode(JSON.stringify({ events: list })).byteLength;
    while (events.length > 0 && size(events) > keepaliveBytes) events = events.slice(1);
    if (events.length > 0) client.keepalive('/usage/events', { events });
  }

  const onVisibility = () => {
    if (doc?.visibilityState === 'hidden') void flush();
  };
  const onPageHide = () => leave();
  doc?.addEventListener('visibilitychange', onVisibility);
  win?.addEventListener('pagehide', onPageHide);

  return {
    record(kind, id) {
      if (stopped || ended || !kinds.has(kind) || typeof id !== 'string' || !usageIdPattern.test(id)) return;
      // Another person signed in since the last event: what was held is dropped, and their own switch applies.
      owned();
      if (!enabled) return;
      const item: UsageKey = { kind, id };
      queue.delete(keyOf(item));
      queue.set(keyOf(item), item);
      while (queue.size > queueCap) queue.delete(queue.keys().next().value!);
      // Read the person's switch now, so it is known before the first batch leaves and before a `pagehide`.
      void allowed();
      if (queue.size >= maxBatch) void flush(true);
      else schedule();
    },
    flush: () => flush(),
    setEnabled(next) {
      if (next !== true) refuse();
      else if (!stopped) {
        enabled = true;
        // The switch was read before: a person who opted back in is no longer held by the old answer.
        setting = Promise.resolve(true);
      }
    },
    stop() {
      if (ended) return;
      leave();
      ended = true;
      doc?.removeEventListener('visibilitychange', onVisibility);
      win?.removeEventListener('pagehide', onPageHide);
      end();
    },
  };
}
