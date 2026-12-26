import type { RequestEvent } from '@sveltejs/kit';
import { AppError } from './internal/app-error.ts';
import { constantTimeEqual, csrfTokenFor, randomToken, seal, unseal } from './internal/crypto.ts';
import { contextLocks, type SessionView } from './internal/context-lock.ts';
import { flowAccess } from './internal/flow-context.ts';
import { recordLifetimes } from './internal/record-lifetime.ts';
import { digestStores, recordName } from './internal/record-name.ts';
import { shareable, type SharedRead } from './internal/shared-read.ts';
import type { BffConfig } from './internal/settings.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';

// The sealed per-browser server context. The browser holds only an opaque id in an HttpOnly __Host- cookie; the
// record (backend session cookies, CSRF tokens, ceremony state, product state) is sealed with AES-256-GCM, the browser
// id as additional data, and kept by a ContextStore under a digest of that id. Runtime-neutral: sealing uses Web Crypto,
// storage is a port.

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
 *
 * `name` is the SHA-256 of the browser id as unpadded base64url: 43 characters, the shape of the id itself. The context
 * layer never gives a store the id, which is the value of the context cookie.
 */
export interface ContextStore {
  read(name: string): Promise<StoredContext | null>;
  /** Returns the new version, or false when the stored version is not `expectedVersion`. */
  write(name: string, sealed: Uint8Array, expectedVersion: number | null): Promise<number | false>;
  /** Writes the record under a new name and removes the old one, for context rotation. False on a version conflict. */
  rotate(fromName: string, toName: string, sealed: Uint8Array, expectedVersion: number | null): Promise<number | false>;
  remove(name: string): Promise<void>;
  /**
   * Set by a store that serves one node only (the file store). The context layer refuses it when the configuration
   * declares a shared store (`contextStore: 'shared'`).
   */
  readonly singleNode?: true;
  /**
   * Set by `developmentContextStore`. The context layer refuses it unless the configured public origin is `localhost`, a
   * name under it, or a loopback address. A store that wraps another one carries it over, as `namespacedStore` does.
   */
  readonly development?: true;
}

const namespacePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * A view of `store` whose records live under `namespace` (`<namespace>:<name>`), so several products, or the
 * environments of one, can share one store without reading or replacing each other's records. Storage only: the
 * records stay sealed with the configured key, so give each product its own `stateKey` as well.
 */
export function namespacedStore(store: ContextStore, namespace: string): ContextStore {
  if (!namespacePattern.test(namespace)) throw new TypeError('A store namespace is 1 to 64 letters, digits, - or _, starting with a letter or digit.');
  const key = (name: string) => `${namespace}:${name}`;
  const view: ContextStore = Object.freeze({
    ...(store.singleNode ? { singleNode: true as const } : {}),
    ...(store.development ? { development: true as const } : {}),
    read: (name: string) => store.read(key(name)),
    write: (name: string, sealed: Uint8Array, expectedVersion: number | null) => store.write(key(name), sealed, expectedVersion),
    rotate: (fromName: string, toName: string, sealed: Uint8Array, expectedVersion: number | null) => store.rotate(key(fromName), key(toName), sealed, expectedVersion),
    remove: (name: string) => store.remove(key(name)),
  });
  const digest = digestStores.get(store);
  if (digest) digestStores.set(view, { store: digest.store, prefix: `${digest.prefix}${key('')}` });
  return view;
}

// ---------------------------------------------------------------------------------------------------------------------
// The record

export interface BackendCookie {
  value: string;
  expiresAt?: number;
  path?: string;
}

/**
 * A confirmable write waiting for its confirmation (Tasselli 0.34 action confirmation), kept under the request id the
 * browser first sent it with. It holds the host's challenge id, the digest and the checked fields of the browser body (so
 * a resume after a provider redirect needs no body from the page), the operation key the first send minted and, once the
 * person verified, the ticket. Personal data: it lives at most as long as the challenge, or the ticket when that outlasts
 * it, and goes with the person. Never sent to the browser, a receipt or a log.
 */
export interface HeldAction {
  /** The request id of the first send, the name the browser resumes it under. */
  requestId: string;
  /** The ceremony operation (`/projects/delete`) and the browser method it was sent with. */
  operation: string;
  method: string;
  /** The digest of the raw browser body, keyed by the context's salt, the same as a receipt's. */
  digest: string;
  /** The checked browser fields as JSON, at most 8 KiB. */
  body: string;
  /** The operation key (idempotency header) minted at the first send; the ticket is bound to it. */
  key: string;
  /** The host's challenge id: sent to the verification, never to the browser. */
  challengeId: string;
  /** Whether the challenge asks for a typed phrase. */
  phrase: boolean;
  /** The backend binding it was held under (null without one). */
  binding: string | null;
  /** When the held record lapses: the challenge's expiry, or the ticket's when that is later. */
  expiresAt: number;
  /**
   * The verified ticket, spent by one send, and until when it is good. `resumeOnly` on one the access policy's refusal gave
   * back: only the resume sends it.
   */
  ticket?: { value: string; expiresAt: number; resumeOnly?: true };
  /** How many fresh challenges in a row a resume with a ticket was answered with (`changed`, `stale`, `expired`). */
  loops: number;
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
  /**
   * A held step-up proof, the binding it was held under (null without one), and whether it was spent. `purpose` is
   * `accountChange` for a proof begun for an account change (Tasselli 0.36), which only an account change write sends;
   * `action` is the challenge of the confirmable write a proof was made for (Tasselli 0.39), which only its verification sends.
   */
  stepUp?: { token: string; expiresAt: number; used?: boolean; binding?: string | null; purpose?: 'accountChange'; action?: string };
  elevatedUntil?: number;
  freshProof?: number;
  loginRetry?: Record<string, unknown> & { expiresAt: number };
  /** The backend request id of the login step in progress, kept while the same step is repeated, and the digest of the body it last went out with. */
  loginStep?: { key: string; requestId: string; expiresAt: number; digest?: string; cancelNonce?: string };
  /** Random key of the digests the context keeps of request bodies (receipts, login steps); renewed on rotation. */
  requestSalt?: string;
  refreshRetry?: string;
  flowError?: string;
  /** Why the flow failed, when Tasselli 0.35 says the one factor is a device key of another client. */
  flowErrorReason?: 'factorElsewhere';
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
  /** The confirmable writes waiting for their confirmation: at most 4 per backend binding, the oldest dropped. */
  actionChallenges?: HeldAction[];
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
export const identityContextFields = Object.freeze(['enrollment', 'preferredLocale', 'stepUp', 'elevatedUntil', 'freshProof', 'oidcOutcome', 'emailConfirmation', 'actionChallenges'] as const);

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
  /**
   * Lifetime of a context and of its cookie. Defaults to 30 days. The Kit's stores delete the record of a browser without
   * a session sooner, 4 hours after its last write.
   */
  lifetimeMs?: number;
  /**
   * The context cookie's `SameSite`: `lax` (default) or `none`. `none` lets cross-site frames and requests carry the
   * session; use it only for an app embedded in another site's frame. The cookie stays `Secure` and `HttpOnly`, and
   * the OIDC flow cookie is the same under both.
   */
  contextCookie?: { sameSite?: 'lax' | 'none' };
}

export interface ContextOpenOptions {
  /**
   * Read-only open mode, for an answer that never carries the request's cookies (a realtime upgrade answered from a
   * handle without `resolve`). The context may still be stored under the same id with the same cookie (a refresh), but
   * anything that would need a cookie change (a rotation, a discarded record, a changed browser-session flag, a record
   * not stored before) answers 401 `Bff.SignInRequired` before anything is written.
   */
  cookieless?: boolean;
}

export interface ContextLayer<Product> {
  /**
   * Opens this browser's context, runs `action`, then seals and stores it when it changed. A GET or HEAD request of a
   * browser with a stored context opens it without waiting: calls of one browser run side by side, and a call that
   * changed the context stores it under a per-browser lock of this process, merged with what other calls stored
   * meanwhile. Two calls that changed the same field to different values (other than the backend cookies and CSRF
   * token, where the stored one wins) answer 409 `Bff.ContextConflict`, as does a write that loses to another process.
   * Any other request, and a new browser, holds the lock for the whole action, so its calls run one after the other.
   * A new browser gets its cookie once its context is stored, or when its CSRF token is handed out (`csrfToken`),
   * which stores nothing. Its id is fixed once per request (per `event.cookies` object), so parallel server loads of
   * one request open the same context in turn; pass the request's own `cookies`, never one shared between requests or
   * kept beyond one, since calls on the same `cookies` object share the new browser's id and its record. The cookie is
   * a browser-session cookie while a backend cookie in the context has no expiry.
   */
  withContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>, options?: ContextOpenOptions): Promise<T>;
  /**
   * Stores the context now, before an upstream call whose outcome must survive a crash. In a call opened side by side
   * (a GET or HEAD request), a field this call and another changed since it opened answers 409 `Bff.ContextConflict`,
   * even when both changed it to the same value, so two calls never both claim the same one-time state.
   */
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
// The names and addresses of this machine, as URL spells a hostname: 127.0.0.0/8 and ::1.
const localHost = /^(?:(?:[a-z0-9-]+\.)*localhost|127(?:\.[0-9]{1,3}){3}|\[::1\])$/;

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
  /** The CSRF tokens of the id the browser presented, one for each state key; none for a new browser. */
  presentedCsrf: readonly string[];
  /** Opened by an id the request named outside the context cookie: it never follows the cookie. */
  presented: boolean;
  /** Opened without the lock (a GET or HEAD request of a stored context): other calls may store meanwhile. */
  shared: boolean;
  /** This call holds the browser's lock now. */
  holding: boolean;
  /** The cookie moved to `id` after `snapshot` was read (a rotation by another call of the request). */
  moved: boolean;
  /** Opened in the read-only mode: no write that needs a cookie change. */
  cookieless: boolean;
  /** The id the browser presented when this call opened it (or followed to); a rotation or a write never changes it. */
  opened: string;
  /** A staged checkpoint not stored yet: stored before the next backend send, or when the call ends. */
  due: boolean;
  /** The session ended in this call (a sign-out): its rotation is stored even when another process wrote meanwhile. */
  ended: boolean;
  /** The call only looks: what lapsed is not stored as a change by itself. */
  looks?: true;
  /** What runs once the context is stored and the lock released. */
  after: (() => Promise<void>)[];
  /** What runs when the call fails and its result is lost. */
  failed?: (() => void)[];
  /** The id the next rotation moves to, minted ahead so its store could start; never disclosed before the rotation. */
  next?: string;
}

// The queue for a browser's lock: its last call, and when the lock last passed on.
interface Lock {
  tail: Turn | undefined;
  since: number;
}

// One call in that queue.
interface Turn {
  /**
   * Fulfilled when the call leaves the queue. Workers reject it for every other request once the request of this call has
   * ended (from compatibility date 2024-10-14 on): nothing more of the call runs, so it has left as well.
   */
  done: Promise<void>;
  /** The nearest call in front that may still be in the queue; undefined once this one has the lock. */
  before: Turn | undefined;
  /** The call released the lock or gave up. One whose request ended never gets to say so. */
  over: boolean;
}

// The least a call waits for the ones in front of it: that a request ended long ago shows only once its call is waited for.
const noticeMs = 1_000;

function failure(event: RequestEvent, operation: string, error: unknown): never {
  const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
  const name = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
  console.error(`[trace ${traceId}] Context ${operation} failed: ${String(name)}`);
  throw new AppError('Bff.ContextUnavailable', 503);
}

// A backend cookie without an expiry lives for the browser session (a login without "remember me"); the context
// cookie that leads to it must not outlive that session either.
const transientJar = (context: KitContext<unknown>) => Object.values(context.cookies).some((cookie) => cookie.expiresAt === undefined);

// How long the store keeps the record of a browser without a session after its last write. Every flow the Kit holds for
// one lasts minutes, and what the backend ties to its binding an hour at most (a sign-in link by email).
const withoutSessionMs = 4 * 3_600_000;
// What such a record may lose: what the next call makes anew, what is of use only with a session or a flow, why the last
// flow failed, and the last subject, which a product needs for state it kept (and that state keeps the record). Any other
// field keeps the record until its own end; without one, or when this layer does not know it, for the store's usual time.
const replaceable = new Set(['schema', 'expiresAt', 'bindingId', 'backendCsrf', 'backendCsrfAt', 'requestSalt', 'refreshRetry', 'elevatedUntil', 'freshProof', 'preferredLocale', 'subject', 'flowError', 'flowErrorReason', 'authReturnExpiresAt', 'accessRefused', 'rotation']);

const conflict = () => new AppError('Bff.ContextConflict', 409);
// A cookieless open cannot set a cookie, so a write that needs one is refused as a missing sign-in.
const cookieRequired = () => new AppError('Bff.SignInRequired', 401);

const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Own members only, written as own data properties: a stored record is parsed JSON, where `__proto__`, `constructor`
// or `prototype` are ordinary keys. Read through `own` and written through `put`, such a key stays a member of its
// object and never reaches a prototype.
const own = (object: Record<string, unknown>, key: string): unknown => (Object.hasOwn(object, key) ? object[key] : undefined);
const put = (object: Record<string, unknown>, key: string, value: unknown) => {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
};
const keysOf = (...objects: Record<string, unknown>[]) => new Set(objects.flatMap((object) => Object.keys(object)));

// Structural equality of JSON values; key order and absent-versus-undefined members do not count.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((item, index) => same(item, (b as unknown[])[index]));
  const left = Object.entries(a).filter(([, value]) => value !== undefined);
  const right = Object.keys(b).filter((key) => own(b as Record<string, unknown>, key) !== undefined);
  return left.length === right.length && left.every(([key, value]) => same(value, own(b as Record<string, unknown>, key)));
}

// Fields where, when this call and a stored write both changed them, the stored value wins: the backend session
// (`cookies`, merged per cookie) and what is bound to it. Every exchange that issues them (bind, refresh, login,
// logout) stores its outcome under the lock, so a stored change this call did not see answers a later exchange than
// the one this call's credentials came from.
const storedWins = new Set(['bindingId', 'backendCsrf', 'backendCsrfAt', 'accessRefused']);

/**
 * Three-way merge of a record: what this call changed since `base` is applied to what is stored now. A field only one
 * side changed takes that side; plain objects merge member by member. A field both changed takes the stored value for
 * the backend session, is kept when both agree (unless `claim`), and is a conflict otherwise.
 */
function mergeRecord(base: Record<string, unknown>, ours: Record<string, unknown>, theirs: Record<string, unknown>, claim: boolean): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const key of keysOf(base, ours, theirs)) {
    const [b, o, t] = [own(base, key), own(ours, key), own(theirs, key)];
    const value = key === 'cookies' ? mergeJar(b, o, t) : mergeValue(b, o, t, claim, storedWins.has(key));
    if (value !== undefined) put(merged, key, value);
  }
  return merged;
}

function mergeValue(base: unknown, ours: unknown, theirs: unknown, claim: boolean, stored: boolean): unknown {
  if (same(ours, base)) return theirs;
  if (same(theirs, base)) return ours;
  if (stored) return theirs;
  if (!claim && same(ours, theirs)) return ours;
  if (isPlain(base) && isPlain(ours) && isPlain(theirs)) {
    const merged: Record<string, unknown> = {};
    for (const key of keysOf(base, ours, theirs)) {
      const value = mergeValue(own(base, key), own(ours, key), own(theirs, key), claim, false);
      if (value !== undefined) put(merged, key, value);
    }
    return merged;
  }
  throw conflict();
}

// Puts `source` into `target`, keeping every object and array `target` holds where `source` has one of the same kind,
// so a reference the running action holds (`context.product`, a flow) sees the merged value instead of going stale.
// Kept means the same slot, not the same entity: `context.pending` stays the object the action holds even when another
// call stored a different flow there, so compare a flow by its values (as the Kit does), never by identity. A frozen,
// sealed or otherwise non-extensible object is replaced instead.
function settle(target: unknown, source: unknown): unknown {
  if (!target || typeof target !== 'object' || !Object.isExtensible(target) || Object.isSealed(target)) return source;
  if (Array.isArray(target) && Array.isArray(source)) {
    const items = source.map((item, index) => settle(target[index], item));
    target.splice(0, target.length, ...items);
    return target;
  }
  if (isPlain(target) && isPlain(source)) {
    for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
    for (const [key, value] of Object.entries(source)) put(target, key, settle(own(target, key), value));
    return target;
  }
  return source;
}

// Per cookie name: a cookie only this call changed (set, replaced or deleted by an answer it received) is applied; a
// cookie both changed keeps the stored one, which a locked exchange wrote after this call's credentials were read.
function mergeJar(base: unknown, ours: unknown, theirs: unknown): Record<string, BackendCookie> {
  const [b, o, t] = [base, ours, theirs].map((jar) => (isPlain(jar) ? jar : {})) as Record<string, BackendCookie>[];
  const merged: Record<string, BackendCookie> = {};
  for (const name of keysOf(b!, o!, t!)) {
    const [bc, oc, tc] = [own(b!, name), own(o!, name), own(t!, name)];
    const cookie = same(oc, bc) ? tc : same(tc, bc) ? oc : tc;
    if (cookie !== undefined) put(merged, name, cookie);
  }
  return merged;
}

export function createContextLayer<Product = null>(options: ContextOptions<Product>): ContextLayer<Product> {
  const product = (options.product ?? noProduct) as Readonly<ProductContextDefinition<Product>>;
  const lifetime = options.lifetimeMs ?? 30 * 86_400_000;
  // The context cookie counts it in whole seconds.
  if (!Number.isFinite(lifetime) || lifetime < 1000) throw new TypeError('lifetimeMs must be a finite number of milliseconds, at least 1000.');
  const sameSite: unknown = options.contextCookie?.sameSite === undefined ? 'lax' : options.contextCookie.sameSite;
  if (sameSite !== 'lax' && sameSite !== 'none') throw new TypeError("contextCookie.sameSite must be 'lax' or 'none'.");
  // The per-browser lock of this process, by browser id.
  const locks = new Map<string, Lock>();
  let waitLimitMs = 180_000;
  const open = new WeakMap<KitContext<Product>, OpenContext>();

  // The store as the layer uses it, by browser id: every call gives it the name of the record instead.
  const digest = digestStores.get(options.store);
  const named = digest?.store ?? options.store;
  const nameOf = (id: string) => recordName(id, digest?.prefix);
  const store: ContextStore = {
    read: async (id) => named.read(await nameOf(id)),
    write: async (id, sealed, expectedVersion) => named.write(await nameOf(id), sealed, expectedVersion),
    rotate: async (fromId, toId, sealed, expectedVersion) => named.rotate(await nameOf(fromId), await nameOf(toId), sealed, expectedVersion),
    remove: async (id) => named.remove(await nameOf(id)),
  };

  const storeSettings = (event: RequestEvent) => {
    const { store: settings, publicOrigin } = options.config(event);
    // A single-node store behind settings that declare a shared one would let instances diverge: refused.
    if (!settings || (settings.kind === 'shared' && options.store.singleNode)) throw new AppError('Bff.InvalidConfiguration', 503);
    if (options.store.development && !localHost.test(new URL(publicOrigin).hostname)) {
      console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Invalid configuration: developmentContextStore works only with a public origin on this machine, such as https://localhost:5173`);
      throw new AppError('Bff.InvalidConfiguration', 503);
    }
    return settings;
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

  // The records this layer read or stored during one request (per `event.cookies` object), by id: the parallel loads
  // of one render read the store once. A shared open (a GET or HEAD read) starts from it for a few seconds; a locked open
  // reads the store again unless the id was minted by this request, which no other request knows yet; a merge always reads
  // the store.
  const seen = new WeakMap<RequestEvent['cookies'], Map<string, SharedRead<StoredContext | null>>>();
  const recordsOf = (event: RequestEvent) => {
    let records = seen.get(event.cookies);
    if (!records) seen.set(event.cookies, (records = new Map()));
    return records;
  };
  // The CSRF tokens computed during one request, by id and key: the parallel loads of one render compute one.
  const tokens = new WeakMap<RequestEvent['cookies'], Map<string, Promise<string>>>();
  const csrfOf = (event: RequestEvent, id: string, key = storeSettings(event).key): Promise<string> => {
    let known = tokens.get(event.cookies);
    if (!known) tokens.set(event.cookies, (known = new Map()));
    let token = known.get(`${id} ${key}`);
    if (!token) known.set(`${id} ${key}`, (token = csrfTokenFor(key, id)));
    return token;
  };
  // What a page of this browser may send: its token under the state key, and under the previous one while it is set, since a
  // page opened before the key changed holds that one.
  const presentedTokens = (event: RequestEvent, id: string): Promise<string[]> => {
    const { key, previousKey } = storeSettings(event);
    return Promise.all([key, ...(previousKey === undefined ? [] : [previousKey])].map((stateKey) => csrfOf(event, id, stateKey)));
  };
  const remember = (event: RequestEvent, id: string, stored: StoredContext | null) => void recordsOf(event).set(id, { answer: Promise.resolve(stored), at: Date.now() });

  const browserId = (event: RequestEvent): { id: string; known: boolean } => {
    const current = event.cookies.get(storeSettings(event).contextCookie);
    if (current && browserIdPattern.test(current)) return { id: current, known: true };
    let id = minted.get(event.cookies);
    if (id === undefined) {
      minted.set(event.cookies, (id = randomToken()));
      // A new id has no record: nothing to read until this request stores one.
      remember(event, id, null);
    }
    return { id, known: false };
  };

  const fresh = (): KitContext<Product> => ({ schema: 1, expiresAt: Date.now() + lifetime, cookies: {}, product: product.initial() });

  const rotateContext = (_event: RequestEvent, context: KitContext<Product>) => {
    const state = open.get(context);
    context.rotation = state?.next ?? randomToken();
    if (state) {
      delete state.next;
      // A later rotation (a sign-in after a sign-out in one call) stores its session the usual way.
      state.ended = false;
    }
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

  async function read(event: RequestEvent, id: string): Promise<StoredContext | null> {
    let stored: StoredContext | null;
    try {
      stored = await store.read(id);
    } catch (error) {
      failure(event, 'read', error);
    }
    remember(event, id, stored);
    return stored;
  }

  // The record this request last read or stored under `id` a few seconds ago at most, or one read now, shared by the calls
  // that ask meanwhile.
  function cachedRead(event: RequestEvent, id: string): Promise<StoredContext | null> {
    const records = recordsOf(event);
    const known = records.get(id);
    if (known && shareable(known)) return known.answer;
    const reading = { answer: read(event, id) };
    records.set(id, reading);
    reading.answer.catch(() => {
      if (records.get(id) === reading) records.delete(id);
    });
    return reading.answer;
  }

  async function load(event: RequestEvent, id: string, stored?: StoredContext | null): Promise<{ context: KitContext<Product>; version: number | null; discarded: boolean; stored: boolean }> {
    if (stored === undefined) stored = await read(event, id);
    if (!stored) return { context: fresh(), version: null, discarded: false, stored: false };
    let value: Partial<KitContext<Product>>;
    try {
      const { key, previousKey } = storeSettings(event);
      value = (await unseal(key, id, stored.sealed, previousKey)) as Partial<KitContext<Product>>;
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
    if (context.actionChallenges) {
      context.actionChallenges = context.actionChallenges.filter((held) => held.expiresAt > now);
      if (!context.actionChallenges.length) delete context.actionChallenges;
    }
    for (const [name, cookie] of Object.entries(context.cookies)) if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) delete context.cookies[name];
  }

  const recordOf = (context: KitContext<Product>) => {
    const record = { ...context };
    delete record.rotation;
    return record;
  };
  const textOf = (context: KitContext<Product>) => JSON.stringify(recordOf(context));

  // How the session functions on this layer find a session. Without them the layer cannot tell, and no record is short.
  const views: SessionView[] = [];

  // Whether a new browser would read the same product state, so that nothing is lost with it.
  const asRead = (state: unknown) => validated((JSON.parse(JSON.stringify({ state })) as { state?: unknown }).state);
  const untouched = (state: unknown) => same(asRead(state), asRead(product.initial()));

  // How long the store must keep the record as it is now, or undefined for the store's usual time: that is for a session,
  // for product state and for anything without an end of its own. Any other record is kept for hours, and longer when
  // something in it lasts longer.
  function lifetimeOf(event: RequestEvent, context: KitContext<Product>): number | undefined {
    if (!views.length || views.some((view) => view.signedIn(event, context as KitContext<unknown>))) return undefined;
    const now = Date.now();
    let until = now + withoutSessionMs;
    const lasts = (expiresAt: unknown) => void (until = Math.max(until, typeof expiresAt === 'number' ? expiresAt : Infinity));
    for (const [name, value] of Object.entries(context)) {
      if (value === undefined || replaceable.has(name)) continue;
      if (name === 'product' || name === 'heldProduct') {
        if (!untouched(value)) return undefined;
      } else if (name === 'authReturn') lasts(context.authReturnExpiresAt);
      else if (name === 'cookies') {
        for (const [cookie, { expiresAt }] of Object.entries(context.cookies)) if (!views.some((view) => view.bindingCookie === cookie)) lasts(expiresAt);
      } else for (const item of Array.isArray(value) ? value : [value]) lasts((item as { expiresAt?: unknown } | null)?.expiresAt);
    }
    return Number.isFinite(until) ? until - now : undefined;
  }

  // Seals the record for `id`, with a note of how long the store keeps it when that is not its usual time.
  async function sealRecord(event: RequestEvent, context: KitContext<Product>, id: string, text: string): Promise<Uint8Array> {
    const kept = lifetimeOf(event, context);
    const sealed = await seal(storeSettings(event).key, id, text);
    if (kept !== undefined) recordLifetimes.set(sealed, kept);
    return sealed;
  }

  // A record is written only when it changed, so requests that only look (crawlers, health checks, a state read)
  // leave no record behind. Answers the text to store, or undefined when nothing changed.
  const changed = (context: KitContext<Product>, state: OpenContext): string | undefined => {
    const text = textOf(context);
    if ((context.rotation ?? state.id) !== state.id) return text;
    if (text === state.snapshot) return undefined;
    if (state.looks) {
      const read = JSON.parse(state.snapshot) as KitContext<Product>;
      expire(read);
      if (JSON.stringify(read) === text) return undefined;
    }
    return text;
  };

  // Waits for the browser's lock; the returned function releases it. A call gives up when one holder keeps the lock for
  // longer than any call of the Kit can take: it answers 503 and leaves the queue, and the holder keeps the lock.
  async function acquire(event: RequestEvent, id: string): Promise<() => void> {
    const lock: Lock = locks.get(id) ?? { tail: undefined, since: 0 };
    locks.set(id, lock);
    let finish!: () => void;
    const turn: Turn = { done: new Promise<void>((resolve) => (finish = resolve)), before: lock.tail, over: false };
    lock.tail = turn;
    // A call that gives up can be the last of the queue while the holder is still in it: the entry goes with the holder.
    const leave = () => {
      turn.over = true;
      finish();
      while (lock.tail?.over) lock.tail = lock.tail.before;
      if (!lock.tail) locks.delete(id);
    };
    const soonest = Date.now() + noticeMs;
    while (turn.before) {
      if (!(await leaves(turn.before, lock, soonest))) {
        leave();
        return failure(event, 'lock', { code: 'ELOCKWAIT' });
      }
      // Not the lock yet: the call in front may have left while it waited itself, behind the holder.
      turn.before = turn.before.before;
    }
    lock.since = Date.now();
    return () => {
      lock.since = Date.now();
      leave();
    };
  }

  // Whether the call of `turn` leaves the queue before the one holder of the lock has kept it for the limit, or before
  // `soonest` when that is later.
  function leaves(turn: Turn, lock: Lock, soonest: number): Promise<boolean> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const check = () => {
        const left = Math.max(lock.since + waitLimitMs, soonest) - Date.now();
        if (left > 0) timer = setTimeout(check, Math.min(left, 3_600_000));
        else resolve(false);
      };
      check();
      const gone = () => {
        clearTimeout(timer);
        resolve(true);
      };
      turn.done.then(gone, gone);
    });
  }

  // Runs `section` holding the lock of the id the request's cookie names now: when another call of the request rotated
  // the context meanwhile, this call follows it to the new id.
  async function withLock<T>(event: RequestEvent, state: OpenContext, section: () => Promise<T>): Promise<T> {
    for (;;) {
      const id = state.id;
      const release = await acquire(event, id);
      if (!state.presented) {
        const now = browserId(event);
        if (now.known && now.id !== id) {
          release();
          state.id = now.id;
          state.known = true;
          state.moved = true;
          continue;
        }
      }
      state.holding = true;
      try {
        return await section();
      } finally {
        state.holding = false;
        release();
      }
    }
  }

  // Under the lock: takes into `context` what other calls stored since it was read, keeping what this call changed.
  // A record that went away meanwhile (rotated or removed by another request, expired, unreadable) is never written
  // again under this id: 409.
  async function rebase(event: RequestEvent, context: KitContext<Product>, state: OpenContext, claim: boolean): Promise<void> {
    const stored = await read(event, state.id);
    if (!state.moved && (stored?.version ?? null) === state.version) return;
    const theirs = await load(event, state.id, stored);
    if (!theirs.stored || theirs.discarded) throw conflict();
    // Every side drops what lapsed, so an expiry is never taken for a change.
    const base = JSON.parse(state.snapshot) as KitContext<Product>;
    expire(base);
    expire(context);
    const stale = JSON.stringify(theirs.context);
    expire(theirs.context);
    const merged = mergeRecord(base as unknown as Record<string, unknown>, recordOf(context) as unknown as Record<string, unknown>, theirs.context as unknown as Record<string, unknown>, claim);
    // Merged into the live objects: the action may hold `context.product` or a flow across a session call.
    const rotation = context.rotation;
    settle(context, merged);
    if (rotation !== undefined) context.rotation = rotation;
    state.version = theirs.version;
    state.snapshot = stale;
    state.stored = true;
    state.moved = false;
    state.transient = transientJar(theirs.context);
  }

  // Seals and stores the record under the version this call holds; false when another writer stored first. `snapshot`
  // is the text of the context as it is now, so nothing may run between taking it and this call.
  async function write(event: RequestEvent, context: KitContext<Product>, state: OpenContext, snapshot = textOf(context)): Promise<boolean> {
    const target = context.rotation ?? state.id;
    // Checked before anything is sealed or stored: a refused write leaves the store as it was.
    if (state.cookieless && (target !== state.id || !state.known || !state.stored || transientJar(context) !== state.transient)) throw cookieRequired();
    let version: number | false;
    let sealed: Uint8Array;
    try {
      sealed = await sealRecord(event, context, target, snapshot);
      version = target === state.id ? await store.write(target, sealed, state.version) : await store.rotate(state.id, target, sealed, state.version);
    } catch (error) {
      failure(event, 'write', error);
    }
    if (version === false) return false;
    stored(event, context, state, target, sealed, version, snapshot);
    return true;
  }

  // Takes a stored write into the open context: the cookie, the id and version it holds, the request's records.
  function stored(event: RequestEvent, context: KitContext<Product>, state: OpenContext, target: string, sealed: Uint8Array, version: number, snapshot: string) {
    if (target !== state.id) remember(event, state.id, null);
    remember(event, target, { sealed, version });
    const transient = transientJar(context);
    if (target !== state.id || !state.known || transient !== state.transient) setCookie(event, target, transient);
    state.id = target;
    state.version = version;
    state.known = true;
    state.stored = true;
    state.transient = transient;
    state.snapshot = snapshot;
    state.due = false;
    state.ended = false;
    delete context.rotation;
  }

  // Stores an ended session after its write lost to another process (a call of another instance stored the record
  // meanwhile): the old record is removed whatever it holds now, then the ended context is stored under its new id.
  // What the other call stored is dropped on purpose: merging it could bring back the credentials just forgotten.
  async function storeEnded(event: RequestEvent, context: KitContext<Product>, state: OpenContext): Promise<void> {
    context.rotation ??= randomToken();
    const target = context.rotation;
    const snapshot = textOf(context);
    let version: number | false;
    let sealed: Uint8Array;
    try {
      await store.remove(state.id);
      sealed = await sealRecord(event, context, target, snapshot);
      version = await store.write(target, sealed, null);
      // A record of this rotation the lost write left behind (its withdrawal failed): only this call knows the id.
      if (version === false) version = await store.write(target, sealed, (await store.read(target))?.version ?? null);
    } catch (error) {
      failure(event, 'write', error);
    }
    if (version === false) throw conflict();
    stored(event, context, state, target, sealed, version, snapshot);
  }

  // Holding the lock, the version read is the one to write over. A call opened side by side takes the lock now and
  // merges with what was stored meanwhile, retrying a write that lost to another process; a checkpoint (`claim`)
  // never retries and treats any field both changed as a conflict.
  async function persist(event: RequestEvent, context: KitContext<Product>, state: OpenContext, claim = false): Promise<void> {
    const text = changed(context, state);
    if (text === undefined) {
      state.due = false;
      return;
    }
    if (state.holding) {
      if (await write(event, context, state, text)) return;
      if (state.ended && !state.cookieless) return storeEnded(event, context, state);
      throw conflict();
    }
    await withLock(event, state, async () => {
      // Forced only for the record this call opened: after following the cookie to another id, it merges as usual.
      if (state.ended && !state.cookieless && !state.moved) {
        if (await write(event, context, state)) return;
        return storeEnded(event, context, state);
      }
      for (let attempt = 1; ; attempt++) {
        await rebase(event, context, state, claim);
        const merged = changed(context, state);
        if (merged === undefined) return;
        if (await write(event, context, state, merged)) return;
        if (claim || attempt === 3) throw conflict();
      }
    });
  }

  async function run<T>(event: RequestEvent, context: KitContext<Product>, state: OpenContext, action: (context: KitContext<Product>) => Promise<T>): Promise<T> {
    expire(context);
    open.set(context, state);
    try {
      try {
        return await action(context);
      } finally {
        try {
          await persist(event, context, state);
        } catch (error) {
          state.after.length = 0;
          throw error;
        }
        open.delete(context);
      }
    } catch (error) {
      for (const task of state.failed ?? []) task();
      throw error;
    }
  }

  // `presented` opens a stored context by an id the request named outside the context cookie (an OIDC flow cookie):
  // only an existing record `admit` accepts, as the browser that holds its cookie. `locked` holds the lock for the
  // whole action whatever the request method.
  async function openContext<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>, presented?: { id: string; admit: (context: KitContext<Product>) => boolean }, locked = false, cookieless = false): Promise<T> {
    const after: (() => Promise<void>)[] = [];
    try {
      return await openStored(event, action, after, presented, locked, cookieless);
    } finally {
      for (const task of after) await task();
    }
  }

  async function openStored<T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>, after: (() => Promise<void>)[], presented: { id: string; admit: (context: KitContext<Product>) => boolean } | undefined, locked: boolean, cookieless: boolean): Promise<T> {
    const { id, known } = presented ? { id: presented.id, known: true } : browserId(event);
    const method = event.request.method;
    // A read of a stored context opens without the lock: the record is merged under the lock only if the call changed
    // it. A new browser (its first cookie and record), an unreadable record and every other request keep the lock.
    if (!presented && !locked && known && (method === 'GET' || method === 'HEAD')) {
      const loaded = await load(event, id, await cachedRead(event, id));
      if (loaded.stored && !loaded.discarded) {
        const presentedCsrf = await presentedTokens(event, id);
        const state: OpenContext = { id, version: loaded.version, known, stored: true, transient: transientJar(loaded.context), snapshot: JSON.stringify(loaded.context), presentedCsrf, presented: false, shared: true, holding: false, moved: false, cookieless, opened: id, due: false, ended: false, after };
        return run(event, loaded.context, state, action);
      }
    }
    const release = await acquire(event, id);
    let held = true;
    try {
      // An earlier call of the same request moved the cookie to another id (a rotation, or the first cookie of a new
      // browser under a rotated id): this call follows it instead of opening the id it started with.
      if (!presented) {
        const now = browserId(event);
        if (now.known && now.id !== id) {
          release();
          held = false;
          return await openContext(event, action, undefined, locked, cookieless);
        }
      }
      // An id this request minted has no record but what this request stored; any other is read under the lock.
      const loaded = await load(event, id, !presented && minted.get(event.cookies) === id ? await cachedRead(event, id) : undefined);
      if (presented && (!loaded.stored || loaded.discarded || !presented.admit(loaded.context))) throw new AppError('Bff.FlowExpired', 409);
      const context = loaded.context;
      const presentedCsrf = known ? await presentedTokens(event, id) : [];
      const state: OpenContext = { id, version: loaded.version, known, stored: loaded.stored, transient: transientJar(context), snapshot: JSON.stringify(context), presentedCsrf, presented: !!presented, shared: false, holding: true, moved: false, cookieless, opened: id, due: false, ended: false, after };
      if (loaded.discarded) rotateContext(event, context);
      return await run(event, context, state, action);
    } finally {
      if (held) release();
    }
  }

  const withContext = <T>(event: RequestEvent, action: (context: KitContext<Product>) => Promise<T>, options: ContextOpenOptions = {}): Promise<T> =>
    openContext(event, action, undefined, false, options.cookieless === true);

  async function exclusive<T>(event: RequestEvent, context: KitContext<Product>, section: () => Promise<T>): Promise<T> {
    const state = open.get(context);
    if (!state) throw new TypeError('exclusive needs a context opened by withContext.');
    if (state.holding) return section();
    return withLock(event, state, async () => {
      await rebase(event, context, state, false);
      try {
        return await section();
      } finally {
        await persist(event, context, state);
      }
    });
  }

  async function checkpoint(event: RequestEvent, context: KitContext<Product>): Promise<void> {
    const state = open.get(context);
    if (!state) throw new TypeError('checkpoint needs a context opened by withContext.');
    await persist(event, context, state, true);
  }

  // A checkpoint that may wait for the next backend send: holding the lock, no call of this process stores meanwhile
  // and a write of another process makes it fail all the same, so two checkpoints with no send between them are one
  // write. A call opened side by side stores it now.
  async function stage(event: RequestEvent, context: KitContext<Product>): Promise<void> {
    const state = open.get(context);
    if (!state) throw new TypeError('stage needs a context opened by withContext.');
    if (state.holding) state.due = true;
    else await persist(event, context, state, true);
  }

  async function flush(event: RequestEvent, context: KitContext<Product>): Promise<void> {
    const state = open.get(context);
    if (state?.due) await persist(event, context, state, true);
  }

  // Mints the id the next rotation of this call moves to and starts its store (for a Durable Object, its start) beside
  // the backend call that may lead to it. The read only warms the store; its answer is not used.
  function prepareRotation(context: KitContext<Product>) {
    const state = open.get(context);
    if (!state || options.store.singleNode || context.rotation !== undefined || state.next !== undefined) return;
    const next = (state.next = randomToken());
    void Promise.resolve()
      .then(() => store.read(next))
      .catch(() => undefined);
  }

  async function csrfToken(event: RequestEvent, context: KitContext<Product>): Promise<string> {
    const state = open.get(context);
    if (!state) throw new TypeError('csrfToken needs a context opened by withContext.');
    if (!context.rotation && state.shared && !state.holding) {
      // Another call of the request rotated the context and stored it: the cookie names the new id, so does the token.
      const now = browserId(event);
      if (now.known && now.id !== state.id) return csrfOf(event, now.id);
    }
    if (!context.rotation && !state.known) {
      if (state.cookieless) throw cookieRequired();
      // The cookie must name the id the token is bound to; the record waits until something real changes.
      setCookie(event, state.id, state.transient);
      state.known = true;
    }
    return csrfOf(event, context.rotation ?? state.id);
  }

  function matchesCsrf(context: KitContext<Product>, candidate: string): boolean {
    return (open.get(context)?.presentedCsrf ?? []).filter((expected) => constantTimeEqual(candidate, expected)).length > 0;
  }

  function identityEvent(context: KitContext<Product>, event: IdentityEvent, info: IdentityEventInfo = {}) {
    const hook = product.on?.[event];
    const before = context.product;
    // Empty until something decides, also when `initial()` itself throws: an empty slot reads as `initial()`.
    context.product = undefined as Product;
    try {
      context.product = hook ? hook(before, info) : product.initial();
    } catch (error) {
      // A hook that decides nothing keeps nothing: what it was asked about is the state of the previous person.
      context.product = product.initial();
      throw error;
    }
  }

  const layer = { withContext, checkpoint, rotateContext, identityEvent, csrfToken, matchesCsrf, product };
  flowAccess.set(layer, {
    id: (context) => {
      const state = open.get(context as KitContext<Product>);
      return state && (context.rotation ?? state.id);
    },
    openedId: (context) => open.get(context as KitContext<Product>)?.opened,
    open: (event, id, admit, action) => openContext(event, action as (context: KitContext<Product>) => Promise<never>, { id, admit: admit as (context: KitContext<Product>) => boolean }),
  });
  contextLocks.set(layer, {
    recognise: (view) => void views.push(view),
    waitAtLeast: (milliseconds) => void (waitLimitMs = Math.max(waitLimitMs, milliseconds || 0)),
    exclusive: (event, context, section) => exclusive(event, context as KitContext<Product>, section),
    withContext: (event, action) => openContext(event, action as (context: KitContext<Product>) => Promise<never>, undefined, true),
    stage: (event, context) => stage(event, context as KitContext<Product>),
    flush: (event, context) => flush(event, context as KitContext<Product>),
    prepareRotation: (context) => prepareRotation(context as KitContext<Product>),
    afterStored: (context, task) => void open.get(context as KitContext<Product>)?.after.push(task),
    onFailure: (context, task) => {
      const state = open.get(context as KitContext<Product>);
      if (state) (state.failed ??= []).push(task);
    },
    onlyLooks: (context) => {
      const state = open.get(context as KitContext<Product>);
      if (state) state.looks = true;
    },
    end: (context) => {
      const state = open.get(context as KitContext<Product>);
      if (state) state.ended = true;
    },
  });
  return layer;
}
