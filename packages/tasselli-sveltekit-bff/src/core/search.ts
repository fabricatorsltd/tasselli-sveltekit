import type { BffEvent, BffHandler } from './event.ts';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { background } from '../internal/access-refusal.ts';
import { AppError } from '../internal/app-error.ts';
import { answerError } from '../internal/error-response.ts';
import { bffInternals } from '../internal/bff-internals.ts';
import { readJsonBody } from '../internal/json-body.ts';
import { safePath } from '../internal/target.ts';
import { envelopeValue } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import type { RouteMatcher } from './transport.ts';

// Search and usage memory through the BFF (RFC 0007): the command palette's search, and the "frequently used" and
// "recent" lists behind it. Each route opens the browser's context, checks its input before any backend call, calls
// Tasselli's routes (MapTasselliSearch, MapTasselliUsage) with the sealed session and answers a body rebuilt from checked
// fields. The scope (tenant, company, app) and the permissions are the host's: the browser names none of them.

/** A usage kind as it travels: `page`, `action` or `record`. */
export type UsageKind = 'page' | 'action' | 'record';

/** One search result as the browser receives it. `link` is a relative path; `title` and `subtitle` are plain text. */
export interface SearchResult {
  type: string;
  id: string;
  title: string;
  subtitle: string | null;
  link: string;
  /** The final score the host ranked by (a provider's score times its weight, 0 to 10, four decimals). */
  score: number;
  group: string;
}

export interface SearchAnswer {
  results: SearchResult[];
  /** Ids of the providers that timed out or failed: the list is incomplete, not wrong. */
  incomplete: string[];
  /** True when the host cut the list or a provider had more. */
  truncated: boolean;
}

/** One remembered item of a usage list. A record's id is `{type}:{id}` of the search result it came from. */
export interface UsageItem {
  kind: UsageKind;
  id: string;
  title: string;
  subtitle: string | null;
  link: string;
}

export interface UsageList {
  items: UsageItem[];
  /** True when the person turned usage memory off: the list is empty. */
  optedOut: boolean;
  /** True when the host could not decide which items the person may still see, so it showed none. */
  incomplete: boolean;
}

export interface SearchRoutesOptions {
  /**
   * Milliseconds before the search call is abandoned with 503 `Bff.BackendUnavailable`. Default 3000: a little above
   * the host's default `SearchOptions.Deadline` of 2 seconds, so the browser sees the host's `incomplete` answer and not
   * a timeout. Raise it with `Deadline`. An integer from 1 to 600000.
   */
  timeoutMs?: number;
}

export interface SearchOptions {
  /** The backend prefix of `MapTasselliSearch`. Default `/search`. */
  upstream?: string;
  /** The backend prefix of `MapTasselliUsage`. Default `/usage`. */
  usageUpstream?: string;
  /** False when the product registers no usage memory: the usage handlers then answer 404 `Bff.RouteRejected`. Default true. */
  usage?: boolean;
  /** The host's `SearchOptions.MinimumQueryLength`, checked after trimming. 1 to 10, default 2. */
  minimumQueryLength?: number;
  /** The host's `SearchOptions.MaximumQueryLength`. 16 to 500, default 200. */
  maximumQueryLength?: number;
  /** The host's `SearchOptions.MaximumResults`, the largest `limit` a search may ask for. 1 to 200, default 50. */
  maximumResults?: number;
  /** The host's `UsageOptions.MaximumReadLimit`, the largest `limit` of a usage read. 1 to 50, default 20. */
  maximumReadLimit?: number;
}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Search<E extends BffEvent = BffEvent> {
  /** POST, body `{ query, limit? }`: 200 `SearchAnswer`. The call is aborted when the browser abandons the request. */
  search: BffHandler<E>;
  /** POST, body `{ events: [{ kind, id }] }`: 204. */
  events: BffHandler<E>;
  /** GET, optional `?kind=&limit=`: 200 `UsageList`. */
  frequent: BffHandler<E>;
  /** GET, optional `?kind=&limit=`: 200 `UsageList`. */
  recent: BffHandler<E>;
  /** POST, body `{ items: [{ kind, id }] }` or `{ all: true }`: 204. */
  forget: BffHandler<E>;
  /** GET: 200 `{ enabled }`. POST, body `{ enabled }`: 204. A session of staff acting as the person answers 409 `Impersonation.ActorRefused`. */
  settings: BffHandler<E>;
}

const kinds = new Set<string>(['page', 'action', 'record']);
// Tasselli's grammar (SearchKeys, UsageKey): a hit type is 1 to 64 of [a-z0-9.-] starting with a letter or digit, a
// hit id 1 to 128 of [A-Za-z0-9._:-], a group 1 to 64 of [a-z0-9.-], a provider id 1 to 64 of [a-z0-9.-] starting with a
// letter, a usage id 1 to 200 of [A-Za-z0-9._:-].
const typePattern = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const hitIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const groupPattern = /^[a-z0-9.-]{1,64}$/;
const providerPattern = /^[a-z][a-z0-9.-]{0,63}$/;
const usageIdPattern = /^[A-Za-z0-9._:-]{1,200}$/;
const maximumText = 200;
const maximumLink = 2048;
const maximumScore = 10;
const maximumAnswerResults = 200;
const maximumProviders = 32;
const maximumUsageItems = 50;
const maximumBatch = 32;
// The host reads at most 8 KiB for a batch and a forget, and 256 bytes for the settings.
const batchLimit = 8 * 1024;
const settingsLimit = 256;
const eventsTimeoutMs = 5_000;
const defaultSearchTimeoutMs = 3_000;
const noStore = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
// Control characters (Cc) and the bidi format characters the host refuses in a title (SearchKeys.IsText): the marks
// (U+061C, U+200E, U+200F), embeddings and overrides (U+202A to U+202E) and isolates (U+2066 to U+2069). Other format
// characters (ZWNJ, ZWJ, the soft hyphen) belong to real names and stay.
const unsafeText = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const controls = /[\p{Cc}]/u;
// A lone surrogate: the host reads it as invalid input.
const loneSurrogate = /\p{Surrogate}/u;

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function rejected(): never {
  throw new AppError('Bff.RouteRejected', 404);
}

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

function checkUpstream(name: string, upstream: unknown): asserts upstream is string {
  if (typeof upstream !== 'string' || !safePath(upstream) || upstream.endsWith('/') || upstream.includes('%')) {
    throw new TypeError(`${name} must be a backend path without a trailing slash.`);
  }
}

const escaped = (path: string) => path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The upstream route of search under `upstream` (default `/search`): `POST {upstream}`. Pass it in
 * `createBff({ routes })`. The call is aborted with the browser's request (`abortWithRequest`) and has its own
 * `timeoutMs`, see `SearchRoutesOptions`.
 */
export function searchRoutes(upstream = '/search', options: SearchRoutesOptions = {}): RouteMatcher[] {
  checkUpstream('upstream', upstream);
  const timeoutMs = options.timeoutMs ?? defaultSearchTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new TypeError('timeoutMs must be an integer from 1 to 600000.');
  return [{ method: 'POST', path: new RegExp(`^${escaped(upstream)}$`), name: 'search.query', timeoutMs, abortWithRequest: true }];
}

/**
 * The upstream routes of usage memory under `upstream` (default `/usage`). The events route has a `timeoutMs` of 5
 * seconds: the host's idempotency rule for a retried batch depends on it.
 */
export function usageRoutes(upstream = '/usage'): RouteMatcher[] {
  checkUpstream('upstream', upstream);
  const base = escaped(upstream);
  // The handlers rebuild the query in this order, so the matcher can be exact.
  const query = /^(?:\?(?:kind=(?:page|action|record)(?:&limit=[0-9]{1,2})?|limit=[0-9]{1,2}))?$/;
  return [
    { method: 'POST', path: new RegExp(`^${base}/events$`), name: 'usage.events', timeoutMs: eventsTimeoutMs },
    { method: 'GET', path: new RegExp(`^${base}/frequent$`), query, name: 'usage.frequent' },
    { method: 'GET', path: new RegExp(`^${base}/recent$`), query, name: 'usage.recent' },
    { method: 'POST', path: new RegExp(`^${base}/forget$`), name: 'usage.forget' },
    { method: 'GET', path: new RegExp(`^${base}/settings$`), name: 'usage.settings.read' },
    { method: 'POST', path: new RegExp(`^${base}/settings$`), name: 'usage.settings.write' },
  ];
}

function integerOption(name: string, value: unknown, fallback: number, low: number, high: number): number {
  const chosen = value ?? fallback;
  if (typeof chosen !== 'number' || !Number.isInteger(chosen) || chosen < low || chosen > high) throw new TypeError(`${name} must be an integer from ${low} to ${high}.`);
  return chosen;
}

const plainText = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= maximumText && !unsafeText.test(value);
const relativeLink = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= maximumLink && value[0] === '/' && !value.startsWith('//') && !value.startsWith('/\\') && !controls.test(value);

// A result that breaks a rule is dropped, never repaired: the host checks every hit too, so a drop means something else
// stood between the host and the browser.
function result(value: unknown): SearchResult | undefined {
  if (!isObject(value)) return undefined;
  const { type, id, title, subtitle, link, score, group } = value;
  if (typeof type !== 'string' || !typePattern.test(type) || typeof id !== 'string' || !hitIdPattern.test(id)) return undefined;
  if (!plainText(title) || !(subtitle === null || subtitle === undefined || plainText(subtitle)) || !relativeLink(link)) return undefined;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > maximumScore) return undefined;
  if (typeof group !== 'string' || !groupPattern.test(group)) return undefined;
  return { type, id, title, subtitle: subtitle ?? null, link, score, group };
}

function searchAnswer(data: unknown): SearchAnswer {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.results) || value.results.length > maximumAnswerResults || !Array.isArray(value.incomplete) || value.incomplete.length > maximumProviders || typeof value.truncated !== 'boolean') invalid();
  const incomplete = value.incomplete.map((id) => (typeof id === 'string' && providerPattern.test(id) ? id : invalid()));
  const results = value.results.flatMap((item) => result(item) ?? []);
  return { results, incomplete, truncated: value.truncated };
}

function usageItem(value: unknown): UsageItem | undefined {
  if (!isObject(value)) return undefined;
  const { kind, id, title, subtitle, link } = value;
  if (typeof kind !== 'string' || !kinds.has(kind) || typeof id !== 'string' || !usageIdPattern.test(id)) return undefined;
  if (!plainText(title) || !(subtitle === null || subtitle === undefined || plainText(subtitle)) || !relativeLink(link)) return undefined;
  return { kind: kind as UsageKind, id, title, subtitle: subtitle ?? null, link };
}

function usageList(data: unknown): UsageList {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > maximumUsageItems || typeof value.optedOut !== 'boolean' || typeof value.incomplete !== 'boolean') invalid();
  return { items: value.items.flatMap((item) => usageItem(item) ?? []), optedOut: value.optedOut, incomplete: value.incomplete };
}

function settingsAnswer(data: unknown): { enabled: boolean } {
  const value = envelopeValue(data);
  if (!isObject(value) || typeof value.enabled !== 'boolean') invalid();
  return { enabled: value.enabled };
}

// The members of a body: every required one, and no member outside `names`.
function members(body: Record<string, unknown> | undefined, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!body || required.some((name) => !Object.hasOwn(body, name)) || Object.keys(body).some((name) => !required.includes(name) && !optional.includes(name))) badInput();
  return body;
}

function keyList(value: unknown, limit: number): Array<{ kind: UsageKind; id: string }> {
  if (!Array.isArray(value) || value.length < 1 || value.length > limit) badInput();
  return value.map((item) => {
    if (!isObject(item) || Object.keys(item).length !== 2) badInput();
    const { kind, id } = item;
    if (typeof kind !== 'string' || !kinds.has(kind) || typeof id !== 'string' || !usageIdPattern.test(id)) badInput();
    return { kind: kind as UsageKind, id };
  });
}

/**
 * The search and usage routes for one `createBff`. Throws `TypeError` at creation for an invalid option and when the
 * BFF's routes do not include `searchRoutes(upstream)`, or `usageRoutes(usageUpstream)` unless `usage` is false.
 */
export function createSearch<Product, State = unknown, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, options: SearchOptions = {}): Search<E> {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('createSearch needs the BFF that createBff returned.');
  if (typeof options !== 'object' || options === null) throw new TypeError('createSearch needs an options object.');
  const upstream = options.upstream ?? '/search';
  const usageUpstream = options.usageUpstream ?? '/usage';
  checkUpstream('upstream', upstream);
  checkUpstream('usageUpstream', usageUpstream);
  if (options.usage !== undefined && typeof options.usage !== 'boolean') throw new TypeError('usage must be a boolean.');
  const usageOn = options.usage !== false;
  const minimumQuery = integerOption('minimumQueryLength', options.minimumQueryLength, 2, 1, 10);
  const maximumQuery = integerOption('maximumQueryLength', options.maximumQueryLength, 200, 16, 500);
  const maximumResults = integerOption('maximumResults', options.maximumResults, 50, 1, 200);
  const maximumRead = integerOption('maximumReadLimit', options.maximumReadLimit, 20, 1, 50);
  // Every call the routes make, as the transport would match it: a missing route would only fail at request time.
  const samples: Array<[RouteMatcher['method'], string, string]> = [['POST', upstream, '']];
  if (usageOn) {
    samples.push(
      ['POST', `${usageUpstream}/events`, ''],
      ['GET', `${usageUpstream}/frequent`, ''],
      ['GET', `${usageUpstream}/frequent`, '?kind=record&limit=5'],
      ['GET', `${usageUpstream}/recent`, '?limit=5'],
      ['POST', `${usageUpstream}/forget`, ''],
      ['GET', `${usageUpstream}/settings`, ''],
      ['POST', `${usageUpstream}/settings`, ''],
    );
  }
  for (const [method, path, query] of samples) {
    if (!internals.routes.some((route) => route.method === method && route.path.test(path) && (query === '' || route.query?.test(query) === true))) {
      throw new TypeError(`The BFF does not accept ${method} ${path}: add ${path === upstream ? `searchRoutes(${JSON.stringify(upstream)})` : `usageRoutes(${JSON.stringify(usageUpstream)})`} to the routes of createBff.`);
    }
  }
  const searchRoute = internals.routes.find((route) => route.method === 'POST' && route.path.test(upstream));
  if (searchRoute?.abortWithRequest !== true) throw new TypeError(`The route POST ${upstream} must have abortWithRequest: use searchRoutes(${JSON.stringify(upstream)}).`);
  const eventsRoute = usageOn ? internals.routes.find((route) => route.method === 'POST' && route.path.test(`${usageUpstream}/events`)) : undefined;
  if (usageOn && eventsRoute?.timeoutMs !== eventsTimeoutMs) throw new TypeError(`The route POST ${usageUpstream}/events must have a timeoutMs of ${eventsTimeoutMs}: use usageRoutes(${JSON.stringify(usageUpstream)}).`);
  const bodyLimit = 6 * maximumQuery + 256;
  const { session, layer } = bff;
  const strategy = session.strategy;

  function signedIn(event: E, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  function route(methods: readonly ('GET' | 'POST')[], what: string, action: (event: E, context: KitContext<Product>, method: 'GET' | 'POST') => Promise<Response>, enabled = true): BffHandler<E> {
    return async (event) => {
      try {
        // SvelteKit hands a HEAD to the GET export and drops the body.
        const asked = event.request.method === 'HEAD' ? 'GET' : event.request.method;
        if (!enabled || (asked !== 'GET' && asked !== 'POST') || !methods.includes(asked)) rejected();
        return await layer.withContext(event, async (context) => {
          if (asked !== 'GET') session.admitWrite(event, context);
          signedIn(event, context);
          return action(event, context, asked);
        });
      } catch (error) {
        if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Search ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return answerError(error, event);
      }
    };
  }

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: noStore });
  const done = () => new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });

  // Trimmed, runs of whitespace collapsed to one space, as the host reads it. A control character that is not whitespace,
  // or a lone surrogate, is invalid, and so is a length outside the host's bounds.
  function queryOf(value: unknown): string {
    if (typeof value !== 'string' || loneSurrogate.test(value)) badInput();
    const text = value.replace(/\s+/gu, ' ').trim();
    if (controls.test(text) || text.length < minimumQuery || text.length > maximumQuery) badInput();
    return text;
  }

  function limitOf(value: string | number | undefined, high: number): number | undefined {
    if (value === undefined) return undefined;
    const number = typeof value === 'number' ? value : /^[0-9]{1,3}$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isInteger(number) || number < 1 || number > high) badInput();
    return number;
  }

  function usageRead(path: 'frequent' | 'recent', what: string) {
    return route(['GET'], what, async (event, context) => {
      const names = [...event.url.searchParams.keys()];
      const kind = event.url.searchParams.getAll('kind');
      const limit = event.url.searchParams.getAll('limit');
      if (names.some((name) => name !== 'kind' && name !== 'limit') || kind.length > 1 || limit.length > 1) badInput();
      if (kind[0] !== undefined && !kinds.has(kind[0])) badInput();
      const count = limitOf(limit[0], maximumRead);
      const parts = [...(kind[0] === undefined ? [] : [`kind=${kind[0]}`]), ...(count === undefined ? [] : [`limit=${count}`])];
      const result = await session.call(event, context, `${usageUpstream}/${path}`, { query: parts.length ? `?${parts.join('&')}` : undefined, parse: usageList });
      return reply(result.data);
    }, usageOn);
  }

  return Object.freeze({
    search: route(['POST'], 'search', async (event, context) => {
      const body = members(await readJsonBody(event.request, bodyLimit), ['query'], ['limit']);
      const query = queryOf(body.query);
      if (Object.hasOwn(body, 'limit') && typeof body.limit !== 'number') badInput();
      const limit = limitOf(body.limit as number | undefined, maximumResults);
      const result = await session.authenticatedUpstream<SearchAnswer>(event, context, upstream, { method: 'POST', body: limit === undefined ? { query } : { query, limit }, parse: searchAnswer });
      return reply(result.data);
    }),
    events: route(['POST'], 'events', async (event, context) => {
      const body = members(await readJsonBody(event.request, batchLimit), ['events']);
      const events = keyList(body.events, maximumBatch);
      await session.authenticatedUpstream(event, context, `${usageUpstream}/events`, { method: 'POST', body: { events }, ...background });
      return done();
    }, usageOn),
    frequent: usageRead('frequent', 'frequent'),
    recent: usageRead('recent', 'recent'),
    forget: route(['POST'], 'forget', async (event, context) => {
      const body = members(await readJsonBody(event.request, batchLimit), [], ['items', 'all']);
      let sent: unknown;
      if (Object.hasOwn(body, 'all')) {
        if (body.all !== true || Object.hasOwn(body, 'items')) badInput();
        sent = { all: true };
      } else sent = { items: keyList(body.items, maximumBatch) };
      await session.authenticatedUpstream(event, context, `${usageUpstream}/forget`, { method: 'POST', body: sent });
      return done();
    }, usageOn),
    settings: route(['GET', 'POST'], 'settings', async (event, context, method) => {
      if (method === 'GET') return reply((await session.call(event, context, `${usageUpstream}/settings`, { parse: settingsAnswer, ...background })).data);
      const body = members(await readJsonBody(event.request, settingsLimit), ['enabled']);
      if (typeof body.enabled !== 'boolean') badInput();
      await session.authenticatedUpstream(event, context, `${usageUpstream}/settings`, { method: 'POST', body: { enabled: body.enabled } });
      return done();
    }, usageOn),
  });
}
