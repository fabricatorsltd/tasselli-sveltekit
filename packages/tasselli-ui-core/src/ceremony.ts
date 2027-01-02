// What the ceremony components (StepUpDialog, AuthFlow, SecurityPanel) share: the structural client type, the state
// they read, and the mapping from a failure to text. Plain TypeScript, no DOM access.
import { kitErrorMessage, type UiContext } from './context.js';
import type { KitMessageKey } from './messages.js';

/** The signed-in person, as far as the screens read it. The presentation client's `AuthIdentity` satisfies it. */
export interface CeremonyIdentity {
  userId: string;
  /** `endsAt` (Tasselli 0.40): the instant after which the host refuses the session; `serverTime` is the clock to compare it with. */
  session: { id: string; assurance: string; endsAt?: string; /** What the session may do alone, such as a forced password change; null or absent for a full one. */ restriction?: { kind: string } | null };
  degradedRecovery: boolean;
  factors: { password: boolean; totp: boolean; passkeys: number; recoveryCodes: boolean };
  /** `factorElsewhere` (Tasselli 0.35): the one factor is a device key of another client, a native app, so the panel offers no enrollment. `recoveryReplacement`: this session, opened with a recovery code, may replace a lost factor. */
  mfa: { required: boolean; setupRequired: boolean; allowedFactors: readonly string[]; factorElsewhere?: boolean; recoveryReplacement?: boolean };
  password?: { changeRequired: boolean; policy: { minimumLength: number; maximumLength: number; minimumCharacterClasses: number } };
  loginMethods: readonly string[];
  stepUp: { assurance: string; methods: readonly string[] };
  reauthentication: { password: boolean; providers: readonly string[] };
  /** What the access policy says about this request (Tasselli 0.34); absent without it. */
  access?: {
    zone: { id: string; displayName: string } | null;
    reason: string | null;
    /** The remembered factor (Tasselli 0.34, only with `RememberedFactor`): `active` when this session or this browser holds one that is good; `expiresAt` its end. */
    rememberedFactor?: { active: boolean; expiresAt: string | null; scope: 'zone' | 'anyNetwork' | null };
    /** The relaxations a login from this address would get now; empty when none applies. */
    relaxations?: readonly string[];
  };
  /** What the host can do (Tasselli 0.34); `actionConfirmation` says a confirmable write may be sent before the person confirms. */
  features?: { actionConfirmation: boolean };
  /** The account change rule (Tasselli 0.36, RFC 0010), present only in `FreshFactor` mode: each password or factor change needs a step-up begun for it. */
  accountChange?: { mode: string; removalLevel: string; maximumAgeSeconds: number };
  /** The host's clock when it read this state (Tasselli 0.40). */
  serverTime?: string;
}

/** The BFF state (`<apiBase>/state`). The presentation client's `AuthState` satisfies it. */
export type CeremonyAuthState = (
  | { status: 'authenticated'; identity: CeremonyIdentity }
  | {
      status: 'anonymous';
      /** The session ended because its refresh was refused (`expired-or-revoked`). */
      sessionError?: string;
      /** Why, when the access policy refused it (`Authentication.MfaLoginRequired`); `sessionEndMessage` words it. */
      sessionErrorCode?: string;
    }
  | { status: 'second-factor-required'; methods: readonly string[]; expiresAt: number; rememberFactorOffered?: true; rememberFactorScope?: 'zone' | 'anyNetwork' }
  | { status: 'unavailable'; error: { code: string; status: number; retryAt?: number }; /** The BFF's clock, after a read that does not renew. */ serverTime?: string }
) & {
  csrf: string;
  flowError?: string; flow?: string;
  /** `factorElsewhere` beside `flowError`: the one factor is a device key of another client (Tasselli 0.35). */
  flowErrorReason?: string;
  /** The backend binding of a signed-in state, opaque: a page names it with its session to scope `/cancel`. */
  binding?: string;
  /** How the last OIDC flow ended, in the one state read after its callback (the BFF's `oidc`). */
  oidc?: { provider: string; purpose?: string; outcome: 'completed' | 'rejected'; code?: string };
  /**
   * Until when the BFF's held step-up proof may still be sent (Kit 0.4.3); absent when it holds none. `purpose` is
   * `accountChange` for a proof begun for an account change (Tasselli 0.36), which serves only such a change.
   */
  stepUpProof?: { expiresAt: string; purpose?: string };
};

/**
 * The refusal of a provider reauthentication, from a state's one-time OIDC outcome: an error with the callback's code
 * (`Authentication.ReauthenticationRejected` when it names none), or undefined when the state reports none.
 */
export function reauthenticationRefusal(state: CeremonyAuthState | undefined): { code: string } | undefined {
  const outcome = state?.oidc;
  if (outcome?.purpose !== 'reauthenticate' || outcome.outcome !== 'rejected') return undefined;
  return { code: outcome.code ?? 'Authentication.ReauthenticationRejected' };
}

const accessReasonMessages: Readonly<Record<string, KitMessageKey>> = {
  outsideZone: 'kit.access.reason_outside_zone',
  unknownAddress: 'kit.access.reason_unknown_address',
  rule: 'kit.access.reason_rule',
  country: 'kit.access.reason_country',
};

/**
 * The Kit's words for why the access policy refuses the session's entry to a tenant: the `access.reason` of
 * `/state?tenantId=` (Tasselli 0.34). Undefined for no reason and for one this Kit does not know, so a product can show
 * its own text or none.
 */
export function accessReasonMessage(ui: Pick<UiContext, 't'>, reason: string | null | undefined): string | undefined {
  const key = reason != null && Object.hasOwn(accessReasonMessages, reason) ? accessReasonMessages[reason] : undefined;
  return key ? ui.t(key) : undefined;
}

/**
 * The Kit's words for a session that ended because its refresh was refused (a state with `sessionError`): the access
 * policy's cause when the state names one (`kit.error.mfa_login_required`), else `kit.error.session_expired`. Undefined
 * for any other state. `AuthFlow` shows it until the person acts.
 */
export function sessionEndMessage(ui: Pick<UiContext, 't'>, state: CeremonyAuthState | undefined): string | undefined {
  if (state?.status !== 'anonymous' || !state.sessionError) return undefined;
  return kitErrorMessage(ui.t, { code: 'Bff.SessionExpired', ...(state.sessionErrorCode ? { params: { reason: state.sessionErrorCode } } : {}) });
}

export interface CeremonyAnswer<V = unknown> {
  state: CeremonyAuthState | null;
  value?: V;
}

/**
 * The part of the presentation client (`createClient()` of `/client`) the ceremony components call. Declared here so
 * the UI package imports no other Kit package for it; the client satisfies it as is.
 */
export interface CeremonyClient {
  state(): Promise<CeremonyAuthState>;
  operation<V = unknown>(path: string, body?: unknown, options?: { method?: 'POST' | 'DELETE'; signal?: AbortSignal }): Promise<CeremonyAnswer<V>>;
  /** A JSON read; `path` is the full path, `apiBase` included. */
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
}

/** The failure code of an `AppRequestError`, read structurally. */
export function errorCode(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** Whether a write may have been done although it failed: its answer never arrived whole. */
export function isOutcomeUnknown(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'Bff.OutcomeUnknown' || code === 'Bff.ResponseInterrupted' || (typeof error === 'object' && error !== null && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true);
}

/**
 * The challenge a confirmable write was answered with (`error.challenge` of a 403 `Bff.ActionConfirmationRequired`),
 * as the presentation client's `ActionChallenge` types it. The texts come from the host: show them as text.
 */
export interface ActionChallenge {
  originalRequestId: string;
  action: string;
  reason: 'required' | 'expired' | 'changed' | 'stale';
  resource: { kind: string; displayName: string };
  count: number;
  phrase: { text: string; caseSensitive: boolean } | null;
  assurance: { level: string; maximumAgeSeconds: number } | null;
  methods: readonly ('primary' | 'totp' | 'passkey' | 'deviceKeyApproval')[];
  attemptsLeft: number;
  expiresAt: string;
}


/** The codes after which the step that failed is over and the person starts it again. */
export function isExpiredFlow(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'Bff.FlowExpired' || code === 'Bff.ChallengeExpired' || code === 'Bff.LoginExpired';
}

/**
 * The text for a failure of a ceremony: the product's `errorMessage` first, then the Kit's words for the codes the
 * ceremonies produce, then the generic message. The server's own message is never shown.
 */
export function ceremonyErrorMessage(ui: Pick<UiContext, 't' | 'known' | 'errorMessage'>, error: unknown): string {
  return ui.known(error) ?? kitErrorMessage(ui.t, error) ?? ui.errorMessage(error);
}

/** The state after an operation, or the one the client read before it when the answer carried none. */
export function stateOf(answer: CeremonyAnswer, fallback?: CeremonyAuthState): CeremonyAuthState | undefined {
  return answer.state ?? fallback;
}

/** The trace id of a failed request, read structurally: the reference a person can quote to support. */
export function traceOf(error: unknown): string | undefined {
  const trace = typeof error === 'object' && error !== null ? (error as { traceId?: unknown }).traceId : undefined;
  return typeof trace === 'string' && trace !== '' ? trace : undefined;
}
