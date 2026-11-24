import type { Cookies, RequestEvent } from '@sveltejs/kit';
import type { ContextStore, StoredContext } from './context.ts';
import type { Send, Upstream } from './internal/send.ts';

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
  const request = new Request(url, { method, headers, body: init.body ?? null });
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
  /** The stored records by browser id, for assertions. */
  readonly records: ReadonlyMap<string, StoredContext>;
}

/** An in-memory ContextStore with the same version rules as the real stores. */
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
// Foundation contract fixtures. Written from the Foundation wire documentation and its serializer types, not
// captured from a running host; `foundationContract.version` names the release they describe.

export const foundationContract = Object.freeze({
  version: '0.27.0',
  headers: Object.freeze({
    traceId: 'X-Fabricators-TraceId',
    traceSecret: 'X-Fabricators-Trace-Secret',
    traceparent: 'traceparent',
    bffSecret: 'X-Bff-Secret',
    bffClientIp: 'X-Bff-Client-IP',
    locale: 'x-locale',
    timeZone: 'x-timezone',
    resolvedLocale: 'x-resolved-locale',
    resolvedTimeZone: 'x-resolved-timezone',
  }),
});

/** `Fabricators.Kernel.Common.ErrorType` (dotnet-foundation `src/Fabricators.Kernel/Common/ErrorType.cs`), serialized as a number. */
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

export interface FoundationErrorBody {
  isSuccess: false;
  value: null;
  error: { code: string; description: string; type: number } & Record<string, unknown>;
  traceId?: string;
  [extension: string]: unknown;
}

export interface FoundationErrorInit<Extension extends Record<string, unknown> = Record<string, unknown>> {
  status?: number;
  description?: string;
  type?: number;
  /** Defaults to a fresh trace id; `null` omits it from the body and the header. */
  traceId?: string | null;
  /** Writes `error.retryAfterSeconds` and the Retry-After header, as Foundation does for a RetryAfterError. */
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

/** The body of a Foundation failure (`ResultEnvelope` with `traceId`). */
export function foundationErrorBody<Extension extends Record<string, unknown>>(
  code: string,
  init: FoundationErrorInit<Extension> = {},
): FoundationErrorBody & Extension {
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  const error: FoundationErrorBody['error'] = {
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
  } as FoundationErrorBody & Extension;
}

/** A Foundation failure response: the envelope, `X-Fabricators-TraceId` and, when asked, Retry-After. */
export function foundationErrorResponse(code: string, init: FoundationErrorInit = {}): Response {
  const body = foundationErrorBody(code, init);
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  if (body.traceId) headers.set(foundationContract.headers.traceId, body.traceId);
  if (init.retryAfterSeconds !== undefined) headers.set('retry-after', String(init.retryAfterSeconds));
  return new Response(JSON.stringify(body), { status: init.status ?? 400, headers });
}

export interface FoundationSuccessInit {
  status?: number;
  traceId?: string | null;
  /** The resolved presentation, written as `Content-Language`, `x-resolved-locale` and `x-resolved-timezone`. */
  presentation?: { locale: string; timeZone: string };
  headers?: HeadersInit;
}

/** A Foundation success response (`ResultEnvelope` with `isSuccess: true`). */
export function foundationSuccessResponse(value: unknown, init: FoundationSuccessInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  const traceId = init.traceId === undefined ? randomTraceId() : init.traceId;
  if (traceId) headers.set(foundationContract.headers.traceId, traceId);
  if (init.presentation) {
    headers.set('content-language', init.presentation.locale);
    headers.set(foundationContract.headers.resolvedLocale, init.presentation.locale);
    headers.set(foundationContract.headers.resolvedTimeZone, init.presentation.timeZone);
    headers.append('vary', 'x-locale, x-timezone, Accept-Language');
  }
  return new Response(JSON.stringify({ isSuccess: true, value, error: null }), { status: init.status ?? 200, headers });
}
