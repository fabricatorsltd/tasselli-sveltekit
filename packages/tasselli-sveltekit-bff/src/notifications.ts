import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { AppError } from './internal/app-error.ts';
import { bffInternals } from './internal/bff-internals.ts';
import { flowAccess } from './internal/flow-context.ts';
import { hubClient, workersHubSocket, type HubConnector, type HubOutcome, type WorkersHubSocketSource } from './internal/hub-protocol.ts';
import { identityListeners } from './internal/identity-listeners.ts';
import { createRealtimeLimiter } from './internal/realtime-relay.ts';
import { BffConfigurationError } from './internal/settings.ts';
import { defaultSend, safePath } from './internal/target.ts';
import { envelopeValue } from './session.ts';
import { childTraceparent, visibleTraceId, type TraceLocals } from './trace.ts';
import { errorResponse, forwardedUserAgent, type RouteMatcher } from './transport.ts';

export type { HubConnectRequest as NotificationHubConnectRequest, HubConnectResult as NotificationHubConnectResult, HubSocket as NotificationHubSocket, HubConnector as NotificationHubConnector } from './internal/hub-protocol.ts';

// The browser's inbox through the BFF: each route opens the browser's context, asks the product which scope the
// request reads, calls Tasselli's inbox routes (MapTasselliNotifications) with the sealed session, and answers a body
// rebuilt from checked fields. The browser never sees the backend, its cookies or its envelope; a link that is not
// local or allowlisted reaches the browser as null.

/** A notification as the browser receives it. */
export interface NotificationItem {
  /** A lowercase Guid. */
  id: string;
  type: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  text: string;
  /** A local path or an allowlisted https URL; null when the backend sent none or one the BFF refused. */
  link: string | null;
  locale: string;
  /** ISO 8601, as the backend wrote it. */
  createdAt: string;
  read: boolean;
}

export interface NotificationPage {
  items: NotificationItem[];
  unread: number;
  unreadCapped: boolean;
  /** The `after` value of the next page; null on the last one. */
  nextAfter: string | null;
}

export type NotificationSetting = 'on' | 'off' | 'immediate' | 'daily' | 'weekly';
export type NotificationChannel = 'inApp' | 'mail';

export interface NotificationPreferences {
  digest: { enabled: boolean; hour: number; weekday: number };
  types: Array<{ type: string; category: string | null; mandatory: boolean; channels: { inApp: NotificationSetting; mail: NotificationSetting } }>;
}

export interface NotificationsOptions<Product> {
  /** The backend prefix of `MapTasselliNotifications`. Default `/notifications`. */
  upstream?: string;
  /**
   * The scope a request reads, from the product's server-side context. Required: there is no default. A value the
   * browser sent (a query parameter) is used only when this callback admits it. Null, undefined, a malformed scope or
   * one under `tasselli:` answers 404 `Bff.RouteRejected` without a backend call.
   */
  scope: (event: RequestEvent, context: KitContext<Product>) => string | null | undefined | Promise<string | null | undefined>;
  /** Origins (bare https) a notification link may name besides the public origin. Default none. */
  links?: { allowedOrigins?: readonly string[] };
  /** The server-sent event fallback of the notification hub (`stream`). Off by default. */
  stream?: NotificationStreamOptions;
}

export interface NotificationStreamOptions {
  /** False (the default) makes `stream` answer 404 `Bff.RouteRejected`. */
  enabled?: boolean;
  /** The backend path of `MapTasselliNotificationHub`. Default `/hubs/notifications`. */
  hub?: string;
  /**
   * Opens the upstream hub WebSocket. On Node pass `nodeHubConnector()` from `@tasselli/sveltekit-bff/node-server`
   * (Node's fetch refuses an upgrade); it reaches the configured backend origin. Without it the stream uses the send
   * port with an `Upgrade` fetch, which only Workers answer with a socket.
   */
  connect?: HubConnector;
  /** Open streams per browser context (6), per client address (30) and per process or isolate (5000). */
  limits?: { perContext?: number; perClientIp?: number; perProcess?: number };
}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Notifications {
  /** GET `?after=&limit=` (limit 1 to 50, default 20): a `NotificationPage`. */
  list: RequestHandler;
  /** GET: `{ unread, capped }`, at most 999. */
  unread: RequestHandler;
  /** GET: `{ scopes: [{ scope, label }] }`, the scopes the person may select. */
  scopes: RequestHandler;
  /** GET: `NotificationPreferences` of the scope. */
  preferences: RequestHandler;
  /** POST, route parameter `id`: 204. */
  read: RequestHandler;
  /** POST: 204. */
  readAll: RequestHandler;
  /** PUT `{ channel, setting }`, route parameter `type`: 204. */
  setPreference: RequestHandler;
  /** PUT `{ enabled, hour, weekday }`: 204. */
  setDigest: RequestHandler;
  /**
   * GET: `text/event-stream` of the scope's notices (`event: inbox`, `data: {}`) while the upstream hub watches it, or
   * one `event: denied` (stop), or only a `retry:` (reconnect later). A cross-site request answers 403.
   */
  stream: RequestHandler;
}

/** The fixed numbers of the stream (NT 10.2): heartbeat, renewal floor, lifetime cap and reconnect delay. */
export const notificationStreamDefaults = Object.freeze({
  hub: '/hubs/notifications',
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

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Tasselli's grammars (NotificationKeys): a scope, a type key, a category.
const scopePattern = /^[A-Za-z0-9._:/-]{1,200}$/;
const typePattern = /^(?=.{3,160}$)[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/;
const categoryPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// The opaque page cursor: base64url, at most 512 characters (Tasselli refuses a longer one).
const cursorPattern = /^[A-Za-z0-9_=-]{1,512}$/;
const limitPattern = /^[1-9][0-9]?$/;
const localePattern = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const tones = new Set(['info', 'success', 'warning', 'error']);
const settings = new Set<string>(['on', 'off', 'immediate', 'daily', 'weekly']);
const channels = new Set<string>(['inApp', 'mail']);
const bodyLimit = 8 * 1024;
const noStore = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isInteger = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function rejected(): never {
  throw new AppError('Bff.RouteRejected', 404);
}

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

/**
 * The upstream routes of the inbox under `upstream` (default `/notifications`). Pass them in `createBff({ routes })`:
 * `createNotifications` refuses a BFF whose transport would not accept them.
 */
export function notificationRoutes(upstream = '/notifications'): RouteMatcher[] {
  checkUpstream(upstream);
  const base = upstream.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const scope = 'scope=[A-Za-z0-9._%-]{1,600}';
  const scoped = new RegExp(`^\\?${scope}$`);
  return [
    { method: 'GET', path: new RegExp(`^${base}$`), query: new RegExp(`^\\?${scope}(?:&after=[A-Za-z0-9_%-]{1,1536})?(?:&limit=[1-9][0-9]?)?$`) },
    { method: 'GET', path: new RegExp(`^${base}/unread$`), query: scoped },
    { method: 'GET', path: new RegExp(`^${base}/scopes$`) },
    { method: 'GET', path: new RegExp(`^${base}/preferences$`), query: scoped },
    { method: 'POST', path: new RegExp(`^${base}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/read$`), query: scoped },
    { method: 'POST', path: new RegExp(`^${base}/read-all$`), query: scoped },
    { method: 'PUT', path: new RegExp(`^${base}/preferences/(?:digest|[a-z0-9][a-z0-9._-]{2,159})$`), query: scoped },
  ];
}

function checkUpstream(upstream: unknown): asserts upstream is string {
  if (typeof upstream !== 'string' || !safePath(upstream) || upstream.endsWith('/') || upstream.includes('%')) {
    throw new TypeError('upstream must be a backend path without a trailing slash.');
  }
}

function allowedOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * A link as the browser may receive it (NT 9.5): a path starting with a single `/`, or an https URL without user
 * info whose origin is the public origin or an allowlisted one. Anything else is null.
 */
function checkedLink(value: unknown, publicOrigin: string, allowed: ReadonlySet<string>): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 2048) invalid();
  // Control, format and white space characters, and a backslash, which a browser reads as a slash.
  if (value === '' || /[\p{Cc}\p{Cf}\p{Z}\s\\]/u.test(value)) return null;
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return null;
    try {
      return new URL(value, publicOrigin).origin === publicOrigin ? value : null;
    } catch {
      return null;
    }
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url.origin === publicOrigin || allowed.has(url.origin) ? url.href : null;
}

function checkedScope(value: unknown): string {
  if (typeof value !== 'string' || !scopePattern.test(value) || /^tasselli:/i.test(value)) rejected();
  return value;
}

async function readBody(request: Request): Promise<Record<string, unknown> | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > bodyLimit) throw new AppError('Bff.InputTooLarge', 413);
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > bodyLimit) {
      await reader.cancel().catch(() => undefined);
      throw new AppError('Bff.InputTooLarge', 413);
    }
    chunks.push(value);
  }
  if (size === 0) return undefined;
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new AppError('Bff.JsonRequired', 415);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    badInput();
  }
  if (!isObject(parsed)) badInput();
  return parsed;
}

function exactMembers(body: Record<string, unknown> | undefined, names: readonly string[]): Record<string, unknown> {
  if (!body || Object.keys(body).length !== names.length || names.some((name) => !Object.hasOwn(body, name))) badInput();
  return body;
}

function item(value: unknown, publicOrigin: string, allowed: ReadonlySet<string>): NotificationItem {
  if (!isObject(value)) invalid();
  const { id, type, tone, title, locale, createdAt, read } = value;
  if (typeof id !== 'string' || !guidPattern.test(id)) invalid();
  if (typeof type !== 'string' || !typePattern.test(type)) invalid();
  if (typeof tone !== 'string' || !tones.has(tone)) invalid();
  if (typeof locale !== 'string' || !localePattern.test(locale)) invalid();
  if (typeof createdAt !== 'string' || !instantPattern.test(createdAt) || !Number.isFinite(Date.parse(createdAt))) invalid();
  if (typeof read !== 'boolean') invalid();
  return {
    id,
    type,
    tone: tone as NotificationItem['tone'],
    title: text(title, 160),
    text: text(value.text, 1000),
    link: checkedLink(value.link, publicOrigin, allowed),
    locale,
    createdAt,
    read,
  };
}

function page(data: unknown, publicOrigin: string, allowed: ReadonlySet<string>): NotificationPage {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > 50) invalid();
  if (!isInteger(value.unread, 0, 999) || typeof value.unreadCapped !== 'boolean') invalid();
  const next = value.nextAfter;
  if (next !== null && (typeof next !== 'string' || !cursorPattern.test(next))) invalid();
  return { items: value.items.map((entry) => item(entry, publicOrigin, allowed)), unread: value.unread, unreadCapped: value.unreadCapped, nextAfter: next };
}

function unreadCount(data: unknown): { unread: number; capped: boolean } {
  const value = envelopeValue(data);
  if (!isObject(value) || !isInteger(value.unread, 0, 999) || typeof value.capped !== 'boolean') invalid();
  return { unread: value.unread, capped: value.capped };
}

function scopeChoices(data: unknown): { scopes: Array<{ scope: string; label: string }> } {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.scopes) || value.scopes.length > 1000) invalid();
  return {
    scopes: value.scopes.map((choice) => {
      if (!isObject(choice) || typeof choice.scope !== 'string' || !scopePattern.test(choice.scope) || /^tasselli:/i.test(choice.scope)) invalid();
      return { scope: choice.scope, label: text(choice.label, 1000) };
    }),
  };
}

function setting(value: unknown): NotificationSetting {
  if (typeof value !== 'string' || !settings.has(value)) invalid();
  return value as NotificationSetting;
}

function preferenceList(data: unknown): NotificationPreferences {
  const value = envelopeValue(data);
  if (!isObject(value) || !isObject(value.digest) || !Array.isArray(value.types) || value.types.length > 1000) invalid();
  const { enabled, hour, weekday } = value.digest;
  if (typeof enabled !== 'boolean' || !isInteger(hour, 0, 23) || !isInteger(weekday, 1, 7)) invalid();
  return {
    digest: { enabled, hour, weekday },
    types: value.types.map((entry) => {
      if (!isObject(entry) || typeof entry.type !== 'string' || !typePattern.test(entry.type) || typeof entry.mandatory !== 'boolean' || !isObject(entry.channels)) invalid();
      const category = entry.category;
      if (category !== null && (typeof category !== 'string' || !categoryPattern.test(category))) invalid();
      return { type: entry.type, category, mandatory: entry.mandatory, channels: { inApp: setting(entry.channels.inApp), mail: setting(entry.channels.mail) } };
    }),
  };
}

/**
 * The inbox routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an invalid
 * `upstream` or allowlisted origin, and when the BFF's routes do not include `notificationRoutes(upstream)`.
 */
export function createNotifications<Product, State = unknown>(bff: Bff<Product, State>, options: NotificationsOptions<Product>): Notifications {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('createNotifications needs the BFF that createBff returned.');
  if (!options || typeof options.scope !== 'function') throw new TypeError('createNotifications needs scope, the callback that names the scope of a request.');
  const upstream = options.upstream ?? '/notifications';
  checkUpstream(upstream);
  const origins = options.links?.allowedOrigins ?? [];
  if (!Array.isArray(origins) || !origins.every(allowedOrigin)) throw new TypeError('links.allowedOrigins must be bare https origins.');
  const allowed: ReadonlySet<string> = new Set(origins);
  // Every call the routes make, as the transport would match it: a missing route would only fail at request time.
  const samples: Array<[RouteMatcher['method'], string, string]> = [
    ['GET', upstream, '?scope=a%3Ab&after=YQ%3D%3D&limit=50'],
    ['GET', `${upstream}/unread`, '?scope=a'],
    ['GET', `${upstream}/scopes`, ''],
    ['GET', `${upstream}/preferences`, '?scope=a'],
    ['POST', `${upstream}/00000000-0000-0000-0000-000000000000/read`, '?scope=a'],
    ['POST', `${upstream}/read-all`, '?scope=a'],
    ['PUT', `${upstream}/preferences/digest`, '?scope=a'],
    ['PUT', `${upstream}/preferences/app.item`, '?scope=a'],
  ];
  for (const [method, path, query] of samples) {
    if (!internals.routes.some((route) => route.method === method && route.path.test(path) && (query === '' || route.query?.test(query) === true))) {
      throw new TypeError(`The BFF does not accept ${method} ${path}: add notificationRoutes(${JSON.stringify(upstream)}) to the routes of createBff.`);
    }
  }
  const { session, layer } = bff;
  const strategy = session.strategy;

  function signedIn(event: RequestEvent, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  async function scopeQuery(event: RequestEvent, context: KitContext<Product>): Promise<string> {
    return `?scope=${encodeURIComponent(checkedScope(await options.scope(event, context)))}`;
  }

  function route(method: 'GET' | 'POST' | 'PUT', what: string, action: (event: RequestEvent, context: KitContext<Product>) => Promise<Response>): RequestHandler {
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
        if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Notification ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return errorResponse(error, event);
      }
    };
  }

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: noStore });
  const done = () => new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
  const publicOrigin = (event: RequestEvent) => bff.config(event).publicOrigin;

  async function write(event: RequestEvent, context: KitContext<Product>, path: string, method: 'POST' | 'PUT', body: Record<string, unknown>) {
    const query = await scopeQuery(event, context);
    await session.authenticatedUpstream(event, context, path, { method, query, body });
    return done();
  }

  const stream = notificationStream(bff, options.stream, async (event, context) => checkedScope(await options.scope(event, context)));

  return Object.freeze({
    stream,
    list: route('GET', 'list', async (event, context) => {
      const after = event.url.searchParams.getAll('after');
      const limit = event.url.searchParams.getAll('limit');
      if (after.length > 1 || limit.length > 1) badInput();
      if (after[0] !== undefined && !cursorPattern.test(after[0])) badInput();
      if (limit[0] !== undefined && (!limitPattern.test(limit[0]) || Number(limit[0]) > 50)) badInput();
      let query = await scopeQuery(event, context);
      if (after[0] !== undefined) query += `&after=${encodeURIComponent(after[0])}`;
      if (limit[0] !== undefined) query += `&limit=${limit[0]}`;
      const origin = publicOrigin(event);
      const result = await session.call(event, context, upstream, { query, parse: (data) => page(data, origin, allowed) });
      return reply(result.data);
    }),
    unread: route('GET', 'unread count', async (event, context) => {
      const result = await session.call(event, context, `${upstream}/unread`, { query: await scopeQuery(event, context), parse: unreadCount });
      return reply(result.data);
    }),
    scopes: route('GET', 'scope list', async (event, context) => {
      const result = await session.call(event, context, `${upstream}/scopes`, { parse: scopeChoices });
      return reply(result.data);
    }),
    preferences: route('GET', 'preference read', async (event, context) => {
      const result = await session.call(event, context, `${upstream}/preferences`, { query: await scopeQuery(event, context), parse: preferenceList });
      return reply(result.data);
    }),
    read: route('POST', 'mark read', async (event, context) => {
      const id = event.params.id;
      if (typeof id !== 'string' || !guidPattern.test(id)) rejected();
      exactMembers((await readBody(event.request)) ?? {}, []);
      return write(event, context, `${upstream}/${id}/read`, 'POST', {});
    }),
    readAll: route('POST', 'mark all read', async (event, context) => {
      exactMembers((await readBody(event.request)) ?? {}, []);
      return write(event, context, `${upstream}/read-all`, 'POST', {});
    }),
    setPreference: route('PUT', 'preference write', async (event, context) => {
      const type = event.params.type;
      if (typeof type !== 'string' || !typePattern.test(type)) rejected();
      const body = exactMembers(await readBody(event.request), ['channel', 'setting']);
      if (typeof body.channel !== 'string' || !channels.has(body.channel) || typeof body.setting !== 'string' || !settings.has(body.setting)) badInput();
      return write(event, context, `${upstream}/preferences/${type}`, 'PUT', { channel: body.channel, setting: body.setting });
    }),
    setDigest: route('PUT', 'digest write', async (event, context) => {
      const body = exactMembers(await readBody(event.request), ['enabled', 'hour', 'weekday']);
      if (typeof body.enabled !== 'boolean' || !isInteger(body.hour, 0, 23) || !isInteger(body.weekday, 1, 7)) badInput();
      return write(event, context, `${upstream}/preferences/digest`, 'PUT', { enabled: body.enabled, hour: body.hour, weekday: body.weekday });
    }),
  });
}

const retryDelay = () => {
  const [low, high] = notificationStreamDefaults.retryMs;
  return low + Math.floor(Math.random() * (high - low + 1));
};
const streamHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store', 'x-accel-buffering': 'no' };
const encoder = new TextEncoder();

// An answer that tells EventSource what to do and ends: any status but 200 or another content type would make it
// give up for good, so every verdict after admission is a 200 event stream.
function verdictStream(outcome: Exclude<HubOutcome, 'watching'>, traceId: string): Response {
  const text = outcome === 'denied' ? 'event: denied\ndata: {}\n\n' : `retry: ${retryDelay()}\n\n`;
  return new Response(text, { status: 200, headers: { ...streamHeaders, 'X-Trace-Id': traceId } });
}

// Refusals before or during the context work: 401, 403 and 404 are verdicts on the person or the scope; everything
// else (a version race, a cap, an unreachable backend) may pass on a reconnect.
function outcomeOf(error: unknown): Exclude<HubOutcome, 'watching'> {
  return error instanceof AppError && (error.status === 401 || error.status === 403 || error.status === 404) ? 'denied' : 'retry';
}

const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;

function positiveLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TypeError(`stream.limits.${name} must be a whole number of at least 1.`);
  return value;
}

/** The server-sent event fallback (NT 10.2, RT 2.3): one upstream hub connection per browser stream. */
function notificationStream<Product, State>(
  bff: Bff<Product, State>,
  options: NotificationStreamOptions | undefined,
  scopeOf: (event: RequestEvent, context: KitContext<Product>) => Promise<string>,
): RequestHandler {
  if (options !== undefined && (typeof options !== 'object' || options === null)) throw new TypeError('stream must be an object.');
  if (!options?.enabled) return async (event) => errorResponse(new AppError('Bff.RouteRejected', 404), event);
  const hub = options.hub ?? notificationStreamDefaults.hub;
  if (typeof hub !== 'string' || !safePath(hub) || hub.includes('?')) throw new TypeError('stream.hub must be an absolute, safe backend path.');
  if (options.connect !== undefined && typeof options.connect !== 'function') throw new TypeError('stream.connect must be a function.');
  const limits = { ...notificationStreamDefaults.limits, ...options.limits };
  for (const [name, value] of Object.entries(limits)) positiveLimit(value, name);
  const internals = bffInternals.get(bff)!;
  const listeners = identityListeners.get(bff.session);
  const access = flowAccess.get(bff.layer);
  if (!listeners || !access) throw new TypeError('createNotifications needs the BFF that createBff returned.');
  // A reservation whose release never ran (a request the runtime dropped during admission) frees itself once no stream
  // could still be using it: admission, the handshake and Watch, the longest life and a margin.
  const limiter = createRealtimeLimiter(limits, { expireMs: 2 * notificationStreamDefaults.handshakeTimeoutMs + notificationStreamDefaults.maxLifetimeMs + 60_000 });
  const send = internals.send ?? defaultSend(bff.config, internals.bindings);
  const connect = options.connect;
  const { session, layer } = bff;
  const strategy = session.strategy;
  const names = internals.headers;
  const defaults = notificationStreamDefaults;

  // Browser id -> the end requests of its open streams. A request only marks the stream: on Workers a stream's I/O
  // belongs to the request that opened it, so its own timer ends it.
  const registry = new Map<string, Set<(outcome: Exclude<HubOutcome, 'watching'>) => void>>();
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
  const endedAt = new Map<string, { at: number; outcome: Exclude<HubOutcome, 'watching'> }>();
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

  const log = (traceId: string, line: string) => console.info(`[trace ${traceId}] Notification stream ${line}`);

  // The upstream socket: the product's connector to the configured origin, or the send port on Workers.
  async function open(event: RequestEvent, headers: Record<string, string>, origin: string | undefined) {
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
      await answer.body?.cancel().catch(() => undefined);
      return { status: answer.status === 101 ? 502 : answer.status };
    }
    return { status: 101 as const, socket: workersHubSocket(socket) };
  }

  return async (event) => {
    const locals = event.locals as TraceLocals;
    const traceId = visibleTraceId(locals.trace) ?? 'unknown';
    const request = event.request;
    if (request.method !== 'GET') return errorResponse(new AppError('Bff.RouteRejected', 404), event);
    let settings;
    try {
      settings = bff.config(event);
    } catch (failure) {
      if (!(failure instanceof BffConfigurationError)) throw failure;
      return errorResponse(new AppError(failure.code, failure.status), event);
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
      return errorResponse(new AppError('Bff.CsrfRejected', 403), event);
    }
    if (!connect && typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'function') {
      console.error(`[trace ${traceId}] Invalid configuration: the notification stream on Node needs stream.connect (nodeHubConnector from /node-server)`);
      return errorResponse(new AppError('Bff.InvalidConfiguration', 503), event);
    }
    if (connect && settings.backend.kind !== 'origin') {
      console.error(`[trace ${traceId}] Invalid configuration: the notification stream connector needs a backend origin`);
      return errorResponse(new AppError('Bff.InvalidConfiguration', 503), event);
    }
    // No context cookie: no context work at all, and nothing to watch.
    const browserId = settings.store ? event.cookies.get(settings.store.contextCookie) : undefined;
    if (!browserId || !browserIdPattern.test(browserId)) return verdictStream('denied', traceId);
    const address = event.getClientAddress();
    const taken = limiter.take(browserId, address);
    // Only the per-browser cap can be lifted, by the eviction once this request watches; the others answer a retry.
    if (!('release' in taken) && (taken.blocked !== 'perContext' || !mayEvict(browserId, Date.now()))) return verdictStream('retry', traceId);
    let release: () => void = 'release' in taken ? taken.release : () => undefined;
    let holding = 'release' in taken;
    const started = Date.now();
    let client: ReturnType<typeof hubClient> | undefined;
    try {
      // The context is held only for the checks and a renewal, never for the stream: the per-browser queue would block
      // every other request of the browser behind it.
      const admitted = await layer.withContext(event, async (context) => {
        const facts = strategy.inspect(event, context);
        if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
        const scope = await scopeOf(event, context);
        // Renew before the first byte: no refresh happens inside a stream.
        if (facts.refreshable && (facts.accessExpiresAt === null || facts.accessExpiresAt - Date.now() < defaults.minAccessMs)) await session.renew!(event, context);
        const accessExpiresAt = strategy.inspect(event, context).accessExpiresAt;
        if (accessExpiresAt === null || accessExpiresAt <= Date.now()) throw new AppError('Bff.SessionExpired', 401);
        const cookie = new Headers(strategy.requestHeaders(event, context, hub)).get('cookie');
        if (!cookie) throw new AppError('Bff.SignInRequired', 401);
        return { scope, cookie, accessExpiresAt };
      });
      const headers: Record<string, string> = { Upgrade: 'websocket', Origin: settings.publicOrigin, Cookie: admitted.cookie };
      headers[names.clientIp] = event.getClientAddress();
      headers[names.bffSecret] = settings.bffSecret;
      if (locals.trace) headers[names.traceparent] = childTraceparent(locals.trace);
      if (settings.traceSecret) headers[names.traceSecret] = settings.traceSecret;
      const agent = forwardedUserAgent(request.headers);
      if (agent !== undefined) headers['User-Agent'] = agent;

      const opened = await open(event, headers, settings.backend.kind === 'origin' ? settings.backend.origin : undefined);
      if (!('socket' in opened)) {
        release();
        // A refused handshake: 401 after a revocation, 403 or 404 for a hub the person may not open.
        const outcome = opened.status === 401 || opened.status === 403 || opened.status === 404 ? 'denied' : 'retry';
        log(traceId, `refused upstream=${opened.status} outcome=${outcome}`);
        return verdictStream(outcome, traceId);
      }

      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      // A reader that does not keep up gets one inbox event for all the notices it missed: each only says "read again".
      let inboxPending = false;
      const inboxEvent = encoder.encode('event: inbox\ndata: {}\n\n');
      const notice = () => {
        if (finished) return;
        if (!controller || (controller.desiredSize ?? 1) <= 0) inboxPending = true;
        else controller.enqueue(inboxEvent);
      };
      let finished = false;
      let requested: Exclude<HubOutcome, 'watching'> | undefined;
      let requestedBy: 'signOut' | 'upstream' | 'limit' = 'upstream';
      let requestedAt = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      // Denied wins: a sign-out closes the backend's hub connection first, and its identity event follows.
      const requestEnd = (outcome: Exclude<HubOutcome, 'watching'>, by: 'signOut' | 'upstream' | 'limit' = 'signOut') => {
        if (requested === 'denied' || requested === outcome) return;
        requested = outcome === 'denied' || requested === undefined ? outcome : requested;
        requestedBy = by;
        requestedAt = Date.now();
      };
      const finish = (outcome: Exclude<HubOutcome, 'watching'> | 'browser', why: string) => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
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
      client = hubClient(opened.socket, {
        messageBytes: defaults.messageBytes,
        inbox: notice,
        ended: (outcome) => requestEnd(outcome, 'upstream'),
      });
      const outcome = await client.watch(admitted.scope, defaults.handshakeTimeoutMs);
      if (outcome !== 'watching') {
        client.close();
        release();
        log(traceId, `refused watch outcome=${outcome}`);
        return verdictStream(outcome, traceId);
      }
      if (!holding) {
        // Admitted in full at the per-browser cap: the browser's oldest stream gives way, if no other did this minute.
        const oldest = streams.get(browserId)?.[0];
        const now = Date.now();
        if (oldest && mayEvict(browserId, now)) {
          evictedAt.set(browserId, now);
          oldest.evict();
        }
        const retaken = limiter.take(browserId, address);
        if (!('release' in retaken)) {
          client.close();
          log(traceId, `refused cap=${retaken.blocked}`);
          return verdictStream('retry', traceId);
        }
        release = retaken.release;
        holding = true;
      }
      const reservation = release;

      // Ends 30 s before the access credential, less 0 to 30 s of jitter, within 30 s and 5 minutes.
      const now = Date.now();
      const lifetime = Math.min(defaults.maxLifetimeMs, Math.max(defaults.minLifetimeMs, admitted.accessExpiresAt - now - 30_000 - Math.floor(Math.random() * 30_000)));
      // Never past the access credential: a session that cannot renew ends with it (and the grace of the relay).
      const endAt = Math.min(now + lifetime, admitted.accessExpiresAt + defaults.closeGraceMs);
      let heartbeatAt = now + defaults.heartbeatMs;
      let pingAt = now + defaults.pingMs;
      let ends = registry.get(browserId);
      if (!ends) registry.set(browserId, (ends = new Set()));
      ends.add(requestEnd);
      // Evicted: the place is free at once, the stream itself ends at its next check, from its own request.
      const entry = {
        evict: () => {
          reservation();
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
      request.signal?.addEventListener('abort', () => finish('browser', 'browser'), { once: true });
      if (request.signal?.aborted) finish('browser', 'browser');

      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          controller = stream;
          // The browser left before the body began.
          if (finished) return stream.close();
          stream.enqueue(encoder.encode(`retry: ${retryDelay()}\n\n`));
          if (inboxPending) {
            inboxPending = false;
            stream.enqueue(inboxEvent);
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
          if (!inboxPending || finished) return;
          inboxPending = false;
          stream.enqueue(inboxEvent);
        },
        cancel() {
          finish('browser', 'browser');
        },
      });
      return new Response(body, { status: 200, headers: { ...streamHeaders, 'X-Trace-Id': traceId } });
    } catch (error) {
      client?.close();
      release();
      if (!(error instanceof AppError)) console.error(`[trace ${traceId}] Notification stream failed: ${error instanceof Error ? error.name : 'unknown'}`);
      if (error instanceof AppError && error.status === 503 && error.code === 'Bff.InvalidConfiguration') return errorResponse(error, event);
      return verdictStream(outcomeOf(error), traceId);
    }
  };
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
