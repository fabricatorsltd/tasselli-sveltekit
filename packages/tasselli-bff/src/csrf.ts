import type { IdentityEvent, KitContext } from './core/context.ts';
import { AppError } from './internal/app-error.ts';

// CSRF strategies: how upstream writes prove they come from the browser the backend bound. The session functions
// (`/session`) mint a token through the session strategy's binding path, send it on writes, and rebind and retry once
// when the strategy recognises its own rejection.

export interface CsrfStrategy {
  /** Headers every upstream write carries (POST, PUT, PATCH, DELETE); reads carry none. */
  writeHeaders(context: KitContext<unknown>): HeadersInit | undefined;
  /** Whether a token is held that may still be sent; false makes the next bound call mint one. */
  current(context: KitContext<unknown>): boolean;
  /**
   * Takes the token a backend answer carries (the binding answer and every session grant). A missing token throws
   * 502 `Bff.InvalidBackendResponse` when `required`, else drops the held one so the next call mints again.
   */
  adopt(context: KitContext<unknown>, data: unknown, options: { required: boolean }): void;
  /** Whether an upstream failure is this strategy's rejection, recovered by minting a new token and one retry. */
  rejected(error: AppError): boolean;
  /** Drops the held token, for example when the backend binding changed. */
  forget(context: KitContext<unknown>): void;
  /** Called on every identity event, after the Kit's own clears. */
  identityEvent?(context: KitContext<unknown>, event: IdentityEvent): void;
}

/** The context fields the CSRF strategies own. */
export const csrfContextFields = Object.freeze(['backendCsrf', 'backendCsrfAt'] as const);

export interface TasselliSessionOptions {
  /** The header the token travels in. Defaults to `X-Session-CSRF`. */
  header?: string;
  /** Milliseconds a token is used before a new one is minted. Defaults to 25 minutes, under Tasselli's 30. */
  maxAgeMs?: number;
}

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const tokenPattern = /^[\x21-\x7e]{1,512}$/;

/**
 * The Tasselli session CSRF token: `csrfToken` of `/auth/session/browser/context` and of every grant, bound to the
 * client binding, sent on writes. A 403 `Authentication.CsrfRejected` (login, refresh, logout and the anonymous login
 * routes) is recovered once; a 401 `Authentication.InvalidSession` on a signed-in route is a lapsed session, which the
 * session functions refresh instead.
 */
export function tasselliSession(options: TasselliSessionOptions = {}): CsrfStrategy {
  const header = options.header ?? 'X-Session-CSRF';
  const maxAge = options.maxAgeMs ?? 25 * 60_000;
  if (!headerName.test(header)) throw new TypeError(`"${header}" is not a valid header name.`);
  if (!Number.isFinite(maxAge) || maxAge <= 0) throw new TypeError('maxAgeMs must be a positive number.');
  const forget = (context: KitContext<unknown>) => {
    delete context.backendCsrf;
    delete context.backendCsrfAt;
  };
  return Object.freeze({
    writeHeaders: (context: KitContext<unknown>) => (context.backendCsrf ? { [header]: context.backendCsrf } : undefined),
    current: (context: KitContext<unknown>) => !!context.backendCsrf && (context.backendCsrfAt ?? 0) > Date.now() - maxAge,
    adopt(context: KitContext<unknown>, data: unknown, { required }: { required: boolean }) {
      const token = (data as { csrfToken?: unknown } | null)?.csrfToken;
      if (typeof token === 'string' && tokenPattern.test(token)) {
        context.backendCsrf = token;
        context.backendCsrfAt = Date.now();
        return;
      }
      forget(context);
      if (required) throw new AppError('Bff.InvalidBackendResponse', 502);
    },
    rejected: (error: AppError) => error.status === 403 && error.code === 'Authentication.CsrfRejected',
    forget,
  });
}
