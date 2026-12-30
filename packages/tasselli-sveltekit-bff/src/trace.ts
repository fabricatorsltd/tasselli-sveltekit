import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/trace';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/trace';

/**
 * Runs an optional read whose failure is swallowed, so it cannot change the visible id: the read sees its own copy
 * of the trace (same trace and span), and every other local still reaches the request's locals. The copy reaches
 * the read through its `event` argument only; code that calls `getRequestEvent()` sees the request's own trace.
 */
export const quietly: <T>(event: RequestEvent, read: (event: RequestEvent) => Promise<T>) => Promise<T | undefined> = core.quietly;
