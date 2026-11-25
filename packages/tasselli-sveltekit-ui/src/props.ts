import type { Snippet } from 'svelte';
import type { HTMLInputAttributes } from 'svelte/elements';
import type { Toaster } from './toast.js';
import type { UiConfig } from './context.js';
import type { CeremonyAuthState, CeremonyClient } from './ceremony.js';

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
