import type { BffEvent } from './event.ts';
import { presentationFor, type PresentationSource, type ResolvedPresentation } from '@tasselli/presentation/presentation';
import { defineRoutes, publicRedirect, robotsHeaders, routePolicy, type RoutePolicy, type RouteTable } from '@tasselli/seo/policy';
import { AppError } from './internal/app-error.ts';
import { answerError } from './internal/error-response.ts';
import { fileHeaderNames, isFileAnswer } from './internal/file-headers.ts';
import { ownCallback, ownCallbackRoute } from './internal/own-callback.ts';
import { withSignal } from './internal/request-signal.ts';
import { isConfigurationError, type BffSettings } from './internal/settings.ts';
import type { BffConfig } from './config.ts';
import { traceFromRequest, visibleTraceId, type TraceLocals, type TraceTrust } from './trace.ts';

/** Headers set on every response the handle produces. */
export const securityHeaders: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

/** Locals the handle writes. Hosts add this to `App.Locals`. */
export interface HandleLocals extends TraceLocals {
  presentation?: ResolvedPresentation;
  /**
   * Set by the handle on a private request when `presentation.account` is on: adopts the signed-in person's saved
   * locale and zone for this response. Use `adoptAccountPresentation`.
   */
  adoptPresentation?: (preferred: { locale?: string | null; timeZone?: string | null }) => ResolvedPresentation;
}

/**
 * Adopts the signed-in person's saved locale (and zone) for the response being rendered, from a load or the session's
 * state read, before the page renders: `<html lang>`, `%kit.timezone%`, `Content-Language` and `x-resolved-locale`
 * follow it, as do messages that read `locals.presentation` (wire Paraglide's `overwriteGetLocale` to it). Only on a
 * private route of a handle created with `presentation: { account: true }`; anywhere else, or for a value outside the
 * configured locales and zones, nothing changes. Returns the presentation in force.
 */
export function adoptAccountPresentation(event: Pick<BffEvent, 'locals'>, preferred: { locale?: string | null; timeZone?: string | null }): ResolvedPresentation | undefined {
  const locals = event.locals as HandleLocals;
  return locals.adoptPresentation ? locals.adoptPresentation(preferred) : locals.presentation;
}

/** The options of `createHandle` that the steps read. */
export interface RequestStepsOptions<E extends BffEvent = BffEvent> {
  config: BffConfig<E>;
  /**
   * The indexing policy from `@tasselli/sveltekit-seo/policy`. Defaults to every route private. A request
   * is public when its URL matches a public pattern and SvelteKit serves it with that route (`event.route.id`). A public
   * route is rendered from its URL alone: its locale is the URL prefix (the base locale when there is none), its zone the
   * configured default, and neither cookie nor `Accept-Language` is read or added to `Vary`. In a localized table the
   * handle also answers the redirects of `publicRedirect`: 307 for an unprefixed public path, 308 for a previous slug.
   */
  routes?: RouteTable;
  /**
   * `Cache-Control` for a successful public response that sets none, which means a dynamic page (prerendered pages are
   * served by the adapter before the handle). Default `private, max-age=60`: a shared cache must not reuse the CSP nonce
   * of a dynamic page. A response that sets a cookie, and every 4xx and 5xx, stays `private, no-store`.
   *
   * Warning: the handle keeps cookies out of the presentation and `pageMarkup` only. The product's loads and `+server`
   * endpoints on public routes still receive the full event; with a shared-cacheable value here, such code must never
   * read cookies, the session or other per-visitor input, or a shared cache serves one visitor's answer to everyone.
   */
  publicCacheControl?: string;
  trace?: { trust?: TraceTrust };
  presentation?: {
    /** The cookie the browser writes its zone into. Defaults to `tz`. */
    timeZoneCookie?: string;
    /** Without Paraglide, the cookie that holds the UI locale. Defaults to Paraglide's `PARAGLIDE_LOCALE`. */
    localeCookie?: string;
    /**
     * Where locale and zone come from, in order. Defaults to the UI locale (Paraglide's, else the locale cookie) and
     * the zone cookie. A saved preference read before the handle runs can go first.
     */
    sources?: (event: E, context: { uiLocale: string | undefined; settings: Readonly<BffSettings> }) => PresentationSource[];
    /**
     * Lets the signed-in person's saved locale and zone, found while the page loads, decide the same render
     * (`adoptAccountPresentation`; the session's state read adopts `preferredLocale` by itself). Private routes only.
     */
    account?: boolean;
  };
  /**
   * The HTML answered for a page the handle itself fails: 503 for an invalid configuration, 500 when the presentation
   * or the Paraglide middleware fails. Defaults to the status and the trace id.
   */
  errorPage?: (status: number, traceId: string) => string;
  /**
   * Where the host compared with the public origin comes from: the `Host` header (default), or the request URL. On
   * Node the URL may be built from the adapter's ORIGIN setting, so only the header proves what the browser sent; on
   * Cloudflare Workers the URL carries the Host the edge received.
   */
  hostCheck?: 'header' | 'url';
  /**
   * Paths that take a write from another origin, such as the callback of a provider that answers by form post. When set,
   * every other path answers 403 `Bff.CsrfRejected` to a method other than GET, HEAD and OPTIONS whose `Origin` is not
   * the public origin, `null` included; `[]` lists none. A request without an `Origin` and the app's own `event.fetch`
   * pass. Each entry is the exact path of the request, with the base path if there is one. The one pattern is the route of
   * `oidcOwnCallback`, `/auth/external/return/[address]` after the base path: it stands for every own return address, 64
   * lowercase hexadecimal characters in place of `[address]`. It only refuses more: SvelteKit's `csrf.trustedOrigins`
   * still has to name the provider. Unset, the handle checks no write.
   */
  crossOriginWrites?: readonly string[];
  /** Headers added to or (with null) removed from `securityHeaders`. An answer of `fileResponse` keeps its own. */
  securityHeaders?: Readonly<Record<string, string | null>>;
}

/** One request between the steps. */
export interface RequestState<E extends BffEvent = BffEvent> {
  readonly event: E;
  readonly settings: Readonly<BffSettings>;
  readonly policy: RoutePolicy;
  /**
   * Set when `resolvePresentation` starts. An answer finished without it was chosen from the visitor's cookie or language
   * (a locale redirect of the middleware): it is never stored and varies on both.
   */
  rendered: boolean;
  /** What `resolvePresentation` found. The account may change it while the route runs: `presentationInForce`. */
  presentation?: ResolvedPresentation;
}

/**
 * What the server under the steps leaves to them. SvelteKit refuses the forms of other sites before its hooks run, so its
 * adapter passes nothing; a server without that check passes this.
 */
export interface ServerChecks<E extends BffEvent = BffEvent> {
  /**
   * The origins, besides the public one, that may post a form to the route of this event. With it, a POST, PUT, PATCH or
   * DELETE with the content type of a form, or with none, answers 403 `Bff.CsrfRejected` for any other `Origin`, `null` and
   * a missing one included. On a route with such origins so does one of any other type.
   */
  formOrigins(event: E): readonly string[];
}

export interface RequestSteps<E extends BffEvent = BffEvent> {
  /**
   * Trace, configuration (503), host (421), origin of a write (403) and locale redirect, in this order. Answers the
   * finished response of the one that ends the request, else the state.
   */
  openRequest(event: E): Promise<Response | RequestState<E>>;
  /**
   * Sets the presentation of the request from the locale of the host's middleware, or from `storedLocale` without one.
   * Answers the finished 500 when it fails, else undefined: the route runs next.
   */
  resolvePresentation(state: RequestState<E>, uiLocale: string | undefined): Promise<Response> | undefined;
  /** The policy of the route on its response, with the presentation in force. Called once, when the route has answered. */
  finishResponse(state: RequestState<E>, response: Response): Promise<Response>;
  /** The locale the browser stored; undefined on a public route, whose cookies are not read. */
  storedLocale(state: RequestState<E>): string | undefined;
  /** The finished 500 for a locale middleware that failed before `resolvePresentation`. */
  localeFailed(state: RequestState<E>, failure: unknown): Promise<Response>;
  /** The finished 500 for a step that threw, for a server without an error answer of its own. */
  requestFailed(event: E, failure: unknown): Promise<Response>;
}

/** The presentation of the response: the account's once adopted, else the one `resolvePresentation` found. */
export function presentationInForce(state: RequestState): ResolvedPresentation | undefined {
  return state.presentation && ((state.event.locals as HandleLocals).presentation ?? state.presentation);
}

/**
 * The request for the host's locale middleware. On a public route it sees the URL only, so it cannot pick or redirect by
 * cookie or language. The copy takes over the body: it is made only for a middleware.
 */
export function localeRequest(state: RequestState): Request {
  return state.policy.visibility === 'public' ? withoutVisitorHeaders(state.event.request) : state.event.request;
}

/** The event for the route, with the request the locale middleware handed on. */
export function routeEvent<E extends BffEvent>(state: Pick<RequestState<E>, 'event'>, request: Request): E {
  const { event } = state;
  return request === event.request ? event : { ...event, request: withSignal(request, event.request.signal) };
}

// Answers the handle produces itself (421, 503, 500) are never indexed, whatever the path: they say nothing about a page.
const refusalPolicy: RoutePolicy = Object.freeze({ visibility: 'private', route: null, id: null, locale: null, alias: false, rest: '' });

// A redirect from a public path to another is not a private page: it carries no robots directive.
const redirectPolicy: RoutePolicy = Object.freeze({ visibility: 'public', route: null, id: null, locale: null, alias: false, rest: '' });

const defaultErrorPage = (status: number, traceId: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>${status}</title></head><body><p>${status}</p><p><code>${traceId}</code></p></body></html>`;

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

// The methods and content types of a form, which a page of another site sends without asking first.
const formMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const formTypes = new Set(['', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']);
const isForm = ({ method, headers }: Request) => formMethods.has(method) && formTypes.has((headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase());

const absolutePath = (path: unknown): path is string => {
  try {
    return typeof path === 'string' && new URL(path, 'https://app.invalid').href === `https://app.invalid${path}` && !/[?#]/.test(path);
  } catch {
    return false;
  }
};

/** A copy of the request without the headers that differ per visitor and choose a locale. */
function withoutVisitorHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete('cookie');
  headers.delete('accept-language');
  return new Request(request, { headers });
}

function addVary(headers: Headers, fields: readonly string[]): void {
  const vary = new Set((headers.get('Vary') ?? '').split(',').map((field) => field.trim()).filter(Boolean));
  for (const field of fields) vary.add(field);
  headers.set('Vary', [...vary].join(', '));
}

const sharedCacheable = (cacheControl: string) => !/(?:^|[\s,])(?:private|no-store)(?:$|[\s,=])/i.test(cacheControl);

// The headers a CDN or a proxy reads before Cache-Control: RFC 9213 with its vendor forms, Surrogate-Control, and those of
// nginx, Akamai and LiteSpeed.
const targetedCache = /^(?:(?:[\w-]+-)?cdn-cache-control|surrogate-control|x-accel-expires|edge-control|x-litespeed-cache-control)$/;

/** Stored by nobody: neither the browser nor a shared cache that reads its own header first. */
function neverStored(headers: Headers): void {
  for (const name of [...headers.keys()]) if (name === 'expires' || targetedCache.test(name)) headers.delete(name);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
}

/** The header that lets a shared cache store the answer, as the log names it. */
function sharedBy(headers: Headers): string | undefined {
  const found = [...headers].find(([name, value]) => (name === 'cache-control' || (targetedCache.test(name) && !/^(?:0|off)$/i.test(value))) && sharedCacheable(value));
  return found && (found[0] === 'cache-control' ? found[1] : found.join(': '));
}

function mutable(response: Response): Response {
  try {
    response.headers.set('x-kit-probe', '1');
    response.headers.delete('x-kit-probe');
    return response;
  } catch {
    return new Response(response.body, response);
  }
}

/**
 * The rules of the handle as three steps, which a runner calls around its route: `openRequest`, `resolvePresentation`
 * and `finishResponse`. What a step finds is in the state of the request, never here.
 */
export function createRequestSteps<E extends BffEvent = BffEvent>(options: RequestStepsOptions<E>, server?: ServerChecks<E>): RequestSteps<E> {
  const routes = options.routes ?? defineRoutes();
  const security = Object.entries({ ...securityHeaders, ...options.securityHeaders });
  const timeZoneCookie = options.presentation?.timeZoneCookie ?? 'tz';
  const localeCookie = options.presentation?.localeCookie ?? 'PARAGLIDE_LOCALE';
  const errorPage = options.errorPage ?? defaultErrorPage;
  const publicCache = options.publicCacheControl ?? 'private, max-age=60';
  const crossOriginWrites = options.crossOriginWrites;
  if (crossOriginWrites !== undefined && !(Array.isArray(crossOriginWrites) && crossOriginWrites.every(absolutePath))) {
    throw new TypeError('crossOriginWrites must list exact paths, such as "/auth/oidc/callback/apple", or the route "/auth/external/return/[address]".');
  }
  const crossOriginPaths = crossOriginWrites && new Set(crossOriginWrites.filter((path) => !path.endsWith(ownCallbackRoute)));
  const ownCallbackBases = (crossOriginWrites ?? []).filter((path) => path.endsWith(ownCallbackRoute)).map((path) => path.slice(0, -ownCallbackRoute.length));
  const takesCrossOrigin = (path: string) => crossOriginPaths?.has(path) || ownCallbackBases.some((base) => path.startsWith(base) && ownCallback.test(path.slice(base.length)));
  const isApi = (pathname: string) => pathname === routes.apiBase || pathname.startsWith(`${routes.apiBase}/`);
  /** `visitorDependent`: an answer chosen from the visitor's cookie or language, never stored and keyed on both. */
  async function finish(event: E, policy: RoutePolicy, source: Response, presentation?: ResolvedPresentation, visitorDependent = false): Promise<Response> {
    let response = mutable(source);
    const traceId = visibleTraceId((event.locals as HandleLocals).trace) ?? 'unknown';
    if (response.status >= 400 && isApi(event.url.pathname) && /^application\/json\b/.test(response.headers.get('content-type') ?? '')) {
      try {
        const body: unknown = await response.clone().json();
        if (body && typeof body === 'object' && !Array.isArray(body) && !('traceId' in body)) {
          const headers = new Headers(response.headers);
          headers.delete('content-length');
          response = new Response(JSON.stringify({ ...body, traceId }), { status: response.status, statusText: response.statusText, headers });
        }
      } catch {
        // Not JSON after all: sent as is.
      }
    }
    const headers = response.headers;
    headers.set('X-Trace-Id', traceId);
    // A page that carries a secret in its address asks for no referrer at all (`linkPageHeaders`), and keeps it.
    const unreferred = headers.get('Referrer-Policy') === 'no-referrer';
    // A file (`fileResponse`) keeps its own policy, or the app's would let what somebody uploaded run on this origin.
    const file = isFileAnswer(headers);
    for (const [name, value] of security) {
      if (file && fileHeaderNames.has(name.toLowerCase())) continue;
      if (value === null) headers.delete(name);
      else if (unreferred && name.toLowerCase() === 'referrer-policy') continue;
      else headers.set(name, value);
    }
    for (const [name, value] of Object.entries(robotsHeaders(policy))) headers.set(name, value);
    // Private routes are never stored. A public response keeps a Cache-Control it sets itself; without one it gets the
    // short private cache, unless it is an error or sets a cookie, which is never shared.
    const cookie = headers.has('Set-Cookie');
    if (policy.visibility === 'public' && cookie) {
      console.error(`[trace ${traceId}] A public route set a cookie: ${event.url.pathname}`);
      headers.append('Vary', 'Cookie');
    }
    if (file || policy.visibility === 'private' || cookie || response.status >= 400 || visitorDependent) {
      neverStored(headers);
    } else if (!headers.has('Cache-Control')) {
      headers.set('Cache-Control', publicCache);
    }
    // A CSP nonce is per response: a shared cache that stores the page hands every visitor the same nonce.
    const csp = `${headers.get('Content-Security-Policy') ?? ''} ${headers.get('Content-Security-Policy-Report-Only') ?? ''}`;
    const shared = policy.visibility === 'public' && csp.includes("'nonce-") ? sharedBy(headers) : undefined;
    if (shared !== undefined) {
      console.error(`[trace ${traceId}] A public response with a CSP nonce was shared-cacheable (${shared}); sent as private, no-store: ${event.url.pathname}`);
      neverStored(headers);
    }
    if (presentation) {
      headers.set('Content-Language', presentation.locale);
      headers.set('x-resolved-locale', presentation.locale);
      headers.set('x-resolved-timezone', presentation.timeZone);
    }
    // A public page depends on its URL alone, so a shared cache needs no Cookie or Accept-Language key for it.
    if ((presentation && policy.visibility === 'private') || visitorDependent) addVary(headers, ['Cookie', 'Accept-Language']);
    if (file && event.request.method === 'HEAD') {
      // The adapter of Node would read the whole file from the backend to drop it.
      void response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.status, statusText: response.statusText, headers });
    }
    return response;
  }

  async function openRequest(event: E): Promise<Response | RequestState<E>> {
    const locals = event.locals as HandleLocals;
    locals.trace = await traceFromRequest(event.request.headers, { trust: options.trace?.trust });
    const policy = routePolicy(routes, event);

    let settings: Readonly<BffSettings>;
    try {
      settings = options.config(event);
    } catch (failure) {
      if (!isConfigurationError(failure)) throw failure;
      const traceId = visibleTraceId(locals.trace) ?? 'unknown';
      console.error(`[trace ${traceId}] Invalid configuration: ${failure.issues.join('; ')}`);
      const answer = isApi(event.url.pathname)
        ? answerError(new AppError(failure.code, failure.status), event)
        : new Response(errorPage(503, traceId), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return finish(event, refusalPolicy, answer);
    }

    // Sub-requests (event.fetch from a load) are built by SvelteKit itself and carry no Host header.
    const host = options.hostCheck === 'url' ? new URL(event.request.url).host : event.request.headers.get('host');
    if (!event.isSubRequest && host !== new URL(settings.publicOrigin).host) {
      return finish(event, refusalPolicy, new Response(null, { status: 421 }));
    }

    if (server && !event.isSubRequest && formMethods.has(event.request.method)) {
      const origin = event.request.headers.get('origin');
      const others = server.formOrigins(event);
      if ((others.length || isForm(event.request)) && (origin === null || (origin !== settings.publicOrigin && !others.includes(origin)))) {
        return finish(event, refusalPolicy, answerError(new AppError('Bff.CsrfRejected', 403), event));
      }
    }

    if (crossOriginPaths && !event.isSubRequest && !safeMethods.has(event.request.method)) {
      const origin = event.request.headers.get('origin');
      // The path of the request itself: for a remote function SvelteKit takes `event.url` from a header of the client.
      if (origin !== null && origin !== settings.publicOrigin && !takesCrossOrigin(new URL(event.request.url).pathname)) {
        return finish(event, refusalPolicy, answerError(new AppError('Bff.CsrfRejected', 403), event));
      }
    }

    if (routes.locales && (policy.visibility === 'private' || policy.alias)) {
      const redirected = publicRedirect(routes, {
        url: event.url,
        route: event.route,
        cookie: policy.alias ? undefined : event.cookies.get(localeCookie),
        acceptLanguage: event.request.headers.get('accept-language'),
      });
      if (redirected) return finish(event, redirectPolicy, redirected);
    }

    return { event, settings, policy, rendered: false };
  }

  function failed(event: E, what: string, failure: unknown): Promise<Response> {
    const traceId = visibleTraceId((event.locals as HandleLocals).trace) ?? 'unknown';
    console.error(`[trace ${traceId}] ${what} failed`, failure);
    const answer = isApi(event.url.pathname)
      ? answerError(failure, event)
      : new Response(errorPage(500, traceId), { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
    return finish(event, refusalPolicy, answer);
  }

  function resolvePresentation(state: RequestState<E>, uiLocale: string | undefined): Promise<Response> | undefined {
    const { event, settings, policy } = state;
    const locals = event.locals as HandleLocals;
    const isPublic = policy.visibility === 'public';
    state.rendered = true;
    let presentation: ResolvedPresentation;
    try {
      // A public page reads no cookie: its locale is the URL's and its zone the configured one.
      const sources = isPublic
        ? [{ source: 'ui', locale: policy.locale ?? undefined }]
        : (options.presentation?.sources?.(event, { uiLocale, settings }) ?? [
            { source: 'ui', locale: uiLocale },
            { source: 'browser', timeZone: event.cookies.get(timeZoneCookie) },
          ]);
      presentation = presentationFor(settings.presentation, sources);
    } catch (failure) {
      return failed(event, 'Presentation', failure);
    }
    state.presentation = presentation;
    locals.presentation = presentation;
    if (options.presentation?.account && !isPublic) {
      // Request-scoped: a parallel render has its own locals, so one person's language never reaches another page.
      const first = presentation;
      locals.adoptPresentation = (preferred) => {
        const adopted = presentationFor(settings.presentation, [
          { source: 'account', locale: preferred.locale ?? undefined, timeZone: preferred.timeZone ?? undefined },
          { source: first.origin.locale, locale: first.locale },
          { source: first.origin.timeZone, timeZone: first.timeZone },
        ]);
        locals.presentation = adopted;
        return adopted;
      };
    }
    return undefined;
  }

  function finishResponse(state: RequestState<E>, response: Response): Promise<Response> {
    if (state.rendered) delete (state.event.locals as HandleLocals).adoptPresentation;
    return finish(state.event, state.policy, response, presentationInForce(state), !state.rendered);
  }

  return {
    openRequest,
    resolvePresentation,
    finishResponse,
    storedLocale: ({ event, policy }) => (policy.visibility === 'public' ? undefined : event.cookies.get(localeCookie)),
    localeFailed: ({ event }, failure) => failed(event, 'Locale middleware', failure),
    requestFailed: (event, failure) => failed(event, 'Request', failure),
  };
}
