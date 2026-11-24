import type { RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { presentationFor, type PresentationSource, type ResolvedPresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';
import { defineRoutes, publicRedirect, robotsHeaders, robotsMeta, routePolicy, type RoutePolicy, type RouteTable } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { AppError } from './internal/app-error.ts';
import { BffConfigurationError, type BffConfig, type BffSettings } from './internal/settings.ts';
import { traceFromRequest, visibleTraceId, type TraceLocals, type TraceTrust } from './trace.ts';
import { errorResponse } from './transport.ts';

/** Headers set on every response the handle produces. */
export const securityHeaders: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

/** Locals the handle writes. Hosts add this to `App.Locals`. */
export interface HandleLocals extends TraceLocals {
  presentation?: ResolvedPresentation;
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
   * The indexing policy from `@fabricatorsltd/tasselli-sveltekit-seo/policy`. Defaults to every route private. A public
   * route is rendered from its URL alone: its locale is the URL prefix (the base locale when there is none), its zone the
   * configured default, and neither cookie nor `Accept-Language` is read or added to `Vary`. In a localized table the
   * handle also answers the 308s of `publicRedirect`: an unprefixed public path and a previous slug.
   */
  routes?: RouteTable;
  /**
   * `Cache-Control` for a successful public response that sets none, which means a dynamic page (prerendered pages are
   * served by the adapter before the handle). Default `private, max-age=60`: a shared cache must not reuse the CSP nonce
   * of a dynamic page. A response that sets a cookie, and every 4xx and 5xx, stays `private, no-store`.
   */
  publicCacheControl?: string;
  trace?: { trust?: TraceTrust };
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
  };
  /** Product markup for the page, for example theme attributes. Called once per rendered page. */
  pageMarkup?: (event: RequestEvent) => PageMarkup | undefined;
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
  /** Headers added to or (with null) removed from `securityHeaders`. */
  securityHeaders?: Readonly<Record<string, string | null>>;
}

// Answers the handle produces itself (421, 503, 500) are never indexed, whatever the path: they say nothing about a page.
const refusalPolicy: RoutePolicy = Object.freeze({ visibility: 'private', route: null, id: null, locale: null, alias: false, rest: '' });

// A redirect from a public path to another is not a private page: it carries no robots directive.
const redirectPolicy: RoutePolicy = Object.freeze({ visibility: 'public', route: null, id: null, locale: null, alias: false, rest: '' });

const defaultErrorPage = (status: number, traceId: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>${status}</title></head><body><p>${status}</p><p><code>${traceId}</code></p></body></html>`;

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
 * The server handle: trace, configuration check (503 `Bff.InvalidConfiguration`), host check (421), presentation,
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
  const isApi = (pathname: string) => pathname === routes.apiBase || pathname.startsWith(`${routes.apiBase}/`);

  async function finish(event: RequestEvent, policy: RoutePolicy, source: Response, presentation?: ResolvedPresentation): Promise<Response> {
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
    for (const [name, value] of security) {
      if (value === null) headers.delete(name);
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
    if (policy.visibility === 'private' || cookie || response.status >= 400) {
      headers.set('Cache-Control', 'private, no-store');
      headers.set('Pragma', 'no-cache');
    } else if (!headers.has('Cache-Control')) {
      headers.set('Cache-Control', publicCache);
    }
    if (presentation) {
      headers.set('Content-Language', presentation.locale);
      headers.set('x-resolved-locale', presentation.locale);
      headers.set('x-resolved-timezone', presentation.timeZone);
    }
    // A public page depends on its URL alone, so a shared cache needs no Cookie or Accept-Language key for it.
    if (presentation && policy.visibility === 'private') {
      const vary = new Set((headers.get('Vary') ?? '').split(',').map((field) => field.trim()).filter(Boolean));
      for (const field of ['Cookie', 'Accept-Language']) vary.add(field);
      headers.set('Vary', [...vary].join(', '));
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
        ? errorResponse(new AppError(failure.code, failure.status), event)
        : new Response(errorPage(503, traceId), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return finish(event, refusalPolicy, answer);
    }

    // Sub-requests (event.fetch from a load) are built by SvelteKit itself and carry no Host header.
    const host = options.hostCheck === 'url' ? new URL(event.request.url).host : event.request.headers.get('host');
    if (!event.isSubRequest && host !== new URL(settings.publicOrigin).host) {
      return finish(event, refusalPolicy, new Response(null, { status: 421 }));
    }

    if (routes.locales && (policy.visibility === 'private' || policy.alias)) {
      const redirected = publicRedirect(routes, {
        url: event.url,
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
          ? errorResponse(failure, event)
          : new Response(errorPage(500, traceId), { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return finish(event, refusalPolicy, answer);
      }
      locals.presentation = presentation;
      let markup: PageMarkup | undefined;
      const response = await resolve(request === event.request ? event : { ...event, request }, {
        transformPageChunk: ({ html }) => {
          markup ??= options.pageMarkup?.(event) ?? {};
          return html
            .replace('%kit.lang%', () => presentation.locale)
            .replace('%kit.timezone%', () => presentation.timeZone)
            .replace('%kit.robots%', () => robotsMeta(policy))
            .replace('%kit.attributes%', () => markup?.attributes ?? '')
            .replace('%kit.head%', () => markup?.head ?? '');
        },
      });
      return finish(event, policy, response, presentation);
    };

    if (options.paraglide) {
      let response: Response;
      try {
        response = await options.paraglide.middleware(event.request, ({ request, locale }) => render(request, locale));
      } catch (failure) {
        if (rendered) throw failure;
        const traceId = visibleTraceId(locals.trace) ?? 'unknown';
        console.error(`[trace ${traceId}] Locale middleware failed`, failure);
        const answer = isApi(event.url.pathname)
          ? errorResponse(failure, event)
          : new Response(errorPage(500, traceId), { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return finish(event, refusalPolicy, answer);
      }
      // The middleware answers some requests itself (a locale redirect); they get the same headers.
      return rendered ? response : finish(event, policy, response);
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
