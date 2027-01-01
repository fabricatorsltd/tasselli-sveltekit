import type { BffEvent } from './event.ts';
import type { KitContext } from './context.ts';
import { isAccessRefusal } from './internal/access-refusal.ts';
import { AppError, isAppError } from './internal/app-error.ts';
import { markCopy, refuseOtherCopy } from './internal/copy.ts';
import { elevationWindows, lapseResends, windowOpen, type OpenWindow } from './internal/elevation-window.ts';
import { strongEntityTag } from './internal/header-values.ts';
import { checkElevationReplay, onAmbiguousElevation, retryLapsedElevation, retryUndispatchedElevation, singleElevationWrite, type ElevationRecovery, type ElevationReplayGuard, type ElevationRetry } from './internal/send.ts';
import type { UploadBytes } from './internal/upload.ts';
import { sessionRevokePath, type Session, type SessionRequestOptions } from './session.ts';
import type { HttpMethod, UpstreamResult } from './transport.ts';

// Step-up for sensitive writes. A held proof (from a TOTP, passkey or password step-up) either opens the session's
// elevation window (`elevation()`, Tasselli 0.24 and later) or travels in the step-up header of one request
// (`proofHeader()`, and the fallback of `elevation()`). The proof is marked used and checkpointed before sending.
// A trusted zero-handoff result can allow a second dispatch attempt. An opt-in lets a held proof try /elevate once
// more after an ambiguous answer and an authenticated state read with no live window, or after a verified renewal.
// The header fallback still applies when Tasselli refuses the first exchange before reading the proof (ElevationUnavailable, 429).

export interface StepUpStrategy {
  /** The header that carries a proof on one request; null when the backend takes none. */
  readonly header: string | null;
  /** Whether a proof first opens an elevation window through the session's elevate path. */
  readonly opensWindow: boolean;
}

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const proofPattern = /^[\x21-\x7e]{1,128}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The context fields step-up owns: the held proof, the elevation window and proof freshness. */
export const elevationContextFields = Object.freeze(['stepUp', 'elevatedUntil', 'freshProof'] as const);

/** Tasselli's step-up header (0.29 and later). */
export const tasselliStepUpHeader = 'X-Tasselli-Step-Up';

function checkedHeader(header: string | null): string | null {
  if (header !== null && !headerName.test(header)) throw new TypeError(`"${header}" is not a valid header name.`);
  return header;
}

/**
 * The Tasselli elevation window: a proof opens it through `/auth/session/browser/elevate` and the write goes
 * without a proof. `fresh` writes, a refused window, `ElevationUnavailable` and 429 send the proof in `header`
 * instead; with `header: null` those cases fail closed with 503 `Bff.InvalidConfiguration` and send nothing.
 */
export function elevation(options: { header?: string | null } = {}): StepUpStrategy {
  return Object.freeze({ header: checkedHeader(options.header === undefined ? tasselliStepUpHeader : options.header), opensWindow: true });
}

/** Sends a held proof in `header` on every step-up write; no elevation window. */
export function proofHeader(options: { header?: string } = {}): StepUpStrategy {
  const header = options.header ?? tasselliStepUpHeader;
  if (typeof header !== 'string') throw new TypeError('proofHeader needs a header name.');
  return Object.freeze({ header: checkedHeader(header), opensWindow: false });
}

export interface ElevationOptions<Product, E extends BffEvent = BffEvent> {
  session: Session<Product, any, E>;
  /** Defaults to `elevation()`. */
  strategy?: StepUpStrategy;
  /** Validates a `returnView` and returns the value to keep as the return target, or undefined to keep none. */
  returnTarget?: (view: string) => string | undefined;
  /** Upper bound of a held proof's life. Defaults to 60 seconds; Tasselli proofs live one minute. */
  proofLifetimeMs?: number;
  /** Opt in to one held-proof /elevate resend after ambiguity or a verified renewal. Requires Tasselli 0.29 semantics. */
  replayElevation?: 'same-proof';
}

export interface StepUpWriteOptions {
  method?: Exclude<HttpMethod, 'GET'>;
  /**
   * The write's query string, with its leading `?` (as `UpstreamOptions.query`): sent on the write, and on its repeat
   * after a lapsed session, never on the elevation exchange. The product's route matcher must accept it in `query`, or the
   * write answers 404 `Bff.RouteRejected`; a query that is not a string starting with `?`, or that holds `#` or a space,
   * answers that before the held proof is touched.
   */
  query?: string;
  /** Where the person returns after verifying again, checked by `returnTarget`. */
  returnView?: string;
  /** The route never accepts an elevation window: a proof goes in the header. */
  fresh?: boolean;
  idempotencyKey?: string;
  /** The key must travel (as `UpstreamOptions.requireIdempotent`): on a route that is not marked idempotent the write is not sent. */
  requireIdempotent?: boolean;
  /**
   * The write's precondition (as `UpstreamOptions.ifMatch`): sent as `If-Match` on the write, and on its repeat after a
   * lapsed session, never on the elevation exchange. A malformed tag answers 400 `Bff.InvalidInput` before the held proof
   * is touched. A 412 passes as it is, and a proof that went out with the write stays spent: the host reads the proof
   * before the write runs.
   */
  ifMatch?: string;
  /**
   * The backend's definitive refusal of the proof this write sent in the step-up header (a validated 400
   * `Authentication.InvalidProof`) passes as it is instead of 409 `Bff.StepUpRequired`. The proof is dropped and the
   * return target kept as for any refusal, and nothing is sent again. Covers only a proof sent on this request: a
   * refused elevate, a write without a held proof and every other refusal still answer 409 `Bff.StepUpRequired`.
   */
  keepInvalidProof?: boolean;
  /** Keeps a definitive backend 400 InvalidProof from the elevation exchange, after dropping the proof and local window. */
  keepInvalidElevationProof?: boolean;
  /**
   * Backend refusal codes the route answers before it reads the proof (the verification of an action confirmation
   * checks the challenge, the cooldown and the phrase first): such a refusal leaves the held proof unspent for the next
   * attempt, as an access refusal does.
   */
  unspentOn?: ReadonlySet<string>;
  /** Called with the parsed body of the write's failure answer, before the error is thrown (see `UpstreamOptions.onError`). */
  onError?: (data: unknown, status: number) => void;
  /** Presents the device's remembered factor with the write (see `SessionRequestOptions.presentRememberedFactor`). */
  presentRememberedFactor?: boolean;
  /** Called with the write's answer headers and status (see `SessionRequestOptions.onResponse`). */
  onResponse?: SessionRequestOptions['onResponse'];
  /**
   * The write is an account change of Tasselli 0.36 (RFC 0010): a password change, a factor enrollment's begin, a factor
   * removal or new recovery codes. It sends a held account change proof as well as any other, while every other write
   * leaves an account change proof unsent and unspent. A 401 `Authentication.AccountChangeProofRequired` answers 409
   * `Bff.StepUpRequired` with `params.purpose: 'accountChange'` and the `level` and `methods` the backend named.
   */
  accountChange?: boolean;
  /**
   * The challenge id of the action confirmation this write verifies. A held proof made for an action (a QR approval of
   * Tasselli 0.39) goes only with the verification of that action; every other write leaves it unsent and unspent.
   */
  action?: string;
  /**
   * A file in place of the input, with its `contentType`: both come from `UploadedBody` of `/files`. It goes with an open
   * elevation window or not at all: without one the answer is 409 `Bff.StepUpRequired` with nothing sent, and a held proof is
   * neither sent nor spent. `withUpload(..., { stepUp: true })` opens the window before the file travels. A backend that
   * asks for a proof although the window is open answers 503 `Bff.InvalidConfiguration`. Not with `fresh`, `accountChange` or
   * `action`, which send a proof.
   */
  rawBody?: UploadBytes;
  /** The type of `rawBody`, as it came. */
  contentType?: string;
}

export interface Elevation<Product, E extends BffEvent = BffEvent> {
  readonly strategy: StepUpStrategy;
  /**
   * Keeps a proof from a step-up answer for the next step-up write, for at most the proof lifetime, with the binding
   * it was issued under. Pass the `event` when the session strategy's `binding` reads it.
   */
  holdProof(context: KitContext<Product>, proof: { proof: unknown; expiresAt?: unknown; purpose?: 'accountChange'; action?: string }, event?: E): void;
  /**
   * Opens the elevation window with `proof` and records its end. The proof is sent once: a lapsed session or a CSRF
   * recovery answers 409 `Bff.StepUpRequired`, and a lost answer is settled by reading the state, never by a resend.
   */
  elevate(event: E, context: KitContext<Product>, proof: string): Promise<void>;
  /**
   * A write that may need a recent verification. A refusal (StepUpRequired, ReauthenticationRequired, InvalidProof)
   * answers 409 `Bff.StepUpRequired` (with the first two as `params.reason`) and keeps the return target for 30 minutes; MfaLoginRequired passes through.
   */
  stepUpWrite<T = unknown>(event: E, context: KitContext<Product>, path: string, input: unknown, options?: StepUpWriteOptions): Promise<UpstreamResult<T>>;
  /**
   * Ends every session of the person with a held proof in the step-up header (revocation never accepts an elevation
   * window), then forgets this one as `session.endSession(..., 'revokeAll')` does.
   */
  revokeAll(event: E, context: KitContext<Product>, options?: Pick<StepUpWriteOptions, 'returnView'>): Promise<void>;
  /** Ends every other session of the person with a held proof in the step-up header. */
  revokeOthers(event: E, context: KitContext<Product>, options?: Pick<StepUpWriteOptions, 'returnView'>): Promise<void>;
  /**
   * Ends one session of the person by its id. The current session signs out as `session.signOut` does (no step-up,
   * `signedOut: true`); any other is revoked with a held proof in the step-up header, as `revokeOthers` is. An id that is
   * not a lowercase Guid answers 400 `Bff.InvalidInput` before anything is read or sent.
   */
  revokeSession(event: E, context: KitContext<Product>, sessionId: string, options?: Pick<StepUpWriteOptions, 'returnView'>): Promise<{ signedOut: boolean }>;
}

const refusals = new Set(['Authentication.StepUpRequired', 'Authentication.ReauthenticationRequired', 'Authentication.InvalidProof', 'Bff.StepUpRequired']);

// Tasselli 0.34's access policy refuses before it redeems a proof or runs the write: a Deny (403) and an unreadable
// policy (503) leave the proof unspent, so the held proof stays good for the person's next attempt.
const accessRefusal = (error: unknown): error is AppError =>
  isAppError(error) && error.source === 'backend' && isAccessRefusal(error.status, error.code);

export function createElevation<Product, E extends BffEvent = BffEvent>(options: ElevationOptions<Product, E>): Elevation<Product, E> {
  const { session } = options;
  refuseOtherCopy('createElevation', 'session', session);
  const strategy = options.strategy ?? elevation();
  const lifetime = options.proofLifetimeMs ?? 60_000;
  if (!Number.isFinite(lifetime) || lifetime <= 0) throw new TypeError('proofLifetimeMs must be a positive number.');
  const checkpoint = (event: E, context: KitContext<Product>) => session.layer.checkpoint(event, context);

  const bindingOf = (event: E | undefined, context: KitContext<Product>) => session.strategy.binding?.(event as E, context) ?? null;

  function holdProof(context: KitContext<Product>, held: { proof: unknown; expiresAt?: unknown; purpose?: 'accountChange'; action?: string }, event?: E) {
    if (typeof held.proof !== 'string' || !proofPattern.test(held.proof)) throw new AppError('Bff.InvalidBackendResponse', 502);
    let expiresAt = Date.now() + lifetime;
    if (held.expiresAt !== undefined) {
      const server = typeof held.expiresAt === 'string' && instantPattern.test(held.expiresAt) ? Date.parse(held.expiresAt) : NaN;
      if (!Number.isFinite(server)) throw new AppError('Bff.InvalidBackendResponse', 502);
      expiresAt = Math.min(expiresAt, server);
    }
    context.stepUp = { token: held.proof, expiresAt, binding: bindingOf(event, context), ...(held.purpose === 'accountChange' ? { purpose: 'accountChange' as const } : {}), ...(held.action === undefined ? {} : { action: held.action }) };
  }

  async function exchange(
    event: E,
    context: KitContext<Product>,
    proof: string,
    binding: string | null | undefined,
    isHeld?: () => boolean,
  ) {
    type Answer = { session?: { elevatedUntil?: unknown } };
    let result: UpstreamResult<Answer>;
    const path = session.strategy.paths.elevate;
    const optIn = options.replayElevation === 'same-proof' && isHeld;
    const required = new AppError('Bff.StepUpRequired', 409);
    let subject = context.subject;
    const check = () => {
      if (!isHeld?.() || bindingOf(event, context) !== binding || context.subject !== subject) throw required;
    };
    let lapseResent = false;
    let originalAmbiguous = false;
    let replayAmbiguous = false;
    let replayIs2xx = false;
    const recordReplayResponse: NonNullable<SessionRequestOptions['onResponse']> = (_headers, status) => {
      replayIs2xx = status >= 200 && status < 300;
    };
    const request: SessionRequestOptions & ElevationRetry & ElevationReplayGuard & ElevationRecovery = {
      method: 'POST',
      body: { proof },
      [retryUndispatchedElevation]: isHeld,
      proof: { value: proof, ...(binding === undefined ? {} : { binding }) },
      ...(optIn && {
        [onAmbiguousElevation]: () => { if (lapseResent) replayAmbiguous = true; else originalAmbiguous = true; },
        [retryLapsedElevation]: () => { check(); lapseResent = true; },
        [checkElevationReplay]: () => { if (lapseResent) check(); },
        onResponse: (headers: Headers, status: number) => { if (lapseResent) recordReplayResponse(headers, status); },
      }),
    };
    async function settleReplay(error: unknown) {
      if (error === required || !isAppError(error) ||
        (replayIs2xx && error.code === 'Bff.InvalidBackendResponse')) throw error;
      // A refusal cannot tell us whether the first exchange spent the proof.
      const after = await session.readState(event, context);
      if (after.status !== 'authenticated' || context.subject !== subject || bindingOf(event, context) !== binding) throw required;
      if ((context.elevatedUntil ?? 0) > Date.now()) return lapseResent;
      if (originalAmbiguous && replayAmbiguous) {
        check();
        throw new AppError('Bff.BackendUnavailable', 503);
      }
      throw required;
    }
    try {
      result = await session.authenticatedUpstream<Answer>(event, context, path, request);
    } catch (error) {
      if (lapseResent) return settleReplay(error);
      // The access policy answered before it read the proof: nothing is spent and no window opened, so nothing to settle.
      if (accessRefusal(error)) throw error;
      // Only an answer that never arrived or a backend 5xx: the proof may be spent and the window open.
      if (!(isAppError(error) && (error.code === 'Bff.BackendUnavailable' || (error.source === 'backend' && error.status >= 500)))) throw error;
      const state = await session.readState(event, context);
      if (state.status === 'unavailable') throw error;
      if (optIn && ((subject !== undefined && context.subject !== subject) || bindingOf(event, context) !== binding)) throw required;
      if (state.status === 'authenticated' && (context.elevatedUntil ?? 0) > Date.now()) return;
      if (state.status !== 'authenticated' || !optIn) throw required;
      subject = context.subject;
      check();
      // The second exchange prepares fresh credentials. It has no dispatch retry or path back to this catch.
      const replay: SessionRequestOptions & ElevationReplayGuard & ElevationRecovery = {
        method: request.method,
        body: request.body,
        proof: request.proof,
        onResponse: recordReplayResponse,
        [checkElevationReplay]: check,
        [onAmbiguousElevation]: () => { replayAmbiguous = true; },
      };
      try {
        result = await session.authenticatedUpstream<Answer>(event, context, path, replay);
      } catch (replayError) {
        return settleReplay(replayError);
      }
      if (context.subject !== subject || bindingOf(event, context) !== binding) throw required;
    }
    const raw = result.data?.session?.elevatedUntil;
    const until = typeof raw === 'string' && instantPattern.test(raw) ? Date.parse(raw) : NaN;
    if (!Number.isFinite(until)) throw new AppError('Bff.InvalidBackendResponse', 502);
    if (lapseResent && (context.subject !== subject || bindingOf(event, context) !== binding)) throw required;
    context.elevatedUntil = until;
    return lapseResent;
  }

  const elevate = async (event: E, context: KitContext<Product>, proof: string) => { await exchange(event, context, proof, undefined); };

  async function stepUpWrite<T>(event: E, context: KitContext<Product>, path: string, input: unknown, write: StepUpWriteOptions = {}): Promise<UpstreamResult<T>> {
    if (write.rawBody !== undefined || write.contentType !== undefined) {
      if (input !== undefined) throw new TypeError('A step-up write takes an input or a rawBody, not both.');
      if (typeof write.rawBody?.blob !== 'function' || typeof write.contentType !== 'string') throw new TypeError('The rawBody of a step-up write is a file, and goes with its contentType.');
      if (write.fresh || write.accountChange || write.action !== undefined) throw new TypeError('A proof never goes with a file: rawBody excludes fresh, accountChange and action.');
      if (!strategy.opensWindow) throw new AppError('Bff.InvalidConfiguration', 503);
    }
    return (await attempt<T>(event, context, write, { path, input }))!;
  }

  // A step-up write. Without a `target` it stops where the write would go, with the window open.
  async function attempt<T>(event: E, context: KitContext<Product>, write: StepUpWriteOptions, target?: { path: string; input: unknown }): Promise<UpstreamResult<T> | undefined> {
    // The transport refuses such a query before any send; refused here, it leaves the held proof unspent.
    if (write.query !== undefined && write.query !== '' && (typeof write.query !== 'string' || !write.query.startsWith('?') || /[#\s]/.test(write.query))) throw new AppError('Bff.RouteRejected', 404);
    if (write.ifMatch !== undefined && (typeof write.ifMatch !== 'string' || !strongEntityTag.test(write.ifMatch))) throw new AppError('Bff.InvalidInput', 400);
    const fresh = write.fresh === true;
    const file = write.rawBody !== undefined;
    const now = Date.now();
    // An account change proof serves an account change only: any other write goes as if none were held, and leaves it.
    const live = !file && context.stepUp && !context.stepUp.used && context.stepUp.expiresAt > now && (write.accountChange === true || context.stepUp.purpose !== 'accountChange') && (context.stepUp.action === undefined || context.stepUp.action === write.action) ? context.stepUp : undefined;
    if (live) {
      live.used = true;
      await checkpoint(event, context);
    }
    let proof: string | undefined;
    let elevated = false;
    let lapseResent: boolean | undefined;
    let refusedElevationProof = false;
    try {
      if ((file || !target) && !live && !windowOpen(context)) throw new AppError('Bff.StepUpRequired', 409);
      // An account change proof never opens a window: Tasselli refuses it on /elevate.
      if (live && target && (fresh || !strategy.opensWindow || (context.freshProof ?? 0) > now || live.purpose === 'accountChange')) proof = live.token;
      else if (live) {
        try {
          const { token, expiresAt, binding } = live;
          lapseResent = await exchange(event, context, token, binding ?? null, () =>
            context.stepUp === live && live.used === true && live.token === token &&
            live.binding === binding && live.expiresAt === expiresAt && expiresAt > Date.now(),
          );
          delete context.stepUp;
          elevated = true;
        } catch (error) {
          // Tasselli refuses these before it reads the proof (no elevation lifetime, or the rate limit), so the proof is
          // still unspent and goes in the header instead.
          if (isAppError(error) && (error.code === 'Authentication.ElevationUnavailable' || error.status === 429)) {
            if (!target) {
              // No header can take it for a file, which goes with the window that is open, if one is.
              if (!windowOpen(context)) throw error.status === 429 ? error : new AppError('Bff.InvalidConfiguration', 503);
              live.used = false;
              await checkpoint(event, context);
              return undefined;
            }
            proof = live.token;
          } else {
            refusedElevationProof = write.keepInvalidElevationProof === true && isAppError(error) &&
              error.source === 'backend' && error.status === 400 && error.code === 'Authentication.InvalidProof';
            if (isAppError(error) && error.code === 'Authentication.SessionRestricted') {
              if (context.stepUp?.token === live.token) context.stepUp.used = false;
            } else if (isAppError(error) && error.status === 400 && error.code !== 'Authentication.InvalidProof') {
              delete context.stepUp;
            }
            await checkpoint(event, context);
            throw error;
          }
        }
      }
      if (!target) {
        // Ended on this clock already: a 409 would spend a proof each time, for the same answer.
        if (!windowOpen(context)) throw new AppError('Bff.InvalidConfiguration', 503);
        if (lapseResent) lapseResends.add(event.request);
        return undefined;
      }
      if (proof !== undefined && strategy.header === null) throw new AppError('Bff.InvalidConfiguration', 503);
      const request: SessionRequestOptions & ElevationRecovery = {
        method: write.method ?? 'POST',
        ...(write.query ? { query: write.query } : {}),
        ...(file ? { rawBody: write.rawBody, contentType: write.contentType } : { body: target.input }),
        idempotencyKey: write.idempotencyKey,
        ...(write.requireIdempotent ? { requireIdempotent: true } : {}),
        ...(write.ifMatch === undefined ? {} : { ifMatch: write.ifMatch }),
        ...(write.onError ? { onError: write.onError } : {}),
        ...(write.presentRememberedFactor ? { presentRememberedFactor: true } : {}),
        ...(write.onResponse ? { onResponse: write.onResponse } : {}),
        ...(proof !== undefined && strategy.header ? { proof: { value: proof, header: strategy.header, binding: live?.binding ?? null } } : {}),
        ...((lapseResent || (file && lapseResends.has(event.request))) && { [singleElevationWrite]: true }),
      };
      const response = await session.authenticatedUpstream<T>(event, context, target.path, request);
      if (context.authReturn !== undefined || (proof !== undefined && context.freshProof !== undefined)) {
        delete context.authReturn;
        delete context.authReturnExpiresAt;
        if (proof !== undefined) delete context.freshProof;
        await checkpoint(event, context);
      }
      return response;
    } catch (error) {
      // The transport refused the write before any send (a route that does not declare its tag or its key): the proof is unspent.
      const unsent = isAppError(error) && ((error.source === 'bff' && error.code === 'Bff.InvalidConfiguration') || (!target && error.status === 429));
      if (live && (unsent || accessRefusal(error) || (isAppError(error) && error.source === 'backend' && write.unspentOn?.has(error.code) === true)) && context.stepUp === live) {
        live.used = false;
        await checkpoint(event, context);
      }
      const change = write.accountChange === true && isAppError(error) && error.source === 'backend' && error.status === 401 && error.code === 'Authentication.AccountChangeProofRequired';
      if (!isAppError(error) || (!refusals.has(error.code) && !change)) throw error;
      // The route wants a proof each time. After a 409 the person would verify and send the file again, for the same answer.
      if (file && error.source === 'backend' && windowOpen(context)) throw new AppError('Bff.InvalidConfiguration', 503);
      // A route that refused an open window (or one just opened) wants a proof per request: the next one goes in the header.
      if (!fresh && !file && error.code !== 'Bff.StepUpRequired' && error.code !== 'Authentication.InvalidProof' && (elevated || (!live && (context.elevatedUntil ?? 0) > now))) {
        context.freshProof = Date.now() + 5 * 60_000;
      }
      // A write that went without a proof leaves a held account change proof, or an action's, for what it was begun for.
      if (live || (!file && context.stepUp?.purpose !== 'accountChange' && context.stepUp?.action === undefined)) delete context.stepUp;
      if (refusedElevationProof) delete context.elevatedUntil;
      if (write.returnView !== undefined) {
        if (!options.returnTarget) throw new TypeError('returnView needs a returnTarget in createElevation.');
        const target = options.returnTarget(write.returnView);
        if (target !== undefined) {
          context.authReturn = target;
          context.authReturnExpiresAt = Date.now() + 30 * 60_000;
        }
      }
      await checkpoint(event, context);
      if (refusedElevationProof || (write.keepInvalidProof === true && proof !== undefined && error.source === 'backend' && error.status === 400 && error.code === 'Authentication.InvalidProof')) throw error;
      // The level and methods the backend named come along, so the browser begins the step-up for the change.
      if (change) throw new AppError('Bff.StepUpRequired', 409, { params: { purpose: 'accountChange', ...(error.params?.level === undefined ? {} : { level: error.params.level, methods: error.params.methods ?? '' }) } });
      // An account change proof the host refused (spent, too old, or made before the session moved): the next one is
      // begun for the change too.
      if (write.accountChange === true && live?.purpose === 'accountChange' && error.source === 'backend' && error.status === 400 && error.code === 'Authentication.InvalidProof') {
        throw new AppError('Bff.StepUpRequired', 409, { params: { purpose: 'accountChange' } });
      }
      // Which verification resolves it: a second factor (StepUpRequired), or only the first one or a new sign-in
      // (ReauthenticationRequired). A spent or refused proof says neither.
      const named = error.source === 'backend' && (error.code === 'Authentication.StepUpRequired' || error.code === 'Authentication.ReauthenticationRequired');
      throw new AppError('Bff.StepUpRequired', 409, named ? { params: { reason: error.code } } : {});
    }
  }

  async function revokeAll(event: E, context: KitContext<Product>, write: Pick<StepUpWriteOptions, 'returnView'> = {}) {
    await stepUpWrite(event, context, session.strategy.paths.revokeAll, undefined, { ...write, fresh: true });
    session.endSession(event, context, 'revokeAll');
  }

  async function revokeOthers(event: E, context: KitContext<Product>, write: Pick<StepUpWriteOptions, 'returnView'> = {}) {
    await stepUpWrite(event, context, session.strategy.paths.revokeOthers, undefined, { ...write, fresh: true, presentRememberedFactor: true });
  }

  async function revokeSession(event: E, context: KitContext<Product>, sessionId: string, write: Pick<StepUpWriteOptions, 'returnView'> = {}) {
    const path = sessionRevokePath(session.strategy.paths, sessionId);
    // Tasselli's revoke route never clears this browser's credentials; only logout does, and it needs no step-up.
    if ((await session.currentAuth(event, context)).session.id === sessionId) {
      await session.signOut(event, context);
      return { signedOut: true };
    }
    await stepUpWrite(event, context, path, undefined, { ...write, fresh: true });
    return { signedOut: false };
  }

  const steps: Elevation<Product, E> = markCopy({ strategy, holdProof, elevate, stepUpWrite, revokeAll, revokeOthers, revokeSession });
  if (strategy.opensWindow) {
    const open: OpenWindow<E> = async (event, context) => void (await attempt(event, context, {}));
    elevationWindows.set(steps, open as OpenWindow);
  }
  return steps;
}
