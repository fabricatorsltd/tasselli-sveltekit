import type { BffEvent, BffHandler } from './event.ts';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { background } from '../internal/access-refusal.ts';
import { AppError } from '../internal/app-error.ts';
import { answerError } from '../internal/error-response.ts';
import { bffInternals } from '../internal/bff-internals.ts';
import type { HubConnector } from '../internal/hub-protocol.ts';
import { hubStream, sharedStreamTiming, type HubStreamDefaults, type HubStreamOptions } from '../internal/hub-stream.ts';
import { exactMembers, readJsonBody } from '../internal/json-body.ts';
import { safePath } from '../internal/target.ts';
import { envelopeValue } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import type { RouteMatcher } from './transport.ts';

// Document presence through the BFF (RFC 0003): who else has a record open. Each route opens the browser's context,
// checks the resource, the client id and the state, calls Tasselli's presence routes (MapTasselliPresence) with the
// sealed session and answers a body rebuilt from checked fields. The tenant, company and app of the resource are the
// host's (IPresenceScopeSource): the browser names only a type and an id, and the BFF has no scope callback.

export type { HubConnectRequest as PresenceHubConnectRequest, HubConnectResult as PresenceHubConnectResult, HubSocket as PresenceHubSocket, HubConnector as PresenceHubConnector } from '../internal/hub-protocol.ts';

/** `viewing`, or `editing` when the page has unsaved changes. */
export type PresenceState = 'viewing' | 'editing';

export interface PresenceViewer {
  subject: { authority: string; userId: string };
  /** `editing` when any live entry of the subject is editing. */
  state: PresenceState;
  /** True for another tab or device of the caller's own subject. */
  self: boolean;
}

/** The snapshot of a resource as the browser receives it. */
export interface PresenceSnapshot {
  viewers: PresenceViewer[];
  /** True when the host cut the list at its maximum. */
  truncated: boolean;
  /** Seconds between two beats, as the host set it. */
  beatIntervalSeconds: number;
}

export interface PresenceOptions {
  /** The backend prefix of `MapTasselliPresence`. Default `/presence`. */
  upstream?: string;
  /** The server-sent event fallback of the presence hub (`stream`). Off by default. */
  stream?: PresenceStreamOptions;
}

export interface PresenceStreamOptions extends HubStreamOptions {
  /** False (the default) makes `stream` answer 404 `Bff.RouteRejected`. */
  enabled?: boolean;
  /** The backend path of `MapTasselliPresenceHub`. Default `/hubs/presence`. */
  hub?: string;
  /** Opens the upstream hub WebSocket, as `stream.connect` of `createNotifications` does. */
  connect?: HubConnector;
}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Presence<E extends BffEvent = BffEvent> {
  /** POST, route parameters `type` and `id`, body `{ clientId, state }`: 200 `PresenceSnapshot`. */
  beat: BffHandler<E>;
  /** POST, route parameters `type` and `id`, body `{ clientId }`: 204. */
  leave: BffHandler<E>;
  /** GET, route parameters `type` and `id`, optional `?clientId=`: 200 `PresenceSnapshot`. */
  read: BffHandler<E>;
  /**
   * GET, route parameters `type` and `id`: `text/event-stream` with `event: presence` (`data: {}`) for each change of
   * the resource while the upstream hub watches it, or one `event: denied` (stop), or only a `retry:` (reconnect
   * later). A cross-site request answers 403.
   */
  stream: BffHandler<E>;
}

/** The numbers of the presence stream: those of the notification stream, and the presence hub's path. The caps are shared with the notification stream of the same BFF. */
export const presenceStreamDefaults: HubStreamDefaults = Object.freeze({ hub: '/hubs/presence', ...sharedStreamTiming });

// Tasselli's grammar of a resource (PresenceKeys): a type is 1 to 64 of [a-z0-9.-] starting with a letter or digit, an
// id 1 to 128 of [A-Za-z0-9._:-], a client id 16 to 64 of [A-Za-z0-9_-].
const typePattern = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const idPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const clientIdPattern = /^[A-Za-z0-9_-]{16,64}$/;
const authorityControl = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const states = new Set<string>(['viewing', 'editing']);
// A beat or a leave body is two short members; the host refuses more than 1 KiB.
const bodyLimit = 1024;
const maximumViewers = 200;
const noStore = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function rejected(): never {
  throw new AppError('Bff.RouteRejected', 404);
}

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

function checkUpstream(upstream: unknown): asserts upstream is string {
  if (typeof upstream !== 'string' || !safePath(upstream) || upstream.endsWith('/') || upstream.includes('%')) {
    throw new TypeError('upstream must be a backend path without a trailing slash.');
  }
}

/**
 * The upstream routes of presence under `upstream` (default `/presence`). Pass them in `createBff({ routes })`:
 * `createPresence` refuses a BFF whose transport would not accept them. An id of `.` or `..` is no route: a URL would
 * read it as a path segment that climbs.
 */
export function presenceRoutes(upstream = '/presence'): RouteMatcher[] {
  checkUpstream(upstream);
  const base = upstream.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const resource = `${base}/[a-z0-9][a-z0-9.-]{0,63}/(?!\\.{1,2}(?:/|$))[A-Za-z0-9._:-]{1,128}`;
  return [
    { method: 'POST', path: new RegExp(`^${resource}/beat$`) },
    { method: 'POST', path: new RegExp(`^${resource}/leave$`) },
    { method: 'GET', path: new RegExp(`^${resource}$`), query: /^\?clientId=[A-Za-z0-9_-]{16,64}$/ },
  ];
}

function resourceOf<E extends BffEvent = BffEvent>(event: E): { type: string; id: string } {
  const { type, id } = event.params;
  // `.` and `..` fit the grammar but a URL reads them as dot segments.
  if (typeof type !== 'string' || !typePattern.test(type) || typeof id !== 'string' || !idPattern.test(id) || /^\.{1,2}$/.test(id)) badInput();
  return { type, id };
}

function clientIdOf(value: unknown): string {
  if (typeof value !== 'string' || !clientIdPattern.test(value)) badInput();
  return value;
}

function viewer(value: unknown): PresenceViewer {
  if (!isObject(value) || !isObject(value.subject)) invalid();
  const { authority, userId } = value.subject;
  if (typeof authority !== 'string' || authority.length < 1 || authority.length > 128 || authorityControl.test(authority)) invalid();
  if (typeof userId !== 'string' || !guidPattern.test(userId)) invalid();
  if (typeof value.state !== 'string' || !states.has(value.state) || typeof value.self !== 'boolean') invalid();
  return { subject: { authority, userId }, state: value.state as PresenceState, self: value.self };
}

function snapshot(data: unknown): PresenceSnapshot {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.viewers) || value.viewers.length > maximumViewers || typeof value.truncated !== 'boolean') invalid();
  const interval = value.beatIntervalSeconds;
  if (typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1 || interval > 600) invalid();
  return { viewers: value.viewers.map(viewer), truncated: value.truncated, beatIntervalSeconds: interval };
}

/**
 * The presence routes for one `createBff`. Throws `TypeError` at creation for an invalid `upstream` or stream option
 * and when the BFF's routes do not include `presenceRoutes(upstream)`.
 */
export function createPresence<Product, State = unknown, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, options: PresenceOptions = {}): Presence<E> {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('createPresence needs the BFF that createBff returned.');
  if (typeof options !== 'object' || options === null) throw new TypeError('createPresence needs an options object.');
  const upstream = options.upstream ?? '/presence';
  checkUpstream(upstream);
  // Every call the routes make, as the transport would match it: a missing route would only fail at request time.
  const samples: Array<[RouteMatcher['method'], string, string]> = [
    ['POST', `${upstream}/order/8812/beat`, ''],
    ['POST', `${upstream}/a.b-c/Z9._:-/leave`, ''],
    ['GET', `${upstream}/order/8812`, ''],
    ['GET', `${upstream}/order/8812`, '?clientId=AAAAAAAAAAAAAAAA'],
  ];
  for (const [method, path, query] of samples) {
    if (!internals.routes.some((route) => route.method === method && route.path.test(path) && (query === '' || route.query?.test(query) === true))) {
      throw new TypeError(`The BFF does not accept ${method} ${path}: add presenceRoutes(${JSON.stringify(upstream)}) to the routes of createBff.`);
    }
  }
  const { session, layer } = bff;
  const strategy = session.strategy;

  function signedIn(event: E, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  function route(method: 'GET' | 'POST', what: string, action: (event: E, context: KitContext<Product>) => Promise<Response>): BffHandler<E> {
    return async (event) => {
      try {
        // SvelteKit hands a HEAD to the GET export and drops the body.
        const asked = event.request.method;
        if (asked !== method && !(method === 'GET' && asked === 'HEAD')) rejected();
        return await layer.withContext(event, async (context) => {
          if (method !== 'GET') session.admitWrite(event, context);
          signedIn(event, context);
          return action(event, context);
        });
      } catch (error) {
        if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Presence ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return answerError(error, event);
      }
    };
  }

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: noStore });

  const stream = hubStream(bff, options.stream, {
    defaults: presenceStreamDefaults,
    label: 'presence',
    factory: 'createPresence',
    event: 'presence',
    method: 'Watch',
    target: 'changed',
    deniedCode: 'Presence.Denied',
    deniedTarget: 'denied',
    // A resource the grammar refuses can never be watched: end the stream for good, as the host's hub would.
    watchArguments: async (event) => {
      try {
        const { type, id } = resourceOf(event);
        return [type, id];
      } catch {
        return rejected();
      }
    },
  });

  return Object.freeze({
    stream,
    beat: route('POST', 'beat', async (event, context) => {
      const { type, id } = resourceOf(event);
      const body = exactMembers(await readJsonBody(event.request, bodyLimit), ['clientId', 'state']);
      const clientId = clientIdOf(body.clientId);
      if (typeof body.state !== 'string' || !states.has(body.state)) badInput();
      const result = await session.authenticatedUpstream<PresenceSnapshot>(event, context, `${upstream}/${type}/${id}/beat`, {
        method: 'POST',
        body: { clientId, state: body.state },
        parse: snapshot,
        ...background,
      });
      return reply(result.data);
    }),
    leave: route('POST', 'leave', async (event, context) => {
      const { type, id } = resourceOf(event);
      const body = exactMembers(await readJsonBody(event.request, bodyLimit), ['clientId']);
      const clientId = clientIdOf(body.clientId);
      await session.authenticatedUpstream(event, context, `${upstream}/${type}/${id}/leave`, { method: 'POST', body: { clientId }, ...background });
      return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
    }),
    read: route('GET', 'read', async (event, context) => {
      const { type, id } = resourceOf(event);
      const asked = event.url.searchParams.getAll('clientId');
      if (asked.length > 1 || [...event.url.searchParams.keys()].some((name) => name !== 'clientId')) badInput();
      const query = asked.length === 1 ? `?clientId=${clientIdOf(asked[0])}` : undefined;
      const result = await session.call(event, context, `${upstream}/${type}/${id}`, { query, parse: snapshot, ...background });
      return reply(result.data);
    }),
  });
}
