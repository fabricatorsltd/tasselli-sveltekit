import { PageNotFoundError } from '@tasselli/seo/head';
import { defineRoutes, reroute, type RouteTable } from '@tasselli/seo/policy';
import type { CeremonyTable } from './ceremonies.ts';
import type { BffEvent, BffHandler } from './event.ts';
import { createHoneypot, type HoneypotOptions } from './honeypot.ts';
import { createRequestSteps, routeEvent, type RequestStepsOptions } from './hooks.ts';
import type { Bff } from './index.ts';
import { AppError, isAppError } from './internal/app-error.ts';
import { bffInternals } from './internal/bff-internals.ts';
import { limitBody } from './internal/body-limit.ts';
import { ceremonyMethods } from './internal/ceremony-methods.ts';
import { requestCookies } from './internal/cookies.ts';
import { answerError } from './internal/error-response.ts';
import { bodyError } from './internal/json-body.ts';
import { ownCallbackPath, ownCallbackRoute } from './internal/own-callback.ts';
import { providerOrigins } from './internal/provider-origins.ts';
import { webForwarders, type WebForwarder } from './internal/web-forwarder.ts';
import type { Notifications } from './notifications.ts';
import type { Presence } from './presence.ts';
import type { Search } from './search.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import type { Webhooks } from './webhooks.ts';
import type { Workflows } from './workflows.ts';

// The BFF on standard Request and Response, for an application without a framework on its server, such as one built to
// static files. It runs the steps of `/hooks` around a list of routes, and does what SvelteKit and its adapters do before
// and after them: the origin of a form, the match of the path, the body limit, the cookies and HEAD.

export type WebMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

/** The event of a route: `platform` is what the host passed to the handler. */
export interface WebEvent<Platform = unknown> extends BffEvent {
  readonly platform: Platform;
}

export interface WebRoute<E extends BffEvent = BffEvent> {
  /** A GET route also answers HEAD: it sees that method, and its body is dropped. */
  readonly method: WebMethod;
  /** An absolute path of literal segments and `{name}` segments, such as `/api/orders/{id}`; each name is in `event.params`. */
  readonly path: string;
  readonly handler: BffHandler<E>;
  /** The most bytes of a body the route reads, 512 KiB by default. An upload needs its own `maxBytes` here at least. */
  readonly bodyLimit?: number;
  /** Origins, besides the public one, that may post a form here: `bffRoutes` lists those of a callback's providers. */
  readonly formOrigins?: readonly string[];
}

export interface WebHandlerOptions<Platform = unknown> extends Omit<RequestStepsOptions<WebEvent<Platform>>, 'routes'> {
  /** The routes, in any order: a literal segment goes before a `{name}`. Two for one method and path throw. */
  routes: readonly WebRoute<WebEvent<Platform>>[];
  /**
   * The address of the client, which the backend limits by. The handler reads no header for it: name the socket's address,
   * or the header that a proxy in front of every request overwrites. Undefined when it is not known.
   */
  clientAddress: (request: Request, platform: Platform) => string | undefined;
  /** The base of the API, `/api` by default: every path under it gets an answer, a JSON 404 for an unknown one. */
  apiBase?: string;
  /** The indexing policy, `routes` of `createHandle`. Its `apiBase` must be this one. Defaults to every route private. */
  policy?: RouteTable;
  /** Records hits on decoy paths, which need no route. `answer` is sent before any route; without it the request goes on. */
  honeypot?: Omit<HoneypotOptions<WebEvent<Platform>>, 'config'>;
}

/**
 * Answers the request, or undefined for a path outside `apiBase` without a route: the host serves its files then, with the
 * request as it was. `platform` is what `clientAddress`, the configuration and the routes get.
 */
export type WebHandler<Platform = unknown> = (request: Request, ...platform: undefined extends Platform ? [platform?: Platform] : [platform: Platform]) => Promise<Response | undefined>;

const defaultBodyLimit = 512 * 1024;
const methods = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] satisfies WebMethod[]);
const literalSegment = /^(?!\.{1,2}$)[A-Za-z0-9._~-]+$/;
const parameterSegment = /^\{([A-Za-z_][A-Za-z0-9_]{0,63})\}$/;

interface PathRoutes<E extends BffEvent> {
  /** The path in SvelteKit's syntax, `/api/orders/[id]`: what the indexing policy compares. */
  id: string;
  /** Per segment, the literal text or the name of the parameter. */
  segments: readonly { literal?: string; name?: string }[];
  methods: Map<string, WebRoute<E>>;
}

/** The segments of a path, each decoded once, or undefined for a path no route may match. */
function pathSegments(pathname: string): string[] | undefined {
  if (pathname === '/') return [];
  const segments: string[] = [];
  for (const raw of pathname.slice(1).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (segment === '' || /[/\\]/.test(segment)) return undefined;
    segments.push(segment);
  }
  return segments;
}

function routeTable<E extends BffEvent>(routes: readonly WebRoute<E>[]): PathRoutes<E>[] {
  const paths = new Map<string, PathRoutes<E>>();
  for (const route of routes) {
    const { method, path, handler, bodyLimit, formOrigins } = route ?? {};
    const fail = (what: string): never => {
      throw new TypeError(`Route ${String(method)} ${String(path)}: ${what}.`);
    };
    if (!methods.has(method)) fail('the method must be GET, POST, PUT, PATCH, DELETE or OPTIONS (a GET answers HEAD)');
    if (typeof handler !== 'function') fail('it needs a handler');
    if (bodyLimit !== undefined && (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1)) fail('bodyLimit must be a positive whole number of bytes');
    if (typeof path !== 'string' || !path.startsWith('/')) fail('the path must start with a slash');
    const segments = (path === '/' ? [] : path.slice(1).split('/')).map((segment) => {
      const name = parameterSegment.exec(segment)?.[1];
      if (name === undefined && !literalSegment.test(segment)) fail('each segment must be plain text or a {name}');
      return name === undefined ? { literal: segment } : { name };
    });
    const names = segments.flatMap(({ name }) => name ?? []);
    if (new Set(names).size !== names.length) fail('a parameter is named twice');
    const id = `/${segments.map(({ literal, name }) => literal ?? `[${name}]`).join('/')}`;
    if (formOrigins !== undefined) {
      if (!Array.isArray(formOrigins) || !formOrigins.every((origin) => URL.canParse(origin) && new URL(origin).origin === origin)) fail('formOrigins must list origins such as https://accounts.example');
      if (names.length && !id.endsWith(ownCallbackRoute)) fail('formOrigins needs a path without parameters');
    }
    const shape = segments.map(({ literal }) => literal ?? '{}').join('/');
    const known = paths.get(shape) ?? { id, segments, methods: new Map() };
    if (known.id !== id) fail(`its parameters have other names in ${known.id}`);
    if (known.methods.has(method)) fail('it is listed twice');
    known.methods.set(method, route);
    paths.set(shape, known);
  }
  // At the first segment where two paths differ in kind, the literal one goes first: it is what SvelteKit does.
  // A path that begins as a longer one goes before it, so this is the order of a dictionary, whatever the list.
  return [...paths.values()].sort((a, b) => {
    for (let index = 0; index < Math.min(a.segments.length, b.segments.length); index++) {
      const order = Number(a.segments[index]!.literal === undefined) - Number(b.segments[index]!.literal === undefined);
      if (order) return order;
    }
    return a.segments.length - b.segments.length;
  });
}

/** The headers a route sets for the body it meant to answer, which an error answers in its place. */
const bodyHeaders = ['content-disposition', 'content-encoding', 'content-length', 'content-type', 'etag'];

/** For HEAD the answer without its body, which is given up: a stream would go on for nobody. */
function forMethod(request: Request, response: Response): Response {
  if (request.method !== 'HEAD' || !response.body) return response;
  void response.body.cancel().catch(() => undefined);
  return new Response(null, response);
}

/**
 * Serves the BFF without a framework: `handle(request, platform)` answers a `Response`, or undefined for a path that is
 * the host's. In order: trace, configuration (503), host (421), the origin of a form and of a write (403), locale redirect,
 * honeypot, presentation, route (404, 405), then the security, cache and language headers and the trace id on every answer it gives.
 * An invalid option throws here.
 */
export function createWebHandler<Platform = unknown>(options: WebHandlerOptions<Platform>): WebHandler<Platform> {
  type E = WebEvent<Platform>;
  if (typeof options?.config !== 'function') throw new TypeError('createWebHandler needs config, the config(event) function.');
  if (typeof options.clientAddress !== 'function') throw new TypeError('createWebHandler needs clientAddress, the function that answers the address of the client.');
  if (!Array.isArray(options.routes)) throw new TypeError('createWebHandler needs routes, a list.');
  const { routes, clientAddress, apiBase, policy: given, honeypot, ...stepOptions } = options;
  const policy = given ?? defineRoutes(apiBase === undefined ? {} : { apiBase });
  if (apiBase !== undefined && policy.apiBase !== apiBase) throw new TypeError(`apiBase is "${apiBase}" and the policy has "${policy.apiBase}": give both the same.`);
  const forwarders = routes.map((route) => webForwarders.get(route)).filter((found): found is WebForwarder => found !== undefined);
  const table = routeTable<E>(routes.filter((route) => !webForwarders.has(route)));
  const apiSegments = pathSegments(policy.apiBase)!;
  const originsOf = (paths: PathRoutes<E> | undefined) => [...(paths?.methods.values() ?? [])].flatMap(({ formOrigins }) => formOrigins ?? []);
  const { crossOriginWrites } = stepOptions;
  const steps = createRequestSteps<E>(
    {
      ...stepOptions,
      routes: policy,
      // The callbacks take a write of their providers: the check of the form still says from whom.
      ...(Array.isArray(crossOriginWrites) ? { crossOriginWrites: [...crossOriginWrites, ...table.filter((paths) => originsOf(paths).length).map(({ id }) => id)] } : {}),
    },
    { formOrigins: (event) => originsOf(table.find(({ id }) => id === event.route.id)) },
  );
  // A forwarded request passes the configuration and the host, and no check of an origin.
  const forwardedSteps = createRequestSteps<E>({ ...stepOptions, crossOriginWrites: undefined });
  const hit = honeypot && createHoneypot<E>({ ...honeypot, config: options.config });
  const localized = policy.locales && reroute(policy);

  function match(segments: readonly string[] | undefined): { paths: PathRoutes<E>; params: Record<string, string> } | undefined {
    const paths = segments && table.find((candidate) => candidate.segments.length === segments.length && candidate.segments.every(({ literal }, index) => literal === undefined || literal === segments[index]));
    return paths && { paths, params: Object.fromEntries(paths.segments.flatMap(({ name }, index) => (name === undefined ? [] : [[name, segments[index]!]]))) };
  }

  /** Runs a route on the body it may read. What it throws becomes its answer, without the `set` headers of a body. */
  async function run(event: E, set: Headers, limit: number, action: BffHandler<E>): Promise<Response> {
    let body: ReturnType<typeof limitBody> | undefined;
    try {
      body = limitBody(event.request, limit);
      const response: unknown = await action(body.request === event.request ? event : routeEvent({ event }, body.request));
      if (!(response instanceof Response)) throw new TypeError('The route answered no Response.');
      return response;
    } catch (error) {
      let failure = bodyError(error);
      if (failure instanceof PageNotFoundError) failure = new AppError('Bff.RouteRejected', 404);
      else if (!isAppError(failure) && body?.exceeded()) failure = new AppError('Bff.InputTooLarge', 413);
      if (!isAppError(failure)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] ${event.request.method} ${event.url.pathname}`, failure);
      for (const name of bodyHeaders) set.delete(name);
      return answerError(failure, event);
    }
  }

  function answerRoute(event: E, set: Headers, paths: PathRoutes<E> | undefined): Promise<Response> | Response {
    if (!paths) return answerError(new AppError('Bff.RouteRejected', 404), event);
    const { method } = event.request;
    const route = paths.methods.get(method === 'HEAD' ? 'GET' : method);
    if (route) return run(event, set, route.bodyLimit ?? defaultBodyLimit, route.handler);
    const refused = answerError(new AppError('Bff.MethodNotAllowed', 405), event);
    refused.headers.set('Allow', [...paths.methods.keys(), ...(paths.methods.has('GET') ? ['HEAD'] : [])].join(', '));
    return refused;
  }

  return async (request, ...[given]) => {
    const platform = given as Platform;
    const url = new URL(request.url);
    const segments = pathSegments((localized && localized({ url })) || url.pathname);
    const found = match(segments);
    const { cookies, lines } = requestCookies(request, url);
    const set = new Headers();
    // A plain object, so a copy keeps every member, and with one `cookies` for the request: the BFF keys its state by it.
    const event: E = {
      request,
      url,
      params: found?.params ?? {},
      route: { id: found?.paths.id ?? null },
      cookies,
      locals: {},
      platform,
      isSubRequest: false,
      getClientAddress: () => clientAddress(request, platform) ?? '',
      setHeaders(headers) {
        for (const [name, value] of Object.entries(headers)) {
          if (name.toLowerCase() === 'set-cookie') throw new TypeError('Set a cookie with event.cookies, not with setHeaders.');
          if (set.has(name) && name.toLowerCase() !== 'server-timing') throw new TypeError(`The header "${name}" is already set.`);
          set.append(name, value);
        }
      },
    };
    // Always a new response: one that a route keeps and answers twice must not carry the cookies of another person.
    const written = (answer: Response) => {
      const response = new Response(answer.body, answer);
      for (const [name, value] of set) response.headers.set(name, value);
      for (const line of lines()) response.headers.append('Set-Cookie', line);
      return response;
    };
    try {
      const forwarder = forwarders.find(({ prefix }) => url.pathname.startsWith(prefix));
      if (forwarder) {
        const opened = await forwardedSteps.openRequest(event);
        if (opened instanceof Response) return forMethod(request, opened);
        return forMethod(request, await forwardedSteps.finishResponse(opened, await forwarder.answer(request, url, platform, () => clientAddress(request, platform))));
      }
      const state = await steps.openRequest(event);
      if (state instanceof Response) return forMethod(request, state);
      const entry = hit?.(event);
      if (entry !== undefined && honeypot?.answer) {
        // Before the presentation: finished without it, the answer is never stored and varies on what would choose it.
        const answer = honeypot.answer;
        return forMethod(request, await steps.finishResponse(state, written(await run(event, set, defaultBodyLimit, (decoy) => answer(decoy, entry)))));
      }
      if (!found && !underApi(url.pathname)) return undefined;
      const failed = await steps.resolvePresentation(state, steps.storedLocale(state));
      if (failed) return forMethod(request, failed);
      return forMethod(request, await steps.finishResponse(state, written(await answerRoute(event, set, found?.paths))));
    } catch (failure) {
      return forMethod(request, await steps.requestFailed(event, failure));
    }
  };

  // Segment by segment: a path that no route may match, such as /%61pi/a%2Fb, is still under the API.
  function underApi(pathname: string): boolean {
    const sent = pathname.split('/').slice(1);
    return apiSegments.every((segment, index) => pathSegments(`/${sent[index] ?? ''}`)?.[0] === segment);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The routes of the package's own handlers

export interface WebRoutesOptions {
  /** The base the browser's client calls, `/api` by default. */
  apiBase?: string;
}

export interface BffRoutesOptions extends WebRoutesOptions {
  /** The public path each provider returns to, by its id: `{ google: '/auth/oidc/callback/google' }`. */
  callbacks?: Readonly<Record<string, string>>;
  /** The public path of the callback that names no provider, for the providers of the table that return there. */
  sharedCallback?: string;
  /**
   * Serves the return addresses of the providers of the shared callback that have their own (`UseOwnCallback`), at
   * `/auth/external/return/{address}`, after `basePath`.
   */
  ownCallback?: boolean | { basePath: string };
}

const listed = <E extends BffEvent>(base: string, routes: readonly (readonly [WebMethod, string, BffHandler<E>])[]): WebRoute<E>[] => routes.map(([method, path, handler]) => ({ method, path: `${base}${path}`, handler }));

/**
 * The routes of the BFF: every operation of its ceremony table at `<apiBase><operation>`, `/state` and `/cancel`, and with
 * a provider sign-in its navigation and callbacks. A provider of the table without a callback here throws, and so does
 * a callback of a provider that is not in it.
 */
export function bffRoutes<Product, State, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, options: BffRoutesOptions = {}): WebRoute<E>[] {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('bffRoutes needs the BFF that createBff returned.');
  const { apiBase = '/api', callbacks = {}, sharedCallback, ownCallback } = options;
  const table: CeremonyTable = bff.ceremonies.table;
  const operations = Object.entries(table.entries);
  const routes: WebRoute<E>[] = [
    ...operations.flatMap(([key, entry]) => ceremonyMethods(entry).map((method) => ({ method, path: `${apiBase}${key}`, handler: bff.operation(key) }))),
    ...listed<E>(apiBase, [['GET', '/state', bff.getState], ['POST', '/cancel', bff.cancel]]),
  ];
  const providers = [...new Set(operations.flatMap(([, { kind, provider }]) => (kind === 'oidc-begin' ? [provider!] : [])))];
  const shared = providers.filter((id) => table.callbackPath(id) === table.sharedCallbackPath);
  const callback = (path: string, handler: BffHandler<E>, served: readonly string[]) => {
    const formOrigins = [...new Set(served.flatMap((id) => providerOrigins(bff.providers.get(id)!)))];
    routes.push({ method: 'GET', path, handler }, { method: 'POST', path, handler, formOrigins });
  };
  if (providers.length) routes.push({ method: 'GET', path: internals.navigatePath, handler: bff.navigate });
  for (const id of providers) {
    if (shared.includes(id)) {
      if (sharedCallback === undefined) throw new TypeError(`Provider ${id} returns to the callback that names no provider: bffRoutes needs sharedCallback.`);
    } else if (!Object.hasOwn(callbacks, id)) throw new TypeError(`Provider ${id} has no path in callbacks.`);
  }
  // An unknown provider, or one of the shared callback, is refused by oidcCallback itself.
  for (const [id, path] of Object.entries(callbacks)) callback(path, bff.oidcCallback(id), [id]);
  if (sharedCallback !== undefined) callback(sharedCallback, bff.oidcCallback(), shared);
  if (ownCallback) callback(`${typeof ownCallback === 'object' ? ownCallback.basePath : ''}${ownCallbackPath}{address}`, bff.oidcOwnCallback(), shared);
  return routes;
}

/** The routes of `createNotifications` under `<apiBase>/notifications`. Leave out the ones the product does not serve. */
export const notificationWebRoutes = <E extends BffEvent = BffEvent>(notifications: Notifications<E>, { apiBase = '/api' }: WebRoutesOptions = {}): WebRoute<E>[] =>
  listed(`${apiBase}/notifications`, [
    ['GET', '', notifications.list],
    ['GET', '/unread', notifications.unread],
    ['GET', '/scopes', notifications.scopes],
    ['POST', '/read-all', notifications.readAll],
    ['POST', '/{id}/read', notifications.read],
    ['POST', '/{id}/remove', notifications.remove],
    ['GET', '/preferences', notifications.preferences],
    ['PUT', '/preferences/digest', notifications.setDigest],
    ['PUT', '/preferences/{type}', notifications.setPreference],
    ['GET', '/stream', notifications.stream],
  ]);

/** The routes of `createPresence` under `<apiBase>/presence`. */
export const presenceWebRoutes = <E extends BffEvent = BffEvent>(presence: Presence<E>, { apiBase = '/api' }: WebRoutesOptions = {}): WebRoute<E>[] =>
  listed(`${apiBase}/presence/{type}/{id}`, [
    ['GET', '', presence.read],
    ['POST', '/beat', presence.beat],
    ['POST', '/leave', presence.leave],
    ['GET', '/stream', presence.stream],
  ]);

/** The routes of `createSearch`: `<apiBase>/search` and `<apiBase>/usage`. */
export const searchWebRoutes = <E extends BffEvent = BffEvent>(search: Search<E>, { apiBase = '/api' }: WebRoutesOptions = {}): WebRoute<E>[] =>
  listed(apiBase, [
    ['POST', '/search', search.search],
    ['POST', '/usage/events', search.events],
    ['GET', '/usage/frequent', search.frequent],
    ['GET', '/usage/recent', search.recent],
    ['POST', '/usage/forget', search.forget],
    ['GET', '/usage/settings', search.settings],
    ['POST', '/usage/settings', search.settings],
  ]);

/** The routes of `createWebhooks` under `<apiBase>/webhooks`. Leave out the actions the product does not offer. */
export const webhookWebRoutes = <E extends BffEvent = BffEvent>(webhooks: Webhooks<E>, { apiBase = '/api' }: WebRoutesOptions = {}): WebRoute<E>[] =>
  listed(`${apiBase}/webhooks`, [
    ['GET', '/types', webhooks.types],
    ['GET', '/subscriptions', webhooks.list],
    ['POST', '/subscriptions', webhooks.create],
    ['GET', '/subscriptions/{id}', webhooks.get],
    ['PATCH', '/subscriptions/{id}', webhooks.update],
    ['DELETE', '/subscriptions/{id}', webhooks.remove],
    ['POST', '/subscriptions/{id}/enable', webhooks.enable],
    ['POST', '/subscriptions/{id}/disable', webhooks.disable],
    ['POST', '/subscriptions/{id}/secrets', webhooks.rotate],
    ['DELETE', '/subscriptions/{id}/secrets/{secretId}', webhooks.expireSecret],
    ['POST', '/subscriptions/{id}/test', webhooks.test],
    ['POST', '/subscriptions/{id}/verify', webhooks.verify],
    ['POST', '/subscriptions/{id}/recover', webhooks.recover],
    ['POST', '/subscriptions/{id}/recover-across-url-change', webhooks.recoverAcrossUrlChange],
    ['GET', '/subscriptions/{id}/deliveries', webhooks.deliveries],
    ['GET', '/deliveries/{id}', webhooks.delivery],
    ['POST', '/deliveries/{id}/redeliver', webhooks.redeliver],
  ]);

/** The routes of `createWorkflows` under `<apiBase>/workflows`. */
export const workflowWebRoutes = <E extends BffEvent = BffEvent>(workflows: Workflows<E>, { apiBase = '/api' }: WebRoutesOptions = {}): WebRoute<E>[] =>
  listed(`${apiBase}/workflows`, [
    ['GET', '', workflows.list],
    ['POST', '', workflows.create],
    ['GET', '/kinds', workflows.kinds],
    ['GET', '/{id}', workflows.get],
    ['PUT', '/{id}/draft', workflows.saveDraft],
    ['DELETE', '/{id}/draft', workflows.discardDraft],
    ['POST', '/{id}/publish', workflows.publish],
    ['GET', '/{id}/versions', workflows.versions],
    ['GET', '/{id}/versions/{number}', workflows.version],
  ]);
