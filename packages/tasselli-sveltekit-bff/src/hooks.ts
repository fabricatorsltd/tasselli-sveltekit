import type { RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import type { ResolvedPresentation } from '@tasselli/sveltekit-presentation/presentation';
import { robotsMeta, type Visibility } from '@tasselli/sveltekit-seo/policy';
import * as core from '@tasselli/bff/hooks';
import { pageFiller, placeholderNames } from './internal/page-placeholders.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';

// The SvelteKit handle: it runs the steps of the core around `resolve` and fills the page. The steps are not exported here.
export { securityHeaders, type HandleLocals } from '@tasselli/bff/hooks';

/**
 * Adopts the signed-in person's saved locale (and zone) for the response being rendered, from a load or the session's
 * state read, before the page renders: `<html lang>`, `%kit.timezone%`, `Content-Language` and `x-resolved-locale`
 * follow it, as do messages that read `locals.presentation` (wire Paraglide's `overwriteGetLocale` to it). Only on a
 * private route of a handle created with `presentation: { account: true }`; anywhere else, or for a value outside the
 * configured locales and zones, nothing changes. Returns the presentation in force.
 */
export const adoptAccountPresentation: (event: Pick<RequestEvent, 'locals'>, preferred: { locale?: string | null; timeZone?: string | null }) => ResolvedPresentation | undefined = core.adoptAccountPresentation;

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

export interface HandleOptions extends core.RequestStepsOptions<RequestEvent> {
  /**
   * The host's Paraglide middleware. On a public route it is called with a copy of the request without `Cookie` and
   * `Accept-Language`, so its locale comes from the URL; list `url` first in the Paraglide strategy. An answer the
   * middleware gives itself (a locale redirect) is `private, no-store` and varies on `Cookie` and `Accept-Language`.
   */
  paraglide?: { middleware: ParaglideMiddleware };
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
}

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

/**
 * The server handle: trace, configuration check (503 `Bff.InvalidConfiguration`), host check (421), the origin of a write
 * (403 `Bff.CsrfRejected`, with `crossOriginWrites`), presentation,
 * robots policy, security headers and the trace id on every response. Compose product hooks after it with
 * `sequence(handle, productHandle)`.
 */
export function createHandle(options: HandleOptions): Handle {
  const steps = core.createRequestSteps<RequestEvent>(options);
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

  return async ({ event, resolve }) => {
    const state = await steps.openRequest(event);
    if (state instanceof Response) return state;
    const { policy } = state;
    const isPublic = policy.visibility === 'public';
    const render = async (request: Request, uiLocale: string | undefined) => {
      const refused = steps.resolvePresentation(state, uiLocale);
      if (refused) return refused;
      const presentation = state.presentation!;
      let markup: PageMarkup | undefined;
      const current = () => core.presentationInForce(state)!;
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
      const response = await resolve(core.routeEvent(state, request), {
        transformPageChunk: ({ html, done }) => {
          markup ??= options.pageMarkup?.(isPublic ? publicView(event, presentation) : event, { visibility: policy.visibility }) ?? {};
          return fill(html, done);
        },
      });
      return steps.finishResponse(state, response);
    };

    if (!options.paraglide) return render(event.request, steps.storedLocale(state));
    let response: Response;
    try {
      response = await options.paraglide.middleware(core.localeRequest(state), ({ request, locale }) => render(request, locale));
    } catch (failure) {
      if (state.rendered) throw failure;
      return steps.localeFailed(state, failure);
    }
    // The middleware answers some requests itself (a locale redirect); they get the same headers.
    return state.rendered ? response : steps.finishResponse(state, response);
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
