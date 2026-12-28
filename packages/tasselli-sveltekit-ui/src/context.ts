import { getContext, setContext, type Component } from 'svelte';
import { createTranslate, lookupMessage, type KitMessageKey, type MessageParams, type MessageSource, type Translate } from './messages.js';
import type { CeremonyClient } from './ceremony.js';
import type { Toaster } from './toast.js';

/** The generic glyphs the components draw. A product's resolver may answer its own artwork for any of them. */
export type UiIconName = 'close' | 'chevron-down' | 'info' | 'success' | 'warning' | 'error' | 'bell';

/** A component that draws one glyph. It receives `class` and must be decorative (`aria-hidden`). */
export type IconComponent = Component<{ class?: string }>;

/** Answers the product's icon for a glyph, or `undefined` to use the built-in neutral one. */
export type IconResolver = (name: UiIconName) => IconComponent | undefined;

/** Turns a failure into text for the person. Answer `undefined` for an error the product does not recognize. */
export type ErrorMessage = (error: unknown) => string | undefined;

/** What a step-up handler is asked to verify: the refusal the action ran into. */
export interface StepUpRequest {
  readonly error: unknown;
  /**
   * `primary`: the person proves the first factor again (the password), asked by `SecurityPanel` with `primaryProof`
   * before an enrollment so Tasselli 0.32 can raise the session. A handler that verifies another way leaves the session
   * as it was.
   */
  readonly factor?: 'primary';
  /**
   * What the asker resumes after a verification at a provider (Tasselli 0.33), which takes the browser away: a
   * `StepUpDialog` keeps it with its return marker (`ProviderReturn` of `/stepup`), and the asker reads it back once
   * the page loads again. `SecurityPanel` names the enrollment and its name. A handler with no way to prove the
   * first factor answers such a request `undefined` without asking, and the asker goes on as without a proof;
   * `false` still means the person closed it.
   */
  readonly resume?: Readonly<Record<string, string>>;
  /**
   * The step-up methods the request accepts (Tasselli 0.34 action confirmation names the ones that meet an action's
   * assurance for this account): `primary` (the password or a provider), `totp`, `passkey` and `deviceKeyApproval` (Tasselli 0.39).
   * A `StepUpDialog` offers only these. Absent or empty: every method the state allows.
   */
  readonly methods?: readonly ('primary' | 'totp' | 'passkey' | 'deviceKeyApproval')[];
  /**
   * The confirmable write the step-up is for, by the request id of its challenge; present when `methods` has
   * `deviceKeyApproval`. An approval begun without it (`{ originalRequestId }`) does not serve the action: Tasselli takes
   * one only for the action the app showed.
   */
  readonly originalRequestId?: string;
  /**
   * `accountChange` (Tasselli 0.36, RFC 0010): the proof is for a password or factor change of a host in `FreshFactor`
   * mode, so the step-up begins with that purpose and only such a change accepts it. A `StepUpDialog` reads it from a
   * refusal too (`params.purpose` of 409 `Bff.StepUpRequired`). Absent: the plain step-up, as before.
   */
  readonly purpose?: 'accountChange';
  /**
   * With `purpose`: the level the proof must reach (`primary`, `multiFactor`, `phishingResistant`) and the methods the
   * host named for it. An empty `methods` means none can be used in this browser. A refusal's own values win.
   */
  readonly accountChange?: { readonly level?: string; readonly methods?: readonly string[] };
}

/**
 * Runs the product's step-up ceremony. Answer `true` once the person is verified, so the action runs again once;
 * `false` or `undefined` when the person did not verify.
 */
export type StepUpHandler = (request: StepUpRequest) => boolean | void | Promise<boolean | void>;

/**
 * Draws a QR code for an address (the provisioning URI of an authenticator app, or the link of an approval in the app)
 * and answers an image source, a `data:image/...` URL such as `QRCode.toDataURL(uri)` of the `qrcode` package. The Kit
 * ships no encoder: without a renderer the secret and the address of an enrollment are shown as text, which is also what
 * a person who cannot scan needs, and an approval shows its link alone. The address carries a secret: encode it locally,
 * never with a remote QR service, and never log it.
 */
export type QrRenderer = (uri: string) => string | Promise<string>;

/**
 * Formats a wire instant (an ISO 8601 string) for the person, for example `formatInstant` of the presentation
 * package's `/time`, which uses the request's locale and zone. Without one the components use the browser's `Intl` in
 * the document language.
 */
export type InstantFormatter = (instant: string) => string;

export interface UiConfig {
  /** Copy overrides for the reserved `kit` catalog namespace. */
  messages?: MessageSource;
  icon?: IconResolver;
  errorMessage?: ErrorMessage;
  /** Used by `<ConfirmDialog>` when an action is refused for a missing step-up. */
  stepUp?: StepUpHandler;
  /** The toaster `<Toast>` shows; create one per application with `createToaster`. */
  toaster?: Toaster;
  /** The BFF client the ceremony components (`StepUpDialog`, `AuthFlow`, `SecurityPanel`) use unless given their own. */
  client?: CeremonyClient;
  /** Draws the QR code of an authenticator enrollment and of an approval in the app; see `QrRenderer`. */
  qr?: QrRenderer;
  /** Formats the instants the components show (the sessions of `SecurityPanel`); see `InstantFormatter`. */
  formatInstant?: InstantFormatter;
  /** Where the BFF mounts its API, for the reads (`GET <apiBase>/factors`). Default `/api`. */
  apiBase?: string;
}

export interface UiContext {
  readonly t: Translate;
  /** The product's copy for a key, or `undefined`; `t` adds the English default. */
  readonly lookup: (key: KitMessageKey, params?: MessageParams) => string | undefined;
  /** What the product's `errorMessage` callbacks say about an error, or `undefined`. */
  readonly known: (error: unknown) => string | undefined;
  readonly icon: IconResolver | undefined;
  readonly errorMessage: (error: unknown) => string;
  readonly stepUp: StepUpHandler | undefined;
  readonly toaster: Toaster | undefined;
  readonly client: CeremonyClient | undefined;
  readonly apiBase: string;
  readonly qr: QrRenderer | undefined;
  readonly formatInstant: InstantFormatter | undefined;
  /**
   * A mounted `<StepUpDialog>` registers itself here as this provider's step-up handler, unless the provider was given
   * an explicit `stepUp`. The newest registration answers; removing it restores the one before. Answers the function
   * that removes it. Without a provider it does nothing: the defaults are shared by every request on the server.
   */
  readonly registerStepUp: (handler: StepUpHandler) => () => void;
}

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

const key = Symbol.for('fabricatorsltd.tasselli-sveltekit-ui');

/** The step-up refusal code as the browser sees it: the BFF folds every Tasselli refusal into this 409. */
export const stepUpRequiredCode = 'Bff.StepUpRequired';

/** True for a failure that asks for a step-up: an `AppRequestError` with the BFF's step-up code, read structurally. */
export function isStepUpRequired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === stepUpRequiredCode;
}

function resolve(read: () => UiConfig, parent: UiContext | undefined, shared = false): UiContext {
  const own = <K extends keyof UiConfig>(name: K): UiConfig[K] => read()[name];
  // Each level answers or defers: this provider's value, then the enclosing provider's, then the English default.
  const lookup = (name: KitMessageKey, params?: MessageParams) => lookupMessage(own('messages'), name, params) ?? parent?.lookup(name, params);
  const known = (error: unknown) => own('errorMessage')?.(error) ?? parent?.known(error);
  const t = createTranslate(() => (name, params) => lookup(name, params));
  // Mounted dialogs, the newest last: removing the newest gives the handler back to the one mounted before it.
  const registered: StepUpHandler[] = [];
  return {
    t,
    lookup,
    known,
    get icon() {
      return own('icon') ?? parent?.icon;
    },
    errorMessage: (error) => known(error) ?? kitErrorMessage(t, error) ?? (isStepUpRequired(error) ? t('kit.confirm.step_up_required') : t('kit.error.generic')),
    // An explicit handler wins, then the dialog mounted in this provider, then the enclosing provider's.
    get stepUp() {
      return own('stepUp') ?? registered.at(-1) ?? parent?.stepUp;
    },
    get toaster() {
      return own('toaster') ?? parent?.toaster;
    },
    get client() {
      return own('client') ?? parent?.client;
    },
    get qr() {
      return own('qr') ?? parent?.qr;
    },
    get formatInstant() {
      return own('formatInstant') ?? parent?.formatInstant;
    },
    get apiBase() {
      return own('apiBase') ?? parent?.apiBase ?? '/api';
    },
    registerStepUp(handler) {
      if (shared) return () => {};
      registered.push(handler);
      return () => {
        const at = registered.lastIndexOf(handler);
        if (at >= 0) registered.splice(at, 1);
      };
    },
  };
}

/**
 * Provides the product's copy, icons, error messages, step-up handler and toaster to every Kit component below the
 * calling component. Call it while a component initializes (`<UiProvider>` does). Properties of `read()` are read
 * on use, so a provider can pass getters over its props. A provider inside another one overrides only what it sets.
 */
export function setUiContext(read: () => UiConfig): UiContext {
  const context = resolve(read, getContext<UiContext | undefined>(key));
  setContext(key, context);
  return context;
}

const defaults: UiContext = resolve(() => ({}), undefined, true);

/** The context a component reads: the nearest provider's, or the neutral English defaults without one. */
export function getUiContext(): UiContext {
  return getContext<UiContext | undefined>(key) ?? defaults;
}
