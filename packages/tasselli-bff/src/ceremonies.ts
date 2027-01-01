import type { BffEvent, BffHandler } from './event.ts';
import type { ContextLayer, HeldAction, KitContext } from './context.ts';
import type { Elevation } from './elevation.ts';
import { isAccessRefusal, refusedBeforeEndpoint } from './internal/access-refusal.ts';
import { AppError, isAppError, type ActionChallengeView } from './internal/app-error.ts';
import { refuseOtherCopy } from './internal/copy.ts';
import { constantTimeEqual, hmacSha256, randomToken, sealFlow, sha256Hex, unsealFlow } from './internal/crypto.ts';
import { defaultNavigatePath } from './internal/bff-internals.ts';
import { ceremonyMethods } from './internal/ceremony-methods.ts';
import { confirmedWrites, type ConfirmedWrite, type ConfirmedWrites } from './internal/confirmed-write.ts';
import { contextLocks } from './internal/context-lock.ts';
import { continuationCookieName } from './internal/continuation-cookie.ts';
import { answerError } from './internal/error-response.ts';
import { flowAccess } from './internal/flow-context.ts';
import { headerField, idempotencyKeyPattern, strongEntityTag } from './internal/header-values.ts';
import { readChunk } from './internal/json-body.ts';
import { ownCallback, ownCallbackPath } from './internal/own-callback.ts';
import { providerOrigins } from './internal/provider-origins.ts';
import { observedOperation, type ObservedOperation } from './internal/send.ts';
import { dropRememberedFactor, holdRememberedFactor, readRememberedFactor } from './internal/remembered.ts';
import type { BffConfig } from './internal/settings.ts';
import { linkPageHeaders, tasselliLinkToken } from './links.ts';
import type { ProviderRegistry } from './providers.ts';
import { envelopeValue, parseSessionList, tasselliBridgeCookies, tasselliSessionPaths, type AuthenticationState, type SecondFactorMethod, type SecondFactorPending, type Session, type SessionRequestOptions, type SessionState, type StateReadOptions } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import { type HttpMethod, type RouteMatcher, type UpstreamOptions, type UpstreamResult } from './transport.ts';

// Authentication ceremonies as BFF operations. A table maps each browser operation to an upstream route with the
// fields the browser may send; the Kit adds what it holds itself (request ids, the login continuation, challenge
// ids), keeps proofs in the context, and answers the browser `{ state, value }`. Every write is admitted (Origin,
// Sec-Fetch-Site, CSRF), carries a client request id and leaves a receipt, so a retry is told apart from a new call.

// ---------------------------------------------------------------------------------------------------------------------
// The table

/**
 * A browser field: a string, a list of strings, a boolean, or a JSON object (a WebAuthn credential, login information);
 * `ifMatch` and `idempotencyKey` are values the Kit sends in a header instead of the upstream body.
 */
export type FieldRule =
  | {
      readonly type: 'text';
      readonly max: number;
      readonly pattern?: RegExp;
      readonly optional?: boolean;
      /** A new password: `max` counts the bytes of its JSON-encoded UTF-8 form, and over it answers 422 `Bff.PasswordTooLong`. */
      readonly password?: boolean;
    }
  | {
      readonly type: 'texts';
      readonly minItems: number;
      readonly maxItems: number;
      /** The longest item, and the pattern each item matches; an empty item never passes. */
      readonly max: number;
      readonly pattern?: RegExp;
      readonly optional?: boolean;
    }
  | { readonly type: 'flag'; readonly optional?: boolean }
  | { readonly type: 'object'; readonly maxBytes: number; readonly optional?: boolean }
  | { readonly type: 'ifMatch'; readonly optional?: never }
  | { readonly type: 'idempotencyKey'; readonly optional?: never };

export const field = Object.freeze({
  text: (max: number, options: { pattern?: RegExp; optional?: boolean } = {}): FieldRule => Object.freeze({ type: 'text', max, ...options }),
  /**
   * A list of `minItems` (1 by default; 0 accepts an empty list) to `maxItems` strings, each of 1 to `max` characters and
   * matching `pattern`. A list inside a list or a list of objects is not offered.
   */
  texts: (max: number, options: { maxItems: number; minItems?: number; pattern?: RegExp; optional?: boolean }): FieldRule => Object.freeze({ type: 'texts', minItems: 1, max, ...options }),
  flag: (options: { optional?: boolean } = {}): FieldRule => Object.freeze({ type: 'flag', ...options }),
  object: (maxBytes: number, options: { optional?: boolean } = {}): FieldRule => Object.freeze({ type: 'object', maxBytes, ...options }),
  /**
   * A new password of at most `maxBytes` bytes once JSON-encoded as UTF-8 (4096 by default), so the body stays well
   * inside Tasselli's 8 KB request limit. A longer one answers 422 `Bff.PasswordTooLong` with `params.field`: the
   * password is refused, not the request, and a link sent with it stays usable.
   */
  password: (maxBytes = 4096): FieldRule => Object.freeze({ type: 'text', max: maxBytes, password: true }),
  /**
   * The entity tag of what a signed-in write changes, as the page read it: one strong tag (`"..."`, at most 200
   * characters), always required. The Kit sends it as `If-Match`, never in the body or to `input`, and the backend's 412
   * reaches the page with its own code. It is part of the request as any field is: a repeat under one request id, and the
   * held write of a `confirm` entry, go with the tag they were first sent with. The entry's route is `conditional`.
   */
  ifMatch: (): FieldRule => Object.freeze({ type: 'ifMatch' }),
  /**
   * The page's own idempotency key of a signed-in write: 16 to 128 characters of `A-Z a-z 0-9 _ -`, always required, for a
   * route that answers a repeated key with its first outcome. After a 503 or a lost answer the page sends the same body
   * with the same key, under any request id, and the write goes upstream again under the key it went out with, so the
   * backend answers its first outcome instead of running it twice. The backend sees a key derived from the page's, the
   * operation and the person, so a key chosen by one person never meets another's. While the BFF holds a receipt of the
   * key, the same key with another body answers 409 `Bff.RequestConflict`; after that the backend decides.
   *
   * The page picks it at random, one per write. The backend claims it in the transaction of the write, keeps it longer than
   * any page may retry, and refuses it with another body, path or tenant, since it names only the person and the operation.
   *
   * Goes with `stepUp` and `confirm`: a proof or a ticket that went out is never sent again, so a repeat carries a new one
   * or none, and the host may ask the person to verify or confirm once more before it answers. Not with `oneTime`: the
   * key outlives the receipt that says a secret was delivered, and only the backend could then refuse to repeat it.
   */
  idempotencyKey: (): FieldRule => Object.freeze({ type: 'idempotencyKey' }),
});

/**
 * - `login`: a login step; the answer goes through `session.establishSession`.
 * - `start`: a ceremony start; its challenge id stays in the context and the answer carries `state: null`.
 * - `write`: any other write; `read`: a GET.
 * - `oidc-begin`: a product route that starts an OIDC login and answers the authorization URL.
 * - `oidc-resume`: a product route that resumes a bridge flow (`oidcBegin({ prepare })`) after the provider: a sign-in,
 *   a second factor, or a product status such as `linked` or `registration-required`.
 * - `sign-out`, `revoke-all`, `revoke-others`, `refresh`: the session functions of `/session` and `/elevation`; a
 *   refused refresh ends the session and answers 401 `Bff.SessionExpired`.
 * - `revoke-session`: `revokeSession` of `/elevation` for the browser field `sessionId`; the current session signs out.
 */
export type CeremonyKind = 'login' | 'start' | 'write' | 'read' | 'oidc-begin' | 'oidc-resume' | 'sign-out' | 'revoke-all' | 'revoke-others' | 'revoke-session' | 'refresh';

export interface CeremonyEntry {
  readonly kind: CeremonyKind;
  /** `anonymous`: a bound browser, no session needed (the login routes); `session`: a signed-in person. */
  readonly access: 'anonymous' | 'session';
  /** The upstream method. A DELETE, PUT or PATCH entry also accepts that method from the browser; a GET entry is a read. */
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The browser methods a write accepts. Defaults to POST and the upstream method. */
  readonly methods?: readonly ('POST' | 'PUT' | 'PATCH' | 'DELETE')[];
  /** The upstream path; a `{name}` segment takes the browser field `name`. Empty for the session functions. */
  readonly path: string;
  /** The fields the browser may send; anything else answers 400 `Bff.InvalidInput`. */
  readonly fields: Readonly<Record<string, FieldRule>>;
  /** A backend request id the Kit adds: `step` keeps it across 5xx, lost answers and 409 Conflict; `once` is new on every send. */
  readonly requestId?: 'step' | 'once';
  /** Adds the continuation of the pending second factor. */
  readonly continuation?: boolean;
  /**
   * The second-factor method this step of a pending login uses; required with `continuation` (a table refuses such an
   * entry without it). A pending login that does not offer it answers 400 `Bff.MethodNotOffered` before any upstream
   * call; without a pending login the step answers 409 `Bff.FlowExpired` as before.
   */
  readonly factor?: SecondFactorMethod;
  /** Keeps the challenge id of the answer under this name (`start`). */
  readonly holds?: string;
  /**
   * A `start` whose answer nests the challenge (`challengeId`, `expiresAt` and the browser members) under this member,
   * as a product begin that answers `{ continuation, options: { ... } }` does. `answer` and `output` then see only
   * that object.
   */
  readonly within?: string;
  /**
   * A `start` keeps this member of the answer (a product continuation, a string) server-side with its challenge; it
   * never reaches the browser, a receipt or `output`. Its completion sends it with `usesContinuation`.
   */
  readonly holdsContinuation?: string;
  /**
   * Adds the challenge id kept under this name. A signed-in completion checks its held challenge before the state
   * read, the receipt and the send. A step-up completion (`proof`, or one with `alternatives`) under a strategy with
   * `binding()` also needs the challenge held under the current binding: started under another one, held without one,
   * or with none to match, it answers 409 `Bff.ChallengeExpired` and nothing is sent.
   */
  readonly uses?: string;
  /**
   * The challenges other methods of the same step hold (a completion with `uses`): `['step-up-passkey']` on the TOTP
   * step-up completion. While one of them is live under the binding that started it, this completion answers 400
   * `Bff.ChallengeMethodMismatch` before the state is read or anything is sent or stored, and the held challenge stays
   * for its own completion. A missing or expired challenge, one held under another binding, or one of another kind
   * still answers 409 `Bff.ChallengeExpired`. Each name must be held by a start of the table. Needs a session strategy
   * with `binding()`: `createCeremonies` refuses such a table without one, and a binding that reads as none at the
   * completion (a signed-out browser) answers 409 `Bff.ChallengeExpired` before anything is sent. Unset by default.
   */
  readonly alternatives?: readonly string[];
  /**
   * A completion sends the continuation its held challenge carries (`holdsContinuation`) under this body field. A held
   * challenge with a continuation is completed only by an entry that sends it, and the reverse: otherwise 409
   * `Bff.ChallengeExpired`, and nothing is sent.
   */
  readonly usesContinuation?: string;
  /**
   * The challenge is single use. With `requestId: 'once'` it is dropped before the send, so a failure needs a new
   * start; with `step` it is kept until a success or a refusal, so a repeated step resends it with the same request id.
   */
  readonly consume?: boolean;
  /** `proof`: a held step-up proof goes in the step-up header; `begin`: the same, for an enrollment whose completion sends none. */
  readonly stepUp?: 'proof' | 'begin';
  /**
   * A step-up write or start (`stepUp`) answers the backend's definitive refusal of the proof it sent (400
   * `Authentication.InvalidProof`) as it is, instead of 409 `Bff.StepUpRequired`; see `keepInvalidProof` of
   * `stepUpWrite`. The proof is dropped all the same and never sent again. Off by default.
   */
  readonly keepInvalidProof?: boolean;
  /** The answer is a step-up proof, held by the Kit and never sent to the browser. */
  readonly proof?: boolean;
  /**
   * An account change of Tasselli 0.36 (RFC 0010): a password change, a factor enrollment's begin, a factor removal or
   * new recovery codes. A held proof begun with `purpose: 'accountChange'` goes only with such a write, in the step-up
   * header; with `stepUp` any held proof goes as before, and without it (the password change) only that one. A 401
   * `Authentication.AccountChangeProofRequired` answers 409 `Bff.StepUpRequired` with `params.purpose: 'accountChange'`,
   * `params.level` and `params.methods` (the step-up methods the Kit speaks that reach it, joined by commas). A host in
   * `Session` mode never answers that code, so nothing changes there.
   */
  readonly accountChange?: true;
  /** The answer holds a secret: it is delivered once and a replay answers 409 `Bff.OneTimeResponseAlreadyDelivered`. */
  readonly oneTime?: boolean;
  /**
   * A signed-in one-time write (`oneTime`) answers `state: null`, as a start does: the committed answer reaches the
   * browser without a state read after it. The state and policy checks before the send, the session's refresh and
   * expiry handling and the value-less receipt stay as they are. Off by default.
   */
  readonly stateless?: boolean;
  /** The answer members passed to the browser as `value`, or `value` for the whole answer; none by default. */
  readonly answer?: readonly string[] | 'value';
  /** The answer is a Tasselli result envelope. Defaults to true, and to false for `oidc-begin`. */
  readonly envelope?: boolean;
  /** The provider an `oidc-begin` entry starts. */
  readonly provider?: string;
  /**
   * The provider of a sign-in with its native SDK, on both entries of `oidcNative`: the begin and the completion end any
   * other sign-in in progress, and a completion the host accepted leaves the browser where the callback of a redirect does,
   * waiting for `/login/oidc/complete`.
   */
  readonly nativeProvider?: string;
  /**
   * The backend callback of an `oidc-begin` entry's flow, instead of the table's `oidcCallbackPath`: a path with one
   * `{provider}` segment, or a fixed path that names no provider, such as Tasselli's runtime external-login callback
   * `/auth/external/callback`, where the host finds the provider from the protocol state; a provider with a return
   * address of its own keeps that path here and comes back through `oidcOwnCallback`. Every entry of a provider
   * names the same callback, and a table has at most one fixed one.
   */
  readonly callbackPath?: string;
  /**
   * The local page an `oidc-begin` flow returns to after the provider, instead of `oidc.returnPath`: for example the
   * security settings for a link started there. Checked by `returnTarget` at construction.
   */
  readonly returnPath?: string;
  /**
   * What an `oidc-begin` flow is for, as the product's begin route sets it on the Tasselli 0.29 context:
   * `login` (default; it finishes with `/login/oidc/complete`), `link` or `reauthenticate` (both signed-in; Tasselli
   * finishes them during the callback through the product's `IOidcLoginCompletion` or
   * `IOidcReauthenticationAuthority`). The return page reads the flow's outcome from the state (`oidc`).
   *
   * `test` (signed-in, without `prepare`) tries the connection of a runtime provider and signs nobody in (Tasselli
   * 0.40). Its provider needs a registry entry and no place in the configured `providers`. When the host cannot begin
   * the test, its 2xx or 422 JSON object is the operation's `value` as it is, for the page to show; an object with a
   * member `navigate` is refused.
   */
  readonly purpose?: OidcPurpose;
  /**
   * A product bridge for an `oidc-begin` entry: before the begin, the Kit POSTs to `path` (anonymous or signed-in, as
   * the entry, with the held step-up proof when the entry has `stepUp: 'proof'`; the begin then sends none) and keeps the continuation the answer names (`member`, default `continuation`; a plain body or a
   * Tasselli envelope) in the server-held flow, with the browser binding it was issued under. The begin route then
   * receives `{ [field]: continuation }` (`field` defaults to `token`). The continuation never reaches the browser;
   * after the callback the flow waits for its `oidc-resume` entry and the entries that name `flowContinuation`.
   */
  readonly prepare?: { readonly path: string; readonly member?: string; readonly field?: string };
  /**
   * Tasselli 0.33's provider reauthentication (`providerReauthentication`). On its signed-in `oidc-begin` entry the
   * begin sends `{ returnPath }`, the flow's return page, and a callback that comes back keeps the flow for 5 minutes
   * under the binding it began under, while Tasselli holds the handoff in its reauthentication cookie. On the
   * signed-in proof write that completes it (`/reauthentication/external/complete`), the write spends that flow before
   * the send: without one, after its lifetime or once spent it answers 409 `Bff.FlowExpired`, under another binding
   * 409 `Bff.BindingChanged`, and sends nothing.
   */
  readonly handoff?: boolean;
  /**
   * Adds the continuation of the bridge flow that returned from its provider under this body field (`oidc-resume`,
   * and the login steps or writes that follow it, such as an external registration and its completion). Without such a
   * flow, after its lifetime, or under another browser binding, the operation answers 409 `Bff.FlowExpired` or
   * `Bff.BindingChanged` and sends nothing.
   */
  readonly flowContinuation?: string;
  /**
   * The upstream route's error answers may name the person a bulk operation stopped at (`userId`); see
   * `RouteMatcher.errorUserId`. A canonical lowercase Guid reaches the browser as `userId` of the error, for this entry
   * alone when another one calls the same route.
   */
  readonly errorUserId?: boolean;
  /** The upstream route's validation errors may name their fields to the browser; see `RouteMatcher.errorFields`. */
  readonly errorFields?: boolean;
  /**
   * The statuses of an `oidc-resume` answer that must carry a step-up proof (default `reauthenticated`): without a
   * valid one the answer is refused (502 `Bff.InvalidBackendResponse`).
   */
  readonly proofStatuses?: readonly string[];
  /**
   * A `write` whose refusals must not tell their reasons apart: every upstream 400, 409, 410 or 422 answers this code
   * with status 400 and no params, and so does a field that fails its pattern. 401, 403, 404, 429 and 5xx pass as they
   * are, so a rejected client, a missing route or a full limit still says what to fix, and so do the codes with a
   * meaning of their own: `Authentication.Conflict` (send again), `Authentication.PasswordWriteRefused` (the link is
   * spent, nothing was written) and `Authentication.PasswordPolicy` (the password, not the link, was refused).
   */
  readonly refusal?: string;
  /**
   * `idempotent`: the upstream route is certified to answer a repeated idempotency key with the first outcome. A write
   * whose answer was lost (receipt outcome unknown) then runs again when the browser repeats the same request id and
   * body, with the same Kit-random key in the idempotency header, under the same binding only. Without it a lost answer
   * stays 409 `Bff.OutcomeUnknown`. Not for one-time answers, proofs or step-up writes, which stay strictly once; for a
   * page that chooses the key, a step-up or a `confirm` write included, see `field.idempotencyKey()` instead.
   */
  readonly retry?: 'idempotent';
  /**
   * The product's input adapter: takes the checked browser fields (path parameters, `field.ifMatch()` and
   * `field.idempotencyKey()` excluded) and returns the upstream body, for example `({ response }) => ({ code: response })`.
   * The Kit adds `requestId`, `continuation` and `challengeId` after it, and refuses an adapter body that names them. An
   * `AppError` it throws answers as it is; any other throw answers 400 `Bff.InvalidInput`. The receipt digest stays over
   * the raw browser body.
   */
  readonly input?: (fields: Readonly<Record<string, unknown>>) => Record<string, unknown>;
  /**
   * The product's output adapter: takes the members `answer` lets through (the whole answer when `answer` is unset)
   * and returns the browser `value`. Not for login steps or proofs. A throw answers 502 `Bff.InvalidBackendResponse`.
   * A one-time answer is still never stored, adapted or not.
   */
  readonly output?: (answer: unknown) => unknown;
  /**
   * The restricted sessions the operation may run in: Tasselli's restriction kinds (`setupRequired`, `enrollmentOnly`,
   * `passwordChangeRequired`) and `recovery` (a session signed in with a recovery code). A session under another
   * restriction answers 403 `Bff.SessionRestricted` with `params.restriction`, before any upstream call; an
   * unrestricted session always passes. Unset, the Kit checks nothing and the backend decides.
   */
  readonly restrictions?: readonly CeremonyRestriction[];
  /**
   * The product's policy for the signed-in person, from the checked state. Anything but `true`, or a throw, answers
   * 403 `Bff.OperationRefused` before any upstream call.
   */
  readonly allow?: (identity: AuthenticationState<unknown>) => boolean;
  /**
   * `securityResetFinished`: a write that finishes a security reset. After a successful answer, and only then, the Kit
   * ends the session as `session.endSession(..., 'securityResetFinished')` does: backend credentials and the CSRF token
   * dropped, the flow state cleared, the product's `securityResetFinished` hook run, the context rotated.
   */
  readonly endsSession?: 'securityResetFinished';
  /**
   * The product's shape of this operation's success answer, from the Kit's reply. Pure: it sees no upstream header,
   * runs only on success (an error always answers the Kit's error body), and must answer a 2xx status (200 by
   * default); 204 and 205 carry no body. `replayed` and `requestId` reach the browser only if the product puts them in
   * the body. The Kit's own components and client read the default `{ state, value }`; an operation they call keeps it.
   */
  readonly shape?: (reply: CeremonyReply) => CeremonyShaped;
  /**
   * A step of Tasselli 0.30's email confirmation (`MapTasselliEmailConfirmation`), built by `emailConfirmationCode`:
   * `request` keeps a Code-mode challenge id in the context's `emailConfirmation`, bound to the backend binding, and
   * answers the browser only the mode, the code format and the times; `code` checks the browser's code against the held
   * format, sends it normalized with the held challenge id, and drops the challenge after a success or a terminal
   * answer (exhausted, expired, used, invalid); a wrong code, a refused session or a failed send keep it. The resend
   * wait outlives the challenge.
   */
  readonly emailChallenge?: 'request' | 'code';
  /**
   * A step of Tasselli 0.39's QR approval with the device key (RFC 0011), as the presets below set it. `begin` is a
   * start whose answer is checked member by member and reaches the browser as `DeviceKeyApproval`; the approval id is
   * held under `holds` with the binding that asked. `poll` completes it: the browser names the code it shows in
   * `approvalId`, which must be the held one (else 409 `Bff.ChallengeExpired`, nothing sent). While the person has not
   * approved, the answer is 202 `{ state: null, value: { status, retryAfterSeconds } }`: no receipt, no state read, and
   * `shape` does not run. A refusal, an expiry or a spent code ends the held code and leaves a pending login as it is;
   * a lost answer, a 5xx, a 429 or a conflict keeps the code and, at sign-in, its backend request id. A sign-in poll
   * answered `Authentication.InvalidProof` is sent once more with that request id.
   */
  readonly approval?: 'begin' | 'poll';
  /** The seconds a `request` step waits before the next request (resend) is sent; 60 by default. */
  readonly resendAfterSeconds?: number;
  /**
   * A signed-in product write that Tasselli 0.34's action confirmation guards (`RequireTasselliActionConfirmation`): the
   * host answers it without a usable ticket with a 403 challenge, which the Kit holds (the original request id, the body
   * digest and the checked fields, the operation key; at most 4 per binding) and answers as 403
   * `Bff.ActionConfirmationRequired` with the challenge's members except its id. After the person verified it with the
   * `actionConfirmation()` entry, the browser repeats the write under the same request id and body: the Kit then checks
   * the digest and sends the ticket and the operation key once, and never sends the write again by itself. The table
   * also serves `<operation>/resume` for it, which sends the held body again (after a provider verification took the
   * page away). A confirmable first call (the browser asks with `confirmable`) needs the host's `features` flag: without
   * it the answer is 409 `Bff.ActionConfirmationUnavailable` and nothing is sent. Excludes `stepUp`, `proof`, `retry`,
   * `uses` and `endsSession`: no step-up header and no held proof goes with a confirmable write. With `oneTime` the
   * secret of the confirmed answer is delivered once, by the repeated write or by its resume, whichever sent it.
   */
  readonly confirm?: true;
  /** The verification of an action confirmation (`actionConfirmation()`); not for a product entry. */
  readonly confirmVerify?: true;
  /** A derived entry: `<operation>/resume` of the `confirm` entry it names. Built by `ceremonyTable`; not for a product entry. */
  readonly resumes?: string;
  /**
   * The device's remembered factor (Tasselli 0.34), held by the Kit in a cookie of its own and never shown to the page.
   * `login`: a primary login step (no continuation) presents it in the host's header, and sends `useRememberedFactor: false` while
   * a request refused for a second factor (a tenant's entry) is fresh (so the person is asked for one instead of admitted the
   * same way again); a login answer that issues a factor is taken into the cookie. `forget`: a signed-in DELETE that presents it, so
   * the host revokes only the grant this device holds, and drops the cookie after a success. `forgetAll`: a signed-in
   * DELETE that revokes every grant of the person, and drops the cookie after a success.
   */
  readonly rememberedFactor?: 'login' | 'forget' | 'forgetAll';
}

/** What a shaper receives: the default answer, whether it is a replay from a receipt, and the browser's request id (writes). */
export interface CeremonyReply<State = unknown> {
  state: CeremonyState<State> | null;
  value?: unknown;
  replayed: boolean;
  requestId?: string;
}

/** A shaped success answer. */
export interface CeremonyShaped {
  status?: number;
  body?: unknown;
}

/** What an OIDC flow is for. `test` tries the connection of a provider and signs nobody in (Tasselli 0.40). */
export type OidcPurpose = 'login' | 'link' | 'reauthenticate' | 'test';

/**
 * How the last OIDC flow ended, read once by the return page through the state: `completed` (the backend accepted
 * the callback and, for a link or a reauthentication, finished it) or `rejected` (the backend refused it; `code` says
 * how). For a test, `completed` says that the host has a result to read, not that the test passed. Only a callback of
 * the flow in progress sets it: a callback without one (a cross-site GET anyone can send) leaves no outcome, so none
 * can be forged.
 */
export interface OidcOutcome {
  provider: string;
  purpose?: OidcPurpose;
  outcome: 'completed' | 'rejected';
  code?: string;
  /** Set when a bridge flow's callback completed: the page resumes the flow with its `oidc-resume` operation. */
  next?: 'resume';
}

/** A session restriction a ceremony entry may run under. */
export type CeremonyRestriction = 'setupRequired' | 'enrollmentOnly' | 'passwordChangeRequired' | 'recovery';
const restrictionKinds = new Set<string>(['setupRequired', 'enrollmentOnly', 'passwordChangeRequired', 'recovery']);

const identity = '/auth/identity';
const loginInformation = field.object(4096, { optional: true });
const loginContext = field.object(4096, { optional: true });
const persistent = field.flag({ optional: true });
const rememberFactor = field.flag({ optional: true });
const credential = field.object(16_384);
const code = field.text(64);
const secret = field.text(4096);
const newPassword = field.password();
// Tasselli 0.36 (RFC 0010): a step-up or reauthentication begun for an account change. Sent only when the browser names
// it; a host in Session mode answers it 400 `Authentication.InvalidInput`.
const changePurpose = field.text(13, { pattern: /^accountChange$/, optional: true });
// An emailed link's token (reset, email login): refused by its shape before the backend, which answers 500 for some
// malformed spellings.
const linkToken = field.text(66, { pattern: tasselliLinkToken });
// The id of a QR approval: 256 random bits as base64url. The browser names the code it shows with it.
const approvalIdPattern = /^[A-Za-z0-9_-]{43}$/;
const approvalId = field.text(43, { pattern: approvalIdPattern });
const segment = /^[A-Za-z0-9._~-]{1,512}$/;
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const entry = (value: CeremonyEntry): CeremonyEntry => Object.freeze({ ...value, fields: Object.freeze({ ...value.fields }) });

// A provider reauthentication's return page: a local path, at most 512 characters, with an optional query of RFC 3986
// query characters. No `//` anywhere, no backslash, no fragment, no control character, and no percent-encoding of a
// slash, a backslash, a percent sign or a control character. Tasselli 0.33.1 checks the same rule again.
const returnPathPattern = /^\/[A-Za-z0-9._~/-]*(?:\?(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*)?$/;
const refusedEncoding = /%(?:[01][0-9A-Fa-f]|7[Ff]|2[Ff]|5[Cc]|25)/;
const returnPathMax = 512;

/** Whether `value` is a page a provider reauthentication may return to: see `providerReauthentication`. */
export function isReturnPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= returnPathMax && returnPathPattern.test(value) && !value.includes('//') && !refusedEncoding.test(value);
}

/** The Tasselli 0.29 identity routes (`/auth/identity/*`, state excluded) and the session functions, by operation path. */
export const tasselliCeremonies: Readonly<Record<string, CeremonyEntry>> = Object.freeze({
  '/login/password': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/password`,
    fields: { login: field.text(256), password: secret, persistent, context: loginContext, loginInformation },
    requestId: 'step',
    rememberedFactor: 'login',
  }),
  '/login/second-factor/totp': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/totp`,
    fields: { code, loginInformation, rememberFactor },
    continuation: true,
    factor: 'totp',
    requestId: 'step',
  }),
  '/login/second-factor/recovery': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/recovery`,
    fields: { code, loginInformation },
    continuation: true,
    factor: 'recovery',
    requestId: 'step',
  }),
  '/login/second-factor/passkey': entry({
    kind: 'start',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/passkey`,
    fields: {},
    continuation: true,
    factor: 'passkey',
    holds: 'second-factor-passkey',
    answer: ['publicKey', 'expiresAt'],
  }),
  '/login/second-factor/passkey/complete': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/passkey/complete`,
    fields: { credential, loginInformation, rememberFactor },
    continuation: true,
    factor: 'passkey',
    uses: 'second-factor-passkey',
    consume: true,
    requestId: 'step',
  }),
  // Tasselli 0.39 with AddTasselliDeviceKeyApprovals (RFC 0011); a host without it never lists the method.
  '/login/second-factor/device-key-approval': entry({
    kind: 'start',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/device-key-approval`,
    fields: {},
    continuation: true,
    factor: 'deviceKeyApproval',
    holds: 'second-factor-approval',
    approval: 'begin',
  }),
  '/login/second-factor/device-key-approval/complete': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/second-factor/device-key-approval/complete`,
    fields: { approvalId, loginInformation },
    continuation: true,
    factor: 'deviceKeyApproval',
    uses: 'second-factor-approval',
    requestId: 'step',
    approval: 'poll',
  }),
  '/login/passkey': entry({
    kind: 'start',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/passkey-login/browser/begin`,
    fields: {},
    holds: 'passkey-login',
    answer: ['publicKey', 'expiresAt'],
  }),
  '/login/passkey/complete': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/passkey-login/browser/complete`,
    fields: { credential, loginInformation },
    uses: 'passkey-login',
    consume: true,
    requestId: 'once',
  }),
  '/login/email-link': entry({ kind: 'write', access: 'anonymous', method: 'POST', path: `${identity}/login/browser/email-link`, fields: { login: field.text(256) } }),
  '/login/email-link/complete': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/email-link/complete`,
    fields: { token: linkToken, persistent, context: loginContext, loginInformation },
    requestId: 'step',
    rememberedFactor: 'login',
  }),
  '/login/oidc/complete': entry({
    kind: 'login',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/login/browser/oidc/complete`,
    fields: { persistent, context: loginContext, loginInformation },
    requestId: 'step',
    rememberedFactor: 'login',
  }),
  '/password-reset/request': entry({ kind: 'write', access: 'anonymous', method: 'POST', path: `${identity}/password-reset/browser/request`, fields: { login: field.text(256) } }),
  '/password-reset/complete': entry({
    kind: 'write',
    access: 'anonymous',
    method: 'POST',
    path: `${identity}/password-reset/browser/complete`,
    fields: { token: linkToken, newPassword },
    refusal: 'Authentication.InvalidProof',
  }),
  '/password-policy': entry({ kind: 'read', access: 'anonymous', method: 'GET', path: `${identity}/password-policy`, fields: {}, answer: 'value' }),
  '/password/change': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/password`,
    fields: { currentPassword: secret, newPassword },
    answer: ['restrictionLifted', 'otherSessionsRevoked'],
    accountChange: true,
  }),
  '/reauthentication/password': entry({ kind: 'write', access: 'session', method: 'POST', path: `${identity}/reauthentication/password`, fields: { password: secret, purpose: changePurpose }, proof: true }),
  // Tasselli 0.33: the proof of a provider reauthentication back from its provider (`providerReauthentication`).
  '/reauthentication/external/complete': entry({ kind: 'write', access: 'session', method: 'POST', path: `${identity}/reauthentication/external/complete`, fields: { purpose: changePurpose }, proof: true, handoff: true }),
  '/step-up/totp': entry({ kind: 'start', access: 'session', method: 'POST', path: `${identity}/step-up/totp`, fields: { purpose: changePurpose }, holds: 'step-up-totp', answer: ['expiresAt'] }),
  '/step-up/totp/complete': entry({ kind: 'write', access: 'session', method: 'POST', path: `${identity}/step-up/totp/complete`, fields: { code }, uses: 'step-up-totp', proof: true }),
  '/step-up/passkey': entry({
    kind: 'start',
    access: 'session',
    method: 'POST',
    path: `${identity}/step-up/passkey`,
    fields: { purpose: changePurpose },
    holds: 'step-up-passkey',
    answer: ['publicKey', 'expiresAt'],
  }),
  '/step-up/passkey/complete': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/step-up/passkey/complete`,
    fields: { credential },
    uses: 'step-up-passkey',
    proof: true,
  }),
  // `originalRequestId` names the confirmable write the approval is for (Tasselli takes an approval for an action only when
  // it was begun for it); the Kit sends the challenge id it holds under it.
  '/step-up/device-key-approval': entry({
    kind: 'start',
    access: 'session',
    method: 'POST',
    path: `${identity}/step-up/device-key-approval`,
    fields: { purpose: changePurpose, originalRequestId: field.text(64, { pattern: /^[A-Za-z0-9_-]{20,64}$/, optional: true }) },
    holds: 'step-up-approval',
    approval: 'begin',
  }),
  '/step-up/device-key-approval/complete': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/step-up/device-key-approval/complete`,
    fields: { approvalId },
    uses: 'step-up-approval',
    proof: true,
    approval: 'poll',
  }),
  '/factors': entry({ kind: 'read', access: 'session', method: 'GET', path: `${identity}/factors`, fields: {}, answer: 'value' }),
  '/factors/totp/enrollment': entry({
    kind: 'start',
    access: 'session',
    method: 'POST',
    path: `${identity}/factors/totp/enrollment`,
    fields: { name: field.text(128) },
    stepUp: 'begin',
    accountChange: true,
    holds: 'totp-enrollment',
    oneTime: true,
    answer: ['sharedSecret', 'provisioningUri', 'expiresAt'],
  }),
  '/factors/totp/enrollment/complete': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/factors/totp/enrollment/complete`,
    fields: { code },
    uses: 'totp-enrollment',
    answer: ['signInAgainForMfa'],
  }),
  '/factors/passkeys/enrollment': entry({
    kind: 'start',
    access: 'session',
    method: 'POST',
    path: `${identity}/factors/passkeys/enrollment`,
    fields: {},
    stepUp: 'begin',
    accountChange: true,
    holds: 'passkey-enrollment',
    answer: ['publicKey', 'expiresAt'],
  }),
  '/factors/passkeys/enrollment/complete': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/factors/passkeys/enrollment/complete`,
    fields: { credential, name: field.text(128) },
    uses: 'passkey-enrollment',
    answer: ['signInAgainForMfa'],
  }),
  '/factors/remove': entry({
    kind: 'write',
    access: 'session',
    method: 'DELETE',
    path: `${identity}/factors/{factorId}`,
    fields: { factorId: field.text(512, { pattern: segment }) },
    stepUp: 'proof',
    accountChange: true,
  }),
  '/factors/rename': entry({
    kind: 'write',
    access: 'session',
    method: 'PATCH',
    path: `${identity}/factors/{factorId}`,
    fields: { factorId: field.text(512, { pattern: segment }), name: field.text(80) },
  }),
  '/factors/recovery-codes': entry({
    kind: 'write',
    access: 'session',
    method: 'POST',
    path: `${identity}/factors/recovery-codes`,
    fields: {},
    stepUp: 'proof',
    accountChange: true,
    oneTime: true,
    answer: ['codes'],
  }),
  '/login-providers/remove': entry({
    kind: 'write',
    access: 'session',
    method: 'DELETE',
    path: `${identity}/login-providers/{providerId}`,
    fields: { providerId: field.text(128, { pattern: segment }) },
    stepUp: 'proof',
  }),
  // Tasselli 0.34 with RememberedFactor; an older host answers 404, which reaches the browser as it is. Forgetting this device
  // needs no step-up (it presents the grant it revokes); forgetting every device needs a proof per request.
  '/remembered-factors/forget': entry({ kind: 'write', access: 'session', method: 'DELETE', path: `${identity}/remembered-factors`, fields: {}, rememberedFactor: 'forget', answer: ['revoked'] }),
  '/remembered-factors/forget-all': entry({ kind: 'write', access: 'session', method: 'DELETE', path: `${identity}/remembered-factors/all`, fields: {}, stepUp: 'proof', rememberedFactor: 'forgetAll', answer: ['revoked'] }),
  '/session/sign-out': entry({ kind: 'sign-out', access: 'anonymous', method: 'POST', path: '', fields: {} }),
  '/session/revoke-all': entry({ kind: 'revoke-all', access: 'session', method: 'POST', path: '', fields: {} }),
  '/session/revoke-others': entry({ kind: 'revoke-others', access: 'session', method: 'POST', path: '', fields: {} }),
  '/session/revoke': entry({ kind: 'revoke-session', access: 'session', method: 'POST', path: '', fields: { sessionId: field.text(36, { pattern: sessionIdPattern }) } }),
  // Tasselli 0.30 and later; a 0.29 host answers 404, which reaches the browser as it is.
  '/sessions': entry({ kind: 'read', access: 'session', method: 'GET', path: tasselliSessionPaths.sessions!, fields: {}, envelope: false, output: parseSessionList }),
});

/** The operation path the `EmailConfirmation` component of the UI package calls by default. */
/** The context fields the ceremonies own: a factor enrollment under way and the receipts of answered writes. */
export const ceremonyContextFields = Object.freeze(['enrollment', 'receipts', 'oidcOutcome', 'emailConfirmation', 'actionChallenges'] as const);

export const emailConfirmationOperation = '/email-confirmation/complete';

/**
 * An entry for the product route that redeems an emailed confirmation link: an anonymous POST of `{ token }`, sent
 * only when the person confirms on the page (never on the GET a mail scanner makes). Every refusal of the token
 * answers 400 `Authentication.InvalidProof`, whether the backend found it unknown, tampered, expired or used, and so
 * does a token that fails `token`, the product's strict pattern (for example `tasselliLinkToken` of `/links`).
 * `password` names a password field sent with the token, for a link that completes a registration; its policy
 * refusal (422 `Authentication.PasswordPolicy`) passes as it is. `answer` lists the success members the browser may
 * see; none by default, and a 204 answers none.
 */
export function emailConfirmation(options: { path: string; token?: RegExp; password?: string; answer?: readonly string[] }): CeremonyEntry {
  const { path, token, password, answer } = options;
  if (token !== undefined && !(token instanceof RegExp)) throw new TypeError('emailConfirmation: token must be a RegExp.');
  if (password !== undefined && (typeof password !== 'string' || password === 'token')) throw new TypeError('emailConfirmation: password must name a field other than token.');
  return entry({
    kind: 'write',
    access: 'anonymous',
    method: 'POST',
    path,
    fields: { token: field.text(512, token ? { pattern: token } : {}), ...(password ? { [password]: field.password() } : {}) },
    refusal: 'Authentication.InvalidProof',
    ...(answer ? { answer: Object.freeze([...answer]) } : {}),
  });
}

/**
 * Headers for a page that takes a token from its link: no Referer leaves it, no cache keeps it and no search engine
 * lists it. The same object as `linkPageHeaders` of `/links`, which a universal load can import without the BFF.
 */
export { linkPageHeaders };

/** The operation paths of `emailConfirmationCode`, as the `EmailConfirmationCode` component of the UI package calls them. */
export const emailConfirmationCodeOperations = Object.freeze({
  request: '/email-confirmation/request',
  resend: '/email-confirmation/resend',
  code: '/email-confirmation/code',
  link: '/email-confirmation/link',
} as const);

/** The code format of a Code-mode confirmation: six digits, or six characters of A-Z and 0-9. */
export type EmailCodeFormat = 'numeric' | 'alphanumeric';

/**
 * What the browser gets of a QR approval's code (RFC 0011): the link to show as a QR code or to open on the phone, the
 * number the person types in the app, and when the code ends. The id is in the link; only this browser's binding, which
 * stays in the BFF, can redeem it.
 */
export interface DeviceKeyApproval {
  approvalId: string;
  link: string;
  number: string;
  expiresAt: string;
  /** The seconds left when the BFF answered, so a countdown does not depend on the device's clock. */
  expiresInSeconds: number;
  /** The seconds between two polls. */
  retryAfterSeconds: number;
}

/** The 202 value of a poll: the app has not opened the code yet (`pending`), or has and has not approved (`opened`). */
export interface DeviceKeyApprovalWaiting {
  status: 'pending' | 'opened';
  retryAfterSeconds: number;
}

/** What the browser learns from a confirmation request: never the challenge id. */
export interface EmailConfirmationRequested {
  mode: 'link' | 'code';
  /** Code mode only. */
  codeFormat?: EmailCodeFormat;
  /** When the code or the link stops working, as the backend answered it. */
  expiresAt: string;
  /** When a new request (a resend) may be sent. */
  resendAt: string;
}

// The separators Tasselli strips from a typed code: space, tab, no-break space, hyphen, underscore and full stop.
const codeSeparators = /[ \t\u00A0._-]/g;

/**
 * A typed confirmation code as Tasselli 0.30 reads it: separators stripped and a-z upper-cased, then exactly six
 * characters of the format (digits for `numeric`, A-Z and 0-9 for `alphanumeric`); `undefined` for anything else, a
 * full-width or non-Latin digit and a non-ASCII letter included.
 */
export function normalizeEmailCode(value: string, format: EmailCodeFormat): string | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  // Only a-z is upper-cased, as Tasselli does: the dotless i, the long s or a ligature never become ASCII here.
  const code = value.replace(codeSeparators, '').replace(/[a-z]/g, (letter) => letter.toUpperCase());
  return (format === 'numeric' ? /^[0-9]{6}$/ : /^[A-Z0-9]{6}$/).test(code) ? code : undefined;
}

/**
 * The entries of Tasselli 0.30's email confirmation routes (`MapTasselliEmailConfirmation`), keyed by the operation
 * paths of `emailConfirmationCodeOperations`, for a signed-in person:
 *
 * - `request` and `resend`: POST `{prefix}/email-confirmation/request`. The browser gets `EmailConfirmationRequested`;
 *   a Code-mode challenge id stays in the context. The backend answers alike whether a mail went out or not, so the
 *   answer never says that one did. A request before `resendAt` answers 429 `Bff.ResendTooSoon` with `Retry-After`.
 * - `code`: POST `{prefix}/email-confirmation/code` with `{ code }`. A code that is not six characters of the held
 *   format answers 400 `Bff.InvalidInput` and reaches no backend; without a held challenge it answers 409
 *   `Bff.ChallengeExpired`. The backend's codes pass as they are: they come only after the challenge matched the
 *   session's subject, so they reveal nothing about other accounts.
 * - `link`: POST `{prefix}/email-confirmation/link` with `{ token }`, for the page a confirmation link opens while
 *   signed in. Every refusal of the link answers 400 `Authentication.InvalidProof`, as `emailConfirmation` does.
 *
 * None is retried after a lost answer: the browser's repeat answers 409 `Bff.OutcomeUnknown`.
 */
export function emailConfirmationCode(options: { prefix?: string; resendAfterSeconds?: number; restrictions?: readonly CeremonyRestriction[]; allow?: CeremonyEntry['allow'] } = {}): Readonly<Record<string, CeremonyEntry>> {
  const base = `${options.prefix ?? identity}/email-confirmation`;
  const resendAfterSeconds = options.resendAfterSeconds ?? 60;
  if (!Number.isSafeInteger(resendAfterSeconds) || resendAfterSeconds < 0 || resendAfterSeconds > 3600) throw new TypeError('emailConfirmationCode: resendAfterSeconds must be 0 to 3600.');
  const policy = { ...(options.restrictions ? { restrictions: Object.freeze([...options.restrictions]) } : {}), ...(options.allow ? { allow: options.allow } : {}) };
  const request = entry({ kind: 'write', access: 'session', method: 'POST', path: `${base}/request`, fields: {}, emailChallenge: 'request', resendAfterSeconds, ...policy });
  return Object.freeze({
    [emailConfirmationCodeOperations.request]: request,
    [emailConfirmationCodeOperations.resend]: request,
    [emailConfirmationCodeOperations.code]: entry({ kind: 'write', access: 'session', method: 'POST', path: `${base}/code`, fields: { code: field.text(32) }, emailChallenge: 'code', answer: ['confirmed', 'address'], ...policy }),
    [emailConfirmationCodeOperations.link]: entry({ kind: 'write', access: 'session', method: 'POST', path: `${base}/link`, fields: { token: linkToken }, refusal: 'Authentication.InvalidProof', answer: ['confirmed', 'address'], ...policy }),
  });
}

/** What `emailConfirmationForm`'s `load` gives the page, for the forms that work without JavaScript. */
export interface EmailConfirmationFormPage {
  /** The synchronizer token, sent back in the forms' hidden `csrf` field. */
  csrf: string;
  /** A fresh request id per form of this render, for the hidden `requestId` field: a resubmitted form replays its receipt. */
  requestIds: { request: string; code: string };
  /** The confirmation in progress as the browser may know it (never the challenge id), or null. */
  confirmation: EmailConfirmationRequested | null;
}

/** What an action of `emailConfirmationForm` answers the page (SvelteKit's `form`). */
export interface EmailConfirmationFormResult {
  step: 'request' | 'code';
  /** On success: `EmailConfirmationRequested` for a request, the code entry's answer (`{ confirmed, address }`) for a code. */
  value?: unknown;
  /** On failure: the Kit's error code, its status and, for a 429, the seconds to wait (at most 300) and `retryAt`, the exact end of the wait in milliseconds since the epoch. */
  error?: { code: string; status: number; retryAfterSeconds?: number; retryAt?: number };
}

const formToken = /^[A-Za-z0-9_-]{20,64}$/;

/**
 * The email confirmation without JavaScript: a `load` for the page and two SvelteKit form actions, `request` and
 * `code`, that run the same operations as the browser client (the same admission, CSRF check, receipts and
 * refusals). The forms post `csrf` and `requestId` (from `load`) and, for `code`, the typed `code`. The challenge id
 * never leaves the BFF. `bff` is `createBff`'s answer; pass `headers` when `clientHeaders` renames the BFF's headers.
 */
export function emailConfirmationForm<Product, E extends BffEvent = BffEvent>(
  bff: { layer: ContextLayer<Product, E>; operation(path: string): BffHandler<E> },
  options: { request?: string; code?: string; headers?: { csrf?: string; requestId?: string } } = {},
): { load: (event: E) => Promise<EmailConfirmationFormPage>; actions: { request: (event: E) => Promise<EmailConfirmationFormResult>; code: (event: E) => Promise<EmailConfirmationFormResult> } } {
  const csrfHeader = options.headers?.csrf ?? 'X-App-CSRF';
  const requestIdHeader = options.headers?.requestId ?? 'X-App-Request-ID';
  if (!headerName.test(csrfHeader) || !headerName.test(requestIdHeader)) throw new TypeError('emailConfirmationForm: invalid header name.');
  refuseOtherCopy('emailConfirmationForm', 'context layer', bff.layer);
  const handlers = { request: bff.operation(options.request ?? emailConfirmationCodeOperations.request), code: bff.operation(options.code ?? emailConfirmationCodeOperations.code) };

  const load = (event: E) =>
    bff.layer.withContext(event, async (context): Promise<EmailConfirmationFormPage> => {
      // The page carries the synchronizer token: never cached, even on a route a product declared public.
      event.setHeaders({ 'cache-control': 'private, no-store' });
      const held = context.emailConfirmation;
      const live = held && held.expiresAt > Date.now() ? held : undefined;
      const confirmation: EmailConfirmationRequested | null =
        live?.mode === 'code' && live.codeFormat && live.codeExpiresAt
          ? { mode: 'code', codeFormat: live.codeFormat, expiresAt: live.codeExpiresAt, resendAt: new Date(live.resendAt).toISOString() }
          : null;
      return { csrf: await bff.layer.csrfToken(event, context), requestIds: { request: randomToken(), code: randomToken() }, confirmation };
    });

  async function submit(event: E, step: 'request' | 'code'): Promise<EmailConfirmationFormResult> {
    let form: FormData;
    try {
      // The size is checked before the form is read, as for every other body.
      const raw = await readLimited(event.request, bodyLimit);
      form = await new Response(raw, { headers: { 'content-type': event.request.headers.get('content-type') ?? '' } }).formData();
    } catch (error) {
      if (isAppError(error) && error.status === 413) return { step, error: { code: error.code, status: 413 } };
      return { step, error: { code: 'Bff.InvalidInput', status: 400 } };
    }
    const text = (name: string) => {
      const value = form.get(name);
      return typeof value === 'string' ? value : '';
    };
    const csrf = text('csrf');
    const requestId = text('requestId');
    if (!formToken.test(requestId)) return { step, error: { code: 'Bff.InvalidRequestId', status: 400 } };
    const body = step === 'code' ? { code: text('code') } : {};
    const headers = new Headers(event.request.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    headers.set(csrfHeader, csrf);
    headers.set(requestIdHeader, requestId);
    const request = new Request(event.request.url, { method: 'POST', headers, body: JSON.stringify(body) });
    const response = await handlers[step]({ ...event, request } as E);
    let answer: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (isObject(parsed)) answer = parsed;
    } catch {
      answer = {};
    }
    if (response.ok) return { step, ...(answer.value === undefined ? {} : { value: answer.value }) };
    const code = typeof answer.code === 'string' ? answer.code : 'Bff.Unexpected';
    return { step, error: { code, status: response.status, ...(typeof answer.retryAfterSeconds === 'number' ? { retryAfterSeconds: answer.retryAfterSeconds } : {}), ...(typeof answer.retryAt === 'number' ? { retryAt: answer.retryAt } : {}) } };
  }

  return { load, actions: { request: (event) => submit(event, 'request'), code: (event) => submit(event, 'code') } };
}

/**
 * An entry for a product route that starts an OIDC login for `provider` (Tasselli's `OidcLoginBridge.BeginAsync`).
 * With `prepare`, a product bridge: the Kit asks the prepare route for a continuation, keeps it server-side and sends
 * it to the begin route; see `CeremonyEntry.prepare`.
 */
export function oidcBegin(options: {
  provider: string;
  path: string;
  access?: 'anonymous' | 'session';
  stepUp?: 'proof';
  returnPath?: string;
  purpose?: OidcPurpose;
  prepare?: { path: string; member?: string; field?: string };
  callbackPath?: string;
}): CeremonyEntry {
  return entry({
    kind: 'oidc-begin',
    access: options.access ?? 'anonymous',
    method: 'POST',
    path: options.path,
    fields: {},
    provider: options.provider,
    ...(options.stepUp ? { stepUp: options.stepUp } : {}),
    ...(options.returnPath === undefined ? {} : { returnPath: options.returnPath }),
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    ...(options.prepare === undefined ? {} : { prepare: Object.freeze({ ...options.prepare }) }),
    ...(options.callbackPath === undefined ? {} : { callbackPath: options.callbackPath }),
  });
}

/**
 * The two operations of a sign-in with a provider's native SDK, for an app shell that shows the web app in a web view:
 * `/oidc/<provider>/native/begin` answers `{ nonce, expiresAt }` and the members `answer` names, and
 * `/oidc/<provider>/native/complete` takes `{ nonce, idToken }` and answers no value. The product's host maps
 * `<path>/begin` and `<path>/complete` over Tasselli's `BeginNativeAsync` and `CompleteNativeAsync`. The Kit holds the
 * challenge id, which never reaches the page, and spends it before the send: a failure needs a new begin. After the
 * completion the page calls `/login/oidc/complete`, as after a redirect.
 */
export function oidcNative(options: {
  provider: string;
  /** The backend route; `/begin` and `/complete` are added. */
  path: string;
  /** More members of the begin's answer for the page, such as a client id. */
  answer?: readonly string[];
  /** More fields of the completion, such as a single-use code. */
  fields?: Readonly<Record<string, FieldRule>>;
}): Readonly<Record<string, CeremonyEntry>> {
  const { provider, path, answer = [], fields = {} } = options;
  if (!providerId.test(provider)) throw new TypeError('oidcNative: provider is a provider id.');
  if (!Array.isArray(answer)) throw new TypeError('oidcNative: answer lists member names.');
  if (Object.hasOwn(fields, 'nonce') || Object.hasOwn(fields, 'idToken')) throw new TypeError('oidcNative: nonce and idToken have their own rules.');
  const holds = `oidc-native-${provider}`;
  return Object.freeze({
    [`/oidc/${provider}/native/begin`]: entry({
      kind: 'start',
      access: 'anonymous',
      method: 'POST',
      path: `${path}/begin`,
      fields: {},
      holds,
      answer: ['nonce', 'expiresAt', ...answer],
      // The receipt would keep the nonce longer than the challenge lives.
      oneTime: true,
      envelope: false,
      nativeProvider: provider,
    }),
    [`/oidc/${provider}/native/complete`]: entry({
      kind: 'write',
      access: 'anonymous',
      method: 'POST',
      path: `${path}/complete`,
      fields: { ...fields, nonce: field.text(43, { pattern: /^[A-Za-z0-9_-]{43}$/ }), idToken: field.text(16_384) },
      uses: holds,
      consume: true,
      envelope: false,
      nativeProvider: provider,
    }),
  });
}

/** The operation path of a provider's reauthentication begin, as `providerReauthentication` serves it. */
export const providerReauthenticationOperation = (provider: string) => `/reauthentication/external/${provider}/begin`;

/**
 * The begin of Tasselli 0.33's provider reauthentication for `provider` (`AddTasselliIdentityOidcReauthentication`),
 * keyed by its operation path (`/reauthentication/external/<provider>/begin`): a signed-in `oidc-begin` entry for
 * Tasselli's own `/auth/identity/reauthentication/external/<provider>/begin`, which sends `{ returnPath }` and answers
 * the authorization URL. `returnPath` is the page the flow comes back to, where the page that asked (the security
 * settings) carries on. The browser may name its own page instead in the begin body (`{ returnPath }`, the page that
 * asked for the step-up, query included): checked by `isReturnPath` (400 `Bff.InvalidInput` otherwise; a page the
 * product's `returnTarget` refuses falls back to `returnPath`), kept in the
 * server-held flow, sent to Tasselli and used for the redirect after the callback. A host before 0.33.1 refuses a
 * query (400 `Authentication.InvalidInput`): the begin is then sent once more with the path alone, which such a host
 * checks, and the browser still comes back to the whole page. Its callback is the provider's as for any flow; once it came back,
 * `/reauthentication/external/complete` turns Tasselli's handoff into a Primary step-up proof the Kit holds. A host
 * before 0.33 has no such route: add the entry only for a 0.33 host.
 */
export function providerReauthentication(options: { provider: string; returnPath: string; callbackPath?: string }): Readonly<Record<string, CeremonyEntry>> {
  return Object.freeze({
    [providerReauthenticationOperation(options.provider)]: entry({
      kind: 'oidc-begin',
      access: 'session',
      method: 'POST',
      path: `${identity}/reauthentication/external/${options.provider}/begin`,
      fields: { returnPath: field.text(returnPathMax, { optional: true }) },
      provider: options.provider,
      purpose: 'reauthenticate',
      handoff: true,
      returnPath: options.returnPath,
      ...(options.callbackPath === undefined ? {} : { callbackPath: options.callbackPath }),
    }),
  });
}

/** The operation path of the verification of an action confirmation, as `actionConfirmation` serves it. */
export const actionConfirmationOperations = Object.freeze({ verify: '/action-confirmations/verify' } as const);

/** The suffix of the operation a `confirm` entry also serves: the held write sent again. */
export const actionResumeSuffix = '/resume';

// The refusals of the verification route that come before it reads a step-up proof (the challenge is looked up, the
// cooldown and the phrase are checked first): the held proof stays good for the next attempt.
const verifyUnspent: ReadonlySet<string> = new Set(['Authentication.ActionPhraseMismatch', 'Authentication.ActionConfirmationLimit', 'Authentication.ActionChallengeExpired', 'Authentication.InvalidInput']);

/**
 * The entry of Tasselli 0.34's verification route (`AddTasselliActionConfirmation`, `POST /action-confirmations/verify`),
 * keyed by `actionConfirmationOperations.verify`. The browser sends `{ originalRequestId, phrase }`: the request id its
 * confirmable write was first sent with names the held challenge, whose id the Kit adds, and `phrase` is sent only when
 * the challenge asks for one (the Kit refuses a missing or an extra one before any call). The host's ticket is held by
 * the Kit, like a step-up proof, and never reaches the browser, a receipt or a log. A held step-up proof goes in the
 * step-up header; an assurance the host finds unmet answers 409 `Bff.StepUpRequired`, as any step-up write. A table
 * with a `confirm` entry needs this entry. A host before 0.34 answers 404.
 */
export function actionConfirmation(options: { restrictions?: readonly CeremonyRestriction[]; allow?: CeremonyEntry['allow'] } = {}): Readonly<Record<string, CeremonyEntry>> {
  return Object.freeze({
    [actionConfirmationOperations.verify]: entry({
      kind: 'write',
      access: 'session',
      method: 'POST',
      path: `${identity}/action-confirmations/verify`,
      fields: { originalRequestId: field.text(64, { pattern: requestIdPattern }), phrase: field.text(256, { optional: true }) },
      stepUp: 'proof',
      confirmVerify: true,
      ...(options.restrictions ? { restrictions: Object.freeze([...options.restrictions]) } : {}),
      ...(options.allow ? { allow: options.allow } : {}),
    }),
  });
}

/**
 * An entry for the product route that resumes a bridge flow after its provider, sending the held continuation under
 * `field` (default `token`) and a backend request id under `requestId` (kept across a lost answer, as a login step's).
 * A sign-in or second-factor answer goes through the session like a login step; any other answer passes only its
 * `status` (a lower-case camelCase or kebab-case name) to the browser. `registration-required` keeps the flow for
 * the registration entries; every other status ends it. A `proof` in the answer (a string, or `{ token, expiresAt }`)
 * is held as a step-up proof, never sent to the browser; a status in `proofStatuses` (default `reauthenticated`)
 * must carry one. A `null` proof reads as absent on every other status. `registration-required` carries none: any
 * proof it names other than absent or `null` is refused, never held. The answer is a plain body unless
 * `envelope: true`.
 */
export function oidcResume(options: { path: string; field?: string; fields?: Readonly<Record<string, FieldRule>>; envelope?: boolean; proofStatuses?: readonly string[] }): CeremonyEntry {
  return entry({
    kind: 'oidc-resume',
    access: 'anonymous',
    method: 'POST',
    path: options.path,
    fields: options.fields ?? {},
    requestId: 'step',
    flowContinuation: options.field ?? 'token',
    envelope: options.envelope ?? false,
    ...(options.proofStatuses === undefined ? {} : { proofStatuses: Object.freeze([...options.proofStatuses]) }),
  });
}

/** The operation paths `passkeyIdentifierLogin` serves by default. */
export const passkeyIdentifierOperations = Object.freeze({ begin: '/login/passkey/identifier', complete: '/login/passkey/identifier/complete' });

/**
 * A passkey sign-in for a person the browser names first: the begin sends the identifier the person typed (`login` by
 * default) to a product route that answers request options listing that person's credentials (`allowCredentials`), as
 * Tasselli's `BeginPasskeyLoginAsync(subject)` makes them, so a passkey the browser cannot offer by itself (one that
 * is not discoverable) signs in. Tasselli's own begin route makes discoverable options only; keep
 * `/login/passkey` for those. The challenge, and a product continuation the begin names (`begin.continuation`), stay
 * server-side under a challenge kind of their own: only this completion spends it, and it spends it before the send,
 * as the discoverable one does. The identifier reaches only the product route; the Kit keeps no copy, and passes a
 * refusal as the route answers it, so the Kit tells no more about an account than the route does.
 */
export function passkeyIdentifierLogin(options: {
  begin: { path: string; input?: CeremonyEntry['input']; within?: string; continuation?: string; envelope?: boolean };
  complete: { path: string; input?: CeremonyEntry['input']; continuation?: string; envelope?: boolean };
  /** The browser field of the identifier. Defaults to `login`, at most 256 characters. */
  field?: string;
  rule?: FieldRule;
  operations?: { begin: string; complete: string };
}): Readonly<Record<string, CeremonyEntry>> {
  const name = options.field ?? 'login';
  const paths = options.operations ?? passkeyIdentifierOperations;
  if ((options.begin.continuation === undefined) !== (options.complete.continuation === undefined)) throw new TypeError('passkeyIdentifierLogin: a continuation the begin keeps is sent by the completion, and only then.');
  return Object.freeze({
    [paths.begin]: entry({
      kind: 'start',
      access: 'anonymous',
      method: 'POST',
      path: options.begin.path,
      fields: { [name]: options.rule ?? field.text(256) },
      holds: 'passkey-identifier-login',
      answer: ['publicKey', 'expiresAt'],
      ...(options.begin.input ? { input: options.begin.input } : {}),
      ...(options.begin.within ? { within: options.begin.within } : {}),
      ...(options.begin.continuation ? { holdsContinuation: options.begin.continuation } : {}),
      ...(options.begin.envelope === undefined ? {} : { envelope: options.begin.envelope }),
    }),
    [paths.complete]: entry({
      kind: 'login',
      access: 'anonymous',
      method: 'POST',
      path: options.complete.path,
      fields: { credential, loginInformation },
      uses: 'passkey-identifier-login',
      consume: true,
      requestId: 'once',
      ...(options.complete.input ? { input: options.complete.input } : {}),
      ...(options.complete.continuation ? { usesContinuation: options.complete.continuation } : {}),
      ...(options.complete.envelope === undefined ? {} : { envelope: options.complete.envelope }),
    }),
  });
}

export interface CeremonyTable {
  readonly entries: Readonly<Record<string, CeremonyEntry>>;
  /** The upstream routes the entries call; add them to the session's transport routes (`createBff` does). */
  readonly routes: readonly RouteMatcher[];
  /** The backend OIDC callback of a provider. */
  callbackPath(provider: string): string;
  /** The backend callback that names no provider (`/auth/external/callback`), when an `oidc-begin` entry uses one. */
  readonly sharedCallbackPath?: string;
}

export interface CeremonyTableOptions {
  /** The Tasselli operations to keep. Defaults to all of them. */
  enable?: readonly string[];
  /**
   * Product operation paths served by a kept or product entry, `{ '/account/password': '/password/change' }`. An alias
   * is its own operation: its receipts are its own, so one request id sent to both answers 409 `Bff.RequestConflict`.
   */
  aliases?: Readonly<Record<string, string>>;
  /** Product entries, added to the kept ones or replacing an entry of the same path. */
  entries?: Readonly<Record<string, CeremonyEntry>>;
  /**
   * The backend OIDC callback of the `oidc-begin` entries without their own `callbackPath`: a path with one
   * `{provider}` segment, the provider id, or a fixed path that names no provider. Defaults to
   * `/auth/oidc/callback/{provider}`.
   */
  oidcCallbackPath?: string;
}

const kinds = new Set<CeremonyKind>(['login', 'start', 'write', 'read', 'oidc-begin', 'oidc-resume', 'sign-out', 'revoke-all', 'revoke-others', 'revoke-session', 'refresh']);
const sessionFunctions = new Set<CeremonyKind>(['sign-out', 'revoke-all', 'revoke-others', 'revoke-session', 'refresh']);
const operationPattern = /^(?:\/[a-z0-9][a-z0-9-]{0,63}){1,8}$/;
const templatePattern = /^(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9]{0,31}\}))+$/;
const fieldName = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const challengeName = /^[a-z][a-z0-9-]{0,63}$/;
const providerId = /^[a-z][a-z0-9-]{0,31}$/;
const kitFields = new Set(['requestId', 'continuation', 'challengeId']);
const codePattern = /^[A-Z][A-Za-z0-9]*\.[A-Z][A-Za-z0-9]*$/;
const uniformStatuses = new Set([400, 409, 410, 422]);
const ownMeaning = new Set(['Authentication.Conflict', 'Authentication.PasswordWriteRefused', 'Authentication.PasswordPolicy']);
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const parameters = (path: string) => [...path.matchAll(/\{([A-Za-z0-9]+)\}/g)].map((match) => match[1]!);
// A backend OIDC callback: an absolute path with at most one parameter, `{provider}`.
const callbackTemplate = (path: unknown) => typeof path === 'string' && templatePattern.test(path) && ['', 'provider'].includes(parameters(path).join()) && !ownCallback.test(path);
const routeOf = (path: string) => new RegExp(`^${path.split(/(\{[A-Za-z0-9]+\})/).map((part) => (part.startsWith('{') ? '[A-Za-z0-9._~-]{1,512}' : escape(part))).join('')}$`);

function checkEntry(key: string, value: CeremonyEntry) {
  const fail = (reason: string): never => {
    throw new TypeError(`Ceremony ${key}: ${reason}.`);
  };
  if (!operationPattern.test(key)) fail('the operation path must be lower-case segments');
  if (!kinds.has(value.kind)) fail('unknown kind');
  if (value.access !== 'anonymous' && value.access !== 'session') fail('access must be anonymous or session');
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(value.method)) fail('method must be GET, POST, PUT, PATCH or DELETE');
  if (value.methods !== undefined && (value.kind === 'read' || !Array.isArray(value.methods) || !value.methods.length || value.methods.some((method) => !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)))) {
    fail('methods lists the browser methods of a write: POST, PUT, PATCH or DELETE');
  }
  if ((value.method === 'GET') !== (value.kind === 'read')) fail('a read is a GET and a GET is a read');
  if (value.kind === 'revoke-session') {
    const rule = value.fields.sessionId;
    if (value.path !== '' || value.method !== 'POST' || Object.keys(value.fields).join() !== 'sessionId' || rule?.type !== 'text' || !rule.pattern || rule.optional) {
      fail('a session revocation has no path and one required sessionId field with a pattern');
    }
    return;
  }
  if (sessionFunctions.has(value.kind)) {
    if (value.path !== '' || value.method !== 'POST' || Object.keys(value.fields).length) fail('a session function has no path or fields');
    return;
  }
  if (!templatePattern.test(value.path)) fail('the upstream path must be absolute');
  for (const [name, rule] of Object.entries(value.fields)) {
    if (!fieldName.test(name) || kitFields.has(name)) fail(`field ${name} is not allowed`);
    const valid =
      (rule.type === 'text' && Number.isSafeInteger(rule.max) && rule.max > 0) ||
      (rule.type === 'texts' && [rule.minItems, rule.maxItems, rule.max].every(Number.isSafeInteger) && rule.minItems >= 0 && rule.maxItems > 0 && rule.minItems <= rule.maxItems && rule.max > 0 && !rule.pattern?.global && !rule.pattern?.sticky) ||
      rule.type === 'flag' ||
      rule.type === 'ifMatch' ||
      rule.type === 'idempotencyKey' ||
      (rule.type === 'object' && Number.isSafeInteger(rule.maxBytes) && rule.maxBytes > 0);
    if (!valid) fail(`field ${name} has an invalid rule`);
  }
  const params = parameters(value.path);
  // A derived resume entry names the path of its confirm entry, whose fields the held body supplies.
  if (!value.resumes) {
    for (const name of params) {
      const rule = value.fields[name];
      if (!rule || rule.type !== 'text' || !rule.pattern || rule.optional) fail(`path parameter ${name} needs a required text field with a pattern`);
    }
  }
  const tag = headerField(value.fields, 'ifMatch');
  const pageKey = headerField(value.fields, 'idempotencyKey');
  if (value.method === 'DELETE' && Object.keys(value.fields).some((name) => !params.includes(name) && name !== tag && name !== pageKey)) fail('a DELETE sends no body, so every field is a path parameter or travels in a header');
  if (tag !== undefined || pageKey !== undefined) {
    const twice = Object.entries(value.fields).some(([name, rule]) => (rule.type === 'ifMatch' && name !== tag) || (rule.type === 'idempotencyKey' && name !== pageKey));
    if (twice || value.kind !== 'write' || value.access !== 'session' || value.proof || value.uses || value.accountChange || value.endsSession || value.rememberedFactor) {
      fail('ifMatch and idempotencyKey are one field each of a signed-in product write, with no proof answer, challenge, account change or end of the session');
    }
  }
  if (pageKey !== undefined && (value.retry || value.oneTime)) fail('idempotencyKey excludes retry, whose key the Kit chooses, and oneTime, since the key outlives the receipt of a delivered secret');
  if (value.rememberedFactor !== undefined) {
    const login = value.rememberedFactor === 'login' && value.kind === 'login' && value.access === 'anonymous' && !value.continuation;
    const forget = (value.rememberedFactor === 'forget' || value.rememberedFactor === 'forgetAll') && value.kind === 'write' && value.access === 'session' && value.method === 'DELETE';
    if (!login && !forget) fail('rememberedFactor belongs to a primary login step (login) or to a signed-in DELETE write (forget, forgetAll)');
  }
  if (value.fields.rememberFactor !== undefined && (value.fields.rememberFactor.type !== 'flag' || !value.continuation || value.factor === 'recovery' || value.factor === 'deviceKeyApproval')) {
    fail('rememberFactor is a flag of a TOTP or passkey second-factor step');
  }
  if (value.requestId !== undefined && ((value.kind !== 'login' && value.kind !== 'oidc-resume') || !['step', 'once'].includes(value.requestId))) fail('requestId belongs to a login step');
  if ((value.kind === 'login' || value.kind === 'oidc-resume') && !value.requestId) fail('a login step needs a requestId');
  if (value.prepare !== undefined) {
    const { path, member, field: into } = value.prepare;
    if (value.kind !== 'oidc-begin' || typeof path !== 'string' || !templatePattern.test(path) || parameters(path).length) fail('prepare belongs to an oidc-begin entry and names a fixed absolute path');
    if ((member !== undefined && !fieldName.test(member)) || (into !== undefined && (!fieldName.test(into) || kitFields.has(into)))) fail('prepare.member and prepare.field are field names');
  }
  if (value.flowContinuation !== undefined) {
    // `continuation` is allowed: a product bridge names its continuation so, and the entry sends no second-factor one.
    if (!['login', 'write', 'oidc-resume'].includes(value.kind) || value.access !== 'anonymous' || !fieldName.test(value.flowContinuation) || (kitFields.has(value.flowContinuation) && value.flowContinuation !== 'continuation')) {
      fail('flowContinuation belongs to an anonymous login step, write or oidc-resume and names a field');
    }
    if (value.fields[value.flowContinuation] !== undefined || value.continuation || value.method !== 'POST') fail('flowContinuation is added by the Kit to a POST body');
  }
  if (value.errorUserId !== undefined && (value.errorUserId !== true || !['write', 'read'].includes(value.kind) || value.refusal)) fail('errorUserId belongs to a write or read without a uniform refusal');
  if (value.errorFields !== undefined && (value.errorFields !== true || !['write', 'read'].includes(value.kind) || value.refusal)) fail('errorFields belongs to a write or read without a uniform refusal');
  if (value.proofStatuses !== undefined && (value.kind !== 'oidc-resume' || !Array.isArray(value.proofStatuses) || value.proofStatuses.some((name) => typeof name !== 'string' || !statusName.test(name) || name === 'registration-required'))) {
    fail('proofStatuses belongs to an oidc-resume entry and names statuses other than registration-required');
  }
  if (value.kind === 'oidc-resume' && (!value.flowContinuation || value.answer !== undefined || value.output !== undefined || value.oneTime || value.retry)) fail('an oidc-resume entry sends the flow continuation and answers its status');
  if (value.continuation && value.access !== 'anonymous') fail('a continuation belongs to an anonymous login');
  if (value.continuation ? !['totp', 'recovery', 'passkey', 'deviceKeyApproval'].includes(value.factor as string) : value.factor !== undefined) fail('a step with the continuation names its second-factor method in factor, and only such a step');
  if (value.holds !== undefined && (value.kind !== 'start' || !challengeName.test(value.holds))) fail('holds belongs to a start');
  if (value.kind === 'start' && !value.holds) fail('a start holds a challenge');
  if (value.uses !== undefined && (!challengeName.test(value.uses) || value.kind === 'start' || value.kind === 'read')) fail('uses belongs to a completion');
  if (value.consume && !value.uses) fail('consume needs uses');
  if (value.alternatives !== undefined && (!value.uses || !Array.isArray(value.alternatives) || !value.alternatives.length || value.alternatives.some((name) => typeof name !== 'string' || !challengeName.test(name) || name === value.uses))) {
    fail('alternatives belong to a completion and name the challenges of its other methods');
  }
  if (value.within !== undefined && (value.kind !== 'start' || !fieldName.test(value.within))) fail('within belongs to a start and names a member');
  if (value.holdsContinuation !== undefined) {
    if (value.kind !== 'start' || !fieldName.test(value.holdsContinuation) || value.holdsContinuation === value.within) fail('holdsContinuation belongs to a start and names a member outside the challenge');
    // Without `within` the challenge and the continuation share the answer: only listed members, never it, pass.
    if (value.within === undefined && (!Array.isArray(value.answer) || value.answer.includes(value.holdsContinuation) || value.output !== undefined)) fail('holdsContinuation without within needs an answer list that leaves it out and no output');
  }
  // `continuation` is allowed, as for flowContinuation: a product names its continuation so, and the entry sends no second-factor one.
  if (value.usesContinuation !== undefined && (!value.uses || !fieldName.test(value.usesContinuation) || (kitFields.has(value.usesContinuation) && value.usesContinuation !== 'continuation') || value.fields[value.usesContinuation] !== undefined || value.continuation || value.flowContinuation)) {
    fail('usesContinuation belongs to a completion and names a body field the Kit adds');
  }
  if (value.stepUp !== undefined && (value.access !== 'session' || !['proof', 'begin'].includes(value.stepUp))) fail('a step-up needs a session');
  if (value.keepInvalidProof !== undefined && (value.keepInvalidProof !== true || !value.stepUp || (value.kind !== 'write' && value.kind !== 'start'))) fail('keepInvalidProof belongs to a step-up write or start');
  if (value.stateless !== undefined && (value.stateless !== true || value.kind !== 'write' || value.access !== 'session' || !value.oneTime)) fail('stateless belongs to a signed-in one-time write');
  if (value.proof && (value.kind !== 'write' || value.answer !== undefined || value.oneTime)) fail('a proof answer is a write with no value');
  if (value.accountChange !== undefined && (value.accountChange !== true || value.access !== 'session' || (value.kind !== 'write' && value.kind !== 'start') || value.proof || value.confirm || value.retry)) {
    fail('accountChange belongs to a signed-in write or start that is no proof, confirmable or retried write');
  }
  if (value.answer !== undefined && value.answer !== 'value' && (!Array.isArray(value.answer) || value.answer.some((name) => !fieldName.test(name)))) fail('answer must list member names');
  if (value.kind === 'login' && value.answer !== undefined) fail('a login step answers its outcome');
  if (value.kind === 'oidc-begin' ? !value.provider || !providerId.test(value.provider) : value.provider !== undefined) fail('provider belongs to an oidc-begin entry');
  if (value.nativeProvider !== undefined) {
    const begin = value.kind === 'start' && value.oneTime === true && Array.isArray(value.answer) && !value.answer.includes('challengeId') && value.output === undefined;
    const complete = value.kind === 'write' && value.uses !== undefined && value.consume === true && value.answer === undefined && value.output === undefined;
    if (typeof value.nativeProvider !== 'string' || !providerId.test(value.nativeProvider) || value.access !== 'anonymous' || value.method !== 'POST' || (!begin && !complete)) {
      fail('nativeProvider belongs to the entries of oidcNative, whose begin never answers the challengeId');
    }
  }
  if (value.kind === 'oidc-begin' && value.answer !== undefined) fail('an oidc-begin entry answers the navigation');
  if (value.callbackPath !== undefined && (value.kind !== 'oidc-begin' || !callbackTemplate(value.callbackPath))) {
    fail('callbackPath belongs to an oidc-begin entry and is an absolute path with at most one {provider} segment, never an own return address');
  }
  if (value.purpose !== undefined && (value.kind !== 'oidc-begin' || !['login', 'link', 'reauthenticate', 'test'].includes(value.purpose) || (value.purpose !== 'login' && value.access !== 'session'))) {
    fail('purpose belongs to an oidc-begin entry; link, reauthenticate and test need a session');
  }
  if (value.purpose === 'test' && value.prepare !== undefined) fail('a test of a provider has no prepare');
  if (value.handoff !== undefined) {
    const begin = value.kind === 'oidc-begin' && value.purpose === 'reauthenticate' && !value.prepare && !value.stepUp;
    const complete = value.kind === 'write' && value.method === 'POST' && value.proof === true && !value.uses && !value.retry;
    if (value.handoff !== true || value.access !== 'session' || (!begin && !complete)) fail('handoff belongs to a signed-in reauthenticate oidc-begin entry without prepare or step-up, or to the proof write that completes it');
  }
  if (value.returnPath !== undefined && (value.kind !== 'oidc-begin' || typeof value.returnPath !== 'string' || !(value.handoff ? isReturnPath(value.returnPath) : /^\/[A-Za-z0-9._~/-]*$/.test(value.returnPath) && !value.returnPath.includes('//')))) {
    fail('returnPath belongs to an oidc-begin entry and is a local path');
  }
  if (value.refusal !== undefined && (value.kind !== 'write' || value.proof || typeof value.refusal !== 'string' || !codePattern.test(value.refusal))) fail('refusal belongs to a write and is a code');
  if (value.input !== undefined && typeof value.input !== 'function') fail('input is a function');
  if (value.shape !== undefined && typeof value.shape !== 'function') fail('shape is a function');
  if (value.endsSession !== undefined && (value.endsSession !== 'securityResetFinished' || value.kind !== 'write' || value.access !== 'session' || value.proof)) fail('endsSession belongs to a signed-in write');
  if (value.restrictions !== undefined && (value.access !== 'session' || !Array.isArray(value.restrictions) || value.restrictions.some((kind) => !restrictionKinds.has(kind)))) {
    fail('restrictions belong to a session operation and name restriction kinds');
  }
  if (value.allow !== undefined && (value.access !== 'session' || typeof value.allow !== 'function')) fail('allow is a function of a session operation');
  if (value.output !== undefined && (typeof value.output !== 'function' || value.kind === 'login' || value.proof || value.kind === 'oidc-begin')) fail('output is a function and not for a login step, a proof or an oidc-begin entry');
  if (value.retry !== undefined && (value.retry !== 'idempotent' || value.kind !== 'write' || value.oneTime || value.proof || value.stepUp || value.uses || value.method === 'DELETE')) {
    fail('retry belongs to a write with a body, no one-time answer, proof, step-up or challenge');
  }
  if (value.confirm !== undefined) {
    if (value.confirm !== true || value.kind !== 'write' || value.access !== 'session' || value.stepUp || value.proof || value.retry || value.uses || value.endsSession || value.refusal || value.emailChallenge || value.handoff || value.confirmVerify || value.resumes) {
      fail('confirm belongs to a signed-in product write and excludes stepUp, proof, retry, uses, endsSession and refusal');
    }
  }
  const sole = (name: string, ...optional: string[]) => Object.keys(value.fields).every((field) => field === name || optional.includes(field)) && value.fields[name]?.type === 'text' && value.fields[name].optional !== true;
  if (value.confirmVerify !== undefined) {
    if (value.confirmVerify !== true || value.kind !== 'write' || value.access !== 'session' || value.method !== 'POST' || value.stepUp !== 'proof' || !sole('originalRequestId', 'phrase') || value.fields.phrase?.type !== 'text' || value.fields.phrase.optional !== true) {
      fail('confirmVerify belongs to the verification entry: a signed-in POST write with stepUp proof and the fields originalRequestId and phrase');
    }
    if (value.proof || value.retry || value.oneTime || value.uses || value.input || value.output || value.answer !== undefined || value.refusal || value.endsSession || value.confirm || value.resumes) fail('the verification entry has no answer, adapter or other behavior');
  }
  if (value.resumes !== undefined) {
    if (typeof value.resumes !== 'string' || value.kind !== 'write' || value.access !== 'session' || value.method !== 'POST' || !sole('originalRequestId') || value.confirm || value.confirmVerify || value.stepUp || value.uses) {
      fail('resumes belongs to the derived resume entry of a confirm entry');
    }
  }
  if (value.emailChallenge !== undefined) {
    const own = value.emailChallenge === 'request' ? Object.keys(value.fields).length === 0 : value.emailChallenge === 'code' && Object.keys(value.fields).join() === 'code' && value.fields.code?.type === 'text';
    if (!own || value.kind !== 'write' || value.access !== 'session' || value.method !== 'POST' || value.retry || value.uses || value.proof || value.oneTime || value.stepUp || value.input || value.output || value.refusal || value.endsSession) {
      fail('emailChallenge belongs to a signed-in POST write: request with no fields, or code with one text field code');
    }
    if (value.emailChallenge === 'request' && value.answer !== undefined) fail('a request step answers its own value');
  }
  if (value.approval !== undefined) {
    const plain = value.method === 'POST' && !value.input && !value.output && value.answer === undefined && !value.oneTime && !value.stepUp && !value.consume && !value.usesContinuation;
    const id = value.fields.approvalId;
    const begin = value.approval === 'begin' && value.kind === 'start' && value.within === undefined && value.holdsContinuation === undefined;
    const poll = value.approval === 'poll' && value.uses !== undefined && (value.kind === 'login' ? value.continuation === true && value.requestId === 'step' : value.proof === true) && id?.type === 'text' && id.pattern !== undefined && !id.optional;
    if (!plain || (!begin && !poll)) fail('approval belongs to a POST start (begin), or to the second-factor or proof completion that uses its challenge and takes approvalId (poll)');
  }
  if (value.resendAfterSeconds !== undefined && (value.emailChallenge !== 'request' || !Number.isSafeInteger(value.resendAfterSeconds) || value.resendAfterSeconds < 0 || value.resendAfterSeconds > 3600)) {
    fail('resendAfterSeconds belongs to a request step and is 0 to 3600');
  }
}

/** The ceremonies a product serves: the Tasselli table, restricted with `enable` and extended with `entries`. */
export function ceremonyTable(options: CeremonyTableOptions = {}): CeremonyTable {
  const entries: Record<string, CeremonyEntry> = {};
  for (const key of options.enable ?? Object.keys(tasselliCeremonies)) {
    const found = tasselliCeremonies[key];
    if (!found) throw new TypeError(`Ceremony ${key} is not a Tasselli ceremony.`);
    entries[key] = found;
  }
  for (const [key, value] of Object.entries(options.entries ?? {})) entries[key] = entry(value);
  for (const [alias, target] of Object.entries(options.aliases ?? {})) {
    const found = entries[target];
    if (!found) throw new TypeError(`Alias ${alias}: ${target} is not in the table.`);
    if (entries[alias]) throw new TypeError(`Alias ${alias} is already an operation.`);
    entries[alias] = found;
  }
  // A confirm entry also serves its held write sent again, for a page that lost its state to a provider verification.
  for (const [key, value] of Object.entries(entries)) {
    if (!value.confirm) continue;
    const resume = `${key}${actionResumeSuffix}`;
    if (entries[resume]) throw new TypeError(`Ceremony ${key}: ${resume} is already an operation.`);
    entries[resume] = entry({
      kind: 'write',
      access: 'session',
      method: 'POST',
      path: value.path,
      fields: { originalRequestId: field.text(64, { pattern: requestIdPattern }) },
      resumes: key,
      ...(value.restrictions ? { restrictions: value.restrictions } : {}),
      ...(value.allow ? { allow: value.allow } : {}),
      ...(value.answer === undefined ? {} : { answer: value.answer }),
      // The resume writes the receipt of the write it sends, so a one-time answer is one there too.
      ...(value.oneTime ? { oneTime: true } : {}),
      ...(value.stateless ? { stateless: true } : {}),
      ...(value.envelope === undefined ? {} : { envelope: value.envelope }),
      ...(value.output ? { output: value.output } : {}),
      ...(value.shape ? { shape: value.shape } : {}),
      ...(value.errorUserId ? { errorUserId: true } : {}),
      ...(value.errorFields ? { errorFields: true } : {}),
    });
  }
  for (const [key, value] of Object.entries(entries)) checkEntry(key, value);
  const confirming = Object.entries(entries).find(([, value]) => value.confirm);
  if (confirming && !Object.values(entries).some((value) => value.confirmVerify)) throw new TypeError(`Ceremony ${confirming[0]}: a confirm entry needs the verification entry; add actionConfirmation() to the table.`);
  const held = new Set(Object.values(entries).map((value) => value.holds));
  for (const [key, value] of Object.entries(entries)) {
    for (const name of value.alternatives ?? []) if (!held.has(name)) throw new TypeError(`Ceremony ${key}: no start holds the alternative ${name}.`);
  }
  const callback = options.oidcCallbackPath ?? '/auth/oidc/callback/{provider}';
  if (!callbackTemplate(callback)) throw new TypeError('oidcCallbackPath must be an absolute path with at most one {provider} segment, never an own return address.');
  // One backend callback per provider, so a callback handler knows where its flow returns; one fixed callback per
  // table, so the handler of the fixed callback knows which one it forwards to.
  const callbacks = new Map<string, string>();
  let shared: string | undefined;
  for (const [key, value] of Object.entries(entries)) {
    if (value.kind !== 'oidc-begin') continue;
    const template = value.callbackPath ?? callback;
    const path = template.replace('{provider}', value.provider!);
    const known = callbacks.get(value.provider!);
    if (known !== undefined && known !== path) throw new TypeError(`Ceremony ${key}: provider ${value.provider} already returns to ${known}.`);
    callbacks.set(value.provider!, path);
    if (!template.includes('{provider}')) {
      if (shared !== undefined && shared !== path) throw new TypeError(`Ceremony ${key}: the table already has the fixed OIDC callback ${shared}.`);
      shared = path;
    }
  }
  const paths = [...callbacks.values()].filter((path) => path !== shared);
  if (new Set(paths).size !== paths.length) {
    throw new TypeError('Two providers return to one OIDC callback; only the fixed callback is shared.');
  }
  const routes = new Map<string, { key: string; route: RouteMatcher }>();
  // Two operations on one backend route share its matcher, so they must agree on the fields of an error.
  const add = (key: string, route: RouteMatcher) => {
    const id = `${route.method} ${route.path.source}`;
    const known = routes.get(id);
    if (known && known.route.errorFields !== route.errorFields) throw new TypeError(`Ceremony ${key}: errorFields differs from ${known.key}, which calls the same backend route.`);
    // errorUserId was released without that rule: the route keeps the person, and `operation` leaves it to the entries that ask.
    routes.set(id, { key, route: known?.route.errorUserId ? { ...route, errorUserId: true } : route });
  };
  for (const [key, value] of Object.entries(entries)) {
    if (sessionFunctions.has(value.kind) || value.resumes) continue;
    add(key, {
      method: value.method,
      path: routeOf(value.path),
      ...(value.method === 'DELETE' ? { bodyless: true } : {}),
      ...(value.confirm ? { confirmable: true } : {}),
      ...(value.kind === 'oidc-begin' ? { redirect: true } : {}),
      ...(value.retry === 'idempotent' || headerField(value.fields, 'idempotencyKey') !== undefined ? { idempotent: true } : {}),
      ...(value.errorUserId ? { errorUserId: true } : {}),
      ...(value.errorFields ? { errorFields: true } : {}),
      ...(headerField(value.fields, 'ifMatch') !== undefined ? { conditional: true } : {}),
    });
    if (value.prepare) add(key, { method: 'POST', path: routeOf(value.prepare.path) });
    if (value.kind === 'oidc-begin') {
      const returns = callbacks.get(value.provider!)!;
      for (const path of returns === shared ? [routeOf(returns), ownCallback] : [routeOf(returns)]) {
        add(key, { method: 'GET', path, query: /^\?[^#\s]{1,16384}$/, redirect: true });
        add(key, { method: 'POST', path, redirect: true });
      }
    }
  }
  return Object.freeze({
    entries: Object.freeze(entries),
    routes: Object.freeze([...routes.values()].map(({ route }) => route)),
    callbackPath: (provider: string) => callbacks.get(provider) ?? callback.replace('{provider}', provider),
    ...(shared === undefined ? {} : { sharedCallbackPath: shared }),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The operations

/**
 * The state the browser reads: the session state, the synchronizer token for `X-App-CSRF`, and a failed flow's code.
 * A signed-in state also names its backend binding with `binding`, an opaque value that changes whenever the binding
 * does (a sign-in, a new client binding); a page names it with its session to scope a `cancel`.
 */
export type CeremonyState<State = unknown> = SessionState<State> & {
  csrf: string;
  flowError?: string;
  /** `factorElsewhere` when the flow failed with an MfaSetupRequired whose one factor is a device key of another client (Tasselli 0.35). */
  flowErrorReason?: 'factorElsewhere';
  oidc?: OidcOutcome;
  binding?: string;
  flow?: string;
  /**
   * Set while the BFF holds an unused step-up proof for this signed-in binding (a password, a provider, an
   * authenticator code or a passkey verified it): until when it may still be sent. The next step-up write or primary
   * proof uses it, so a page that asks for a verification before its write need not ask again until then.
   * `purpose: 'accountChange'` marks a proof begun for an account change (Tasselli 0.36), which only such a change sends.
   */
  stepUpProof?: { expiresAt: string; purpose?: 'accountChange' };
};

/** The JSON answer of an operation. */
export interface CeremonyAnswer<State = unknown> {
  /** The state after the operation; null after a ceremony start. */
  state: CeremonyState<State> | null;
  value?: unknown;
}

export interface CeremoniesOptions<Product, State = unknown, E extends BffEvent = BffEvent> {
  config: BffConfig<E>;
  session: Session<Product, State, E>;
  elevation: Elevation<Product, E>;
  /** Defaults to `ceremonyTable()`: every Tasselli ceremony. */
  table?: CeremonyTable;
  /** Validates the OIDC return path; it must accept `oidc.returnPath`. */
  returnTarget?: (view: string) => string | undefined;
  /** Needed for `oidc-begin` entries: the authorization URL is checked against the provider's hosts. */
  providers?: ProviderRegistry;
  oidc?: {
    /** The local page the browser returns to after the provider; it finishes with `/login/oidc/complete`. */
    returnPath: string;
    /** The route served by `navigate`. Defaults to `/api/oidc/navigate`. */
    navigatePath?: string;
    /**
     * How long a bridge flow (`oidcBegin({ prepare })`) stays resumable after its callback, for the resume and an
     * external registration that waits for a mailed code. Defaults to 15 minutes, at most 60; the backend's own
     * continuation lifetime still applies.
     */
    continuationLifetimeMs?: number;
  };
  /** Receipt lifetime (10 minutes) and count (32). */
  receipts?: { lifetimeMs?: number; max?: number };
  /**
   * `requestId` defaults to `X-App-Request-ID`; the CSRF header is the session's `clientHeaders.csrf`. `actionExpected`
   * (default `X-App-Action-Expected`) is the header with which the browser asks for a confirmable first call: `1`.
   */
  clientHeaders?: { requestId?: string; actionExpected?: string };
  /**
   * The product's shape of the `getState` answer, under the rules of an entry's `shape`; an `unavailable` state keeps
   * the Kit's shape. The Kit's own UI reads the default.
   */
  shapeState?: (reply: CeremonyReply<State>) => CeremonyShaped;
}

export interface Ceremonies<E extends BffEvent = BffEvent> {
  readonly table: CeremonyTable;
  /** The handler of one operation: POST (DELETE too for a DELETE entry), or GET for a read. Unknown paths throw. */
  operation(path: string): BffHandler<E>;
  /** GET: the browser state, `CeremonyState`. `?tenantId=` adds the access policy's refusal of that tenant's entry as `access.reason` (Tasselli 0.34); a repeated or malformed one answers 400 `Bff.InvalidInput`, and no other member of the query is sent. */
  getState: BffHandler<E>;
  /** GET: 303 to the held authorization URL once, else to the OIDC return path. */
  navigate: BffHandler<E>;
  /**
   * GET and POST (form_post): forwards the provider callback, then 303 to the OIDC return path. Without `provider`, the
   * handler of the table's fixed callback (`sharedCallbackPath`): the provider is the one of the flow in progress.
   */
  oidcCallback(provider?: string): BffHandler<E>;
  /**
   * GET and POST (form_post) for the providers of the fixed callback that return on an address of their own (Tasselli's
   * `UseOwnCallback`), mounted at `auth/external/return/[address]` under the public path base. It forwards as
   * `oidcCallback()` does, to `/auth/external/return/` and the last segment of the address the browser asked for. A
   * segment other than 64 lowercase hexadecimal characters goes to `oidc.returnPath` and changes nothing.
   */
  oidcOwnCallback(): BffHandler<E>;
  /** POST: cancels a pending anonymous flow or the held work of a signed-in session. */
  cancel: BffHandler<E>;
}

interface Receipt {
  [member: string]: unknown;
  id: string;
  expiresAt: number;
  path: string;
  digest: string;
  outcome: 'unknown' | 'once' | 'done';
  value?: unknown;
  binding?: string;
  /**
   * The idempotency key a write went upstream with: the Kit's random one of a `retry: 'idempotent'` write, kept while the
   * outcome is unknown, or the one derived from the page's (`field.idempotencyKey()`), kept as long as the receipt.
   */
  key?: string;
}

const bodyLimit = 65_536;
const callbackLimit = 32_768;
const requestIdPattern = /^[A-Za-z0-9_-]{20,64}$/;
// The id of a host challenge and the ticket built on it: the selector, a dot and the secret.
const challengeIdPattern = /^[A-Za-z0-9_-]{22}$/;
const ticketPattern = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
// The held body of a confirmable write stays small: a context record is one value of a store (128 KiB in a Durable
// Object), and four held writes share it with the rest.
const heldBodyMax = 8192;
const heldPerBinding = 4;
// A fresh challenge on a resume (`changed`, `stale`, `expired`) is shown this many times in a row, then 409 `Bff.ConfirmationLoop`.
const loopLimit = 2;
const challengeReasons = new Set(['required', 'expired', 'changed', 'stale']);
const challengeMethods = new Set(['primary', 'totp', 'passkey', 'deviceKeyApproval']);
// A held approval outlives its code by this, so the poll at the end still gets the host's own answer: expired, or the
// session of a sign-in whose answer was lost.
const approvalGraceMs = 30_000;
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const localPath = /^\/[A-Za-z0-9._~/-]*$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
// An external registration handle: `<base64url guid>.<base64url 32-byte secret>`.
const handlePattern = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const continuationPattern = /^[A-Za-z0-9._~+/=-]{16,2048}$/;
const statusName = /^[a-z][a-zA-Z0-9]*(?:-[a-z0-9]+)*$/;
const encoder = new TextEncoder();

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const noStore = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

/** A text that fails its field's pattern: `Bff.InvalidInput`, or the entry's `refusal` when it has one. */
class PatternMismatch extends AppError {
  constructor() {
    super('Bff.InvalidInput', 400);
  }
}

async function readLimited(request: Request, max: number): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > max) throw new AppError('Bff.InputTooLarge', 413);
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await readChunk(reader);
    if (done) break;
    size += value.byteLength;
    // The rest is left alone: to cancel it closes the connection on Node, and the client would never see the answer.
    if (size > max) throw new AppError('Bff.InputTooLarge', 413);
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    badInput();
  }
}

function checkedFields(rules: Readonly<Record<string, FieldRule>>, body: Record<string, unknown>): Record<string, unknown> {
  for (const name of Object.keys(body)) if (!Object.hasOwn(rules, name)) badInput();
  const out: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(rules)) {
    const value = body[name];
    if (value === undefined) {
      if (!rule.optional) badInput();
      continue;
    }
    if (rule.type === 'text') {
      if (typeof value !== 'string' || !value) badInput();
      if (rule.password) {
        if (encoder.encode(JSON.stringify(value)).byteLength - 2 > rule.max) throw new AppError('Bff.PasswordTooLong', 422, { params: { field: name } });
      } else if (value.length > rule.max) badInput();
      if (rule.pattern && !rule.pattern.test(value)) throw new PatternMismatch();
    } else if (rule.type === 'texts') {
      if (!Array.isArray(value) || value.length < rule.minItems || value.length > rule.maxItems || value.some((item) => typeof item !== 'string' || !item || item.length > rule.max)) badInput();
      if (rule.pattern && !value.every((item: string) => rule.pattern!.test(item))) throw new PatternMismatch();
    } else if (rule.type === 'flag') {
      if (typeof value !== 'boolean') badInput();
    } else if (rule.type === 'ifMatch') {
      if (typeof value !== 'string' || !strongEntityTag.test(value)) badInput();
    } else if (rule.type === 'idempotencyKey') {
      if (typeof value !== 'string' || !idempotencyKeyPattern.test(value)) badInput();
    } else if (!isObject(value) || encoder.encode(JSON.stringify(value)).byteLength > rule.maxBytes) badInput();
    out[name] = value;
  }
  return out;
}

function instantOf(value: unknown): number {
  const parsed = typeof value === 'string' && instantPattern.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) invalid();
  return parsed;
}

function picked(value: unknown, answer: CeremonyEntry['answer']): unknown {
  if (answer === undefined) return undefined;
  if (answer === 'value') return value;
  if (!isObject(value)) invalid();
  const out: Record<string, unknown> = {};
  for (const name of answer) if (value[name] !== undefined) out[name] = value[name];
  return out;
}

function adapted(input: NonNullable<CeremonyEntry['input']>, fields: Record<string, unknown>): Record<string, unknown> {
  let body: unknown;
  try {
    body = input(Object.freeze({ ...fields }));
  } catch (error) {
    if (isAppError(error)) throw error;
    badInput();
  }
  if (!isObject(body) || Object.keys(body).some((name) => kitFields.has(name))) throw new TypeError('A ceremony input adapter must return an object without requestId, continuation or challengeId.');
  return { ...body };
}

function projected(value: CeremonyEntry, answer: unknown): unknown {
  if (!value.output) return picked(answer, value.answer);
  const given = value.answer === undefined ? answer : picked(answer, value.answer);
  try {
    return value.output(given);
  } catch {
    invalid();
  }
}

const bindingTokenPattern = /^[A-Za-z0-9_-]{43}$/;

// An empty scope is the legacy signed-in form. A flow scope and a session/binding scope are mutually exclusive.
async function cancelScope(request: Request): Promise<{ session?: string; binding?: string; flow?: string }> {
  const raw = await readLimited(request, bodyLimit);
  if (raw === '') return {};
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new AppError('Bff.JsonRequired', 415);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    badInput();
  }
  if (!isObject(parsed)) badInput();
  if ('flow' in parsed) {
    if (Object.keys(parsed).length !== 1 || typeof parsed.flow !== 'string' || !bindingTokenPattern.test(parsed.flow)) badInput();
    return { flow: parsed.flow };
  }
  if (Object.keys(parsed).some((name) => name !== 'session' && name !== 'binding')) badInput();
  if (parsed.session === undefined) {
    if (parsed.binding !== undefined) badInput();
    return {};
  }
  if (typeof parsed.session !== 'string' || !sessionIdPattern.test(parsed.session)) badInput();
  if (typeof parsed.binding !== 'string' || !bindingTokenPattern.test(parsed.binding)) badInput();
  return { session: parsed.session, binding: parsed.binding };
}

// The bridge cookies an OIDC flow's begin answer set, kept with the flow so they leave with it.
function dropFlowCookies(context: KitContext<unknown>) {
  const pending = context.pending;
  if (pending?.kind !== 'oidc' || !Array.isArray(pending.cookies)) return;
  for (const name of pending.cookies) if (typeof name === 'string') delete context.cookies[name];
}

// The cookies a finished provider login waits with: the continuation that will sign the person in, and the bridge
// cookies its answer brought.
function returnedCookies(context: KitContext<unknown>, strategy: object, brought: readonly string[]): string[] {
  const held = (strategy as { [continuationCookieName]?: string })[continuationCookieName];
  return Object.keys(context.cookies).filter((name) => name === held || brought.includes(name));
}

// Ends an OIDC flow in progress with its bridge cookies.
function endFlow(context: KitContext<unknown>) {
  if (context.pending?.kind !== 'oidc') return;
  dropFlowCookies(context);
  delete context.pending;
}

// A completion the host did not accept. When the host took its cookie back, the flow is over. An identity with no account
// keeps it until its registration lapses: the registration's answer brings the cookie again, for a second completion.
function refuseReturn(context: KitContext<unknown>, registrationExpiresAt: string | undefined) {
  const pending = context.pending;
  if (pending?.kind !== 'oidc' || !Array.isArray(pending.cookies) || typeof pending.continuation === 'string' || (pending.phase !== 'returned' && pending.phase !== 'registration')) return;
  if (registrationExpiresAt !== undefined) {
    pending.phase = 'registration';
    pending.expiresAt = Math.min(Date.parse(registrationExpiresAt), Date.now() + 60 * 60_000) + returnLifetimeMs;
  } else if (!pending.cookies.some((name) => typeof name === 'string' && Object.hasOwn(context.cookies, name))) delete context.pending;
}

function logUnexpected<E extends BffEvent = BffEvent>(event: E, what: string, error: unknown) {
  if (isAppError(error)) return;
  const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
  console.error(`[trace ${traceId}] ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
}

// The OIDC flow cookie: the context id, a random nonce of the flow and its expiry, sealed under a subkey of the state
// key, so the browser never holds the context id outside the context cookie. SameSite=None so a provider's cross-site
// form_post carries it where the Lax context cookie stays behind. __Host- (Path=/), so a sibling host cannot plant
// one; it lives as long as the flow at its provider, and only the callback reads it, on a POST without the context
// cookie, for the live flow that holds the same nonce.
const flowCookiePattern = /^[A-Za-z0-9_-]{40,512}$/;
const browserIdPattern = /^[A-Za-z0-9_-]{43}$/;
const flowLifetimeMs = 5 * 60_000;
// Tasselli keeps a provider reauthentication's handoff 5 minutes.
const handoffLifetimeMs = 5 * 60_000;
// How long a login that came back from its provider waits for its completion: the 5 minutes the host keeps its own cookie.
const returnLifetimeMs = 5 * 60_000;
// The completion of a login that came back from its provider.
const providerCompletion = '/login/oidc/complete';
const flowCookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'none' } as const;

const shown = (value: unknown, max: number, empty = false): string => {
  if (typeof value !== 'string' || value.length > max || (!empty && value === '') || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value as string;
};

/**
 * The challenge of a 403 `Authentication.ActionConfirmationRequired` answer, member by member: anything else, a member of
 * the wrong type or an overlong text is the host's fault (502 `Bff.InvalidBackendResponse`, no detail). The challenge id
 * comes back apart: it stays in the Kit.
 */
function parseChallenge(data: unknown): { challengeId: string; view: Omit<ActionChallengeView, 'originalRequestId'> } {
  const error = isObject(data) && data.isSuccess === false && isObject(data.error) ? data.error : undefined;
  if (!error || error.code !== 'Authentication.ActionConfirmationRequired' || typeof error.challengeId !== 'string' || !challengeIdPattern.test(error.challengeId)) invalid();
  const reason = error.reason;
  if (typeof reason !== 'string' || !challengeReasons.has(reason)) invalid();
  const resource = isObject(error.resource) ? error.resource : invalid();
  const phrase = error.phrase === null || error.phrase === undefined ? null : isObject(error.phrase) ? error.phrase : invalid();
  const assurance = error.assurance === null || error.assurance === undefined ? null : isObject(error.assurance) ? error.assurance : invalid();
  const named = error.methods;
  if (!Array.isArray(named) || named.length > 8 || named.some((method) => typeof method !== 'string') || new Set(named).size !== named.length) invalid();
  // A method the Kit does not speak (Tasselli 0.35's `deviceKey`, offered only to a native client) is left out; a list
  // of nothing else names no way this browser could meet the assurance.
  const methods = (named as string[]).filter((method) => challengeMethods.has(method));
  if (named.length > 0 && methods.length === 0) invalid();
  const number = (value: unknown, max: number) => (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max ? (value as number) : invalid());
  if (phrase && typeof phrase.caseSensitive !== 'boolean') invalid();
  const maximumAgeSeconds = assurance ? number(assurance.maximumAgeSeconds, 31_536_000) : 0;
  return {
    challengeId: error.challengeId,
    view: {
      action: shown(error.action, 128),
      reason: reason as ActionChallengeView['reason'],
      resource: { kind: shown(resource.kind, 64), displayName: shown(resource.displayName, 200, true) },
      count: number(error.count, 1_000_000),
      phrase: phrase ? { text: shown(phrase.text, 256), caseSensitive: phrase.caseSensitive as boolean } : null,
      assurance: assurance ? { level: shown(assurance.level, 32), maximumAgeSeconds } : null,
      methods,
      attemptsLeft: number(error.attemptsLeft, 1000),
      expiresAt: new Date(instantOf(error.expiresAt)).toISOString(),
    },
  };
}

const seconds = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 60 ? (value as number) : invalid());

/** The whole seconds until an instant, 900 at most; 0 or less once it passed. */
const secondsLeft = (instant: string): number => Math.min(900, Math.ceil((Date.parse(instant) - Date.now()) / 1000));

/** The begin answer of a QR approval, member by member; anything else is the host's fault (502, no detail). */
function parseApproval(answer: unknown): DeviceKeyApproval {
  if (!isObject(answer)) invalid();
  const { approvalId: id, link, number, expiresAt } = answer;
  if (typeof id !== 'string' || !approvalIdPattern.test(id) || typeof number !== 'string' || !/^[1-9][0-9]$/.test(number)) invalid();
  if (typeof link !== 'string' || link.length > 2048 || !/^https:\/\/[\x21-\x7e]+$/.test(link) || link.includes('?') || link.indexOf('#') !== link.length - id.length - 1 || !link.endsWith(`#${id}`)) invalid();
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    invalid();
  }
  if (url.username || url.password) invalid();
  instantOf(expiresAt);
  return { approvalId: id, link, number, expiresAt: expiresAt as string, expiresInSeconds: Math.max(1, secondsLeft(expiresAt as string)), retryAfterSeconds: seconds(answer.retryAfterSeconds) };
}

/** A poll the person has not answered yet, passed to the browser as 202. */
class ApprovalWaiting {
  readonly value: DeviceKeyApprovalWaiting;
  constructor(answer: unknown) {
    if (!isObject(answer) || (answer.status !== 'pending' && answer.status !== 'opened')) invalid();
    this.value = { status: answer.status, retryAfterSeconds: seconds(answer.retryAfterSeconds) };
  }
}

export function createCeremonies<Product, State = unknown, E extends BffEvent = BffEvent>(options: CeremoniesOptions<Product, State, E>): Ceremonies<E> {
  const { session, elevation } = options;
  refuseOtherCopy('createCeremonies', 'session', session);
  refuseOtherCopy('createCeremonies', 'elevation', elevation);
  const layer = session.layer;
  const table = options.table ?? ceremonyTable();
  // A challenge is matched to the binding that started it; without one, `alternatives` could never answer.
  if (Object.values(table.entries).some((value) => value.alternatives !== undefined) && typeof session.strategy.binding !== 'function') {
    throw new TypeError('Ceremony alternatives need a session strategy with binding().');
  }
  const receiptLifetime = options.receipts?.lifetimeMs ?? 10 * 60_000;
  const receiptMax = options.receipts?.max ?? 32;
  if (!Number.isFinite(receiptLifetime) || receiptLifetime <= 0) throw new TypeError('receipts.lifetimeMs must be a positive number.');
  if (!Number.isSafeInteger(receiptMax) || receiptMax < 1) throw new TypeError('receipts.max must be a positive integer.');
  const requestIdHeader = options.clientHeaders?.requestId ?? 'X-App-Request-ID';
  if (!headerName.test(requestIdHeader)) throw new TypeError(`"${requestIdHeader}" is not a valid header name.`);
  const actionExpectedHeader = options.clientHeaders?.actionExpected ?? 'X-App-Action-Expected';
  if (!headerName.test(actionExpectedHeader) || actionExpectedHeader.toLowerCase() === requestIdHeader.toLowerCase()) throw new TypeError(`"${actionExpectedHeader}" is not a valid header name for the confirmable-call header.`);

  const oidcProviders = Object.values(table.entries).filter((value) => value.kind === 'oidc-begin').map((value) => value.provider!);
  const navigatePath = options.oidc?.navigatePath ?? defaultNavigatePath;
  const continuationLifetime = options.oidc?.continuationLifetimeMs ?? 15 * 60_000;
  if (!Number.isFinite(continuationLifetime) || continuationLifetime <= 0 || continuationLifetime > 60 * 60_000) throw new TypeError('oidc.continuationLifetimeMs must be a positive number of at most an hour.');
  let returnPath = '/';
  if (oidcProviders.length || options.oidc) {
    if (!options.providers) throw new TypeError('OIDC ceremonies need the provider registry.');
    for (const id of oidcProviders) if (!options.providers.get(id)) throw new TypeError(`Provider ${id} is not registered.`);
    const wanted = options.oidc?.returnPath;
    if (typeof wanted !== 'string' || !localPath.test(wanted) || wanted.includes('//')) throw new TypeError('oidc.returnPath must be a local path.');
    if (options.returnTarget && options.returnTarget(wanted) === undefined) throw new TypeError('returnTarget refuses oidc.returnPath.');
    if (!localPath.test(navigatePath) || navigatePath.includes('//')) throw new TypeError('oidc.navigatePath must be a local path.');
    returnPath = wanted;
    for (const [key, value] of Object.entries(table.entries)) {
      if (value.returnPath !== undefined && options.returnTarget && options.returnTarget(value.returnPath) === undefined) throw new TypeError(`returnTarget refuses the returnPath of ${key}.`);
    }
  }

  // Every ceremony holds the browser's lock for its whole run, whatever the method: a one-time step (a flow, an OIDC
  // outcome, a receipt) is found by one request only. A layer of another make opens as it does.
  const lockedContext = <T>(event: E, action: (context: KitContext<Product>) => Promise<T>): Promise<T> => {
    const lock = contextLocks.get(layer);
    return lock ? lock.withContext(event, action as (context: KitContext<unknown>) => Promise<T>) : layer.withContext(event, action);
  };

  async function respond(event: E, what: string, action: (context: KitContext<Product>) => Promise<Response>, entry?: CeremonyEntry): Promise<Response> {
    try {
      return await lockedContext(event, action);
    } catch (error) {
      logUnexpected(event, what, error);
      if (entry && !entry.errorUserId && isAppError(error)) delete (error as { userId?: string }).userId;
      return answerError(error, event);
    }
  }

  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: noStore });

  const flowCookie = (event: E) => {
    const store = options.config(event).store;
    return store ? `${store.contextCookie}-oidc` : undefined;
  };
  // Drops the flow cookie the browser sent, once its flow ended here.
  const forgetFlowCookie = (event: E) => {
    const name = flowCookie(event);
    if (name && event.cookies.get(name) !== undefined) event.cookies.delete(name, flowCookieOptions);
  };

  // A product shape of a success answer; a shaper that throws or answers outside 2xx is a product fault (500).
  function shaped(shape: ((reply: CeremonyReply<State>) => CeremonyShaped) | undefined, answer: CeremonyReply<State>): Response {
    const { replayed: _replayed, requestId: _requestId, ...plain } = answer;
    if (!shape) return reply(plain);
    const out = shape(Object.freeze({ ...answer }));
    const status = out?.status ?? 200;
    if (!Number.isInteger(status) || status < 200 || status > 299) throw new TypeError('A ceremony shape must answer a 2xx status.');
    if (status === 204 || status === 205) return new Response(null, { status, headers: { 'cache-control': 'private, no-store' } });
    return reply(out.body ?? null, status);
  }

  async function readState(event: E, context: KitContext<Product>, options?: StateReadOptions): Promise<CeremonyState<State>> {
    const state = await session.readState(event, context, options);
    // A read that does not renew tells the page whether the session it knows is still the one held here.
    const binding = state.status === 'authenticated' || (options?.renew === false && state.status === 'unavailable') ? await bindingToken(event, context) : undefined;
    const flow = state.status === 'anonymous' || state.status === 'second-factor-required' ? await flowToken(event, context) : undefined;
    const held = context.stepUp;
    const proof = state.status === 'authenticated' && held && !held.used && held.action === undefined && held.expiresAt > Date.now() && (held.binding ?? null) === (session.strategy.binding?.(event, context) ?? null) ? { expiresAt: new Date(held.expiresAt).toISOString(), ...(held.purpose === 'accountChange' ? { purpose: 'accountChange' as const } : {}) } : undefined;
    return { ...state, csrf: await layer.csrfToken(event, context), ...(flow ? { flow } : {}), ...(context.flowError ? { flowError: context.flowError, ...(context.flowErrorReason ? { flowErrorReason: context.flowErrorReason } : {}) } : {}), ...(binding ? { binding } : {}), ...(proof ? { stepUpProof: proof } : {}) };
  }

  // The binding a signed-in page sees: keyed by the context's salt and kept apart from the receipts' binding digest,
  // so it tells only whether two reads saw the same binding.
  async function bindingToken(event: E, context: KitContext<Product>): Promise<string | undefined> {
    const binding = session.strategy.binding?.(event, context);
    return binding ? digestOf(context, `cancel-binding:${binding}`) : undefined;
  }

  // Keyed by a random salt of this context, so a stored digest of a body with a password or a code cannot be
  // checked against guesses without the context.
  const digestOf = (context: KitContext<Product>, value: string) => hmacSha256((context.requestSalt ??= randomToken()), value);

  async function bindingDigest(event: E, context: KitContext<Product>): Promise<string | undefined> {
    const binding = session.strategy.binding?.(event, context);
    return binding ? digestOf(context, binding) : undefined;
  }

  const hasSession = (event: E, context: KitContext<Product>) => {
    const facts = session.strategy.inspect(event, context);
    return facts.refreshable || facts.accessExpiresAt !== null;
  };

  async function flowToken(event: E, context: KitContext<Product>): Promise<string | undefined> {
    const pending = context.pending;
    if (hasSession(event, context) || !pending || pending.expiresAt <= Date.now() || typeof pending.cancelNonce !== 'string') return;
    if (pending.kind !== 'second-factor' && (pending.kind !== 'oidc' || pending.purpose !== 'login')) return;
    const binding = session.strategy.binding?.(event, context);
    if (binding) return digestOf(context, `cancel-flow:${pending.cancelNonce}:${binding}`);
  }

  function continuationOf(context: KitContext<Product>): string {
    const pending = context.pending as SecondFactorPending | undefined;
    if (pending?.kind !== 'second-factor' || typeof pending.continuation !== 'string' || pending.expiresAt <= Date.now()) throw new AppError('Bff.FlowExpired', 409);
    return pending.continuation;
  }

  async function challengeOf(event: E, context: KitContext<Product>, name: string, value: CeremonyEntry): Promise<string> {
    const held = context.enrollment;
    if (held?.kind !== name || typeof held.challengeId !== 'string' || held.expiresAt <= Date.now()) throw new AppError('Bff.ChallengeExpired', 409);
    // A challenge issued with a product continuation belongs to the completion that sends it, and only to that one.
    if ((typeof held.continuation === 'string') !== (value.usesContinuation !== undefined)) throw new AppError('Bff.ChallengeExpired', 409);
    // A step-up challenge belongs to the binding that started it: under another binding, or with none to match it
    // against, it reads as expired and is never sent. Without `binding()` there is nothing to compare.
    if (value.access === 'session' && (value.proof || value.alternatives) && typeof session.strategy.binding === 'function') {
      const binding = await bindingDigest(event, context);
      if (binding === undefined || held.binding !== binding) throw new AppError('Bff.ChallengeExpired', 409);
    }
    return held.challengeId;
  }

  // The continuation of the bridge flow back from its provider, under the binding it was issued to, in the order the
  // bridge runs: the resume right after the callback (`returned`), the registration entries only after a resume asked
  // for one (`registration`).
  async function flowContinuationOf(event: E, context: KitContext<Product>, value: CeremonyEntry): Promise<string> {
    const pending = context.pending;
    const phase = value.kind === 'oidc-resume' ? 'returned' : 'registration';
    if (pending?.kind !== 'oidc' || typeof pending.continuation !== 'string' || pending.phase !== phase || pending.expiresAt <= Date.now()) throw new AppError('Bff.FlowExpired', 409);
    if (pending.binding !== ((await bindingDigest(event, context)) ?? null)) {
      endFlow(context);
      throw new AppError('Bff.BindingChanged', 409);
    }
    return pending.continuation;
  }

  // The proof write of a provider reauthentication: the flow that came back from its provider, under the binding it
  // began under, spent before the send. Tasselli's handoff is single use too; this keeps a write without its flow
  // (expired, spent, never begun) from reaching the backend.
  async function spendHandoff(event: E, context: KitContext<Product>) {
    const pending = context.pending;
    if (pending?.kind !== 'oidc' || pending.handoff !== true || pending.phase !== 'returned' || pending.expiresAt <= Date.now()) throw new AppError('Bff.FlowExpired', 409);
    const same = pending.binding === ((await bindingDigest(event, context)) ?? null);
    endFlow(context);
    if (!same) throw new AppError('Bff.BindingChanged', 409);
  }

  // A resume answer: a sign-in or second factor through the session; otherwise only the product's status reaches the
  // browser, and a proof is held server-side.
  async function resumed(event: E, context: KitContext<Product>, answer: unknown, value: CeremonyEntry): Promise<unknown> {
    if (!isObject(answer) || typeof answer.status !== 'string' || !statusName.test(answer.status) || answer.status.length > 40) invalid();
    if (answer.status === 'signedIn' || answer.status === 'secondFactorRequired') return session.establishSession(event, context, answer);
    const required = (value.proofStatuses ?? ['reauthenticated']).includes(answer.status);
    // A null proof carries no authority: outside the proof statuses it reads as absent (a product writes its nullable
    // proof on every resume, `linked` included). A proof status needs a valid proof; a registration is not a
    // verification, so a proof it names (anything but absent or null) is refused rather than held.
    const empty = answer.proof === undefined || answer.proof === null;
    if (required && empty) invalid();
    if (answer.status === 'registration-required' && !empty) invalid();
    if (!empty) {
      const proof = isObject(answer.proof) ? { proof: answer.proof.token, expiresAt: answer.proof.expiresAt } : { proof: answer.proof, expiresAt: answer.expiresAt };
      elevation.holdProof(context, proof, event);
    }
    if (answer.status === 'registration-required' && context.pending?.kind === 'oidc') context.pending.phase = 'registration';
    else endFlow(context);
    return { status: answer.status };
  }

  // The identity of a login step's backend request id. A step of a pending second factor is the pending login, the
  // operation and (for a passkey) its held challenge: an edited code keeps the id the first send went out with, so after
  // a lost answer Tasselli replays the outcome of that send instead of refusing a continuation it already spent. A new
  // pending login, another method or a new challenge is another step. Every other step is its operation and body.
  async function stepOf(context: KitContext<Product>, key: string, value: CeremonyEntry, digest: string): Promise<string> {
    const pending = context.pending as SecondFactorPending | undefined;
    if (!value.continuation || value.requestId !== 'step' || pending?.kind !== 'second-factor' || typeof pending.continuation !== 'string') return `${key}:${digest}`;
    const held = value.uses && context.enrollment?.kind === value.uses && typeof context.enrollment.challengeId === 'string' ? `:${await digestOf(context, context.enrollment.challengeId)}` : '';
    return `${key}:flow:${await digestOf(context, `second-factor:${pending.continuation}`)}${held}`;
  }

  // The held request id of the step, kept with the digest of the body it last went out with.
  function stepRequestId(context: KitContext<Product>, key: string, digest: string, cancelNonce: unknown): string {
    const held = context.loginStep;
    if (held?.key === key) {
      held.digest = digest;
      return held.requestId;
    }
    const requestId = randomToken();
    context.loginStep = { key, requestId, digest, ...(typeof cancelNonce === 'string' ? { cancelNonce } : {}), expiresAt: Date.now() + 5 * 60_000 };
    return requestId;
  }

  // A pending login offers the method of a second-factor step: checked before anything is held or sent.
  function admitFactor(context: KitContext<Product>, value: CeremonyEntry) {
    if (!value.continuation && value.factor === undefined) return;
    // Fails closed: a step of a pending login with no method to check (a table built without `ceremonyTable`) is never
    // sent.
    if (value.factor === undefined) throw new AppError('Bff.InvalidConfiguration', 503);
    const pending = context.pending as SecondFactorPending | undefined;
    if (pending?.kind !== 'second-factor' || pending.expiresAt <= Date.now()) throw new AppError('Bff.FlowExpired', 409);
    if (!Array.isArray(pending.methods) || !pending.methods.includes(value.factor)) throw new AppError('Bff.MethodNotOffered', 400);
  }

  // A completion whose step holds the challenge of another of its methods: refused before anything is stored or sent,
  // leaving that challenge for its own completion. Only a live challenge started under the current binding counts;
  // anything else falls through to the expiry answer of `challengeOf`.
  async function admitChallenge(event: E, context: KitContext<Product>, value: CeremonyEntry) {
    if (!value.alternatives) return;
    // With no binding to match (a signed-out browser), no challenge is live here: `challengeOf` answers it as expired.
    const binding = await bindingDigest(event, context);
    if (binding === undefined) return;
    const held = context.enrollment;
    if (held === undefined || held.kind === value.uses || !value.alternatives.includes(held.kind) || typeof held.challengeId !== 'string' || held.expiresAt <= Date.now()) return;
    if (typeof held.binding !== 'string' || held.binding !== binding) return;
    throw new AppError('Bff.ChallengeMethodMismatch', 400);
  }

  async function call(event: E, context: KitContext<Product>, value: CeremonyEntry, path: string, body: unknown, onError?: UpstreamOptions['onError'], idempotencyKey?: string, extra: Pick<SessionRequestOptions, 'actionExpected' | 'actionTicket' | 'proof' | 'presentRememberedFactor' | 'onResponse' | 'ifMatch'> & { action?: string } = {}): Promise<UpstreamResult> {
    const method = value.method as HttpMethod;
    const sent = method === 'DELETE' || method === 'GET' ? undefined : body;
    // A step that may sign in sends the browser's user agent, so the session records the person's device.
    const signsIn = value.kind === 'login' || value.kind === 'oidc-resume';
    // The completion of a native sign-in is counted as the callback of a redirect is.
    const observed = (signsIn && value.approval !== 'poll') || (value.nativeProvider !== undefined && value.kind === 'write');
    if (value.access === 'anonymous') {
      if (method === 'GET') return session.upstream(event, context, path);
      await session.ensureBinding(event, context);
      const request: SessionRequestOptions & ObservedOperation = { method, body: sent, onError, ...(signsIn ? { forwardUserAgent: true } : {}), ...(observed ? { [observedOperation]: 'sign_in' as const } : {}), ...(idempotencyKey ? { idempotencyKey, requireIdempotent: true } : {}), ...(extra.presentRememberedFactor ? { presentRememberedFactor: true } : {}), ...(extra.onResponse ? { onResponse: extra.onResponse } : {}) };
      return session.upstream(event, context, path, request);
    }
    if (value.stepUp) return elevation.stepUpWrite(event, context, path, sent, { method: method as Exclude<HttpMethod, 'GET'>, fresh: true, ...(idempotencyKey ? { idempotencyKey, requireIdempotent: true } : {}), ...(value.keepInvalidProof === true ? { keepInvalidProof: true } : {}), ...(onError ? { onError } : {}), ...(value.confirmVerify ? { unspentOn: verifyUnspent, ...(extra.action === undefined ? {} : { action: extra.action }) } : {}), ...(extra.ifMatch === undefined ? {} : { ifMatch: extra.ifMatch }), ...(extra.presentRememberedFactor ? { presentRememberedFactor: true } : {}), ...(value.accountChange ? { accountChange: true } : {}) });
    if (method === 'GET') return session.call(event, context, path);
    if (value.accountChange) {
      // An account change without step-up of its own (the password change): only a held account change proof goes with
      // it, so in Session mode a held proof stays for the write it was made for and nothing else changes.
      const held = context.stepUp;
      if (held && held.purpose === 'accountChange' && !held.used && held.expiresAt > Date.now()) {
        return elevation.stepUpWrite(event, context, path, sent, { method: method as Exclude<HttpMethod, 'GET'>, fresh: true, accountChange: true, ...(onError ? { onError } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), ...(extra.presentRememberedFactor ? { presentRememberedFactor: true } : {}), ...(extra.onResponse ? { onResponse: extra.onResponse } : {}) });
      }
      try {
        return await session.authenticatedUpstream(event, context, path, { method, body: sent, onError, ...(idempotencyKey ? { idempotencyKey, requireIdempotent: true } : {}), ...extra });
      } catch (error) {
        if (isAppError(error) && error.source === 'backend' && error.status === 401 && error.code === 'Authentication.AccountChangeProofRequired') {
          throw new AppError('Bff.StepUpRequired', 409, { params: { purpose: 'accountChange', ...(error.params?.level === undefined ? {} : { level: error.params.level, methods: error.params.methods ?? '' }) } });
        }
        throw error;
      }
    }
    return session.authenticatedUpstream(event, context, path, { method, body: sent, onError, ...(idempotencyKey ? { idempotencyKey, requireIdempotent: true } : {}), ...extra });
  }

  const answerOf = (value: CeremonyEntry, result: UpstreamResult): unknown => {
    if (result.status === 204) return undefined;
    return value.envelope === false ? result.data : envelopeValue(result.data);
  };

  type BeginAnswer = Pick<UpstreamResult, 'status' | 'data' | 'location'>;

  // The begin of a test: a 422 with a JSON object is the host's answer that it cannot begin one, with the reason.
  async function beginTest(event: E, context: KitContext<Product>, value: CeremonyEntry): Promise<BeginAnswer> {
    let body: unknown;
    try {
      return await call(event, context, value, value.path, {}, (data) => void (body = data));
    } catch (error) {
      if (!isAppError(error) || error.status !== 422 || !isObject(body)) throw error;
      return { status: error.status, data: body, location: null };
    }
  }

  async function oidcStart(event: E, context: KitContext<Product>, value: CeremonyEntry, fields: Record<string, unknown> = {}): Promise<unknown> {
    const provider = value.provider!;
    const test = value.purpose === 'test';
    // A test comes before the provider is offered to people, so the configured list does not decide it.
    if (!test && !options.config(event).providers.includes(provider)) throw new AppError('Bff.ProviderUnavailable', 409);
    // The page the browser asked to come back to (a provider reauthentication): checked here before anything ends or
    // is sent, then held in the server-side flow; never read back from the browser or the callback.
    // A page the product's returnTarget refuses is not an error: the flow returns to the entry's page, as before 0.4.3.
    const asked = value.handoff ? fields.returnPath : undefined;
    if (asked !== undefined && !isReturnPath(asked)) badInput();
    const requested = asked !== undefined && (!options.returnTarget || options.returnTarget(asked) !== undefined) ? asked : undefined;
    // A new flow ends the one in progress, its correlation, nonce and intent cookies included: two flows never share
    // the jar, so a callback of the old one finds neither its flow nor its cookies.
    dropFlowCookies(context);
    if (value.access === 'anonymous') {
      delete context.pending;
      delete context.loginRetry;
      delete context.loginStep;
      await session.ensureBinding(event, context);
    } else if (context.pending?.kind === 'oidc') delete context.pending;
    delete context.flowError;
    delete context.flowErrorReason;
    // Taken before the prepare call: bridge cookies its answer sets belong to the flow as much as the begin's.
    const before = new Set(Object.keys(context.cookies));
    let continuation: string | undefined;
    if (value.prepare) {
      // A held step-up proof goes with the prepare call, where the product checks the assurance (a link); the begin
      // that follows only consumes the continuation and gets none.
      const prepared = await call(event, context, { ...value, kind: 'write' }, value.prepare.path, {});
      const data = prepared.status === 200 && isObject(prepared.data) ? prepared.data : undefined;
      const body = data && data.isSuccess === true && isObject(data.value) ? data.value : data;
      const held = body?.[value.prepare.member ?? 'continuation'];
      if (typeof held !== 'string' || !continuationPattern.test(held)) invalid();
      continuation = held;
    }
    // A provider reauthentication names its return page: Tasselli's callback redirects there (the Kit sends the browser
    // to the flow's page all the same).
    const back = requested ?? value.returnPath ?? returnPath;
    const sent = continuation !== undefined ? { [value.prepare!.field ?? 'token']: continuation } : value.handoff ? { returnPath: back } : {};
    const begin = continuation === undefined ? value : { ...value, stepUp: undefined };
    let result: BeginAnswer;
    try {
      result = test ? await beginTest(event, context, value) : await call(event, context, begin, value.path, sent);
    } catch (error) {
      // Tasselli before 0.33.1 refuses a query before it does anything else: the path alone goes once more.
      const query = value.handoff ? back.indexOf('?') : -1;
      if (query < 0 || !isAppError(error) || error.source !== 'backend' || error.status !== 400 || error.code !== 'Authentication.InvalidInput') throw error;
      result = await call(event, context, begin, value.path, { returnPath: back.slice(0, query) || '/' });
    }
    const bridge = session.strategy.isBridgeCookie ?? ((name: string) => tasselliBridgeCookies.some((pattern) => pattern.test(name)));
    const flowCookies = Object.keys(context.cookies).filter((name) => !before.has(name) && bridge(name));
    const data = isObject(result.data) ? result.data : undefined;
    const named = typeof data?.authorizationUrl === 'string' ? data.authorizationUrl : data?.isSuccess === true && isObject(data.value) ? data.value.authorizationUrl : undefined;
    if (test && data && typeof named !== 'string' && (result.status < 300 || result.status === 422)) {
      // The test did not begin: no flow is kept, and the page gets the host's answer. The host has dropped the result
      // of an earlier test, so its unread outcome goes too.
      for (const name of flowCookies) delete context.cookies[name];
      delete context.oidcOutcome;
      // A page follows this member: only the Kit names it.
      if (Object.hasOwn(data, 'navigate')) invalid();
      return data;
    }
    const url = result.status >= 300 ? result.location : result.status === 200 ? named : undefined;
    let navigation: string;
    try {
      if (typeof url !== 'string') throw new TypeError('No authorization URL.');
      navigation = options.providers!.redirect(provider, url);
    } catch {
      // No flow begins, so none would ever take its cookies out of the jar again.
      for (const name of flowCookies) delete context.cookies[name];
      invalid();
    }
    delete context.oidcOutcome;
    const callbackNonce = randomToken();
    context.pending = {
      kind: 'oidc',
      provider,
      navigation,
      cookies: flowCookies,
      callbackNonce,
      purpose: value.purpose ?? 'login',
      ...(value.handoff ? { handoff: true, binding: (await bindingDigest(event, context)) ?? null } : {}),
      ...(value.access === 'anonymous' && (value.purpose ?? 'login') === 'login' ? { cancelNonce: randomToken() } : {}),
      ...(requested !== undefined ? { returnPath: requested } : value.returnPath ? { returnPath: value.returnPath } : {}),
      ...(continuation === undefined ? {} : { continuation, phase: 'provider', binding: (await bindingDigest(event, context)) ?? null }),
      expiresAt: Date.now() + flowLifetimeMs,
    };
    const id = flowAccess.get(layer)?.id(context as KitContext<unknown>);
    const name = flowCookie(event);
    const store = options.config(event).store;
    if (id && name && store) {
      const sealed = await sealFlow(store.key, { id, nonce: callbackNonce, expiresAt: context.pending.expiresAt });
      event.cookies.set(name, sealed, { ...flowCookieOptions, maxAge: flowLifetimeMs / 1000 });
    }
    return { navigate: navigatePath };
  }

  // Tasselli 0.30 email confirmation: the request keeps a Code-mode challenge id server-side, bound to the binding.
  async function emailRequest(event: E, context: KitContext<Product>, value: CeremonyEntry, path: string): Promise<EmailConfirmationRequested> {
    const now = Date.now();
    const held = context.emailConfirmation;
    if (held && held.resendAt > now) throw new AppError('Bff.ResendTooSoon', 429, { retryAfterSeconds: Math.max(1, Math.ceil((held.resendAt - now) / 1000)), retryAt: held.resendAt });
    const result = await call(event, context, value, path, {});
    const answer = answerOf(value, result);
    if (!isObject(answer) || (answer.mode !== 'link' && answer.mode !== 'code')) invalid();
    const expiresAt = instantOf(answer.expiresAt);
    const resendAt = Date.now() + (value.resendAfterSeconds ?? 60) * 1000;
    // A new request voids the previous challenge at the backend: the held one goes in any case.
    delete context.emailConfirmation;
    if (answer.mode === 'code') {
      const format = answer.codeFormat;
      if ((format !== 'numeric' && format !== 'alphanumeric') || typeof answer.challengeId !== 'string' || !tasselliLinkToken.test(answer.challengeId)) invalid();
      const binding = await bindingDigest(event, context);
      context.emailConfirmation = {
        mode: 'code',
        challengeId: answer.challengeId,
        codeFormat: format,
        codeExpiresAt: answer.expiresAt as string,
        ...(binding ? { binding } : {}),
        resendAt,
        // Kept for the code's lifetime, at most 30 minutes (Tasselli's longest), and at least until a resend may go.
        expiresAt: Math.max(resendAt, Math.min(expiresAt, Date.now() + 30 * 60_000)),
      };
      return { mode: 'code', codeFormat: format, expiresAt: answer.expiresAt as string, resendAt: new Date(resendAt).toISOString() };
    }
    context.emailConfirmation = { mode: 'link', resendAt, expiresAt: resendAt };
    return { mode: 'link', expiresAt: answer.expiresAt as string, resendAt: new Date(resendAt).toISOString() };
  }

  // The backend codes after which the held challenge can no longer confirm; a wrong code keeps it for the next try.
  const spentChallenge = new Set(['Authentication.EmailConfirmationExhausted', 'Authentication.EmailConfirmationExpired', 'Authentication.EmailConfirmationUsed', 'Authentication.InvalidProof']);

  // Drops the held challenge but keeps the resend wait it started, so ending a code step does not open a new request early.
  function spend(context: KitContext<Product>) {
    const held = context.emailConfirmation;
    if (held && held.resendAt > Date.now()) context.emailConfirmation = { mode: held.mode, resendAt: held.resendAt, expiresAt: held.resendAt };
    else delete context.emailConfirmation;
  }

  async function emailCode(event: E, context: KitContext<Product>, value: CeremonyEntry, path: string, fields: Record<string, unknown>): Promise<unknown> {
    const held = context.emailConfirmation;
    const usable = held?.mode === 'code' && typeof held.challengeId === 'string' && (held.codeFormat === 'numeric' || held.codeFormat === 'alphanumeric') && held.expiresAt > Date.now();
    if (!usable || held.binding !== (await bindingDigest(event, context))) {
      if (held?.mode === 'code') spend(context);
      throw new AppError('Bff.ChallengeExpired', 409);
    }
    // Checked here: Tasselli answers a malformed code InvalidProof, which would read as a spent challenge.
    const code = normalizeEmailCode(fields.code as string, held.codeFormat!);
    if (code === undefined) badInput();
    let result: UpstreamResult;
    try {
      result = await call(event, context, value, path, { challengeId: held.challengeId, code });
    } catch (error) {
      if (isAppError(error) && error.source === 'backend' && spentChallenge.has(error.code) && context.emailConfirmation?.challengeId === held.challengeId) spend(context);
      throw error;
    }
    if (context.emailConfirmation?.challengeId === held.challengeId) spend(context);
    return result.status === 204 ? undefined : projected(value, answerOf(value, result));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Action confirmation (Tasselli 0.34): the challenge a confirmable write is answered with, held under the request id
  // the browser sent it with, and the ticket the verification earns.

  const bindingOfRequest = (event: E, context: KitContext<Product>) => session.strategy.binding?.(event, context) ?? null;

  const heldOf = (context: KitContext<Product>, requestId: string): HeldAction | undefined => context.actionChallenges?.find((held) => held.requestId === requestId && held.expiresAt > Date.now());

  function dropHeld(context: KitContext<Product>, requestId: string) {
    if (!context.actionChallenges) return;
    context.actionChallenges = context.actionChallenges.filter((held) => held.requestId !== requestId);
    if (!context.actionChallenges.length) delete context.actionChallenges;
  }

  // At most `heldPerBinding` per binding: a new one drops the oldest of its binding.
  function holdAction(context: KitContext<Product>, held: HeldAction) {
    const now = Date.now();
    const kept = (context.actionChallenges ?? []).filter((item) => item.expiresAt > now && item.requestId !== held.requestId);
    const same = kept.filter((item) => item.binding === held.binding);
    const dropped = new Set(same.slice(0, Math.max(0, same.length - (heldPerBinding - 1))));
    context.actionChallenges = [...kept.filter((item) => !dropped.has(item)), held];
  }

  // The held write of a request id, under the binding it was held under: another binding ends it.
  function heldUnder(event: E, context: KitContext<Product>, requestId: string): HeldAction | undefined {
    const held = heldOf(context, requestId);
    if (held && held.binding !== bindingOfRequest(event, context)) {
      dropHeld(context, requestId);
      throw new AppError('Bff.BindingChanged', 409);
    }
    return held;
  }

  // Whether the host says it can challenge (the `features` flag of the checked state). A state that cannot be read, or
  // names no person, refuses the call as `requirePerson` would.
  async function confirmsActions(event: E, context: KitContext<Product>): Promise<boolean> {
    const state = await session.readState(event, context);
    if (state.status === 'unavailable') throw new AppError(state.error.code, state.error.status);
    if (state.status !== 'authenticated') throw new AppError('Bff.SignInRequired', 401);
    return (state.identity as AuthenticationState<unknown>).features?.actionConfirmation === true;
  }

  // The browser's side of a confirmable send: the request id the write is held under, whether it asks for the guard,
  // whether the held write is sent again by its resume, and the operation key when the page chose it.
  interface Confirmation {
    requestId: string;
    asked: boolean;
    resumed: boolean;
    key?: string | undefined;
  }

  // The access refusals that nothing of the endpoint saw: what the call would have spent is still held.
  const unread = new WeakSet<AppError>();

  interface ConfirmedSend {
    key: string;
    ticket: HeldAction['ticket'];
    held: HeldAction | undefined;
    extra: Pick<SessionRequestOptions, 'actionExpected' | 'actionTicket' | 'proof'>;
  }

  // Everything a confirmable write settles before its send: the held write of its request id (the same operation,
  // method, body and binding), the capability for a first call that asks for the guard, the operation key and the
  // ticket, which leaves the context before the send so it goes out at most once.
  async function beginConfirmed(event: E, context: KitContext<Product>, key: string, fields: Record<string, unknown>, digest: string, { requestId, asked, resumed, key: chosen }: Confirmation): Promise<ConfirmedSend> {
    const held = heldUnder(event, context, requestId);
    if (held) {
      if (held.operation !== key || (!resumed && held.method !== event.request.method) || held.digest !== digest) throw new AppError('Bff.RequestConflict', 409);
    } else {
      if (encoder.encode(JSON.stringify(fields)).byteLength > heldBodyMax) throw new AppError('Bff.InputTooLarge', 413);
      if (asked && !(await confirmsActions(event, context))) throw new AppError('Bff.ActionConfirmationUnavailable', 409);
    }
    const binding = bindingOfRequest(event, context);
    let ticket: HeldAction['ticket'];
    if (held?.ticket) {
      // Out of the context before the send, and stored with it: a spent or lapsed ticket is never offered again. One given back
      // by a refusal goes only with the resume: a page that starts over (a dialog the person closed and opened again) sends the
      // same write to be asked, and must not run it.
      if (held.ticket.expiresAt > Date.now() && (resumed || !held.ticket.resumeOnly)) ticket = held.ticket;
      delete held.ticket;
    }
    return {
      key: held?.key ?? chosen ?? randomToken(),
      ticket,
      held,
      extra: ticket !== undefined ? { actionTicket: ticket.value, proof: { value: ticket.value, binding } } : asked ? { actionExpected: true } : {},
    };
  }

  // What a confirmable write's refusal means: a challenge is held and answered, a ticket the host found already used
  // counts as committed, and any other refusal after a ticket went out ends the held write, but the access policy's: the
  // write did not run, so it stays held, with the ticket when nothing can have read it and else for a new confirmation.
  function settleConfirmed(event: E, context: KitContext<Product>, key: string, fields: Record<string, unknown>, digest: string, requestId: string, sent: ConfirmedSend, error: unknown, raw: { data: unknown; status: number } | undefined): never {
    if (!isAppError(error)) throw error;
    const hostCode = error.source === 'backend' ? error.code : undefined;
    if (hostCode === 'Authentication.ActionConfirmationRequired' && error.status === 403) {
      const { challengeId, view } = parseChallenge(raw?.data);
      // A resume that carried a ticket and was answered with a challenge again: how many times in a row.
      const loops = sent.ticket !== undefined && view.reason !== 'required' ? (sent.held?.loops ?? 0) + 1 : 0;
      if (loops > loopLimit) {
        dropHeld(context, requestId);
        throw new AppError('Bff.ConfirmationLoop', 409);
      }
      holdAction(context, {
        requestId,
        operation: key,
        method: sent.held?.method ?? event.request.method,
        digest,
        body: JSON.stringify(fields),
        key: sent.key,
        challengeId,
        phrase: view.phrase !== null,
        binding: bindingOfRequest(event, context),
        expiresAt: Math.min(Date.parse(view.expiresAt), Date.now() + 15 * 60_000),
        loops,
      });
      throw new AppError('Bff.ActionConfirmationRequired', 403, { challenge: { originalRequestId: requestId, ...view } });
    }
    if (hostCode === 'Authentication.ActionAlreadyCompleted' && error.status === 409) {
      dropHeld(context, requestId);
      throw new AppError('Bff.ActionAlreadyCompleted', 409);
    }
    if (hostCode !== undefined && isAccessRefusal(error.status, hostCode)) {
      if (refusedBeforeEndpoint(error, raw)) {
        unread.add(error);
        const held = heldOf(context, requestId);
        if (held && sent.ticket) held.ticket = { ...sent.ticket, resumeOnly: true };
      }
      throw error;
    }
    // A recovery the session refused to repeat with a one-time ticket: the ticket is gone, and the person confirms again.
    if (sent.ticket !== undefined) {
      dropHeld(context, requestId);
      if (error.source === 'bff' && error.code === 'Bff.StepUpRequired') throw new AppError('Bff.ChallengeExpired', 409);
    }
    throw error;
  }

  // One send of a confirmable write, for an entry of the table and for a product route outside it (`ConfirmedWrite`):
  // everything is settled and stored before it, `send` makes the call, and its refusal is read. Only the request is ever
  // held: the answer goes back to the caller and nowhere else, so a secret in it is for that one answer.
  async function sendConfirmed(event: E, context: KitContext<Product>, key: string, fields: Record<string, unknown>, digest: string, confirmation: Confirmation, send: (confirmed: ConfirmedSend, onError: NonNullable<UpstreamOptions['onError']>) => Promise<UpstreamResult>): Promise<UpstreamResult> {
    const confirmed = await beginConfirmed(event, context, key, fields, digest, confirmation);
    // The ticket is out of the context from here.
    await layer.checkpoint(event, context);
    let raw: { data: unknown; status: number } | undefined;
    let result: UpstreamResult;
    try {
      result = await send(confirmed, (data, status) => void (raw = { data, status }));
    } catch (error) {
      return settleConfirmed(event, context, key, fields, digest, confirmation.requestId, confirmed, error, raw);
    }
    // Committed: nothing of the held write is kept.
    dropHeld(context, confirmation.requestId);
    return result;
  }

  // The verification: the held challenge, the phrase it asks for and the step-up proof the assurance needs; the ticket
  // the host answers is held and never leaves the Kit.
  async function verifyConfirmation(event: E, context: KitContext<Product>, value: CeremonyEntry, fields: Record<string, unknown>): Promise<undefined> {
    const held = heldUnder(event, context, fields.originalRequestId as string);
    if (!held) throw new AppError('Bff.ChallengeExpired', 409);
    const phrase = fields.phrase;
    if (held.phrase ? typeof phrase !== 'string' || phrase.trim() === '' : phrase !== undefined) badInput();
    let attemptsLeft: number | undefined;
    const onError = (data: unknown) => {
      const error = isObject(data) && isObject(data.error) ? data.error : undefined;
      attemptsLeft = Number.isSafeInteger(error?.attemptsLeft) && (error!.attemptsLeft as number) >= 0 && (error!.attemptsLeft as number) <= 1000 ? (error!.attemptsLeft as number) : undefined;
    };
    let result: UpstreamResult;
    try {
      // Tasselli 0.34 reads `phrase` as a required member of the body (null when the challenge asks for none): leaving it out
      // answers 400 `Authentication.InvalidInput`, which the host's guide says an acknowledgement should do.
      result = await call(event, context, value, value.path, { challengeId: held.challengeId, phrase: held.phrase ? phrase : null }, onError, undefined, { action: held.challengeId });
    } catch (error) {
      if (isAppError(error) && error.source === 'backend') {
        // Unknown, expired, verified or locked: the host says one thing, and the held challenge is of no use.
        if (error.code === 'Authentication.ActionChallengeExpired') dropHeld(context, held.requestId);
        if (error.code === 'Authentication.ActionPhraseMismatch') throw new AppError(error.code, error.status, { source: 'backend', ...(attemptsLeft === undefined ? {} : { params: { attemptsLeft } }) });
      }
      throw error;
    }
    const answer = answerOf(value, result);
    // The ticket is the challenge id, a dot and a secret: one of another challenge is the host's fault.
    if (!isObject(answer) || typeof answer.ticket !== 'string' || !ticketPattern.test(answer.ticket) || !answer.ticket.startsWith(`${held.challengeId}.`)) invalid();
    const expiresAt = Math.min(instantOf(answer.expiresAt), Date.now() + 15 * 60_000);
    held.ticket = { value: answer.ticket, expiresAt };
    held.expiresAt = Math.max(held.expiresAt, expiresAt);
    return undefined;
  }

  // The begin of a QR approval (Tasselli 0.39): the code goes to the browser, and its id stays held with the binding that
  // asked and what it is for. A new code replaces the held one, as it does at the host.
  async function approvalBegin(event: E, context: KitContext<Product>, value: CeremonyEntry, path: string, fields: Record<string, unknown>): Promise<DeviceKeyApproval> {
    const purpose = fields.purpose === 'accountChange' ? ('accountChange' as const) : undefined;
    let action: string | undefined;
    if (fields.originalRequestId !== undefined) {
      if (purpose) badInput();
      action = heldUnder(event, context, fields.originalRequestId as string)?.challengeId;
      if (action === undefined) throw new AppError('Bff.ChallengeExpired', 409);
    }
    const body = { ...(value.continuation ? { continuation: continuationOf(context) } : {}), ...(purpose ? { purpose } : {}), ...(action === undefined ? {} : { actionChallengeId: action }) };
    let result: UpstreamResult;
    try {
      result = await call(event, context, value, path, body);
    } catch (error) {
      // A begin sends no proof but the continuation: refused as one, the login behind it is over.
      if (value.continuation && isAppError(error) && error.source === 'backend' && error.code === 'Authentication.InvalidProof') {
        delete context.pending;
        throw new AppError('Bff.FlowExpired', 409);
      }
      throw error;
    }
    const code = parseApproval(answerOf(value, result));
    const binding = await bindingDigest(event, context);
    const cancelNonce = value.continuation ? context.pending?.cancelNonce : undefined;
    context.enrollment = {
      kind: value.holds!,
      challengeId: code.approvalId,
      expiresAt: Math.min(Date.parse(code.expiresAt), Date.now() + 15 * 60_000) + approvalGraceMs,
      ...(typeof cancelNonce === 'string' ? { cancelNonce } : {}),
      ...(binding ? { binding } : {}),
      ...(purpose ? { purpose } : {}),
      ...(action === undefined ? {} : { action }),
    };
    return code;
  }

  // The codes that end a QR approval; after any other failure the same code is polled again.
  const spentApproval = new Set(['Authentication.ApprovalRefused', 'Authentication.ApprovalExpired', 'Authentication.InvalidProof']);

  // One poll of a QR approval. Only the answer that ends it changes the context: a waiting one keeps the held code and,
  // at sign-in, the backend request id the code was first polled with.
  async function approvalPoll(event: E, context: KitContext<Product>, key: string, value: CeremonyEntry, path: string, fields: Record<string, unknown>, digest: string): Promise<unknown> {
    const id = await challengeOf(event, context, value.uses!, value);
    // Another tab began a newer code: this one is not polled in its place.
    if (fields.approvalId !== id) throw new AppError('Bff.ChallengeExpired', 409);
    const { purpose, action } = context.enrollment!;
    const login = value.kind === 'login';
    const body: Record<string, unknown> = { ...fields };
    let step: string | undefined;
    if (login) {
      body.continuation = continuationOf(context);
      step = await stepOf(context, key, value, digest);
      const known = context.loginStep?.key === step;
      body.requestId = stepRequestId(context, step, digest, context.pending?.cancelNonce);
      // Stored before its first send only: every later poll of the code repeats it.
      if (!known) await layer.checkpoint(event, context);
    }
    const end = () => {
      if (context.enrollment?.kind === value.uses && context.enrollment?.challengeId === id) delete context.enrollment;
      if (step !== undefined && context.loginStep?.key === step) delete context.loginStep;
    };
    const refusedProof = (error: unknown) => isAppError(error) && error.source === 'backend' && error.code === 'Authentication.InvalidProof';
    let result: UpstreamResult;
    try {
      try {
        result = await call(event, context, value, path, body);
      } catch (error) {
        // A poll that lost to the one that redeemed the code: the same request id gets that sign-in's session.
        if (!login || !refusedProof(error)) throw error;
        result = await call(event, context, value, path, body);
      }
    } catch (error) {
      if (isAppError(error) && error.source === 'backend') {
        if (spentApproval.has(error.code)) end();
        // The access policy or a block refused the login after the approval: its continuation is spent.
        else if (login && (error.code === 'Authentication.AccountBlocked' || error.code === 'Authentication.AccessDenied')) {
          end();
          delete context.pending;
        }
      }
      throw error;
    }
    const answer = answerOf(value, result);
    if (result.status === 202) return new ApprovalWaiting(answer);
    if (result.status !== 200 || !isObject(answer)) invalid();
    end();
    if (login) {
      delete context.flowError;
      delete context.flowErrorReason;
      return session.establishSession(event, context, answer);
    }
    elevation.holdProof(context, { proof: answer.proof, expiresAt: answer.expiresAt, ...(purpose === 'accountChange' ? { purpose } : {}), ...(typeof action === 'string' ? { action } : {}) }, event);
    return undefined;
  }

  async function execute(event: E, context: KitContext<Product>, key: string, value: CeremonyEntry, fields: Record<string, unknown>, digest: string, idempotencyKey?: string, confirmation?: Confirmation): Promise<unknown> {
    if (value.kind === 'sign-out') return void (await session.signOut(event, context));
    if (value.kind === 'refresh') return void (await (session.renew ?? session.refresh)(event, context));
    if (value.kind === 'revoke-all') return void (await elevation.revokeAll(event, context));
    if (value.kind === 'revoke-others') return void (await elevation.revokeOthers(event, context));
    if (value.kind === 'revoke-session') return void (await elevation.revokeSession(event, context, fields.sessionId as string));
    if (value.kind === 'oidc-begin') return oidcStart(event, context, value, fields);
    if (value.confirmVerify) return verifyConfirmation(event, context, value, fields);

    const params = parameters(value.path);
    const path = value.path.replace(/\{([A-Za-z0-9]+)\}/g, (_, name: string) => {
      const segmentValue = fields[name];
      if (typeof segmentValue !== 'string' || !segment.test(segmentValue)) badInput();
      return segmentValue;
    });
    if (value.emailChallenge === 'request') return emailRequest(event, context, value, path);
    if (value.emailChallenge === 'code') return emailCode(event, context, value, path, fields);
    if (value.approval === 'begin') return approvalBegin(event, context, value, path, fields);
    if (value.approval === 'poll') return approvalPoll(event, context, key, value, path, fields, digest);
    let body: Record<string, unknown> = {};
    const tag = headerField(value.fields, 'ifMatch');
    const pageKey = headerField(value.fields, 'idempotencyKey');
    for (const [name, item] of Object.entries(fields)) if (!params.includes(name) && name !== tag && name !== pageKey) body[name] = item;
    if (value.input) body = adapted(value.input, body);
    if (value.continuation) body.continuation = continuationOf(context);
    // Remembering the device is asked of the host only when the person ticked it and this login offered it; anything else
    // leaves the member out, so a host before 0.34 never reads it.
    if (body.rememberFactor !== undefined && (body.rememberFactor !== true || (context.pending as SecondFactorPending | undefined)?.rememberFactorScope === undefined)) delete body.rememberFactor;
    if (value.flowContinuation) body[value.flowContinuation] = await flowContinuationOf(event, context, value);
    if (value.handoff) await spendHandoff(event, context);
    const spendFirst = value.consume && value.requestId !== 'step';
    // The purpose a proof is held with: the one this write names (a reauthentication), or the one its step-up begin named.
    const purpose = fields.purpose === 'accountChange' || (value.uses !== undefined && context.enrollment?.kind === value.uses && context.enrollment.purpose === 'accountChange') ? ('accountChange' as const) : undefined;
    let spent: KitContext<Product>['enrollment'];
    if (value.uses) {
      body.challengeId = await challengeOf(event, context, value.uses, value);
      if (value.usesContinuation) body[value.usesContinuation] = context.enrollment!.continuation;
      spent = context.enrollment;
      if (spendFirst) delete context.enrollment;
    }
    // A native sign-in ends any other one in progress, as the begin of a redirect does, so nothing of an older flow (its
    // cookies, the request id of its last step) reaches this one.
    if (value.nativeProvider !== undefined) {
      dropFlowCookies(context);
      if (context.pending?.kind === 'oidc') forgetFlowCookie(event);
      for (const name of ['pending', 'loginRetry', 'loginStep', 'flowError', 'flowErrorReason', 'oidcOutcome'] as const) delete context[name];
    }
    const jar = new Set(Object.keys(context.cookies));
    const step = await stepOf(context, key, value, digest);
    // A repeat is the same body under the held id; an edited code under it is a new attempt that Tasselli checks.
    const repeat = value.requestId === 'step' && context.loginStep?.key === step && context.loginStep.digest === digest;
    if (value.requestId === 'once') body.requestId = randomToken();
    else if (value.requestId === 'step') body.requestId = stepRequestId(context, step, digest, value.continuation || key === providerCompletion ? context.pending?.cancelNonce : undefined);
    if (value.kind === 'login') {
      delete context.flowError;
      delete context.flowErrorReason;
    }
    // Stored before the send: a held request id or a spent challenge must survive a crash during the call.
    if (value.requestId || spendFirst || value.handoff) await layer.checkpoint(event, context);
    // A login step may sign in: the context's next id gets its store ready during the backend call.
    if (value.kind === 'login') contextLocks.get(layer)?.prepareRotation(context as KitContext<unknown>);

    // A primary login presents the device's remembered factor, unless a refusal that asked for a second factor is fresh: the
    // person is then asked for one, as the host's `useRememberedFactor: false` says.
    const store = options.config(event).store;
    const held = value.rememberedFactor === 'login' || value.rememberedFactor === 'forget' ? await readRememberedFactor(event, store) : undefined;
    const skipRemembered = value.rememberedFactor === 'login' && held?.skipUntil !== undefined;
    if (skipRemembered) body.useRememberedFactor = false;
    let issued: { secret: string; expiresAt: number } | undefined;
    const take = value.kind === 'login' ? (headers: Headers) => void (issued = session.strategy.takeRememberedFactor?.(headers) ?? issued) : undefined;
    const present = held !== undefined && !skipRemembered;

    // The provider of the login in progress; read now, because a refusal can end its flow.
    const provider = value.kind === 'login' && context.pending?.kind === 'oidc' && typeof context.pending.provider === 'string' ? context.pending.provider : undefined;
    let notLinked: Record<string, string> | undefined;
    const onError = (data: unknown) => {
      const error = isObject(data) && isObject(data.error) ? data.error : undefined;
      const registration = error?.registration;
      const expiresAt = error?.registrationExpiresAt;
      notLinked =
        typeof registration === 'string' && handlePattern.test(registration) && typeof expiresAt === 'string' && instantPattern.test(expiresAt)
          ? { registration, registrationExpiresAt: expiresAt }
          : undefined;
    };

    let raw: { data: unknown; status: number } | undefined;
    const extra = { ...(present ? { presentRememberedFactor: true } : {}), ...(take ? { onResponse: take } : {}), ...(tag === undefined ? {} : { ifMatch: fields[tag] as string }) };
    let result: UpstreamResult;
    try {
      result =
        value.confirm && confirmation
          ? await sendConfirmed(event, context, key, fields, digest, { ...confirmation, key: idempotencyKey }, (confirmed, keep) => call(event, context, value, path, body, keep, confirmed.key, { ...confirmed.extra, ...extra }))
          : await call(event, context, value, path, body, value.kind === 'login' ? onError : (data, status) => void (raw = { data, status }), idempotencyKey, extra);
    } catch (error) {
      // A refusal ends the step; a lost answer, a 5xx or a request still in flight keep its request id and challenge.
      const refused = isAppError(error) && error.status >= 400 && error.status < 500 && error.code !== 'Authentication.Conflict';
      // Not when the access policy refused the request before the endpoint, where it could be read.
      if (value.consume && value.access === 'session' && value.kind !== 'login' && refusedBeforeEndpoint(error, raw)) {
        unread.add(error);
        context.enrollment ??= spent;
      } else if (refused && value.consume && context.enrollment?.kind === value.uses) delete context.enrollment;
      // A refused resume spent or rejected the continuation: the flow ends, its cookies with it.
      if (refused && value.kind === 'oidc-resume') endFlow(context);
      if (value.kind === 'login' && isAppError(error)) {
        if (refused && context.loginStep?.key === step) delete context.loginStep;
        // A blocked account, or an access policy that denied the login after the factor was verified, spent the continuation.
        // A 503 AccessPolicyUnavailable spent nothing and keeps the pending factor.
        if (value.continuation && (error.code === 'Authentication.AccountBlocked' || error.code === 'Authentication.AccessDenied')) delete context.pending;
        // A repeat outside Tasselli's replay window (30 seconds by default) finds the continuation spent: the login
        // starts over instead of waiting at a second factor that can no longer complete.
        if (value.continuation && repeat && error.code === 'Authentication.InvalidProof') {
          delete context.pending;
          context.flowError = error.code;
          delete context.flowErrorReason;
        }
        if (key === providerCompletion) refuseReturn(context as KitContext<unknown>, error.code === 'Authentication.AccountNotLinked' ? notLinked?.registrationExpiresAt : undefined);
        if (error.code === 'Authentication.AccountNotLinked' && (notLinked || provider)) {
          throw new AppError(error.code, error.status, { source: 'backend', params: { ...notLinked, ...(provider ? { provider } : {}) } });
        }
      }
      if (value.refusal && isAppError(error) && error.source === 'backend' && uniformStatuses.has(error.status) && !ownMeaning.has(error.code)) {
        throw new AppError(value.refusal, 400, { source: 'backend' });
      }
      throw error;
    }
    const answer = answerOf(value, result);
    if (value.uses && context.enrollment?.kind === value.uses) delete context.enrollment;

    if (value.kind === 'login') {
      const outcome = await session.establishSession(event, context, answer);
      // A grant a second factor issued moves from the host's Set-Cookie into the browser's own cookie; the answer, the
      // receipt and the page never carry it. A login that answered, signed in or asking for a factor, ends the refusal
      // that suppressed the remembered factor.
      if (store && issued && outcome.status === 'signedIn') await holdRememberedFactor(event, store, { secret: issued.secret, expiresAt: issued.expiresAt });
      else if (store && skipRemembered && held) await holdRememberedFactor(event, store, { secret: held.secret, expiresAt: held.expiresAt });
      return outcome;
    }
    if (value.kind === 'oidc-resume') return resumed(event, context, answer, value);
    if (value.kind === 'start') {
      const challenge = value.within === undefined ? answer : isObject(answer) ? answer[value.within] : undefined;
      if (!isObject(challenge) || typeof challenge.challengeId !== 'string' || !challenge.challengeId || challenge.challengeId.length > 512) invalid();
      const expiresAt = Math.min(instantOf(challenge.expiresAt), Date.now() + 15 * 60_000);
      let continuation: string | undefined;
      if (value.holdsContinuation !== undefined) {
        const kept = (answer as Record<string, unknown>)[value.holdsContinuation];
        if (typeof kept !== 'string' || !continuationPattern.test(kept)) invalid();
        continuation = kept;
      }
      const binding = await bindingDigest(event, context);
      const cancelNonce = value.continuation ? context.pending?.cancelNonce : undefined;
      context.enrollment = { kind: value.holds!, challengeId: challenge.challengeId, expiresAt, ...(typeof cancelNonce === 'string' ? { cancelNonce } : {}), ...(continuation === undefined ? {} : { continuation }), ...(binding ? { binding } : {}), ...(purpose ? { purpose } : {}) };
      return projected(value, challenge);
    }
    if (value.proof) {
      if (!isObject(answer)) invalid();
      elevation.holdProof(context, { proof: answer.proof, expiresAt: answer.expiresAt, ...(purpose ? { purpose } : {}) }, event);
      return undefined;
    }
    if (value.nativeProvider !== undefined) {
      // As after a callback: the login waits for its completion with the cookies that will sign the person in.
      const bridge = session.strategy.isBridgeCookie ?? ((name: string) => tasselliBridgeCookies.some((pattern) => pattern.test(name)));
      const cookies = returnedCookies(context, session.strategy, Object.keys(context.cookies).filter((name) => !jar.has(name) && bridge(name)));
      if (cookies.length) {
        context.pending = { kind: 'oidc', provider: value.nativeProvider, purpose: 'login', phase: 'returned', cookies, cancelNonce: randomToken(), expiresAt: Date.now() + returnLifetimeMs };
      }
      return undefined;
    }
    // Only after the backend's success: the cookie of a device the person forgot goes, and this one holds nothing to present.
    if (value.rememberedFactor === 'forget' || value.rememberedFactor === 'forgetAll') dropRememberedFactor(event, store);
    // Only after the backend's success: a failed finish leaves the session as it was.
    if (value.endsSession) session.endSession(event, context, value.endsSession);
    // A 204 carries no body: the browser gets no value, whatever the entry lets through.
    if (result.status === 204) return undefined;
    return projected(value, answer);
  }

  // One state read, before any upstream call of a signed-in operation, when the product checks the snapshot or the
  // entry has restrictions or a policy. A refused or malformed state refuses the operation with the state's own answer;
  // a restricted session or a policy refusal answers 403.
  async function requirePerson(event: E, context: KitContext<Product>, value: CeremonyEntry) {
    const policy = value.restrictions !== undefined || value.allow !== undefined;
    if (value.access !== 'session' || (!session.checksState && !policy)) return;
    const state = await session.readState(event, context);
    if (state.status === 'unavailable') {
      const wait = state.error.retryAt === undefined ? undefined : Math.min(300, Math.max(1, Math.ceil((state.error.retryAt - Date.now()) / 1000)));
      if (state.error.status === 429) throw new AppError(state.error.code, 429, { source: 'backend', retryAfterSeconds: wait, retryAt: state.error.retryAt });
      throw new AppError(state.error.code, state.error.status);
    }
    if (!policy) return;
    if (state.status !== 'authenticated') throw new AppError('Bff.SignInRequired', 401);
    const identity = state.identity as AuthenticationState<unknown>;
    if (value.restrictions !== undefined) {
      const kinds = [identity.session.restriction?.kind, identity.degradedRecovery ? 'recovery' : undefined].filter((kind) => kind !== undefined);
      const restriction = kinds.find((kind) => !value.restrictions!.includes(kind as CeremonyRestriction));
      if (restriction !== undefined) throw new AppError('Bff.SessionRestricted', 403, { params: { restriction } });
    }
    if (value.allow !== undefined) {
      let allowed = false;
      try {
        allowed = value.allow(identity) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) throw new AppError('Bff.OperationRefused', 403);
    }
  }

  function replayedApproval(receipt: Receipt): Receipt | undefined {
    const code = receipt.value as DeviceKeyApproval;
    const expiresInSeconds = secondsLeft(code.expiresAt);
    return expiresInSeconds > 0 ? { ...receipt, value: { ...code, expiresInSeconds } } : undefined;
  }

  // The key a page chose, as the backend sees it: bound to the person and the operation, so a key another person chose, or
  // the same one on another operation, is another write there whatever the backend keys its answers by. It holds no salt of
  // the context: the same key names the same write after a new sign-in, in another tab or on another process.
  async function boundKey(event: E, context: KitContext<Product>, operation: string, chosen: string): Promise<string> {
    const person = context.subject ?? (await session.currentAuth(event, context)).userId;
    return sha256Hex(`idempotency-key:${person}:${operation}:${chosen}`);
  }

  function remember(context: KitContext<Product>, receipt: Receipt) {
    const kept = (context.receipts ?? []).filter((item) => item.expiresAt > Date.now() && item.id !== receipt.id && (receipt.key === undefined || item.key !== receipt.key));
    kept.push(receipt);
    context.receipts = kept.slice(-receiptMax);
  }

  // A product route's confirmable write outside the table (`ConfirmedWrite`), under the request id the browser sent it
  // with. The digest binds the method, the path, the query and the body as sent, so a repeat under the id that changes any
  // of them is a conflict. The receipt keeps only the outcome: a repeat after the answer went out is 409
  // `Bff.OneTimeResponseAlreadyDelivered`, after a lost answer 409 `Bff.OutcomeUnknown`, and the write is never sent again.
  async function confirmedWrite(event: E, context: KitContext<Product>, write: ConfirmedWrite): Promise<UpstreamResult> {
    const id = event.request.headers.get(requestIdHeader);
    if (id === null || !requestIdPattern.test(id)) throw new AppError('Bff.InvalidRequestId', 400);
    const key = `${write.method} ${write.path}${write.query}`;
    const digest = await digestOf(context, `${key}\n${write.body}`);
    const prior = (context.receipts ?? []).find((item) => item.id === id && item.expiresAt > Date.now()) as Receipt | undefined;
    if (prior) {
      if (prior.path !== key || prior.digest !== digest) throw new AppError('Bff.RequestConflict', 409);
      throw prior.outcome === 'unknown' ? new AppError('Bff.OutcomeUnknown', 409) : new AppError('Bff.OneTimeResponseAlreadyDelivered', 409);
    }
    remember(context, { id, path: key, digest, outcome: 'unknown', expiresAt: Date.now() + receiptLifetime });
    const lock = contextLocks.get(layer);
    if (lock) await lock.stage(event, context as KitContext<unknown>);
    else await layer.checkpoint(event, context);
    const fields = JSON.parse(write.body) as Record<string, unknown>;
    let result: UpstreamResult;
    try {
      result = await sendConfirmed(event, context, key, fields, digest, { requestId: id, asked: event.request.headers.get(actionExpectedHeader) === '1', resumed: false }, (confirmed, onError) =>
        session.authenticatedUpstream(event, context, write.path, {
          method: write.method,
          query: write.query,
          rawBody: write.body,
          contentType: 'application/json',
          onError,
          idempotencyKey: confirmed.key,
          requireIdempotent: true,
          ...confirmed.extra,
        }),
      );
    } catch (error) {
      if (isAppError(error) && (error.status < 500 || unread.has(error))) context.receipts = (context.receipts ?? []).filter((item) => item.id !== id);
      throw error;
    }
    remember(context, { id, path: key, digest, outcome: 'once', expiresAt: Date.now() + receiptLifetime });
    return result;
  }

  function operation(key: string): BffHandler<E> {
    const value = table.entries[key];
    if (!value) throw new TypeError(`Ceremony ${key} is not in the table.`);
    const startsCeremony = value.kind === 'start' || value.kind === 'oidc-begin';
    const keyField = headerField(value.fields, 'idempotencyKey');

    return (event) =>
      respond(event, `Ceremony ${key}`, async (context) => {
        const method = event.request.method;
        if (value.kind === 'read') {
          if (method !== 'GET') throw new AppError('Bff.MethodNotAllowed', 405);
          await requirePerson(event, context, value);
          const answer = await execute(event, context, key, value, {}, '');
          return shaped(value.shape, { state: await readState(event, context), ...(answer === undefined ? {} : { value: answer }), replayed: false });
        }
        const accepted: readonly string[] = ceremonyMethods(value);
        if (!accepted.includes(method)) throw new AppError('Bff.MethodNotAllowed', 405);
        session.admitWrite(event, context);
        const type = (event.request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        if (type !== 'application/json') throw new AppError('Bff.JsonRequired', 415);
        const id = event.request.headers.get(requestIdHeader);
        if (id === null || !requestIdPattern.test(id)) throw new AppError('Bff.InvalidRequestId', 400);
        const raw = await readLimited(event.request, bodyLimit);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          badInput();
        }
        if (!isObject(parsed)) badInput();
        let fields: Record<string, unknown>;
        try {
          fields = checkedFields(value.fields, parsed);
        } catch (error) {
          // A token of the wrong shape reads like any other refused one (as the backend would answer it).
          if (error instanceof PatternMismatch && value.refusal) throw new AppError(value.refusal, 400, { source: 'backend' });
          throw error;
        }
        const digest = await digestOf(context, raw);
        const pageKey = keyField === undefined ? undefined : await boundKey(event, context, key, fields[keyField] as string);
        const now = Date.now();
        const live = (context.receipts ?? []).filter((item) => item.expiresAt > now) as Receipt[];
        // A write the page named with its own key is found by the key too: the page repeats it under a new request id after
        // a step-up, a reload or an answer that ended the first id.
        const stored = live.find((item) => item.id === id) ?? (pageKey === undefined ? undefined : live.find((item) => item.key === pageKey));
        // The code of a QR approval replayed after a lost answer has less time left; one that expired is asked for again.
        const prior = value.approval === 'begin' && stored?.outcome === 'done' && stored.path === key && stored.digest === digest ? replayedApproval(stored) : stored;
        // A signed-in completion is refused for its held challenge (another method's, missing, expired or under
        // another binding) before the state is read or a receipt stored: such a refusal reaches nothing upstream. A
        // request id with a receipt still answers from it. An admitted completion still passes the state and policy.
        // Without a session credential the state is read locally, so a policy answers its 401 first, as before.
        const facts = session.strategy.inspect(event, context);
        if (!prior && value.access === 'session' && value.uses !== undefined && (facts.refreshable || facts.accessExpiresAt !== null)) {
          await admitChallenge(event, context, value);
          await challengeOf(event, context, value.uses, value);
        }
        await requirePerson(event, context, value);

        // A login step whose outcome is unknown runs again with the request id it holds: Tasselli answers a repeated
        // step id with the outcome of the first send, so nothing happens twice.
        const repeatStep = prior?.outcome === 'unknown' && prior.path === key && prior.digest === digest && value.requestId === 'step' && context.loginStep?.key === (await stepOf(context, key, value, digest));
        // A certified idempotent write whose outcome is unknown runs again with the key it was first sent with, but
        // only under the binding it was sent from: a stale repeat from another binding never reaches the backend.
        const repeatWrite = prior?.outcome === 'unknown' && prior.path === key && prior.digest === digest && typeof prior.key === 'string' && (pageKey === undefined ? value.retry === 'idempotent' : prior.key === pageKey);
        if (repeatWrite && prior.binding !== (await bindingDigest(event, context))) throw new AppError('Bff.BindingChanged', 409);
        if (prior && !repeatStep && !repeatWrite) {
          if (prior.path !== key || prior.digest !== digest) throw new AppError('Bff.RequestConflict', 409);
          if (prior.outcome === 'unknown') throw new AppError('Bff.OutcomeUnknown', 409);
          if (prior.outcome === 'once') throw new AppError('Bff.OneTimeResponseAlreadyDelivered', 409);
          let state: CeremonyState<State> | null = null;
          if (value.access === 'session') {
            state = await readState(event, context);
            if (state.status !== 'authenticated') throw new AppError('Bff.SignInRequired', 401);
            if (prior.binding !== (await bindingDigest(event, context))) throw new AppError('Bff.BindingChanged', 409);
          } else if (!startsCeremony) state = await readState(event, context);
          return shaped(value.shape, { state: startsCeremony ? null : state, ...(prior.value === undefined ? {} : { value: prior.value }), replayed: true, requestId: id });
        }

        admitFactor(context, value);
        await admitChallenge(event, context, value);
        let idempotencyKey = repeatWrite ? prior.key : pageKey;
        // A sign-out stores nothing before its send: sending it again is harmless, and its only write is the ended
        // context, which another process's write cannot refuse.
        // Nor does a poll of a QR approval: the host makes its repeat safe, and only the poll that ends it leaves a receipt.
        if (!repeatStep && !repeatWrite && value.kind !== 'sign-out' && value.approval !== 'poll') {
          if (value.retry === 'idempotent') idempotencyKey = randomToken();
          // An anonymous write may be the browser's first call: bound before its receipt, or its repeat would read as one
          // from another binding.
          if (idempotencyKey && value.access === 'anonymous') await session.ensureBinding(event, context);
          const sentFrom = idempotencyKey ? await bindingDigest(event, context) : undefined;
          remember(context, {
            id,
            path: key,
            digest,
            outcome: 'unknown',
            expiresAt: now + receiptLifetime,
            ...(idempotencyKey ? { key: idempotencyKey } : {}),
            ...(sentFrom ? { binding: sentFrom } : {}),
          });
          // Stored with the step's own checkpoint when one follows before the send: one write instead of two.
          const lock = contextLocks.get(layer);
          if (lock) await lock.stage(event, context as KitContext<unknown>);
          else await layer.checkpoint(event, context);
        }
        let answer: unknown;
        let resumed: Pick<Receipt, 'id' | 'path' | 'digest' | 'key'> | undefined;
        try {
          // The held write of a resume: its operation, its checked fields and its digest, as the first send had them.
          let target: { key: string; value: CeremonyEntry; fields: Record<string, unknown>; digest: string; confirmation?: Confirmation } = {
            key,
            value,
            fields,
            digest,
            ...(value.confirm ? { confirmation: { requestId: id, asked: event.request.headers.get(actionExpectedHeader) === '1', resumed: false } } : {}),
          };
          if (value.resumes) {
            const held = heldUnder(event, context, fields.originalRequestId as string);
            if (!held || held.operation !== value.resumes) throw new AppError('Bff.ChallengeExpired', 409);
            const write = table.entries[held.operation]!;
            resumed = { id: held.requestId, path: held.operation, digest: held.digest, ...(headerField(write.fields, 'idempotencyKey') === undefined ? {} : { key: held.key }) };
            target = { key: held.operation, value: write, fields: JSON.parse(held.body) as Record<string, unknown>, digest: held.digest, confirmation: { requestId: held.requestId, asked: true, resumed: true } };
          }
          answer = await execute(event, context, target.key, target.value, target.fields, target.digest, idempotencyKey, target.confirmation);
        } catch (error) {
          // A refusal of a repeat (a missing step-up, a challenge, a limit) does not say what the first send did: the receipt
          // stays, and with it the key and the body it is for. An access refusal that ran nothing leaves none, a 503 included.
          if (isAppError(error) && (error.status < 500 || unread.has(error)) && !repeatWrite) context.receipts = (context.receipts ?? []).filter((item) => item.id !== id);
          throw error;
        }
        if (answer instanceof ApprovalWaiting) return reply({ state: null, value: answer.value }, 202);
        // A sign-in or a sign-out rotated the context and its salt: the receipt is keyed under the new one.
        const binding = await bindingDigest(event, context);
        const settled: Pick<Receipt, 'expiresAt' | 'outcome' | 'value' | 'key' | 'binding'> = {
          expiresAt: Date.now() + receiptLifetime,
          ...(value.oneTime ? { outcome: 'once' } : { outcome: 'done', ...(answer === undefined ? {} : { value: answer }) }),
          ...(pageKey === undefined ? {} : { key: pageKey }),
          ...(binding ? { binding } : {}),
        };
        // A resume settles the write it finished too: sent again under its own request id, that write is answered from
        // the receipt instead of being challenged, confirmed and run a second time.
        if (resumed) remember(context, { ...resumed, ...settled });
        remember(context, { id, path: key, digest: await digestOf(context, raw), ...settled });
        // A stateless one-time answer goes out as committed, with no state read after it.
        return shaped(value.shape, { state: startsCeremony || value.stateless ? null : await readState(event, context), ...(answer === undefined ? {} : { value: answer }), replayed: false, requestId: id });
      }, value);
  }

  const getState: BffHandler<E> = (event) =>
    respond(event, 'State read', async (context) => {
      // `?tenantId=` asks for the access policy's refusal of that tenant's entry; no other member of the query is sent.
      const tenants = event.url.searchParams.getAll('tenantId');
      if (tenants.length > 1) throw new AppError('Bff.InvalidInput', 400);
      // `?renew=false`: a page reads on its own, and its read never refreshes the session.
      const renew = event.url.searchParams.getAll('renew');
      if (renew.length > 1 || (renew.length === 1 && renew[0] !== 'false')) throw new AppError('Bff.InvalidInput', 400);
      const own = renew.length === 1;
      const state = await readState(event, context, { ...(tenants.length ? { tenantId: tenants[0] } : {}), ...(own ? { renew: false } : {}) });
      // A state the backend answered but the Kit refused (malformed, version 1, a refused product or snapshot) is a
      // real 502: the redacted unavailable state with the CSRF token, so the person can still sign out, and the error
      // code. No identity, view, shaper or OIDC outcome (a refused snapshot drops the outcome with the identity).
      if (state.status === 'unavailable' && state.error.code === 'Bff.InvalidBackendResponse') {
        const traceId = visibleTraceId((event.locals as TraceLocals).trace);
        return reply({ status: 'unavailable', error: { code: state.error.code, status: 502 }, csrf: state.csrf, code: state.error.code, source: 'bff', ...(traceId ? { traceId } : {}) }, 502);
      }
      // The last OIDC flow's outcome, once, for the page it returned to: another tab that reads on its own leaves it.
      const outcome = own ? undefined : context.oidcOutcome;
      if (outcome) {
        delete context.oidcOutcome;
        if (typeof outcome.expiresAt === 'number' && outcome.expiresAt > Date.now()) {
          const { expiresAt: _expiresAt, cancelNonce: _cancelNonce, ...shown } = outcome;
          state.oidc = shown as unknown as OidcOutcome;
        }
      }
      // An unavailable state keeps the Kit's shape: a product shaper never presents a refused or failed state as something else.
      return options.shapeState && state.status !== 'unavailable' ? shaped(options.shapeState, { state, replayed: false }) : reply(state);
    });

  const cancel: BffHandler<E> = (event) =>
    respond(event, 'Cancel', async (context) => {
      if (event.request.method !== 'POST') throw new AppError('Bff.MethodNotAllowed', 405);
      session.admitWrite(event, context);
      // A body `{ "session": "<id>", "binding": "<state binding>" }` scopes the cancel to the session and the backend
      // binding that began the work: the context is shared by the browser's tabs, so a tab that has not yet noticed a
      // sign-out, another sign-in or a new binding would otherwise end the work held there now (a pending login, a
      // step-up proof, an enrollment). Under any other session, binding or none, nothing is dropped.
      const scope = await cancelScope(event.request);
      if (scope.flow !== undefined) {
        if ((await flowToken(event, context)) !== scope.flow) return reply({ state: null });
        const pending = context.pending!;
        if (context.enrollment?.cancelNonce === pending.cancelNonce) delete context.enrollment;
        if (context.loginStep?.cancelNonce === pending.cancelNonce) delete context.loginStep;
        if (context.oidcOutcome?.cancelNonce === pending.cancelNonce) delete context.oidcOutcome;
        if (pending.kind === 'oidc') {
          endFlow(context);
          forgetFlowCookie(event);
          if (pending.cancelError === true) {
            delete context.flowError;
            delete context.flowErrorReason;
          }
        } else delete context.pending;
        await layer.checkpoint(event, context);
        return reply({ state: { status: 'anonymous', csrf: await layer.csrfToken(event, context) } });
      }
      if (scope.session !== undefined) {
        const state = await readState(event, context);
        if (state.status !== 'authenticated' || state.identity.session.id !== scope.session || state.binding === undefined || state.binding !== scope.binding) return reply({ state });
      } else if (!hasSession(event, context)) {
        // The sign-in under way stays: only a cancel that names it ends it, and the page must not believe otherwise.
        if ((await flowToken(event, context)) !== undefined) throw new AppError('Bff.FlowRequired', 409);
        return reply({ state: await readState(event, context) });
      }
      dropFlowCookies(context);
      if (context.pending?.kind === 'oidc') forgetFlowCookie(event);
      for (const name of ['pending', 'enrollment', 'stepUp', 'loginRetry', 'loginStep', 'flowError', 'flowErrorReason'] as const) delete context[name];
      await layer.checkpoint(event, context);
      return reply({ state: await readState(event, context) });
    });

  const redirect = (location: string) => new Response(null, { status: 303, headers: { location, 'cache-control': 'private, no-store' } });
  // The flow's own return page, kept at its begin: a local path set by the product's table, or the page a provider
  // reauthentication's browser asked for, checked at the begin and checked again here.
  const flowReturn = (pending: KitContext<Product>['pending']) => {
    const wanted = pending?.kind === 'oidc' ? pending.returnPath : undefined;
    if (typeof wanted !== 'string') return returnPath;
    if (Object.values(table.entries).some((value) => value.returnPath === wanted)) return wanted;
    return pending!.handoff === true && isReturnPath(wanted) ? wanted : returnPath;
  };

  const navigate: BffHandler<E> = async (event) => {
    try {
      return await lockedContext(event, async (context) => {
        const pending = context.pending;
        if (pending?.kind !== 'oidc' || typeof pending.navigation !== 'string' || typeof pending.provider !== 'string' || !options.providers) return redirect(flowReturn(pending));
        const navigation = pending.navigation;
        delete pending.navigation;
        try {
          return redirect(options.providers.redirect(pending.provider, navigation));
        } catch {
          return redirect(flowReturn(pending));
        }
      });
    } catch (error) {
      logUnexpected(event, 'OIDC navigation', error);
      return redirect(returnPath);
    }
  };

  const fixedCallbackProviders = () => {
    const shared = table.sharedCallbackPath;
    if (shared === undefined) throw new TypeError('No oidc-begin ceremony returns to a fixed OIDC callback.');
    return oidcProviders.filter((id) => table.callbackPath(id) === shared);
  };

  function oidcCallback(provider?: string): BffHandler<E> {
    if (provider === undefined) return callbackHandler(fixedCallbackProviders());
    if (!oidcProviders.includes(provider)) throw new TypeError(`No oidc-begin ceremony starts provider ${provider}.`);
    if (table.callbackPath(provider) === table.sharedCallbackPath) throw new TypeError(`Provider ${provider} returns to the fixed OIDC callback; mount oidcCallback() there.`);
    return callbackHandler([provider], { provider });
  }

  const oidcOwnCallback = (): BffHandler<E> => callbackHandler(fixedCallbackProviders(), { own: true });

  function callbackHandler(served: readonly string[], { provider, own = false }: { provider?: string; own?: boolean } = {}): BffHandler<E> {
    const originsOf = (id: string) => {
      const found = options.providers?.get(id);
      return found ? providerOrigins(found) : [];
    };
    const servedOrigins = new Set(served.flatMap(originsOf));
    const handle = async (event: E, context: KitContext<Product>, arrived: string | undefined) => {
      // Only a flow still at its provider takes a callback. A bridge flow that already came back (phase `returned`
      // or `registration`) has spent its correlation: a callback now is forged or replayed, reaches no backend and
      // changes neither its outcome nor flowError.
      const waiting = context.pending?.kind === 'oidc' && context.pending.phase !== undefined && context.pending.phase !== 'provider';
      const atProvider = context.pending?.kind === 'oidc' && served.includes(context.pending.provider as string) && !waiting;
      // The page of the flow this callback belongs to; any other callback lands on the configured one.
      const back = atProvider ? flowReturn(context.pending) : returnPath;
      const purpose = atProvider ? (context.pending!.purpose as OidcPurpose | undefined) : undefined;
      const flowProvider = atProvider ? (context.pending!.provider as string) : provider;
      const settle = (outcome: OidcOutcome['outcome'], code?: string) => {
        const cancelNonce = context.pending?.cancelNonce;
        context.oidcOutcome = { provider: flowProvider!, ...(typeof cancelNonce === 'string' ? { cancelNonce } : {}), ...(purpose ? { purpose } : {}), outcome, ...(code ? { code } : {}), expiresAt: Date.now() + 5 * 60_000 };
      };
      try {
        const pending = context.pending;
        if (!atProvider || pending?.kind !== 'oidc') throw new AppError('Bff.FlowExpired', 409);
        const path = arrived ?? table.callbackPath(flowProvider!);
        const method = event.request.method;
        // A form_post comes from the flow's own provider: another origin SvelteKit trusts is refused here.
        if (method === 'POST' && !originsOf(flowProvider!).includes(event.request.headers.get('origin') ?? '')) throw new AppError('Bff.CsrfRejected', 403);
        let request: UpstreamOptions;
        if (method === 'GET') {
          const query = event.url.search;
          if (query.length > 16_385) badInput();
          request = query ? { query } : {};
        } else if (method === 'POST') {
          const type = (event.request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          if (type !== 'application/x-www-form-urlencoded') badInput();
          request = { method: 'POST', rawBody: await readLimited(event.request, callbackLimit), contentType: 'application/x-www-form-urlencoded' };
        } else throw new AppError('Bff.MethodNotAllowed', 405);
        // Straight through the transport, never through the session's rebind-and-retry: the provider's code is
        // sent at most once.
        const strategy = session.strategy;
        const jar = new Set(Object.keys(context.cookies));
        const forwarded: UpstreamOptions & ObservedOperation = {
          ...request,
          // A link, a reauthentication or a test through the provider is no sign-in.
          ...(purpose === undefined || purpose === 'login' ? { [observedOperation]: 'sign_in' as const } : {}),
          headers: strategy.requestHeaders(event, context, path),
          onResponse: (answer) => {
            if (strategy.acceptResponse(event, context, answer, path).bindingChanged) {
              session.csrf.forget(context);
              delete context.stepUp;
              delete context.emailConfirmation;
            }
          },
        };
        const result = await session.transport.upstream(event, path, forwarded);
        const origin = options.config(event).publicOrigin;
        const location = result.location;
        let local = false;
        if (result.status >= 300 && typeof location === 'string' && !location.includes('\\')) {
          try {
            const url = new URL(location, origin);
            local = url.origin === origin && (location.startsWith(`${origin}/`) || (location.startsWith('/') && !location.startsWith('//')));
          } catch {
            local = false;
          }
        }
        if (!local) throw new AppError('Bff.OidcCallbackRejected', 502);
        dropFlowCookies(context);
        forgetFlowCookie(event);
        delete context.flowError;
        delete context.flowErrorReason;
        delete pending.callbackNonce;
        const bridge = strategy.isBridgeCookie ?? ((name: string) => tasselliBridgeCookies.some((pattern) => pattern.test(name)));
        const brought = Object.keys(context.cookies).filter((name) => !jar.has(name) && bridge(name));
        if (typeof pending.continuation === 'string') {
          // A bridge flow waits for its resume: the begin's correlation cookies are spent, the bridge cookies this
          // callback set go with the flow, and the continuation stays server-side under its binding.
          pending.cookies = brought;
          pending.phase = 'returned';
          delete pending.navigation;
          pending.expiresAt = Date.now() + continuationLifetime;
          settle('completed');
          context.oidcOutcome!.next = 'resume';
        } else if (pending.handoff === true) {
          // A provider reauthentication came back: Tasselli holds the handoff in its reauthentication cookie, and the
          // flow stays only for the proof write that redeems it, under the binding it began under.
          pending.cookies = [];
          pending.phase = 'returned';
          delete pending.navigation;
          pending.expiresAt = Date.now() + handoffLifetimeMs;
          settle('completed');
        } else {
          // A login waits for its completion with the cookies that will sign the person in, so whatever ends the flow (a
          // cancel, a new begin, another sign-in, its time) takes them too. A link is done already, and the result of a
          // test stays in the jar for the page that reads it.
          const cookies = purpose === undefined || purpose === 'login' ? returnedCookies(context, strategy, brought) : [];
          if (cookies.length) {
            pending.cookies = cookies;
            pending.phase = 'returned';
            delete pending.navigation;
            pending.expiresAt = Date.now() + returnLifetimeMs;
          } else delete context.pending;
          settle('completed');
        }
      } catch (error) {
        // The flow stays pending until it expires: a request anyone can send (a cross-site GET) must not end it.
        logUnexpected(event, 'OIDC callback', error);
        const code = isAppError(error) ? error.code : 'Bff.OidcCallbackRejected';
        // Without its flow nothing was sent and nothing ended: no outcome, so a forged callback cannot show one.
        if (purpose !== undefined) settle('rejected', code);
        // The login page reads flowError; a link, a reauthentication or a test reports through its own outcome only.
        if (!waiting && (purpose === undefined || purpose === 'login')) {
          context.flowError = code;
          if (isAppError(error) && code === 'Authentication.MfaSetupRequired' && error.params?.reason === 'factorElsewhere') context.flowErrorReason = 'factorElsewhere';
          else delete context.flowErrorReason;
          if (context.pending?.kind === 'oidc') context.pending.cancelError = atProvider;
        }
      }
      return redirect(back);
    };
    return async (event) => {
      try {
        let arrived: string | undefined;
        if (own) {
          // The raw path of the request, never the decoded route parameter: the host compares it character by character.
          // All of it below the base path, so a route mounted elsewhere never forwards an address nothing arrived on.
          const { pathname } = new URL(event.request.url);
          arrived = pathname.slice(Math.max(0, pathname.lastIndexOf(ownCallbackPath)));
          if (!ownCallback.test(arrived)) return redirect(returnPath);
        }
        // A form_post (any POST) comes from an origin of a provider this handler serves: SvelteKit's trustedOrigins
        // admit every registered provider on every route. Any other origin, `null` or none reaches no backend and
        // opens no context.
        if (event.request.method === 'POST' && !servedOrigins.has(event.request.headers.get('origin') ?? '')) return redirect(returnPath);
        const store = options.config(event).store;
        const presented = store ? event.cookies.get(store.contextCookie) : undefined;
        // A provider's form_post is a cross-site POST: the Lax context cookie stays behind and the sealed flow cookie
        // names the context. Only a stored context whose flow, still at its provider, holds the cookie's nonce opens;
        // any other request (a stale, foreign or forged cookie, none at all) reaches no backend and creates or changes
        // nothing.
        if (presented === undefined) {
          const name = flowCookie(event);
          const raw = event.request.method === 'POST' && name ? (event.cookies.get(name) ?? '') : '';
          const access = flowAccess.get(layer);
          const sealed = store && flowCookiePattern.test(raw) ? ((await unsealFlow(store.key, raw, store.previousKey)) as { id?: unknown; nonce?: unknown; expiresAt?: unknown } | undefined) : undefined;
          const { id, nonce, expiresAt } = sealed ?? {};
          if (!access || typeof id !== 'string' || !browserIdPattern.test(id) || typeof nonce !== 'string' || typeof expiresAt !== 'number' || expiresAt <= Date.now()) return redirect(returnPath);
          const admit = (context: KitContext<unknown>) => {
            const pending = context.pending;
            return pending?.kind === 'oidc' && typeof pending.callbackNonce === 'string' && pending.expiresAt > Date.now() && constantTimeEqual(pending.callbackNonce, nonce);
          };
          return await access.open(event, id, admit, (context) => handle(event, context as KitContext<Product>, arrived));
        }
        return await lockedContext(event, (context) => handle(event, context, arrived));
      } catch (error) {
        logUnexpected(event, 'OIDC callback', error);
        return redirect(returnPath);
      }
    };
  }

  const ceremonies: Ceremonies<E> = { table, operation, getState, navigate, oidcCallback, oidcOwnCallback, cancel };
  const confirmed: ConfirmedWrites<E> = {
    verifies: Object.values(table.entries).some((value) => value.confirmVerify),
    withContext: <T>(event: E, action: (context: KitContext<unknown>) => Promise<T>) => lockedContext(event, action as (context: KitContext<Product>) => Promise<T>),
    send: (event, context, write) => confirmedWrite(event, context as KitContext<Product>, write),
  };
  confirmedWrites.set(ceremonies, confirmed);
  return ceremonies;
}
