/** Where an error was decided: the BFF itself, or the backend answer it forwards. */
export type ErrorSource = 'bff' | 'backend';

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
}

/** An error with a stable code (`Area.Reason`) and an HTTP status, answered to the browser as a JSON envelope. */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly source: ErrorSource;
  readonly retryAfterSeconds: number | undefined;
  readonly retryAt: number | undefined;
  readonly params: Readonly<Record<string, string | number>> | undefined;
  readonly userId: string | undefined;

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
  }
}
