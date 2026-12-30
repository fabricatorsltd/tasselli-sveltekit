import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/search';
import type { Bff } from './index.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/search';

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Search extends core.Search<RequestEvent> {}

/**
 * The search and usage routes for one `createBff`. Throws `TypeError` at creation for an invalid option and when the
 * BFF's routes do not include `searchRoutes(upstream)`, or `usageRoutes(usageUpstream)` unless `usage` is false.
 */
export const createSearch: <Product, State = unknown>(bff: Bff<Product, State>, options?: core.SearchOptions) => Search = core.createSearch;
