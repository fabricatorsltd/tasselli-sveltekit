import type { RequestEvent } from '@sveltejs/kit';
import { AppError } from './internal/app-error.ts';
import { randomToken, seal, unseal } from './internal/crypto.ts';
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
  /** Synchronizer token the browser sends as X-App-CSRF. */
  csrf: string;
  expiresAt: number;
  /** Backend session cookies, never sent to the browser. */
  cookies: Record<string, BackendCookie>;
  backendCsrf?: string;
  backendCsrfAt?: number;
  pending?: Record<string, unknown> & { kind: string; expiresAt: number };
  enrollment?: Record<string, unknown> & { kind: string; expiresAt: number };
  stepUp?: { token: string; expiresAt: number; used?: boolean };
  elevatedUntil?: number;
  freshProof?: number;
  loginRetry?: Record<string, unknown> & { expiresAt: number };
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
  product: Product;
}

// ---------------------------------------------------------------------------------------------------------------------
// Product state

/** Events that change who is signed in on this browser. */
export type IdentityEvent = 'signIn' | 'signOut' | 'revokeAll' | 'sessionExpired' | 'noSession' | 'securityResetFinished';

export interface IdentityEventInfo {
  /** The person signing in (signIn), when the backend named them. */
  userId?: string;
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
}

export interface ContextLayer<Product> {
  /**
   * Opens this browser's context, runs `action`, then seals and stores it. Calls for the same browser run one after
   * the other in this process; a write that loses to another process answers 409 `Bff.ContextConflict`.
   */
  withContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>): Promise<T>;
  /** Stores the context now, before an upstream call whose outcome must survive a crash. */
  checkpoint(event: RequestEvent, context: KitContext<Product>): Promise<void>;
  /** Moves the context to a new browser id and a new CSRF token; used on every sign-in. */
  rotateContext(event: RequestEvent, context: KitContext<Product>): void;
  /** Applies an identity event: the product hook decides what product state survives. */
  identityEvent(context: KitContext<Product>, event: IdentityEvent, info?: IdentityEventInfo): void;
  readonly product: Readonly<ProductContextDefinition<Product>>;
}

const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;

interface OpenContext {
  id: string;
  version: number | null;
}

function failure(event: RequestEvent, operation: string, error: unknown): never {
  const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
  const name = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
  console.error(`[trace ${traceId}] Context ${operation} failed: ${String(name)}`);
  throw new AppError('Bff.ContextUnavailable', 503);
}

export function createContextLayer<Product = null>(options: ContextOptions<Product>): ContextLayer<Product> {
  const product = (options.product ?? noProduct) as Readonly<ProductContextDefinition<Product>>;
  const lifetime = options.lifetimeMs ?? 30 * 86_400_000;
  const queues = new Map<string, Promise<unknown>>();
  const open = new WeakMap<KitContext<Product>, OpenContext>();

  const storeSettings = (event: RequestEvent) => {
    const store = options.config(event).store;
    if (!store) throw new AppError('Bff.InvalidConfiguration', 503);
    return store;
  };

  const setCookie = (event: RequestEvent, id: string) => {
    // SameSite=None lets an OIDC form_post return to the same context; every write also needs an exact Origin and
    // the synchronizer token, so the cookie alone authorizes nothing.
    event.cookies.set(storeSettings(event).contextCookie, id, { path: '/', secure: true, httpOnly: true, sameSite: 'none', maxAge: Math.floor(lifetime / 1000) });
  };

  const browserId = (event: RequestEvent): string => {
    const current = event.cookies.get(storeSettings(event).contextCookie);
    if (current && browserIdPattern.test(current)) return current;
    const id = randomToken();
    setCookie(event, id);
    return id;
  };

  const fresh = (): KitContext<Product> => ({ schema: 1, csrf: randomToken(), expiresAt: Date.now() + lifetime, cookies: {}, product: product.initial() });

  const rotateContext = (event: RequestEvent, context: KitContext<Product>) => {
    context.rotation = randomToken();
    context.csrf = randomToken();
    setCookie(event, context.rotation);
  };

  async function load(event: RequestEvent, id: string): Promise<{ context: KitContext<Product>; version: number | null; discarded: boolean }> {
    let stored: StoredContext | null;
    try {
      stored = await options.store.read(id);
    } catch (error) {
      failure(event, 'read', error);
    }
    if (!stored) return { context: fresh(), version: null, discarded: false };
    try {
      const value = (await unseal(storeSettings(event).key, id, stored.sealed)) as Partial<KitContext<Product>>;
      if (!value || typeof value !== 'object' || value.schema !== 1 || typeof value.csrf !== 'string' || !value.cookies || typeof value.cookies !== 'object' || typeof value.expiresAt !== 'number') {
        throw new TypeError('Invalid context shape.');
      }
      const validated = product.validate(value.product);
      const context = { ...value, product: validated === undefined ? product.initial() : validated } as KitContext<Product>;
      return { context: context.expiresAt <= Date.now() ? fresh() : context, version: stored.version, discarded: false };
    } catch (error) {
      if (error instanceof AppError) throw error;
      // A record that cannot be unsealed or parsed (a changed key, a damaged file) is never used: the browser goes on
      // as a new visitor under a new id.
      console.warn(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Unreadable context discarded.`);
      return { context: fresh(), version: stored.version, discarded: true };
    }
  }

  function expire(context: KitContext<Product>) {
    const now = Date.now();
    for (const field of ['pending', 'enrollment', 'stepUp', 'loginRetry'] as const) {
      const value = context[field] as { expiresAt?: number } | undefined;
      if (value && (value.expiresAt ?? 0) <= now) delete context[field];
    }
    if (context.authReturnExpiresAt !== undefined && context.authReturnExpiresAt <= now) {
      delete context.authReturn;
      delete context.authReturnExpiresAt;
    }
    if (context.receipts) context.receipts = context.receipts.filter((receipt) => receipt.expiresAt > now);
    for (const [name, cookie] of Object.entries(context.cookies)) if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) delete context.cookies[name];
  }

  async function persist(event: RequestEvent, context: KitContext<Product>, state: OpenContext): Promise<void> {
    const target = context.rotation ?? state.id;
    const record = { ...context };
    delete record.rotation;
    let version: number | false;
    try {
      const sealed = await seal(storeSettings(event).key, target, record);
      version = target === state.id ? await options.store.write(target, sealed, state.version) : await options.store.rotate(state.id, target, sealed, state.version);
    } catch (error) {
      failure(event, 'write', error);
    }
    if (version === false) throw new AppError('Bff.ContextConflict', 409);
    state.id = target;
    state.version = version;
    delete context.rotation;
  }

  async function withContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>): Promise<T> {
    const id = browserId(event);
    const previous = queues.get(id) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const loaded = await load(event, id);
        const state: OpenContext = { id, version: loaded.version };
        const context = loaded.context;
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

  async function checkpoint(event: RequestEvent, context: KitContext<Product>): Promise<void> {
    const state = open.get(context);
    if (!state) throw new TypeError('checkpoint needs a context opened by withContext.');
    await persist(event, context, state);
  }

  function identityEvent(context: KitContext<Product>, event: IdentityEvent, info: IdentityEventInfo = {}) {
    const hook = product.on?.[event];
    context.product = hook ? hook(context.product, info) : product.initial();
  }

  return { withContext, checkpoint, rotateContext, identityEvent, product };
}
