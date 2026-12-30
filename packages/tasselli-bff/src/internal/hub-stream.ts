import type { BffEvent, BffHandler } from '../core/event.ts';
import type { KitContext } from '../core/context.ts';
import type { Bff } from '../core/index.ts';
import { holdRenewal, isAccessRefusal, isPlaceRefusal, noteHandshake, placeRefused, readAccessRefusal } from './access-refusal.ts';
import { AppError } from './app-error.ts';
import { bffInternals } from './bff-internals.ts';
import { clientAddressReader } from './client-address.ts';
import { answerError } from './error-response.ts';
import { flowAccess } from './flow-context.ts';
import { headersFrom } from './header-values.ts';
import { hubClient, workersHubSocket, type HubConnector, type HubOutcome, type HubSocket, type WorkersHubSocketSource } from './hub-protocol.ts';
import { identityListeners } from './identity-listeners.ts';
import { createRealtimeLimiter } from './realtime-relay.ts';
import { BffConfigurationError } from './settings.ts';
import { defaultSend, forwardedHeaders, safePath } from './target.ts';
import { childTraceparent, visibleTraceId, type TraceLocals } from '../core/trace.ts';
import { forwardedUserAgent } from '../core/transport.ts';

// The server-sent event fallback of a hub that pushes content-free notices, shared by the notification stream and the
// presence stream: admission checks, caps, eviction, lifetime and the `retry` and `denied` rules are one piece of code,
// so a fix reaches both. What differs is `HubStreamKind`.

const encoder = new TextEncoder();
const streamHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store', 'x-accel-buffering': 'no' };
const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;

type Verdict = Exclude<HubOutcome, 'watching'>;

// An access refusal is about the place, and it lasts: the reconnect waits longer than after any other failure. A page also
// reads its inbox on each reconnect.
const refusedRetryMs = [30_000, 60_000] as const;

// Refusals before or during the context work, and of the hub handshake: 401, 403 and 404 are verdicts on the person or the
// scope; everything else (a version race, a cap, an unreachable backend) may pass on a reconnect. So may the access
// policy's refusal, which keeps the session: the person may be back on an allowed network a minute later.
function outcomeOf(status: number, code: string | undefined): Verdict | 'refused' {
  if (isAccessRefusal(status, code)) return 'refused';
  return status === 401 || status === 403 || status === 404 ? 'denied' : 'retry';
}

function positiveLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TypeError(`stream.limits.${name} must be a whole number of at least 1.`);
  return value;
}

/** The fixed numbers of a stream (NT 10.2): heartbeat, renewal floor, lifetime cap and reconnect delay. */
export interface HubStreamDefaults {
  hub: string;
  heartbeatMs: number;
  pingMs: number;
  idleMs: number;
  minAccessMs: number;
  handshakeTimeoutMs: number;
  messageBytes: number;
  minLifetimeMs: number;
  maxLifetimeMs: number;
  closeGraceMs: number;
  retryMs: readonly [number, number];
  limits: { perContext: number; perClientIp: number; perProcess: number };
}

/** The numbers both streams run on (NT 10.2); each stream adds its own hub path. */
export const sharedStreamTiming = Object.freeze({
  heartbeatMs: 25_000,
  pingMs: 15_000,
  idleMs: 45_000,
  minAccessMs: 90_000,
  handshakeTimeoutMs: 10_000,
  messageBytes: 65_536,
  minLifetimeMs: 30_000,
  maxLifetimeMs: 5 * 60_000,
  closeGraceMs: 5_000,
  retryMs: [3_000, 10_000] as const,
  limits: Object.freeze({ perContext: 6, perClientIp: 30, perProcess: 5_000 }),
});

/** The options every stream shares: the notification stream's and the presence stream's. */
export interface HubStreamOptions {
  /** False (the default) makes the stream answer 404 `Bff.RouteRejected`. */
  enabled?: boolean;
  /** The backend path of the hub. */
  hub?: string;
  /** Opens the upstream hub WebSocket; without it the stream uses the send port with an `Upgrade` fetch (Workers only). */
  connect?: HubConnector;
  /** Open streams per browser context, per client address (for IPv6 its /64 network) and per process or isolate. */
  limits?: { perContext?: number; perClientIp?: number; perProcess?: number };
}

/** What one kind of stream is: its hub, its event, its Watch call and its words in the log and the errors. */
export interface HubStreamKind<Product, E extends BffEvent = BffEvent> {
  defaults: HubStreamDefaults;
  /** The words of the log lines and the configuration error: `notification` or `presence`. */
  label: string;
  /** The factory the product called, for the error of a BFF that createBff did not return. */
  factory: string;
  /** The `event:` name the browser receives for each pushed notice. */
  event: string;
  /** The hub method the stream invokes once, and the pushed target that carries a notice. */
  method: string;
  target: string;
  /** The suffix of the HubException that stops the stream. */
  deniedCode: string;
  /** A pushed target that ends the watch, when the hub has one (presence). */
  deniedTarget?: string;
  /** The arguments of the Watch call, from the request and the context; they run inside the admission checks. */
  watchArguments: (event: E, context: KitContext<Product>) => Promise<string[]>;
}

function discardSocket(socket: WorkersHubSocketSource | null | undefined) {
  if (!socket) return;
  try {
    socket.accept();
    socket.close(1001, 'Bff.ConnectionEnded');
  } catch {
    // Already closed.
  }
}

type Ends = Set<(outcome: Verdict) => void>;

interface SharedStreams {
  limits: Record<string, number>;
  limiter: ReturnType<typeof createRealtimeLimiter>;
  registry: Map<string, Ends>;
  streams: Map<string, Array<{ evict: () => void }>>;
  evictedAt: Map<string, number>;
  endedAt: Map<string, { at: number; outcome: Verdict }>;
  mayEvict: (id: string, now: number) => boolean;
}

// The caps, the registry of open streams and the eviction belong to the BFF, not to one kind of stream: a browser's
// notification stream and presence stream count against the same limits and the oldest of either gives way.
const shared = new WeakMap<object, SharedStreams>();

function sharedStreams<Product, State, E extends BffEvent = BffEvent>(
  bff: Bff<Product, State, E>,
  limits: Record<string, number>,
  defaults: HubStreamDefaults,
  listeners: NonNullable<ReturnType<typeof identityListeners.get>>,
  access: NonNullable<ReturnType<typeof flowAccess.get>>,
  explicit: boolean,
): SharedStreams {
  const known = shared.get(bff);
  if (known) {
    if (explicit && Object.keys(limits).some((name) => limits[name] !== known.limits[name])) {
      throw new TypeError('stream.limits are shared by the notification and presence streams of one BFF: set them once, or to the same values.');
    }
    return known;
  }
  // A reservation whose release never ran (a request the runtime dropped during admission) frees itself once no stream
  // could still be using it: admission, the handshake and Watch, the longest life and a margin.
  const limiter = createRealtimeLimiter(limits as { perContext: number; perClientIp: number; perProcess: number }, { expireMs: 2 * defaults.handshakeTimeoutMs + defaults.maxLifetimeMs + 60_000 });
  // Browser id -> the end requests of its open streams. A request only marks the stream: on Workers a stream's I/O
  // belongs to the request that opened it, so its own timer ends it.
  const registry = new Map<string, Ends>();
  // Browser id -> its open streams, oldest first. At the per-browser cap the oldest gives its place to a new one that
  // passed every check and watches, at most once per browser per minute: a stream whose browser left without the
  // runtime telling the stream (seen in local workerd) cannot lock the browser out, a refused request never ends a live
  // stream, and a browser with more tabs than the cap does not cycle them.
  const streams = new Map<string, Array<{ evict: () => void }>>();
  const evictedAt = new Map<string, number>();
  const evictionWindowMs = 60_000;
  const mayEvict = (id: string, now: number) => {
    for (const [key, at] of evictedAt) if (at <= now - evictionWindowMs) evictedAt.delete(key);
    return !evictedAt.has(id) && (streams.get(id)?.length ?? 0) > 0;
  };
  const endedAt = new Map<string, { at: number; outcome: Verdict }>();
  const ending = new Set(['signIn', 'signOut', 'revokeAll', 'sessionExpired', 'securityResetFinished']);
  listeners.add((_event, context, name) => {
    if (!ending.has(name)) return;
    const id = access.openedId(context);
    if (id === undefined) return;
    // A sign-in moves the browser to another session: reconnect under it. Every other end stops the stream.
    const outcome = name === 'signIn' ? 'retry' : 'denied';
    const now = Date.now();
    for (const [key, entry] of endedAt) if (entry.at < now - defaults.handshakeTimeoutMs - 30_000) endedAt.delete(key);
    endedAt.set(id, { at: now, outcome });
    for (const end of [...(registry.get(id) ?? [])]) end(outcome);
  });
  const state = { limits, limiter, registry, streams, evictedAt, endedAt, mayEvict };
  shared.set(bff, state);
  return state;
}

/** The server-sent event fallback (NT 10.2, RT 2.3): one upstream hub connection per browser stream. */
export function hubStream<Product, State, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, options: HubStreamOptions | undefined, kind: HubStreamKind<Product, E>): BffHandler<E> {
  if (options !== undefined && (typeof options !== 'object' || options === null)) throw new TypeError('stream must be an object.');
  if (!options?.enabled) return async (event) => answerError(new AppError('Bff.RouteRejected', 404), event);
  const defaults = kind.defaults;
  const hub = options.hub ?? defaults.hub;
  if (typeof hub !== 'string' || !safePath(hub) || hub.includes('?')) throw new TypeError('stream.hub must be an absolute, safe backend path.');
  if (options.connect !== undefined && typeof options.connect !== 'function') throw new TypeError('stream.connect must be a function.');
  const limits = { ...defaults.limits, ...options.limits };
  for (const [name, value] of Object.entries(limits)) positiveLimit(value, name);
  const internals = bffInternals.get(bff)!;
  const listeners = identityListeners.get(bff.session);
  const access = flowAccess.get(bff.layer);
  if (!listeners || !access) throw new TypeError(`${kind.factory} needs the BFF that createBff returned.`);
  const { limiter, registry, streams, evictedAt, endedAt, mayEvict } = sharedStreams(bff, limits, defaults, listeners, access, options.limits !== undefined);
  const send = internals.send ?? defaultSend(bff.config, internals.bindings);
  const readAddress = clientAddressReader();
  const connect = options.connect;
  const { session, layer } = bff;
  const strategy = session.strategy;
  const names = internals.headers;
  const retryDelay = ([low, high] = defaults.retryMs) => {
    return low + Math.floor(Math.random() * (high - low + 1));
  };
  // An answer that tells EventSource what to do and ends: any status but 200 or another content type would make it
  // give up for good, so every verdict after admission is a 200 event stream.
  const verdictStream = (outcome: Verdict | 'refused', traceId: string): Response => {
    const text = outcome === 'denied' ? 'event: denied\ndata: {}\n\n' : `retry: ${retryDelay(outcome === 'refused' ? refusedRetryMs : undefined)}\n\n`;
    return new Response(text, { status: 200, headers: { ...streamHeaders, 'X-Trace-Id': traceId } });
  };

  const log = (traceId: string, line: string) => console.info(`[trace ${traceId}] ${kind.label[0]!.toUpperCase()}${kind.label.slice(1)} stream ${line}`);

  // The upstream socket: the product's connector to the configured origin, or the send port on Workers.
  async function open(event: E, headers: Record<string, string>, origin: string | undefined) {
    if (connect) {
      if (origin === undefined) throw new AppError('Bff.InvalidConfiguration', 503);
      return connect({ url: new URL(hub, origin).href, headers, timeoutMs: defaults.handshakeTimeoutMs });
    }
    const target = send(event);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new AppError('Bff.BackendUnavailable', 503)), defaults.handshakeTimeoutMs)));
    timeout.catch(() => undefined);
    // Never follow a redirect: the handshake carries the BFF secret and the session cookies.
    const fetched = target.fetch(new URL(hub, target.origin), { headers, redirect: 'manual' });
    let answer: Response;
    try {
      answer = await Promise.race([fetched, timeout]);
    } catch (error) {
      void fetched.then((late) => discardSocket((late as Response & { webSocket?: WorkersHubSocketSource | null }).webSocket)).catch(() => undefined);
      if (error instanceof AppError) throw error;
      return { status: 0 };
    } finally {
      clearTimeout(timer);
    }
    const socket = (answer as Response & { webSocket?: WorkersHubSocketSource | null }).webSocket;
    if (answer.status !== 101 || !socket) {
      discardSocket(socket);
      const code = await readAccessRefusal(answer);
      return { status: answer.status === 101 ? 502 : answer.status, ...(code === undefined ? {} : { code }) };
    }
    return { status: 101 as const, socket: workersHubSocket(socket) };
  }

  interface Watched {
    socket: HubSocket;
    watchArguments: string[];
    accessExpiresAt: number;
    browserId: string;
    /** What the per-address cap counts under. */
    network: string;
    traceId: string;
    started: number;
    /** The browser's request signal, never its request. */
    signal: AbortSignal | undefined;
    /** Releases the place taken at admission; undefined at the per-browser cap, where the oldest stream gives way. */
    reservation: (() => void) | undefined;
  }

  // Watches over an open hub socket and answers the event stream. Its closures live as long as the stream, and closures
  // made in one scope share all of it: out of the handler, they hold neither the request nor its cookies and locals.
  async function watchStream({ socket, watchArguments, accessExpiresAt, browserId, network, traceId, started, signal, reservation }: Watched): Promise<Response> {
    let release = reservation ?? (() => undefined);
    let client: ReturnType<typeof hubClient> | undefined;
    try {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      // A reader that does not keep up gets one event for all the notices it missed: each only says "read again".
      let noticePending = false;
      const noticeEvent = encoder.encode(`event: ${kind.event}\ndata: {}\n\n`);
      const notice = () => {
        if (finished) return;
        if (!controller || (controller.desiredSize ?? 1) <= 0) noticePending = true;
        else controller.enqueue(noticeEvent);
      };
      let finished = false;
      let requested: Verdict | undefined;
      let requestedBy: 'signOut' | 'upstream' | 'limit' = 'upstream';
      let requestedAt = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      // Denied wins: a sign-out closes the backend's hub connection first, and its identity event follows.
      const requestEnd = (outcome: Verdict, by: 'signOut' | 'upstream' | 'limit' = 'signOut') => {
        if (requested === 'denied' || requested === outcome) return;
        requested = outcome === 'denied' || requested === undefined ? outcome : requested;
        requestedBy = by;
        requestedAt = Date.now();
      };
      const finish = (outcome: Verdict | 'browser', why: string) => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        signal?.removeEventListener('abort', gone);
        client?.close();
        release();
        const ends = registry.get(browserId);
        ends?.delete(requestEnd);
        if (ends?.size === 0) registry.delete(browserId);
        const mine = streams.get(browserId)?.filter((item) => item !== entry);
        if (mine?.length) streams.set(browserId, mine);
        else streams.delete(browserId);
        if (outcome !== 'browser' && controller) {
          try {
            if (outcome === 'denied') controller.enqueue(encoder.encode('event: denied\ndata: {}\n\n'));
            controller.close();
          } catch {
            // The browser already went away.
          }
        }
        log(traceId, `closed cause=${why} durationMs=${Date.now() - started}`);
      };
      const gone = () => finish('browser', 'browser');
      client = hubClient(socket, {
        messageBytes: defaults.messageBytes,
        method: kind.method,
        arguments: watchArguments,
        target: kind.target,
        deniedCode: kind.deniedCode,
        ...(kind.deniedTarget === undefined ? {} : { deniedTarget: kind.deniedTarget }),
        pushed: notice,
        ended: (outcome) => requestEnd(outcome, 'upstream'),
      });
      const outcome = await client.watch(defaults.handshakeTimeoutMs);
      if (outcome !== 'watching') {
        client.close();
        release();
        log(traceId, `refused watch outcome=${outcome}`);
        return verdictStream(outcome, traceId);
      }
      if (!reservation) {
        // Admitted in full at the per-browser cap: the browser's oldest stream gives way, if no other did this minute.
        const oldest = streams.get(browserId)?.[0];
        const now = Date.now();
        if (oldest && mayEvict(browserId, now)) {
          evictedAt.set(browserId, now);
          oldest.evict();
        }
        const retaken = limiter.take(browserId, network);
        if (!('release' in retaken)) {
          client.close();
          log(traceId, `refused cap=${retaken.blocked}`);
          return verdictStream('retry', traceId);
        }
        release = retaken.release;
      }

      // Ends 30 s before the access credential, less 0 to 30 s of jitter, within 30 s and 5 minutes.
      const now = Date.now();
      const lifetime = Math.min(defaults.maxLifetimeMs, Math.max(defaults.minLifetimeMs, accessExpiresAt - now - 30_000 - Math.floor(Math.random() * 30_000)));
      // Never past the access credential: a session that cannot renew ends with it (and the grace of the relay).
      const endAt = Math.min(now + lifetime, accessExpiresAt + defaults.closeGraceMs);
      let heartbeatAt = now + defaults.heartbeatMs;
      let pingAt = now + defaults.pingMs;
      let ends = registry.get(browserId);
      if (!ends) registry.set(browserId, (ends = new Set()));
      ends.add(requestEnd);
      // Evicted: the place is free at once, the stream itself ends at its next check, from its own request.
      const entry = {
        evict: () => {
          release();
          requestEnd('retry', 'limit');
          const left = streams.get(browserId)?.filter((item) => item !== entry);
          if (left?.length) streams.set(browserId, left);
          else streams.delete(browserId);
        },
      };
      streams.set(browserId, [...(streams.get(browserId) ?? []), entry]);
      // A sign-out between the context work and this moment found nothing to end yet.
      const last = endedAt.get(browserId);
      if (last !== undefined && last.at >= started) requestEnd(last.outcome);
      log(traceId, 'opened');
      // Where the runtime reports a browser that left as an aborted request signal, the stream ends then too.
      // On Node the signal stays silent once its request was collected: there the cancelled body ends the stream.
      signal?.addEventListener('abort', gone, { once: true });
      if (signal?.aborted) gone();

      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          controller = stream;
          // The browser left before the body began.
          if (finished) return stream.close();
          stream.enqueue(encoder.encode(`retry: ${retryDelay()}\n\n`));
          if (noticePending) {
            noticePending = false;
            stream.enqueue(noticeEvent);
          }
          // One timer in the stream's own request: ends asked for elsewhere, the lifetime, the heartbeat and the pings.
          timer = setInterval(() => {
            const at = Date.now();
            // A retry waits a second for an identity event that would make it a denial.
            if (requested === 'denied' || (requested === 'retry' && (requestedBy === 'limit' || at - requestedAt >= 1_000))) return finish(requested, requestedBy);
            if (at >= endAt) return finish('retry', 'expiry');
            if (at - client!.lastSeen() >= defaults.idleMs) return finish('retry', 'idle');
            if (at >= pingAt) {
              pingAt = at + defaults.pingMs;
              client!.ping();
            }
            if (at >= heartbeatAt) {
              heartbeatAt = at + defaults.heartbeatMs;
              // A reader with data still queued needs no heartbeat.
              if ((stream.desiredSize ?? 1) > 0) stream.enqueue(encoder.encode(':\n\n'));
            }
          }, 1_000);
        },
        pull(stream) {
          if (!noticePending || finished) return;
          noticePending = false;
          stream.enqueue(noticeEvent);
        },
        cancel() {
          finish('browser', 'browser');
        },
      });
      return new Response(body, { status: 200, headers: { ...streamHeaders, 'X-Trace-Id': traceId } });
    } catch (error) {
      client?.close();
      release();
      throw error;
    }
  }

  return async (event) => {
    const locals = event.locals as TraceLocals;
    const traceId = visibleTraceId(locals.trace) ?? 'unknown';
    const request = event.request;
    if (request.method !== 'GET') return answerError(new AppError('Bff.RouteRejected', 404), event);
    let settings;
    try {
      settings = bff.config(event);
    } catch (failure) {
      if (!(failure instanceof BffConfigurationError)) throw failure;
      return answerError(new AppError(failure.code, failure.status), event);
    }
    // A GET outside SvelteKit's form check: Origin, when the browser sends one, and Sec-Fetch-Site guard it.
    const origin = request.headers.get('origin');
    // EventSource sends Sec-Fetch-Mode cors and Sec-Fetch-Dest empty; a navigation, a frame or a script include does not.
    const mode = request.headers.get('Sec-Fetch-Mode');
    const destination = request.headers.get('Sec-Fetch-Dest');
    if (
      (origin !== null && origin !== settings.publicOrigin) ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site' ||
      (mode !== null && mode !== 'cors') ||
      (destination !== null && destination !== 'empty')
    ) {
      return answerError(new AppError('Bff.CsrfRejected', 403), event);
    }
    if (!connect && typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'function') {
      console.error(`[trace ${traceId}] Invalid configuration: the ${kind.label} stream on Node needs stream.connect (nodeHubConnector from /node-server)`);
      return answerError(new AppError('Bff.InvalidConfiguration', 503), event);
    }
    if (connect && settings.backend.kind !== 'origin') {
      console.error(`[trace ${traceId}] Invalid configuration: the ${kind.label} stream connector needs a backend origin`);
      return answerError(new AppError('Bff.InvalidConfiguration', 503), event);
    }
    // No context cookie: no context work at all, and nothing to watch.
    const browserId = settings.store ? event.cookies.get(settings.store.contextCookie) : undefined;
    if (!browserId || !browserIdPattern.test(browserId)) return verdictStream('denied', traceId);
    const { address, network } = readAddress(event);
    const taken = limiter.take(browserId, network);
    // Only the per-browser cap can be lifted, by the eviction once this request watches; the others answer a retry.
    if (!('release' in taken) && (taken.blocked !== 'perContext' || !mayEvict(browserId, Date.now()))) return verdictStream('retry', traceId);
    const release: () => void = 'release' in taken ? taken.release : () => undefined;
    const started = Date.now();
    try {
      // The context is held only for the checks and a renewal, never for the stream: the per-browser queue would block
      // every other request of the browser behind it.
      const admitted = await layer.withContext(event, async (context) => {
        const facts = strategy.inspect(event, context);
        if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
        // Before the scope callback, which may read the state and renew.
        holdRenewal(context, facts, defaults.minAccessMs);
        const watchArguments = await kind.watchArguments(event, context);
        // Renew before the first byte: no refresh happens inside a stream.
        if (facts.refreshable && (facts.accessExpiresAt === null || facts.accessExpiresAt - Date.now() < defaults.minAccessMs)) await session.renew!(event, context);
        const accessExpiresAt = strategy.inspect(event, context).accessExpiresAt;
        if (accessExpiresAt === null || accessExpiresAt <= Date.now()) throw new AppError('Bff.SessionExpired', 401);
        const cookie = headersFrom(strategy.requestHeaders(event, context, hub)).get('cookie');
        if (!cookie) throw new AppError('Bff.SignInRequired', 401);
        return { watchArguments, cookie, accessExpiresAt, refusedBefore: placeRefused(context) };
      });
      const headers: Record<string, string> = { Upgrade: 'websocket', Origin: settings.publicOrigin, Cookie: admitted.cookie };
      if (address !== undefined) headers[names.clientIp] = address;
      headers[names.bffSecret] = settings.bffSecret;
      Object.assign(headers, forwardedHeaders(settings));
      if (locals.trace) headers[names.traceparent] = childTraceparent(locals.trace);
      if (settings.traceSecret) headers[names.traceSecret] = settings.traceSecret;
      const agent = forwardedUserAgent(request.headers);
      if (agent !== undefined) headers['User-Agent'] = agent;

      const opened = await open(event, headers, settings.backend.kind === 'origin' ? settings.backend.origin : undefined);
      if (!('socket' in opened)) {
        if (!admitted.refusedBefore && isPlaceRefusal(opened.status, opened.code)) await noteHandshake(bff, event, { hub, cookie: admitted.cookie }, true).catch(() => undefined);
        release();
        // A refused handshake: 401 after a revocation, 403 or 404 for a hub the person may not open, or the access policy.
        const outcome = outcomeOf(opened.status, opened.code);
        const code = isAccessRefusal(opened.status, opened.code) ? ` code=${opened.code}` : '';
        log(traceId, `refused upstream=${opened.status}${code} outcome=${outcome === 'refused' ? 'retry' : outcome}`);
        return verdictStream(outcome, traceId);
      }

      if (admitted.refusedBefore) await noteHandshake(bff, event, { hub, cookie: admitted.cookie }, false).catch(() => undefined);

      return await watchStream({ socket: opened.socket, watchArguments: admitted.watchArguments, accessExpiresAt: admitted.accessExpiresAt, browserId, network, traceId, started, signal: request.signal, reservation: 'release' in taken ? release : undefined });
    } catch (error) {
      release();
      if (!(error instanceof AppError)) console.error(`[trace ${traceId}] ${kind.label[0]!.toUpperCase()}${kind.label.slice(1)} stream failed: ${error instanceof Error ? error.name : 'unknown'}`);
      if (error instanceof AppError && error.status === 503 && error.code === 'Bff.InvalidConfiguration') return answerError(error, event);
      return verdictStream(error instanceof AppError ? outcomeOf(error.status, error.code) : 'retry', traceId);
    }
  };
}
