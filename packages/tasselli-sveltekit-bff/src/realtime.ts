import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { accessRefusalError, background, holdRenewal, isPlaceRefusal, noteHandshake, placeRefused, readAccessRefusal } from './internal/access-refusal.ts';
import { AppError } from './internal/app-error.ts';
import { bffInternals } from './internal/bff-internals.ts';
import { clientAddressReader } from './internal/client-address.ts';
import { answerError, errorOrigin } from './internal/error-response.ts';
import { flowAccess } from './internal/flow-context.ts';
import { headersFrom } from './internal/header-values.ts';
import { identityListeners } from './internal/identity-listeners.ts';
import { readText } from './internal/json-body.ts';
import { createRealtimeLimiter, discard, relayWorkersSockets, workersQueuedBytes, type WorkersSocket } from './internal/realtime-relay.ts';
import { realtimeSinkKey, realtimeSinkVersion } from './internal/realtime-sink.ts';
import { BffConfigurationError, type BffSettings } from './internal/settings.ts';
import { defaultSend, forwardedHeaders, safePath } from './internal/target.ts';
import { childTraceparent, traceFromRequest, visibleTraceId, type TraceLocals, type TraceTrust } from './trace.ts';
import { forwardedUserAgent } from './transport.ts';

// Realtime (ASP.NET Core SignalR over WebSockets) through the BFF. The gate holds all policy and runs on the real
// SvelteKit request on both runtimes; the Workers relay below and the Node server wrapper (/node-server) only move
// messages or bytes. The browser never sees the backend, a backend cookie or a token: the gate builds the upstream
// handshake from scratch with the sealed session cookies, as the transport does for every other call.

/** One hub the browser may open: `<prefix>/<name>` relays to the backend hub at `path`. */
export interface RealtimeHub {
  /** 1 to 32 lowercase letters, digits or hyphens, starting with a letter. */
  name: string;
  /** The backend hub path, exact (no query). */
  path: string;
}

export interface RealtimeLimits {
  /** Open connections per browser context. Default 6. */
  perContext?: number;
  /** Open connections per client address, which for IPv6 is the /64 network. Default 30. */
  perClientIp?: number;
  /** Open connections per process (per isolate on Workers). Default 5000. */
  perProcess?: number;
  /** Node: bytes buffered per direction before the connection ends. Default 1 MiB. On Workers the bound is 4 MiB, or this value when it is larger. */
  bufferedBytes?: number;
  /** Workers: the largest message relayed either way; a larger one closes with 1009. Default 65536. */
  messageBytes?: number;
}

export interface RealtimeOptions {
  /** The public path prefix; must not overlap the API base. Default `/realtime`. */
  prefix?: string;
  /** The allowlist of hubs. */
  hubs: readonly RealtimeHub[];
  /** The prepare request refreshes when the access credential has less than this left. Default 90 seconds. */
  minAccessMs?: number;
  /** The longest a connection lives when the access expiry is unknown (a transient session). Default 15 minutes. */
  maxLifetimeMs?: number;
  /** The BFF ends a connection this long after the access credential expires. Default 5 seconds. */
  closeGraceMs?: number;
  /** The upstream handshake must answer within this. Default 10 seconds. */
  handshakeTimeoutMs?: number;
  /** Node: no byte either way for this long ends the connection. Default 45 seconds; above 30 seconds. */
  idleTimeoutMs?: number;
  limits?: RealtimeLimits;
  /** True when createBff got a `send` port; on Node the server wrapper then needs `realtime.tls`. */
  customSend?: boolean;
  /**
   * How a verified prepare proves the session is alive: `state` reads the authentication state (needs
   * `MapTasselliIdentity`), `refresh` renews the session. Default `state`.
   */
  verify?: 'state' | 'refresh';
  /** Subprotocols the gate accepts from the browser and forwards. SignalR offers none. Default none. */
  protocols?: readonly string[];
  /** The trace trust of createHandle; the realtime handle runs before it. */
  trace?: { trust?: TraceTrust };
  /** The host check of createHandle (`header` by default). */
  hostCheck?: 'header' | 'url';
}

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

/** The answer of the Node server wrapper to an admission: 101 once it relays, else the upstream status (0: no answer). */
export interface RealtimeConnectResult {
  status: number;
  /** The access policy's code, when the refused handshake named it. */
  code?: string;
}

/** What the start-up probe of the Node server wrapper learns from the realtime handle. */
export interface RealtimeProbeAnswer {
  version: typeof realtimeSinkVersion;
  prefix: string;
  hubs: string[];
  customSend: boolean;
}

/**
 * The object the Node server wrapper puts on `platform.req` under `Symbol.for('tasselli.realtime.upgrade')`. Only the
 * wrapper sets it, on its own upgrade and probe requests; a browser request cannot.
 */
export type RealtimeUpgradeSink =
  | { version: number; kind: 'probe'; answer(info: RealtimeProbeAnswer): void }
  | { version: number; kind: 'upgrade'; connect(admission: RealtimeAdmission): Promise<RealtimeConnectResult> };

export interface Realtime {
  /** First in `sequence(realtime.handle, kitHandle, productHandle)`. */
  handle: Handle;
  /** The POST the client helper calls before every connect (mount it at the path the helper uses). */
  prepare: RequestHandler;
  readonly prefix: string;
  readonly hubs: readonly RealtimeHub[];
}

export { realtimeSinkKey, realtimeSinkVersion } from './internal/realtime-sink.ts';

export { realtimeSessionChangedReason, realtimeSignedOutReason } from './internal/realtime-relay.ts';

/** The decided defaults (RT 5.5, decision 3). */
export const realtimeDefaults = Object.freeze({
  prefix: '/realtime',
  minAccessMs: 90_000,
  maxLifetimeMs: 15 * 60_000,
  closeGraceMs: 5_000,
  handshakeTimeoutMs: 10_000,
  idleTimeoutMs: 45_000,
  limits: Object.freeze({ perContext: 6, perClientIp: 30, perProcess: 5_000, bufferedBytes: 1 << 20, messageBytes: 65_536 }),
});

const hubName = /^[a-z][a-z0-9-]{0,31}$/;
const prefixPattern = /^(?:\/[a-z0-9][a-z0-9-]{0,31}){1,4}$/;
const keyPattern = /^[A-Za-z0-9+/]{22}==$/;
const tokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;
// SignalR's default keep-alive is 15 seconds; an idle timeout must let at least two pings through.
const minIdleMs = 30_000;
// The bytes of a prepare request's body, which holds `{ verify }` at most.
const prepareBodyLimit = 1024;

function positive(value: unknown, name: string, minimum = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new TypeError(`realtime ${name} must be a whole number of at least ${minimum}.`);
  return value;
}

// The refusals of upstream answers (gate step 9): never the backend's own body or headers, and of its codes only the access
// policy's, which says the session is still good.
function upstreamRefusal(status: number, code?: string): AppError {
  const refused = accessRefusalError(status, code);
  if (refused) return refused;
  if (status === 401) return new AppError('Bff.SessionExpired', 401);
  if (status === 403) return new AppError('Bff.Forbidden', 403);
  if (status === 404) return new AppError('Bff.RouteRejected', 404);
  if (status === 0) return new AppError('Bff.BackendUnavailable', 503);
  return new AppError('Bff.InvalidBackendResponse', 502);
}

// A version race is retried by the client's automatic reconnect; only a refused refresh ends the session.
const retryable = (error: unknown) =>
  error instanceof AppError && error.status === 409 && (error.code === 'Bff.ContextConflict' || error.code === 'Authentication.RefreshConflict');

function retryLater(error: AppError): AppError {
  return new AppError(error.code, 409, { source: error.source, retryAfterSeconds: 1 });
}

// A cookie jar the gate's context cannot write to: the answer of a handle that does not call resolve carries none.
function cookieless(event: RequestEvent): RequestEvent {
  const refuse = () => {
    throw new AppError('Bff.SignInRequired', 401);
  };
  const cookies = Object.create(event.cookies, { set: { value: refuse }, delete: { value: refuse } }) as RequestEvent['cookies'];
  return { ...event, cookies } as RequestEvent;
}

/** Builds the realtime gate, the Workers relay, the prepare handler and the sign-out registry for one `createBff`. */
export function createRealtime<Product, State>(bff: Bff<Product, State>, options: RealtimeOptions): Realtime {
  const internals = bffInternals.get(bff);
  const listeners = identityListeners.get(bff.session);
  const access = flowAccess.get(bff.layer);
  if (!internals || !listeners || !access) throw new TypeError('createRealtime needs the object createBff returned.');
  const prefix = options.prefix ?? realtimeDefaults.prefix;
  if (typeof prefix !== 'string' || !prefixPattern.test(prefix)) throw new TypeError('realtime prefix must be an absolute path of lowercase segments, without a trailing slash.');
  if (!Array.isArray(options.hubs) || options.hubs.length === 0) throw new TypeError('realtime needs at least one hub.');
  const hubs = new Map<string, string>();
  for (const hub of options.hubs) {
    if (!hub || typeof hub.name !== 'string' || !hubName.test(hub.name)) throw new TypeError('A realtime hub name is 1 to 32 lowercase letters, digits or hyphens, starting with a letter.');
    if (hubs.has(hub.name)) throw new TypeError(`Realtime hub ${hub.name} is listed twice.`);
    if (typeof hub.path !== 'string' || !safePath(hub.path) || hub.path.includes('?')) throw new TypeError(`Realtime hub ${hub.name} needs an absolute, safe backend path.`);
    hubs.set(hub.name, hub.path);
  }
  const minAccessMs = positive(options.minAccessMs ?? realtimeDefaults.minAccessMs, 'minAccessMs', 0);
  const maxLifetimeMs = positive(options.maxLifetimeMs ?? realtimeDefaults.maxLifetimeMs, 'maxLifetimeMs');
  const closeGraceMs = positive(options.closeGraceMs ?? realtimeDefaults.closeGraceMs, 'closeGraceMs', 0);
  const handshakeTimeoutMs = positive(options.handshakeTimeoutMs ?? realtimeDefaults.handshakeTimeoutMs, 'handshakeTimeoutMs');
  const idleTimeoutMs = positive(options.idleTimeoutMs ?? realtimeDefaults.idleTimeoutMs, 'idleTimeoutMs', minIdleMs + 1);
  const limits = { ...realtimeDefaults.limits, ...options.limits };
  for (const [name, value] of Object.entries(limits)) positive(value, `limits.${name}`);
  const verify = options.verify ?? 'state';
  if (verify !== 'state' && verify !== 'refresh') throw new TypeError("realtime verify is 'state' or 'refresh'.");
  const protocols = new Set(options.protocols ?? []);
  for (const protocol of protocols) if (typeof protocol !== 'string' || !tokenPattern.test(protocol)) throw new TypeError('A realtime protocol must be a token.');
  // createBff knows whether it got a send port; a declaration that contradicts it is a configuration error.
  const customSend = internals.send !== undefined;
  if (options.customSend !== undefined && options.customSend !== customSend) throw new TypeError(`realtime customSend is ${customSend}: createBff ${customSend ? 'got' : 'did not get'} a send port.`);
  const names = internals.headers;
  // A place whose release never ran (a request the runtime dropped during the gate or the handshake) frees itself once no
  // connection could still be using it: the gate, the handshake, the longest life and a margin.
  const limiter = createRealtimeLimiter(limits, { expireMs: 2 * handshakeTimeoutMs + maxLifetimeMs + 60_000 });
  const readAddress = clientAddressReader();
  const send = internals.send ?? defaultSend(bff.config, internals.bindings);
  const session = bff.session;
  const strategy = session.strategy;

  // Browser id -> the end functions of its open connections, in this process or isolate.
  const registry = new Map<string, Set<(cause: RealtimeEndCause) => void>>();
  const endAll = (id: string | undefined, cause: RealtimeEndCause) => {
    const ends = id === undefined ? undefined : registry.get(id);
    if (!ends) return;
    for (const end of [...ends]) end(cause);
  };
  // A sign-in also ends them: the context moves to a new id, and a socket opened before never carries over.
  const ending = new Set(['signIn', 'signOut', 'revokeAll', 'sessionExpired', 'securityResetFinished']);
  // When each browser last ended its identity, so a handshake admitted before and opened after still ends. Entries
  // older than any handshake can be are dropped.
  const endedAt = new Map<string, { at: number; cause: RealtimeEndCause }>();
  const endedWindowMs = handshakeTimeoutMs + 30_000;
  listeners.add((_event, context, name) => {
    if (!ending.has(name)) return;
    const id = access.openedId(context);
    if (id === undefined) return;
    const now = Date.now();
    for (const [key, entry] of endedAt) if (entry.at < now - endedWindowMs) endedAt.delete(key);
    endedAt.set(id, { at: now, cause: name === 'signIn' ? 'signIn' : 'signOut' });
    endAll(id, name === 'signIn' ? 'signIn' : 'signOut');
  });

  const log = (traceId: string, line: string) => console.info(`[trace ${traceId}] Realtime ${line}`);

  interface Admitted {
    admission: RealtimeAdmission;
    release: () => void;
    /** Keeps what the hub's handshake said of the place, for prepare: whether the access policy refused it. */
    note: (status: number, code: string | undefined) => Promise<void>;
  }

  // The callbacks live as long as the connection, and closures made in one scope share all of it: built here, from plain
  // values, they hold neither the request nor its cookies and locals.
  function admissionFor(handshake: Pick<RealtimeAdmission, 'hub' | 'url' | 'headers' | 'protocol' | 'traceId' | 'closeAt'>, browserId: string, release: () => void): RealtimeAdmission {
    const { hub, traceId } = handshake;
    let ended = false;
    let end: ((cause: RealtimeEndCause) => void) | undefined;
    const started = Date.now();
    return Object.freeze({
      ...handshake,
      handshakeTimeoutMs,
      idleTimeoutMs,
      bufferedBytes: limits.bufferedBytes,
      opened(fn: (cause: RealtimeEndCause) => void) {
        if (ended || end) return;
        end = fn;
        let ends = registry.get(browserId);
        if (!ends) registry.set(browserId, (ends = new Set()));
        ends.add(fn);
        log(traceId, `opened hub=${hub}`);
        // A sign-out between the gate's context read and this moment found nothing to end yet.
        const last = endedAt.get(browserId);
        if (last !== undefined && last.at >= started) fn(last.cause);
      },
      ended(cause: RealtimeEndCause, bytes?: { up: number; down: number }) {
        if (ended) return;
        ended = true;
        release();
        if (end) {
          const ends = registry.get(browserId);
          ends?.delete(end);
          if (ends?.size === 0) registry.delete(browserId);
          log(traceId, `closed hub=${hub} cause=${cause} durationMs=${Date.now() - started} bytesUp=${bytes?.up ?? 0} bytesDown=${bytes?.down ?? 0}`);
        }
      },
    });
  }

  async function gate(event: RequestEvent, settings: Readonly<BffSettings>, node: boolean): Promise<Admitted> {
    const request = event.request;
    const headers = request.headers;
    // Step 2: a well-formed upgrade of an allowlisted hub, without any query (a bare trailing ? included).
    const name = event.url.pathname.slice(prefix.length + 1);
    const hubPath = hubs.get(name);
    const key = headers.get('sec-websocket-key') ?? '';
    if (
      request.method !== 'GET' ||
      headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
      headers.get('sec-websocket-version') !== '13' ||
      !keyPattern.test(key) ||
      !event.url.pathname.startsWith(`${prefix}/`) ||
      hubPath === undefined ||
      request.url.includes('?')
    ) {
      throw new AppError('Bff.RouteRejected', 404);
    }
    // Step 3: cross-site WebSocket hijacking; WebSockets are outside CORS and the browser sends the cookie.
    if (headers.get('origin') !== settings.publicOrigin || headers.get('Sec-Fetch-Site') === 'cross-site') throw new AppError('Bff.CsrfRejected', 403);
    // Step 4: no context cookie, no context work at all.
    const store = settings.store;
    if (!store) throw new AppError('Bff.InvalidConfiguration', 503);
    const browserId = event.cookies.get(store.contextCookie);
    if (!browserId || !browserIdPattern.test(browserId)) throw new AppError('Bff.SignInRequired', 401);
    // Step 5: the caps, reserved here and released on every later refusal.
    const { address, network } = readAddress(event);
    const release = limiter.reserve(browserId, network);
    if (!release) throw new AppError('Bff.RateLimited', 429, { retryAfterSeconds: 10 });
    try {
      // Step 6: the context opens read-only and is released before any socket work.
      const view = cookieless(event);
      const { cookie, accessExpiresAt, refusedBefore } = await bff.layer.withContext(view, async (context: KitContext<Product>) => {
        const facts = strategy.inspect(view, context);
        if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
        // The gate never refreshes: its answer cannot carry the context cookie, and a grant it could not store would be
        // lost while the backend already spent the refresh token. The prepare request refreshes first; a lapsed
        // credential here asks the client to run it (the helper's reconnect does).
        if (facts.accessExpiresAt === null || facts.accessExpiresAt <= Date.now()) throw new AppError('Bff.RefreshRequired', 401);
        const cookie = headersFrom(strategy.requestHeaders(view, context, hubPath)).get('cookie');
        if (!cookie) throw new AppError('Bff.SignInRequired', 401);
        return { cookie, accessExpiresAt: facts.accessExpiresAt, refusedBefore: placeRefused(context) };
      }, { cookieless: true });

      // Step 8: the upstream handshake, built from scratch.
      const trace = (event.locals as TraceLocals).trace!;
      const traceId = visibleTraceId(trace) ?? 'unknown';
      const upstream: Record<string, string> = { Upgrade: 'websocket', Origin: settings.publicOrigin, Cookie: cookie };
      if (address !== undefined) upstream[names.clientIp] = address;
      upstream[names.bffSecret] = settings.bffSecret;
      Object.assign(upstream, forwardedHeaders(settings));
      upstream[names.traceparent] = childTraceparent(trace);
      if (settings.traceSecret) upstream[names.traceSecret] = settings.traceSecret;
      const agent = forwardedUserAgent(headers);
      if (agent !== undefined) upstream['User-Agent'] = agent;
      if (node) {
        // Node relays bytes, so the browser's key must reach the backend; Workers fetch makes its own.
        upstream.Connection = 'Upgrade';
        upstream['Sec-WebSocket-Key'] = key;
        upstream['Sec-WebSocket-Version'] = '13';
      }
      const offered = (headers.get('sec-websocket-protocol') ?? '').split(',').map((item) => item.trim()).filter(Boolean);
      const protocol = offered.find((item) => protocols.has(item));
      if (protocol !== undefined) upstream['Sec-WebSocket-Protocol'] = protocol;

      const now = Date.now();
      const closeAt = Math.min(accessExpiresAt === Infinity ? Infinity : accessExpiresAt + closeGraceMs, now + maxLifetimeMs);
      const origin = settings.backend.origin;
      let url: string;
      if (node) {
        // The Node relay opens its own connection to the configured origin; a binding needs one named.
        if (origin === undefined) throw new AppError('Bff.InvalidConfiguration', 503);
        url = new URL(hubPath, origin).href;
      } else {
        url = hubPath;
      }
      const admission = admissionFor({ hub: name, url, headers: Object.freeze(upstream), protocol, traceId, closeAt }, browserId, release);
      const note = async (status: number, code: string | undefined) => {
        const refused = isPlaceRefusal(status, code);
        if (refused === refusedBefore || (status !== 101 && !refused)) return;
        // The answer stands whatever becomes of the note.
        await noteHandshake(bff, view, { hub: hubPath, cookie }, refused, { cookieless: true }).catch(() => undefined);
      };
      return { admission, release, note };
    } catch (error) {
      release();
      if (retryable(error)) throw retryLater(error as AppError);
      throw error;
    }
  }

  // Gate steps 9 and 10 on Workers: fetch the upgrade through the send port, relay messages through a new pair.
  async function relayWorkers(event: RequestEvent, admitted: Admitted): Promise<Response> {
    const { admission, note } = admitted;
    const Pair = (globalThis as { WebSocketPair?: new () => Record<'0' | '1', WorkersSocket> }).WebSocketPair!;
    let answer: Response;
    try {
      const target = send(event);
      const url = new URL(admission.url, target.origin);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new AppError('Bff.BackendUnavailable', 503)), admission.handshakeTimeoutMs)));
      timeout.catch(() => undefined);
      // Never follow a redirect: the handshake carries the BFF secret and the session cookies.
      const fetched = target.fetch(url, { headers: admission.headers, redirect: 'manual' });
      try {
        answer = await Promise.race([fetched, timeout]);
      } catch (error) {
        // A 101 that arrives after the timeout is closed, never left open.
        void fetched.then((late) => discard((late as Response & { webSocket?: WorkersSocket | null }).webSocket)).catch(() => undefined);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      admission.ended('upstream');
      if (error instanceof AppError) throw error;
      throw new AppError('Bff.BackendUnavailable', 503);
    }
    const upstream = (answer as Response & { webSocket?: WorkersSocket | null }).webSocket;
    // The hub must choose the subprotocol asked for, and none when none was.
    if (answer.status !== 101 || !upstream || (answer.headers.get('sec-websocket-protocol') ?? undefined) !== admission.protocol) {
      discard(upstream);
      admission.ended('upstream');
      // The answer's body and headers stay here; only the mapped code reaches the browser.
      const code = await readAccessRefusal(answer);
      await note(answer.status === 101 ? 502 : answer.status, code);
      throw upstreamRefusal(answer.status === 101 ? 502 : answer.status, code);
    }
    await note(101, undefined);
    const pair = new Pair();
    relayWorkersSockets(upstream, pair[1], admission, limits.messageBytes, Math.max(workersQueuedBytes, limits.bufferedBytes));
    const reply: Record<string, string> = { 'X-Trace-Id': admission.traceId };
    if (admission.protocol !== undefined) reply['Sec-WebSocket-Protocol'] = admission.protocol;
    return new Response(null, { status: 101, webSocket: pair[0], headers: reply } as ResponseInit);
  }

  const refuse = (event: RequestEvent, error: unknown) => {
    const response = answerError(error, event);
    response.headers.set('X-Trace-Id', visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown');
    return response;
  };

  const handle: Handle = async ({ event, resolve }) => {
    const req = (event.platform as { req?: Record<symbol, unknown> } | undefined)?.req;
    const sink = req?.[realtimeSinkKey] as RealtimeUpgradeSink | undefined;
    // The wrapper's start-up probe, answered before anything reads the request: only the wrapper sets the sink.
    if (sink?.kind === 'probe') {
      sink.answer({ version: realtimeSinkVersion, prefix, hubs: [...hubs.keys()], customSend });
      return new Response(null, { status: 204 });
    }
    const path = event.url.pathname;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return resolve(event);

    const locals = event.locals as TraceLocals;
    locals.trace = await traceFromRequest(event.request.headers, { trust: options.trace?.trust });
    let settings: Readonly<BffSettings>;
    try {
      settings = bff.config(event);
    } catch (failure) {
      if (!(failure instanceof BffConfigurationError)) throw failure;
      console.error(`[trace ${visibleTraceId(locals.trace) ?? 'unknown'}] Invalid configuration: ${failure.issues.join('; ')}`);
      return refuse(event, new AppError(failure.code, failure.status));
    }
    const host = options.hostCheck === 'url' ? new URL(event.request.url).host : event.request.headers.get('host');
    if (host !== new URL(settings.publicOrigin).host) return new Response(null, { status: 421, headers: { 'X-Trace-Id': visibleTraceId(locals.trace) ?? 'unknown' } });

    const workers = typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === 'function';
    // On Node without the server wrapper there is no socket to relay: Node's fetch refuses an upgrade.
    if (sink?.kind !== 'upgrade' && !workers) return refuse(event, new AppError('Bff.RouteRejected', 404));
    let admitted: Admitted;
    try {
      admitted = await gate(event, settings, sink?.kind === 'upgrade');
    } catch (error) {
      if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId(locals.trace) ?? 'unknown'}] Realtime gate failed: ${errorOrigin(error)}`);
      return refuse(event, error);
    }
    try {
      if (sink?.kind === 'upgrade') {
        const result = await sink.connect(admitted.admission);
        await admitted.note(result.status, result.code);
        if (result.status === 101) return new Response(null, { status: 204, headers: { 'X-Realtime-Relayed': '1' } });
        admitted.admission.ended('upstream');
        return refuse(event, upstreamRefusal(result.status, result.code));
      }
      return await relayWorkers(event, admitted);
    } catch (error) {
      admitted.admission.ended('upstream');
      if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId(locals.trace) ?? 'unknown'}] Realtime relay failed: ${errorOrigin(error)}`);
      return refuse(event, error);
    }
  };

  // The body of a prepare: none, or `{ verify }`.
  async function asksVerified(request: Request): Promise<boolean> {
    const text = await readText(request, prepareBodyLimit);
    if (text === '') return false;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new AppError('Bff.InvalidInput', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Bff.InvalidInput', 400);
    const value = (body as { verify?: unknown }).verify;
    if (value !== undefined && typeof value !== 'boolean') throw new AppError('Bff.InvalidInput', 400);
    return value === true;
  }

  const prepare: RequestHandler = async (event) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } });
    try {
      if (event.request.method !== 'POST') throw new AppError('Bff.RouteRejected', 404);
      const expiresAt = await bff.layer.withContext(event, async (context) => {
        session.admitWrite(event, context);
        const verified = await asksVerified(event.request);
        const facts = strategy.inspect(event, context);
        if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
        holdRenewal(context, verified && verify === 'refresh' ? undefined : facts, minAccessMs);
        if (verified && verify === 'state') {
          // A bound GET that refreshes once on a lapsed session: a session revoked on the backend ends here.
          await session.call(event, context, strategy.paths.state, background as object);
        } else if (verified) {
          await session.renew!(event, context);
        }
        const now = strategy.inspect(event, context);
        if (now.refreshable && (now.accessExpiresAt === null || now.accessExpiresAt - Date.now() < minAccessMs)) {
          await session.renew!(event, context);
        }
        const after = strategy.inspect(event, context).accessExpiresAt;
        if (after === null || after <= Date.now()) throw new AppError('Bff.SessionExpired', 401);
        return after;
      });
      // A transient session's access credential carries no expiry: JSON cannot carry Infinity.
      return json({ expiresAt: Number.isFinite(expiresAt) ? expiresAt : null });
    } catch (error) {
      if (retryable(error)) return answerError(retryLater(error as AppError), event);
      if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Realtime prepare failed: ${errorOrigin(error)}`);
      return answerError(error, event);
    }
  };

  return Object.freeze({ handle, prepare, prefix, hubs: Object.freeze(options.hubs.map((hub) => Object.freeze({ name: hub.name, path: hub.path }))) });
}
