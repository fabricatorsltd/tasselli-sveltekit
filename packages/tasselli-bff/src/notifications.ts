import type { BffEvent, BffHandler } from './event.ts';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { background, holdRenewal } from './internal/access-refusal.ts';
import { AppError, isAppError } from './internal/app-error.ts';
import { answerError } from './internal/error-response.ts';
import { bffInternals } from './internal/bff-internals.ts';
import type { HubConnector } from './internal/hub-protocol.ts';
import { hubStream, sharedStreamTiming } from './internal/hub-stream.ts';
import { exactMembers, readJsonBody } from './internal/json-body.ts';
import { safePath } from './internal/target.ts';
import { envelopeValue } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import type { RouteMatcher } from './transport.ts';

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
export type NotificationChannel = 'inApp' | 'mail' | 'push';

export interface NotificationPreferences {
  digest: { enabled: boolean; hour: number; weekday: number };
  /** `push` is there only for a type that allows it, from the Tasselli release after 0.40.0. */
  types: Array<{ type: string; category: string | null; mandatory: boolean; channels: { inApp: NotificationSetting; mail: NotificationSetting; push?: 'on' | 'off' } }>;
}

export interface NotificationsOptions<Product, E extends BffEvent = BffEvent> {
  /** The backend prefix of `MapTasselliNotifications`. Default `/notifications`. */
  upstream?: string;
  /**
   * The scope a request reads, from the product's server-side context. Required: there is no default. A value the
   * browser sent (a query parameter) is used only when this callback admits it. Null, undefined, a malformed scope or
   * one under `tasselli:` answers 404 `Bff.RouteRejected` without a backend call.
   */
  scope: (event: E, context: KitContext<Product>) => string | null | undefined | Promise<string | null | undefined>;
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
export interface Notifications<E extends BffEvent = BffEvent> {
  /** GET `?after=&limit=` (limit 1 to 50, default 20): a `NotificationPage`. */
  list: BffHandler<E>;
  /** GET: `{ unread, capped }`, at most 999. */
  unread: BffHandler<E>;
  /** GET: `{ scopes: [{ scope, label }] }`, the scopes the person may select. */
  scopes: BffHandler<E>;
  /** GET: `NotificationPreferences` of the scope. */
  preferences: BffHandler<E>;
  /** POST, route parameter `id`: 204. */
  read: BffHandler<E>;
  /**
   * POST, route parameter `id`: 204, the notification is out of the person's inbox for good. Needs the Tasselli release
   * after 0.40.0. A BFF whose routes lack it answers 404 `Bff.RouteRejected` without a backend call.
   */
  remove: BffHandler<E>;
  /** POST: 204. */
  readAll: BffHandler<E>;
  /** PUT `{ channel, setting }`, route parameter `type`: 204. */
  setPreference: BffHandler<E>;
  /** PUT `{ enabled, hour, weekday }`: 204. */
  setDigest: BffHandler<E>;
  /**
   * GET: `text/event-stream` of the scope's notices (`event: inbox`, `data: {}`) while the upstream hub watches it, or
   * one `event: denied` (stop), or only a `retry:` (reconnect later). A cross-site request answers 403.
   */
  stream: BffHandler<E>;
}

/** The fixed numbers of the stream (NT 10.2): heartbeat, renewal floor, lifetime cap and reconnect delay. */
export const notificationStreamDefaults = Object.freeze({ hub: '/hubs/notifications', ...sharedStreamTiming });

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
const channels = new Set<string>(['inApp', 'mail', 'push']);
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
 * `createNotifications` refuses a BFF whose transport would not accept them, except for the removal, which came later: a
 * product with a list of its own starts without it, and `remove` answers 404.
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
    { method: 'POST', path: new RegExp(`^${base}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/remove$`), query: scoped },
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

const readBody = (request: Request) => readJsonBody(request, bodyLimit);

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

function pushSetting(value: unknown): 'on' | 'off' {
  if (value !== 'on' && value !== 'off') invalid();
  return value;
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
      const { inApp, mail, push } = entry.channels;
      return { type: entry.type, category, mandatory: entry.mandatory, channels: { inApp: setting(inApp), mail: setting(mail), ...(push === undefined ? {} : { push: pushSetting(push) }) } };
    }),
  };
}

/**
 * The inbox routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an invalid
 * `upstream` or allowlisted origin, and when the BFF's routes do not include `notificationRoutes(upstream)`; without the
 * removal among them only `remove` is off.
 */
export function createNotifications<Product, State = unknown, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, options: NotificationsOptions<Product, E>): Notifications<E> {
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
  const accepts = (method: RouteMatcher['method'], path: string, query: string) =>
    internals.routes.some((route) => route.method === method && route.path.test(path) && (query === '' || route.query?.test(query) === true));
  for (const [method, path, query] of samples) {
    if (!accepts(method, path, query)) {
      throw new TypeError(`The BFF does not accept ${method} ${path}: add notificationRoutes(${JSON.stringify(upstream)}) to the routes of createBff.`);
    }
  }
  // A list of routes from before the removal still starts: `remove` is off then.
  const removable = accepts('POST', `${upstream}/00000000-0000-0000-0000-000000000000/remove`, '?scope=a');
  const { session, layer } = bff;
  const strategy = session.strategy;

  function signedIn(event: E, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  async function scopeQuery(event: E, context: KitContext<Product>): Promise<string> {
    return `?scope=${encodeURIComponent(checkedScope(await options.scope(event, context)))}`;
  }

  // A page reads its count and the first page of its list on its own, after each reconnect of the stream; a later page is
  // the person's request. Checked before the scope callback, which may read the state and renew.
  const inboxQuery = (event: E, context: KitContext<Product>) => {
    holdRenewal(context, strategy.inspect(event, context));
    return scopeQuery(event, context);
  };

  function route(method: 'GET' | 'POST' | 'PUT', what: string, action: (event: E, context: KitContext<Product>) => Promise<Response>): BffHandler<E> {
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
        if (!isAppError(error)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Notification ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return answerError(error, event);
      }
    };
  }

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: noStore });
  const done = () => new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
  const publicOrigin = (event: E) => bff.config(event).publicOrigin;

  async function write(event: E, context: KitContext<Product>, path: string, method: 'POST' | 'PUT', body: Record<string, unknown>) {
    const query = await scopeQuery(event, context);
    await session.authenticatedUpstream(event, context, path, { method, query, body });
    return done();
  }

  const stream = hubStream(bff, options.stream, {
    defaults: notificationStreamDefaults,
    label: 'notification',
    factory: 'createNotifications',
    event: 'inbox',
    method: 'Watch',
    target: 'inbox',
    deniedCode: 'Notifications.Denied',
    watchArguments: async (event, context) => [checkedScope(await options.scope(event, context))],
  });

  return Object.freeze({
    stream,
    list: route('GET', 'list', async (event, context) => {
      const after = event.url.searchParams.getAll('after');
      const limit = event.url.searchParams.getAll('limit');
      if (after.length > 1 || limit.length > 1) badInput();
      if (after[0] !== undefined && !cursorPattern.test(after[0])) badInput();
      if (limit[0] !== undefined && (!limitPattern.test(limit[0]) || Number(limit[0]) > 50)) badInput();
      const more = after[0] !== undefined;
      let query = await (more ? scopeQuery(event, context) : inboxQuery(event, context));
      if (after[0] !== undefined) query += `&after=${encodeURIComponent(after[0])}`;
      if (limit[0] !== undefined) query += `&limit=${limit[0]}`;
      const origin = publicOrigin(event);
      const result = await session.call(event, context, upstream, { query, parse: (data) => page(data, origin, allowed), ...(more ? {} : background) });
      return reply(result.data);
    }),
    unread: route('GET', 'unread count', async (event, context) => {
      const result = await session.call(event, context, `${upstream}/unread`, { query: await inboxQuery(event, context), parse: unreadCount, ...background });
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
    remove: route('POST', 'removal', async (event, context) => {
      const id = event.params.id;
      if (!removable || typeof id !== 'string' || !guidPattern.test(id)) rejected();
      exactMembers((await readBody(event.request)) ?? {}, []);
      return write(event, context, `${upstream}/${id}/remove`, 'POST', {});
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
