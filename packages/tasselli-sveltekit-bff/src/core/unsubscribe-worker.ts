import type { BffEvent } from './event.ts';
import { callLimit } from '../internal/call-limit.ts';
import { BffConfigurationError, type BffConfig } from '../internal/settings.ts';
import { defaultSend, forwardedHeaders } from '../internal/target.ts';
import {
  answerUnsubscribe,
  checkUnsubscribePrefix,
  defaultUnsubscribePrefix,
  readLimitedStream,
  unsubscribeBodyLimit,
  unsubscribeAnswerHeaders,
  unsubscribeTimeoutMs,
  type UnsubscribeSend,
} from '../internal/unsubscribe.ts';

// The one-click unsubscribe forwarder as a Worker module of its own (NT 9.6). adapter-cloudflare's generated Worker
// has no custom entry, and SvelteKit refuses a cross-site form POST without Origin before any hook, so the product
// deploys this Worker on a route for the unsubscribe prefix of its domain. It forwards through a service binding or
// to the backend origin, as the BFF's transport does.

export interface UnsubscribeWorkerOptions<E extends BffEvent = BffEvent> {
  /**
   * The BFF configuration, called with `{ platform: { env } }` for each request: the backend target and the BFF
   * secret are read from it (`bffConfigFromBindings({ bindings: (event) => event.platform?.env })`, or with the `env`
   * of `cloudflare:workers`).
   */
  config: BffConfig<E>;
  /** The public path prefix the mail's unsubscribe URL names. Default `/notifications/unsubscribe/`. */
  prefix?: string;
  /** The backend prefix of `MapTasselliNotificationUnsubscribe`. Default: the same as `prefix`. */
  upstream?: string;
  /** Returns the bindings where `BACKEND_BINDING` is found. Default: the Worker's `env`. */
  bindings?: (env: unknown) => unknown;
  /** The connecting client. Default `CF-Connecting-IP`, which Cloudflare sets on every request it serves. */
  clientAddress?: (request: Request) => string | undefined;
  /** The header names of `createBff({ headers })`, when the product renamed them. */
  headers?: { bffSecret?: string; clientIp?: string };
}

export interface UnsubscribeWorker {
  fetch(request: Request, env: unknown): Promise<Response>;
}

/**
 * The Worker's default export: `export default createUnsubscribeWorker({ config })`. Throws `TypeError` for an invalid
 * option. A POST under the prefix answers an empty 200 (or a 429 with Retry-After), a GET the backend's 303 to the
 * preferences page or 404; anything else 404. The token in the path is never logged.
 */
export function createUnsubscribeWorker<E extends BffEvent = BffEvent>(options: UnsubscribeWorkerOptions<E>): UnsubscribeWorker {
  if (!options || typeof options.config !== 'function') throw new TypeError('createUnsubscribeWorker needs config, the BFF configuration function.');
  const prefix = checkUnsubscribePrefix(options.prefix ?? defaultUnsubscribePrefix, 'prefix');
  const upstream = checkUnsubscribePrefix(options.upstream ?? prefix, 'upstream');
  const names = { bffSecret: options.headers?.bffSecret ?? 'X-Bff-Secret', clientIp: options.headers?.clientIp ?? 'X-Bff-Client-IP' };
  for (const name of Object.values(names)) if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new TypeError(`"${name}" is not a valid header name.`);
  const bindings = options.bindings ?? ((env: unknown) => env);
  const clientAddress = options.clientAddress ?? ((request: Request) => request.headers.get('cf-connecting-ip') ?? undefined);
  const config = options.config;

  return Object.freeze({
    async fetch(request: Request, env: unknown): Promise<Response> {
      const url = new URL(request.url);
      const post = request.method.toUpperCase() === 'POST';
      const empty = (status: number, headers: Readonly<Record<string, string>>) => new Response(null, { status, headers });
      if (!url.pathname.startsWith(prefix)) return empty(404, unsubscribeAnswerHeaders);
      // Only what the forwarder needs of an event: the platform for the configuration and the bindings.
      const event = { platform: { env }, locals: {} } as unknown as E;
      let settings;
      let target;
      try {
        settings = config(event);
        target = defaultSend(config, () => bindings(env))(event);
      } catch (error) {
        const why = error instanceof BffConfigurationError ? error.issues.join('; ') : error instanceof Error ? error.name : 'unknown';
        console.error(`[unsubscribe] invalid configuration: ${why}`);
        return empty(post ? 200 : 404, unsubscribeAnswerHeaders);
      }
      const send: UnsubscribeSend = async (address, init) => {
        const limit = callLimit(unsubscribeTimeoutMs, undefined);
        try {
          const response = await target.fetch(address, { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}), redirect: 'manual', signal: limit.signal });
          await response.body?.cancel().catch(() => undefined);
          return { status: response.status, location: response.headers.get('location'), retryAfter: response.headers.get('retry-after') };
        } finally {
          limit.release();
        }
      };
      const declared = request.headers.get('content-length');
      const answer = await answerUnsubscribe(
        {
          method: request.method,
          pathname: url.pathname,
          search: url.search,
          contentType: request.headers.get('content-type'),
          readBody: () => (declared !== null && Number(declared) > unsubscribeBodyLimit ? Promise.resolve(undefined) : readLimitedStream(request.body)),
          clientAddress: clientAddress(request),
        },
        {
          prefix,
          upstream,
          origin: target.origin,
          backendOrigins: [new URL(target.origin).origin, ...(settings.backend.origin === undefined ? [] : [new URL(settings.backend.origin).origin])],
          bffSecret: settings.bffSecret,
          headers: names,
          forwarded: forwardedHeaders(settings),
          send,
        },
      );
      return empty(answer.status, answer.headers);
    },
  });
}
