import type { BffEvent } from './event.ts';
import { chosenLocale } from '@tasselli/presentation/locale';
import { AppError, isAppError } from './internal/app-error.ts';
import { errorFieldList, type ErrorField } from './internal/field-errors.ts';
import { callLimit, type CallLimit } from './internal/call-limit.ts';
import { clientAddressReader } from './internal/client-address.ts';
import { answerError, canonicalGuid, errorOrigin } from './internal/error-response.ts';
import { entityTag, headersFrom, idempotencyKeyPattern, strongEntityTag } from './internal/header-values.ts';
import { fileBody, fileLength } from './internal/file-body.ts';
import { bodyError } from './internal/json-body.ts';
import type { BffConfig, BffSettings } from './internal/settings.ts';
import { observedOperation, onAmbiguousElevation, retryUndispatchedElevation, shortLimit, type ElevationRecovery, type ElevationRetry, type NotDispatched, type ObservedOperation, type Send, type ShortLimit, type Upstream, type UpstreamOperation } from './internal/send.ts';
import { defaultSend, forwardedHeaders, safePath } from './internal/target.ts';
import { onWorkers } from './internal/upload-body.ts';
import { uploadBudget } from './internal/upload-budget.ts';
import { checkUpload, checkUploadRoute, uploadCalls, uploadGates, type UploadBytes } from './internal/upload.ts';
import { childTraceparent, isTraceId, traceFromRequest, visibleTraceId, type Trace, type TraceLocals } from './trace.ts';

export type { ErrorField } from './internal/field-errors.ts';
export { AppError, type ActionChallengeView, type AppErrorDetails, type ErrorSource } from './internal/app-error.ts';
export type { Dispatch, NotDispatched, Send, Upstream, UpstreamOperation } from './internal/send.ts';

// The runtime-neutral transport core. Every backend request is built from scratch: browser headers, cookies and
// Authorization never become backend authority. A request reaches the backend only when a registered route matcher
// accepts its method, path and query, and only through the send port.

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One upstream route the product calls. `path` must be anchored (`^...$`). */
export interface RouteMatcher {
  method: HttpMethod;
  path: RegExp;
  /**
   * The route's name in the transport's `observe` reports, in place of `unnamed`: 1 to 64 characters of `a-z`, `0-9`,
   * `.`, `_` and `-`, starting with a letter, checked at creation when `observe` is set. Name a route, never a path, so
   * a report stays bounded.
   */
  name?: string;
  /** Accepted query strings, including the leading `?`. Without it, a request with a query is rejected. */
  query?: RegExp;
  /** The route honors the idempotency header; a key passed for any other route is not sent. */
  idempotent?: boolean;
  /**
   * The route is a confirmable product write (Tasselli 0.34 action confirmation, a ceremony entry with `confirm`): the
   * operation key travels in the idempotency header without `idempotent`, and the Kit may add the expected-action guard
   * and the one-time action ticket (`actionExpected`, `actionTicket`). Neither is ever sent to any other route.
   */
  confirmable?: boolean;
  /** The route takes no body, so no Content-Type is sent when none is given. */
  bodyless?: boolean;
  /**
   * The route may answer a redirect (3xx), which reaches the caller with its status and `location`; it is never
   * followed. On any other route a 3xx answers 502 `Bff.InvalidBackendResponse`.
   */
  redirect?: boolean;
  /**
   * A GET that honors a conditional read: the caller's `ifNoneMatch` is sent as `If-None-Match`, and a bodyless 304
   * reaches the caller (`status: 304`, `data: null`) instead of failing. Only such a route takes a validator. On a
   * write route: the backend honors a precondition, and the caller's `ifMatch` is sent as `If-Match`.
   */
  conditional?: boolean;
  /**
   * The route's error answers may name the person a bulk operation stopped at, as a top-level `userId`. Only on such a
   * route, and only as a canonical lowercase "D" Guid, is it kept (`AppError.userId`, and `userId` of the error body);
   * any other value or route drops it.
   */
  errorUserId?: boolean;
  /**
   * The route's validation errors may name their fields (`AppError.fields`, and `fields` of the error body): the
   * `field` of an envelope's `error`, or those of `error.errors[]`, each with its code and `max`, never a description.
   * The first 20 that fit.
   */
  errorFields?: boolean;
  /**
   * Milliseconds before a call to this route is abandoned, in place of the transport's `timeoutMs`: for the one slow
   * route, such as an import. An integer from 1 to 600000 (10 minutes).
   */
  timeoutMs?: number;
  /**
   * The browser's own abort reaches the upstream call: the fetch is aborted when `event.request.signal` aborts (the
   * browser abandoned the request), as well as on the timeout, so the backend sees its request aborted and stops the
   * work. The call's observation still reports a browser abort as `aborted`, never as `timeout`. Only a runtime that
   * aborts `request.signal` when the client disconnects makes it do anything. Opt-in, for a route whose work is worth
   * cancelling, such as a search.
   */
  abortWithRequest?: boolean;
  /**
   * A success answer is a file, whatever its type: it is never decoded, and reaches the caller as a stream
   * (`UpstreamResult.file`, with `data: null`). A 204 has no file, and an error stays JSON and an `AppError`. The call has
   * its `timeoutMs` until the headers and then between two chunks, and ends when the browser leaves. Not together with
   * `redirect`, `conditional` or `confirmable`. Answer it with `fileResponse` from `/files`.
   */
  download?: boolean;
  /**
   * The route takes a file: the media types it accepts, without parameters or wildcards, and the most bytes of one body, 1 to
   * 10485760 (10 MiB). Read it with `withUpload` or `forwardUpload` from `/files`, which keep it in memory within
   * `uploadBudgetBytes`. Not on a GET, a `confirmable` or a `bodyless` route.
   */
  upload?: { types: readonly string[]; maxBytes: number };
}

export interface TransportHeaderNames {
  bffSecret: string;
  clientIp: string;
  traceSecret: string;
  traceparent: string;
  locale: string;
  timeZone: string;
  /** The guard header of a confirmable first call (`actionExpected`); Tasselli's `X-Tasselli-Action-Expected`. */
  actionExpected: string;
  /** The header of a verified action ticket; Tasselli's `TicketHeader`, `X-Tasselli-Action-Ticket` by default. */
  actionTicket: string;
  /** The header that carries the device's remembered factor (Tasselli 0.34), `X-Tasselli-Remembered-Factor` by default. */
  rememberedFactor: string;
}

/** Tasselli header names. */
export const tasselliHeaders: Readonly<TransportHeaderNames> = Object.freeze({
  bffSecret: 'X-Bff-Secret',
  clientIp: 'X-Bff-Client-IP',
  traceSecret: 'X-Tasselli-Trace-Secret',
  traceparent: 'traceparent',
  locale: 'x-locale',
  timeZone: 'x-timezone',
  actionExpected: 'X-Tasselli-Action-Expected',
  actionTicket: 'X-Tasselli-Action-Ticket',
  rememberedFactor: 'X-Tasselli-Remembered-Factor',
});

/** Upstream response headers passed to the browser by default; everything else is dropped. */
export const defaultResponseHeaders: readonly string[] = Object.freeze(['content-type', 'retry-after', 'content-disposition', 'location', 'server-timing']);

export interface UpstreamOptions {
  method?: HttpMethod;
  /** The query string, with its leading `?`. */
  query?: string;
  /** A JSON body. */
  body?: unknown;
  /**
   * A body sent as is, with `contentType`. The bytes of a file (`UploadedBody.rawBody` of `/files`) go only to a route with
   * `upload`, which checks their type and size again: elsewhere the call fails with 503 `Bff.InvalidConfiguration` and sends
   * nothing.
   */
  rawBody?: string | UploadBytes;
  contentType?: string;
  /** Sent in the idempotency header when the route is marked idempotent. */
  idempotencyKey?: string;
  /**
   * The key must travel: when the matched route is not marked idempotent, the call fails with 503
   * `Bff.InvalidConfiguration` and sends nothing, instead of dropping the key.
   */
  requireIdempotent?: boolean;
  /**
   * Asks the host to refuse the call with 400 `Authentication.ActionConfirmationNotConfigured` when the endpoint
   * declares no action (`X-Tasselli-Action-Expected: 1`), so a first call that has no ticket yet fails closed. Only on a
   * `confirmable` route: elsewhere the call fails with 503 `Bff.InvalidConfiguration` and sends nothing.
   */
  actionExpected?: boolean;
  /**
   * A verified action ticket the call spends, in Tasselli's ticket header. Only on a `confirmable` route, and only in the
   * ticket's own form; a session call that carries one never repeats it (see `SessionRequestOptions.proof`). The ticket
   * is sensitive: it is never logged and never reaches the browser.
   */
  actionTicket?: string;
  /**
   * The device's remembered factor (Tasselli 0.34), in the host's header: 43 URL-safe characters, anything else answers 503
   * `Bff.InvalidConfiguration` and sends nothing. The session functions set it from the Kit's own cookie; it is never
   * logged and never reaches the browser.
   */
  rememberedFactor?: string;
  /**
   * One entity tag the caller holds for this representation (`"..."` or `W/"..."`, at most 200 characters), sent as
   * `If-None-Match`. Only on a `conditional` GET route: elsewhere the call fails with 503 `Bff.InvalidConfiguration`
   * and sends nothing; a malformed tag answers 400 `Bff.InvalidInput`. Key held tags by route, locale and app version.
   */
  ifNoneMatch?: string;
  /**
   * The strong entity tag of the representation this write changes (`"..."`, at most 200 characters), sent as `If-Match`:
   * the backend refuses the write with 412 when the resource moved on. Only on a `conditional` write route: elsewhere the
   * call fails with 503 `Bff.InvalidConfiguration` and sends nothing; a malformed tag, a weak one (`W/"..."`, which this
   * comparison never matches), a list or `*` answers 400 `Bff.InvalidInput`. A repeat the session makes by itself (after
   * a refresh or a CSRF recovery) carries the same tag.
   */
  ifMatch?: string;
  /**
   * The product's typed projection of a success body: returns the value the caller gets as `data`. A throw (a missing
   * or ill-typed member) answers 502 `Bff.InvalidBackendResponse` with no detail; nothing of the body passes unparsed.
   * Not called for a 204, a 304, a redirect or a file.
   */
  parse?: (data: unknown) => unknown;
  /** Strategy headers (CSRF, step-up proof, cookies) set by Kit strategies; product code uses `extraHeaders`. */
  headers?: HeadersInit;
  /**
   * Sends the browser's `User-Agent` as the backend request's own, so the session the call creates or renews records
   * the person's device instead of the BFF's runtime. The value is the header only (see `forwardedUserAgent`); the Kit
   * never logs it. The session functions set it on login completions and refresh.
   */
  forwardUserAgent?: boolean;
  /**
   * Called by Kit strategies with the headers and status of every answer, a failure included, before its body is
   * read (Set-Cookie deletions arrive on error answers too). An AppError it throws fails the call as it is.
   */
  onResponse?: (headers: Headers, status: number) => void;
  /** Called by Kit strategies with the parsed JSON body of a failure answer (or null), before the AppError is thrown. */
  onError?: (data: unknown, status: number) => void;
}

/** The longest user agent forwarded: Tasselli refuses a login whose user agent is longer than 512 characters. */
export const maxForwardedUserAgent = 512;

/**
 * The browser's `User-Agent` as the backend may receive it: printable ASCII only (control and other characters
 * removed, which a header value could not carry anyway), trimmed, at most 512 characters, or undefined when nothing
 * is left.
 */
export function forwardedUserAgent(headers: Headers): string | undefined {
  const value = (headers.get('user-agent') ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxForwardedUserAgent).trim();
  return value === '' ? undefined : value;
}

/** The request about to be sent, as `extraHeaders` sees it. */
export interface UpstreamRequest {
  method: HttpMethod;
  path: string;
  query: string;
  route: RouteMatcher;
}

/** The file a `download` route answered. It ends with an error when the backend breaks off or the time runs out. */
export interface UpstreamFile {
  body: ReadableStream<Uint8Array>;
  /** The type the backend gave. Often the word of whoever uploaded the file: `fileResponse` never sends it on. */
  contentType: string | null;
  contentDisposition: string | null;
  /** The length the backend declared; null without one, and for a compressed answer. */
  contentLength: number | null;
}

export interface UpstreamResult<T = unknown> {
  status: number;
  /** The parsed JSON body, or null for an empty or non-JSON body. */
  data: T;
  /** The allowlisted headers to pass to the browser. */
  headers: Headers;
  /** The raw upstream response headers, for Kit strategies (Set-Cookie). Never forward them as they are. */
  upstreamHeaders: Headers;
  /** The raw Location of a redirect on a route that allows one, else null. Validate it before any use. */
  location: string | null;
  /** The answer's entity tag on a `conditional` route, when well formed; else null. */
  etag: string | null;
  /** The file, on a `download` route that answered one. */
  file?: UpstreamFile;
}

/** How an upstream call ended, as `observe` reports it. */
export type UpstreamOutcome = 'ok' | 'error' | 'timeout' | 'aborted' | 'not_dispatched';

/**
 * One upstream call as `observe` sees it. Bounded values only: never the URL, the query, a body, a header, a cookie, a
 * token, a person or a tenant.
 */
export interface UpstreamObservation {
  /** The matched route's `name`; `unnamed` for a route without one, `unmatched` when no route accepted the call. */
  route: string;
  /** Set on the Kit's own session calls only. */
  operation?: UpstreamOperation;
  /** The call's method; `OTHER` for a method the transport does not support. */
  method: HttpMethod | 'OTHER';
  /** The backend's HTTP status, when an answer arrived. */
  status?: number;
  outcome: UpstreamOutcome;
  /** Milliseconds from the call to its outcome, the body read included: for a file, until its last byte. */
  durationMs: number;
  /**
   * The failure's code when it is a Kit code (`Bff.*`, `Backend.RateLimited`, `Backend.RequestFailed`) or a Tasselli
   * `Authentication.*` code the Kit knows; else absent.
   */
  errorCode?: string;
  /** The request's W3C trace id. */
  traceId?: string;
  /** The span id the call sent in `traceparent`: the parent of the backend's server span. */
  spanId?: string;
  /** The trace id the backend answered in `X-Tasselli-TraceId`, when valid. */
  backendTraceId?: string;
}

export interface TransportOptions<E extends BffEvent = BffEvent> {
  config: BffConfig<E>;
  /**
   * The send port. Defaults to the configured backend target: the global fetch against `backendOrigin`, or, with
   * `backendBinding`, the `fetch` of that binding in `bindings(event)`.
   */
  send?: Send<E>;
  /**
   * Returns the platform bindings of a request, where the default send port finds the binding `backendBinding`
   * names. On Cloudflare with SvelteKit 3 that is the `env` from `cloudflare:workers`: `bindings: () => env`.
   */
  bindings?: (event: E) => unknown;
  /** The upstream routes the product calls; anything else answers 404 `Bff.RouteRejected`. */
  routes: readonly RouteMatcher[];
  idempotency?: { header?: string };
  headers?: Partial<TransportHeaderNames>;
  responseHeaders?: readonly string[];
  /** Product headers added after the Kit's own; they cannot replace a header the Kit set. */
  extraHeaders?: (event: E, request: UpstreamRequest) => HeadersInit | undefined;
  /**
   * The presentation to forward. Defaults to the zone the request resolved (`locals.presentation`) and, as
   * `x-locale`, the language the person chose (`chosenLocale`); without a choice the backend applies its default.
   */
  presentation?: (event: E, settings: Readonly<BffSettings>) => { locale?: string | undefined; timeZone?: string | undefined };
  /** Milliseconds before an upstream call is abandoned with 503 `Bff.BackendUnavailable`. Defaults to 30000. */
  timeoutMs?: number;
  /**
   * The memory the files of `upload` routes may take together in this transport, three times the size of each. Defaults to
   * 64 MiB on Workers and 256 MiB on Node. Three times the largest `maxBytes` must fit in half of it. One person gets a
   * quarter, or what one file of that size takes when it is more.
   */
  uploadBudgetBytes?: number;
  /**
   * Called once per upstream call, synchronously, after its outcome is known, with bounded values only (see
   * `UpstreamObservation`): for metrics, spans or logs the host exports itself. A throw or a rejected promise is
   * ignored and never changes the call. Keep it cheap: it runs before the caller gets the answer. A file is reported when
   * its body has ended.
   */
  observe?: (observation: UpstreamObservation) => void;
}

export interface Transport<E extends BffEvent = BffEvent> {
  upstream<T = unknown>(event: E, path: string, options?: UpstreamOptions): Promise<UpstreamResult<T>>;
}

const methods = new Set<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const codePattern = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
const localePattern = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/;
const zonePattern = /^[A-Za-z0-9_+\-/]{1,64}$/;
// An action ticket: the 22-character selector (the challenge id), a dot and the 43-character secret.
const actionTicketPattern = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
// A remembered factor secret: 32 random bytes as unpadded base64url.
const rememberedFactorPattern = /^[A-Za-z0-9_-]{43}$/;
const routeName = /^[a-z][a-z0-9._-]{0,63}$/;
// The backend codes an observation may carry (Bff.* codes are the Kit's own, never a backend's): a closed list, so a metric label stays bounded whatever a backend answers.
const observedBackendCodes = new Set(
  [
    'AccessDenied', 'AccessPolicyUnavailable', 'AccountBlocked', 'AccountNotLinked', 'ActionAlreadyCompleted', 'ActionChallengeExpired',
    'ActionConfirmationLimit', 'ActionConfirmationNotConfigured', 'ActionConfirmationRequired', 'ActionPhraseMismatch', 'AlreadyUsed',
    'ApprovalExpired', 'ApprovalRefused', 'AttemptsExceeded', 'ClientRejected', 'Conflict', 'CsrfRejected', 'Denied', 'ElevationUnavailable', 'EmailConfirmationExhausted',
    'EmailConfirmationExpired', 'EmailConfirmationUsed', 'EmailConfirmationWrongCode', 'Expired', 'ExternalRejected', 'Forbidden',
    'InvalidCredentials', 'InvalidInput', 'InvalidLoginInformation', 'InvalidProof', 'InvalidRefreshToken', 'InvalidRequest',
    'InvalidSession', 'LastLoginMethod', 'MfaLoginRequired', 'MfaSetupRequired', 'NotFound', 'PasswordPolicy', 'PasswordWriteRefused', 'RateLimited',
    'ReauthenticationRejected', 'ReauthenticationRequired', 'RefreshConflict', 'RefreshSuperseded', 'RevocationDenied',
    'SessionRestricted', 'SessionRevoked', 'StepUpRequired', 'Unauthorized',
  ].map((code) => `Authentication.${code}`).concat('Backend.RateLimited', 'Backend.RequestFailed'),
);

// Where one call got to, filled in as it goes, for the observation.
interface Probe {
  route?: RouteMatcher;
  traceId?: string;
  spanId?: string;
  dispatched: boolean;
  status?: number;
  backendTraceId?: string;
  limit?: CallLimit;
  cause?: unknown;
  /** Reports a file when its body ends; taken by the call that hands one over. */
  fileEnded?: (cause?: unknown) => void;
  streaming?: true;
}

const clock = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

// Headers neither strategies nor product code may send: transport and hop-by-hop headers. Product code may not send
// browser-style authority either (cookies, Authorization, Host, forwarding, and X-Original-For, which a Tasselli 0.34
// access policy reads as a forwarded address and answers 503 for); only Kit strategies set cookies.
const hopByHop = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-connection']);
const authority = new Set(['cookie', 'authorization', 'proxy-authorization', 'forwarded', 'x-real-ip', 'true-client-ip', 'cf-connecting-ip', 'x-original-for']);
// Overrides some backends honour, which would get around the method or route allowlist.
const overrides = new Set(['x-http-method-override', 'x-http-method', 'x-method-override', 'x-original-url', 'x-rewrite-url']);
const forbiddenForProduct = (name: string) => hopByHop.has(name) || authority.has(name) || overrides.has(name) || name.startsWith('x-forwarded-');

function retryAfter(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (raw === null || !/^[1-9][0-9]{0,8}$/.test(raw)) return undefined;
  return Math.min(300, Number(raw));
}

// The exact deadline of Retry-After (delta seconds), kept apart from the capped wait; beyond a day it is dropped.
function retryDeadline(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (raw === null || !/^[1-9][0-9]{0,8}$/.test(raw) || Number(raw) > 86_400) return undefined;
  return Date.now() + Number(raw) * 1000;
}

function errorParams(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([name, item]) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) && ((typeof item === 'number' && Number.isFinite(item)) || (typeof item === 'string' && item.length <= 100)))
    .slice(0, 8);
  return entries.length ? (Object.fromEntries(entries) as Record<string, string | number>) : undefined;
}

// A validation error of the envelope names its fields on `error` itself, or one by one in `error.errors`.
function validationFields(body: { isSuccess?: unknown; error?: { errors?: unknown } }): ErrorField[] | undefined {
  const error = body.isSuccess === false && body.error && typeof body.error === 'object' ? body.error : undefined;
  return error && errorFieldList(Array.isArray(error.errors) ? error.errors : [error]);
}

// Tasselli 0.36 (RFC 0010) names on the envelope's error what an account change needs: the proof's level and the
// step-up methods that reach it on this client (401 AccountChangeProofRequired), or when a removal refused for a recent
// factor may be asked again (409 RecentFactorCooldown). They reach the browser as `params`: `level`, `methods` as the
// names the Kit speaks joined by commas (empty when none can be used here) and `availableAt`. A member of another shape
// is left out.
const changeLevels = new Set(['primary', 'multiFactor', 'phishingResistant']);
const changeMethods = new Set(['totp', 'passkey', 'deviceKeyApproval']);
const instantText = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
function accountChangeParams(code: string, status: number, body: { isSuccess?: unknown; error?: { level?: unknown; methods?: unknown; availableAt?: unknown } }): Record<string, string> | undefined {
  const error = body.isSuccess === false && body.error && typeof body.error === 'object' ? body.error : undefined;
  if (!error) return undefined;
  if (code === 'Authentication.AccountChangeProofRequired' && status === 401) {
    if (typeof error.level !== 'string' || !changeLevels.has(error.level) || !Array.isArray(error.methods) || error.methods.length > 8) return undefined;
    const methods = error.methods.filter((method, index, all): method is string => typeof method === 'string' && changeMethods.has(method) && all.indexOf(method) === index);
    return { level: error.level, methods: methods.join(',') };
  }
  if (code === 'Authentication.RecentFactorCooldown' && status === 409) {
    const at = error.availableAt;
    return typeof at === 'string' && instantText.test(at) && Number.isFinite(Date.parse(at)) ? { availableAt: at } : undefined;
  }
  return undefined;
}

// The pattern of a route for a whole path or query, whatever it says inside: `^/a|/b$` is anchored in its text only. The
// group captures nothing, so the numbers and names of the pattern's own groups stay.
const wholeMatch = (pattern: RegExp) => new RegExp(`^(?:${pattern.source})$`, pattern.flags);

// Long enough for an import, too short to stand for no timeout.
const maxRouteTimeoutMs = 600_000;

/** Builds the transport for the product's routes. Invalid route matchers throw at creation. */
export function createTransport<E extends BffEvent = BffEvent>(options: TransportOptions<E>): Transport<E> {
  const names: TransportHeaderNames = { ...tasselliHeaders, ...options.headers };
  const idempotencyHeader = options.idempotency?.header ?? 'Idempotency-Key';
  for (const value of [...Object.values(names), idempotencyHeader]) {
    if (!headerName.test(value)) throw new TypeError(`"${value}" is not a valid header name.`);
  }
  const uploadBudgetBytes = options.uploadBudgetBytes ?? (onWorkers() ? 64 : 256) * 1_048_576;
  if (!Number.isSafeInteger(uploadBudgetBytes) || uploadBudgetBytes < 1) throw new TypeError('uploadBudgetBytes must be a positive integer.');
  for (const route of options.routes) {
    if (!methods.has(route.method)) throw new TypeError(`Route method "${route.method}" is not supported.`);
    if (!route.path.source.startsWith('^') || !route.path.source.endsWith('$') || route.path.global || route.path.sticky) {
      throw new TypeError(`Route path ${route.path} must be anchored with ^ and $ and have no g or y flag.`);
    }
    if (route.query && (!route.query.source.startsWith('^') || !route.query.source.endsWith('$') || route.query.global || route.query.sticky)) {
      throw new TypeError(`Route query ${route.query} must be anchored with ^ and $ and have no g or y flag.`);
    }
    // Checked only with an observer, so a host that does not observe sees no change.
    if (options.observe !== undefined && route.name !== undefined && (typeof route.name !== 'string' || !routeName.test(route.name))) {
      throw new TypeError(`The name of route ${route.method} ${route.path} must be 1 to 64 characters of a-z, 0-9, ".", "_" and "-", starting with a letter.`);
    }
    if (route.timeoutMs !== undefined && (!Number.isInteger(route.timeoutMs) || route.timeoutMs < 1 || route.timeoutMs > maxRouteTimeoutMs)) {
      throw new TypeError(`The timeoutMs of route ${route.method} ${route.path} must be an integer from 1 to ${maxRouteTimeoutMs}.`);
    }
    if (route.abortWithRequest !== undefined && typeof route.abortWithRequest !== 'boolean') {
      throw new TypeError(`The abortWithRequest of route ${route.method} ${route.path} must be a boolean.`);
    }
    if (route.download !== undefined && typeof route.download !== 'boolean') throw new TypeError(`The download of route ${route.method} ${route.path} must be a boolean.`);
    if (route.download && (route.redirect || route.conditional || route.confirmable)) {
      throw new TypeError(`Route ${route.method} ${route.path} cannot be download together with redirect, conditional or confirmable: their answers have no file.`);
    }
    checkUploadRoute(route, uploadBudgetBytes);
  }
  const matchers = options.routes.map((route) => ({ route, path: wholeMatch(route.path), query: route.query && wholeMatch(route.query) }));
  function routeOf(method: HttpMethod, path: string, query: string): RouteMatcher {
    if (!methods.has(method) || !safePath(path) || (query !== '' && (!query.startsWith('?') || /[#\s]/.test(query)))) {
      throw new AppError('Bff.RouteRejected', 404);
    }
    const route = matchers.find((candidate) => candidate.route.method === method && candidate.path.test(path) && (query === '' || candidate.query?.test(query) === true))?.route;
    if (!route) throw new AppError('Bff.RouteRejected', 404);
    return route;
  }
  const passed = new Set((options.responseHeaders ?? defaultResponseHeaders).map((name) => name.toLowerCase()));
  // Backend session cookies stay in the BFF; a product cannot pass them to the browser.
  if (passed.has('set-cookie')) throw new TypeError('responseHeaders cannot pass set-cookie to the browser.');
  // Every header the transport may set, whether or not it does on a given request.
  const kitOwned = new Set([...Object.values(names), idempotencyHeader, 'accept', 'origin', 'content-type', 'if-none-match', 'if-match', 'if-modified-since', 'if-unmodified-since', 'if-range'].map((name) => name.toLowerCase()));
  if (options.bindings !== undefined && typeof options.bindings !== 'function') throw new TypeError('bindings must be a function that returns the platform bindings.');
  const send = options.send ?? defaultSend(options.config, options.bindings);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const presentation =
    options.presentation ??
    ((event: E, settings: Readonly<BffSettings>) => ({
      locale: chosenLocale(event.cookies, { locales: settings.presentation.locales }),
      timeZone: (event.locals as { presentation?: { timeZone?: string } }).presentation?.timeZone ?? settings.presentation.defaultTimeZone,
    }));

  const readAddress = clientAddressReader();

  type CallOptions = UpstreamOptions & ElevationRetry & Pick<ElevationRecovery, typeof onAmbiguousElevation> & ObservedOperation & ShortLimit;
  const observe = options.observe;
  if (observe !== undefined && typeof observe !== 'function') throw new TypeError('observe must be a function.');

  function report(probe: Probe, request: CallOptions, started: number, error: unknown, status?: number) {
    try {
      const method = request.method ?? 'GET';
      let outcome: UpstreamOutcome = 'ok';
      if (error !== undefined) {
        const cause = probe.cause as { name?: unknown } | undefined;
        if (!probe.dispatched) outcome = 'not_dispatched';
        else if (probe.limit?.timedOut()) outcome = 'timeout';
        else if (cause?.name === 'AbortError') outcome = 'aborted';
        else outcome = 'error';
      }
      const code = isAppError(error) ? error.code : undefined;
      const known = code !== undefined && (/^Bff\.[A-Za-z]{1,60}$/.test(code) || observedBackendCodes.has(code));
      const operation = request[observedOperation];
      const answered = status ?? probe.status;
      const observation: UpstreamObservation = {
        route: probe.route ? (probe.route.name ?? 'unnamed') : 'unmatched',
        ...(operation === undefined ? {} : { operation }),
        method: methods.has(method) ? method : 'OTHER',
        ...(answered === undefined ? {} : { status: answered }),
        outcome,
        durationMs: Math.max(0, clock() - started),
        ...(known ? { errorCode: code } : {}),
        ...(probe.traceId === undefined ? {} : { traceId: probe.traceId }),
        ...(probe.spanId === undefined ? {} : { spanId: probe.spanId }),
        ...(probe.backendTraceId === undefined ? {} : { backendTraceId: probe.backendTraceId }),
      };
      const returned = observe!(Object.freeze(observation)) as unknown;
      if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') (returned as PromiseLike<unknown>).then(undefined, () => undefined);
    } catch {
      // The observer never changes the call.
    }
  }

  function upstream<T>(event: E, path: string, request: CallOptions = {}): Promise<UpstreamResult<T>> {
    if (!observe) return call<T>(event, path, request, undefined);
    const started = clock();
    const probe: Probe = { dispatched: false };
    probe.fileEnded = (cause) => {
      probe.cause = cause;
      report(probe, request, started, cause === undefined ? undefined : new AppError('Bff.BackendUnavailable', 503));
    };
    return call<T>(event, path, request, probe).then(
      (result) => {
        if (!probe.streaming) report(probe, request, started, undefined, result.status);
        return result;
      },
      (error: unknown) => {
        report(probe, request, started, error ?? new Error());
        throw error;
      },
    );
  }

  async function call<T>(event: E, path: string, request: CallOptions, probe: Probe | undefined): Promise<UpstreamResult<T>> {
    const method = request.method ?? 'GET';
    const query = request.query ?? '';
    const route = routeOf(method, path, query);
    if (probe) probe.route = route;

    const settings = options.config(event);
    const locals = event.locals as TraceLocals | undefined;
    if (locals && !locals.trace) locals.trace = await traceFromRequest(new Headers());
    const trace: Trace = locals?.trace ?? (await traceFromRequest(new Headers()));

    const headers = new Headers({ Accept: route.download ? '*/*' : 'application/json', Origin: settings.publicOrigin });
    // A compressed file has no length to check, and a runtime can take one that was cut short for a whole one.
    if (route.download) headers.set('Accept-Encoding', 'identity');
    const { address } = readAddress(event);
    if (address !== undefined) headers.set(names.clientIp, address);
    headers.set(names.bffSecret, settings.bffSecret);
    const traceparent = childTraceparent(trace);
    headers.set(names.traceparent, traceparent);
    if (probe && isTraceId(trace.traceId)) {
      probe.traceId = trace.traceId;
      probe.spanId = traceparent.slice(36, 52);
    }
    if (settings.traceSecret) headers.set(names.traceSecret, settings.traceSecret);
    const { locale, timeZone } = presentation(event, settings);
    if (locale && localePattern.test(locale)) headers.set(names.locale, locale);
    if (timeZone && zonePattern.test(timeZone)) headers.set(names.timeZone, timeZone);
    const hasBody = request.body !== undefined || request.rawBody !== undefined;
    if (hasBody && method === 'GET') throw new TypeError('A GET request cannot carry a body.');
    if (hasBody || (method !== 'GET' && !route.bodyless)) headers.set('Content-Type', request.contentType ?? 'application/json');
    if (request.idempotencyKey !== undefined && request.requireIdempotent && !route.idempotent && !route.confirmable) throw new AppError('Bff.InvalidConfiguration', 503);
    if ((request.actionExpected !== undefined || request.actionTicket !== undefined) && !route.confirmable) throw new AppError('Bff.InvalidConfiguration', 503);
    if (request.idempotencyKey !== undefined && (route.idempotent || route.confirmable)) {
      if (!idempotencyKeyPattern.test(request.idempotencyKey)) throw new AppError('Bff.InvalidRequest', 400);
      headers.set(idempotencyHeader, request.idempotencyKey);
    }
    if (request.actionExpected === true) headers.set(names.actionExpected, '1');
    if (request.actionTicket !== undefined) {
      if (typeof request.actionTicket !== 'string' || !actionTicketPattern.test(request.actionTicket)) throw new AppError('Bff.InvalidConfiguration', 503);
      headers.set(names.actionTicket, request.actionTicket);
    }
    if (request.rememberedFactor !== undefined) {
      if (typeof request.rememberedFactor !== 'string' || !rememberedFactorPattern.test(request.rememberedFactor)) throw new AppError('Bff.InvalidConfiguration', 503);
      headers.set(names.rememberedFactor, request.rememberedFactor);
    }
    if (request.ifNoneMatch !== undefined) {
      if (!route.conditional || method !== 'GET') throw new AppError('Bff.InvalidConfiguration', 503);
      if (typeof request.ifNoneMatch !== 'string' || !entityTag.test(request.ifNoneMatch)) throw new AppError('Bff.InvalidInput', 400);
      headers.set('If-None-Match', request.ifNoneMatch);
    }
    if (request.ifMatch !== undefined) {
      if (!route.conditional || method === 'GET') throw new AppError('Bff.InvalidConfiguration', 503);
      if (typeof request.ifMatch !== 'string' || !strongEntityTag.test(request.ifMatch)) throw new AppError('Bff.InvalidInput', 400);
      headers.set('If-Match', request.ifMatch);
    }
    const forwarded = new Headers(forwardedHeaders(settings));
    for (const [name, value] of forwarded) headers.set(name, value);
    const strategyHeaders = headersFrom(request.headers);
    for (const [name, value] of strategyHeaders) {
      if (kitOwned.has(name) || forwarded.has(name) || hopByHop.has(name)) throw new TypeError(`Strategy header "${name}" is owned by the Kit transport.`);
      headers.set(name, value);
    }
    const strategy = new Set(strategyHeaders.keys());
    for (const [name, value] of headersFrom(options.extraHeaders?.(event, { method, path, query, route }) ?? undefined)) {
      if (kitOwned.has(name) || strategy.has(name) || forbiddenForProduct(name)) throw new TypeError(`extraHeaders cannot set the header "${name}".`);
      headers.set(name, value);
    }
    if (request.forwardUserAgent) {
      const agent = forwardedUserAgent(event.request.headers);
      if (agent === undefined) headers.delete('user-agent');
      else headers.set('User-Agent', agent);
    }

    // Before the file is taken: an upload that lapsed meanwhile has none any more.
    const limitMs = Math.min(route.timeoutMs ?? timeoutMs, request[shortLimit] ?? Infinity);
    uploadCalls.get(event.request)?.(limitMs);
    let raw: string | Blob | undefined;
    if (request.rawBody && typeof request.rawBody !== 'string') {
      if (!route.upload || typeof request.rawBody.blob !== 'function') throw new AppError('Bff.InvalidConfiguration', 503);
      raw = request.rawBody.blob();
      checkUpload(route.upload, headers.get('Content-Type'), raw.size);
    } else raw = request.rawBody as string | undefined;

    let target: Upstream;
    let response: Response;
    let dispatched = false;
    const limit = callLimit(limitMs, route.abortWithRequest || route.download ? event.request.signal : undefined);
    if (probe) probe.limit = limit;
    // Raced with the abort too, so a send port that ignores the signal cannot hold the request or its body.
    const { signal, aborted } = limit;
    try {
      target = send(event);
      const url = new URL(path + query, target.origin);
      if (url.origin !== new URL(target.origin).origin || url.pathname !== path) throw new AppError('Bff.RouteRejected', 404);
      const body = raw ?? (request.body === undefined ? undefined : JSON.stringify(request.body));
      const init: RequestInit = { method, headers, body, redirect: 'manual', cache: 'no-store', signal };
      const dispatch = target.dispatch;
      if (dispatch) {
        const href = url.href;
        const attempt = async () => {
          const token = Symbol('notDispatched') as NotDispatched;
          dispatched = true;
          if (probe) probe.dispatched = true;
          const answer = await Promise.race([dispatch.call(target, new URL(href), { ...init, headers: new Headers(headers) }, token), aborted]);
          if (answer === token) {
            dispatched = false;
            return undefined;
          }
          if (!(answer instanceof Response)) throw new AppError('Bff.BackendUnavailable', 503);
          return answer;
        };

        let answer = await attempt();
        const retry = request[retryUndispatchedElevation];
        if (!answer && retry && !signal.aborted) {
          if (!retry()) throw new AppError('Bff.StepUpRequired', 409);
          answer = await attempt();
        }
        if (!answer) throw new AppError('Bff.BackendUnavailable', 503);
        response = answer;
      } else {
        dispatched = true;
        if (probe) probe.dispatched = true;
        response = await Promise.race([target.fetch(url, init), aborted]);
      }
    } catch (error) {
      limit.release();
      if (probe) {
        probe.cause = error;
        // Only a token returned for every attempt leaves the call undispatched.
        probe.dispatched = dispatched;
      }
      if (dispatched && (!isAppError(error) || error.code === 'Bff.BackendUnavailable')) request[onAmbiguousElevation]?.();
      if (isAppError(error)) throw error;
      throw new AppError('Bff.BackendUnavailable', 503);
    }

    if (probe) {
      probe.status = response.status;
      const answered = response.headers.get('x-tasselli-traceid');
      if (isTraceId(answered)) probe.backendTraceId = answered;
    }
    let streaming = false;
    try {
      // A 304 is the answer to the validator this call sent, on a conditional route, and nothing else.
      const notModified = response.status === 304 && route.conditional === true && request.ifNoneMatch !== undefined;
      const redirected = response.status >= 300 && response.status < 400 && !notModified;
      // Refused before any strategy reads the answer, so a refused redirect changes no held cookie.
      if (redirected && (!route.redirect || response.status === 304)) throw new AppError('Bff.InvalidBackendResponse', 502);
      // Part of a file nobody asked for, and an answer that says it has none.
      if (route.download && (response.status === 206 || response.status === 205)) throw new AppError('Bff.InvalidBackendResponse', 502);
      request.onResponse?.(response.headers, response.status);
      const backendTraceId = [response.headers.get('x-tasselli-traceid')].find(isTraceId);
      const resolvedLocale = response.headers.get('x-resolved-locale');
      const resolvedZone = response.headers.get('x-resolved-timezone');
      // The backend may resolve a locale to a region of an allowed one (de to de-DE), never to another language.
      const allowedLocale = (value: string) =>
        localePattern.test(value) && settings.presentation.locales.some((locale) => value === locale || value.toLowerCase().startsWith(`${locale.toLowerCase()}-`));
      // The resolved presentation is a pair: neither (an early answer, a 429) or both, each valid; one alone is a fault.
      if (
        (resolvedLocale === null) !== (resolvedZone === null) ||
        (resolvedLocale !== null && !allowedLocale(resolvedLocale)) ||
        (resolvedZone !== null && !zonePattern.test(resolvedZone))
      ) {
        throw new AppError('Bff.InvalidBackendResponse', 502);
      }
      const isFile = route.download === true && response.status >= 200 && response.status < 300 && response.status !== 204;
      const text = isFile ? '' : await Promise.race([response.text(), aborted]);
      if (notModified && text !== '') throw new AppError('Bff.InvalidBackendResponse', 502);
      let data: unknown = null;
      if (text && /^application\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get('content-type') ?? '')) {
        try {
          data = JSON.parse(text);
        } catch {
          throw new AppError('Bff.InvalidBackendResponse', 502);
        }
      }
      if (response.status >= 400) {
        request.onError?.(data, response.status);
        const body = (data && typeof data === 'object' ? data : {}) as { code?: unknown; isSuccess?: unknown; error?: { code?: unknown; factorElsewhere?: unknown; level?: unknown; methods?: unknown; availableAt?: unknown; errors?: unknown }; traceId?: unknown; params?: unknown; userId?: unknown; factorElsewhere?: unknown };
        // Bff.* codes are decisions of the BFF itself; a backend cannot answer with one.
        const named = (value: unknown) => (typeof value === 'string' && codePattern.test(value) && !value.startsWith('Bff.') ? value : undefined);
        const code =
          named(body.code) ??
          (body.isSuccess === false ? named(body.error?.code) : undefined) ??
          (response.status === 429 ? 'Backend.RateLimited' : 'Backend.RequestFailed');
        const traceId = backendTraceId ?? (isTraceId(body.traceId) ? body.traceId : undefined);
        if (traceId && locals?.trace) locals.trace.backendTraceId = traceId;
        // A 401 carries a wait only as the authentication lockout of the backend, never as an ordinary refusal, and a 409
        // only while the first request with the same idempotency key runs: the one conflict that the same request settles.
        const limited =
          response.status === 429 ||
          response.status === 503 ||
          (response.status === 401 && code === 'Authentication.AttemptsExceeded') ||
          (response.status === 409 && code === 'Idempotency.InProgress');
        const wait = limited ? retryAfter(response) : undefined;
        const deadline = limited ? retryDeadline(response) : undefined;
        const userId = route.errorUserId && typeof body.userId === 'string' && canonicalGuid.test(body.userId) ? body.userId : undefined;
        const fields = route.errorFields ? validationFields(body) : undefined;
        if (response.status >= 500) request[onAmbiguousElevation]?.();
        // Tasselli 0.35 marks an MfaSetupRequired whose one factor is a device key of another client (a native app), on
        // the envelope's error or in the session login's flat body: `params.reason` says so to the browser.
        const elsewhere = code === 'Authentication.MfaSetupRequired' && (body.factorElsewhere === true || (body.isSuccess === false && body.error?.factorElsewhere === true));
        const change = accountChangeParams(code, response.status, body);
        const params = elsewhere ? { ...errorParams(body.params), reason: 'factorElsewhere' } : change ? { ...errorParams(body.params), ...change } : errorParams(body.params);
        throw new AppError(code, response.status, { source: 'backend', retryAfterSeconds: wait, ...(deadline === undefined ? {} : { retryAt: deadline }), params, ...(userId ? { userId } : {}), ...(fields ? { fields } : {}) });
      }
      const browser = new Headers();
      for (const [name, value] of response.headers) if (passed.has(name)) browser.set(name, value);
      // A Location naming the backend would disclose its origin to the browser; it stays in upstreamHeaders only.
      const location = browser.get('location');
      if (location !== null) {
        try {
          const named = new URL(location, target!.origin).origin;
          const backends = [new URL(target!.origin).origin, ...(settings.backend.origin === undefined ? [] : [new URL(settings.backend.origin).origin])];
          if (backends.includes(named)) browser.delete('location');
        } catch {
          browser.delete('location');
        }
      }
      if (request.parse && !isFile && response.status >= 200 && response.status < 300 && response.status !== 204) {
        try {
          data = request.parse(data);
        } catch {
          throw new AppError('Bff.InvalidBackendResponse', 502);
        }
      }
      const tag = route.conditional ? response.headers.get('etag') : null;
      let file: UpstreamFile | undefined;
      if (isFile) {
        const contentLength = fileLength(response.headers);
        file = {
          body: fileBody(response.body, contentLength, limit, probe?.fileEnded),
          contentType: response.headers.get('content-type'),
          contentDisposition: response.headers.get('content-disposition'),
          contentLength,
        };
        streaming = true;
        if (probe) probe.streaming = true;
      }
      return {
        status: response.status,
        data: data as T,
        headers: browser,
        upstreamHeaders: response.headers,
        location: redirected ? response.headers.get('location') : null,
        etag: tag !== null && entityTag.test(tag) ? tag : null,
        ...(file ? { file } : {}),
      };
    } catch (error) {
      if (probe) probe.cause = error;
      if (isAppError(error)) throw error;
      if (response.status < 400 || response.status >= 500) request[onAmbiguousElevation]?.();
      throw new AppError('Bff.BackendUnavailable', 503);
    } finally {
      // After the body, never after the headers: the limit covers a body that does not end. A file does both by itself.
      if (!streaming) limit.release();
      // An answer refused before its body was read: nothing else would free the connection now.
      if (!streaming && !response.bodyUsed) void response.body?.cancel().catch(() => undefined);
    }
  }

  const transport: Transport<E> = { upstream };
  uploadGates.set(transport, { route: (method, path) => routeOf(method, path, ''), budget: uploadBudget(uploadBudgetBytes, Math.max(0, ...options.routes.map((route) => route.upload?.maxBytes ?? 0))) });
  return transport;
}

/**
 * The JSON answer for an error: `{ code, source, status, traceId }`, plus `retryAfterSeconds` (capped at 300),
 * `retryAt` (the exact deadline, ms since the epoch), `params`, `userId`, `fields` and `challenge` (a held action confirmation challenge) when set, with Retry-After.
 * A body the runtime stopped at its own limit (adapter-node's `BODY_SIZE_LIMIT`) answers 413 `Bff.InputTooLarge`. Unknown
 * errors answer 500 `Bff.Unexpected` without detail, and one line in the log gives the trace id, the error's class and
 * where it was thrown, never its message.
 */
export function errorResponse(error: unknown, event: Pick<BffEvent, 'locals'>): Response {
  if (!isAppError(bodyError(error))) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Unexpected error: ${errorOrigin(error)}`);
  return answerError(error, event);
}
