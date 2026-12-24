// Browser helper for document presence behind the BFF's presence routes (`createPresence` of
// `@tasselli/sveltekit-bff/presence`): it announces that this page has a record open and whether it has unsaved
// changes, and tells the page who else is there. It renders nothing: `onChange` hands the product the viewers, and the
// product decides how the header looks. The Kit does not depend on EventSource polyfills or a state library; the
// browser's own `EventSource`, `document` and `crypto` are the defaults and can be replaced in the options (tests do).

/** `viewing`, or `editing` when the page has unsaved changes. */
export type PresenceState = 'viewing' | 'editing';

export interface PresenceViewer {
  subject: { authority: string; userId: string };
  /** `editing` when any live entry of the subject is editing. */
  state: PresenceState;
  /** True for another tab or device of the caller's own subject: "you have unsaved changes in another tab". */
  self: boolean;
}

/** What the BFF answers to a beat or a read: one item per subject, never this page's own entry. */
export interface PresenceSnapshot {
  viewers: PresenceViewer[];
  /** True when the host cut the list at its maximum. */
  truncated: boolean;
  /** The seconds between two beats, as the host set them. */
  beatIntervalSeconds: number;
}

/** The part of the client from `/client` the helper uses. */
export interface PresenceClient {
  operation(path: string, body?: unknown): Promise<unknown>;
  get<T>(path: string): Promise<T>;
  keepalive(path: string, body?: unknown): boolean;
}

/** The part of `document` the helper uses. */
export interface PresenceDocument {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** The part of `window` the helper uses. */
export interface PresenceWindow {
  addEventListener(type: 'pagehide' | 'pageshow', listener: (event: { persisted?: boolean }) => void): void;
  removeEventListener(type: 'pagehide' | 'pageshow', listener: (event: { persisted?: boolean }) => void): void;
}

/** The part of `EventSource` the helper uses. */
export interface PresenceEventSource {
  addEventListener(type: 'presence' | 'denied', listener: () => void): void;
  close(): void;
}

export interface TrackPresenceOptions {
  /** The resource type: 1 to 64 of `[a-z0-9.-]`, starting with a letter or a digit. */
  type: string;
  /** The resource id: 1 to 128 of `[A-Za-z0-9._:-]`, and not `.` or `..`. */
  id: string;
  /** Whether the page has unsaved changes. Read every second and before each beat; a change sends a beat. */
  editing?: () => boolean;
  /**
   * The viewers changed: the first answer, and each later one whose viewers or truncation differ. It runs for the
   * answers of beats and reads, never after `stop`.
   */
  onChange: (snapshot: PresenceSnapshot) => void;
  /**
   * A beat or a read failed. `stopped` is true when the helper ended itself: 400 (a request the BFF refused as
   * malformed), 401 (signed out), 403 or 404 (the record is gone, or the host does not offer presence). Otherwise, and for
   * the 403 `Authentication.AccessDenied` of the access policy (the person is where the host does not allow them; the
   * session is kept), the helper tries again after a growing, jittered wait.
   */
  onError?: (error: unknown, stopped: boolean) => void;
  /** The BFF API base of the client. Default `/api`; the routes are `<apiBase>/presence/<type>/<id>`. */
  apiBase?: string;
  /**
   * Opens the BFF's server-sent event stream (`<apiBase>/presence/<type>/<id>/stream`, when the product enabled it) and
   * reads the snapshot after each event, at most once a second. Default false: the page then learns of a change at its
   * next beat.
   */
  stream?: boolean;
  /**
   * The least time between two beats this page sends on its own account (a state change, a return to the page), counted
   * from the last answer, plus a margin of one second. Default 5 seconds, the host's default `MinimumWriteInterval`; it
   * must be at least the host's, since the host drops a write inside its window and still answers 200. 1 to 60 seconds.
   */
  minimumWriteMs?: number;
  /** The beat interval until the first answer names the host's. Default 20 seconds. */
  beatIntervalMs?: number;
  /** Replacements for the browser's own objects. */
  document?: PresenceDocument;
  window?: PresenceWindow;
  eventSource?: (url: string) => PresenceEventSource;
  /** The client id of this page. Default `crypto.randomUUID()`, held in memory only. */
  clientId?: string;
}

const typePattern = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const idPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const clientIdPattern = /^[A-Za-z0-9_-]{16,64}$/;
const pollMs = 1_000;
const readSpacingMs = 1_000;
const maxBackoffMs = 5 * 60_000;
const writeMarginMs = 1_000;

const statusOf = (error: unknown) => (error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined);
const accessDenied = (error: unknown) => statusOf(error) === 403 && (error as { code?: unknown }).code === 'Authentication.AccessDenied';

function isSnapshot(value: unknown): value is PresenceSnapshot {
  if (!value || typeof value !== 'object') return false;
  const { viewers, truncated, beatIntervalSeconds } = value as Partial<PresenceSnapshot>;
  return Array.isArray(viewers) && typeof truncated === 'boolean' && typeof beatIntervalSeconds === 'number' && Number.isFinite(beatIntervalSeconds) && beatIntervalSeconds >= 1;
}

/**
 * Tracks this page's presence on one record and returns the function that stops it. A page that has the record open:
 *
 * - beats at once, then every interval the host answered, while it is visible, and while it is hidden only when
 *   `editing()` is true (a hidden viewing page drops out after the host's entry lifetime and joins again with its first
 *   visible beat);
 * - beats when `editing()` changes and when the page becomes visible again, at least `minimumWriteMs` after its last
 *   beat, and sends a change to `viewing` even from a hidden page so the others stop seeing unsaved changes;
 * - leaves with `keepalive` on `pagehide` and on `stop`, and joins again when the page returns from the back-forward cache;
 * - with `stream`, reads after each event of the BFF's stream (not while hidden: the next visible beat answers);
 * - stops by itself on 400, 401, 403 and 404, and backs off with jitter on 409, 429, 503, any other failure and the access
 *   policy's 403 `Authentication.AccessDenied`.
 *
 * `minimumWriteMs` must be at least the host's `MinimumWriteInterval`: the host drops a write inside that window and still
 * answers 200. Throws `TypeError` for a type, an id or a client id outside the host's grammar, and for a
 * `minimumWriteMs` or `beatIntervalMs` outside 1 to 60 seconds and 1 second to 10 minutes. The client id is minted for each call
 * and never stored: a duplicated tab must not share it.
 */
export function trackPresence(client: PresenceClient, options: TrackPresenceOptions): () => void {
  if (!client || typeof client.operation !== 'function' || typeof client.get !== 'function' || typeof client.keepalive !== 'function') throw new TypeError('trackPresence needs the client from /client.');
  if (!options || typeof options.onChange !== 'function') throw new TypeError('trackPresence needs onChange.');
  const { type, id } = options;
  if (typeof type !== 'string' || !typePattern.test(type)) throw new TypeError('type is 1 to 64 of a-z, 0-9, "." and "-", starting with a letter or a digit.');
  if (typeof id !== 'string' || !idPattern.test(id) || /^\.{1,2}$/.test(id)) throw new TypeError('id is 1 to 128 of A-Z, a-z, 0-9, ".", "_", ":" and "-", and not "." or "..".');
  const clientId = options.clientId ?? crypto.randomUUID();
  if (!clientIdPattern.test(clientId)) throw new TypeError('clientId is 16 to 64 of A-Z, a-z, 0-9, "_" and "-".');
  const apiBase = options.apiBase ?? '/api';
  const minimumWriteMs = options.minimumWriteMs ?? 5_000;
  if (typeof minimumWriteMs !== 'number' || !Number.isFinite(minimumWriteMs) || minimumWriteMs < 1_000 || minimumWriteMs > 60_000) throw new TypeError('minimumWriteMs is a number of milliseconds from 1000 to 60000.');
  if (options.beatIntervalMs !== undefined && (typeof options.beatIntervalMs !== 'number' || !Number.isFinite(options.beatIntervalMs) || options.beatIntervalMs < 1_000 || options.beatIntervalMs > 600_000)) throw new TypeError('beatIntervalMs is a number of milliseconds from 1000 to 600000.');
  const editing = options.editing ?? (() => false);
  const doc = options.document ?? (globalThis as { document?: PresenceDocument }).document;
  const win = options.window ?? (globalThis as { window?: PresenceWindow }).window;
  const path = `/presence/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;

  let intervalMs = options.beatIntervalMs ?? 20_000;
  let stopped = false;
  // Between a `pagehide` that may come back from the back-forward cache and its `pageshow`.
  let paused = false;
  let inflight = false;
  let joined = false;
  // The page became visible again: the next beat is due as soon as the write spacing allows.
  let nudged = false;
  // Beat answers so far, to tell a read that a newer beat overtook.
  let answers = 0;
  // The BFF ended the stream for good (`denied`): a return from the back-forward cache does not open it again.
  let streamDenied = false;
  let lastBeatAt = Number.NEGATIVE_INFINITY;
  let lastSent: PresenceState | undefined;
  let failures = 0;
  let retryAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let signature: string | undefined;
  // The earliest time a read the stream asked for may run, and the timer that waits for it.
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  // The access policy refused a read: the next beat that passes answers the snapshot, and lets reads go again.
  let readRefused = false;
  let source: PresenceEventSource | undefined;

  const visible = () => doc?.visibilityState !== 'hidden';
  const wanted = (): PresenceState => (editing() ? 'editing' : 'viewing');

  function deliver(snapshot: PresenceSnapshot) {
    intervalMs = Math.max(1, snapshot.beatIntervalSeconds) * 1000;
    const next = JSON.stringify([snapshot.viewers, snapshot.truncated]);
    if (next === signature) return;
    signature = next;
    options.onChange({ viewers: snapshot.viewers, truncated: snapshot.truncated, beatIntervalSeconds: snapshot.beatIntervalSeconds });
  }

  // 400, 401, 403 and 404 end the helper: nothing a later beat sends would be answered differently. The access policy's
  // refusal is about the place: the same beat passes once the person is back on an allowed network.
  function failed(error: unknown, backoff = true) {
    if (stopped) return;
    const status = statusOf(error);
    if (status === 400 || status === 401 || (status === 403 && !accessDenied(error)) || status === 404) {
      end(false);
      options.onError?.(error, true);
      return;
    }
    // A failed read only tells the product: the beats keep their own pace.
    if (!backoff) {
      options.onError?.(error, false);
      return;
    }
    failures++;
    const retryAfter = (error as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    const base = Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(failures, 6));
    const wait = Math.max(base * (0.5 + Math.random()), typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter * 1000 : 0);
    retryAt = Date.now() + Math.min(maxBackoffMs, wait);
    options.onError?.(error, false);
  }

  // The next beat: the interval after the last one while this page shows or edits, at once when the state changed or
  // the page came back, never inside the write spacing after the last beat and never inside a backoff.
  function schedule() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (stopped || paused || inflight) return;
    const now = Date.now();
    const state = wanted();
    let due: number | undefined;
    if (!joined) due = now;
    // A state change goes out a margin after the write spacing: the host counts the spacing from its own write, which came
    // before the answer this page saw, and it drops a write inside the window while still answering 200.
    else if (state !== lastSent || nudged) due = lastBeatAt + minimumWriteMs + writeMarginMs;
    else if (visible() || state === 'editing') due = lastBeatAt + intervalMs;
    if (due === undefined) return;
    due = Math.max(due, retryAt, lastBeatAt + minimumWriteMs);
    timer = setTimeout(() => void beat(), Math.max(0, due - now));
  }

  async function beat() {
    timer = undefined;
    if (stopped || paused || inflight) return;
    inflight = true;
    nudged = false;
    const state = wanted();
    let answer: unknown;
    let failure: { error: unknown } | undefined;
    // The write spacing counts from the send, so a failing beat is not repeated at once; an answer moves it to the answer.
    lastBeatAt = Date.now();
    try {
      answer = await client.operation(`${path}/beat`, { clientId, state });
      if (!isSnapshot(answer)) throw Object.assign(new Error('Bff.InvalidResponse'), { status: 502 });
    } catch (error) {
      failure = { error };
    }
    inflight = false;
    // The page went away while the beat was out: the beat that joined it is taken back.
    if (stopped || paused) {
      if (!failure) client.keepalive(`${path}/leave`, { clientId });
      return;
    }
    if (failure) {
      if (accessDenied(failure.error)) readRefused = true;
      failed(failure.error);
    } else {
      failures = 0;
      retryAt = 0;
      readRefused = false;
      joined = true;
      lastBeatAt = Date.now();
      answers++;
      lastSent = state;
      deliver(answer as PresenceSnapshot);
    }
    schedule();
  }

  async function read() {
    readTimer = undefined;
    if (stopped || paused || readRefused) return;
    lastReadAt = Date.now();
    const before = answers;
    try {
      const answer = await client.get<unknown>(`${apiBase}${path}?clientId=${clientId}`);
      if (stopped) return;
      if (!isSnapshot(answer)) throw Object.assign(new Error('Bff.InvalidResponse'), { status: 502 });
      // A beat answered while the read was out is newer than the read.
      if (answers === before) deliver(answer);
    } catch (error) {
      readRefused = accessDenied(error);
      failed(error, false);
    }
  }

  // A stream event: read now, or once the second since the last read has passed. A hidden page reads nothing, nor does one
  // refused for its place until a beat passes, which answers the snapshot.
  function changed() {
    if (stopped || paused || !visible() || readTimer !== undefined) return;
    const wait = lastReadAt + readSpacingMs - Date.now();
    if (wait <= 0) void read();
    else readTimer = setTimeout(() => void read(), wait);
  }

  // Leaving the page drops the timer of a viewing page; coming back brings the next beat forward.
  const onVisibility = () => {
    if (visible()) nudged = true;
    schedule();
  };
  const onPageHide = () => {
    if (stopped) return;
    // A page that may return from the back-forward cache gives its place now and joins again at `pageshow`.
    if (joined) client.keepalive(`${path}/leave`, { clientId });
    joined = false;
    lastSent = undefined;
    paused = true;
    if (timer !== undefined) clearTimeout(timer);
    if (readTimer !== undefined) clearTimeout(readTimer);
    timer = readTimer = undefined;
    // A page in the back-forward cache holds no open connection.
    source?.close();
    source = undefined;
  };
  const onPageShow = (event: { persisted?: boolean }) => {
    if (stopped || !paused || event.persisted !== true) return;
    paused = false;
    // The write spacing of an entry that was removed does not apply to its return.
    lastBeatAt = Number.NEGATIVE_INFINITY;
    if (options.stream && !streamDenied) openStream();
    schedule();
  };

  function openStream() {
    const open = options.eventSource ?? ((url: string) => new EventSource(url) as PresenceEventSource);
    const next = open(`${apiBase}${path}/stream`);
    source = next;
    next.addEventListener('presence', changed);
    // The BFF ended the watch for good: beats and reads go on, the stream does not.
    next.addEventListener('denied', () => {
      streamDenied = true;
      next.close();
      if (source === next) source = undefined;
    });
  }

  function end(leave: boolean) {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (readTimer !== undefined) clearTimeout(readTimer);
    if (poll !== undefined) clearInterval(poll);
    timer = readTimer = poll = undefined;
    doc?.removeEventListener('visibilitychange', onVisibility);
    win?.removeEventListener('pagehide', onPageHide);
    win?.removeEventListener('pageshow', onPageShow);
    source?.close();
    source = undefined;
    if (leave && joined && !paused) client.keepalive(`${path}/leave`, { clientId });
  }

  doc?.addEventListener('visibilitychange', onVisibility);
  win?.addEventListener('pagehide', onPageHide);
  win?.addEventListener('pageshow', onPageShow);
  // `editing()` has no change notice: it is read every second, a boolean at a time, and a different answer reschedules.
  poll = setInterval(() => {
    if (!stopped && !paused && !inflight && joined && wanted() !== lastSent) schedule();
  }, pollMs);
  if (options.stream) openStream();
  schedule();

  return () => end(true);
}
