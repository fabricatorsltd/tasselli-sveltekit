import type { Snippet } from 'svelte';
import type { HTMLButtonAttributes, HTMLInputAttributes } from 'svelte/elements';
import type { Toaster } from './toast.js';
import type { InstantFormatter, QrRenderer, StepUpRequest, UiConfig, UiIconName } from './context.js';
import type { CeremonyAuthState, CeremonyClient } from './ceremony.js';
import type { EmailCodeFormat } from '@tasselli/ui-core/email-code';
import type { NotificationClient, NotificationFeed, NotificationItem, NotificationScopeChoice, NotificationTypePreference } from './notifications.js';
import type { SessionEndClient, SessionEndReason } from '@tasselli/ui-core/session-end';
import type { WebhookAction, WebhookClient, WebhookType } from './webhooks.js';
import type { WorkflowClient, WorkflowState, WorkflowTransitionView } from './workflows.js';

export interface UiProviderProps extends UiConfig {
  children: Snippet;
}

export type DialogCloseReason = 'escape' | 'backdrop' | 'close-button' | 'method' | 'native';

export interface DialogProps {
  /** Bindable open state. The component keeps it in step with the element, so `Escape` sets it to false. */
  open?: boolean;
  title: string;
  description?: string;
  /** More ids that describe the dialog, after the description, for example a message shown in the body. */
  describedby?: string;
  /** `alertdialog` for an interruption that needs an answer (the confirmation dialog uses it). Default `dialog`. */
  role?: 'dialog' | 'alertdialog';
  /** Escape and a click on the backdrop close the dialog. Default true. A blocking dialog needs its own buttons. */
  dismissible?: boolean;
  /** Show the close button in the header. Default true when the dialog is dismissible. */
  closeButton?: boolean;
  /** A selector, an element or a function answering the element that takes focus when the dialog opens. Default: the first control in the body, else the dialog. */
  initialFocus?: string | HTMLElement | (() => HTMLElement | null | undefined);
  /** Where focus goes when the element focused before opening is gone. */
  returnFocus?: () => HTMLElement | null | undefined;
  /** Called after the dialog closed, with the reason. */
  onclose?: (reason: DialogCloseReason) => void;
  /**
   * Called with the native `cancel` event (Escape) before the dialog handles it. Calling `preventDefault()` keeps the
   * dialog open. A browser may close a dialog on Escape whatever a `cancel` handler says when the page had no user
   * activation since the last one (Chromium's close watchers), so a component that must keep it open also handles
   * Escape on `keydown`, as `CommandPalette` does with its text.
   */
  oncancel?: (event: Event) => void;
  children?: Snippet;
  /** Actions row below the body. */
  footer?: Snippet;
  /** Extra header content after the title, for example a status badge. */
  header?: Snippet;
  class?: string;
}

export interface DialogApi {
  show(): void;
  close(): void;
}

export interface ButtonProps extends Omit<HTMLButtonAttributes, 'class' | 'children'> {
  /** `primary` for the main action of a screen or form, `danger` for one that destroys. Default `neutral`. */
  tone?: 'neutral' | 'primary' | 'danger';
  /** The lower button of rows and notices. Default false. */
  small?: boolean;
  /** The element, bindable, for example to give it the focus. */
  element?: HTMLButtonElement | undefined;
  class?: string;
  children: Snippet;
}

export interface FieldProps extends Omit<HTMLInputAttributes, 'value' | 'class' | 'children' | 'id' | 'name' | 'type'> {
  label: string;
  name: string;
  type?: 'text' | 'email' | 'password' | 'tel' | 'url' | 'search' | 'number' | 'date';
  /** The text of the input. With `type="date"` an ISO 8601 date, `2026-03-31`, whatever format the browser shows; empty while the date is missing or incomplete. */
  value?: string;
  hint?: string;
  /** The message of a failed validation. It is announced politely when it appears and marks the input invalid. */
  error?: string;
  /** Content after the input inside the field, for example a button that reveals a password. */
  suffix?: Snippet;
  class?: string;
}

export interface IconProps {
  name: UiIconName;
  /** Makes it an image with this name. Without it the icon is hidden from assistive technology. */
  label?: string;
  class?: string;
}

export interface DataColumn {
  id: string;
  /** The visible column title. */
  header: string;
  /** Names a column whose header is visually empty (an actions column). */
  srHeader?: string;
  align?: 'end';
  /**
   * How the cell behaves when rows stack on a narrow table: `inline` (default) shows the column title before the cell
   * (hidden from assistive technology, which reads the column header), `line` takes the whole line without it.
   */
  mobile?: 'inline' | 'line';
  /** The cell names its row (`rowheader`). */
  rowHeader?: boolean;
}

/** What marks a row. `aria-current` says to assistive technology which row is the one in use, and never only a color does. */
export interface DataRowProps {
  class?: string;
  'aria-current'?: 'true';
  [data: `data-${string}`]: string | undefined;
}

interface DataTableBase<Row> {
  columns: readonly DataColumn[];
  rows: readonly Row[];
  /** A stable identity for each row. */
  key: (row: Row) => string;
  /** Marks a row: its class, `aria-current` and `data-` attributes. */
  rowProps?: (row: Row) => DataRowProps | undefined;
  /** The CSS `grid-template-columns` of the table. Default: equal columns. */
  template?: string;
  /** Marks the table busy and announces the loading message. */
  loading?: boolean;
  cell: Snippet<[Row, DataColumn]>;
  /** Replaces the empty message. */
  empty?: Snippet;
  class?: string;
}

/** A table is always named: `label`, or `labelledby` pointing at a visible heading. */
export type DataTableProps<Row> = DataTableBase<Row> & ({ label: string; labelledby?: undefined } | { labelledby: string; label?: undefined });

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  options: readonly SelectOption[];
  label: string;
  name?: string;
  value?: string;
  /** Shows the label to assistive technology only; it still labels the control. */
  hideLabel?: boolean;
  /** Adds a first, empty, disabled option with this text; `true` uses the catalog message `kit.select.placeholder`. */
  placeholder?: string | true;
  hint?: string;
  error?: string;
  size?: 'small';
  /** The control takes the whole width of its container. */
  fill?: boolean;
  disabled?: boolean;
  required?: boolean;
  onchange?: (value: string) => void;
  class?: string;
}

export type NoticeKind = 'info' | 'success' | 'warning' | 'error';

export interface NoticeProps {
  kind?: NoticeKind;
  /** The message. Give `text`, `error` or `children`. */
  text?: string;
  /** A failure to show: its text comes from the provider's `errorMessage`, and its `traceId` becomes the copyable code. */
  error?: unknown;
  /** The error code (the request's trace id), shown with a copy button. */
  code?: string;
  children?: Snippet;
  /** Actions after the message, for example a retry button. */
  actions?: Snippet;
  /** `false` leaves out the `alert` or `status` role, for a message that is in the page from the start. Default `true`. */
  live?: boolean;
  class?: string;
}

export interface SessionEndNoticeProps {
  /** The BFF client. Default: the provider's `client`. The presentation client also tells the notice of each state it reads. */
  client?: SessionEndClient;
  /** The state the page was rendered with, for a page whose client was not created with it. Each new value counts. */
  state?: CeremonyAuthState | null;
  /** How long before the end to warn, in ms. Default 10 and 2 minutes; the shortest is announced as an alert. */
  warnAtMs?: readonly number[];
  /** The sign-in page. The notice links it in a new tab, which keeps this page, and here, which leaves it. */
  signInHref?: string;
  /** Signs in again without a link, for example in a dialog. It takes the place of the link that leaves the page. */
  onSignIn?: () => void;
  /** Called once when the session is over. The notice says it; besides `holdForms` it changes nothing else in the page. */
  onEnd?: (end: { reason: SessionEndReason }) => void;
  /**
   * Once the session is over, keeps the browser from posting a form of the page, which would lose what was typed, and shows
   * the notice. The person sends it again after the sign-in. Default true. It leaves alone a form that a script handles, one
   * that posts to `signInHref`, and one inside an element with `data-kit-after-end`. A form with a token of the page is
   * refused after the new sign-in, and its answer replaces the page: send it with `client.operation`.
   */
  holdForms?: boolean;
  class?: string;
}

export interface CopyValueProps {
  /** What the value is, in words ("the key"). It is part of each button's accessible name, so never the value itself. */
  name: string;
  /** The text the copy button puts on the clipboard, and what is shown without `children`. */
  value: string;
  /** Adds a button that saves a text file. `content` is called on the press, and its answer is the whole file. */
  download?: { filename: string; content: () => string };
  /**
   * Replaces how the value is shown, for example a list of codes. It must read as `value` does: when the clipboard is
   * refused, what is shown is selected for a copy by hand.
   */
  children?: Snippet;
  class?: string;
}

export interface ToastProps {
  /** The toaster to show. Default: the provider's. */
  toaster?: Toaster;
  class?: string;
}

export interface StepUpDialogProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** Bindable open state. Opening it reads the authentication state and offers the methods it allows. */
  open?: boolean;
  /** Replaces the catalog title (`kit.stepup.title`). */
  title?: string;
  /** Replaces the catalog description (`kit.stepup.description`). */
  description?: string;
  /** Register as the enclosing `UiProvider`'s step-up handler, so a `ConfirmDialog` refused for a step-up opens it. Default true. */
  register?: boolean;
  /**
   * Tasselli 0.33: the providers whose reauthentication the BFF serves (`providerReauthentication`). The dialog offers
   * those the state lists in `reauthentication.providers`, for a primary request too: the BFF begins, the browser goes
   * to the provider and comes back to the entry's return page, where a mounted dialog (or the asker, for a request
   * with `resume`) has the BFF hold the proof. A pending `run()` ends with the page. Default none.
   */
  reauthenticationProviders?: readonly string[];
  /** The visible name of a provider. Default: the id. */
  providerLabel?: (provider: string) => string;
  /** The ceremony operation that begins a provider's reauthentication. Default `/reauthentication/external/<id>/begin`. */
  providerPath?: (provider: string) => string;
  /** Opens the provider's address. Default `location.assign`. */
  navigate?: (url: string) => void;
  /** Called once the person verified, before the dialog closes; and after a provider verification came back and the BFF holds its proof. */
  onVerified?: () => void;
  /** Called when the dialog closed without a verification. */
  onCancel?: () => void;
  /** Content after the password input, for example a show/hide button; the input shows as text while `visible`. */
  passwordSuffix?: Snippet<[PasswordSuffixControl]>;
  class?: string;
}

export interface StepUpDialogApi {
  /**
   * Opens the dialog and answers `true` once the person verified, `false` when it closed without one. Concurrent calls
   * take turns. A request for the `primary` factor offers the password and the providers only. A request with
   * `purpose: 'accountChange'` (Tasselli 0.36) begins the step-up with that purpose and offers the methods that reach its
   * `accountChange.level`.
   */
  run(request?: Pick<StepUpRequest, 'factor' | 'resume' | 'methods' | 'originalRequestId' | 'purpose' | 'accountChange'>): Promise<boolean>;
  show(): void;
  close(): void;
}

export type AuthFlowMode = 'login' | 'email-link' | 'email-link-complete' | 'reset-request' | 'reset-complete' | 'oidc-return';

/** What the `header` and `footer` snippets of `AuthFlow` are given. */
export interface AuthFlowContext {
  /** The screen: the flow's mode, or `second-factor` while a login waits for it. */
  screen: AuthFlowMode | 'second-factor';
  /** The visible heading of the screen. */
  title: string;
  /** A request is running. */
  busy: boolean;
}

/** What the `providerRow` snippet of `AuthFlow` is given for each provider. */
export interface AuthFlowProviderContext {
  provider: string;
  label: string;
  /** Starts the provider's login: asks the BFF for the authorization address and goes there. */
  start: () => void;
  disabled: boolean;
}

/** What the `passwordSuffix` snippet of `AuthFlow`, `StepUpDialog`, `LinkPassword` and `ChangePassword` is given for each password field. */
export interface PasswordSuffixControl {
  /** The field: `password` (sign-in and step-up), `newPassword` (password reset, `LinkPassword`, `ChangePassword`) or `currentPassword` (`ChangePassword`). */
  name: string;
  /** The password shows as text. */
  visible: boolean;
  /** Shows the password, or hides it again. */
  toggle: () => void;
  setVisible: (visible: boolean) => void;
}

/** What an `AuthFlow` is busy with, as its `onBusyChange` says it. */
export type AuthFlowActivity = 'password' | 'passkey' | 'totp' | 'recovery' | 'email-link' | 'password-reset' | 'provider' | 'cancel';

export interface AuthFlowProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The screen. Bindable: the flow moves between its own screens (forgot password, email link) and tells the product. Default `login`. */
  mode?: AuthFlowMode;
  /** The authentication state the server read, so the first paint shows the right screen. The component reads the current one when it mounts. */
  initialState?: CeremonyAuthState;
  /** The code from an emailed link (`email-link-complete`, `reset-complete`), which the product reads from its URL fragment and then removes from the address bar. Bindable. */
  token?: string;
  /** The OIDC providers to offer, by id. */
  providers?: readonly string[];
  /** The visible name of a provider. Default: the id. */
  providerLabel?: (provider: string) => string;
  /** The ceremony operation that begins a provider's login (the product's `oidcBegin` entry). Default `/oidc/<id>/begin`. */
  providerPath?: (provider: string) => string;
  /** Offer the passkey login. Default true; it shows only where the browser supports WebAuthn. */
  passkeys?: boolean;
  /**
   * What the host accepts in the login field. With `email` the field is labelled "Email", the text of the
   * password reset names the email only, and a value without `@` is marked instead of sent, on every screen that asks
   * for a login. Default `username-or-email`.
   */
  loginIdentifier?: 'username-or-email' | 'email';
  /**
   * With the login field filled, the passkey button asks `/login/passkey/identifier` for options limited to that
   * person's passkeys (the BFF's `passkeyIdentifierLogin` entries), so a passkey the browser cannot offer by itself
   * signs in; with the field empty it signs in with a discoverable passkey as before. Default false.
   */
  passkeyByLogin?: boolean;
  /**
   * Offer the person's passkeys in the autofill of the login field, where the browser can. Every sign-in page that
   * loads then begins a passkey login on the backend, and again when its challenge expires. Default false.
   */
  passkeyAutofill?: boolean;
  /** Offer the email link. Default true. */
  emailLink?: boolean;
  /** Offer the password reset. Default true. */
  passwordReset?: boolean;
  /** The level of the heading, 1 to 6. Default 1. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /**
   * How many days the host remembers a device (its `RememberedFactor.Lifetime`, a whole number of days of 2 or more), for
   * the words of the checkbox the host's offer shows after a second-factor screen opens. The host's answer carries the
   * offer and where it counts, not the lifetime; without this the label names no duration.
   */
  rememberDays?: number;
  /** Opens the provider's address. Default `location.assign`. */
  navigate?: (url: string) => void;
  /** Called with the authenticated state once the person is signed in; the product navigates. */
  onSignedIn?: (state: CeremonyAuthState) => void;
  /**
   * Called when a login ends in `Authentication.AccountNotLinked`, with the
   * `provider` that has no account here and, when the host offers a registration, the handle the product's sign-up route takes.
   */
  onAccountNotLinked?: (params: Readonly<Record<string, string | number>> | undefined) => void;
  /**
   * Called when the flow gets busy, with what runs, and with `undefined` when it is idle again or goes away while busy.
   * Not called at mount. While the page leaves for a provider it stays `provider`.
   */
  onBusyChange?: (activity: AuthFlowActivity | undefined) => void;
  /** Content above the heading, for example a logo. */
  header?: Snippet<[AuthFlowContext]>;
  /** Replaces the button of one provider. */
  providerRow?: Snippet<[AuthFlowProviderContext]>;
  /** Content after each password input, for example a show/hide button; the input shows as text while `visible`. */
  passwordSuffix?: Snippet<[PasswordSuffixControl]>;
  /** Content below the screen, for example a link to sign up. */
  footer?: Snippet<[AuthFlowContext]>;
  class?: string;
}

/**
 * Where an `EmailConfirmation` stands: waiting for the person, confirmed, the link refused or missing, or `unknown`
 * when the BFF cannot say whether an earlier send confirmed it.
 */
export type EmailConfirmationOutcome = 'ready' | 'confirmed' | 'invalid' | 'unknown' | 'missing';

/** What the `header` and `footer` snippets of `EmailConfirmation` are given. */
export interface EmailConfirmationContext {
  outcome: EmailConfirmationOutcome;
  /** A request is running. */
  busy: boolean;
}

export interface EmailConfirmationProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The ceremony operation that redeems the link (the product's `emailConfirmation` entry). Default `/email-confirmation/complete`. */
  operation?: string;
  /**
   * The token of the link. Bindable. When empty at mount, the component reads it from the fragment (`#token=...`) and
   * removes the fragment from the address. It is sent only when the person presses the button, never on load.
   */
  token?: string;
  /** The fragment parameter that holds the token. Default `token`. */
  tokenParameter?: string;
  /** The product's strict check of the token's shape; a token it refuses reads as an invalid link and is never sent. */
  validateToken?: (token: string) => boolean;
  /** The level of the heading, 1 to 6. Default 1. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Called once the backend confirmed the address, with the answer's `value` (what the product's entry lets through). */
  onConfirmed?: (value: unknown) => void;
  /** Content above the heading, for example a logo. */
  header?: Snippet<[EmailConfirmationContext]>;
  /** Content below, for example the way to sign in once confirmed, or to ask for a new email once refused. */
  footer?: Snippet<[EmailConfirmationContext]>;
  class?: string;
}

/**
 * Where a `LinkPassword` stands: waiting for the password, saved, the link refused or missing, the write refused by
 * the backend (the link is spent), or `unknown` when the BFF cannot say whether an earlier send saved it.
 */
export type LinkPasswordOutcome = 'ready' | 'done' | 'invalid' | 'refused' | 'unknown' | 'missing';

/** What the `header` and `footer` snippets of `LinkPassword` are given. */
export interface LinkPasswordContext {
  outcome: LinkPasswordOutcome;
  /** A request is running. */
  busy: boolean;
}

export interface LinkPasswordProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The ceremony operation that takes the token and the password. Default `/password-reset/complete` (Tasselli's reset). */
  operation?: string;
  /** The name of the password in the body. Default `newPassword` (Tasselli's reset); `password` for a registration wire. */
  passwordField?: string;
  /** The token of the link. Bindable. When empty at mount, read from the fragment and removed from the address. */
  token?: string;
  /** The fragment parameter that holds the token. Default `token`. */
  tokenParameter?: string;
  /** The product's strict check of the token's shape; a token it refuses reads as an invalid link and is never sent. */
  validateToken?: (token: string) => boolean;
  /** The length rule shown as the hint. Default: read from `<apiBase>/password-policy` when the BFF answers it. */
  rule?: { min: number; max: number };
  /** The heading. Default `kit.link_password.title`. */
  title?: string;
  /** The level of the heading, 1 to 6. Default 1. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Called once the password is saved, with the answer's `value` (none for Tasselli's reset or a 204). */
  onDone?: (value: unknown) => void;
  /** Content above the heading, for example a logo. */
  header?: Snippet<[LinkPasswordContext]>;
  /** Content after the password input, for example a show/hide button; the input shows as text while `visible`. */
  passwordSuffix?: Snippet<[PasswordSuffixControl]>;
  /** Content below, for example the way to sign in, or to ask for new instructions. */
  footer?: Snippet<[LinkPasswordContext]>;
  class?: string;
}

/** What a password change did, as the host answers it. */
export interface ChangePasswordResult {
  /** The session could only change its password, and is now a full one. */
  restrictionLifted: boolean;
  /** The other sessions of the person ended. */
  otherSessionsRevoked: boolean;
}

export interface ChangePasswordProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The state the page already has, so that the server renders the right text. The component reads it again once mounted. */
  initialState?: CeremonyAuthState | undefined;
  /** The heading. Default `kit.change_password.title`. */
  title?: string;
  /** The level of the heading, 1 to 6. Default 2. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Called once the password is changed, for example to leave the page of a forced change. */
  onChanged?: (result: ChangePasswordResult) => void;
  /** Content after each password input, for example a show/hide button; `name` is `currentPassword` or `newPassword`. */
  passwordSuffix?: Snippet<[PasswordSuffixControl]>;
  class?: string;
}

/** A factor of the person, as `GET <apiBase>/factors` lists it. */
export interface SecurityFactor {
  id: string;
  name: string | null;
  method: string;
  createdAt: string;
  /** When it last completed a sign-in or a step-up (Tasselli 0.34); null when never, or not since that version. */
  lastUsedAt?: string | null;
}

/**
 * A live session of the person, as `GET <apiBase>/sessions` lists it (Tasselli 0.30). `loginInformation` is text the
 * client supplied at login: the panel shows it as text only, shortened.
 */
export interface SecuritySession {
  id: string;
  profile: string;
  createdAt: string;
  lastRefreshedAt: string;
  /** This browser's session. */
  current: boolean;
  /** A staff impersonation of this account; the staff member is never named. */
  impersonation: boolean;
  loginInformation: { userAgent: string | null; deviceName: string | null; clientVersion: string | null } | null;
}

/** What the `factorRow` snippet of `SecurityPanel` is given for each method in the list. */
export interface SecurityFactorContext {
  factor: SecurityFactor;
  /** The name to show: the factor's own, or its method's. */
  label: string;
  /** The method, in words. */
  method: string;
  /** When it was added, formatted in the browser. */
  added: string;
  /** When it was last used, formatted in the browser; undefined when the host does not say (Tasselli 0.34). */
  used?: string;
}

/** What the `actions` snippet of `SecurityPanel` is given: the ways to add a method the person can use now. */
export interface SecurityActionsContext {
  /** Starts adding an authenticator app; `undefined` when it cannot be added (not allowed, or one is set up). */
  addTotp: (() => void) | undefined;
  /** Starts adding a passkey; `undefined` when it cannot be added (not allowed, or no WebAuthn here). */
  addPasskey: (() => void) | undefined;
  /** With `recoveryReplacement`: starts replacing the lost authenticator app; `undefined` when it cannot be replaced here. */
  replaceTotp?: (() => void) | undefined;
  /** A request is running: the starts do nothing until it ends. */
  busy: boolean;
}

export interface SecurityPanelProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The state the server read. The panel reads the current one (and the factors) when it mounts. */
  initialState?: CeremonyAuthState;
  /** Draws the QR code of an authenticator enrollment (`data:image/...`). Default: the provider's `qr`; without one the secret and address are shown as text. */
  qr?: QrRenderer;
  /** Called after the person ended every session, this one included: the product leaves the signed-in area. */
  onSignedOut?: () => void;
  /** Called with the fresh state after a factor was added, renamed or removed, or the recovery codes were replaced. */
  onChanged?: (state: CeremonyAuthState | undefined) => void;
  /**
   * Show the sessions section: the live sessions from `GET <apiBase>/sessions` (Tasselli 0.30), each with its own sign
   * out, then sign out other sessions and sign out everywhere. Without the list (an older host) only the two buttons
   * show. Default true.
   */
  sessions?: boolean;
  /**
   * Show the recovery codes section and its row in the summary. `false` is for a product that does not offer the codes:
   * it only hides them. Codes a person already has keep working where the host accepts them. Default true.
   */
  recoveryCodes?: boolean;
  /**
   * Tasselli 0.32 and later: before an enrollment begins on a Primary session whose person can reauthenticate with a
   * password, ask the provider's step-up handler for that password (`factor: 'primary'`). The BFF sends the proof with
   * the begin, and Tasselli then raises the session to MultiFactor when the enrollment completes, so the person need
   * not sign in again. Closing the dialog starts no enrollment. A 0.31 host ignores the proof. Default false.
   */
  primaryProof?: boolean;
  /**
   * In a session opened with a recovery code, offer to replace the authenticator app the person lost. Left out, the state of
   * the host decides, from Tasselli 0.41. `true` is for an older host with
   * `AllowRecoveryFactorReplacement`, whose state does not say it: any other host refuses at the first step. `false` never offers it.
   */
  recoveryReplacement?: boolean;
  /**
   * Tasselli 0.33, with `primaryProof`: the providers whose reauthentication the BFF serves (`providerReauthentication`),
   * as given to `StepUpDialog`. A person the state lists no password for but one of these providers is asked too, and
   * proves the first factor there; the enrollment resumes when the page comes back. Default none.
   */
  reauthenticationProviders?: readonly string[];
  /** Offer to rename a method of the list, through `/factors/rename` (Tasselli 0.34), which the product serves like the other operations. Default false. */
  renameFactors?: boolean;
  /**
   * Offer "Remove" for this method. It hides the button only, and is no permission: the backend decides. Default: every
   * method.
   */
  canRemoveFactor?: (factor: SecurityFactor) => boolean;
  /** Formats the instants of the session list. Default: the provider's `formatInstant`, else the browser's `Intl`. */
  formatInstant?: InstantFormatter;
  /** The level of the section headings, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  /** The name of the text file the new recovery codes download as. Default (also for an empty name) `recovery-codes.txt`. */
  recoveryCodesFilename?: string;
  /** The product's name, on the first line of the recovery codes file (`kit.security.codes_file_app`). Default: that line is `kit.security.codes_title`. */
  appName?: string;
  /** The account as the person knows it (an email address, a user name), on the recovery codes file. Default: none. */
  account?: string;
  /** Replaces the line shown when the person has no method in the list. */
  empty?: Snippet;
  /** Replaces the name and details of one method in the list; the remove button and its confirmation stay the Kit's. */
  factorRow?: Snippet<[SecurityFactorContext]>;
  /** Replaces the buttons that start adding an authenticator app or a passkey. */
  actions?: Snippet<[SecurityActionsContext]>;
  /** Content after the last section, for example a product's own security rows. */
  extra?: Snippet;
  class?: string;
}

export type { EmailCodeFormat };

export interface EmailCodeInputProps extends Omit<HTMLInputAttributes, 'value' | 'class' | 'children' | 'id' | 'name' | 'type' | 'maxlength' | 'autocomplete' | 'inputmode' | 'oninput' | 'onpaste'> {
  label: string;
  /** Six digits (`numeric`, the default) or six characters of A-Z and 0-9 (`alphanumeric`): sets the keyboard and what typing keeps. */
  format?: EmailCodeFormat;
  /** The value as shown, grouped `123 456`. Bindable. */
  value?: string;
  /** The form field name. Default `code`. */
  name?: string;
  hint?: string;
  /** The message of a failed check. It is announced politely when it appears and marks the input invalid. */
  error?: string;
  /** Called on every change with the code characters typed so far, without the grouping space. */
  oncode?: (code: string) => void;
  class?: string;
}

/** A confirmation request as the BFF answers it (`EmailConfirmationRequested` of the BFF package): never the challenge id. */
export interface EmailCodeConfirmation {
  mode: 'link' | 'code';
  codeFormat?: EmailCodeFormat;
  expiresAt: string;
  resendAt: string;
}

/** What `emailConfirmationForm`'s `load` gives the page (the BFF package's `EmailConfirmationFormPage`). */
export interface EmailCodeFormPage {
  csrf: string;
  requestIds: { request: string; code: string };
  confirmation: EmailCodeConfirmation | null;
}

/** What an action of `emailConfirmationForm` answers (SvelteKit's `form`; the BFF package's `EmailConfirmationFormResult`). */
export interface EmailCodeFormResult {
  step: 'request' | 'code';
  value?: unknown;
  /** `retryAt` is the exact end of a wait, in milliseconds since the epoch; `retryAfterSeconds` stops at 300. */
  error?: { code: string; status: number; retryAfterSeconds?: number; retryAt?: number };
}

/**
 * Where an `EmailConfirmationCode` stands: nothing asked for yet (`start`), a code to type (`code`), a link to open
 * (`link`), `confirmed`, a challenge that can no longer confirm (`spent`: ask for a new code), or `unknown` when the
 * BFF cannot say whether an earlier send confirmed the address.
 */
export type EmailConfirmationCodeOutcome = 'start' | 'code' | 'link' | 'confirmed' | 'spent' | 'unknown';

/** What the `header` and `footer` snippets of `EmailConfirmationCode` are given. */
export interface EmailConfirmationCodeContext {
  outcome: EmailConfirmationCodeOutcome;
  /** A request is running. */
  busy: boolean;
}

export interface EmailConfirmationCodeProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The operations of the product's `emailConfirmationCode` entries. Defaults to the Kit's paths. */
  operations?: { request?: string; resend?: string; code?: string };
  /**
   * `emailConfirmationForm`'s `load` answer. It gives the forms their hidden token and request ids, so they work
   * without JavaScript, and the confirmation in progress, so a reload shows the code step again.
   */
  page?: EmailCodeFormPage;
  /** SvelteKit's `form` after a form action of `emailConfirmationForm` (a post without JavaScript). */
  form?: EmailCodeFormResult | null;
  /** The form actions. Default `?/request` and `?/code`. */
  actions?: { request?: string; code?: string };
  /** The heading. Default `kit.email_code.title`. */
  title?: string;
  /** The level of the heading, 1 to 6. Default 2. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Called once the backend confirmed the address, with the answer's `value` (`{ confirmed, address }`, or nothing for an already used one). */
  onConfirmed?: (value: unknown) => void;
  /** Content above the heading. */
  header?: Snippet<[EmailConfirmationCodeContext]>;
  /** Content below, for example a way back once confirmed. */
  footer?: Snippet<[EmailConfirmationCodeContext]>;
  class?: string;
}

export interface NotificationInboxProps {
  /** The feed of `createNotificationFeed`, started by the page or by a bell. The inbox shows its list while mounted. */
  feed: NotificationFeed;
  /** Origins (bare https) a link may name besides this page's origin, as in the BFF's `links.allowedOrigins`. Default none. */
  allowedOrigins?: readonly string[];
  /** Formats `createdAt`. Default: the provider's `formatInstant`, else the browser's `Intl` in the document language. */
  formatInstant?: InstantFormatter;
  /** The level of the inbox heading, 2 to 6. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5 | 6;
  /**
   * Offer to remove each notification from the inbox for good. Only with Tasselli 0.41 and the
   * `remove` route of the BFF mounted, which no answer says: elsewhere every removal is refused. Default false.
   */
  removable?: boolean;
  /** Called when the person follows a notification's link, after the item was marked read (the bell closes). */
  onFollow?: (item: NotificationItem) => void;
  /** Replaces the title and text of one item; the read state, the time and the buttons stay the Kit's. */
  item?: Snippet<[NotificationItem]>;
  class?: string;
}

export interface NotificationBellProps {
  /** The feed of `createNotificationFeed`. The bell starts it when it mounts and releases it when it goes. */
  feed: NotificationFeed;
  /** Origins (bare https) a link may name besides this page's origin. Default none. */
  allowedOrigins?: readonly string[];
  /** Formats `createdAt` in the open inbox. Default: the provider's `formatInstant`. */
  formatInstant?: InstantFormatter;
  /** The level of the inbox heading in the popover. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5 | 6;
  /** Offer to remove each notification, as in `NotificationInbox`. Default false. */
  removable?: boolean;
  /** Replaces the title and text of one item in the open inbox. */
  item?: Snippet<[NotificationItem]>;
  /** Bindable: the popover is open. */
  open?: boolean;
  class?: string;
}

export interface NotificationPreferencesProps {
  /** The BFF client. Default: the provider's `client` (the presentation client, which accepts the PUT the writes send). */
  client?: NotificationClient;
  /** The scope to edit first, sent as `?scope=`. Default none: the product's scope callback picks. */
  scope?: string;
  /** Called when the person picks another scope in the selector. */
  onScopeChange?: (scope: string) => void;
  /**
   * The person's directory time zone (an IANA name), which Tasselli uses for the digest hour and weekday. Shown next
   * to the time. Default `UTC`, what Tasselli uses when the directory has none.
   */
  timeZone?: string;
  /** The name of a type for the person, from the product's catalog. Default: the type key. */
  typeLabel?: (entry: NotificationTypePreference) => string | undefined;
  /** The name of a scope in the selector. Default: the label the backend answered. */
  scopeLabel?: (choice: NotificationScopeChoice) => string | undefined;
  /** The level of the section headings, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  /** Called after a setting was saved. */
  onChange?: () => void;
  class?: string;
}

export interface WebhookSubscriptionsProps {
  /** The BFF client. Default: the provider's `client` (the presentation client, which sends the PATCH and DELETE of these writes). */
  client?: WebhookClient;
  /** The scope to manage, sent as `?scope=`. Default none: the product's scope callback picks. */
  scope?: string;
  /** The name of an event type for the person, from the product's catalog. Default: the type key. */
  typeLabel?: (type: WebhookType) => string | undefined;
  /** Formats the instants. Default: the provider's `formatInstant`, else the browser's `Intl` in the document language. */
  formatInstant?: InstantFormatter;
  /** The level of the section heading, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  /** Called after a write succeeded: an endpoint added, edited, switched, deleted or recovered, a test, a verification sent or confirmed, a secret made or ended. */
  onChange?: () => void;
  /**
   * The BFF confirms the changes (`createWebhooks({ confirm: true })`, Tasselli 0.37 action confirmation): adding and
   * editing an endpoint, a new secret and a recovery across an address change go through a confirmable `ConfirmDialog`,
   * which shows the host's challenge, verifies it and sends the same write again. A change whose outcome the screen cannot
   * tell (already done, or an answer that went out and was lost) reads the list again and says so; a secret it did not
   * receive is never shown, and a new one is made with a rotation. A `client` given here must also be the BFF client of the
   * dialog (`state`, and `operation` for the verification), as the presentation client is. Default false.
   */
  confirm?: boolean;
  /**
   * The actions the screen leaves out, for a host or a product that does not offer them to this person. It is not an
   * authorization check: the BFF and the host answer a request for a hidden action as before. An action that a later
   * version adds shows until it is listed here. Default none.
   */
  hiddenActions?: readonly WebhookAction[];
  class?: string;
}

export interface WorkflowEditorProps {
  /** The BFF client. Default: the provider's `client` (the presentation client, which sends the PUT and DELETE of these writes). */
  client?: WorkflowClient;
  /** The scope to manage, sent as `?scope=`. Default none: the product's scope callback picks. */
  scope?: string;
  /** The kind of entity to open first. Default: the first one that the host answers. */
  kind?: string;
  /** The variant to open first. Default: the workflow of every variant without one of its own. */
  variant?: string;
  /** The name of a kind for the person. The host has only its key, which is the default. */
  kindLabel?: (kind: string) => string | undefined;
  /** The name of a permission. The host has only its id, which is the default. */
  permissionLabel?: (permission: string) => string | undefined;
  /** The name of a webhook type. The host has only its key, which is the default. */
  webhookLabel?: (type: string) => string | undefined;
  /** The description of a mark, a trigger or an action in the person's language. Default: the words of the code of the host. */
  describe?: (what: 'mark' | 'trigger' | 'action', key: string, description: string) => string | undefined;
  /** The language of the names in the lists and the diagram. Default: the document's. */
  locale?: string;
  /** Formats the instants. Default: the provider's `formatInstant`, else the browser's `Intl` in the document language. */
  formatInstant?: InstantFormatter;
  /** The level of the editor's heading, 2 to 4; its sections are one below. Default 2. */
  headingLevel?: 2 | 3 | 4;
  /** Called after a write succeeded: a workflow created, a draft saved or thrown away, a version published. */
  onChange?: () => void;
  /**
   * Called when there begins to be work that leaving would lose, and when there is none left, also as the editor goes away.
   * For a product that asks before a navigation; the browser's own question on closing the page needs nothing.
   */
  onDirty?: (dirty: boolean) => void;
  /**
   * The BFF confirms the publication (`createWorkflows({ confirm: true })`): it goes through a confirmable `ConfirmDialog`,
   * which shows the host's challenge, verifies it and sends the same write again. A `client` given here must then also be
   * the BFF client of the dialog, as the presentation client is. Default false.
   */
  confirm?: boolean;
  class?: string;
}

export interface WorkflowActionsProps {
  /**
   * What `IWorkflows.ViewAsync` returned, as the product's route answered it; `readWorkflowView` says which forms it takes.
   * Bindable: it follows a view that `onMove` or `onReload` answers. An answer that comes once another view took its place is
   * dropped, unless `item` and the state are the same, so give each entity a component of its own (`{#key}`).
   */
  view: unknown;
  /**
   * Makes the move through the product's own route. Answer the new view, or nothing when the product gives a new `view` or
   * an `onReload`. A rejection is explained; one for a missing step-up goes to the provider's handler, then the move is sent
   * once more. `from` is the state on the page: a transition from any state is allowed wherever the entity is now, so the
   * route compares the two to tell that somebody else moved it first. `reason` comes only from the
   * dialog of a transition with `canOverride`; with `item` a newer view may allow the transition meanwhile, and it still comes. It is
   * trimmed and of 1,000 characters at most: send it in the body, never in an address, for `IWorkflows.MoveAsync`.
   */
  onMove: (transition: WorkflowTransitionView, from: WorkflowState, reason?: string) => unknown | Promise<unknown>;
  /** Reads the view again and answers it. Called after a move that answered nothing, and after one that another person's move refused. */
  onReload?: () => unknown | Promise<unknown>;
  /**
   * The id of the entity. A move that waits for a step-up is sent afterwards only when the page still shows the same entity in
   * the same state. Without it any other `view` counts as another entity, also a newer one of the same.
   */
  item?: string | number;
  /** Locks the buttons, for example while a form of the page is being saved. */
  disabled?: boolean;
  /** Names the group for assistive technology, for example with the entity. Default: the catalog message `kit.workflows.actions_label`. */
  label?: string;
  class?: string;
}

/** Where a palette option comes from. */
export type PaletteSource = 'command' | 'result' | 'usage';

/** An item of the product's own: a place to go or an action to run, always offered and filtered by the text. */
export interface PaletteCommand {
  /** Unique in `commands`. */
  id: string;
  title: string;
  subtitle?: string;
  /** Other words that find the command. */
  keywords?: readonly string[];
  /** The keys that run it elsewhere (`Mod+K`, `g e`, see `/shortcuts`), drawn as `<kbd>` and named in `aria-keyshortcuts`. */
  shortcut?: string;
  /** Where it goes, for the product's `onselect`. */
  link?: string;
  /** What `onselect` records in the usage memory: a page or an action by its stable product key, never a URL. */
  usage?: { kind: 'page' | 'action'; id: string };
}

/** What the palette hands to `onselect`, and to the `item` snippet. */
export interface PaletteItem {
  source: PaletteSource;
  /** Unique in the list. */
  key: string;
  /** The id of the command, `{type}:{id}` of a search result, or the usage id. */
  id: string;
  title: string;
  subtitle: string | null;
  /** A relative path, or undefined for a command that has none. */
  link: string | undefined;
  /** The group the option sits under: a result's group id, or `frequent`, `recent` or `commands`. */
  group: string;
  shortcut: string | undefined;
  /** What to record in the usage memory when the person picks it. A result is a `record`. */
  usage: { kind: 'page' | 'action' | 'record'; id: string } | undefined;
}

/** The part of a search answer the palette reads: `createSearchClient(...).search` gives it. */
export interface PaletteSearchAnswer {
  results: ReadonlyArray<{ type: string; id: string; title: string; subtitle: string | null; link: string; group: string }>;
  incomplete: readonly string[];
}

/** The part of a usage list the palette reads: `createSearchClient(...).frequent` and `.recent` give it. */
export interface PaletteUsageList {
  items: ReadonlyArray<{ kind: 'page' | 'action' | 'record'; id: string; title: string; subtitle: string | null; link: string }>;
}

export interface CommandPaletteProps {
  /** Bindable: the palette is open. The product's opening shortcut (`/shortcuts`) sets it. */
  open?: boolean;
  /**
   * Searches the host. `signal` aborts when the text changes, the palette closes or the component goes away: pass it on
   * (`(text, signal) => client.search(text, { signal })`). Answer `undefined` when there is nothing to show. Called only for a
   * text of `minimumLength` characters or more. Without it the palette shows the commands only.
   */
  search?: (text: string, signal: AbortSignal) => Promise<PaletteSearchAnswer | undefined>;
  /** The person's frequent items, read once each time the palette opens. */
  frequent?: (signal: AbortSignal) => Promise<PaletteUsageList | undefined>;
  /** The person's recent items, read once each time the palette opens. Items already under "Frequently used" are left out. */
  recent?: (signal: AbortSignal) => Promise<PaletteUsageList | undefined>;
  commands?: readonly PaletteCommand[];
  /** The visible name of a result group. Default: the group id. */
  groupLabel?: (group: string) => string;
  /** The person chose an option; the palette closes. It navigates nowhere: use `item.link`. */
  onselect?: (item: PaletteItem) => void;
  /** A text shorter than this, after trimming, searches nothing. Default 2: the host's default. */
  minimumLength?: number;
  /** Replaces the content of one option; `active` is true for the highlighted one. */
  item?: Snippet<[PaletteItem, boolean]>;
  /** Replaces the empty state; the argument is the trimmed text. */
  empty?: Snippet<[string]>;
  /** Replaces the footer with the key hints. */
  footer?: Snippet;
  /** Replaces the heading of a group: its label and its key. */
  groupHeading?: Snippet<[string, string]>;
  class?: string;
}
