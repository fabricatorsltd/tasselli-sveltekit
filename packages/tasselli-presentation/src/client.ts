// Browser helpers for calls to the product's own BFF. Requests carry the BFF CSRF token and a request id that stays
// the same when the same write is retried, so the BFF can tell a retry from a second write. Errors are typed and keep
// the trace id the BFF attached, to show as a reference.

import { nextPagePerson, nobodyYet, type PageEvent } from './page-person.ts';

export type ErrorSource = 'bff' | 'backend';

/** One field of a validation error: its name and the code of what is wrong. Show your own text for the code. */
export interface ErrorField {
  field: string;
  code: string;
  max?: number;
}

/** A failed call to the BFF, from its JSON error envelope. */
export class AppRequestError extends Error {
  readonly code: string;
  readonly source: ErrorSource;
  /** HTTP status, or 0 when no answer arrived. */
  readonly status: number;
  /** True when the write may have happened anyway: the network failed or the answer was cut off. */
  readonly outcomeUnknown: boolean;
  /** Seconds to wait before retrying, capped at 300. */
  readonly retryAfterSeconds: number | undefined;
  /** The absolute time (ms since the epoch) before which a retry is refused, from the answer; not capped. */
  readonly retryAt: number | undefined;
  readonly traceId: string | undefined;
  readonly params: Readonly<Record<string, string | number>> | undefined;
  /** The person a bulk operation stopped at (a canonical lowercase Guid), when the BFF route names one. */
  readonly userId: string | undefined;
  /** The held challenge of a 403 `Bff.ActionConfirmationRequired` (Tasselli 0.34 action confirmation), else undefined. */
  readonly challenge: ActionChallenge | undefined;
  /** The fields of a validation error, when the BFF route names them. They come from the backend: show them as text. */
  readonly fields?: readonly ErrorField[] | undefined;

  constructor(
    code: string,
    source: ErrorSource,
    status: number,
    details: { outcomeUnknown?: boolean; retryAfterSeconds?: number; retryAt?: number; traceId?: string; params?: Readonly<Record<string, string | number>>; userId?: string; challenge?: ActionChallenge; fields?: readonly ErrorField[] } = {},
  ) {
    super(code);
    this.name = 'AppRequestError';
    this.code = code;
    this.source = source;
    this.status = status;
    this.outcomeUnknown = details.outcomeUnknown ?? false;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.retryAt = details.retryAt ?? (details.retryAfterSeconds === undefined ? undefined : Date.now() + details.retryAfterSeconds * 1000);
    this.traceId = details.traceId;
    this.params = details.params;
    this.userId = details.userId;
    this.challenge = details.challenge;
    this.fields = details.fields;
  }
}

/**
 * What the BFF tells the browser of the challenge a confirmable write was answered with (Tasselli 0.34): every member of
 * the host's challenge except its id, and `originalRequestId`, the request id the write was first sent with, which names
 * the held challenge for `/action-confirmations/verify` and for the write's resume. The texts come from the host after
 * authorization: show them as text, never as markup.
 */
export interface ActionChallenge {
  originalRequestId: string;
  action: string;
  /** `required` (no usable ticket), `expired` (the ticket lapsed or is unknown), `changed` (the state moved) or `stale` (the authentication is too old). */
  reason: 'required' | 'expired' | 'changed' | 'stale';
  resource: { kind: string; displayName: string };
  count: number;
  /** What the person must type, or null when the action asks for no phrase. */
  phrase: { text: string; caseSensitive: boolean } | null;
  /** The authentication the verification demands, or null when the session's own suffices. */
  assurance: { level: string; maximumAgeSeconds: number } | null;
  /** The step-up methods that meet it for this account: `primary` (password or provider), `totp`, `passkey`, `deviceKeyApproval` (Tasselli 0.39). */
  methods: Array<'primary' | 'totp' | 'passkey' | 'deviceKeyApproval'>;
  attemptsLeft: number;
  expiresAt: string;
}

/** A 32-hex trace id, or undefined. */
export function traceCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) && !/^0+$/.test(value) ? value : undefined;
}

/**
 * What a failed operation means for the person, from its error:
 * - `aborted`: the caller cancelled it; the request id is kept, so sending the same call again settles the receipt;
 * - `stale`: the signed-in person changed while it ran, and its answer was discarded;
 * - `unknown`: it may have run (no answer, a cut-off answer, a 5xx or `Bff.OutcomeUnknown`); send the same call again;
 * - `rate-limited`: wait until `retryAt`;
 * - `password-write-refused`: 409 `Authentication.PasswordWriteRefused`, nothing was written;
 * - `conflict`: any other 409, with its own code;
 * - `refused`: any other refusal.
 */
export type OperationOutcome = 'aborted' | 'stale' | 'unknown' | 'rate-limited' | 'password-write-refused' | 'conflict' | 'refused';

export function operationOutcome(error: unknown): OperationOutcome {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return 'aborted';
  if (!(error instanceof AppRequestError)) return 'unknown';
  if (error.code === 'Bff.StaleResponse') return 'stale';
  if (error.status === 429) return 'rate-limited';
  if (error.outcomeUnknown) return 'unknown';
  if (error.status === 409 && error.code === 'Authentication.PasswordWriteRefused') return 'password-write-refused';
  if (error.status === 409) return 'conflict';
  return 'refused';
}

/** The trace id of a failed request, to show as its reference. */
export function errorReference(error: unknown): string | undefined {
  return error instanceof AppRequestError ? error.traceId : undefined;
}

const codePattern = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

// The challenge member of a 403 `Bff.ActionConfirmationRequired`, rebuilt from its checked members; anything else is
// not the BFF's answer and reads as no challenge.
function challengeOf(value: unknown): ActionChallenge | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (item: unknown, max: number, empty = false) => (typeof item === 'string' && item.length <= max && (empty || item !== '') ? item : undefined);
  const count = (item: unknown) => (Number.isSafeInteger(item) && (item as number) >= 0 ? (item as number) : undefined);
  const object = (item: unknown) => (item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined);
  const originalRequestId = text(raw.originalRequestId, 64);
  const action = text(raw.action, 128);
  const reason = raw.reason === 'required' || raw.reason === 'expired' || raw.reason === 'changed' || raw.reason === 'stale' ? raw.reason : undefined;
  const resource = object(raw.resource);
  const kind = text(resource?.kind, 64);
  const displayName = text(resource?.displayName, 200, true);
  const phrase = raw.phrase === null ? null : object(raw.phrase);
  const assurance = raw.assurance === null ? null : object(raw.assurance);
  const methods = Array.isArray(raw.methods) && raw.methods.length <= 4 && raw.methods.every((method) => method === 'primary' || method === 'totp' || method === 'passkey' || method === 'deviceKeyApproval') ? (raw.methods as ActionChallenge['methods']) : undefined;
  const total = count(raw.count);
  const attemptsLeft = count(raw.attemptsLeft);
  const expiresAt = text(raw.expiresAt, 64);
  if (!originalRequestId || !action || !reason || !kind || displayName === undefined || phrase === undefined || assurance === undefined || !methods || total === undefined || attemptsLeft === undefined || !expiresAt) return undefined;
  const phraseText = phrase === null ? null : text(phrase.text, 256);
  if (phrase !== null && (phraseText === undefined || typeof phrase.caseSensitive !== 'boolean')) return undefined;
  const level = assurance === null ? null : text(assurance.level, 32);
  const age = assurance === null ? null : count(assurance.maximumAgeSeconds);
  if (assurance !== null && (level === undefined || age === undefined)) return undefined;
  return {
    originalRequestId,
    action,
    reason,
    resource: { kind, displayName },
    count: total,
    phrase: phrase === null ? null : { text: phraseText!, caseSensitive: phrase.caseSensitive as boolean },
    assurance: assurance === null ? null : { level: level!, maximumAgeSeconds: age! },
    methods,
    attemptsLeft,
    expiresAt,
  };
}

function params(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([name, item]) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) && ((typeof item === 'number' && Number.isFinite(item)) || (typeof item === 'string' && item.length <= 100)))
    .slice(0, 8);
  return entries.length ? (Object.fromEntries(entries) as Record<string, string | number>) : undefined;
}

// The BFF's bounds, checked again: 20 entries, names and codes of plain characters, no other member.
function errorFields(value: unknown): ErrorField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: ErrorField[] = [];
  for (const entry of value) {
    const { field, code, max } = (entry ?? {}) as { field?: unknown; code?: unknown; max?: unknown };
    if (typeof field !== 'string' || field.length > 100 || !/^[A-Za-z0-9_]+(?:\[\d+\])*(?:\.[A-Za-z0-9_]+(?:\[\d+\])*)*$/.test(field)) continue;
    if (typeof code !== 'string' || code.length > 64 || !/^(?!Bff\.)[A-Za-z0-9._]+$/.test(code)) continue;
    if (max != null && !(Number.isSafeInteger(max) && (max as number) >= 0)) continue;
    fields.push({ field, code, ...(max == null ? {} : { max: max as number }) });
    if (fields.length === 20) break;
  }
  return fields.length ? fields : undefined;
}

/** The typed error of a non-2xx answer. Error bodies are optional and never shown verbatim. */
export async function requestError(response: Response): Promise<AppRequestError> {
  let body: { code?: unknown; source?: unknown; traceId?: unknown; params?: unknown; retryAfterSeconds?: unknown; retryAt?: unknown; userId?: unknown; challenge?: unknown; fields?: unknown } = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as typeof body;
  } catch {
    // Not JSON: the status speaks for itself.
  }
  const raw = response.headers.get('retry-after') ?? '';
  const retryAfterSeconds = /^[1-9][0-9]{0,8}$/.test(raw) ? Math.min(300, Number(raw)) : undefined;
  const code = typeof body.code === 'string' && codePattern.test(body.code) ? body.code : 'Bff.RequestRejected';
  // The BFF's exact deadline: a time within the next 24 hours, else the capped wait.
  const retryAt = typeof body.retryAt === 'number' && Number.isSafeInteger(body.retryAt) && body.retryAt > Date.now() && body.retryAt <= Date.now() + 86_400_000 ? body.retryAt : undefined;
  const challenge = code === 'Bff.ActionConfirmationRequired' ? challengeOf(body.challenge) : undefined;
  const fields = errorFields(body.fields);
  return new AppRequestError(
    code,
    body.source === 'backend' ? 'backend' : 'bff',
    response.status,
    {
      // A file refused for lack of memory was never sent.
      outcomeUnknown: (response.status >= 500 && code !== 'Bff.UploadsBusy') || code === 'Bff.OutcomeUnknown',
      retryAfterSeconds,
      ...(retryAt === undefined ? {} : { retryAt }),
      traceId: traceCode(body.traceId) ?? traceCode(response.headers.get('x-trace-id')),
      params: params(body.params),
      ...(challenge ? { challenge } : {}),
      ...(fields ? { fields } : {}),
      ...(typeof body.userId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.userId) ? { userId: body.userId } : {}),
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The authentication state. It mirrors `CeremonyState` of the BFF package (`/ceremonies`), which this isomorphic
// package must not import; a type test in the BFF package keeps the two in step.

export type SecondFactorMethod = 'totp' | 'passkey' | 'recovery' | 'deviceKeyApproval';

/** The signed-in person (Tasselli authentication state version 2, without tenants). */
export interface AuthIdentity<P = unknown> {
  userId: string;
  authority: string;
  session: {
    id: string;
    assurance: string;
    authenticatedAt: string;
    absoluteExpiresAt: string;
    /** The instant after which the host refuses this session whatever the browser does (Tasselli 0.40); compare it with `serverTime`, never with the browser's clock. Absent on an older host. */
    endsAt?: string;
    restriction: { kind: string; expiresAt: string | null } | null;
    elevation: { assurance: string; method: string; expiresAt: string } | null;
  };
  degradedRecovery: boolean;
  factors: { password: boolean; totp: boolean; passkeys: number; recoveryCodes: boolean };
  /** `factorElsewhere` (Tasselli 0.35): present, and true, only when the one factor is a device key of another client, a native app; nothing can be enrolled here. `recoveryReplacement` (the Tasselli release after 0.40.0): present, and true, only in a session opened with a recovery code that may replace a lost factor. */
  mfa: { required: boolean; setupRequired: boolean; enforceFrom: string | null; allowedFactors: string[]; factorElsewhere?: true; recoveryReplacement?: true };
  password?: { changeRequired: boolean; policy: { minimumLength: number; maximumLength: number; minimumCharacterClasses: number } };
  loginMethods: string[];
  stepUp: { assurance: string; methods: string[] };
  reauthentication: { password: boolean; providers: string[] };
  actor?: { userId: string };
  /** What the access policy says about this request (Tasselli 0.34); absent without it. */
  access?: {
    zone: { id: string; displayName: string } | null;
    reason: string | null;
    /** The remembered factor (Tasselli 0.34, only with `RememberedFactor`): `active` when this session or this browser holds one that is good; `expiresAt` its end. */
    rememberedFactor?: { active: boolean; expiresAt: string | null; scope: 'zone' | 'anyNetwork' | null };
    /** The relaxations a login from this address would get now; empty when none applies. */
    relaxations?: string[];
  };
  /**
   * What this host can do (Tasselli 0.34): `actionConfirmation` is true when a confirmable write may be sent before the person
   * confirms; `idempotencyKey` (the Tasselli release after 0.40.0) is there when the host keeps idempotency keys.
   */
  features?: { actionConfirmation: boolean; idempotencyKey?: true };
  /** The account change rule (Tasselli 0.36, RFC 0010), present only in `FreshFactor` mode: each password or factor change needs a step-up begun for it. */
  accountChange?: { mode: 'freshFactor'; removalLevel: 'matchRemoved' | 'multiFactor'; maximumAgeSeconds: number };
  /** The host's clock when it read this state (Tasselli 0.40); absent on an older host. */
  serverTime?: string;
  product: P | null;
}

/**
 * The BFF state (`<apiBase>/state`, and `state` of every operation answer). `View` is the product's view of the
 * checked snapshot (`stateView` of the BFF session), present only when the BFF projects one.
 */
export type AuthState<P = unknown, View = unknown> = (
  | { status: 'authenticated'; identity: AuthIdentity<P>; view?: View }
  | {
      status: 'anonymous';
      /** The session ended because its refresh was refused. */
      sessionError?: 'expired-or-revoked';
      /** Why, when Tasselli's access policy refused it: `Authentication.MfaLoginRequired` (sign in again with a second factor). */
      sessionErrorCode?: string;
    }
  | { status: 'second-factor-required'; methods: SecondFactorMethod[]; expiresAt: number; rememberFactorOffered?: true; rememberFactorScope?: 'zone' | 'anyNetwork' }
  | {
      status: 'unavailable';
      error: { code: string; status: number; retryAt?: number };
      /** The BFF's clock, in the answer of a read with `renew: false` only. */
      serverTime?: string;
    }
) & {
  /** The token every write sends in the CSRF header. */
  csrf: string;
  /** The code of a flow that failed outside an operation (an OIDC callback). */
  flowError?: string;
  /** `factorElsewhere` beside `flowError` when the one factor is a device key of another client, a native app (Tasselli 0.35). */
  flowErrorReason?: 'factorElsewhere';
  /** The opaque scope for cancelling the pending anonymous flow shown by this state. */
  flow?: string;
  /** How the last OIDC flow of this browser ended, present once in the state read after its callback. */
  oidc?: OidcOutcome;
};

/** What an OIDC flow was for. `test` tried the connection of a provider and signed nobody in (Tasselli 0.40). */
export type OidcPurpose = 'login' | 'link' | 'reauthenticate' | 'test';

/**
 * How an OIDC flow ended: the backend accepted its callback, or refused it with `code`. For a test, `completed` says
 * that the host has a result to read, not that the test passed.
 */
export interface OidcOutcome {
  provider: string;
  purpose?: OidcPurpose;
  outcome: 'completed' | 'rejected';
  code?: string;
  /** Set when a product bridge flow came back from its provider and waits for its resume operation. */
  next?: 'resume';
}

/** The browser methods of a BFF operation: POST by default, and the methods an entry lists (`methods`). */
export type OperationMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Options of one operation. */
export interface OperationOptions {
  method?: OperationMethod;
  /**
   * Cancels the call. A cancelled call rejects with an `AbortError` and keeps its request id: whether or not the BFF
   * ran it, sending the same call again (same method, path and body) is answered from its receipt.
   */
  signal?: AbortSignal;
  /**
   * The call is the first send of a confirmable write (a `confirm` entry of the BFF's table, Tasselli 0.34 action
   * confirmation): the BFF then refuses it with 409 `Bff.ActionConfirmationUnavailable`, before any upstream call, unless
   * the host says it can challenge. A `<ConfirmDialog confirmable>` passes it to its action; leave it out for a write
   * sent after a classic confirmation. A challenge (403 `Bff.ActionConfirmationRequired`) keeps the request id, so the
   * same call repeated after the verification is the resume.
   */
  confirmable?: boolean;
  /**
   * The call only reads, though it is a POST (a search): it is sent with a new request id each time and keeps none, so an
   * abort or a failure holds no receipt, and many such calls never push a held write's request id out of the client.
   */
  ephemeral?: boolean;
}

/** The answer of a BFF operation: the state after it (null after a ceremony start) and the value for the browser. */
export interface OperationAnswer<V = unknown, P = unknown> {
  state: AuthState<P> | null;
  value?: V;
}

/**
 * Options for `createClient`. `post` uses Web Crypto (`crypto.subtle`, `randomUUID`), which browsers expose only in
 * secure contexts: HTTPS or localhost.
 */
export interface ClientOptions {
  /** The BFF API base. Defaults to `/api`; the state endpoint is `<apiBase>/state`. */
  apiBase?: string;
  /** Header names between browser and BFF. Default `X-App-CSRF`, `X-App-Request-ID` and `X-App-Action-Expected`. */
  headers?: { csrf?: string; requestId?: string; actionExpected?: string };
  /** How long the same write keeps its request id while it is retried. Defaults to 5 minutes. */
  requestIdLifetimeMs?: number;
  /** The fetch to use. Defaults to the global fetch, read on every call. */
  fetch?: typeof fetch;
  /**
   * The state the page was rendered with, from its server `load`: the client starts with its token and its person, so the
   * first operation needs no state read, and is refused with `Bff.StaleResponse` when somebody else signed in meanwhile. An
   * `unavailable` state gives the token and names no person. A value without a token is ignored.
   */
  state?: AuthState | null;
}

/** Options of `state`. */
export interface StateOptions {
  /** The tenant whose entry the access policy judges for `access.reason` (Tasselli 0.34). */
  tenantId?: string;
  /**
   * `false` for a read the page makes on its own (a timer, a tab shown again): it never renews the session. Once the access
   * credential lapsed it resolves as `unavailable` with `Bff.SessionNotRenewed`, which says nothing of the session.
   */
  renew?: false;
}

// A tenant id as Tasselli accepts it in `/state?tenantId=`, checked as the BFF checks it: 1 to 128 UTF-16 units, not
// blank, no control character, and well-formed (under the u flag a surrogate matches only when it is alone).
function stateUrl(apiBase: string, options: StateOptions | undefined): string {
  const tenantId = options?.tenantId;
  const renew = options?.renew === false ? 'renew=false' : '';
  if (tenantId === undefined) return `${apiBase}/state${renew && `?${renew}`}`;
  if (typeof tenantId !== 'string' || tenantId.length < 1 || tenantId.length > 128 || tenantId.trim() === '' || /[\p{Cc}\uD800-\uDFFF]/u.test(tenantId)) {
    throw new TypeError('tenantId must be 1 to 128 characters, not blank, with no control character.');
  }
  return `${apiBase}/state?tenantId=${encodeURIComponent(tenantId)}${renew && `&${renew}`}`;
}

export interface Client {
  /** Reads the BFF session state from `<apiBase>/state`. */
  readState<T>(): Promise<T>;
  /**
   * Reads the authentication state from `<apiBase>/state` and keeps its CSRF token for `operation`. A state the BFF
   * refused (its 502) resolves as the `unavailable` state with its token; any other failure throws. `tenantId` reads it
   * for that tenant's entry (`<apiBase>/state?tenantId=`), so `identity.access.reason` says why the access policy refuses
   * it (Tasselli 0.34); a value that is not a tenant id (1 to 128 characters, not blank, no control character,
   * well-formed) rejects with a `TypeError` before anything is sent. `renew: false` never renews the session.
   */
  state<P = unknown, View = unknown>(options?: StateOptions): Promise<AuthState<P, View>>;
  /**
   * A BFF operation at `<apiBase><path>` (`/login/password` posts to `/api/login/password`), with the kept CSRF token
   * (read from the state first when none is kept). The request id stays the same while the same call is retried after
   * a network failure, a cut-off answer or a 5xx; a 4xx (409 `Bff.OutcomeUnknown` included) or a success ends it. A
   * stale token is read again and the call repeated once. The token of the answer's state is kept.
   */
  operation<V = unknown, P = unknown>(path: string, body?: unknown, options?: OperationOptions): Promise<OperationAnswer<V, P>>;
  /**
   * Takes the state the page itself loaded again, with its data (its server `load` after `invalidateAll()`): the person of
   * the page is now the one it names. Once another person signed in under the page, only this, a new client or the first
   * person signed in again lets it write. An `unavailable` state names no person and changes nothing for a page that has one;
   * a value without a token is ignored.
   */
  setState(state: AuthState | null | undefined): void;
  /**
   * The signed-in person the client last saw (`identity.userId` of a state), or null. When it changes while an
   * operation runs, that operation's answer is discarded with `Bff.StaleResponse`. From then on every write of the client is
   * refused with the same code before anything is sent (see `setState`).
   */
  owner(): string | null;
  /** A JSON read. */
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  /**
   * A JSON write with the CSRF token. Retrying the same path and body within the lifetime reuses the request id
   * until the BFF gives a definitive answer. Refused with `Bff.StaleResponse` once `state()`, an operation or
   * the state of the page named another person; `readState()` tells the client nothing, so take the token from the state the
   * page started with.
   */
  post<T>(path: string, csrf: string, body?: unknown): Promise<T>;
  /**
   * The realtime prepare request (`<apiBase>/realtime/prepare` unless `path` names another), with the kept CSRF token:
   * the BFF refreshes the session when its access credential runs low and answers when it expires (null when
   * unknown). `verify` asks it to prove the session is still alive. A stale token is read again and the call repeated
   * once. Pass it to `realtimeConnectionOptions` from `/realtime-client`.
   */
  prepareRealtime(body?: { verify?: boolean }, path?: string): Promise<{ expiresAt: number | null }>;
  /**
   * For idempotent writes only, such as a leave: a fire-and-forget JSON write for a page that is going away (`pagehide`, an unmount): POST `<apiBase><path>` with the
   * CSRF token this client already holds, sent at once with `keepalive` so the browser finishes it after the page is
   * gone. It reads no state and awaits nothing, since neither can run during an unload; the answer and any failure are
   * dropped, and a failed send is never repeated, so a write that must happen exactly once does not belong here. `path`
   * is relative to `apiBase` and starts with a single `/`. Returns false, sending nothing, for any other path and when
   * the client holds no token yet (none came with `state`, and no state or write has completed), or once another person
   * signed in under the page.
   */
  keepalive(path: string, body?: unknown): boolean;
}

/** The JSON body, or undefined for 204 and other empty answers. */
async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;
  const text = await response.text();
  return text === '' ? undefined : JSON.parse(text);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The 502 body of a refused state: exactly the unavailable state, rebuilt from its checked members only.
function refusedState(value: unknown): Extract<AuthState, { status: 'unavailable' }> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const body = value as { status?: unknown; error?: { code?: unknown; status?: unknown }; csrf?: unknown };
  if (body.status !== 'unavailable' || typeof body.csrf !== 'string' || !body.csrf || body.csrf.length > 256) return undefined;
  const code = body.error?.code;
  if (typeof code !== 'string' || !codePattern.test(code) || body.error?.status !== 502) return undefined;
  return { status: 'unavailable', error: { code, status: 502 }, csrf: body.csrf };
}

/** A call whose request id is kept; `lost` once it may have run without an answer. */
interface PendingCall {
  id: string;
  expiresAt: number;
  lost?: boolean;
}

// The BFF's last word on a lost call: its receipt answers nothing else under this id, so the next try is a new call.
const settling = new Set(['Bff.OutcomeUnknown', 'Bff.OneTimeResponseAlreadyDelivered']);

// The refusals of a `<operation>/resume` that say the write it names is done. After any other one that write did not run,
// or may not have.
const finished = new Set(['Bff.ActionAlreadyCompleted', 'Bff.OneTimeResponseAlreadyDelivered']);

// Whether a refused call keeps its id. A 5xx, or a store race the BFF lost after the send, may have applied the write, and
// a later refusal of the same call (a limit, a missing step-up) says nothing of that send: under a new id the BFF would
// take the next try for a second write.
function keepsId(held: PendingCall, status: number, code: string): boolean {
  if (status >= 500 || code === 'Bff.ContextConflict') held.lost = true;
  return held.lost === true && !settling.has(code);
}

// The person of a state, null when nobody is signed in, undefined when it is unavailable.
const whoIn = (value: AuthState<unknown, unknown>): string | null | undefined =>
  value.status === 'unavailable' ? undefined : value.status === 'authenticated' && typeof value.identity?.userId === 'string' ? value.identity.userId : null;

export function createClient(options: ClientOptions = {}): Client {
  const apiBase = options.apiBase ?? '/api';
  const csrfHeader = options.headers?.csrf ?? 'X-App-CSRF';
  const requestIdHeader = options.headers?.requestId ?? 'X-App-Request-ID';
  const actionExpectedHeader = options.headers?.actionExpected ?? 'X-App-Action-Expected';
  const lifetime = options.requestIdLifetimeMs ?? 5 * 60_000;
  const call = (input: string, init: RequestInit) => (options.fetch ?? globalThis.fetch)(input, init); // kit-allow-global-fetch: browser calls to the BFF
  const pending = new Map<string, PendingCall>();

  async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await call(path, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AppRequestError('Bff.NetworkFailure', 'bff', 0);
    }
    if (!response.ok) throw await requestError(response);
    try {
      return (await readBody(response)) as T;
    } catch {
      throw new AppRequestError('Bff.InvalidResponse', 'bff', response.status);
    }
  }

  // The person of the page and the token of its writes: `page-person.ts` has the rule.
  let core = nobodyYet;
  const stale = () => new AppRequestError('Bff.StaleResponse', 'bff', 0);

  async function state<P, View>(stateOptions?: StateOptions): Promise<AuthState<P, View>> {
    const url = stateUrl(apiBase, stateOptions);
    const quiet = stateOptions?.renew === false;
    core = nextPagePerson(core, { type: 'asked' });
    const ticket = core.asked;
    let response: Response;
    try {
      response = await call(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
    } catch {
      throw new AppRequestError('Bff.NetworkFailure', 'bff', 0);
    }
    // A state the BFF refused answers 502 with the redacted unavailable state: no person, only the error and the
    // token, which keeps sign-out working. Any other failure is an error.
    if (response.status === 502) {
      const refused = refusedState(await response.clone().json().catch(() => undefined));
      if (!refused) throw await requestError(response);
      core = nextPagePerson(core, { type: 'read', ticket, quiet, who: undefined, token: refused.csrf });
      return refused as AuthState<P, View>;
    }
    if (!response.ok) throw await requestError(response);
    let value: AuthState<P, View>;
    try {
      value = (await readBody(response)) as AuthState<P, View>;
    } catch {
      throw new AppRequestError('Bff.InvalidResponse', 'bff', response.status);
    }
    if (!value || typeof value !== 'object' || typeof value.csrf !== 'string') throw new AppRequestError('Bff.InvalidResponse', 'bff', 200);
    take({ type: 'read', ticket, quiet, who: whoIn(value), token: value.csrf }, value, quiet ? 'read' : 'state');
    return value;
  }

  // The token of a write. Refused before anything is sent when the page is blocked, and after the read when that found
  // another person.
  async function writeToken(): Promise<string> {
    if (core.other === undefined && core.token === undefined) await state();
    // Without a token after the read, nothing says who is signed in now.
    if (core.other !== undefined || core.token === undefined) throw stale();
    return core.token;
  }

  // For the Kit's screens that keep one person's data (the notification feed): told when the person is another one or
  // nobody, the first state seen included when nobody is signed in in it. Not part of the client's public surface.
  let changes = 0;
  // Whom those screens heard of last: also a person found by a read with `renew: false`, which `core.seen` leaves out.
  let told: string | null | undefined;
  const watchers = new Set<(signedIn: boolean) => void>();
  // The last state that says who is signed in, with both clocks at its arrival, for the notice of the session's end.
  // `loaded`: it came with the page, so it is older than that; `page`: the answer of an operation; `state`: an ordinary
  // read; `read`: one with `renew: false`. `person` is the one of the page after it, and `blocked` whether another was seen.
  type SeenState = { value: AuthState<unknown, unknown>; wall: number; mono: number; from: 'loaded' | 'page' | 'state' | 'read'; person: string | null; blocked: boolean };
  let last: SeenState | undefined;
  const stateWatchers = new Set<(seen: SeenState) => void>();
  const person = {
    changes: () => changes,
    watch(listener: (signedIn: boolean) => void) {
      watchers.add(listener);
      return () => void watchers.delete(listener);
    },
    lastState: () => last,
    watchState(listener: (seen: SeenState) => void) {
      stateWatchers.add(listener);
      return () => void stateWatchers.delete(listener);
    },
  };

  // `value` is told to the screens only when it counted.
  function take(event: PageEvent, value: AuthState<unknown, unknown>, from: SeenState['from']) {
    const before = core;
    core = nextPagePerson(core, event);
    const who = whoIn(value);
    if (core === before || who === undefined || (who !== core.seen && who !== core.other)) return;
    // The screens empty before anything else of the page hears of it.
    tellPerson(who);
    if (who !== core.seen) return;
    last = { value, wall: Date.now(), mono: performance.now(), from, person: core.page ?? null, blocked: core.other !== undefined };
    for (const listener of [...stateWatchers]) {
      try {
        listener(last);
      } catch {
        // As below: a screen never fails the call that read the state.
      }
    }
  }

  function tellPerson(who: string | null) {
    const first = told === undefined;
    if (who === told) return;
    told = who;
    if (first && who !== null) return;
    changes += 1;
    for (const listener of [...watchers]) {
      try {
        listener(who !== null);
      } catch {
        // A screen that fails to forget never fails the call that saw the change.
      }
    }
  }

  // A failed read leaves an error body where the page expects the state: the client then reads the state itself.
  if (typeof options.state?.csrf === 'string' && options.state.csrf) {
    take({ type: 'supplied', who: whoIn(options.state), token: options.state.csrf }, options.state, 'loaded');
  }

  function answered(value: AuthState<unknown, unknown> | null | undefined, hands: number, sent: string) {
    if (!value) return;
    const anonymous = value.status === 'anonymous' && !value.sessionError;
    take({ type: 'operation', hands, sent, who: whoIn(value), anonymous, token: typeof value.csrf === 'string' ? value.csrf : sent }, value, 'page');
  }

  async function operation<V, P>(path: string, body: unknown = {}, request: OperationOptions = {}): Promise<OperationAnswer<V, P>> {
    const method = request.method ?? 'POST';
    const signal = request.signal;
    signal?.throwIfAborted();
    const started = core.epoch;
    const serialized = JSON.stringify(body);
    const key = `${method} ${apiBase}${path}:${await sha256(serialized)}`;
    const now = Date.now();
    for (const [entry, value] of pending) if (value.expiresAt <= now) pending.delete(entry);
    const fresh = { id: crypto.randomUUID().replaceAll('-', ''), expiresAt: now + lifetime };
    const held: PendingCall = request.ephemeral ? fresh : (pending.get(key) ?? fresh);
    // Another call may have ended the entry of this one meanwhile (the resume of its write): a send whose outcome is unknown
    // takes it back, and never the entry of a later write.
    const release = () => {
      if (pending.get(key) === held) pending.delete(key);
    };
    const keep = () => {
      if (request.ephemeral || pending.has(key)) return;
      pending.set(key, held);
      if (pending.size > 32) pending.delete(pending.keys().next().value!);
    };
    keep();
    // A write that its resume finished ends here too: the same write sent again is a new one, not a repeat the BFF answers
    // from the receipt. The verification names the same id, but the write is still to be sent.
    const releaseOriginal = () => {
      const original = path.endsWith('/resume') ? (body as { originalRequestId?: unknown } | null)?.originalRequestId : undefined;
      for (const [entry, value] of pending) if (value.id === original) pending.delete(entry);
    };
    for (let attempt = 0; ; attempt++) {
      let token: string;
      try {
        token = await writeToken();
      } catch (error) {
        if (error instanceof AppRequestError && error.code === 'Bff.StaleResponse') release();
        throw error;
      }
      // Checked before every send: a state read on the way (a CSRF recovery) may have found another person, and the
      // call must never run under them.
      if (core.epoch !== started) {
        release();
        throw stale();
      }
      const { hands } = core;
      let response: Response;
      try {
        response = await call(`${apiBase}${path}`, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [csrfHeader]: token, [requestIdHeader]: held.id, ...(request.confirmable ? { [actionExpectedHeader]: '1' } : {}) },
          body: serialized,
          signal,
        });
      } catch (error) {
        held.lost = true;
        keep();
        // Cancelled: the id stays with the call, so its receipt settles the outcome when the same call is sent again.
        if (signal?.aborted) throw signal.reason instanceof DOMException ? signal.reason : new DOMException('The operation was cancelled.', 'AbortError');
        throw new AppRequestError('Bff.NetworkFailure', 'bff', 0, { outcomeUnknown: true });
      }
      if (core.epoch !== started) {
        // Another call saw a different person meanwhile: this answer belongs to the previous one.
        release();
        // Unless the call was a sign-in of the page, whose person that read saw before the answer came: the page is theirs.
        if (response.ok) answered(((await readBody(response).catch(() => undefined)) as OperationAnswer | undefined)?.state, hands, token);
        throw new AppRequestError('Bff.StaleResponse', 'bff', response.status);
      }
      if (!response.ok) {
        const error = await requestError(response);
        // A refused token was never admitted, so nothing ran: read the current one and send the same call again.
        if (error.status === 403 && error.code === 'Bff.CsrfRejected' && attempt === 0) {
          core = nextPagePerson(core, { type: 'refused', sent: token });
          continue;
        }
        // A lost call keeps the id: the BFF holds an unknown receipt and answers the retry from it (a login step runs again
        // with its held step id, an idempotent write with its key; any other write answers OutcomeUnknown once). Any other
        // 4xx ends it, except a challenge: the BFF holds the write under this id, and the same call after the verification
        // is its resume.
        if (keepsId(held, response.status, error.code) || error.code === 'Bff.ActionConfirmationRequired') keep();
        else release();
        if (finished.has(error.code)) releaseOriginal();
        // The held write waits for the person for as long as the challenge lives, which may outlast the request id's own
        // lifetime: a verification completed after it still resumes this write instead of starting a new challenge.
        if (error.code === 'Bff.ActionConfirmationRequired' && error.challenge) {
          const until = Date.parse(error.challenge.expiresAt);
          if (Number.isFinite(until) && until > held.expiresAt) held.expiresAt = until;
        }
        throw error;
      }
      let answer: OperationAnswer<V, P>;
      try {
        answer = (await readBody(response)) as OperationAnswer<V, P>;
      } catch {
        held.lost = true;
        keep();
        throw new AppRequestError('Bff.ResponseInterrupted', 'bff', response.status, { outcomeUnknown: true });
      }
      release();
      releaseOriginal();
      answered(answer?.state, hands, token);
      return answer;
    }
  }

  async function prepareRealtime(body: { verify?: boolean } = {}, path = `${apiBase}/realtime/prepare`): Promise<{ expiresAt: number | null }> {
    for (let attempt = 0; ; attempt++) {
      const token = await writeToken();
      let response: Response;
      try {
        response = await call(path, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [csrfHeader]: token },
          body: JSON.stringify(body.verify ? { verify: true } : {}),
        });
      } catch {
        throw new AppRequestError('Bff.NetworkFailure', 'bff', 0);
      }
      if (!response.ok) {
        const error = await requestError(response);
        if (error.status === 403 && error.code === 'Bff.CsrfRejected' && attempt === 0) {
          core = nextPagePerson(core, { type: 'refused', sent: token });
          continue;
        }
        throw error;
      }
      let value: { expiresAt?: unknown };
      try {
        value = (await readBody(response)) as { expiresAt?: unknown };
      } catch {
        throw new AppRequestError('Bff.InvalidResponse', 'bff', response.status);
      }
      const expiresAt = value?.expiresAt;
      if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) throw new AppRequestError('Bff.InvalidResponse', 'bff', response.status);
      return { expiresAt };
    }
  }

  function keepalive(path: string, body: unknown = {}): boolean {
    const csrf = core.other === undefined ? core.token : undefined;
    if (csrf === undefined || typeof path !== 'string' || !/^\/(?![/\\])/.test(path)) return false;
    try {
      const sent = call(`${apiBase}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        keepalive: true,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', [csrfHeader]: csrf, [requestIdHeader]: crypto.randomUUID().replaceAll('-', '') },
        body: JSON.stringify(body),
      });
      sent.catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }

  function setState(value: AuthState | null | undefined) {
    if (typeof value?.csrf !== 'string' || !value.csrf) return;
    take({ type: 'supplied', who: whoIn(value), token: value.csrf }, value, 'page');
  }

  const client: Client = {
    readState: <T>() => read<T>(`${apiBase}/state`),
    prepareRealtime,
    keepalive,
    state,
    operation,
    setState,
    owner: () => core.seen ?? null,
    get: <T>(path: string, init?: { signal?: AbortSignal }) => read<T>(path, init?.signal),
    async post<T>(path: string, csrf: string, body: unknown = {}): Promise<T> {
      if (core.other !== undefined) throw stale();
      const serialized = JSON.stringify(body);
      const key = `${path}:${await sha256(serialized)}`;
      const now = Date.now();
      for (const [entry, value] of pending) if (value.expiresAt <= now) pending.delete(entry);
      const request: PendingCall = pending.get(key) ?? { id: crypto.randomUUID().replaceAll('-', ''), expiresAt: now + lifetime };
      pending.set(key, request);
      if (pending.size > 32) pending.delete(pending.keys().next().value!);
      let response: Response;
      try {
        response = await call(path, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [csrfHeader]: csrf, [requestIdHeader]: request.id },
          body: serialized,
        });
      } catch {
        request.lost = true;
        throw new AppRequestError('Bff.NetworkFailure', 'bff', 0, { outcomeUnknown: true });
      }
      if (!response.ok) {
        const error = await requestError(response);
        if (!keepsId(request, response.status, error.code)) pending.delete(key);
        throw error;
      }
      try {
        const result = (await readBody(response)) as T;
        pending.delete(key);
        return result;
      } catch {
        request.lost = true;
        throw new AppRequestError('Bff.ResponseInterrupted', 'bff', response.status, { outcomeUnknown: true });
      }
    },
  };
  return Object.assign(client, { [Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person')]: person });
}
