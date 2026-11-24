/** Where an error was decided: the BFF itself, or the backend answer it forwards. */
export type ErrorSource = 'bff' | 'backend';

export interface AppErrorDetails {
  source?: ErrorSource;
  /** Seconds the browser should wait before retrying, capped at 300. */
  retryAfterSeconds?: number;
  /** Optional values the message may name (a limit, a wait): short strings and finite numbers only. */
  params?: Readonly<Record<string, string | number>>;
}

/** An error with a stable code (`Area.Reason`) and an HTTP status, answered to the browser as a JSON envelope. */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly source: ErrorSource;
  readonly retryAfterSeconds: number | undefined;
  readonly params: Readonly<Record<string, string | number>> | undefined;

  constructor(code: string, status = 400, details: AppErrorDetails = {}) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.source = details.source ?? 'bff';
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.params = details.params;
  }
}
