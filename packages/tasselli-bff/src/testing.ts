import type { Cookies, RequestEvent } from '@sveltejs/kit';
import type { ContextStore, IdentityEvent, IdentityEventInfo, ProductContextDefinition, StoredContext } from './context.ts';
import type { Upstream } from './internal/send.ts';
import type { Send } from './transport.ts';

export type { Send, Upstream };

// Test helpers for products and for the Kit itself. Runtime-neutral: they run under Vitest, node:test and workerd.

// ---------------------------------------------------------------------------------------------------------------------
// Request events

export interface CookieWrite {
  name: string;
  value: string | undefined;
  options: Record<string, unknown> | undefined;
}

export interface TestRequestEventInit {
  url?: string | URL;
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  /** The request's signal: abort it to model a browser that abandoned the request. */
  signal?: AbortSignal;
  /** Cookies the browser sent. */
  cookies?: Record<string, string>;
  platform?: App.Platform;
  locals?: Partial<App.Locals> & Record<string, unknown>;
  params?: Record<string, string>;
  routeId?: string | null;
  clientAddress?: string;
  /** `event.fetch`; by default it throws, because backend calls go through the send port. */
  fetch?: typeof fetch;
}

export interface TestRequestEvent extends RequestEvent {
  /** Every cookie set or deleted during the test, in order. A deletion has `value: undefined`. */
  readonly cookieWrites: CookieWrite[];
  /** Headers passed to `setHeaders`. */
  readonly responseHeaders: Headers;
}

function serializeCookie(name: string, value: string, options: Record<string, unknown> = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  for (const [key, option] of Object.entries(options)) {
    if (option === undefined || option === false || typeof option === 'function') continue;
    const attribute = key === 'maxAge' ? 'Max-Age' : key === 'sameSite' ? 'SameSite' : key === 'httpOnly' ? 'HttpOnly' : key[0]!.toUpperCase() + key.slice(1);
    parts.push(option === true ? attribute : `${attribute}=${option instanceof Date ? option.toUTCString() : String(option)}`);
  }
  return parts.join('; ');
}

function cookieJar(initial: Record<string, string>, writes: CookieWrite[]): Cookies {
  const values = new Map(Object.entries(initial));
  const cookies = {
    get: (name: string) => values.get(name),
    getAll: () => [...values].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, options?: Record<string, unknown>) => {
      writes.push({ name, value, options });
      values.set(name, value);
    },
    delete: (name: string, options?: Record<string, unknown>) => {
      writes.push({ name, value: undefined, options });
      values.delete(name);
    },
    serialize: (name: string, value: string, options?: Record<string, unknown>) => serializeCookie(name, value, options),
    parse: (header: string) => {
      const [pair = ''] = header.split(';');
      const index = pair.indexOf('=');
      return { name: pair.slice(0, index).trim(), value: decodeURIComponent(pair.slice(index + 1).trim()) };
    },
  };
  return cookies as unknown as Cookies;
}

/** A SvelteKit request event for unit tests, with an in-memory cookie jar that records writes. */
export function requestEvent(init: TestRequestEventInit = {}): TestRequestEvent {
  const url = new URL(init.url ?? 'https://app.test/');
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', url.host);
  if (init.cookies && !headers.has('cookie')) {
    headers.set('cookie', Object.entries(init.cookies).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; '));
  }
  const method = init.method ?? 'GET';
  const request = new Request(url, { method, headers, body: init.body ?? null, ...(init.signal ? { signal: init.signal } : {}) });
  const cookieWrites: CookieWrite[] = [];
  const responseHeaders = new Headers();
  const span = {} as RequestEvent['tracing']['root'];
  const event = {
    request,
    url,
    params: init.params ?? {},
    route: { id: init.routeId ?? null },
    locals: (init.locals ?? {}) as App.Locals,
    platform: init.platform,
    cookies: cookieJar(init.cookies ?? {}, cookieWrites),
    getClientAddress: () => init.clientAddress ?? '203.0.113.10',
    fetch: init.fetch ?? (() => Promise.reject(new Error('event.fetch is not stubbed; backend calls go through the send port.'))),
    setHeaders: (values: Record<string, string>) => {
      for (const [name, value] of Object.entries(values)) {
        if (responseHeaders.has(name)) throw new Error(`"${name}" header is already set`);
        responseHeaders.set(name, value);
      }
    },
    isDataRequest: false,
    isSubRequest: false,
    isRemoteRequest: false,
    tracing: { enabled: false, root: span, current: span },
    cookieWrites,
    responseHeaders,
  };
  return event as unknown as TestRequestEvent;
}

// ---------------------------------------------------------------------------------------------------------------------
// The send port

export type FakeResponder = (request: Request) => Response | Promise<Response>;

export interface FakeSend {
  send: Send;
  /** Every request sent upstream, in order. */
  readonly calls: Request[];
}

/**
 * A send port that answers from the test instead of a backend. `respond` is a function or a queue of responses
 * consumed in order; a request beyond the queue fails the call, so an unexpected upstream request is visible.
 */
export function fakeSend(respond: FakeResponder | Response[], options: { origin?: string } = {}): FakeSend {
  const origin = options.origin ?? 'https://backend.test';
  const calls: Request[] = [];
  const queue = Array.isArray(respond) ? [...respond] : undefined;
  const upstreamFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push(request.clone());
    if (queue) {
      const next = queue.shift();
      if (!next) throw new Error(`fakeSend: unexpected ${request.method} ${request.url}`);
      return next;
    }
    return (respond as FakeResponder)(request);
  };
  const upstream: Upstream = { origin, fetch: upstreamFetch as typeof fetch };
  return { send: () => upstream, calls };
}

// ---------------------------------------------------------------------------------------------------------------------
// Context store

export interface MemoryContextStore extends ContextStore {
  /** The stored records by the name the context layer gives them (see `ContextStore`), never by browser id, for assertions. */
  readonly records: ReadonlyMap<string, StoredContext>;
}

/**
 * An in-memory ContextStore with the same version rules as the real stores, for tests only: each process or isolate has its
 * own records. It has no `singleNode`, so the tests of a product with `contextStore: 'shared'` run on it too.
 */
export function memoryContextStore(): MemoryContextStore {
  const records = new Map<string, StoredContext>();
  const version = (id: string) => records.get(id)?.version ?? null;
  return {
    records,
    async read(id) {
      const record = records.get(id);
      return record ? { sealed: record.sealed.slice(), version: record.version } : null;
    },
    async write(id, sealed, expectedVersion) {
      if (version(id) !== expectedVersion) return false;
      const next = (expectedVersion ?? 0) + 1;
      records.set(id, { sealed: sealed.slice(), version: next });
      return next;
    },
    async rotate(fromId, toId, sealed, expectedVersion) {
      if (version(fromId) !== expectedVersion || records.has(toId)) return false;
      records.delete(fromId);
      records.set(toId, { sealed: sealed.slice(), version: 1 });
      return 1;
    },
    async remove(id) {
      records.delete(id);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Tasselli contract fixtures. Written from the Tasselli wire documentation and its serializer types, not
// captured from a running host; `tasselliContract.version` names the release they describe.

export const tasselliContract = Object.freeze({
  version: '0.29.0',
  headers: Object.freeze({
    traceId: 'X-Tasselli-TraceId',
    traceSecret: 'X-Tasselli-Trace-Secret',
    traceparent: 'traceparent',
    bffSecret: 'X-Bff-Secret',
    bffClientIp: 'X-Bff-Client-IP',
    locale: 'x-locale',
    timeZone: 'x-timezone',
    resolvedLocale: 'x-resolved-locale',
    resolvedTimeZone: 'x-resolved-timezone',
  }),
});

/**
 * The subject of the fixtures: a Guid in the lowercase "D" text Tasselli 0.29 writes for `userId` (the example of its
 * identity HTTP guide). The Kit refuses any other spelling of a subject.
 */
export const tasselliTestUserId = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** `Tasselli.Kernel.Common.ErrorType` (tasselli-dotnet `src/Tasselli.Kernel/Common/ErrorType.cs`), serialized as a number. */
export const errorType = Object.freeze({
  Failure: 0,
  Validation: 1,
  Problem: 2,
  NotFound: 3,
  Conflict: 4,
  RequireAuthConfirmation: 5,
  Forbidden: 9,
  Unauthorized: 10,
});

export interface TasselliErrorBody {
  isSuccess: false;
  value: null;
  error: { code: string; description: string; type: number } & Record<string, unknown>;
  traceId?: string;
  [extension: string]: unknown;
}

export interface TasselliErrorInit<Extension extends Record<string, unknown> = Record<string, unknown>> {
  status?: number;
  description?: string;
  type?: number;
  /** Defaults to a fresh trace id; `null` omits it from the body and the header. */
  traceId?: string | null;
  /** Writes `error.retryAfterSeconds` and the Retry-After header, as Tasselli does for a RetryAfterError. */
  retryAfterSeconds?: number;
  /** Members of a product error subtype, written inside `error`. */
  error?: Record<string, unknown>;
  /** Product extensions of the envelope, written at the top level (for example a top-level `code` or `params`). */
  extension?: Extension;
  headers?: HeadersInit;
}

function randomTraceId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The body of a Tasselli failure (`ResultEnvelope` with `traceId`). */
export function tasselliErrorBody<Extension extends Record<string, unknown>>(
  code: string,
  init: TasselliErrorInit<Extension> = {},
): TasselliErrorBody & Extension {
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  const error: TasselliErrorBody['error'] = {
    ...(init.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: init.retryAfterSeconds }),
    ...init.error,
    code,
    description: init.description ?? '',
    type: init.type ?? errorType.Failure,
  };
  return {
    ...init.extension,
    isSuccess: false,
    value: null,
    error,
    ...(traceId === null ? {} : { traceId }),
  } as TasselliErrorBody & Extension;
}

/** A Tasselli failure response: the envelope, `X-Tasselli-TraceId` and, when asked, Retry-After. */
export function tasselliErrorResponse(code: string, init: TasselliErrorInit = {}): Response {
  const body = tasselliErrorBody(code, init);
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  if (body.traceId) headers.set(tasselliContract.headers.traceId, body.traceId);
  if (init.retryAfterSeconds !== undefined) headers.set('retry-after', String(init.retryAfterSeconds));
  return new Response(JSON.stringify(body), { status: init.status ?? 400, headers });
}

export interface TasselliSuccessInit {
  status?: number;
  traceId?: string | null;
  /** The resolved presentation, written as `Content-Language`, `x-resolved-locale` and `x-resolved-timezone`. */
  presentation?: { locale: string; timeZone: string };
  headers?: HeadersInit;
}

/** A Tasselli success response (`ResultEnvelope` with `isSuccess: true`). */
export function tasselliSuccessResponse(value: unknown, init: TasselliSuccessInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  if (traceId) headers.set(tasselliContract.headers.traceId, traceId);
  if (init.presentation) {
    headers.set('content-language', init.presentation.locale);
    headers.set(tasselliContract.headers.resolvedLocale, init.presentation.locale);
    headers.set(tasselliContract.headers.resolvedTimeZone, init.presentation.timeZone);
    headers.append('vary', 'x-locale, x-timezone, Accept-Language');
  }
  return new Response(JSON.stringify({ isSuccess: true, value, error: null }), { status: init.status ?? 200, headers });
}

// ---------------------------------------------------------------------------------------------------------------------
// Tasselli session answers (0.29.0). `/auth/session/browser/*` answers flat bodies and flat errors `{ code, traceId }`;
// `/auth/identity/*` answers result envelopes (`tasselliSuccessResponse`, `tasselliErrorResponse`).

/** Statuses of the flat session errors (`SessionEndpoints`); every other code answers 401. */
export const tasselliSessionErrorStatus: Readonly<Record<string, number>> = Object.freeze({
  'Authentication.InvalidLoginInformation': 400,
  'Authentication.InvalidProof': 400,
  'Authentication.InvalidInput': 400,
  'Authentication.RefreshConflict': 409,
  'Authentication.RefreshSuperseded': 409,
  'Impersonation.ActorRefused': 409,
  'Authentication.ClientRejected': 403,
  'Authentication.CsrfRejected': 403,
  'Authentication.ElevationUnavailable': 403,
  'Authentication.RevocationDenied': 403,
  'Authentication.SessionRestricted': 403,
});

export interface TasselliCookieInit {
  /** Seconds; 0 deletes. */
  maxAge?: number;
  expires?: Date;
  path?: string;
  domain?: string;
  sameSite?: 'Lax' | 'Strict' | 'None';
  /** Defaults to true; false writes a cookie that breaks the transport contract. */
  secure?: boolean;
  httpOnly?: boolean;
}

/**
 * A Set-Cookie line as Tasselli's ASP.NET Core host writes it: lowercase attribute names and SameSite value, in the
 * order `expires; max-age; domain; path=/; secure; samesite=lax; httponly` unless told otherwise.
 */
export function tasselliCookie(name: string, value: string, init: TasselliCookieInit = {}): string {
  const parts = [`${name}=${value}`];
  if (init.expires) parts.push(`expires=${init.expires.toUTCString()}`);
  if (init.maxAge !== undefined) parts.push(`max-age=${init.maxAge}`);
  if (init.domain) parts.push(`domain=${init.domain}`);
  parts.push(`path=${init.path ?? '/'}`);
  if (init.secure !== false) parts.push('secure');
  parts.push(`samesite=${(init.sameSite ?? 'Lax').toLowerCase()}`);
  if (init.httpOnly !== false) parts.push('httponly');
  return parts.join('; ');
}

/** The deletion ASP.NET Core writes: an empty value expired in 1970. */
export function tasselliCookieDeletion(name: string, init: TasselliCookieInit = {}): string {
  return tasselliCookie(name, '', { ...init, expires: new Date(0) });
}

export interface TasselliGrantCookiesInit {
  prefix?: string;
  access?: string;
  refresh?: string;
  /**
   * The client binding, written with every grant as Tasselli does (a refresh writes it anew but keeps the binding
   * inside). A fresh value by default; `null` leaves it out.
   */
  client?: string | null;
  accessMaxAge?: number;
  refreshMaxAge?: number;
}

/**
 * The Set-Cookie lines of a session grant: access (5 minutes), refresh (14 days) and the client binding (30 days), each
 * with `expires` and no `max-age`, as the host writes them.
 */
export function tasselliGrantCookies(init: TasselliGrantCookiesInit = {}): string[] {
  const prefix = init.prefix ?? '__Host-tasselli-';
  const expires = (seconds: number) => new Date(Date.now() + seconds * 1000);
  const lines = [
    tasselliCookie(`${prefix}access`, init.access ?? randomValue(), { expires: expires(init.accessMaxAge ?? 300) }),
    tasselliCookie(`${prefix}refresh`, init.refresh ?? randomValue(), { expires: expires(init.refreshMaxAge ?? 14 * 86_400) }),
  ];
  if (init.client !== null) lines.push(tasselliCookie(`${prefix}client`, init.client ?? randomValue(), { expires: expires(30 * 86_400) }));
  return lines;
}

function randomValue(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `/auth/session/browser/context`: `{ csrfToken, requestId }`. */
export function tasselliSessionContext(init: { csrfToken?: string; requestId?: string } = {}): { csrfToken: string; requestId: string } {
  return { csrfToken: init.csrfToken ?? randomValue(), requestId: init.requestId ?? randomValue().slice(0, 43) };
}

/** The session Info of a grant, with numeric enums (assurance 1 Primary). */
export function tasselliSessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    id: '8f0c1e2a-0000-4000-8000-000000000001',
    userId: tasselliTestUserId,
    authority: 'app',
    assurance: 1,
    authenticatedAt: new Date(now).toISOString(),
    absoluteExpiresAt: new Date(now + 30 * 86_400_000).toISOString(),
    loginInformation: null,
    restriction: null,
    elevatedUntil: null,
    elevatedAssurance: null,
    ...overrides,
  };
}

/** A session grant (login, refresh, passkey login): `{ session, csrfToken }`. */
export function tasselliSessionGrant(init: { session?: Record<string, unknown>; csrfToken?: string } = {}): { session: Record<string, unknown>; csrfToken: string } {
  return { session: tasselliSessionInfo(init.session), csrfToken: init.csrfToken ?? randomValue() };
}

/** A Tasselli login value that signed the person in. */
export function tasselliLoginSignedIn(init: { session?: Record<string, unknown>; csrfToken?: string } = {}): Record<string, unknown> {
  return { status: 'signedIn', ...tasselliSessionGrant(init) };
}

/** A Tasselli login value waiting for a second factor. */
export function tasselliLoginSecondFactor(init: { continuation?: string; methods?: string[]; expiresAt?: string; rememberFactorScope?: 'zone' | 'anyNetwork' } = {}): Record<string, unknown> {
  return {
    status: 'secondFactorRequired',
    continuation: init.continuation ?? randomValue(),
    methods: init.methods ?? ['totp', 'recovery'],
    expiresAt: init.expiresAt ?? new Date(Date.now() + 5 * 60_000).toISOString(),
    // Tasselli 0.34 with RememberedFactor offers to remember the device; without the option both members are absent.
    ...(init.rememberFactorScope ? { rememberFactorOffered: true, rememberFactorScope: init.rememberFactorScope } : {}),
  };
}

/**
 * The Set-Cookie line Tasselli 0.34 writes on a login answer that issued a remembered factor: `{prefix}rf`, 43 URL-safe
 * characters, a Max-Age of the grant's remaining lifetime (7 days by default), Strict. A fresh secret by default.
 */
export function tasselliRememberedFactorCookie(init: { prefix?: string; secret?: string; maxAge?: number } = {}): string {
  const secret = init.secret ?? btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return tasselliCookie(`${init.prefix ?? '__Host-tasselli-'}rf`, secret, { maxAge: init.maxAge ?? 7 * 86_400, sameSite: 'Strict' });
}

/**
 * The authentication state, version 2 (`GET /auth/identity/state` value), with camelCase string enums.
 * `session.endsAt` (Tasselli 0.40) is `session.absoluteExpiresAt` unless given; for an older host pass
 * `serverTime: undefined` and `session: { endsAt: undefined }`.
 */
export function tasselliAuthenticationState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  const { session: given, ...rest } = overrides;
  const session = given as Record<string, unknown> | undefined;
  const absoluteExpiresAt = session?.absoluteExpiresAt ?? new Date(now + 30 * 86_400_000).toISOString();
  return {
    version: 2,
    userId: tasselliTestUserId,
    authority: 'app',
    session: {
      id: '8f0c1e2a-0000-4000-8000-000000000001',
      assurance: 'primary',
      authenticatedAt: new Date(now).toISOString(),
      absoluteExpiresAt,
      endsAt: absoluteExpiresAt,
      restriction: null,
      elevation: null,
      ...session,
    },
    degradedRecovery: false,
    factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false },
    mfa: { required: false, setupRequired: false, enforceFrom: null, allowedFactors: ['totp', 'passkey'] },
    password: { changeRequired: false, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } },
    loginMethods: ['password', 'passkey'],
    stepUp: { assurance: 'primary', methods: ['primary'] },
    reauthentication: { password: true, providers: [] },
    tenants: [],
    tenantsTruncated: false,
    serverTime: new Date(now).toISOString(),
    product: null,
    ...rest,
  };
}

export interface TasselliSessionResponseInit {
  status?: number;
  /** Set-Cookie lines, each kept as its own header. */
  cookies?: readonly string[];
  traceId?: string | null;
}

/** A flat session answer: JSON `body`, or no body (204) when `body` is null. */
export function tasselliSessionResponse(body: unknown, init: TasselliSessionResponseInit = {}): Response {
  const headers = new Headers();
  for (const line of init.cookies ?? []) headers.append('set-cookie', line);
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  if (traceId) headers.set(tasselliContract.headers.traceId, traceId);
  if (body === null) return new Response(null, { status: init.status ?? 204, headers });
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

/** A flat session error `{ code, traceId }`, with the status Tasselli maps the code to unless given. */
export function tasselliSessionErrorResponse(code: string, init: TasselliSessionResponseInit = {}): Response {
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  return tasselliSessionResponse(traceId ? { code, traceId } : { code }, { ...init, traceId, status: init.status ?? tasselliSessionErrorStatus[code] ?? 401 });
}

// ---------------------------------------------------------------------------------------------------------------------
// Product state isolation

export interface SignInIsolationScenario<T> {
  /** Product state after the first person used the browser. */
  state: T;
  firstUserId: string;
  secondUserId: string;
  /** What `userId` sees of the state, as the product reads it. */
  view: (state: T, userId: string) => unknown;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * Throws unless a second person signing in on the same browser sees exactly what they would see on a new browser:
 * none of the first person's unscoped state. Checks a direct sign-in and sign-ins after each way a session ends,
 * with the stored state passed through `validate` as a stored context is.
 */
export function assertSignInIsolation<T>(product: Readonly<ProductContextDefinition<T>>, scenario: SignInIsolationScenario<T>): void {
  const apply = (state: T, event: IdentityEvent, info: IdentityEventInfo = {}) => {
    const hook = product.on?.[event];
    return hook ? hook(state, info) : product.initial();
  };
  const stored = (state: T) => {
    const validated = product.validate(JSON.parse(JSON.stringify(state)));
    return validated === undefined ? product.initial() : validated;
  };
  const expected = canonical(scenario.view(product.initial(), scenario.secondUserId));
  const paths: IdentityEvent[][] = [[], ['signOut'], ['revokeAll'], ['sessionExpired'], ['sessionExpired', 'noSession'], ['noSession'], ['securityResetFinished']];
  for (const path of paths) {
    let state = stored(scenario.state);
    for (const event of path) state = stored(apply(state, event));
    // A thin grant may not name the person, so the hook also runs without a user id.
    for (const info of [{ userId: scenario.secondUserId }, {}]) {
      const after = stored(apply(state, 'signIn', info));
      const seen = canonical(scenario.view(after, scenario.secondUserId));
      if (seen !== expected) {
        const how = info.userId ? 'signIn' : 'signIn without a user id';
        throw new Error(`After ${[...path, how].join(' then ')}, ${scenario.secondUserId} sees state of ${scenario.firstUserId}: ${seen} instead of ${expected}`);
      }
    }
  }
}
