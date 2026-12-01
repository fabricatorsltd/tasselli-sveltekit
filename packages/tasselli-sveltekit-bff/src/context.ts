import type { RequestEvent } from '@sveltejs/kit';
import { AppError } from './internal/app-error.ts';
import { constantTimeEqual, csrfTokenFor, randomToken, seal, unseal } from './internal/crypto.ts';
import { flowAccess } from './internal/flow-context.ts';
import type { BffConfig } from './internal/settings.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';

// The sealed per-browser server context. The browser holds only an opaque id in an HttpOnly __Host- cookie; the
// record (backend session cookies, CSRF tokens, ceremony state, product state) is sealed with AES-256-GCM, the browser
// id as additional data, and kept by a ContextStore. Runtime-neutral: sealing uses Web Crypto, storage is a port.

// ---------------------------------------------------------------------------------------------------------------------
// The store port

export interface StoredContext {
  sealed: Uint8Array;
  /** Changes on every write; the next write must name it. */
  version: number;
}

/**
 * Where sealed contexts live. A write names the version it read (`null` for a record that must not exist yet) and
 * fails with `false` when another writer got there first, instead of relying on an in-process lock.
 */
export interface ContextStore {
  read(browserId: string): Promise<StoredContext | null>;
  /** Returns the new version, or false when the stored version is not `expectedVersion`. */
  write(browserId: string, sealed: Uint8Array, expectedVersion: number | null): Promise<number | false>;
  /** Writes the record under a new id and removes the old one, for context rotation. False on a version conflict. */
  rotate(fromId: string, toId: string, sealed: Uint8Array, expectedVersion: number | null): Promise<number | false>;
  remove(browserId: string): Promise<void>;
  /**
   * Set by a store that serves one node only (the file store). The context layer refuses it when the configuration
   * declares a shared store (`contextStore: 'shared'`).
   */
  readonly singleNode?: true;
}

const namespacePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * A view of `store` whose records live under `namespace` (`<namespace>:<browser id>`), so several products, or the
 * environments of one, can share one store without reading or replacing each other's records. Storage only: the
 * records stay sealed with the configured key, so give each product its own `stateKey` as well.
 */
export function namespacedStore(store: ContextStore, namespace: string): ContextStore {
  if (!namespacePattern.test(namespace)) throw new TypeError('A store namespace is 1 to 64 letters, digits, - or _, starting with a letter or digit.');
  const key = (browserId: string) => `${namespace}:${browserId}`;
  return Object.freeze({
    ...(store.singleNode ? { singleNode: true as const } : {}),
    read: (browserId: string) => store.read(key(browserId)),
    write: (browserId: string, sealed: Uint8Array, expectedVersion: number | null) => store.write(key(browserId), sealed, expectedVersion),
    rotate: (fromId: string, toId: string, sealed: Uint8Array, expectedVersion: number | null) => store.rotate(key(fromId), key(toId), sealed, expectedVersion),
    remove: (browserId: string) => store.remove(key(browserId)),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The record

export interface BackendCookie {
  value: string;
  expiresAt?: number;
  path?: string;
}

/** Fields the Kit keeps per browser. Strategies and ceremonies use them; product code reads `product`. */
export interface KitContext<Product = unknown> {
  schema: 1;
  expiresAt: number;
  /** Backend session cookies, never sent to the browser. */
  cookies: Record<string, BackendCookie>;
  /** Random id of the backend binding held in `cookies`; renewed when the binding changes, kept across a refresh. */
  bindingId?: string;
  backendCsrf?: string;
  backendCsrfAt?: number;
  pending?: Record<string, unknown> & { kind: string; expiresAt: number };
  enrollment?: Record<string, unknown> & { kind: string; expiresAt: number };
  /** A held step-up proof, the binding it was held under (null without one), and whether it was spent. */
  stepUp?: { token: string; expiresAt: number; used?: boolean; binding?: string | null };
  elevatedUntil?: number;
  freshProof?: number;
  loginRetry?: Record<string, unknown> & { expiresAt: number };
  /** The backend request id of the login step in progress, kept while the same step is repeated, and the digest of the body it last went out with. */
  loginStep?: { key: string; requestId: string; expiresAt: number; digest?: string; cancelNonce?: string };
  /** Random key of the digests the context keeps of request bodies (receipts, login steps); renewed on rotation. */
  requestSalt?: string;
  refreshRetry?: string;
  flowError?: string;
  receipts?: Array<Record<string, unknown> & { id: string; expiresAt: number }>;
  /** The person's saved language, checked against the configured locales; null when unset. */
  preferredLocale?: string | null;
  /** Where a login returns to, validated by the product's returnTarget. */
  authReturn?: string;
  /** When `authReturn` lapses; both are dropped on read after it. */
  authReturnExpiresAt?: number;
  /** Set by rotateContext; the record moves to this id when the request ends. */
  rotation?: string;
  /**
   * The subject (lowercase Guid) of the last accepted state or grant. Kept across expiry and sign-out, so the next
   * sign-in tells the product whether the same person came back (`previousUserId`).
   */
  subject?: string;
  /**
   * The product state withheld while the backend state is refused: pages then see `initial()` in `product`, and the
   * held state comes back with the next accepted state of the same subject.
   */
  heldProduct?: Product;
  /** How the last OIDC callback ended, until the return page reads it (at most 5 minutes). */
  oidcOutcome?: { provider: string; purpose?: string; outcome: string; code?: string; next?: string; expiresAt: number; cancelNonce?: string };
  /**
   * The email confirmation in progress (Tasselli 0.30): its mode, and in Code mode the challenge id and code format,
   * bound to the backend binding it was requested under; never sent to the browser. `resendAt` is when a new request
   * may be sent, and `expiresAt` when the record lapses (the code's expiry, or `resendAt` in Link mode).
   */
  emailConfirmation?: { mode: 'link' | 'code'; challengeId?: string; codeFormat?: 'numeric' | 'alphanumeric'; codeExpiresAt?: string; binding?: string; resendAt: number; expiresAt: number };
  product: Product;
}

/** The fields the context layer itself owns. */
export const kitContextFields = Object.freeze(['schema', 'expiresAt', 'requestSalt', 'rotation', 'product', 'heldProduct'] as const);

/**
 * The values tied to the person of the current session (an in-progress enrollment, the saved language, the elevation
 * window, proof freshness, a held proof, an OIDC outcome and an email confirmation in progress). The session functions drop them whenever that person may change or is no
 * longer known: expiry, sign-out, sign-in and a refused state.
 */
export const identityContextFields = Object.freeze(['enrollment', 'preferredLocale', 'stepUp', 'elevatedUntil', 'freshProof', 'oidcOutcome', 'emailConfirmation'] as const);

// ---------------------------------------------------------------------------------------------------------------------
// Product state

/** Events that change who is signed in on this browser. */
export type IdentityEvent = 'signIn' | 'signOut' | 'revokeAll' | 'sessionExpired' | 'noSession' | 'securityResetFinished';

export interface IdentityEventInfo {
  /** The person signing in (signIn), when the backend named them. */
  userId?: string;
  /**
   * On signIn, the subject of the last state or grant this browser accepted before, when known. A product keeps state
   * scoped to a person only when it equals `userId`.
   */
  previousUserId?: string;
}

export interface ProductContextDefinition<T> {
  /** The state of a new browser. */
  initial: () => T;
  /** The stored state, checked on every read; undefined resets it to `initial`. */
  validate: (value: unknown) => T | undefined;
  /**
   * One hook per identity event, returning the state to keep. State scoped to a person (filtered by user id) may
   * survive on purpose; anything else must be dropped. A missing hook resets the state to `initial`.
   */
  on?: Partial<Record<IdentityEvent, (state: T, info: IdentityEventInfo) => T>>;
}

/** Declares the product's slot in the context. */
export function defineProductContext<T>(definition: ProductContextDefinition<T>): Readonly<ProductContextDefinition<T>> {
  return Object.freeze({ ...definition, on: Object.freeze({ ...definition.on }) });
}

const noProduct = defineProductContext<null>({ initial: () => null, validate: () => null });

// ---------------------------------------------------------------------------------------------------------------------
// The layer

export interface ContextOptions<Product> {
  config: BffConfig;
  store: ContextStore;
  product?: Readonly<ProductContextDefinition<Product>>;
  /** Lifetime of a context and of its cookie. Defaults to 30 days. */
  lifetimeMs?: number;
  /**
   * The context cookie's `SameSite`: `lax` (default) or `none`. `none` lets cross-site frames and requests carry the
   * session; use it only for an app embedded in another site's frame. The cookie stays `Secure` and `HttpOnly`, and
   * the OIDC flow cookie is the same under both.
   */
  contextCookie?: { sameSite?: 'lax' | 'none' };
}

export interface ContextLayer<Product> {
  /**
   * Opens this browser's context, runs `action`, then seals and stores it when it changed. Calls for the same browser
   * run one after the other in this process; a write that loses to another process answers 409 `Bff.ContextConflict`.
   * A new browser gets its cookie once its context is stored, or when its CSRF token is handed out (`csrfToken`),
   * which stores nothing. Its id is fixed once per request (per `event.cookies` object), so parallel server loads of
   * one request open the same context in turn; pass the request's own `cookies`, never one shared between requests or
   * kept beyond one, since calls on the same `cookies` object share the new browser's id and its record. The cookie is
   * a browser-session cookie while a backend cookie in the context has no expiry.
   */
  withContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>): Promise<T>;
  /** Stores the context now, before an upstream call whose outcome must survive a crash. */
  checkpoint(event: RequestEvent, context: KitContext<Product>): Promise<void>;
  /**
   * Moves the context to a new browser id, and so a new CSRF token, with a full lifetime; used on every sign-in. The
   * cookie is set when the context is stored.
   */
  rotateContext(event: RequestEvent, context: KitContext<Product>): void;
  /**
   * The synchronizer token the browser sends as X-App-CSRF: an HMAC of the browser id (after a rotation, the new one)
   * under a subkey of the state key, so it is never stored. For a new browser it sets the context cookie, without
   * storing a record.
   */
  csrfToken(event: RequestEvent, context: KitContext<Product>): Promise<string>;
  /** Compares a token the browser sent with the token of the id it presented, in constant time. */
  matchesCsrf(context: KitContext<Product>, candidate: string): boolean;
  /** Applies an identity event: the product hook decides what product state survives. */
  identityEvent(context: KitContext<Product>, event: IdentityEvent, info?: IdentityEventInfo): void;
  readonly product: Readonly<ProductContextDefinition<Product>>;
}

const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;

interface OpenContext {
  id: string;
  version: number | null;
  /** The browser holds a cookie naming `id`. */
  known: boolean;
  /** The record in the store is this context (not a missing or expired one). */
  stored: boolean;
  /** Whether the cookie the browser holds is a browser-session cookie, as far as this layer knows. */
  transient: boolean;
  /** The record as last read or stored; a context equal to it is not written again. */
  snapshot: string;
  /** The CSRF token of the id the browser presented; undefined for a new browser. */
  presentedCsrf: string | undefined;
}

function failure(event: RequestEvent, operation: string, error: unknown): never {
  const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
  const name = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
  console.error(`[trace ${traceId}] Context ${operation} failed: ${String(name)}`);
  throw new AppError('Bff.ContextUnavailable', 503);
}

// A backend cookie without an expiry lives for the browser session (a login without "remember me"); the context
// cookie that leads to it must not outlive that session either.
const transientJar = (context: KitContext<unknown>) => Object.values(context.cookies).some((cookie) => cookie.expiresAt === undefined);

export function createContextLayer<Product = null>(options: ContextOptions<Product>): ContextLayer<Product> {
  const product = (options.product ?? noProduct) as Readonly<ProductContextDefinition<Product>>;
  const lifetime = options.lifetimeMs ?? 30 * 86_400_000;
  const sameSite: unknown = options.contextCookie?.sameSite === undefined ? 'lax' : options.contextCookie.sameSite;
  if (sameSite !== 'lax' && sameSite !== 'none') throw new TypeError("contextCookie.sameSite must be 'lax' or 'none'.");
  const queues = new Map<string, Promise<unknown>>();
  const open = new WeakMap<KitContext<Product>, OpenContext>();

  const storeSettings = (event: RequestEvent) => {
    const store = options.config(event).store;
    // A single-node store behind settings that declare a shared one would let instances diverge: refused.
    if (!store || (store.kind === 'shared' && options.store.singleNode)) throw new AppError('Bff.InvalidConfiguration', 503);
    return store;
  };

  const setCookie = (event: RequestEvent, id: string, transient: boolean) => {
    // Lax by default: no cross-site subrequest or form post carries it. An OIDC form_post reaches its flow through the
    // flow's own short-lived cookie instead (ceremonies.ts). `none` is the product's explicit choice for a cross-site
    // frame; every write still needs an exact Origin and the synchronizer token.
    event.cookies.set(storeSettings(event).contextCookie, id, {
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite,
      ...(transient ? {} : { maxAge: Math.floor(lifetime / 1000) }),
    });
  };

  // The id a new browser gets, per request: SvelteKit runs the server loads of one render in parallel, each with its
  // own copy of the event but the request's one cookie jar, and the cookie is set only later. Every load of the
  // request takes this id, so they queue behind each other and hand out tokens for the id the cookie will name.
  const minted = new WeakMap<RequestEvent['cookies'], string>();

  const browserId = (event: RequestEvent): { id: string; known: boolean } => {
    const current = event.cookies.get(storeSettings(event).contextCookie);
    if (current && browserIdPattern.test(current)) return { id: current, known: true };
    let id = minted.get(event.cookies);
    if (id === undefined) minted.set(event.cookies, (id = randomToken()));
    return { id, known: false };
  };

  const fresh = (): KitContext<Product> => ({ schema: 1, expiresAt: Date.now() + lifetime, cookies: {}, product: product.initial() });

  const rotateContext = (_event: RequestEvent, context: KitContext<Product>) => {
    context.rotation = randomToken();
    context.expiresAt = Date.now() + lifetime;
    delete context.requestSalt;
  };

  function validated(value: unknown): Product {
    try {
      const checked = product.validate(value);
      return checked === undefined ? product.initial() : checked;
    } catch {
      // A product validator that throws resets only the product slot, never the backend session.
      return product.initial();
    }
  }

  async function load(event: RequestEvent, id: string): Promise<{ context: KitContext<Product>; version: number | null; discarded: boolean; stored: boolean }> {
    let stored: StoredContext | null;
    try {
      stored = await options.store.read(id);
    } catch (error) {
      failure(event, 'read', error);
    }
    if (!stored) return { context: fresh(), version: null, discarded: false, stored: false };
    let value: Partial<KitContext<Product>>;
    try {
      value = (await unseal(storeSettings(event).key, id, stored.sealed)) as Partial<KitContext<Product>>;
      if (!value || typeof value !== 'object' || value.schema !== 1 || !value.cookies || typeof value.cookies !== 'object' || typeof value.expiresAt !== 'number') {
        throw new TypeError('Invalid context shape.');
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // A record that cannot be unsealed or parsed (a changed key, a damaged file) is never used: the browser goes on
      // as a new visitor under a new id.
      console.warn(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Unreadable context discarded.`);
      return { context: fresh(), version: stored.version, discarded: true, stored: true };
    }
    // Records written before the token was derived from the id still carry the stored one.
    delete (value as { csrf?: unknown }).csrf;
    const context = { ...value, product: validated(value.product) } as KitContext<Product>;
    if (value.heldProduct !== undefined) context.heldProduct = validated(value.heldProduct);
    if (context.expiresAt <= Date.now()) return { context: fresh(), version: stored.version, discarded: false, stored: false };
    return { context, version: stored.version, discarded: false, stored: true };
  }

  function expire(context: KitContext<Product>) {
    const now = Date.now();
    for (const field of ['pending', 'enrollment', 'stepUp', 'loginRetry', 'loginStep', 'emailConfirmation'] as const) {
      const value = context[field] as { expiresAt?: number; cookies?: unknown } | undefined;
      if (!value || (value.expiresAt ?? 0) > now) continue;
      // An expired flow takes the backend cookies it set with it (an OIDC flow's correlation and intent cookies).
      if (field === 'pending' && Array.isArray(value.cookies)) for (const name of value.cookies) if (typeof name === 'string') delete context.cookies[name];
      delete context[field];
    }
    if (context.authReturnExpiresAt !== undefined && context.authReturnExpiresAt <= now) {
      delete context.authReturn;
      delete context.authReturnExpiresAt;
    }
    if (context.receipts) context.receipts = context.receipts.filter((receipt) => receipt.expiresAt > now);
    for (const [name, cookie] of Object.entries(context.cookies)) if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) delete context.cookies[name];
  }

  const recordOf = (context: KitContext<Product>) => {
    const record = { ...context };
    delete record.rotation;
    return record;
  };

  // A record is written only when it changed, so requests that only look (crawlers, health checks, a state read)
  // leave no record behind.
  async function persist(event: RequestEvent, context: KitContext<Product>, state: OpenContext): Promise<void> {
    const record = recordOf(context);
    const snapshot = JSON.stringify(record);
    const target = context.rotation ?? state.id;
    if (target === state.id && snapshot === state.snapshot) return;
    let version: number | false;
    try {
      const sealed = await seal(storeSettings(event).key, target, record);
      version = target === state.id ? await options.store.write(target, sealed, state.version) : await options.store.rotate(state.id, target, sealed, state.version);
    } catch (error) {
      failure(event, 'write', error);
    }
    if (version === false) throw new AppError('Bff.ContextConflict', 409);
    const transient = transientJar(context);
    if (target !== state.id || !state.known || transient !== state.transient) setCookie(event, target, transient);
    state.id = target;
    state.version = version;
    state.known = true;
    state.stored = true;
    state.transient = transient;
    state.snapshot = snapshot;
    delete context.rotation;
  }

  // `presented` opens a stored context by an id the request named outside the context cookie (an OIDC flow cookie):
  // only an existing record `admit` accepts, as the browser that holds its cookie.
  async function openContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>, presented?: { id: string; admit: (context: KitContext<Product>) => boolean }): Promise<T> {
    const { id, known } = presented ? { id: presented.id, known: true } : browserId(event);
    const previous = queues.get(id) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        // An earlier call of the same request moved the cookie to another id (a rotation, or the first cookie of a new
        // browser under a rotated id): this call follows it instead of opening the id it started with.
        if (!presented) {
          const now = browserId(event);
          if (now.known && now.id !== id) return withContext(event, action);
        }
        const loaded = await load(event, id);
        if (presented && (!loaded.stored || loaded.discarded || !presented.admit(loaded.context))) throw new AppError('Bff.FlowExpired', 409);
        const context = loaded.context;
        const presentedCsrf = known ? await csrfTokenFor(storeSettings(event).key, id) : undefined;
        const state: OpenContext = { id, version: loaded.version, known, stored: loaded.stored, transient: transientJar(context), snapshot: JSON.stringify(context), presentedCsrf };
        if (loaded.discarded) rotateContext(event, context);
        expire(context);
        open.set(context, state);
        try {
          return await action(context);
        } finally {
          await persist(event, context, state);
          open.delete(context);
        }
      });
    queues.set(id, run);
    try {
      return await run;
    } finally {
      if (queues.get(id) === run) queues.delete(id);
    }
  }

  const withContext = <T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>): Promise<T> => openContext(event, action);

  async function checkpoint(event: RequestEvent, context: KitContext<Product>): Promise<void> {
    const state = open.get(context);
    if (!state) throw new TypeError('checkpoint needs a context opened by withContext.');
    await persist(event, context, state);
  }

  async function csrfToken(event: RequestEvent, context: KitContext<Product>): Promise<string> {
    const state = open.get(context);
    if (!state) throw new TypeError('csrfToken needs a context opened by withContext.');
    if (!context.rotation && !state.known) {
      // The cookie must name the id the token is bound to; the record waits until something real changes.
      setCookie(event, state.id, state.transient);
      state.known = true;
    }
    return csrfTokenFor(storeSettings(event).key, context.rotation ?? state.id);
  }

  function matchesCsrf(context: KitContext<Product>, candidate: string): boolean {
    const expected = open.get(context)?.presentedCsrf;
    return expected !== undefined && constantTimeEqual(candidate, expected);
  }

  function identityEvent(context: KitContext<Product>, event: IdentityEvent, info: IdentityEventInfo = {}) {
    const hook = product.on?.[event];
    context.product = hook ? hook(context.product, info) : product.initial();
  }

  const layer = { withContext, checkpoint, rotateContext, identityEvent, csrfToken, matchesCsrf, product };
  flowAccess.set(layer, {
    id: (context) => {
      const state = open.get(context as KitContext<Product>);
      return state && (context.rotation ?? state.id);
    },
    open: (event, id, admit, action) => openContext(event, action as (context: KitContext<Product>) => Promise<never>, { id, admit: admit as (context: KitContext<Product>) => boolean }),
  });
  return layer;
}
