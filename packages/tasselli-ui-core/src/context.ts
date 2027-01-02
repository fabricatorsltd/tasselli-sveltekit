import { createTranslate, lookupMessage, type KitMessageKey, type MessageParams, type MessageSource, type Translate } from './messages.js';
import type { CeremonyClient } from './ceremony.js';
import type { Toaster } from './toast.js';
import { fallbackKeys, kitErrorMessage } from './wording.js';

export { hoursMinutesText, kitErrorMessage, longWaitText, newerMessage, waitOf } from './wording.js';

// What every kit of components shares of the UI context: the types and the resolution of nested providers.
// No framework here: `Icon` is the component type of the kit that uses it.

/** The generic glyphs the components draw. A product's resolver may answer its own artwork for any of them. */
export type UiIconName = 'close' | 'chevron-down' | 'info' | 'success' | 'warning' | 'error' | 'bell';

/** Answers the product's icon for a glyph, or `undefined` to use the built-in neutral one. */
export type IconResolver<Icon = unknown> = (name: UiIconName) => Icon | undefined;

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

export interface UiConfig<Icon = unknown> {
  /** Copy overrides for the reserved `kit` catalog namespace. */
  messages?: MessageSource;
  icon?: IconResolver<Icon>;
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
  /**
   * How a failure shows its error code (the trace id of the request): `shown`, the default, or `closed`, in a row that the
   * person opens (`kit.notice.details`). It covers `Notice` and the ceremony components.
   */
  errorCode?: 'shown' | 'closed';
}

export interface UiContext<Icon = unknown> {
  readonly t: Translate;
  /** The product's copy for a key, or `undefined`; `t` adds the English default. */
  readonly lookup: (key: KitMessageKey, params?: MessageParams) => string | undefined;
  /** What the product's `errorMessage` callbacks say about an error, or `undefined`. */
  readonly known: (error: unknown) => string | undefined;
  readonly icon: IconResolver<Icon> | undefined;
  readonly errorMessage: (error: unknown) => string;
  readonly stepUp: StepUpHandler | undefined;
  readonly toaster: Toaster | undefined;
  readonly client: CeremonyClient | undefined;
  readonly apiBase: string;
  readonly errorCode: 'shown' | 'closed';
  readonly qr: QrRenderer | undefined;
  readonly formatInstant: InstantFormatter | undefined;
  /**
   * A mounted `<StepUpDialog>` registers itself here as this provider's step-up handler, unless the provider was given
   * an explicit `stepUp`. The newest registration answers; removing it restores the one before. Answers the function
   * that removes it. Without a provider it does nothing: the defaults are shared by every request on the server.
   */
  readonly registerStepUp: (handler: StepUpHandler) => () => void;
}

/** The step-up refusal code as the browser sees it: the BFF folds every Tasselli refusal into this 409. */
export const stepUpRequiredCode = 'Bff.StepUpRequired';

/** True for a failure that asks for a step-up: an `AppRequestError` with the BFF's step-up code, read structurally. */
export function isStepUpRequired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === stepUpRequiredCode;
}

/**
 * The context of one provider inside another: `read()` is this provider's configuration, read on use. `shared` is for the
 * defaults without a provider, which every request on the server shares: no dialog registers there.
 */
export function resolveUiContext<Icon>(read: () => UiConfig<Icon>, parent: UiContext<Icon> | undefined, shared = false): UiContext<Icon> {
  const own = <K extends keyof UiConfig<Icon>>(name: K): UiConfig<Icon>[K] => read()[name];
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
    errorMessage: (error) => known(error) ?? kitErrorMessage(t, error) ?? t(isStepUpRequired(error) ? fallbackKeys.stepUp : fallbackKeys.other),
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
    get errorCode() {
      return own('errorCode') ?? parent?.errorCode ?? 'shown';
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
