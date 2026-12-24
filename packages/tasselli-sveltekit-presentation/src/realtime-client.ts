// Browser helper for a SignalR hub behind the BFF's realtime relay. The Kit does not depend on @microsoft/signalr: the
// product passes these options to `withUrl` and the built connection to `attach`. The helper never returns a token
// (the URL stays without `access_token`); its `accessTokenFactory` runs the BFF's prepare request before every connect,
// which refreshes the session when it runs low, and stops the connection once the person is signed out.

/** What the BFF's prepare request answers: when the access credential expires (ms), null when unknown. */
export interface RealtimePrepareAnswer {
  expiresAt: number | null;
}

/** The prepare request, for example `client.prepareRealtime` from `/client`. */
export type RealtimePrepare = (body: { verify?: boolean }) => Promise<RealtimePrepareAnswer>;

/** The part of a `@microsoft/signalr` HubConnection the helper uses. */
export interface RealtimeConnection {
  start(): Promise<void>;
  stop(): Promise<void>;
  onclose(callback: (error?: Error) => void): void;
  onreconnecting(callback: (error?: Error) => void): void;
  onreconnected(callback: (connectionId?: string) => void): void;
}

/** The part of the Web Locks API the helper uses (`navigator.locks`). */
export interface RealtimeLocks {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface RealtimeHelperOptions {
  prepare: RealtimePrepare;
  /** The BFF ended the session or the person signed out: the connection is stopped and will not reconnect. */
  onSignedOut?: () => void;
  /** After every reconnect: pushes sent while the connection was down are lost, so refetch the current state. */
  onReconnected?: () => void;
  /** The public realtime prefix of `createRealtime`. Default `/realtime`. */
  prefix?: string;
  /** Restart this long before the access credential expires, plus a random jitter. Default 60 seconds. */
  renewBeforeMs?: number;
  /** The largest random jitter added to `renewBeforeMs`, so tabs do not restart together. Default 30 seconds. */
  jitterMs?: number;
  /**
   * The helper gave up: after a final close (or a failed restart) it started the connection again once per entry of
   * `restartDelaysMs`, and each attempt failed or closed again before `stableAfterMs`. The connection and the helper
   * are stopped; build a new pair to try again later (for example on the next user action). A round whose prepare the
   * host's access policy refused does not count: see `restartDelaysMs`.
   */
  onFailed?: (error: unknown) => void;
  /**
   * The wait before each start after a final close or a failed restart, each with a random jitter (half to one and a
   * half times), growing on consecutive closes; its length is how many rounds run before `onFailed`. Default 2, 10
   * and 30 seconds: three rounds. While the access policy refuses the prepare (403 `Authentication.AccessDenied`, 503
   * `Authentication.AccessPolicyUnavailable`: the session is kept, and the person may be back on an allowed network a minute
   * later) the helper uses no round and goes on, after 30 seconds, then 60, up to 5 minutes, each with the same jitter. An
   * empty list still gives up at once.
   */
  restartDelaysMs?: readonly number[];
  /** A connection that stayed open this long resets the wait to the first entry. Default 30 seconds. */
  stableAfterMs?: number;
  /** Defaults to `navigator.locks` when the browser has it; otherwise one prepare at a time within the tab. */
  locks?: RealtimeLocks;
}

/** The options for `withUrl(url, options)`, plus `url` and `attach` for the built connection. */
export interface RealtimeConnectionOptions {
  /** The same-origin hub URL, `<prefix>/<hub>`. */
  readonly url: string;
  /** `HttpTransportType.WebSockets`: WebSockets only, the one transport the relay serves. */
  readonly transport: 1;
  readonly skipNegotiation: true;
  readonly accessTokenFactory: () => Promise<string>;
  /** Hands the built connection to the helper, which stops it on sign-out and restarts it before expiry. */
  attach(connection: RealtimeConnection): void;
  /** Stops the connection and clears the helper's timer. */
  stop(): Promise<void>;
}

/** The close reason the BFF's Workers relay sends with 1008 on a sign-out (`realtimeSignedOutReason` of `/realtime`). */
export const realtimeSignedOutReason = 'Bff.SignedOut';
/** The close reason after a sign-in on the same browser: the helper reconnects under the new session. */
export const realtimeSessionChangedReason = 'Bff.SessionChanged';
/** The reason Tasselli names when it ends a revoked session's connections. */
export const realtimeSessionRevokedReason = 'Authentication.SessionRevoked';

const lockName = 'tasselli-realtime-prepare';
const hubPattern = /^[a-z][a-z0-9-]{0,31}$/;
const maxConflictRetries = 2;
const refusedWaitMs = 30_000;
const maxRefusedWaitMs = 5 * 60_000;

// One prepare at a time within the tab, when the browser has no Web Locks.
function tabLocks(): RealtimeLocks {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(_name: string, callback: () => Promise<T>): Promise<T> {
      const run = tail.then(callback, callback);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

function defaultLocks(): RealtimeLocks {
  const locks = (globalThis as { navigator?: { locks?: RealtimeLocks } }).navigator?.locks;
  return locks && typeof locks.request === 'function' ? { request: (name, callback) => locks.request(name, callback) } : tabLocks();
}

const statusOf = (error: unknown) => (error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined);
const accessRefusals: Readonly<Record<string, number>> = { 'Authentication.AccessDenied': 403, 'Authentication.AccessPolicyUnavailable': 503 };
const accessRefused = (error: unknown) => {
  const status = statusOf(error);
  return status !== undefined && accessRefusals[String((error as { code?: unknown }).code)] === status;
};

/** What a SignalR close or reconnect error says: the WebSocket close code and reason, or a server close message. */
function closeOf(error: Error | undefined): { code?: number; reason: string } {
  const message = error?.message ?? '';
  const match = /status code: (\d+) \(([^)]*)\)/.exec(message);
  return match ? { code: Number(match[1]), reason: match[2]! } : { reason: message };
}

/**
 * The connection options for one hub behind the BFF. Pass them to `withUrl(options.url, options)` with
 * `withAutomaticReconnect([2_000, 10_000, 30_000])` (no first retry at 0 ms: every reconnect runs a prepare), then hand
 * the built connection to `options.attach(connection)` before `start()`. Throws `TypeError` for a bad hub name, a
 * missing `prepare` or a `stableAfterMs` that is not a finite number, 0 or more.
 */
export function realtimeConnectionOptions(hub: string, options: RealtimeHelperOptions): RealtimeConnectionOptions {
  if (!hubPattern.test(hub)) throw new TypeError('A realtime hub name is 1 to 32 lowercase letters, digits or hyphens, starting with a letter.');
  if (typeof options.prepare !== 'function') throw new TypeError('realtimeConnectionOptions needs prepare.');
  const prefix = options.prefix ?? '/realtime';
  const renewBeforeMs = options.renewBeforeMs ?? 60_000;
  const jitterMs = options.jitterMs ?? 30_000;
  const locks = options.locks ?? defaultLocks();
  const restartDelaysMs = options.restartDelaysMs ?? [2_000, 10_000, 30_000];
  const stableAfterMs = options.stableAfterMs ?? 30_000;
  if (!Number.isFinite(stableAfterMs) || stableAfterMs < 0) throw new TypeError('stableAfterMs is a finite number of milliseconds, 0 or more.');
  // Consecutive rounds of starting again, and when the connection last opened.
  let round = 0;
  let openedAt: number | undefined;
  let connection: RealtimeConnection | undefined;
  let stopped = false;
  // Set after any close the helper did not cause: the next prepare proves the session is still alive.
  let verify = false;
  let restarting = false;
  // The access policy refused the last prepare, and the waits it cost since one passed. Read here, not from the error of
  // a close: SignalR's own reconnects end with one that no longer says why.
  let refused = false;
  let refusedWaits = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Ends the wait before a start, which finds the helper stopped.
  let endWait: (() => void) | undefined;

  const signedOut = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    // Not awaited: called from a reconnect callback, stop() waits for the pending retry.
    void connection?.stop().catch(() => undefined);
    options.onSignedOut?.();
  };

  const schedule = (expiresAt: number | null) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (expiresAt === null || !connection || stopped) return;
    const wait = expiresAt - Date.now() - renewBeforeMs - Math.random() * jitterMs;
    timer = setTimeout(() => void restart(), Math.max(0, wait));
  };

  // The helper's own stop and start shortly before the expiry close; a failure goes on as after a final close.
  async function restart() {
    if (!connection || stopped || restarting) return;
    restarting = true;
    let failure: unknown;
    try {
      await connection.stop();
      if (stopped) return;
      await connection.start();
      if (!stopped) options.onReconnected?.();
      return;
    } catch (error) {
      failure = error;
    } finally {
      restarting = false;
    }
    if (!stopped) void revive(failure);
  }

  // Starts the connection again after a final close (Tasselli ends a revoked session's connection with a plain
  // Close, which SignalR never reconnects by itself) or a failed start: after a growing, jittered wait, with a
  // verified prepare, at most one round per `restartDelaysMs` entry unless the connection stayed open in between. A prepare
  // the access policy refused costs no round.
  async function revive(failure: unknown) {
    if (!connection || stopped || restarting) return;
    if (openedAt !== undefined && Date.now() - openedAt >= stableAfterMs) round = 0;
    openedAt = undefined;
    const waits = refused && restartDelaysMs.length > 0;
    if (!waits && round >= restartDelaysMs.length) {
      // Given up: the helper is stopped for good, so the stop's own close starts nothing again.
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      void connection.stop().catch(() => undefined);
      options.onFailed?.(failure);
      return;
    }
    const wait = (waits ? Math.min(maxRefusedWaitMs, refusedWaitMs * 2 ** refusedWaits++) : restartDelaysMs[round++]!) * (0.5 + Math.random());
    restarting = true;
    let failed: { error: unknown } | undefined;
    try {
      await new Promise<void>((resolve) => {
        const held = setTimeout(resolve, wait);
        endWait = () => {
          clearTimeout(held);
          resolve();
        };
      });
      endWait = undefined;
      if (stopped) return;
      verify = true;
      await connection.start();
    } catch (error) {
      failed = { error };
    } finally {
      restarting = false;
    }
    if (stopped) return;
    // A 401 already signed out through prepare; any other failure is another round.
    if (failed) void revive(failed.error);
    else options.onReconnected?.();
  }


  async function prepared(): Promise<RealtimePrepareAnswer> {
    const body = verify ? { verify: true } : {};
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await locks.request(lockName, () => options.prepare(body));
        verify = refused = false;
        refusedWaits = 0;
        return answer;
      } catch (error) {
        // A version race or a refresh conflict: another tab refreshed at the same moment.
        if (statusOf(error) === 409 && attempt < maxConflictRetries) {
          await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 400));
          continue;
        }
        refused = accessRefused(error);
        if (statusOf(error) === 401) signedOut();
        throw error;
      }
    }
  }

  const accessTokenFactory = async () => {
    if (stopped) throw new Error('Bff.SignedOut');
    const answer = await prepared();
    schedule(answer.expiresAt);
    openedAt = Date.now();
    // Empty: the client then adds no access_token to the URL; the BFF sends the session upstream itself.
    return '';
  };

  const ended = (error: Error | undefined, final: boolean) => {
    if (restarting || stopped) return;
    const close = closeOf(error);
    if (close.reason.includes(realtimeSessionRevokedReason) || (close.code === 1008 && close.reason === realtimeSignedOutReason)) {
      signedOut();
      return;
    }
    verify = true;
    // A final close (a server Close, or SignalR's reconnect giving up): start again; the verified prepare decides.
    if (final) void revive(error);
  };

  return Object.freeze({
    url: `${prefix}/${hub}`,
    transport: 1 as const,
    skipNegotiation: true as const,
    accessTokenFactory,
    attach(target: RealtimeConnection) {
      if (connection) throw new TypeError('This helper is already attached to a connection.');
      connection = target;
      target.onreconnecting((error) => ended(error, false));
      target.onclose((error) => ended(error, true));
      target.onreconnected(() => {
        openedAt = Date.now();
        if (!stopped) options.onReconnected?.();
      });
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      endWait?.();
      await connection?.stop();
    },
  });
}
