import type { RequestEvent } from '@sveltejs/kit';
import * as core from './core/presence.ts';
import type { Bff } from './index.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from './core/presence.ts';

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Presence extends core.Presence<RequestEvent> {}

/**
 * The presence routes for one `createBff`. Throws `TypeError` at creation for an invalid `upstream` or stream option
 * and when the BFF's routes do not include `presenceRoutes(upstream)`.
 */
export const createPresence: <Product, State = unknown>(bff: Bff<Product, State>, options?: core.PresenceOptions) => Presence = core.createPresence;
