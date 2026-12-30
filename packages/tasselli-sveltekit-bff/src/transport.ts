import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/transport';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/transport';

/** The send port: the only way the Kit reaches the backend. */
export type Send = core.Send<RequestEvent>;

export interface TransportOptions extends core.TransportOptions<RequestEvent> {}

export interface Transport extends core.Transport<RequestEvent> {}

/** Builds the transport for the product's routes. Invalid route matchers throw at creation. */
export const createTransport: (options: TransportOptions) => Transport = core.createTransport;

/**
 * The JSON answer for an error: `{ code, source, status, traceId }`, plus `retryAfterSeconds` (capped at 300),
 * `retryAt` (the exact deadline, ms since the epoch), `params`, `userId`, `fields` and `challenge` (a held action confirmation challenge) when set, with Retry-After.
 * A body the runtime stopped at its own limit (adapter-node's `BODY_SIZE_LIMIT`) answers 413 `Bff.InputTooLarge`. Unknown
 * errors answer 500 `Bff.Unexpected` without detail, and one line in the log gives the trace id, the error's class and
 * where it was thrown, never its message.
 */
export const errorResponse: (error: unknown, event: Pick<RequestEvent, 'locals'>) => Response = core.errorResponse;
