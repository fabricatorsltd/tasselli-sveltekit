import type { RequestEvent } from '@sveltejs/kit';
import type { KitContext } from './context.ts';
import { AppError } from './internal/app-error.ts';
import type { Session } from './session.ts';
import type { HttpMethod, UpstreamResult } from './transport.ts';

// Step-up for sensitive writes. A held proof (from a TOTP, passkey or password step-up) either opens the session's
// elevation window (`elevation()`, Tasselli 0.24 and later) or travels in the step-up header of one request
// (`proofHeader()`, and the fallback of `elevation()`). A proof is spent at most once: it is marked used and
// checkpointed before anything is sent, and redeemed at most once (a resend after a lost answer or a lapsed session
// carries the same proof, which the backend has not redeemed).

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

export interface ElevationOptions<Product> {
  session: Session<Product, any>;
  /** Defaults to `elevation()`. */
  strategy?: StepUpStrategy;
  /** Validates a `returnView` and returns the value to keep as the return target, or undefined to keep none. */
  returnTarget?: (view: string) => string | undefined;
  /** Upper bound of a held proof's life. Defaults to 60 seconds; Tasselli proofs live one minute. */
  proofLifetimeMs?: number;
}

export interface StepUpWriteOptions {
  method?: Exclude<HttpMethod, 'GET'>;
  /** Where the person returns after verifying again, checked by `returnTarget`. */
  returnView?: string;
  /** The route never accepts an elevation window: a proof goes in the header. */
  fresh?: boolean;
  idempotencyKey?: string;
}

export interface Elevation<Product> {
  readonly strategy: StepUpStrategy;
  /** Keeps a proof from a step-up answer for the next step-up write, for at most the proof lifetime. */
  holdProof(context: KitContext<Product>, proof: { proof: unknown; expiresAt?: unknown }): void;
  /** Opens the elevation window with `proof` and records its end. */
  elevate(event: RequestEvent, context: KitContext<Product>, proof: string): Promise<void>;
  /**
   * A write that may need a recent verification. A refusal (StepUpRequired, ReauthenticationRequired, InvalidProof)
   * answers 409 `Bff.StepUpRequired` and keeps the return target for 30 minutes; MfaLoginRequired passes through.
   */
  stepUpWrite<T = unknown>(event: RequestEvent, context: KitContext<Product>, path: string, input: unknown, options?: StepUpWriteOptions): Promise<UpstreamResult<T>>;
  /**
   * Ends every session of the person with a held proof in the step-up header (revocation never accepts an elevation
   * window), then forgets this one as `session.endSession(..., 'revokeAll')` does.
   */
  revokeAll(event: RequestEvent, context: KitContext<Product>, options?: Pick<StepUpWriteOptions, 'returnView'>): Promise<void>;
  /** Ends every other session of the person with a held proof in the step-up header. */
  revokeOthers(event: RequestEvent, context: KitContext<Product>, options?: Pick<StepUpWriteOptions, 'returnView'>): Promise<void>;
}

const refusals = new Set(['Authentication.StepUpRequired', 'Authentication.ReauthenticationRequired', 'Authentication.InvalidProof', 'Bff.StepUpRequired']);

export function createElevation<Product>(options: ElevationOptions<Product>): Elevation<Product> {
  const { session } = options;
  const strategy = options.strategy ?? elevation();
  const lifetime = options.proofLifetimeMs ?? 60_000;
  if (!Number.isFinite(lifetime) || lifetime <= 0) throw new TypeError('proofLifetimeMs must be a positive number.');
  const checkpoint = (event: RequestEvent, context: KitContext<Product>) => session.layer.checkpoint(event, context);

  function holdProof(context: KitContext<Product>, held: { proof: unknown; expiresAt?: unknown }) {
    if (typeof held.proof !== 'string' || !proofPattern.test(held.proof)) throw new AppError('Bff.InvalidBackendResponse', 502);
    let expiresAt = Date.now() + lifetime;
    if (held.expiresAt !== undefined) {
      const server = typeof held.expiresAt === 'string' && instantPattern.test(held.expiresAt) ? Date.parse(held.expiresAt) : NaN;
      if (!Number.isFinite(server)) throw new AppError('Bff.InvalidBackendResponse', 502);
      expiresAt = Math.min(expiresAt, server);
    }
    context.stepUp = { token: held.proof, expiresAt };
  }

  async function elevate(event: RequestEvent, context: KitContext<Product>, proof: string) {
    const result = await session.authenticatedUpstream<{ session?: { elevatedUntil?: unknown } }>(event, context, session.strategy.paths.elevate, {
      method: 'POST',
      body: { proof },
    });
    const raw = result.data?.session?.elevatedUntil;
    const until = typeof raw === 'string' && instantPattern.test(raw) ? Date.parse(raw) : NaN;
    if (!Number.isFinite(until)) throw new AppError('Bff.InvalidBackendResponse', 502);
    context.elevatedUntil = until;
  }

  async function stepUpWrite<T>(event: RequestEvent, context: KitContext<Product>, path: string, input: unknown, write: StepUpWriteOptions = {}): Promise<UpstreamResult<T>> {
    const fresh = write.fresh === true;
    const now = Date.now();
    const live = context.stepUp && !context.stepUp.used && context.stepUp.expiresAt > now ? context.stepUp : undefined;
    if (live) {
      live.used = true;
      await checkpoint(event, context);
    }
    let proof: string | undefined;
    let elevated = false;
    try {
      if (live && (fresh || !strategy.opensWindow || (context.freshProof ?? 0) > now)) proof = live.token;
      else if (live) {
        try {
          try {
            await elevate(event, context, live.token);
          } catch (error) {
            // Only an answer that never arrived or a backend 5xx; a Kit-raised 502 follows a redeemed proof.
            if (!(error instanceof AppError && (error.code === 'Bff.BackendUnavailable' || (error.source === 'backend' && error.status >= 500)))) throw error;
            // Redeem and window are one backend transaction: a lost answer is retried with the same proof.
            await elevate(event, context, live.token);
          }
          delete context.stepUp;
          elevated = true;
        } catch (error) {
          if (error instanceof AppError && (error.code === 'Authentication.ElevationUnavailable' || error.status === 429)) proof = live.token;
          else {
            if (error instanceof AppError && error.code === 'Authentication.SessionRestricted') {
              if (context.stepUp?.token === live.token) context.stepUp.used = false;
            } else if (error instanceof AppError && error.status === 400 && error.code !== 'Authentication.InvalidProof') {
              delete context.stepUp;
            }
            await checkpoint(event, context);
            throw error;
          }
        }
      }
      if (proof !== undefined && strategy.header === null) throw new AppError('Bff.InvalidConfiguration', 503);
      const response = await session.authenticatedUpstream<T>(event, context, path, {
        method: write.method ?? 'POST',
        body: input,
        idempotencyKey: write.idempotencyKey,
        headers: proof !== undefined && strategy.header ? { [strategy.header]: proof } : undefined,
      });
      if (context.authReturn !== undefined || (proof !== undefined && context.freshProof !== undefined)) {
        delete context.authReturn;
        delete context.authReturnExpiresAt;
        if (proof !== undefined) delete context.freshProof;
        await checkpoint(event, context);
      }
      return response;
    } catch (error) {
      if (!(error instanceof AppError) || !refusals.has(error.code)) throw error;
      // A route that refused an open window (or one just opened) wants a proof per request: the next one goes in the header.
      if (!fresh && error.code !== 'Bff.StepUpRequired' && error.code !== 'Authentication.InvalidProof' && (elevated || (!live && (context.elevatedUntil ?? 0) > now))) {
        context.freshProof = Date.now() + 5 * 60_000;
      }
      delete context.stepUp;
      if (write.returnView !== undefined) {
        if (!options.returnTarget) throw new TypeError('returnView needs a returnTarget in createElevation.');
        const target = options.returnTarget(write.returnView);
        if (target !== undefined) {
          context.authReturn = target;
          context.authReturnExpiresAt = Date.now() + 30 * 60_000;
        }
      }
      await checkpoint(event, context);
      throw new AppError('Bff.StepUpRequired', 409);
    }
  }

  async function revokeAll(event: RequestEvent, context: KitContext<Product>, write: Pick<StepUpWriteOptions, 'returnView'> = {}) {
    await stepUpWrite(event, context, session.strategy.paths.revokeAll, undefined, { ...write, fresh: true });
    session.endSession(event, context, 'revokeAll');
  }

  async function revokeOthers(event: RequestEvent, context: KitContext<Product>, write: Pick<StepUpWriteOptions, 'returnView'> = {}) {
    await stepUpWrite(event, context, session.strategy.paths.revokeOthers, undefined, { ...write, fresh: true });
  }

  return { strategy, holdProof, elevate, stepUpWrite, revokeAll, revokeOthers };
}
