import type { ActionChallenge } from './ceremony.js';
import type { KitMessageKey, Translate } from './messages.js';

// Which words of the catalog the framework-free code (`core/`) picks: for the codes of a failure and for a fresh challenge.
// It stays beside the catalog, where `catalog.node.test.ts` checks that every key is used.

// The Kit's words for the codes the BFF and Tasselli answer: the ceremonies' refusals, the access policy's, the ended
// session. `ceremonyErrorMessage` and the context's `errorMessage` both read it.
const codeMessages: Readonly<Record<string, KitMessageKey>> = {
  'Authentication.InvalidCredentials': 'kit.error.invalid_credentials',
  'Authentication.InvalidProof': 'kit.error.invalid_proof',
  'Authentication.AttemptsExceeded': 'kit.error.too_many_attempts',
  'Authentication.ApprovalRefused': 'kit.approval.refused',
  'Authentication.ApprovalExpired': 'kit.approval.expired',
  'Authentication.AccountBlocked': 'kit.error.account_blocked',
  'Authentication.SessionLimit': 'kit.error.session_limit',
  'Authentication.AccountNotLinked': 'kit.error.account_not_linked',
  'Authentication.ReauthenticationRejected': 'kit.error.reauthentication_rejected',
  'Authentication.FactorAlreadyExists': 'kit.error.factor_exists',
  'Authentication.LastLoginMethod': 'kit.error.last_login_method',
  'Authentication.PasswordPolicy': 'kit.error.password_policy',
  'Authentication.PasswordWriteRefused': 'kit.error.password_write_refused',
  'Authentication.AccessDenied': 'kit.error.access_denied',
  'Authentication.AccessPolicyUnavailable': 'kit.error.access_unavailable',
  'Authentication.MfaSetupRequired': 'kit.error.mfa_setup_required',
  'Authentication.MfaLoginRequired': 'kit.error.mfa_login_required',
  'Bff.SessionExpired': 'kit.error.session_expired',
  'Bff.SignInRequired': 'kit.error.sign_in_required',
  'Bff.PasswordTooLong': 'kit.error.password_too_long',
  'Bff.FlowExpired': 'kit.error.flow_expired',
  'Bff.ChallengeExpired': 'kit.error.flow_expired',
  'Bff.LoginExpired': 'kit.error.flow_expired',
  'Bff.NetworkFailure': 'kit.error.network',
  'Bff.OutcomeUnknown': 'kit.error.outcome_unknown',
  'Bff.ResponseInterrupted': 'kit.error.outcome_unknown',
  'Bff.OneTimeResponseAlreadyDelivered': 'kit.error.one_time_delivered',
  'Bff.ActionConfirmationUnavailable': 'kit.error.action_unavailable',
  'Authentication.ActionConfirmationNotConfigured': 'kit.error.action_unavailable',
  'Authentication.ActionConfirmationUnavailable': 'kit.error.action_unavailable',
  'Bff.ConfirmationLoop': 'kit.error.confirmation_loop',
  'Bff.BodyIncomplete': 'kit.error.upload_incomplete',
  'Bff.UnsupportedMediaType': 'kit.error.upload_type',
  'Bff.UploadsBusy': 'kit.error.uploads_busy',
  'Bff.InputTooLarge': 'kit.error.input_too_large',
  'Bff.BindingChanged': 'kit.error.session_changed',
  'Bff.RateLimited': 'kit.error.rate_limited',
  'Authentication.ActionChallengeExpired': 'kit.error.flow_expired',
  'Authentication.ActionConfirmationLimit': 'kit.error.too_many_attempts',
  'Authentication.ActionPhraseMismatch': 'kit.error.phrase_mismatch',
  'Authentication.AccountChangeProofRequired': 'kit.error.account_change_proof',
  'Authentication.RecentFactorCooldown': 'kit.error.recent_factor_cooldown',
  'Webhooks.NotFound': 'kit.webhooks.not_found',
  'Webhooks.InvalidUrl': 'kit.webhooks.error_invalid_url',
  'Webhooks.UnknownType': 'kit.webhooks.error_unknown_type',
  'Webhooks.LimitReached': 'kit.webhooks.error_limit',
  'Webhooks.Invalid': 'kit.webhooks.error_invalid',
  'Webhooks.Conflict': 'kit.webhooks.error_conflict',
  'Webhooks.TestPending': 'kit.webhooks.error_test_pending',
  'Webhooks.NotVerified': 'kit.webhooks.error_not_verified',
  'Webhooks.NotRedeliverable': 'kit.webhooks.error_not_redeliverable',
  'Webhooks.LastSecret': 'kit.webhooks.error_last_secret',
  'Workflows.NotAllowed': 'kit.workflows.error_not_allowed',
  'Workflows.OtherState': 'kit.workflows.error_changed',
  'Workflows.ConditionNotMet': 'kit.workflows.error_condition',
  'Workflows.ReasonTooLong': 'kit.workflows.error_reason_too_long',
  'Workflows.Changed': 'kit.workflows.error_changed',
  'Workflows.Broken': 'kit.workflows.error_broken',
  'Workflows.NotConfigured': 'kit.workflows.error_not_configured',
  'Workflows.DraftChanged': 'kit.workflows.error_draft_changed',
  'Workflows.Invalid': 'kit.workflows.error_invalid',
  'Workflows.InvalidRequest': 'kit.workflows.error_invalid_request',
  'Workflows.LimitReached': 'kit.workflows.error_limit',
  'Workflows.NotFound': 'kit.workflows.error_not_found',
};

// The causes a refused refresh can name (`params.reason` of 401 `Bff.SessionExpired`) that have words of their own.
const sessionEndReasons = new Set(['Authentication.MfaLoginRequired']);

/**
 * The Kit's text for a failure's code (`kit.error.*`), or `undefined` for a code it has no words for: an access refusal,
 * an ended session (with the access policy's cause when the BFF names one), a mistyped phrase with the attempts left.
 */
export function kitErrorMessage(t: Translate, error: unknown): string | undefined {
  const raw = typeof error === 'object' && error !== null ? (error as { code?: unknown; params?: Record<string, unknown> }) : undefined;
  const code = typeof raw?.code === 'string' ? raw.code : undefined;
  if (code === undefined) return undefined;
  // A typed phrase that does not match says how many tries are left, when the BFF names them.
  const left = code === 'Authentication.ActionPhraseMismatch' ? raw?.params?.attemptsLeft : undefined;
  if (typeof left === 'number') return t('kit.error.phrase_mismatch_left', { count: left });
  // A second factor that lives in the app (Tasselli 0.35's device key of another client) cannot be set up here.
  if (code === 'Authentication.MfaSetupRequired' && raw?.params?.reason === 'factorElsewhere') return t('kit.error.mfa_factor_elsewhere');
  // A removal by a factor that is too recent (Tasselli 0.36) says from when it can be asked again.
  const available = code === 'Authentication.RecentFactorCooldown' ? raw?.params?.availableAt : undefined;
  if (typeof available === 'string' && Number.isFinite(Date.parse(available))) return t('kit.error.recent_factor_cooldown_at', { time: cooldownText(available) });
  // A session the access policy ended at its refresh says why, when the BFF names the cause.
  const reason = code === 'Bff.SessionExpired' ? raw?.params?.reason : undefined;
  const key = typeof reason === 'string' && sessionEndReasons.has(reason) ? codeMessages[reason] : Object.hasOwn(codeMessages, code) ? codeMessages[code] : undefined;
  return key ? t(key) : undefined;
}

// The end of a recent factor cooldown, in the document's language where there is one.
function cooldownText(instant: string): string {
  const lang = typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined;
  try {
    return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(instant));
  } catch {
    return instant;
  }
}

/** What a failure without words of its own says: one that asks for a step-up, and any other. */
export const fallbackKeys = { stepUp: 'kit.confirm.step_up_required', other: 'kit.error.generic' } as const satisfies Record<string, KitMessageKey>;

/** The catalog key that says why a fresh challenge came, for each reason after the first (`required` needs no words). */
export const challengeNoticeKeys: Readonly<Record<Exclude<ActionChallenge['reason'], 'required'>, KitMessageKey>> = {
  expired: 'kit.confirm.action_notice_expired',
  changed: 'kit.confirm.action_notice_changed',
  stale: 'kit.confirm.action_notice_stale',
};
