// Browser helpers for calls to the product's own BFF. Requests carry the BFF CSRF token and a request id that stays
// the same when the same write is retried, so the BFF can tell a retry from a second write. Errors are typed and keep
// the trace id the BFF attached, to show as a reference.

export type ErrorSource = 'bff' | 'backend';

/** A failed call to the BFF, from its JSON error envelope. */
export class AppRequestError extends Error {
  readonly code: string;
  readonly source: ErrorSource;
  /** HTTP status, or 0 when no answer arrived. */
  readonly status: number;
  /** True when the write may have happened anyway: the network failed or the answer was cut off. */
  readonly outcomeUnknown: boolean;
  /** Seconds to wait before retrying, capped at 300. */
  readonly retryAfterSeconds: number | undefined;
  readonly traceId: string | undefined;
  readonly params: Readonly<Record<string, string | number>> | undefined;

  constructor(
    code: string,
    source: ErrorSource,
    status: number,
    details: { outcomeUnknown?: boolean; retryAfterSeconds?: number; traceId?: string; params?: Readonly<Record<string, string | number>> } = {},
  ) {
    super(code);
    this.name = 'AppRequestError';
    this.code = code;
    this.source = source;
    this.status = status;
    this.outcomeUnknown = details.outcomeUnknown ?? false;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.traceId = details.traceId;
    this.params = details.params;
  }
}

/** A 32-hex trace id, or undefined. */
export function traceCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) && !/^0+$/.test(value) ? value : undefined;
}

/** The trace id of a failed request, to show as its reference. */
export function errorReference(error: unknown): string | undefined {
  return error instanceof AppRequestError ? error.traceId : undefined;
}

const codePattern = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

function params(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([name, item]) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) && ((typeof item === 'number' && Number.isFinite(item)) || (typeof item === 'string' && item.length <= 100)))
    .slice(0, 8);
  return entries.length ? (Object.fromEntries(entries) as Record<string, string | number>) : undefined;
}

/** The typed error of a non-2xx answer. Error bodies are optional and never shown verbatim. */
export async function requestError(response: Response): Promise<AppRequestError> {
  let body: { code?: unknown; source?: unknown; traceId?: unknown; params?: unknown; retryAfterSeconds?: unknown } = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as typeof body;
  } catch {
    // Not JSON: the status speaks for itself.
  }
  const raw = response.headers.get('retry-after') ?? '';
  const retryAfterSeconds = /^[1-9][0-9]{0,8}$/.test(raw) ? Math.min(300, Number(raw)) : undefined;
  return new AppRequestError(
    typeof body.code === 'string' && codePattern.test(body.code) ? body.code : 'Bff.RequestRejected',
    body.source === 'backend' ? 'backend' : 'bff',
    response.status,
    {
      outcomeUnknown: response.status >= 500,
      retryAfterSeconds,
      traceId: traceCode(body.traceId) ?? traceCode(response.headers.get('x-trace-id')),
      params: params(body.params),
    },
  );
}

/**
 * Options for `createClient`. `post` uses Web Crypto (`crypto.subtle`, `randomUUID`), which browsers expose only in
 * secure contexts: HTTPS or localhost.
 */
export interface ClientOptions {
  /** The BFF API base. Defaults to `/api`; the state endpoint is `<apiBase>/state`. */
  apiBase?: string;
  /** Header names between browser and BFF. Default `X-App-CSRF` and `X-App-Request-ID`. */
  headers?: { csrf?: string; requestId?: string };
  /** How long the same write keeps its request id while it is retried. Defaults to 5 minutes. */
  requestIdLifetimeMs?: number;
  /** The fetch to use. Defaults to the global fetch, read on every call. */
  fetch?: typeof fetch;
}

export interface Client {
  /** Reads the BFF session state from `<apiBase>/state`. */
  readState<T>(): Promise<T>;
  /** A JSON read. */
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  /**
   * A JSON write with the CSRF token. Retrying the same path and body within the lifetime reuses the request id
   * until the BFF gives a definitive answer.
   */
  post<T>(path: string, csrf: string, body?: unknown): Promise<T>;
}

/** The JSON body, or undefined for 204 and other empty answers. */
async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;
  const text = await response.text();
  return text === '' ? undefined : JSON.parse(text);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createClient(options: ClientOptions = {}): Client {
  const apiBase = options.apiBase ?? '/api';
  const csrfHeader = options.headers?.csrf ?? 'X-App-CSRF';
  const requestIdHeader = options.headers?.requestId ?? 'X-App-Request-ID';
  const lifetime = options.requestIdLifetimeMs ?? 5 * 60_000;
  const call = (input: string, init: RequestInit) => (options.fetch ?? globalThis.fetch)(input, init); // kit-allow-global-fetch: browser calls to the BFF
  const pending = new Map<string, { id: string; expiresAt: number }>();

  async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await call(path, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AppRequestError('Bff.NetworkFailure', 'bff', 0);
    }
    if (!response.ok) throw await requestError(response);
    try {
      return (await readBody(response)) as T;
    } catch {
      throw new AppRequestError('Bff.InvalidResponse', 'bff', response.status);
    }
  }

  return {
    readState: <T>() => read<T>(`${apiBase}/state`),
    get: <T>(path: string, init?: { signal?: AbortSignal }) => read<T>(path, init?.signal),
    async post<T>(path: string, csrf: string, body: unknown = {}): Promise<T> {
      const serialized = JSON.stringify(body);
      const key = `${path}:${await sha256(serialized)}`;
      const now = Date.now();
      for (const [entry, value] of pending) if (value.expiresAt <= now) pending.delete(entry);
      const request = pending.get(key) ?? { id: crypto.randomUUID().replaceAll('-', ''), expiresAt: now + lifetime };
      pending.set(key, request);
      if (pending.size > 32) pending.delete(pending.keys().next().value!);
      let response: Response;
      try {
        response = await call(path, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [csrfHeader]: csrf, [requestIdHeader]: request.id },
          body: serialized,
        });
      } catch {
        throw new AppRequestError('Bff.NetworkFailure', 'bff', 0, { outcomeUnknown: true });
      }
      if (!response.ok) {
        const error = await requestError(response);
        // A refusal is definitive; a 5xx may have applied the write, so a retry keeps the same id.
        if (response.status < 500) pending.delete(key);
        throw error;
      }
      try {
        const result = (await readBody(response)) as T;
        pending.delete(key);
        return result;
      } catch {
        throw new AppRequestError('Bff.ResponseInterrupted', 'bff', response.status, { outcomeUnknown: true });
      }
    },
  };
}
