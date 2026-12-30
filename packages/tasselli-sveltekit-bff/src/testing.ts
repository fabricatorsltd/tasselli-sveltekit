import type { Cookies, RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/testing';
import type { Send } from './transport.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent, and the request event.
export * from '@tasselli/bff/testing';
export type { Send };

export interface FakeSend extends core.FakeSend<RequestEvent> {}

/**
 * A send port that answers from the test instead of a backend. `respond` is a function or a queue of responses
 * consumed in order; a request beyond the queue fails the call, so an unexpected upstream request is visible.
 */
export const fakeSend: (respond: core.FakeResponder | Response[], options?: { origin?: string }) => FakeSend = core.fakeSend;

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
