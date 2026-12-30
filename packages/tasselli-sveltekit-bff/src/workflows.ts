import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/workflows';
import type { Bff } from './index.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/workflows';

export interface WorkflowsOptions<Product> extends core.WorkflowsOptions<Product, RequestEvent> {}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. Route parameters are `id` and, for `version`, `number`. */
export interface Workflows extends core.Workflows<RequestEvent> {}

/**
 * The workflow management routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an
 * invalid `upstream`, and when the BFF's routes do not include `workflowRoutes(upstream)`.
 */
export const createWorkflows: <Product, State = unknown>(bff: Bff<Product, State>, options: WorkflowsOptions<Product>) => Workflows = core.createWorkflows;
