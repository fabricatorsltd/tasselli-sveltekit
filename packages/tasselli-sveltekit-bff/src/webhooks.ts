import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/webhooks';
import type { Bff } from './index.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/webhooks';

export interface WebhooksOptions<Product> extends core.WebhooksOptions<Product, RequestEvent> {}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. Route parameters are `id` and, for `expireSecret`, `secretId`. */
export interface Webhooks extends core.Webhooks<RequestEvent> {}

/**
 * The webhook management routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an
 * invalid `upstream`, and when the BFF's routes do not include `webhookRoutes(upstream)`.
 */
export const createWebhooks: <Product, State = unknown>(bff: Bff<Product, State>, options: WebhooksOptions<Product>) => Webhooks = core.createWebhooks;
