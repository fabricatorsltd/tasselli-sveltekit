
// The pieces of the realtime relay that need no request: the connection caps and the Workers message relay. Internal;
// `/realtime` builds them, tests reach them here.

/** Why a connection ended, as the close log line names it. */
export type RealtimeEndCause = 'expiry' | 'signOut' | 'signIn' | 'idle' | 'limit' | 'upstream' | 'browser' | 'shutdown';

/** What the gate admitted: the upstream handshake and the callbacks a relay calls. Built by the gate only. */
export interface RealtimeAdmission {
  readonly hub: string;
  /** The upstream hub URL, http or https. */
  readonly url: string;
  /** The upstream handshake headers, built from scratch. On Node they include the browser's key and version. */
  readonly headers: Readonly<Record<string, string>>;
  /** The subprotocol accepted from the browser, if any. */
  readonly protocol: string | undefined;
  readonly traceId: string;
  /** When the BFF ends the connection (ms since the epoch). */
  readonly closeAt: number;
  readonly handshakeTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly bufferedBytes: number;
  /** Registers the end function the gate calls on a sign-out of the browser. */
  opened(end: (cause: RealtimeEndCause) => void): void;
  /** Releases the caps and writes the close log line; called once. */
  ended(cause: RealtimeEndCause, bytes?: { up: number; down: number }): void;
}

/** The close reason the Workers relay sends with 1008 when the browser signed out; the client helper stops on it. */
export const realtimeSignedOutReason = 'Bff.SignedOut';
/** The close reason after a sign-in on the same browser: the helper reconnects under the new session. */
export const realtimeSessionChangedReason = 'Bff.SessionChanged';

/**
 * Counters for the three connection caps; a reservation is released exactly once. With `expireMs`, a reservation older
 * than that is dropped at the next reserve, so one whose release never ran (a request the runtime abandoned) cannot hold
 * a slot for good.
 */
export function createRealtimeLimiter(limits: { perContext: number; perClientIp: number; perProcess: number }, options: { expireMs?: number } = {}) {
  const contexts = new Map<string, number>();
  const addresses = new Map<string, number>();
  const held = new Set<{ at: number; release: () => void }>();
  let total = 0;
  const bump = (map: Map<string, number>, key: string, by: number) => {
    const next = (map.get(key) ?? 0) + by;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  };
  /** A release function, or the cap that is reached (per process first, then per client address, then per context). */
  function take(context: string, address: string): { release: () => void } | { blocked: 'perProcess' | 'perClientIp' | 'perContext' } {
    if (options.expireMs !== undefined) {
      const oldest = Date.now() - options.expireMs;
      // Held in the order they were taken: the first one still young ends the sweep.
      for (const entry of held) {
        if (entry.at >= oldest) break;
        entry.release();
      }
    }
    if (total >= limits.perProcess) return { blocked: 'perProcess' };
    if ((addresses.get(address) ?? 0) >= limits.perClientIp) return { blocked: 'perClientIp' };
    if ((contexts.get(context) ?? 0) >= limits.perContext) return { blocked: 'perContext' };
    total++;
    bump(contexts, context, 1);
    bump(addresses, address, 1);
    let released = false;
    const entry = {
      at: Date.now(),
      release: () => {
        if (released) return;
        released = true;
        held.delete(entry);
        total--;
        bump(contexts, context, -1);
        bump(addresses, address, -1);
      },
    };
    if (options.expireMs !== undefined) held.add(entry);
    return { release: entry.release };
  }
  return {
    /** A release function, or undefined when a cap is reached. */
    reserve(context: string, address: string): (() => void) | undefined {
      const taken = take(context, address);
      return 'release' in taken ? taken.release : undefined;
    },
    take,
    counts: () => ({ total, contexts: contexts.size, addresses: addresses.size }),
  };
}

export interface WorkersSocket {
  readonly readyState: number;
  /** The bytes sent and not yet taken by the other end. Older runtimes do not have it. */
  readonly bufferedAmount?: number;
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

const open = 1;

// An upstream socket the relay will not use: accepted, so it can be closed, then closed.
export function discard(socket: WorkersSocket | null | undefined) {
  if (!socket) return;
  try {
    socket.accept();
    socket.close(1001, 'Bff.ConnectionEnded');
  } catch {
    // Already closed.
  }
}
const encoder = new TextEncoder();
const sizeOf = (data: unknown) => (typeof data === 'string' ? encoder.encode(data).byteLength : data instanceof ArrayBuffer ? data.byteLength : ArrayBuffer.isView(data) ? data.byteLength : 0);

// Codes a close frame may carry from an endpoint (RFC 6455 7.4): 1005, 1006 and 1015 are reserved.
function sendableCode(code: number): number {
  return code === 1000 || (code >= 1001 && code <= 1014 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999) ? code : 1000;
}

/**
 * The bytes a Workers relay lets wait in one direction, when `limits.bufferedBytes` is not larger. Workers cannot slow the
 * sender down as Node does, so a burst waits in memory: above the default of Node, for one that a slow reader still takes.
 */
export const workersQueuedBytes = 4 << 20;

/** How often a Workers relay checks, in its own request context, for a sign-out or its close time. */
const workersCheckMs = 1_000;

/**
 * The Workers relay: accepts the upstream socket, pairs it with a new one for the browser and relays messages both
 * ways with a size cap and a bound on what waits for a reader slower than the sender. Every send and close is guarded by the socket state: a message that arrives after the other
 * side closed is dropped. Workers allow I/O on a socket only from the request that opened it, so a sign-out (which
 * arrives in another request) only marks the connection; the relay closes it at its next check or message.
 */
/** The Workers relay; internal, tested through the handle and directly. */
export function relayWorkersSockets(upstream: WorkersSocket, browser: WorkersSocket, admission: Pick<RealtimeAdmission, 'closeAt' | 'opened' | 'ended'>, messageBytes: number, queuedBytes = workersQueuedBytes): void {
  // Taken apart, so the relay does not hold the handshake headers of the admission.
  const { closeAt, opened, ended } = admission;
  let finished = false;
  let requested: RealtimeEndCause | undefined;
  const bytes = { up: 0, down: 0 };
  const close = (socket: WorkersSocket, code: number, reason: string) => {
    if (socket.readyState !== open) return;
    try {
      socket.close(sendableCode(code), reason);
    } catch {
      // Already closing: nothing to send.
    }
  };
  const finish = (cause: RealtimeEndCause) => {
    finished = true;
    clearInterval(timer);
    ended(cause, bytes);
  };
  const end = (cause: RealtimeEndCause, code: number, reason: string) => {
    if (finished) return;
    close(browser, code, reason);
    close(upstream, code, reason);
    finish(cause);
  };
  // Runs in the relay's own context: a requested end, then the close time.
  const due = () => {
    if (finished) return true;
    if (requested !== undefined) {
      end(requested, 1008, requested === 'signOut' ? realtimeSignedOutReason : requested === 'signIn' ? realtimeSessionChangedReason : 'Bff.ConnectionEnded');
      return true;
    }
    if (Date.now() >= closeAt) {
      end('expiry', 1001, 'Bff.ConnectionExpired');
      return true;
    }
    return false;
  };
  const forward = (from: 'up' | 'down', target: WorkersSocket, data: unknown) => {
    if (due()) return;
    // The hub speaks SignalR's JSON protocol: a binary frame from the browser is refused (RT 3.6).
    if (from === 'up' && typeof data !== 'string') return end('limit', 1003, 'Bff.BinaryRefused');
    const size = sizeOf(data);
    if (size > messageBytes) return end('limit', 1009, 'Bff.MessageTooBig');
    // Nothing for the hub, and nothing the bound below could count.
    if (size === 0) return;
    const queued = target.readyState === open ? (target.bufferedAmount ?? 0) : 0;
    if (queued > 0 && queued + size > queuedBytes) return end('limit', 1013, 'Bff.ReaderTooSlow');
    bytes[from] += size;
    if (target.readyState === open) target.send(data as string | ArrayBuffer);
  };
  upstream.accept();
  browser.accept();
  browser.addEventListener('message', (event) => forward('up', upstream, event.data));
  upstream.addEventListener('message', (event) => forward('down', browser, event.data));
  browser.addEventListener('close', (event) => {
    if (finished) return;
    close(upstream, event.code, event.reason);
    finish('browser');
  });
  upstream.addEventListener('close', (event) => {
    if (finished) return;
    // The backend's own close (an expiry, Tasselli's revocation) reaches the browser with its code and reason.
    close(browser, event.code, event.reason);
    finish('upstream');
  });
  browser.addEventListener('error', () => end('browser', 1011, ''));
  upstream.addEventListener('error', () => end('upstream', 1011, ''));
  const timer = setInterval(due, workersCheckMs);
  opened((cause) => {
    requested ??= cause;
  });
}

