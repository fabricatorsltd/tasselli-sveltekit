import type { BffEvent } from './event.ts';
import { identityContextFields, type BackendCookie, type ContextLayer, type IdentityEvent, type IdentityEventInfo, type KitContext } from './context.ts';
import { tasselliSession, type CsrfStrategy } from './csrf.ts';
import { accessRefusalError, background, holdRenewal, isPlaceRefusal, notePlace, withoutRenewal, type BackgroundCall } from './internal/access-refusal.ts';
import { AppError, isAppError } from './internal/app-error.ts';
import { continuationCookieName } from './internal/continuation-cookie.ts';
import { contextLocks, type SessionView } from './internal/context-lock.ts';
import { markCopy, refuseOtherCopy } from './internal/copy.ts';
import { headersFrom } from './internal/header-values.ts';
import { identityListeners, type IdentityListener } from './internal/identity-listeners.ts';
import { checkElevationReplay, observedOperation, retryLapsedElevation, retryUndispatchedElevation, singleElevationWrite, shortLimit, type ElevationRecovery, type ElevationReplayGuard, type ElevationRetry, type ObservedOperation, type ShortLimit, type UpstreamOperation } from './internal/send.ts';
import { randomToken } from './internal/crypto.ts';
import { dropRememberedFactor, holdRememberedFactor, readRememberedFactor, rememberedSecretPattern } from './internal/remembered.ts';
import { shareable, type SharedRead } from './internal/shared-read.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import { createTransport, type RouteMatcher, type Transport, type TransportOptions, type UpstreamOptions, type UpstreamResult } from './transport.ts';

// The browser session against the backend: the session strategy carries the backend session (cookies held in the
// sealed context for Tasselli), the CSRF strategy proves writes, and the session functions bind, refresh, sign in,
// read the authentication state and sign out. Every function runs inside `withContext`. Binding and refresh take the
// context layer's per-browser lock, which makes them single-flight per browser in one process (one isolate on
// Workers): a call that waited for the lock finds the outcome another call stored and uses it.

// ---------------------------------------------------------------------------------------------------------------------
// The session strategy port

/** The context fields the session functions own (the backend session, the login in progress, the person's subject). */
export const sessionContextFields = Object.freeze([
  'cookies',
  'bindingId',
  'pending',
  'loginRetry',
  'loginStep',
  'refreshRetry',
  'flowError',
  'flowErrorReason',
  'preferredLocale',
  'authReturn',
  'authReturnExpiresAt',
  'subject',
] as const);

/** Backend paths of the session operations. */
export interface SessionPaths {
  /** GET: binds the browser and answers `{ csrfToken }`. */
  context: string;
  /** POST `{ userId, proof, requestId }`: exchanges a login proof for a session grant. */
  login: string;
  /** POST `{ requestId }`: renews the access credential; answers a grant. */
  refresh: string;
  /** POST, no body: ends this session. */
  logout: string;
  /** POST, no body: ends every session of the person, this one included. */
  revokeAll: string;
  /** POST, no body: ends every other session of the person. */
  revokeOthers: string;
  /** POST `{ proof }`: opens an elevation window on the session. */
  elevate: string;
  /** GET: the authentication state, version 2, in a result envelope. */
  state: string;
  /** GET: the person's live sessions in this application, `{ sessions }` (Tasselli 0.30 and later). */
  sessions?: string;
  /** POST, no body: ends one session of the person, whose id is appended as the last segment (`revoke/{sessionId}`). */
  revokeSession?: string;
}

/** What a strategy knows about the backend session without asking the backend. */
export interface SessionFacts {
  /** The browser holds a backend client binding. */
  bound: boolean;
  /** The browser holds a credential that `refresh` can renew. */
  refreshable: boolean;
  /** When the access credential expires (ms), Infinity when unknown, null when there is none. */
  accessExpiresAt: number | null;
}

export interface SessionStrategy<E extends BffEvent = BffEvent> {
  readonly paths: Readonly<SessionPaths>;
  /** The upstream routes the strategy owns; `createSession` registers them with the transport. */
  readonly routes: readonly RouteMatcher[];
  /**
   * Headers that carry the backend session on an upstream call to `path` (the Cookie header). They must be the same
   * for the same session on every call: the Kit compares them to tell whether another call refreshed, and keys the
   * shared state read of a request on them, so a per-call signature or proof (a DPoP proof, a signed nonce) defeats
   * both and makes every waiting call refresh again.
   */
  requestHeaders(event: E, context: KitContext<unknown>, path: string): HeadersInit | undefined;
  /**
   * Takes the session state the answer of `path` carries (Set-Cookie), on success and failure answers alike. A
   * contract violation throws 502 `Bff.InvalidBackendResponse` and leaves the held state as it was. `bindingChanged`
   * tells the session functions to drop everything bound to the previous binding (the CSRF token and a held proof).
   */
  acceptResponse(event: E, context: KitContext<unknown>, headers: Headers, path: string): { bindingChanged: boolean };
  /** Whether an upstream failure says the binding itself is unusable, recovered by binding again and one retry. */
  bindingRejected(error: AppError): boolean;
  inspect(event: E, context: KitContext<unknown>): SessionFacts;
  /**
   * A value that changes exactly when the backend binding changes (for Tasselli a random id renewed when a login or a
   * new binding replaces the client cookie, not when a refresh reseals it), or null without one. The ceremonies keep its digest with a receipt, so a replay under another binding is refused.
   */
  binding?(event: E, context: KitContext<unknown>): string | null;
  /** Forgets the backend session: its credentials only (an expired session), or everything including the binding. */
  forget(event: E, context: KitContext<unknown>, scope: 'credentials' | 'all'): void;
  /** Called on every identity event, after the Kit's own clears. */
  identityEvent?(event: E, context: KitContext<unknown>, name: IdentityEvent): void;
  /**
   * Whether a held cookie belongs to an external login flow (correlation, nonce, intent) rather than to the session.
   * The ceremonies tie such cookies to the flow that set them. Without it, `tasselliBridgeCookies` decides.
   */
  isBridgeCookie?(name: string): boolean;
  /**
   * The remembered factor a login answer issued (Tasselli 0.34), read from its Set-Cookie: the secret and when it lapses,
   * or undefined when the answer issued none. A cookie that breaks the contract throws 502 `Bff.InvalidBackendResponse`.
   * The strategy never keeps it in the jar; the ceremonies move it into the browser's own cookie, and only from a login.
   */
  takeRememberedFactor?(headers: Headers): { secret: string; expiresAt: number } | undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// sealedContext(): Tasselli cookies kept in the context

export interface SealedContextOptions {
  /** The Tasselli `CookiePrefix`. Defaults to `__Host-tasselli-`. */
  cookiePrefix?: string;
  /**
   * The cookies kept besides the session cookies (access, refresh, client, context, continuation and, from Tasselli
   * 0.33, the provider reauthentication handoff `reauthentication`, under the prefix, always kept): exact names, or
   * anchored patterns (`^...$`). Defaults to `tasselliBridgeCookies`. Every kept
   * cookie must meet the transport contract or the answer is refused (502); any other Set-Cookie is ignored.
   */
  cookies?: readonly (string | RegExp)[];
  /** Paths of the Tasselli session and identity routes; each defaults to the Tasselli route. */
  paths?: Partial<SessionPaths>;
}


export const tasselliSessionPaths: Readonly<SessionPaths> = Object.freeze({
  context: '/auth/session/browser/context',
  login: '/auth/session/browser/login',
  refresh: '/auth/session/browser/refresh',
  logout: '/auth/session/browser/logout',
  revokeAll: '/auth/session/browser/revoke-all',
  revokeOthers: '/auth/session/browser/revoke-others',
  elevate: '/auth/session/browser/elevate',
  state: '/auth/identity/state',
  sessions: '/auth/session/browser/sessions',
  revokeSession: '/auth/session/browser/revoke',
});

/**
 * The bridge cookies Tasselli writes under fixed names whatever its prefix (`__Host-tasselli.oidc.*`,
 * `__Host-tasselli.external.*`) and the ASP.NET Core correlation and nonce cookies, whose names end in a data-protected
 * value. A product without external sign-in passes `cookies: []` to `sealedContext`.
 */
export const tasselliBridgeCookies: readonly RegExp[] = Object.freeze([
  /^__Host-tasselli\.(?:oidc|external)\.[A-Za-z0-9_.-]{1,1024}$/,
  /^\.AspNetCore\.(?:OpenIdConnect\.Nonce|Correlation)\.[A-Za-z0-9_.-]{1,1024}$/,
]);

// Names that would reach an object's prototype; never kept, whatever pattern a product configures.
const reservedNames = new Set(['__proto__', 'constructor', 'prototype']);

// RFC 6265 cookie-name token.
const cookieName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,1024}$/;

const maxCookies = 40;
// Only the sealed strategy identifies its access cookie for lapse replay, and its refresh cookie for single-flight.
const accessCookieName = Symbol('accessCookieName');
const refreshCookieName = Symbol('refreshCookieName');
// And its client cookie, which binds the browser before a sign-in too.
const clientCookieName = Symbol('clientCookieName');
const prefixPattern = /^__Host-[A-Za-z0-9_.]{1,40}-$/;
const pathPattern = /^\/[A-Za-z0-9._~/-]*$/;
// RFC 6265 cookie-octet: no whitespace, double quote, comma, semicolon or backslash.
const cookieValue = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{0,4096}$/;

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function parseSetCookie(line: string, now: number, allowed: (name: string) => boolean): { name: string; cookie: BackendCookie | null } | undefined {
  const [pair = '', ...attributes] = line.split(';');
  const split = pair.indexOf('=');
  if (split < 1) return undefined;
  const name = pair.slice(0, split).trim();
  const value = pair.slice(split + 1).trim();
  if (!allowed(name)) return undefined;
  if (!cookieValue.test(value)) invalid();
  const attrs = new Map<string, string | true>();
  for (const attribute of attributes) {
    const index = attribute.indexOf('=');
    const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
    if (key) attrs.set(key, index < 0 ? true : attribute.slice(index + 1).trim());
  }
  const rawPath = attrs.get('path');
  const path = typeof rawPath === 'string' && rawPath.startsWith('/') ? rawPath : '/';
  if (!attrs.has('secure') || !attrs.has('httponly') || attrs.has('domain') || (name.startsWith('__Host-') && rawPath !== '/')) invalid();
  let expiresAt: number | undefined;
  const expires = attrs.get('expires');
  if (expires !== undefined) {
    expiresAt = typeof expires === 'string' ? Date.parse(expires) : NaN;
    if (!Number.isFinite(expiresAt)) invalid();
  }
  const maxAge = attrs.get('max-age');
  if (maxAge !== undefined) {
    if (typeof maxAge !== 'string' || !/^-?[0-9]{1,10}$/.test(maxAge)) invalid();
    expiresAt = now + Number(maxAge) * 1000;
  }
  if (!value || (expiresAt !== undefined && expiresAt <= now)) return { name, cookie: null };
  return { name, cookie: expiresAt === undefined ? { value, path } : { value, expiresAt, path } };
}

// A tenant id as Tasselli accepts it in `/state?tenantId=`: 1 to 128 UTF-16 units, not blank, no control character, and
// well-formed (under the u flag a surrogate matches only when it is alone).
const tenantIdMax = 128;
const isTenantId = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= tenantIdMax && value.trim() !== '' && !/[\p{Cc}\uD800-\uDFFF]/u.test(value);
// The query `stateQuery` writes: `encodeURIComponent` output only, at most 9 characters for each unit of the id.
const tenantQueryPattern = new RegExp(`^\\?tenantId=[A-Za-z0-9%._~!*'()-]{1,${tenantIdMax * 9}}$`);

// The query of a state read: empty, or `?tenantId=` with the checked id. Throws 400 `Bff.InvalidInput` for another value.
function stateQuery(options: StateReadOptions = {}): string {
  if (options.tenantId === undefined) return '';
  if (!isTenantId(options.tenantId)) throw new AppError('Bff.InvalidInput', 400);
  return `?tenantId=${encodeURIComponent(options.tenantId)}`;
}

/**
 * Keeps the Tasselli session cookies in the sealed context: the browser never sees them. Accepts access, refresh,
 * client, context, continuation and reauthentication (Tasselli 0.33's provider reauthentication handoff), and the `cookies` set (by default the OIDC and runtime bridge cookies
 * `__Host-tasselli.oidc.*`, `__Host-tasselli.external.*` and the ASP.NET Core correlation and nonce cookies); any
 * other Set-Cookie is ignored.
 * Owns the `/auth/session/browser/*` routes and the authentication state route. Needs the context store settings
 * (`sealedContext: true` in the configuration).
 */
export function sealedContext<E extends BffEvent = BffEvent>(options: SealedContextOptions = {}): SessionStrategy<E> {
  const prefix = options.cookiePrefix ?? '__Host-tasselli-';
  if (!prefixPattern.test(prefix)) throw new TypeError('cookiePrefix must start with __Host- and end with a hyphen.');
  const paths = Object.freeze({ ...tasselliSessionPaths, ...options.paths });
  for (const [key, path] of Object.entries(paths)) {
    if (typeof path !== 'string' || !pathPattern.test(path) || path.includes('//')) throw new TypeError(`Session path ${key} must be an absolute path.`);
  }
  const names = { access: `${prefix}access`, refresh: `${prefix}refresh`, client: `${prefix}client`, context: `${prefix}context`, continuation: `${prefix}continuation`, reauthentication: `${prefix}reauthentication` };
  const fixed = new Set<string>(Object.values(names));
  const patterns: RegExp[] = [];
  for (const entry of options.cookies ?? tasselliBridgeCookies) {
    if (typeof entry === 'string') {
      if (!cookieName.test(entry) || reservedNames.has(entry)) throw new TypeError(`"${entry}" is not a cookie name.`);
      fixed.add(entry);
    } else if (entry instanceof RegExp && entry.source.startsWith('^') && entry.source.endsWith('$') && !entry.global && !entry.sticky) {
      patterns.push(entry);
    } else {
      throw new TypeError('An accepted cookie pattern must be anchored with ^ and $ and carry no g or y flag.');
    }
  }
  // A pattern must match the whole name: `^a|b$` is anchored in its text, not in what it matches.
  const whole = (pattern: RegExp, name: string) => pattern.exec(name)?.[0] === name;
  // The remembered factor's cookie is read from a login answer alone and never held in the jar, which every upstream call
  // would send back as a Cookie: a configured cookie name or pattern cannot admit it.
  const rememberedName = `${prefix}rf`;
  const allowed = (name: string) => !reservedNames.has(name) && name !== rememberedName && (fixed.has(name) || patterns.some((pattern) => whole(pattern, name)));
  const exact = (path: string) => new RegExp(`^${escape(path)}$`);
  const routes: RouteMatcher[] = [
    { method: 'GET', path: exact(paths.context) },
    { method: 'POST', path: exact(paths.login) },
    { method: 'POST', path: exact(paths.refresh) },
    { method: 'POST', path: exact(paths.logout), bodyless: true },
    { method: 'POST', path: exact(paths.revokeAll), bodyless: true },
    { method: 'POST', path: exact(paths.revokeOthers), bodyless: true },
    { method: 'POST', path: exact(paths.elevate) },
    // The state read of a tenant's entry (Tasselli 0.34, `access.reason`): one `tenantId` member, percent-encoded.
    { method: 'GET', path: exact(paths.state), query: tenantQueryPattern },
  ];
  // The factor enrollment completions whose answer may carry a raised session's grant (Tasselli 0.32), under the
  // identity routes the state path sits in; with a state path of another shape every completion counts as a change.
  const identityBase = /\/state$/.test(paths.state) ? paths.state.slice(0, -'/state'.length) : null;
  const raisedEnrollment = identityBase === null ? null
    : new RegExp(`^${escape(identityBase)}/factors/(?:totp|passkeys)/enrollment/complete$`);
  if (paths.sessions) routes.push({ method: 'GET', path: exact(paths.sessions) });
  if (paths.revokeSession) routes.push({ method: 'POST', path: new RegExp(`^${escape(paths.revokeSession)}/${guidSegment}$`), bodyless: true });

  return Object.freeze({
    [accessCookieName]: names.access,
    [refreshCookieName]: names.refresh,
    [clientCookieName]: names.client,
    [continuationCookieName]: names.continuation,
    paths,
    routes: Object.freeze(routes),
    requestHeaders(_event: E, context: KitContext<unknown>, path: string) {
      const now = Date.now();
      const value = Object.entries(context.cookies)
        .filter(([name, cookie]) => {
          if (!allowed(name) || (cookie.expiresAt !== undefined && cookie.expiresAt <= now)) return false;
          // What renews the session goes only where the host reads it: no other route, and no log on its way, holds it.
          if (name === names.refresh && path !== paths.refresh && path !== paths.logout) return false;
          const scope = cookie.path ?? '/';
          return scope === '/' || path === scope || path.startsWith(`${scope.replace(/\/$/, '')}/`);
        })
        .map(([name, cookie]) => `${name}=${cookie.value}`)
        .join('; ');
      return value ? { Cookie: value } : undefined;
    },
    acceptResponse(_event: E, context: KitContext<unknown>, headers: Headers, path: string) {
      const lines = headers.getSetCookie();
      if (!lines.length) return { bindingChanged: false };
      const now = Date.now();
      // Applied to a copy, so a rejected answer leaves the jar (and the binding) exactly as it was.
      const jar = { ...context.cookies };
      for (const line of lines) {
        const parsed = parseSetCookie(line, now, allowed);
        if (!parsed) continue;
        if (parsed.cookie) jar[parsed.name] = parsed.cookie;
        else delete jar[parsed.name];
      }
      for (const [name, cookie] of Object.entries(jar)) if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) delete jar[name];
      if (Object.keys(jar).length > maxCookies) invalid();
      const before = context.cookies[names.client]?.value;
      context.cookies = jar;
      // Tasselli writes the client cookie anew with every grant, but only a login rotates the binding inside it;
      // a refresh keeps it (SessionHttpTransport.WriteGrant, InteractiveSessionService.RefreshAsync), and so does the
      // grant of a factor enrollment that raised the session (Tasselli 0.32, RaiseAfterEnrollmentAsync).
      const after = jar[names.client]?.value;
      const bindingChanged = path !== paths.refresh && !raisedEnrollment?.test(path) && before !== after;
      if (bindingChanged) {
        if (after) context.bindingId = randomToken();
        else delete context.bindingId;
      }
      return { bindingChanged };
    },
    takeRememberedFactor(headers: Headers) {
      const now = Date.now();
      let taken: { secret: string; expiresAt: number } | undefined;
      for (const line of headers.getSetCookie()) {
        const parsed = parseSetCookie(line, now, (name) => name === rememberedName);
        if (!parsed?.cookie) continue;
        // Issued with a Max-Age and a secret of 43 URL-safe characters, nothing else.
        if (parsed.cookie.expiresAt === undefined || !rememberedSecretPattern.test(parsed.cookie.value)) invalid();
        taken = { secret: parsed.cookie.value, expiresAt: parsed.cookie.expiresAt };
      }
      return taken;
    },
    // Every accepted cookie but the session cookies: the configured set, or the Tasselli bridge default.
    isBridgeCookie: (name: string) => allowed(name) && !Object.values(names).includes(name),
    bindingRejected(error: AppError) {
      return error.status === 403 && error.code === 'Authentication.ClientRejected';
    },
    inspect(_event: E, context: KitContext<unknown>): SessionFacts {
      const access = context.cookies[names.access];
      return { bound: !!context.cookies[names.client], refreshable: !!context.cookies[names.refresh], accessExpiresAt: access ? (access.expiresAt ?? Infinity) : null };
    },
    binding(_event: E, context: KitContext<unknown>) {
      // The client cookie value changes with every grant, so the binding is a stable id renewed only on a real change.
      if (!context.cookies[names.client]) return null;
      return (context.bindingId ??= randomToken());
    },
    forget(_event: E, context: KitContext<unknown>, scope: 'credentials' | 'all') {
      if (scope === 'all') {
        context.cookies = {};
        delete context.bindingId;
        return;
      }
      for (const name of [names.access, names.refresh, names.context]) delete context.cookies[name];
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The authentication state

/** `deviceKeyApproval` (Tasselli 0.39, RFC 0011): the person approves a code this browser shows, in the app that holds the device key. */
export type SecondFactorMethod = 'totp' | 'passkey' | 'recovery' | 'deviceKeyApproval';

/** Where a remembered factor counts: `zone` only inside the host's listed networks, `anyNetwork` on every address. */
export type RememberFactorScope = 'zone' | 'anyNetwork';

/** `context.pending` while a login waits for its second factor. */
export interface SecondFactorPending {
  kind: 'second-factor';
  /** The Tasselli continuation, sent with the second-factor step. */
  continuation: string;
  methods: SecondFactorMethod[];
  expiresAt: number;
  /** The host offers to remember this device after a TOTP or passkey (Tasselli 0.34), and where the memory counts. */
  rememberFactorScope?: RememberFactorScope;
  [member: string]: unknown;
}

/**
 * The signed-in person as the authentication state (Tasselli state version 2) reports it, without tenants. `userId`,
 * `session.id` and `actor.userId` are the lowercase "D" text of a Guid, as Tasselli's `AuthenticationStateV2` writes
 * them; `password` and `actor` are absent, never null, when Tasselli has none (`WhenWritingNull`).
 */
export interface AuthenticationState<P = unknown> {
  userId: string;
  authority: string;
  session: {
    id: string;
    assurance: string;
    authenticatedAt: string;
    absoluteExpiresAt: string;
    /**
     * The instant after which the host refuses this session whatever the browser does (Tasselli 0.40); absent on an older
     * host. Compare it with `serverTime`, never with the clock of the browser. An idle or revoked session ends earlier.
     */
    endsAt?: string;
    restriction: { kind: string; expiresAt: string | null } | null;
    elevation: { assurance: string; method: string; expiresAt: string } | null;
  };
  degradedRecovery: boolean;
  factors: { password: boolean; totp: boolean; passkeys: number; recoveryCodes: boolean };
  /**
   * `factorElsewhere` (Tasselli 0.35) is present, and true, only in a SetupRequired session whose one factor is a device
   * key of another client, a native app: no factor can be enrolled here, and the person finishes in that app.
   * `recoveryReplacement` (the Tasselli release after 0.40.0) is present, and true, only in a session opened with a recovery
   * code that may replace a lost factor.
   */
  mfa: { required: boolean; setupRequired: boolean; enforceFrom: string | null; allowedFactors: string[]; factorElsewhere?: true; recoveryReplacement?: true };
  password?: { changeRequired: boolean; policy: { minimumLength: number; maximumLength: number; minimumCharacterClasses: number } };
  loginMethods: string[];
  stepUp: { assurance: string; methods: string[] };
  reauthentication: { password: boolean; providers: string[] };
  /** The staff member acting, in an impersonation session. */
  actor?: { userId: string };
  /**
   * What the access policy says about this request (Tasselli 0.34, `AddTasselliAccess`); absent without it. `zone` is the
   * host zone the request address is inside, null outside every zone. `reason` names why the policy refuses this
   * session's entry to the tenant the state was read for (`outsideZone`, `unknownAddress`, `rule` or `country`), else
   * null. No network or rule detail is ever present.
   */
  access?: {
    zone: { id: string; displayName: string } | null;
    reason: string | null;
    /**
     * The remembered factor (Tasselli 0.34, only with `RememberedFactor`): `active` is true when this session was admitted by
     * one, or this browser presents a grant of the person that is still good; `expiresAt` is the grant's end (null when the
     * host cannot name it) and `scope` where it counts (null when inactive or unknown).
     */
    rememberedFactor?: { active: boolean; expiresAt: string | null; scope: RememberFactorScope | null };
    /** The relaxations a login from this address would get now (`rememberedFactor`); an empty list when none applies here. */
    relaxations?: string[];
  };
  /**
   * What this host can do beyond the base contract (Tasselli 0.34): `actionConfirmation` is true only when the host
   * registered action confirmation and its guard middleware, so a confirmable write may be sent before the person
   * confirms. `idempotencyKey` (the Tasselli release after 0.40.0) is present only when the host keeps idempotency keys, so
   * its marked endpoints answer a repeat with the first outcome; an endpoint it does not mark ignores the key. Absent on an
   * older host, or one with neither. Any other member is dropped.
   */
  features?: { actionConfirmation: boolean; idempotencyKey?: true };
  /**
   * The account change rule of this subject (Tasselli 0.36, RFC 0010), present only in `FreshFactor` mode: a password
   * change, a factor enrollment, a factor removal and new recovery codes each need a step-up begun with
   * `purpose: 'accountChange'` just before. `removalLevel` is `matchRemoved` (removing a user-verified passkey asks a
   * passkey) or `multiFactor`; `maximumAgeSeconds` is how old that proof may be. Absent in `Session` mode.
   */
  accountChange?: { mode: 'freshFactor'; removalLevel: 'matchRemoved' | 'multiFactor'; maximumAgeSeconds: number };
  /** The host's clock when it read this state (Tasselli 0.40); absent on an older host. */
  serverTime?: string;
  /** The product slot, after the product validator. */
  product: P | null;
}

export type SessionState<P = unknown> =
  | {
      status: 'authenticated';
      identity: AuthenticationState<P>;
      /** The product's view of the checked snapshot (`stateView`), when the session has one; sent to the browser. */
      view?: unknown;
    }
  | {
      status: 'anonymous';
      sessionError?: 'expired-or-revoked';
      /**
       * Why the refresh was refused, when Tasselli's access policy says so: `Authentication.MfaLoginRequired` (Tasselli
       * 0.34, a rule asks for a second factor the session lacks; sign in again with one). Absent for any other end.
       */
      sessionErrorCode?: string;
    }
  | { status: 'second-factor-required'; methods: SecondFactorMethod[]; expiresAt: number; rememberFactorOffered?: true; rememberFactorScope?: RememberFactorScope }
  | {
      status: 'unavailable';
      error: { code: string; status: number; retryAt?: number };
      /** The BFF's clock, in the answer of a read with `renew: false` only. */
      serverTime?: string;
    };

/** What `onUnauthorized` learns of the end: the access policy's code when it refused the refresh (`sessionErrorCode`). */
export interface SessionEnd {
  code?: string;
}

export type LoginOutcome =
  | { status: 'signedIn'; userId?: string }
  | { status: 'secondFactorRequired'; methods: SecondFactorMethod[]; expiresAt: number; rememberFactorOffered?: true; rememberFactorScope?: RememberFactorScope };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const enumName = /^[a-z][A-Za-z0-9]{0,39}$/;
// A Guid as System.Text.Json writes it: the "D" format, lowercase. Any other spelling is not Tasselli's answer.
const guidSegment = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const guidPattern = new RegExp(`^${guidSegment}$`);

function text(value: unknown, max = 200): string {
  if (typeof value !== 'string' || !value || value.length > max) invalid();
  return value;
}
function instant(value: unknown): string {
  if (typeof value !== 'string' || !instantPattern.test(value) || !Number.isFinite(Date.parse(value))) invalid();
  return value;
}
const nullableInstant = (value: unknown) => (value === null || value === undefined ? null : instant(value));
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}
function name(value: unknown): string {
  if (typeof value !== 'string' || !enumName.test(value)) invalid();
  return value;
}
function count(value: unknown, max = 100_000): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) invalid();
  return value as number;
}
function list<T>(value: unknown, item: (value: unknown) => T, max = 32): T[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value.map(item);
}
function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) invalid();
  return value;
}
function guid(value: unknown): string {
  if (typeof value !== 'string' || !guidPattern.test(value)) invalid();
  return value;
}

/**
 * Validates the value of `GET /auth/identity/state` (Tasselli 0.29, version 2) and returns the typed snapshot, the
 * product slot unchecked. Anything else (version 1, a subject that is not a lowercase Guid, an actor that is null or
 * malformed, a missing member of the wrong type) throws 502 `Bff.InvalidBackendResponse`, whose answer names no detail.
 */
export function parseAuthenticationState(value: unknown): AuthenticationState<unknown> {
  return parseState(value);
}

function parseState(value: unknown): Omit<AuthenticationState, 'product'> & { product: unknown } {
  const state = object(value);
  if (state.version !== 2) invalid();
  const session = object(state.session);
  const factors = object(state.factors);
  const mfa = object(state.mfa);
  const stepUp = object(state.stepUp);
  const reauthentication = object(state.reauthentication);
  const restriction = session.restriction == null ? null : object(session.restriction);
  const elevation = session.elevation == null ? null : object(session.elevation);
  const password = state.password === undefined ? undefined : object(state.password);
  const policy = password ? object(password.policy) : undefined;
  return {
    userId: guid(state.userId),
    authority: text(state.authority),
    session: {
      id: guid(session.id),
      assurance: name(session.assurance),
      authenticatedAt: instant(session.authenticatedAt),
      absoluteExpiresAt: instant(session.absoluteExpiresAt),
      ...(session.endsAt === undefined ? {} : { endsAt: instant(session.endsAt) }),
      restriction: restriction ? { kind: name(restriction.kind), expiresAt: nullableInstant(restriction.expiresAt) } : null,
      elevation: elevation ? { assurance: name(elevation.assurance), method: name(elevation.method), expiresAt: instant(elevation.expiresAt) } : null,
    },
    degradedRecovery: flag(state.degradedRecovery),
    factors: { password: flag(factors.password), totp: flag(factors.totp), passkeys: count(factors.passkeys), recoveryCodes: flag(factors.recoveryCodes) },
    mfa: { required: flag(mfa.required), setupRequired: flag(mfa.setupRequired), enforceFrom: nullableInstant(mfa.enforceFrom), allowedFactors: list(mfa.allowedFactors ?? [], name), ...(mfa.factorElsewhere !== undefined && flag(mfa.factorElsewhere) && flag(mfa.setupRequired) ? { factorElsewhere: true as const } : {}), ...(mfa.recoveryReplacement !== undefined && flag(mfa.recoveryReplacement) && flag(state.degradedRecovery) ? { recoveryReplacement: true as const } : {}) },
    ...(password && policy
      ? {
          password: {
            changeRequired: flag(password.changeRequired),
            policy: { minimumLength: count(policy.minimumLength, 4096), maximumLength: count(policy.maximumLength, 4096), minimumCharacterClasses: count(policy.minimumCharacterClasses, 16) },
          },
        }
      : {}),
    loginMethods: list(state.loginMethods, name),
    stepUp: { assurance: name(stepUp.assurance), methods: list(stepUp.methods, name) },
    reauthentication: { password: flag(reauthentication.password), providers: list(reauthentication.providers, (item) => text(item, 64), 64) },
    // Tasselli writes no actor outside an impersonation session; a null one is not its answer.
    ...(state.actor === undefined ? {} : { actor: { userId: guid(object(state.actor).userId) } }),
    ...(state.access === undefined ? {} : { access: parseAccess(state.access) }),
    ...(state.features === undefined ? {} : { features: parseFeatures(state.features) }),
    ...(state.accountChange === undefined ? {} : { accountChange: parseAccountChange(state.accountChange) }),
    ...(state.serverTime === undefined ? {} : { serverTime: instant(state.serverTime) }),
    product: state.product ?? null,
  };
}

// The access member of Tasselli 0.34: a zone by id and display name (its networks are never on the wire) or null, and a
// reason or null. Anything else is not Tasselli's answer.
function parseAccess(value: unknown): NonNullable<AuthenticationState['access']> {
  const access = object(value);
  const zone = access.zone == null ? null : object(access.zone);
  return {
    zone: zone ? { id: text(zone.id, 64), displayName: text(zone.displayName, 80) } : null,
    reason: access.reason == null ? null : name(access.reason),
    ...(access.rememberedFactor == null ? {} : { rememberedFactor: parseRememberedFactor(access.rememberedFactor) }),
    ...(access.relaxations == null ? {} : { relaxations: list(access.relaxations, name, 8) }),
  };
}

const rememberScopes: readonly string[] = ['zone', 'anyNetwork'];

function scope(value: unknown): RememberFactorScope {
  if (typeof value !== 'string' || !rememberScopes.includes(value)) invalid();
  return value as RememberFactorScope;
}

// The remembered factor member of the state (Tasselli 0.34). A session admitted by a grant the host can no longer find
// answers active with no end and no scope, so both may be absent or null, whatever `active` says.
function parseRememberedFactor(value: unknown): NonNullable<NonNullable<AuthenticationState['access']>['rememberedFactor']> {
  const remembered = object(value);
  return { active: flag(remembered.active), expiresAt: nullableInstant(remembered.expiresAt), scope: remembered.scope == null ? null : scope(remembered.scope) };
}

// The features member of Tasselli 0.34: the host's capability flags. Only the ones the Kit reads are kept; a flag it
// reads must be a boolean.
function parseFeatures(value: unknown): NonNullable<AuthenticationState['features']> {
  const features = object(value);
  return {
    actionConfirmation: features.actionConfirmation === undefined ? false : flag(features.actionConfirmation),
    ...(features.idempotencyKey !== undefined && flag(features.idempotencyKey) ? { idempotencyKey: true as const } : {}),
  };
}

// The accountChange member of Tasselli 0.36 (RFC 0010), written only in FreshFactor mode: a null member, another mode,
// an unknown removal level or an age outside 1 to 600 seconds is not Tasselli's answer.
function parseAccountChange(value: unknown): NonNullable<AuthenticationState['accountChange']> {
  const change = object(value);
  if (change.mode !== 'freshFactor' || (change.removalLevel !== 'matchRemoved' && change.removalLevel !== 'multiFactor')) invalid();
  const age = count(change.maximumAgeSeconds, 600);
  if (age < 1) invalid();
  return { mode: 'freshFactor', removalLevel: change.removalLevel, maximumAgeSeconds: age };
}

/** What a session's login recorded: client-supplied text, to be shown as text and never as markup. */
export interface SessionLoginInformation {
  userAgent: string | null;
  deviceName: string | null;
  clientVersion: string | null;
}

/** One live session of the person, as `GET /auth/session/browser/sessions` lists it (Tasselli 0.30 and later). */
export interface SessionListEntry {
  /** The session id, a lowercase Guid: the value `revokeSession` takes. */
  id: string;
  /** `browser` or `native`, or a later profile name. */
  profile: string;
  clientId: string;
  createdAt: string;
  /** The last time the session issued credentials; its creation until the first refresh. */
  lastRefreshedAt: string;
  absoluteExpiresAt: string;
  refreshExpiresAt: string;
  persistent: boolean;
  /** The session that asked: this browser. */
  current: boolean;
  /** A staff impersonation of this account. The staff member is never named. */
  impersonation: boolean;
  loginInformation: SessionLoginInformation | null;
}

export interface SessionList {
  sessions: SessionListEntry[];
}

/** The most sessions Tasselli lists (`InteractiveSessionService.MaximumListedSessions`). */
const maxListedSessions = 100;

// Display text the client supplied at login. Tasselli caps it (user agent 512, device name 100, client version 64) and
// refuses control characters; a value outside that is shown as absent rather than refusing the whole list.
function displayText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') invalid();
  return value.trim() !== '' && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value : null;
}

/**
 * Validates the value of `GET /auth/session/browser/sessions` and returns the typed list. A member of the wrong type,
 * an id that is not a lowercase Guid, more than 100 entries or more than one `current` throws 502
 * `Bff.InvalidBackendResponse`. The login information is display text: an oversized or unprintable value reads as null.
 */
export function parseSessionList(value: unknown): SessionList {
  const sessions = list(object(value).sessions, (item): SessionListEntry => {
    const entry = object(item);
    const login = entry.loginInformation == null ? null : object(entry.loginInformation);
    return {
      id: guid(entry.id),
      profile: name(entry.profile),
      clientId: text(entry.clientId),
      createdAt: instant(entry.createdAt),
      lastRefreshedAt: instant(entry.lastRefreshedAt),
      absoluteExpiresAt: instant(entry.absoluteExpiresAt),
      refreshExpiresAt: instant(entry.refreshExpiresAt),
      persistent: flag(entry.persistent),
      current: flag(entry.current),
      impersonation: flag(entry.impersonation),
      loginInformation: login
        ? { userAgent: displayText(login.userAgent, 512), deviceName: displayText(login.deviceName, 100), clientVersion: displayText(login.clientVersion, 64) }
        : null,
    };
  }, maxListedSessions);
  if (sessions.filter((entry) => entry.current).length > 1 || new Set(sessions.map((entry) => entry.id)).size !== sessions.length) invalid();
  return { sessions };
}

/**
 * The backend path that ends the session `sessionId`: 400 `Bff.InvalidInput` for an id that is not a lowercase Guid,
 * 503 `Bff.InvalidConfiguration` for paths without `revokeSession`.
 */
export function sessionRevokePath(paths: Readonly<SessionPaths>, sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !guidPattern.test(sessionId)) throw new AppError('Bff.InvalidInput', 400);
  if (!paths.revokeSession) throw new AppError('Bff.InvalidConfiguration', 503);
  return `${paths.revokeSession}/${sessionId}`;
}

/** The value of a Tasselli result envelope; anything else is a backend fault (502). */
export function envelopeValue(data: unknown): unknown {
  if (!isObject(data) || data.isSuccess !== true || !('value' in data)) invalid();
  return data.value;
}

// ---------------------------------------------------------------------------------------------------------------------
// The session functions

export interface SessionOptions<Product, State = unknown, E extends BffEvent = BffEvent> {
  layer: ContextLayer<Product, E>;
  /** The product's transport options; the session strategy's routes are added to `routes`. */
  transport: TransportOptions<E>;
  /** Defaults to `sealedContext()`. */
  session?: SessionStrategy<E>;
  /** Defaults to `tasselliSession()`. */
  csrf?: CsrfStrategy;
  /**
   * Called when a refresh fails and the session ended, before the Kit answers 401; the product may record it. It can
   * run for an end that is never stored: when another process wrote the context first (a superseded refresh raced
   * across processes), the request then fails with 409 `Bff.ContextConflict`, so keep it free of outside effects. `end.code`
   * names the access policy's refusal (`Authentication.MfaLoginRequired`, Tasselli 0.34) when the refresh was refused for it.
   */
  onUnauthorized?: (event: E, context: KitContext<Product>, end: SessionEnd) => void | Promise<void>;
  /** Checks the `product` member of the authentication state; undefined rejects the answer (502). */
  stateProduct?: (value: unknown) => State | undefined;
  /**
   * Checks the validated snapshot as a whole, the checked product included: for example that the product's profile
   * belongs to `userId`, or that an `actor` is allowed. False or a throw rejects the answer (502), so nothing
   * authenticated is painted from it.
   */
  stateCheck?: (identity: AuthenticationState<State>) => boolean;
  /**
   * The product's view of the checked snapshot (which factors and providers to offer, whether a security reset is due),
   * sent to the browser as `view` of the authenticated state. Keep it to JSON values; a throw rejects the answer (502).
   */
  stateView?: (identity: AuthenticationState<State>) => unknown;
  /**
   * The person's saved language, read from the checked `product` of the state (and the whole snapshot): a locale, null
   * when unset, undefined when the backend reports none. A locale outside the configured ones counts as null.
   */
  preferredLocale?: (product: State | null, identity: AuthenticationState<State>) => string | null | undefined;
  /** Headers between the browser and the BFF, as the presentation client sends them. `csrf` defaults to `X-App-CSRF`. */
  clientHeaders?: { csrf?: string };
  /**
   * Called when a backend answer replaced or removed the binding, after the strategy accepted its cookies (a rejected
   * answer changes nothing and calls nothing) and after the Kit dropped the CSRF token and a held proof. `path` is the
   * backend path that answered; `bound` is false when the binding is gone. Synchronous, before the answer's body is
   * read. A throw is logged (its code or error name, with the trace id) and the call goes on, since the backend change
   * already happened. A login also renews the binding and reports here before its `signIn` event.
   */
  onBindingChange?: (event: E, context: KitContext<Product>, change: { path: string; bound: boolean }) => void;
  /**
   * Keeps a refresh alive until its outcome is stored, after the answer too, for example `waitUntil` from
   * `cloudflare:workers`. Without it Workers may drop the credentials with the request, and the person signs in again.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export type SignOutReason = 'signOut' | 'revokeAll' | 'securityResetFinished';

/** A one-time step-up proof that an upstream call spends. */
export interface OneTimeProof {
  /** The proof. */
  value: string;
  /** The header that carries it; without one the proof travels in the body (the elevate exchange). */
  header?: string;
  /**
   * The backend binding the proof was held under (`strategy.binding()`, null without one). When the binding at send
   * time differs, nothing is sent and the call answers 409 `Bff.StepUpRequired`. Undefined skips the comparison.
   */
  binding?: string | null;
}

/** Options of a call through the session functions. */
export interface SessionRequestOptions extends UpstreamOptions {
  /**
   * A one-time proof this call spends. It is sent at most once: never on a CSRF or binding recovery, never after a
   * refresh of a lapsed session, never across a binding change. Those cases answer 409 `Bff.StepUpRequired` (the
   * person verifies again); a lost answer reaches the caller as it is. `headers` given here are treated the same way,
   * and so is an `actionTicket` (a confirmable write's ticket): pass the binding it was held under as
   * `proof: { value, binding }` without a header, and the ticket goes out through `actionTicket`.
   */
  proof?: OneTimeProof;
  /**
   * Presents the device's remembered factor (Tasselli 0.34) in the host's header, read from the Kit's own cookie: a primary
   * login step and the forget route. The state read always presents it. Not one-time material, so a recovery repeats it.
   */
  presentRememberedFactor?: boolean;
}

export interface Session<Product, State = unknown, E extends BffEvent = BffEvent> {
  readonly layer: ContextLayer<Product, E>;
  readonly transport: Transport<E>;
  readonly strategy: SessionStrategy<E>;
  /**
   * True when the product checks the snapshot (`stateCheck` or `stateProduct`). The ceremonies then read the state before every
   * signed-in operation and refuse it, as the state is refused, when the state does not name a person. `createSession`
   * always sets it; absent counts as false.
   */
  readonly checksState?: boolean;
  readonly csrf: CsrfStrategy;
  /** An upstream call carrying the backend session, and the CSRF token on writes; a CSRF rejection rebinds and retries once. */
  upstream<T = unknown>(event: E, context: KitContext<Product>, path: string, options?: SessionRequestOptions): Promise<UpstreamResult<T>>;
  /** Makes sure the browser is bound and holds a fresh CSRF token. */
  ensureBinding(event: E, context: KitContext<Product>): Promise<void>;
  /** Renews the access credential with a request id checkpointed before the send, so a retry after a crash reuses it. */
  refresh(event: E, context: KitContext<Product>): Promise<void>;
  /**
   * `refresh`, and a refusal (400, 401, RefreshSuperseded) ends the session as an expiry does (`sessionExpired`,
   * `onUnauthorized`) and answers 401 `Bff.SessionExpired`, with `params.reason` when the access policy refused it
   * (`Authentication.MfaLoginRequired`). Without a refresh credential: 401 `Bff.SignInRequired`.
   */
  renew?(event: E, context: KitContext<Product>): Promise<void>;
  /**
   * An upstream call for a signed-in person: refreshes first when the access credential is missing or expires within
   * 30 seconds, and once after a lapsed session (401 InvalidSession or Unauthorized), then repeats the call unless it
   * spends a proof (`proof`, `headers`), which answers 409 `Bff.StepUpRequired` instead. A refresh that fails ends the
   * session (`sessionExpired`, `onUnauthorized`) and answers 401 `Bff.SessionExpired`.
   */
  authenticatedUpstream<T = unknown>(event: E, context: KitContext<Product>, path: string, options?: SessionRequestOptions): Promise<UpstreamResult<T>>;
  /**
   * A bound GET that refreshes a lapsed session once and repeats the read. `ifNoneMatch` makes it a conditional read
   * on a `conditional` route: a 304 answers `status: 304` with no data.
   */
  call<T = unknown>(event: E, context: KitContext<Product>, path: string, options?: { query?: string; ifNoneMatch?: string; parse?: (data: unknown) => T }): Promise<UpstreamResult<T>>;
  /** Takes a login answer value: signed in, second factor required, or a legacy `{ userId, proof }` to exchange. */
  establishSession(event: E, context: KitContext<Product>, login: unknown): Promise<LoginOutcome>;
  /** Exchanges the held `{ userId, proof }` for a session; repeated with the same request id after a failure. */
  completeSession(event: E, context: KitContext<Product>): Promise<LoginOutcome>;
  /**
   * The authentication state; never throws for backend failures, which answer `unavailable`. `tenantId` asks the host
   * for the access policy's refusal of that tenant's entry (`access.reason`, Tasselli 0.34); a value that is not a tenant
   * id (1 to 128 characters, not blank, no control character, well-formed) throws 400 `Bff.InvalidInput` before anything
   * is sent. `renew: false` never refreshes the session.
   */
  readState(event: E, context: KitContext<Product>, options?: StateReadOptions): Promise<SessionState<State>>;
  /**
   * The signed-in person, or 401 `Bff.SignInRequired` / `Bff.SessionExpired`, 429, the access policy's refusal of this request
   * (403 `Authentication.AccessDenied`, 503 `Authentication.AccessPolicyUnavailable`; the session is kept), or 503
   * `Bff.BackendUnavailable`.
   */
  currentAuth(event: E, context: KitContext<Product>): Promise<AuthenticationState<State>>;
  signOut(event: E, context: KitContext<Product>): Promise<void>;
  /**
   * Ends every session of the person, this one included. When the backend asks for a step-up, use the `revokeAll` of
   * `/elevation` instead, which sends a held proof once.
   */
  revokeAll(event: E, context: KitContext<Product>): Promise<void>;
  /** Ends every other session of the person; with a step-up, the `revokeOthers` of `/elevation`. */
  revokeOthers(event: E, context: KitContext<Product>): Promise<void>;
  /**
   * The person's live sessions in this application (Tasselli 0.30 and later), checked by `parseSessionList`: a bound GET
   * that refreshes a lapsed session once, as `call` does. A host without the route answers 404, which passes as it is.
   */
  listSessions?(event: E, context: KitContext<Product>): Promise<SessionList>;
  /**
   * Ends one session of the person by its id. The current session (the state's `session.id`) is signed out as `signOut`
   * does, through the logout path, and answers `signedOut: true`; any other goes to `revokeSession`. An id that is not a
   * lowercase Guid answers 400 `Bff.InvalidInput` before anything is sent. With a step-up, the `revokeSession` of
   * `/elevation`.
   */
  revokeSession?(event: E, context: KitContext<Product>, sessionId: string): Promise<{ signedOut: boolean }>;
  /**
   * Admits a browser write to a BFF route: an Origin equal to the public origin, no cross-site Sec-Fetch-Site, and the
   * context's CSRF token in the `clientHeaders.csrf` header. Throws 403 `Bff.CsrfRejected` otherwise.
   */
  admitWrite(event: E, context: KitContext<Product>): void;
  /** Forgets the session after the backend ended it (sign-out, revoke-all, a finished security reset) and rotates the context. */
  endSession(event: E, context: KitContext<Product>, reason: SignOutReason): void;
}

/** Options of a state read. */
export interface StateReadOptions {
  /** The tenant whose entry the access policy judges for `access.reason` (Tasselli 0.34), sent as `?tenantId=`. */
  tenantId?: string;
  /**
   * `false`: the read never renews the session, for a page that reads on its own. Once the access credential lapsed the
   * answer is `unavailable` with `Bff.SessionNotRenewed`, and nothing is sent. The session goes on.
   */
  renew?: false;
}

// What a pending login tells the page about remembering this device: the offer and where it would count, or nothing.
const rememberOffer = (pending: SecondFactorPending): { rememberFactorOffered?: true; rememberFactorScope?: RememberFactorScope } =>
  rememberScopes.includes(pending.rememberFactorScope as string) ? { rememberFactorOffered: true, rememberFactorScope: pending.rememberFactorScope } : {};

// How long a read with `renew: false` waits for the host.
const unrenewedLimitMs = 10_000;
const clientTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const secondFactorMethods: readonly SecondFactorMethod[] = ['totp', 'passkey', 'recovery', 'deviceKeyApproval'];
const lapsedCodes = new Set(['Authentication.InvalidSession', 'Authentication.Unauthorized']);
// What the session login answers when the access policy refuses a login whose proof it spent: a Deny (403), a factor
// the person does not have yet (403) and a factor the login did not present (401, sign in again with one).
const loginRefusals = new Set(['Authentication.AccessDenied', 'Authentication.MfaSetupRequired', 'Authentication.MfaLoginRequired']);

/** A 401 that means the access credential lapsed; StepUpRequired and the other 401 codes are not. */
export const sessionLapsed = (error: unknown): error is AppError => isAppError(error) && error.status === 401 && lapsedCodes.has(error.code);

// A refused refresh ends the session; a superseded one means another request already spent this refresh token.
const refreshRefused = (error: unknown): error is AppError =>
  isAppError(error) && (error.status === 400 || error.status === 401 || error.code === 'Authentication.RefreshSuperseded');
// The refusals of a refresh that say why the access policy ended the session (Tasselli 0.34). A Deny or a source block
// answers `Authentication.InvalidSession`, which tells nothing apart from an expiry.
const policyEndCodes = new Set(['Authentication.MfaLoginRequired']);
const policyEnd = (error: unknown): string | undefined =>
  isAppError(error) && error.source === 'backend' && policyEndCodes.has(error.code) ? error.code : undefined;
// The ended session as the state and the 401 say it.
const expiredState = (code: string | undefined): Extract<SessionState, { status: 'anonymous' }> =>
  ({ status: 'anonymous', sessionError: 'expired-or-revoked', ...(code ? { sessionErrorCode: code } : {}) });
const sessionExpiredError = (code: string | undefined) => new AppError('Bff.SessionExpired', 401, code ? { params: { reason: code } } : {});

export function createSession<Product = null, State = unknown, E extends BffEvent = BffEvent>(options: SessionOptions<Product, State, E>): Session<Product, State, E> {
  const { layer } = options;
  refuseOtherCopy('createSession', 'context layer', layer);
  const strategy = options.session ?? sealedContext();
  const accessCookie = (strategy as SessionStrategy<E> & { [accessCookieName]?: string })[accessCookieName];
  const refreshCookie = (strategy as SessionStrategy<E> & { [refreshCookieName]?: string })[refreshCookieName];
  const csrf = options.csrf ?? tasselliSession();
  const transport = createTransport({ ...options.transport, routes: [...options.transport.routes, ...strategy.routes] });
  const paths = strategy.paths;
  // Whether this BFF serves the sign-in approval (Tasselli 0.39): its two routes are among the product's. With a state path
  // of another shape the identity routes are not known, and the method is kept.
  const approvalPath = paths.state.endsWith('/state') ? `${paths.state.slice(0, -'/state'.length)}/login/browser/second-factor/device-key-approval` : undefined;
  const servesApproval = approvalPath === undefined || ['', '/complete'].every((end) => options.transport.routes.some((route) => route.method === 'POST' && route.path.test(approvalPath + end)));
  const clientCsrfHeader = options.clientHeaders?.csrf ?? 'X-App-CSRF';
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(clientCsrfHeader)) throw new TypeError(`"${clientCsrfHeader}" is not a valid header name.`);
  // The layer's per-browser lock; a layer of another make runs the section as it is.
  const lock = contextLocks.get(layer);
  const view: SessionView<E> = {
    signedIn: (event, context) => {
      const facts = strategy.inspect(event, context);
      return facts.refreshable || facts.accessExpiresAt !== null;
    },
    bindingCookie: (strategy as SessionStrategy<E> & { [clientCookieName]?: string })[clientCookieName],
  };
  lock?.recognise(view);
  // The longest call of the Kit: a sign-in on a slow backend (its binding, a login, the exchange of its proof and the
  // state, each up to the time limit) and one call to the slowest route.
  const callMs = options.transport.timeoutMs ?? 30_000;
  lock?.waitAtLeast(4 * callMs + Math.max(callMs, ...options.transport.routes.map((route) => route.timeoutMs ?? 0)) + 30_000);
  const exclusive = <T>(event: E, context: KitContext<Product>, section: () => Promise<T>): Promise<T> =>
    lock ? lock.exclusive(event, context as KitContext<unknown>, section) : section();
  // Every header the strategy sends to `path`, in one string: what a call to it carries for this session.
  const requestKey = (event: E, context: KitContext<Product>, path: string) =>
    JSON.stringify([...headersFrom(strategy.requestHeaders(event, context, path))].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // The credential a refresh spends: when another call changed it, that call refreshed (or signed in or out). For the
  // sealed strategy the refresh cookie's value, whatever its expiry, so an access cookie lapsing while the call waits
  // is never taken for a refresh; for another strategy every header it sends to the refresh path.
  const credentials = (event: E, context: KitContext<Product>) =>
    refreshCookie ? (context.cookies[refreshCookie]?.value ?? '') : requestKey(event, context, paths.refresh);

  // The state reads of one request (per `event.cookies`, shared by the hook and the parallel loads of a render): one
  // answer per credentials until the request sends a write. After a write every read goes to the backend: a write
  // whose answer was lost may still change the state, and a later check must see it. A refresh or a login that
  // succeeds is no such write: it replaces the credentials, and with them the key of the next read. Only a 200 answer
  // that set no cookie is shared, and only for a few seconds: a request that stays open asks again.
  const stateReads = new WeakMap<E['cookies'], { wrote: boolean; reads: Map<string, SharedRead<{ value: unknown } | undefined>> }>();
  const readsOf = (event: E) => {
    let reads = stateReads.get(event.cookies);
    if (!reads) stateReads.set(event.cookies, (reads = { wrote: false, reads: new Map() }));
    return reads;
  };
  const wrote = (event: E) => {
    const reads = readsOf(event);
    reads.wrote = true;
    reads.reads.clear();
  };

  // Ends the flow in progress; an OIDC flow takes the bridge cookies its begin set with it.
  const endPending = (context: KitContext<Product>) => {
    const pending = context.pending;
    if (pending?.kind === 'oidc' && Array.isArray(pending.cookies)) for (const name of pending.cookies) if (typeof name === 'string') delete context.cookies[name];
    delete context.pending;
  };

  const clearIdentity = (context: KitContext<Product>) => {
    for (const field of identityContextFields) delete context[field];
    notePlace(context, false);
  };

  const listeners = new Set<IdentityListener<E>>();

  function emit(event: E, context: KitContext<Product>, name: IdentityEvent, info?: IdentityEventInfo) {
    // A withheld product state is the state the product's hooks decide on.
    if (context.heldProduct !== undefined) {
      context.product = context.heldProduct;
      delete context.heldProduct;
    }
    // The identity change happened whatever a hook does: each one runs, the listeners are told, and only then the first
    // failure reaches the caller.
    let failed: { error: unknown } | undefined;
    for (const hook of [() => layer.identityEvent(context, name, info), () => strategy.identityEvent?.(event, context, name), () => csrf.identityEvent?.(context, name)]) {
      try {
        hook();
      } catch (error) {
        failed ??= { error };
      }
    }
    for (const listener of listeners) {
      try {
        listener(event, context as KitContext<unknown>, name, info ?? {});
      } catch (error) {
        // The identity change already happened; a failing listener is reported and the call goes on.
        const failure = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
        console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Identity listener failed: ${String(failure)}`);
      }
    }
    if (failed) throw failed.error;
  }

  const stepUpRequired = () => new AppError('Bff.StepUpRequired', 409);
  // A call that carries one-time material: sent once, never repeated by a recovery.
  const spendsProof = (request: SessionRequestOptions) => request.proof !== undefined || request.actionTicket !== undefined || [...headersFrom(request.headers).keys()].length > 0;

  // How long after such a refusal the next primary login leaves the remembered factor out: about one sign-in, as long as a
  // login step is held. Kept in the factor's own cookie, so it survives a sign-out, a rotation or an expiry on the way.
  const skipRememberedMs = 5 * 60_000;
  async function skipRememberedFactor(event: E) {
    const store = options.transport.config(event).store;
    const held = await readRememberedFactor(event, store);
    if (store && held) await holdRememberedFactor(event, store, { ...held, skipUntil: Math.min(held.expiresAt, Date.now() + skipRememberedMs) });
  }

  // The session calls the transport's observer names by operation; any other path is a product or ceremony call.
  const operations = new Map<string, UpstreamOperation>([
    [paths.context, 'bind'],
    [paths.login, 'sign_in'],
    [paths.refresh, 'refresh'],
    [paths.elevate, 'step_up'],
    [paths.logout, 'sign_out'],
    [paths.revokeAll, 'sign_out'],
  ]);

  // The session a sign-in in the same browser replaced, as the headers that log it out: in memory only, for the call that
  // signed in.
  const replaced = new WeakMap<KitContext<Product>, Headers>();
  const replacedLogoutMs = 5_000;

  // Logs the replaced session out at the host, which would keep it until it expires. The new session is stored by then and
  // nothing here can touch it: the answer's cookies are not read, and a failure is reported and changes nothing.
  async function endReplaced(event: E, headers: Headers) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new AppError('Bff.BackendUnavailable', 503)), replacedLogoutMs)));
    try {
      const request: UpstreamOptions & ObservedOperation = { method: 'POST', headers, [observedOperation]: 'sign_out' };
      // On a copy of the trace: the answer of the sign-in names the host's trace of the sign-in, not of this call.
      const { trace, ...locals } = event.locals as TraceLocals;
      await Promise.race([transport.upstream({ ...event, locals: { ...locals, ...(trace ? { trace: { ...trace } } : {}) } } as E, paths.logout, request), late]);
    } catch (error) {
      // 401 and 403: the host ended it by itself.
      if (isAppError(error) && (error.status === 401 || error.status === 403)) return;
      const name = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
      console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Logout of the replaced session failed: ${String(name)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function upstream<T>(event: E, context: KitContext<Product>, path: string, request: SessionRequestOptions & ElevationRetry & ElevationReplayGuard & ElevationRecovery & ObservedOperation & BackgroundCall & ShortLimit = {}, retried = false): Promise<UpstreamResult<T>> {
    // A staged checkpoint is stored before anything reaches the backend.
    await lock?.flush(event, context as KitContext<unknown>);
    const write = (request.method ?? 'GET') !== 'GET';
    const headers = headersFrom(request.headers);
    for (const [name, value] of headersFrom(strategy.requestHeaders(event, context, path))) headers.set(name, value);
    const remembered = request.presentRememberedFactor === true || path === paths.state ? (await readRememberedFactor(event, options.transport.config(event).store))?.secret : undefined;
    if (write) for (const [name, value] of headersFrom(csrf.writeHeaders(context))) headers.set(name, value);
    request[checkElevationReplay]?.();
    const proof = request.proof;
    if (proof) {
      // Checked at send time: a refresh or a rebind on the way here may have replaced the binding the proof belongs to.
      if (retried || (proof.binding !== undefined && proof.binding !== (strategy.binding?.(event, context) ?? null))) throw stepUpRequired();
      if (proof.header) for (const [name, value] of headersFrom({ [proof.header]: proof.value })) headers.set(name, value);
    }
    const onResponse = (answer: Headers, status: number) => {
      const before = refreshCookie ? context.cookies[refreshCookie]?.value : undefined;
      const leaving = before === undefined ? undefined : headersFrom(strategy.requestHeaders(event, context, paths.logout));
      if (strategy.acceptResponse(event, context, answer, path).bindingChanged) {
        const now = refreshCookie ? context.cookies[refreshCookie]?.value : undefined;
        if (leaving && now !== undefined && now !== before) {
          for (const [name, value] of headersFrom(csrf.writeHeaders(context))) leaving.set(name, value);
          replaced.set(context, leaving);
        }
        csrf.forget(context);
        delete context.stepUp;
        // A held email challenge belongs to the binding it was requested under.
        delete context.emailConfirmation;
        // A held confirmable write belongs to the binding it was held under.
        delete context.actionChallenges;
        try {
          options.onBindingChange?.(event, context, { path, bound: strategy.inspect(event, context).bound });
        } catch (error) {
          // The backend change already happened (a login's session exists): a failing notification is reported and
          // the call goes on.
          const name = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : 'unknown');
          console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] onBindingChange failed: ${String(name)}`);
        }
      }
      request.onResponse?.(answer, status);
    };
    // A write may change what the state says: no state read after it is answered from before it. A refresh or a login
    // counts only when it fails, since its grant changes the credentials the reads are keyed by.
    const issuesCredentials = path === paths.refresh || path === paths.login;
    if (write && !issuesCredentials) wrote(event);
    try {
      const { proof: _proof, presentRememberedFactor: _present, [retryUndispatchedElevation]: retry, [checkElevationReplay]: _checkReplay, [singleElevationWrite]: _singleWrite, ...sent } = request;
      const binding = proof?.binding;
      const retryElevation = retry && path === paths.elevate && request.method === 'POST' && typeof binding === 'string'
        ? () => strategy.binding?.(event, context) === binding && retry()
        : undefined;
      const operation = request[observedOperation] ?? operations.get(path);
      const prepared = { ...sent, headers, onResponse, ...(remembered === undefined ? {} : { rememberedFactor: remembered }), [retryUndispatchedElevation]: retryElevation, ...(operation === undefined ? {} : { [observedOperation]: operation }) };
      const result = await transport.upstream<T>(event, path, prepared);
      const { file } = result;
      // Nobody gets the file of a call that fails after its headers, so nobody else would end the call to the backend.
      if (file) lock?.onFailure(context as KitContext<unknown>, () => void file.body.cancel().catch(() => undefined));
      return result;
    } catch (error) {
      if (write && issuesCredentials) wrote(event);
      // Only the calls that are refused for the place alone: a host before 0.39 answers the same code to a step-up or a tenant
      // entry, and any host to the state of a tenant the person is not in, and they go on serving and refreshing the session.
      if ((request[withoutRenewal] || (path === paths.state && !request.query)) && isAppError(error) && error.source === 'backend' && isPlaceRefusal(error.status, error.code)) notePlace(context, true);
      // A tenant that does not accept the remembered factor asks for a second factor at its entry: the next primary login
      // does not present it, or it would be admitted the same way again. A refused refresh or session login is a host
      // decision that a login with a good grant meets, and a grant that no longer holds the host ignores by itself.
      if (isAppError(error) && error.source === 'backend' && error.code === 'Authentication.MfaLoginRequired' && path !== paths.refresh && path !== paths.login) await skipRememberedFactor(event);
      if (!write || retried || request[singleElevationWrite] || !isAppError(error) || !(csrf.rejected(error) || strategy.bindingRejected(error))) throw error;
      csrf.forget(context);
      await ensureBinding(event, context);
      // The binding is whole again, but a proof is never sent twice: the person verifies again.
      if (spendsProof(request)) throw stepUpRequired();
      return upstream<T>(event, context, path, request, true);
    }
  }

  async function ensureBinding(event: E, context: KitContext<Product>) {
    if (strategy.inspect(event, context).bound && csrf.current(context)) return;
    // Single-flight: a call that waited for the lock finds the binding another call stored.
    await exclusive(event, context, async () => {
      if (strategy.inspect(event, context).bound && csrf.current(context)) return;
      const result = await upstream(event, context, paths.context);
      csrf.adopt(context, result.data, { required: true });
    });
  }

  // The promise given away never rejects: the outcome of `work` is its caller's.
  function keepAlive(work: Promise<unknown>) {
    if (!options.waitUntil) return;
    const done = work.then(
      () => undefined,
      () => undefined,
    );
    try {
      options.waitUntil(done);
    } catch {
      // A platform that refuses to extend the request leaves the work to end with it.
    }
  }

  // With `waitUntil` a refresh stores within the call, so the calls of one context share the one under way: two of them
  // would store over the same version.
  const shared = <T>(running: WeakMap<KitContext<Product>, Promise<T>>, context: KitContext<Product>, start: () => Promise<T>): Promise<T> => {
    const known = running.get(context);
    if (known || !options.waitUntil) return known ?? start();
    const work = start();
    running.set(context, work);
    const over = () => void running.delete(context);
    work.then(over, over);
    return work;
  };
  type Grant = UpstreamResult<{ session?: { id?: unknown; userId?: unknown } }> | undefined;
  const refreshes = new WeakMap<KitContext<Product>, Promise<Grant>>();
  const endings = new WeakMap<KitContext<Product>, Promise<{ grant?: Grant; end?: SessionEnd }>>();

  /** Renews the credentials; undefined when another call of this browser renewed them while this one waited. */
  const refresh = (event: E, context: KitContext<Product>) => shared(refreshes, context, () => sendRefresh(event, context));

  async function sendRefresh(event: E, context: KitContext<Product>): Promise<Grant> {
    const held = credentials(event, context);
    const heldCookie = refreshCookie ? context.cookies[refreshCookie] : undefined;
    const renewal: Promise<Grant> = exclusive(event, context, async () => {
      // Another call refreshed (or signed in or out) and stored it: its credentials are used, never refreshed again. A
      // held request id means a refresh whose answer was lost, which is sent again.
      if (credentials(event, context) !== held && context.refreshRetry === undefined) {
        // This call's own refresh cookie lapsed while it waited: the session ended here, and ends as a refused refresh
        // does, with the hooks.
        if (!strategy.inspect(event, context).refreshable && heldCookie?.expiresAt !== undefined && heldCookie.expiresAt <= Date.now()) {
          throw new AppError('Bff.SessionExpired', 401);
        }
        return undefined;
      }
      await ensureBinding(event, context);
      context.refreshRetry ??= randomToken();
      await layer.checkpoint(event, context);
      // From the send on, until the outcome is stored and the lock released: the host spends the token, and gives the same
      // answer again for a short time only.
      keepAlive(renewal);
      let result: NonNullable<Grant>;
      try {
        result = await upstream(event, context, paths.refresh, { method: 'POST', body: { requestId: context.refreshRetry }, forwardUserAgent: true });
      } catch (error) {
        // A refused refresh token is dropped before the lock is released, so a call waiting for it never sends it again.
        if (refreshRefused(error)) {
          strategy.forget(event, context, 'credentials');
          delete context.refreshRetry;
        }
        throw error;
      }
      // The session already renewed: a missing token is only dropped, so the next call binds again.
      csrf.adopt(context, result.data, { required: false });
      delete context.refreshRetry;
      notePlace(context, false);
      // A call that holds the lock for its whole action stores at its end, which is not kept alive.
      if (options.waitUntil) await layer.checkpoint(event, context);
      return result;
    });
    return renewal;
  }

  async function sessionExpired(event: E, context: KitContext<Product>, code?: string) {
    strategy.forget(event, context, 'credentials');
    delete context.refreshRetry;
    clearIdentity(context);
    try {
      emit(event, context, 'sessionExpired');
    } finally {
      await options.onUnauthorized?.(event, context, code ? { code } : {});
    }
  }

  /** `refresh`, and a refusal ends the session, once for the calls that share it. */
  const refreshOrEnd = (event: E, context: KitContext<Product>) => shared(endings, context, async () => {
    try {
      return { grant: await refresh(event, context) };
    } catch (error) {
      if (!refreshRefused(error)) throw error;
      const code = policyEnd(error);
      const ending = endExpired(event, context, code);
      // Handed over before the request can end with the refresh: a request ends in a later turn of the event loop.
      keepAlive(ending);
      await ending;
      return { end: code ? { code } : {} };
    }
  });

  async function endExpired(event: E, context: KitContext<Product>, code: string | undefined) {
    try {
      await sessionExpired(event, context, code);
    } finally {
      // Stored at once, as the credentials of a refresh are. When that fails, the end of the call stores it, or fails for it.
      if (options.waitUntil) await exclusive(event, context, () => layer.checkpoint(event, context)).catch(() => undefined);
    }
  }

  async function renew(event: E, context: KitContext<Product>) {
    const { grant, end } = await refreshOrEnd(event, context);
    if (end) throw sessionExpiredError(end.code);
    // Another call of this browser ended the session while this one waited (a refused refresh, a sign-out); that call
    // ran the hooks, this one only answers.
    if (grant === undefined && !strategy.inspect(event, context).refreshable) throw new AppError('Bff.SessionExpired', 401);
    return grant;
  }

  async function authenticatedUpstream<T>(event: E, context: KitContext<Product>, path: string, request: SessionRequestOptions & ElevationRetry & ElevationReplayGuard & ElevationRecovery & BackgroundCall = {}): Promise<UpstreamResult<T>> {
    const { [retryLapsedElevation]: retryLapse, ...send } = request;
    const unattended = send[withoutRenewal];
    if (unattended) holdRenewal(context, strategy.inspect(event, context), 30_000);
    await ensureBinding(event, context);
    let renewed = false;
    const facts = strategy.inspect(event, context);
    if (facts.refreshable && (facts.accessExpiresAt === null || facts.accessExpiresAt <= Date.now() + 30_000)) {
      // A refresh another call made while this one waited counts as none: a lapse after it still renews once.
      renewed = (await renew(event, context)) !== undefined;
    }
    try {
      const result = await upstream<T>(event, context, path, send);
      if (unattended) notePlace(context, false);
      return result;
    } catch (error) {
      if (renewed || send[singleElevationWrite] || !sessionLapsed(error) || !strategy.inspect(event, context).refreshable) throw error;
      if (unattended) holdRenewal(context);
      const subject = context.subject;
      const binding = retryLapse && strategy.binding?.(event, context);
      const accessBefore = retryLapse && accessCookie ? context.cookies[accessCookie]?.value : undefined;
      const grant = await renew(event, context);
      if (!spendsProof(send)) return upstream<T>(event, context, path, send);
      if (!retryLapse || error.source !== 'backend' || path !== paths.elevate || send.method !== 'POST' || !send.proof ||
        typeof binding !== 'string' || binding !== send.proof.binding || strategy.binding?.(event, context) !== binding ||
        subject === undefined || context.subject !== subject || grant?.data?.session?.userId !== subject ||
        grant.status !== 200 || !csrf.current(context)) throw stepUpRequired();
      const accessAfter = accessCookie ? context.cookies[accessCookie] : undefined;
      if (!accessBefore || !accessAfter?.value || accessAfter.value === accessBefore ||
        (accessAfter.expiresAt ?? Infinity) <= Date.now()) throw stepUpRequired();

      // Verify the grant against the accepted state using the renewed credentials, with no further refresh.
      let state: SessionState<State>;
      try {
        const result = await upstream(event, context, paths.state);
        if (result.status !== 200) throw stepUpRequired();
        state = authenticated(event, context, envelopeValue(result.data));
      } catch (error) {
        if (!isAppError(error)) throw error;
        throw stepUpRequired();
      }
      if (state.status !== 'authenticated' || state.identity.userId !== subject ||
        state.identity.session.id !== grant.data?.session?.id || state.identity.session.restriction || state.identity.actor) throw stepUpRequired();
      retryLapse();
      const { [retryUndispatchedElevation]: _retry, ...resend } = send;
      return upstream<T>(event, context, path, resend);
    }
  }

  async function call<T>(event: E, context: KitContext<Product>, path: string, request: { query?: string; ifNoneMatch?: string; parse?: (data: unknown) => T } & BackgroundCall = {}): Promise<UpstreamResult<T>> {
    const unattended = request[withoutRenewal];
    if (unattended) holdRenewal(context, strategy.inspect(event, context));
    await ensureBinding(event, context);
    const read = { query: request.query, ...(request.ifNoneMatch === undefined ? {} : { ifNoneMatch: request.ifNoneMatch }), ...(request.parse ? { parse: request.parse } : {}), ...(unattended ? background : {}) };
    try {
      const result = await upstream<T>(event, context, path, read);
      if (unattended) notePlace(context, false);
      return result;
    } catch (error) {
      if (!sessionLapsed(error) || !strategy.inspect(event, context).refreshable || context.pending?.kind === 'second-factor' || context.loginRetry) throw error;
      if (unattended) holdRenewal(context);
      await renew(event, context);
      return upstream<T>(event, context, path, read);
    }
  }

  function signedIn(event: E, context: KitContext<Product>, userId: string | undefined, impersonation: boolean): LoginOutcome {
    // A signed-in answer that left no session credential behind signed nobody in.
    if (!strategy.inspect(event, context).refreshable) invalid();
    delete context.loginRetry;
    delete context.loginStep;
    endPending(context);
    delete context.receipts;
    const previousUserId = context.subject;
    // The saved language stays only for the person who had it, until the state says otherwise.
    const locale = userId !== undefined && userId === previousUserId ? context.preferredLocale : undefined;
    clearIdentity(context);
    if (locale !== undefined) context.preferredLocale = locale;
    if (userId === undefined) delete context.subject;
    else context.subject = userId;
    const leaving = replaced.get(context);
    replaced.delete(context);
    // An impersonation ends the session it starts from by itself.
    if (leaving && !impersonation) lock?.afterStored(context as KitContext<unknown>, () => endReplaced(event, leaving));
    // Rotated first: whatever a product hook does, the new session is never stored under the pre-login id.
    layer.rotateContext(event, context);
    emit(event, context, 'signIn', { ...(userId === undefined ? {} : { userId }), ...(previousUserId === undefined ? {} : { previousUserId }) });
    return userId === undefined ? { status: 'signedIn' } : { status: 'signedIn', userId };
  }

  // The subject a grant names: absent, or the lowercase Guid of the state. Any other value is a backend fault; its
  // cookies are already in the jar, so they are dropped before the 502 and no session stays under the pre-login id.
  const grantUser = (event: E, context: KitContext<Product>, grant: Record<string, unknown>) => {
    const session = grant.session;
    const userId = isObject(session) ? session.userId : undefined;
    if (userId === undefined) return undefined;
    if (typeof userId === 'string' && guidPattern.test(userId)) return userId;
    strategy.forget(event, context, 'all');
    csrf.forget(context);
    invalid();
  };

  const impersonates = (grant: unknown) => isObject(grant) && isObject(grant.session) && isObject(grant.session.actor);

  async function completeSession(event: E, context: KitContext<Product>): Promise<LoginOutcome> {
    const retry = context.loginRetry;
    if (!retry || typeof retry.userId !== 'string' || typeof retry.proof !== 'string' || typeof retry.requestId !== 'string') throw new AppError('Bff.LoginExpired', 409);
    await ensureBinding(event, context);
    await layer.checkpoint(event, context);
    lock?.prepareRotation(context as KitContext<unknown>);
    let result: UpstreamResult;
    try {
      result = await upstream(event, context, paths.login, { method: 'POST', body: { userId: retry.userId, proof: retry.proof, requestId: retry.requestId }, forwardUserAgent: true });
    } catch (error) {
      // Tasselli 0.34's access policy judged this login after the proof was spent: the person signs in again, so the
      // held proof is not sent a second time. An unreadable policy (503) keeps it, as any other 5xx does.
      if (isAppError(error) && error.source === 'backend' && loginRefusals.has(error.code)) delete context.loginRetry;
      throw error;
    }
    csrf.adopt(context, result.data, { required: false });
    return signedIn(event, context, isObject(result.data) ? (grantUser(event, context, result.data) ?? retry.userId) : retry.userId, impersonates(result.data));
  }

  async function establishSession(event: E, context: KitContext<Product>, login: unknown): Promise<LoginOutcome> {
    if (!isObject(login)) invalid();
    // The grant's cookies are already applied: a signed-in answer completes the sign-in, even when its body is thin.
    if (login.status === 'signedIn' || (login.status === undefined && isObject(login.session))) {
      csrf.adopt(context, login, { required: false });
      return signedIn(event, context, grantUser(event, context, login), impersonates(login));
    }
    if (login.status === 'secondFactorRequired') {
      // A method the Kit does not speak (Tasselli 0.35's `deviceKey`, which a host offers only to a native client) is
      // left out, and so is an approval this BFF has no route for; an answer with no method left is not one a browser can
      // complete.
      const named = Array.isArray(login.methods) && login.methods.length <= 8 && login.methods.every((method) => typeof method === 'string') ? (login.methods as string[]) : undefined;
      const methods = named?.filter((method) => secondFactorMethods.includes(method as SecondFactorMethod) && (method !== 'deviceKeyApproval' || servesApproval));
      const expiresAt = typeof login.expiresAt === 'string' && instantPattern.test(login.expiresAt) ? Date.parse(login.expiresAt) : NaN;
      if (
        typeof login.continuation !== 'string' ||
        !login.continuation ||
        login.continuation.length > 4096 ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() ||
        !named ||
        !methods?.length ||
        new Set(named).size !== named.length
      ) {
        invalid();
      }
      // Offered only with its scope; a scope without the offer, or an offer that is not `true`, is not the host's answer.
      if ((login.rememberFactorOffered !== undefined && login.rememberFactorOffered !== true) || (login.rememberFactorOffered === true && !rememberScopes.includes(login.rememberFactorScope as string))) invalid();
      const pending: SecondFactorPending = {
        kind: 'second-factor',
        cancelNonce: randomToken(),
        continuation: login.continuation,
        methods: [...(methods as SecondFactorMethod[])],
        expiresAt: Math.min(expiresAt, Date.now() + 5 * 60_000),
        ...(login.rememberFactorOffered === true ? { rememberFactorScope: login.rememberFactorScope as RememberFactorScope } : {}),
      };
      delete context.loginRetry;
      delete context.loginStep;
      endPending(context);
      context.pending = pending;
      return { status: 'secondFactorRequired', methods: pending.methods, expiresAt: pending.expiresAt, ...rememberOffer(pending) };
    }
    if (login.status === undefined && typeof login.userId === 'string' && guidPattern.test(login.userId) && typeof login.proof === 'string' && login.proof) {
      endPending(context);
      context.loginRetry = { userId: login.userId, proof: login.proof, requestId: randomToken(), expiresAt: Date.now() + 60_000 };
      return completeSession(event, context);
    }
    invalid();
  }

  function noSession(event: E, context: KitContext<Product>) {
    delete context.preferredLocale;
    delete context.elevatedUntil;
    delete context.freshProof;
    emit(event, context, 'noSession');
  }

  function authenticated(event: E, context: KitContext<Product>, value: unknown): SessionState<State> {
    try {
      return checkedState(event, context, value);
    } catch (error) {
      // A refused snapshot leaves nothing of the last good one behind: no elevation window, no saved language, no
      // proof freshness, no held step-up proof and no factor enrollment under way. Receipts stay: they answer a lost
      // response once the state is good again, and the ceremonies refuse every signed-in replay meanwhile.
      clearIdentity(context);
      // A refusal for another or an unknown subject ends what the product kept for the last one, as an expiry does.
      try {
        if (context.subject === undefined || refusedSubject(value) !== context.subject) {
          try {
            emit(event, context, 'sessionExpired');
          } finally {
            delete context.subject;
          }
        }
      } finally {
        // Whatever stays is withheld from the pages until a state is accepted again.
        if (context.heldProduct === undefined) {
          context.heldProduct = context.product;
          context.product = layer.product.initial();
        }
      }
      throw error;
    }
  }

  const refusedSubject = (value: unknown) => (isObject(value) && typeof value.userId === 'string' && guidPattern.test(value.userId) ? value.userId : undefined);

  // An accepted state of `userId`: a withheld product state comes back, and state kept for another subject ends as
  // it would on expiry, so it never reaches the pages of the next person.
  function acceptSubject(event: E, context: KitContext<Product>, userId: string) {
    const known = context.subject;
    if (context.heldProduct !== undefined) {
      context.product = context.heldProduct;
      delete context.heldProduct;
    }
    try {
      if (known !== undefined && known !== userId) emit(event, context, 'sessionExpired');
    } finally {
      context.subject = userId;
    }
  }

  function checkedState(event: E, context: KitContext<Product>, value: unknown): SessionState<State> {
    const parsed = parseState(value);
    // The host answers the state to a session it lets through.
    notePlace(context, false);
    let product: State | null = null;
    if (parsed.product !== null) {
      if (!options.stateProduct) product = parsed.product as State;
      else {
        let checked: State | undefined;
        try {
          checked = options.stateProduct(parsed.product);
        } catch {
          checked = undefined;
        }
        if (checked === undefined) invalid();
        product = checked;
      }
    }
    const identity: AuthenticationState<State> = { ...parsed, product };
    let view: unknown;
    try {
      if (options.stateCheck && options.stateCheck(identity) !== true) invalid();
      if (options.stateView) view = options.stateView(identity);
    } catch {
      invalid();
    }
    acceptSubject(event, context, identity.userId);
    const window = identity.session.elevation ? Date.parse(identity.session.elevation.expiresAt) : undefined;
    if (window === undefined) delete context.elevatedUntil;
    else context.elevatedUntil = window;
    if (options.preferredLocale) {
      const locale = options.preferredLocale(product, identity);
      const locales = options.transport.config(event).presentation.locales;
      if (locale === undefined) delete context.preferredLocale;
      else context.preferredLocale = typeof locale === 'string' && locales.includes(locale) ? locale : null;
      // The page being rendered follows the saved language at once (a handle with `presentation: { account: true }`).
      if (typeof context.preferredLocale === 'string') (event.locals as { adoptPresentation?: (preferred: { locale: string }) => unknown }).adoptPresentation?.({ locale: context.preferredLocale });
    }
    return options.stateView ? { status: 'authenticated', identity, view } : { status: 'authenticated', identity };
  }

  function withoutSession(event: E, context: KitContext<Product>): SessionState<State> {
    noSession(event, context);
    const pending = context.pending;
    if (pending?.kind === 'second-factor') {
      return { status: 'second-factor-required', methods: [...(pending as SecondFactorPending).methods], expiresAt: pending.expiresAt, ...rememberOffer(pending as SecondFactorPending) };
    }
    return { status: 'anonymous' };
  }

  async function readState(event: E, context: KitContext<Product>, options?: StateReadOptions): Promise<SessionState<State>> {
    const query = stateQuery(options);
    const facts = strategy.inspect(event, context);
    // No credential, no session: asking the backend would only bind the browser and store a context for nothing.
    if (!facts.refreshable && facts.accessExpiresAt === null) return withoutSession(event, context);
    if (options?.renew === false) return readUnrenewed(event, context, query, facts);
    try {
      await ensureBinding(event, context);
      const read = () => stateValue(event, context, query);
      let value: unknown;
      let signedIn = false;
      try {
        value = await read();
        signedIn = true;
      } catch (error) {
        if (!sessionLapsed(error)) throw error;
        if (strategy.inspect(event, context).refreshable && !context.loginRetry && context.pending?.kind !== 'second-factor') {
          const { grant, end } = await refreshOrEnd(event, context);
          if (end) return expiredState(end.code);
          // Another call ended the session while this one waited: the hooks ran there.
          if (grant === undefined && !strategy.inspect(event, context).refreshable) return expiredState(undefined);
          try {
            value = await read();
            signedIn = true;
          } catch (again) {
            if (!sessionLapsed(again)) throw again;
          }
        }
      }
      if (signedIn) return authenticated(event, context, value);
      return withoutSession(event, context);
    } catch (error) {
      return unavailable(error);
    }
  }

  function unavailable(error: unknown): Extract<SessionState<State>, { status: 'unavailable' }> {
    if (!isAppError(error)) throw error;
    const retryAt = error.status !== 429 ? undefined : (error.retryAt ?? (error.retryAfterSeconds !== undefined ? Date.now() + error.retryAfterSeconds * 1000 : undefined));
    return { status: 'unavailable', error: retryAt === undefined ? { code: error.code, status: error.status } : { code: error.code, status: error.status, retryAt } };
  }

  // The read of a page on its own (`renew: false`): no refresh, which would keep an idle session alive and, from a refused
  // place, end it, and no new binding. A lapsed credential proves nothing about the session, so it is not signed out here.
  // It changes nothing that the next ordinary read should decide, a refused state included, and holds the browser's lock for
  // a short time: nobody asked for it, and the writes of the person wait behind it.
  async function readUnrenewed(event: E, context: KitContext<Product>, query: string, facts: SessionFacts): Promise<SessionState<State>> {
    try {
      lock?.onlyLooks(context as KitContext<unknown>);
      const lapsed = () => new AppError('Bff.SessionNotRenewed', 401);
      if (facts.accessExpiresAt === null || facts.accessExpiresAt <= Date.now()) throw lapsed();
      let value: unknown;
      try {
        value = await stateValue(event, context, query, unrenewedLimitMs);
      } catch (error) {
        throw sessionLapsed(error) ? lapsed() : error;
      }
      return checkedState(event, context, value);
    } catch (error) {
      return { ...unavailable(error), serverTime: new Date().toISOString() };
    }
  }

  // The value of the state answer, read once per request and credentials (see `stateReads`). A caller that finds a
  // read in flight waits for it, and reads itself when that answer cannot be shared (a failure, or cookies set).
  // A tenant's read (`query`) is shared only with reads of the same tenant: its answer carries that tenant's reason.
  async function stateValue(event: E, context: KitContext<Product>, query = '', limitMs?: number): Promise<unknown> {
    const reads = readsOf(event);
    const sent = { ...(query === '' ? {} : { query }), ...(limitMs === undefined ? {} : { [shortLimit]: limitMs }) };
    if (reads.wrote) return envelopeValue((await upstream(event, context, paths.state, sent)).data);
    const key = `${requestKey(event, context, paths.state)}${query}`;
    const known = reads.reads.get(key);
    if (known && shareable(known)) {
      const shared = await known.answer;
      if (shared) return structuredClone(shared.value);
    }
    let settle!: (shared: { value: unknown } | undefined) => void;
    const mine: SharedRead<{ value: unknown } | undefined> = { answer: new Promise((resolve) => (settle = resolve)) };
    reads.reads.set(key, mine);
    let setsCookies = false;
    try {
      const result = await upstream(event, context, paths.state, { ...sent, onResponse: (headers) => void (setsCookies ||= headers.getSetCookie().length > 0) });
      const value = envelopeValue(result.data);
      mine.at = Date.now();
      settle(result.status === 200 && !setsCookies && !reads.wrote ? { value: structuredClone(value) } : undefined);
      return value;
    } catch (error) {
      settle(undefined);
      throw error;
    } finally {
      if (reads.reads.get(key) === mine && !(await mine.answer)) reads.reads.delete(key);
    }
  }

  async function currentAuth(event: E, context: KitContext<Product>): Promise<AuthenticationState<State>> {
    const state = await readState(event, context);
    if (state.status === 'authenticated') return state.identity;
    if (state.status === 'unavailable') {
      if (state.error.status === 429) {
        const wait = state.error.retryAt === undefined ? undefined : Math.min(300, Math.max(1, Math.ceil((state.error.retryAt - Date.now()) / 1000)));
        throw new AppError(state.error.code, 429, { source: 'backend', retryAfterSeconds: wait, retryAt: state.error.retryAt });
      }
      throw accessRefusalError(state.error.status, state.error.code) ?? new AppError('Bff.BackendUnavailable', 503);
    }
    throw new AppError(state.status === 'anonymous' && state.sessionError ? 'Bff.SessionExpired' : 'Bff.SignInRequired', 401);
  }

  // `closed`: the backend ended the session itself, so the ended context is stored even over a write of another process.
  function endSession(event: E, context: KitContext<Product>, reason: SignOutReason, closed = true) {
    strategy.forget(event, context, 'all');
    csrf.forget(context);
    clearIdentity(context);
    for (const field of ['pending', 'loginRetry', 'loginStep', 'refreshRetry', 'receipts', 'authReturn', 'authReturnExpiresAt'] as const) delete context[field];
    layer.rotateContext(event, context);
    // Revoke-all ends every remembered factor of the person at the host too: this browser's copy is dead.
    if (reason === 'revokeAll') dropRememberedFactor(event, options.transport.config(event).store);
    if (closed) lock?.end(context as KitContext<unknown>);
    emit(event, context, reason);
  }

  async function signOut(event: E, context: KitContext<Product>) {
    // Only a logout the backend answered ends the session there: without one, a write that loses answers 409.
    let closed = strategy.inspect(event, context).refreshable;
    if (closed) {
      try {
        await ensureBinding(event, context);
        lock?.prepareRotation(context as KitContext<unknown>);
        await upstream(event, context, paths.logout, { method: 'POST' });
      } catch (error) {
        // 401 and 403 mean the backend holds no session for these credentials any more; anything else is retried by the person.
        if (!isAppError(error) || (error.status !== 401 && error.status !== 403)) throw error;
        // Another process may have renewed the session meanwhile: its credentials are not dropped unseen, so a write
        // that loses answers 409 and the person's retry signs out with them.
        closed = false;
      }
    }
    endSession(event, context, 'signOut', closed);
  }

  async function revokeAll(event: E, context: KitContext<Product>) {
    await authenticatedUpstream(event, context, paths.revokeAll, { method: 'POST' });
    endSession(event, context, 'revokeAll');
  }

  async function revokeOthers(event: E, context: KitContext<Product>) {
    // The host keeps the grant this device presents and revokes the others.
    await authenticatedUpstream(event, context, paths.revokeOthers, { method: 'POST', presentRememberedFactor: true });
  }

  async function listSessions(event: E, context: KitContext<Product>): Promise<SessionList> {
    if (!paths.sessions) throw new AppError('Bff.InvalidConfiguration', 503);
    const result = await call(event, context, paths.sessions, { parse: parseSessionList });
    if (result.status !== 200 || !result.data) invalid();
    return result.data;
  }

  async function revokeSession(event: E, context: KitContext<Product>, sessionId: string) {
    const target = sessionRevokePath(paths, sessionId);
    if ((await currentAuth(event, context)).session.id === sessionId) {
      await signOut(event, context);
      return { signedOut: true };
    }
    await authenticatedUpstream(event, context, target, { method: 'POST' });
    return { signedOut: false };
  }

  function admitWrite(event: E, context: KitContext<Product>) {
    const headers = event.request.headers;
    const token = headers.get(clientCsrfHeader);
    if (
      headers.get('origin') !== options.transport.config(event).publicOrigin ||
      headers.get('Sec-Fetch-Site') === 'cross-site' ||
      token === null ||
      !clientTokenPattern.test(token) ||
      !layer.matchesCsrf(context, token)
    ) {
      throw new AppError('Bff.CsrfRejected', 403);
    }
  }

  const session: Session<Product, State, E> = {
    layer,
    transport,
    strategy,
    checksState: options.stateCheck !== undefined || options.stateProduct !== undefined,
    csrf,
    upstream: (event, context, path, request) => upstream(event, context, path, request),
    ensureBinding,
    refresh: async (event, context) => { await refresh(event, context); },
    renew: async (event, context) => {
      if (!strategy.inspect(event, context).refreshable) throw new AppError('Bff.SignInRequired', 401);
      await renew(event, context);
    },
    authenticatedUpstream,
    call,
    establishSession,
    completeSession,
    readState,
    currentAuth,
    signOut,
    revokeAll,
    revokeOthers,
    listSessions,
    revokeSession,
    admitWrite,
    endSession,
  };
  identityListeners.set(session, listeners as Set<IdentityListener>);
  return markCopy(session);
}
