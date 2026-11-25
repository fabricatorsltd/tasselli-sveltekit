import type { Snippet } from 'svelte';
import type { HTMLInputAttributes } from 'svelte/elements';
import type { Toaster } from './toast.js';
import type { QrRenderer, UiConfig } from './context.js';
import type { CeremonyAuthState, CeremonyClient } from './ceremony.js';
import type { PreferencesApplier } from './preferences.js';
import type { AccessibilityOverrides, AccessibilityOwner, AccessibilityStorage, AccountPreferences } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';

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

export interface FieldProps extends Omit<HTMLInputAttributes, 'value' | 'class' | 'children' | 'id' | 'name' | 'type'> {
  label: string;
  name: string;
  type?: 'text' | 'email' | 'password' | 'tel' | 'url' | 'search' | 'number';
  value?: string;
  hint?: string;
  /** The message of a failed validation. It is announced politely when it appears and marks the input invalid. */
  error?: string;
  /** Content after the input inside the field, for example a button that reveals a password. */
  suffix?: Snippet;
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

interface DataTableBase<Row> {
  columns: readonly DataColumn[];
  rows: readonly Row[];
  /** A stable identity for each row. */
  key: (row: Row) => string;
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
  /** Called once the person verified, before the dialog closes. */
  onVerified?: () => void;
  /** Called when the dialog closed without a verification. */
  onCancel?: () => void;
  class?: string;
}

export interface StepUpDialogApi {
  /** Opens the dialog and answers `true` once the person verified, `false` when it closed without one. Concurrent calls take turns. */
  run(): Promise<boolean>;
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

export interface AuthFlowProps {
  /** The BFF client. Default: the provider's `client`. */
  client?: CeremonyClient;
  /** The screen. Bindable: the flow moves between its own screens (forgot password, email link) and tells the product. Default `login`. */
  mode?: AuthFlowMode;
  /** The authentication state the server read, so the first paint shows the right screen. The component reads the current one when it mounts. */
  initialState?: CeremonyAuthState;
  /** The code from an emailed link (`email-link-complete`, `reset-complete`), which the product reads from its URL. Bindable. */
  token?: string;
  /** The OIDC providers to offer, by id. */
  providers?: readonly string[];
  /** The visible name of a provider. Default: the id. */
  providerLabel?: (provider: string) => string;
  /** The ceremony operation that begins a provider's login (the product's `oidcBegin` entry). Default `/oidc/<id>/begin`. */
  providerPath?: (provider: string) => string;
  /** Offer the passkey login. Default true; it shows only where the browser supports WebAuthn. */
  passkeys?: boolean;
  /** Offer the email link. Default true. */
  emailLink?: boolean;
  /** Offer the password reset. Default true. */
  passwordReset?: boolean;
  /** The level of the heading, 1 to 6. Default 1. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Opens the provider's address. Default `location.assign`. */
  navigate?: (url: string) => void;
  /** Called with the authenticated state once the person is signed in; the product navigates. */
  onSignedIn?: (state: CeremonyAuthState) => void;
  /** Called when a login ends in `Authentication.AccountNotLinked`, with the handle the product's sign-up route takes. */
  onAccountNotLinked?: (params: Readonly<Record<string, string | number>> | undefined) => void;
  /** Content above the heading, for example a logo. */
  header?: Snippet<[AuthFlowContext]>;
  /** Replaces the button of one provider. */
  providerRow?: Snippet<[AuthFlowProviderContext]>;
  /** Content below the screen, for example a link to sign up. */
  footer?: Snippet<[AuthFlowContext]>;
  class?: string;
}

/** A factor of the person, as `GET <apiBase>/factors` lists it. */
export interface SecurityFactor {
  id: string;
  name: string | null;
  method: string;
  createdAt: string;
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
  /** Called with the fresh state after a factor was added or removed, or the recovery codes were replaced. */
  onChanged?: (state: CeremonyAuthState | undefined) => void;
  /** Show the sessions section (sign out other sessions, sign out everywhere). Default true. */
  sessions?: boolean;
  /** The level of the section headings, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  /** Content after the last section, for example a product's own security rows. */
  extra?: Snippet;
  class?: string;
}

export interface AccessibilityPanelProps {
  /** The product's account store (the port of `/accessibility`). With `owner` the preferences are saved to the account; without them they stay on the device. */
  account?: AccountPreferences | undefined;
  /** The signed-in person. Account values are kept and read back for this owner only. Create a new panel (`{#key}`) when it changes. */
  owner?: AccessibilityOwner | undefined;
  /** Applies the preferences live: the started `AccessibilityApplier` of the page. Without one the panel only edits and stores. */
  applier?: PreferencesApplier | undefined;
  /** The device store. Default: `createAccessibilityStorage(localStorage)` where `localStorage` works. */
  storage?: AccessibilityStorage | undefined;
  /** The preferences the server rendered, shown until the account or the device answers. */
  initial?: AccessibilityOverrides | undefined;
  /** The debounce of an account save in milliseconds. Default 600. */
  delay?: number;
  /** Called with the preferences after every change the person made and after the first read. */
  onChange?: (overrides: AccessibilityOverrides) => void;
  /** Called when the account says the session ended: the product leaves the signed-in state. */
  onUnauthenticated?: () => void;
  /** The level of the group headings, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  class?: string;
}
