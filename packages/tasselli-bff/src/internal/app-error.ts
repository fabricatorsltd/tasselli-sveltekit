import type { ErrorField } from './field-errors.ts';

/** Where an error was decided: the BFF itself, or the backend answer it forwards. */
export type ErrorSource = 'bff' | 'backend';

/**
 * What the browser learns of a held action confirmation challenge (Tasselli 0.34): every member of the host's challenge
 * except its id, and the request id the write was first sent with, which names the held challenge for the verification
 * and the resume. Display text comes from the host after authorization; the Kit shows it as text, never as markup.
 */
export interface ActionChallengeView {
  originalRequestId: string;
  action: string;
  /** `required` (no usable ticket), `expired` (the ticket is spent or lapsed), `changed` (the state moved) or `stale` (the authentication is too old). */
  reason: 'required' | 'expired' | 'changed' | 'stale';
  resource: { kind: string; displayName: string };
  count: number;
  /** The phrase the person must type, or null when the action asks for none. */
  phrase: { text: string; caseSensitive: boolean } | null;
  /** The authentication the verification demands, or null when the session's own suffices. */
  assurance: { level: string; maximumAgeSeconds: number } | null;
  /** The step-up methods that meet it for this account: `primary`, `totp`, `passkey`, `deviceKeyApproval`. */
  methods: string[];
  attemptsLeft: number;
  expiresAt: string;
}

export interface AppErrorDetails {
  source?: ErrorSource;
  /** Seconds the browser should wait before retrying, capped at 300. */
  retryAfterSeconds?: number;
  /** The exact time (ms since the epoch) before which the backend refuses a retry, from Retry-After, at most a day ahead. */
  retryAt?: number;
  /** Optional values the message may name (a limit, a wait): short strings and finite numbers only. */
  params?: Readonly<Record<string, string | number>>;
  /** The person a bulk operation stopped at: a canonical lowercase Guid, from a route that declares it. */
  userId?: string;
  /** The fields of a validation error, from a route that declares it. */
  fields?: readonly ErrorField[];
  /** The held challenge a 403 `Bff.ActionConfirmationRequired` carries. */
  challenge?: Readonly<ActionChallengeView>;
}

// On every AppError, whatever copy of this module made it: `instanceof` knows its own copy only.
const appErrorMark = Symbol.for('tasselli.bff.AppError');

/** An error with a stable code (`Area.Reason`) and an HTTP status, answered to the browser as a JSON envelope. */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly source: ErrorSource;
  readonly retryAfterSeconds: number | undefined;
  readonly retryAt: number | undefined;
  readonly params: Readonly<Record<string, string | number>> | undefined;
  readonly userId: string | undefined;
  readonly challenge: Readonly<ActionChallengeView> | undefined;
  readonly fields?: readonly ErrorField[] | undefined;

  static {
    Object.defineProperty(this.prototype, appErrorMark, { value: true });
  }

  constructor(code: string, status = 400, details: AppErrorDetails = {}) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.source = details.source ?? 'bff';
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.retryAt = details.retryAt;
    this.params = details.params;
    this.userId = details.userId;
    this.challenge = details.challenge;
    this.fields = details.fields;
  }
}

/** Whether `error` is an AppError of this copy of the package or of another one in the process. */
export function isAppError(error: unknown): error is AppError {
  return typeof error === 'object' && error !== null && appErrorMark in error;
}
