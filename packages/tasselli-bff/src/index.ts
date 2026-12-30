import type { BffEvent, BffHandler } from './event.ts';
import { ceremonyTable, createCeremonies, type Ceremonies, type CeremoniesOptions, type CeremonyTable } from './ceremonies.ts';
import { createContextLayer, type ContextLayer, type ContextStore, type ProductContextDefinition } from './context.ts';
import type { CsrfStrategy } from './csrf.ts';
import { createElevation, type Elevation, type ElevationOptions } from './elevation.ts';
import { bffInternals, defaultNavigatePath, type BffInternals } from './internal/bff-internals.ts';
import { headerField } from './internal/header-values.ts';
import type { BffConfig } from './internal/settings.ts';
import { providerRegistry, type Provider, type ProviderRegistry } from './providers.ts';
import { createSession, type Session, type SessionOptions, type SessionStrategy } from './session.ts';
import { tasselliHeaders, type RouteMatcher, type Transport, type TransportOptions } from './transport.ts';

export type { BffCookieOptions, BffCookies, BffEvent, BffHandler } from './event.ts';

// One factory for the whole BFF: the context layer, the session with its transport, step-up and the ceremonies,
// built from one options object. Workers-safe: the store is passed in, so the Node file store is never imported.

export interface BffOptions<Product, State = unknown, E extends BffEvent = BffEvent> extends Omit<TransportOptions<E>, 'routes'> {
  config: BffConfig<E>;
  /** The context store, for example `fileContextStore` from `/context/file-store` (Node). */
  store: ContextStore;
  /** The product's slot in the context. */
  product?: Readonly<ProductContextDefinition<Product>>;
  /**
   * Lifetime of a context and of its cookie. Defaults to 30 days. The Kit's stores delete the record of a browser without
   * a session sooner, 4 hours after its last write.
   */
  lifetimeMs?: number;
  /** The context cookie's `SameSite`, `lax` by default; `none` only for an app embedded in another site's frame. */
  contextCookie?: { sameSite?: 'lax' | 'none' };
  /** The upstream routes the product calls; the ceremony and session routes are added. */
  routes?: readonly RouteMatcher[];
  /** The identity providers, or a registry. */
  providers?: readonly Provider[] | ProviderRegistry;
  /** Defaults to `sealedContext()`. */
  session?: SessionStrategy<E>;
  /** Defaults to `tasselliSession()`. */
  csrf?: CsrfStrategy;
  onUnauthorized?: SessionOptions<Product, State, E>['onUnauthorized'];
  stateProduct?: SessionOptions<Product, State, E>['stateProduct'];
  stateCheck?: SessionOptions<Product, State, E>['stateCheck'];
  stateView?: SessionOptions<Product, State, E>['stateView'];
  preferredLocale?: SessionOptions<Product, State, E>['preferredLocale'];
  onBindingChange?: SessionOptions<Product, State, E>['onBindingChange'];
  /** Keeps a refresh alive until its outcome is stored, for example `waitUntil` from `cloudflare:workers`. */
  waitUntil?: SessionOptions<Product, State, E>['waitUntil'];
  /** Headers between the browser and the BFF. Default `X-App-CSRF`, `X-App-Request-ID` and `X-App-Action-Expected`. */
  clientHeaders?: { csrf?: string; requestId?: string; actionExpected?: string };
  /** `strategy` defaults to `elevation()`; `proofLifetimeMs` to 60 seconds. */
  stepUp?: Pick<ElevationOptions<Product, E>, 'strategy' | 'proofLifetimeMs' | 'replayElevation'>;
  /** Validates where a login or a step-up returns to. */
  returnTarget?: (view: string) => string | undefined;
  /** The ceremony table. Defaults to `ceremonyTable()`: every Tasselli ceremony. */
  ceremonies?: CeremonyTable;
  oidc?: CeremoniesOptions<Product, State, E>['oidc'];
  receipts?: CeremoniesOptions<Product, State, E>['receipts'];
  shapeState?: CeremoniesOptions<Product, State, E>['shapeState'];
}

export interface Bff<Product, State = unknown, E extends BffEvent = BffEvent> {
  readonly config: BffConfig<E>;
  readonly layer: ContextLayer<Product, E>;
  readonly session: Session<Product, State, E>;
  readonly transport: Transport<E>;
  readonly elevation: Elevation<Product, E>;
  readonly ceremonies: Ceremonies<E>;
  readonly providers: ProviderRegistry;
  operation(path: string): BffHandler<E>;
  getState: BffHandler<E>;
  navigate: BffHandler<E>;
  oidcCallback(provider?: string): BffHandler<E>;
  oidcOwnCallback(): BffHandler<E>;
  cancel: BffHandler<E>;
}

export function createBff<Product = null, State = unknown, E extends BffEvent = BffEvent>(options: BffOptions<Product, State, E>): Bff<Product, State, E> {
  const { config, store, product, lifetimeMs, contextCookie, routes, providers, session: strategy, csrf, onUnauthorized, stateProduct, stateCheck, stateView, preferredLocale, onBindingChange, waitUntil, clientHeaders, stepUp, returnTarget, ceremonies: table, oidc, receipts, shapeState } = options;
  if (typeof config !== 'function') throw new TypeError('createBff needs config, the config(event) function.');
  if (!store || typeof store.read !== 'function') throw new TypeError('createBff needs a context store.');
  const transport: Omit<TransportOptions<E>, 'config' | 'routes'> = {
    send: options.send,
    bindings: options.bindings,
    idempotency: options.idempotency,
    headers: options.headers,
    responseHeaders: options.responseHeaders,
    extraHeaders: options.extraHeaders,
    presentation: options.presentation,
    timeoutMs: options.timeoutMs,
    uploadBudgetBytes: options.uploadBudgetBytes,
    observe: options.observe,
  };
  let registry: ProviderRegistry;
  if (providers === undefined) registry = providerRegistry([]);
  else if (Array.isArray(providers)) registry = providerRegistry(providers);
  else {
    const candidate = providers as Partial<ProviderRegistry> | null;
    if (!candidate || typeof candidate.get !== 'function' || typeof candidate.redirect !== 'function' || !Array.isArray(candidate.ids)) {
      throw new TypeError('providers must be a list of providers or a providerRegistry.');
    }
    registry = candidate as ProviderRegistry;
  }
  const ceremonyRoutes = table ?? ceremonyTable();
  // The transport takes the first matching route: a product route listed for the path of an idempotent ceremony would
  // drop its key, and a retry would run the write a second time.
  const allRoutes = [...(routes ?? []), ...ceremonyRoutes.routes];
  // Likewise a confirmable write: its key and its guard and ticket headers go only to a route marked `confirmable`.
  for (const [key, entry] of Object.entries(ceremonyRoutes.entries)) {
    if (!entry.confirm) continue;
    const sample = entry.path.replace(/\{[A-Za-z0-9]+\}/g, 'x');
    const first = allRoutes.find((route) => route.method === entry.method && route.path.test(sample));
    if (!first?.confirmable) throw new TypeError(`Ceremony ${key}: a product route for ${entry.method} ${entry.path} is listed first without confirmable: true.`);
  }
  for (const [key, entry] of Object.entries(ceremonyRoutes.entries)) {
    if (entry.retry !== 'idempotent' && headerField(entry.fields, 'idempotencyKey') === undefined) continue;
    const sample = entry.path.replace(/\{[A-Za-z0-9]+\}/g, 'x');
    const first = allRoutes.find((route) => route.method === entry.method && route.path.test(sample));
    if (!first?.idempotent) throw new TypeError(`Ceremony ${key}: a product route for ${entry.method} ${entry.path} is listed first without idempotent: true.`);
  }
  // And a write with a precondition: its tag goes only to a route marked `conditional`.
  for (const [key, entry] of Object.entries(ceremonyRoutes.entries)) {
    if (headerField(entry.fields, 'ifMatch') === undefined) continue;
    const sample = entry.path.replace(/\{[A-Za-z0-9]+\}/g, 'x');
    const first = allRoutes.find((route) => route.method === entry.method && route.path.test(sample));
    if (!first?.conditional) throw new TypeError(`Ceremony ${key}: a product route for ${entry.method} ${entry.path} is listed first without conditional: true.`);
  }
  const layer = createContextLayer<Product, E>({ config, store, ...(product ? { product } : {}), ...(lifetimeMs === undefined ? {} : { lifetimeMs }), ...(contextCookie === undefined ? {} : { contextCookie }) });
  const session = createSession<Product, State, E>({
    layer,
    transport: { ...transport, config, routes: allRoutes },
    session: strategy,
    csrf,
    onUnauthorized,
    stateProduct,
    stateCheck,
    stateView,
    preferredLocale,
    ...(onBindingChange ? { onBindingChange } : {}),
    ...(waitUntil ? { waitUntil } : {}),
    clientHeaders: { csrf: clientHeaders?.csrf },
  });
  const elevation = createElevation<Product, E>({ session, strategy: stepUp?.strategy, returnTarget, proofLifetimeMs: stepUp?.proofLifetimeMs, replayElevation: stepUp?.replayElevation });
  const ceremonies = createCeremonies<Product, State, E>({
    config,
    session,
    elevation,
    table: ceremonyRoutes,
    returnTarget,
    providers: registry,
    oidc,
    receipts,
    ...(shapeState ? { shapeState } : {}),
    clientHeaders: { requestId: clientHeaders?.requestId, actionExpected: clientHeaders?.actionExpected },
  });
  const bff: Bff<Product, State, E> = {
    config,
    layer,
    session,
    transport: session.transport,
    elevation,
    ceremonies,
    providers: registry,
    operation: ceremonies.operation,
    getState: ceremonies.getState,
    navigate: ceremonies.navigate,
    oidcCallback: ceremonies.oidcCallback,
    oidcOwnCallback: ceremonies.oidcOwnCallback,
    cancel: ceremonies.cancel,
  };
  const internals: BffInternals<E> = { send: options.send, bindings: options.bindings, headers: Object.freeze({ ...tasselliHeaders, ...options.headers }), routes: Object.freeze([...allRoutes, ...session.strategy.routes]), navigatePath: oidc?.navigatePath ?? defaultNavigatePath };
  bffInternals.set(bff, internals as BffInternals);
  return bff;
}
