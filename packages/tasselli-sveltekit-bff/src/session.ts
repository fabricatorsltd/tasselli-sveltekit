import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/session';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/session';

export interface SessionStrategy extends core.SessionStrategy<RequestEvent> {}

export interface SessionOptions<Product, State = unknown> extends core.SessionOptions<Product, State, RequestEvent> {}

export interface Session<Product, State = unknown> extends core.Session<Product, State, RequestEvent> {}

/**
 * Keeps the Tasselli session cookies in the sealed context: the browser never sees them. Accepts access, refresh,
 * client, context, continuation and reauthentication (Tasselli 0.33's provider reauthentication handoff), and the `cookies` set (by default the OIDC and runtime bridge cookies
 * `__Host-tasselli.oidc.*`, `__Host-tasselli.external.*` and the ASP.NET Core correlation and nonce cookies); any
 * other Set-Cookie is ignored.
 * Owns the `/auth/session/browser/*` routes and the authentication state route. Needs the context store settings
 * (`sealedContext: true` in the configuration).
 */
export const sealedContext: (options?: core.SealedContextOptions) => SessionStrategy = core.sealedContext;

export const createSession: <Product = null, State = unknown>(options: SessionOptions<Product, State>) => Session<Product, State> = core.createSession;
