import type { RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { presentationFor, type PresentationSource, type ResolvedPresentation } from '@tasselli/sveltekit-presentation/presentation';
import { defineRoutes, publicRedirect, robotsHeaders, robotsMeta, routePolicy, type RoutePolicy, type RouteTable, type Visibility } from '@tasselli/sveltekit-seo/policy';
import { AppError } from './internal/app-error.ts';
import { answerError } from './internal/error-response.ts';
import { fileHeaderNames, isFileAnswer } from './internal/file-headers.ts';
import { ownCallback, ownCallbackRoute } from './internal/own-callback.ts';
import { pageFiller, placeholderNames } from './internal/page-placeholders.ts';
import { BffConfigurationError, type BffSettings } from './internal/settings.ts';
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
export function adoptAccountPresentation(event: Pick<RequestEvent, 'locals'>, preferred: { locale?: string | null; timeZone?: string | null }): ResolvedPresentation | undefined {
  const locals = event.locals as HandleLocals;
  return locals.adoptPresentation ? locals.adoptPresentation(preferred) : locals.presentation;
}

/** The host's Paraglide server middleware, passed in so the host keeps one runtime. */
export type ParaglideMiddleware = (
  request: Request,
  resolve: (args: { request: Request; locale: string }) => Promise<Response>,
) => Promise<Response>;

export interface PageMarkup {
  /** Attributes added to `<html>` through `%kit.attributes%`, for example theme data attributes. */
  attributes?: string;
  /** Markup added through `%kit.head%`. */
  head?: string;
}

export interface HandleOptions {
  config: BffConfig;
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
  /**
   * The host's Paraglide middleware. On a public route it is called with a copy of the request without `Cookie` and
   * `Accept-Language`, so its locale comes from the URL; list `url` first in the Paraglide strategy. An answer the
   * middleware gives itself (a locale redirect) is `private, no-store` and varies on `Cookie` and `Accept-Language`.
   */
  paraglide?: { middleware: ParaglideMiddleware };
  presentation?: {
    /** The cookie the browser writes its zone into. Defaults to `tz`. */
    timeZoneCookie?: string;
    /** Without Paraglide, the cookie that holds the UI locale. Defaults to Paraglide's `PARAGLIDE_LOCALE`. */
    localeCookie?: string;
    /**
     * Where locale and zone come from, in order. Defaults to the UI locale (Paraglide's, else the locale cookie) and
     * the zone cookie. A saved preference read before the handle runs can go first.
     */
    sources?: (event: RequestEvent, context: { uiLocale: string | undefined; settings: Readonly<BffSettings> }) => PresentationSource[];
    /**
     * Lets the signed-in person's saved locale and zone, found while the page loads, decide the same render
     * (`adoptAccountPresentation`; the session's state read adopts `preferredLocale` by itself). Private routes only.
     */
    account?: boolean;
  };
  /**
   * Product markup for the page, for example theme attributes. Called once per rendered page. On a public route the
   * event is a view of the URL alone: `url`, `params`, `route` and `locals.presentation`; `cookies` is empty, `request`
   * carries no header, there is no `platform`, and `getClientAddress`, `fetch` and `setHeaders` throw. A public page is
   * the same for every visitor, so its markup cannot come from the visitor.
   */
  pageMarkup?: (event: RequestEvent, context: { visibility: Visibility }) => PageMarkup | undefined;
  /**
   * The page placeholders that `app.html` leaves out on purpose, for example `['lang']` when the app sets `lang` itself:
   * no `[page]` warning names them. One that is there after all is filled as usual.
   */
  omittedPlaceholders?: readonly ('lang' | 'timezone' | 'robots' | 'attributes' | 'head')[];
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

// Answers the handle produces itself (421, 503, 500) are never indexed, whatever the path: they say nothing about a page.
const refusalPolicy: RoutePolicy = Object.freeze({ visibility: 'private', route: null, id: null, locale: null, alias: false, rest: '' });

// A redirect from a public path to another is not a private page: it carries no robots directive.
const redirectPolicy: RoutePolicy = Object.freeze({ visibility: 'public', route: null, id: null, locale: null, alias: false, rest: '' });

const defaultErrorPage = (status: number, traceId: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>${status}</title></head><body><p>${status}</p><p><code>${traceId}</code></p></body></html>`;

/** The event `pageMarkup` gets on a public route: the URL and the presentation, nothing from the visitor. */
function publicView(event: RequestEvent, presentation: ResolvedPresentation): RequestEvent {
  const refuse = (what: string) => () => {
    throw new Error(`pageMarkup cannot use ${what} on a public route: a public page renders from its URL alone.`);
  };
  const cookies = { get: () => undefined, getAll: () => [], set: refuse('event.cookies.set'), delete: refuse('event.cookies.delete'), serialize: refuse('event.cookies.serialize') };
  return Object.freeze({
    url: new URL(event.url),
    params: Object.freeze({ ...event.params }),
    route: Object.freeze({ id: event.route.id }),
    request: new Request(event.url, { method: event.request.method === 'HEAD' ? 'HEAD' : 'GET' }),
    cookies: Object.freeze(cookies),
    locals: Object.freeze({ presentation }),
    platform: undefined,
    getClientAddress: refuse('event.getClientAddress'),
    fetch: refuse('event.fetch'),
    setHeaders: refuse('event.setHeaders'),
    isDataRequest: event.isDataRequest,
    isSubRequest: event.isSubRequest,
    isRemoteRequest: event.isRemoteRequest,
  }) as unknown as RequestEvent;
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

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

/**
 * The request the locale middleware hands the route, with the signal of the original: a copy follows it through a weak
 * reference only, so after a garbage collection it no longer aborts when the client disconnects.
 */
function withSignal(request: Request, signal: AbortSignal): Request {
  if (request.signal !== signal) Object.defineProperty(request, 'signal', { value: signal, configurable: true });
  return request;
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
 * The server handle: trace, configuration check (503 `Bff.InvalidConfiguration`), host check (421), the origin of a write
 * (403 `Bff.CsrfRejected`, with `crossOriginWrites`), presentation,
 * robots policy, security headers and the trace id on every response. Compose product hooks after it with
 * `sequence(handle, productHandle)`.
 */
export function createHandle(options: HandleOptions): Handle {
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
  const omitted: unknown = options.omittedPlaceholders ?? [];
  if (!Array.isArray(omitted) || !omitted.every((name) => placeholderNames.includes(name))) {
    throw new TypeError(`omittedPlaceholders must list names among ${placeholderNames.join(', ')}.`);
  }
  // The template is the same for every page: each placeholder it lacks is named once.
  const lacking = new Set<string>(omitted);
  const warnMissing = (names: readonly string[]) => {
    const told = names.filter((name) => !lacking.has(name));
    if (!told.length) return;
    for (const name of told) lacking.add(name);
    console.warn(`[page] app.html lacks ${told.map((name) => `%kit.${name}% ${name === 'robots' || name === 'head' ? 'in <head>' : 'on <html>'}`).join(', ')}: pages are sent without it. Add it to src/app.html.`);
  };

  /** `visitorDependent`: an answer chosen from the visitor's cookie or language, never stored and keyed on both. */
  async function finish(event: RequestEvent, policy: RoutePolicy, source: Response, presentation?: ResolvedPresentation, visitorDependent = false): Promise<Response> {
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

  return async ({ event, resolve }) => {
    const locals = event.locals as HandleLocals;
    locals.trace = await traceFromRequest(event.request.headers, { trust: options.trace?.trust });
    const policy = routePolicy(routes, event);

    let settings: Readonly<BffSettings>;
    try {
      settings = options.config(event);
    } catch (failure) {
      if (!(failure instanceof BffConfigurationError)) throw failure;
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

    const isPublic = policy.visibility === 'public';
    let rendered = false;
    const render = async (request: Request, uiLocale: string | undefined) => {
      rendered = true;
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
        const traceId = visibleTraceId(locals.trace) ?? 'unknown';
        console.error(`[trace ${traceId}] Presentation failed`, failure);
        const answer = isApi(event.url.pathname)
          ? answerError(failure, event)
          : new Response(errorPage(500, traceId), { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return finish(event, refusalPolicy, answer);
      }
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
      let markup: PageMarkup | undefined;
      const current = () => locals.presentation ?? presentation;
      const fill = pageFiller(
        () => ({
          lang: current().locale,
          timezone: current().timeZone,
          robots: robotsMeta(policy),
          attributes: markup?.attributes ?? '',
          head: markup?.head ?? '',
        }),
        warnMissing,
      );
      const response = await resolve(request === event.request ? event : { ...event, request: withSignal(request, event.request.signal) }, {
        transformPageChunk: ({ html, done }) => {
          markup ??= options.pageMarkup?.(isPublic ? publicView(event, presentation) : event, { visibility: policy.visibility }) ?? {};
          return fill(html, done);
        },
      });
      delete locals.adoptPresentation;
      return finish(event, policy, response, current());
    };

    if (options.paraglide) {
      let response: Response;
      try {
        // On a public route the middleware sees the URL only, so it cannot pick or redirect by cookie or language.
        response = await options.paraglide.middleware(isPublic ? withoutVisitorHeaders(event.request) : event.request, ({ request, locale }) => render(request, locale));
      } catch (failure) {
        if (rendered) throw failure;
        const traceId = visibleTraceId(locals.trace) ?? 'unknown';
        console.error(`[trace ${traceId}] Locale middleware failed`, failure);
        const answer = isApi(event.url.pathname)
          ? answerError(failure, event)
          : new Response(errorPage(500, traceId), { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return finish(event, refusalPolicy, answer);
      }
      // The middleware answers some requests itself (a locale redirect); they get the same headers, and since the answer
      // may come from the visitor's cookie or language, they are never stored and vary on both.
      return rendered ? response : finish(event, policy, response, undefined, true);
    }
    return render(event.request, isPublic ? undefined : event.cookies.get(localeCookie));
  };
}

export interface HandleErrorOptions {
  /** Extra fields for the product's `App.Error`. */
  extend?: (input: Parameters<HandleServerError>[0], traceId: string) => Record<string, unknown>;
}

/**
 * The server error hook. Every error carries the request's trace id as `traceId` (declare `traceId?: string` in
 * `App.Error`); other fields, such as an `id` the product passes to `error()`, are kept.
 * Unexpected errors are logged with it and their message is replaced by it, so no internal detail reaches the page.
 */
export function createHandleError(options: HandleErrorOptions = {}): HandleServerError {
  return (input) => {
    const { event } = input;
    const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
    const known = input.kind === 'app' || input.kind === 'framework' || input.kind === 'validation';
    if (!known) console.error(`[trace ${traceId}] ${event.request.method} ${event.url.pathname}`, input.error);
    const message = known ? (input.error as { message?: string }).message ?? traceId : traceId;
    const own = known && input.error && typeof input.error === 'object' ? (input.error as Record<string, unknown>) : {};
    return { ...own, ...options.extend?.(input, traceId), message, traceId } as ReturnType<HandleServerError> & {};
  };
}
