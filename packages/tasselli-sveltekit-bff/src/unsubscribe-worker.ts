import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/unsubscribe-worker';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/unsubscribe-worker';

export interface UnsubscribeWorkerOptions extends core.UnsubscribeWorkerOptions<RequestEvent> {}

/**
 * The Worker's default export: `export default createUnsubscribeWorker({ config })`. Throws `TypeError` for an invalid
 * option. A POST under the prefix answers an empty 200 (or a 429 with Retry-After), a GET the backend's 303 to the
 * preferences page or 404; anything else 404. The token in the path is never logged.
 */
export const createUnsubscribeWorker: (options: UnsubscribeWorkerOptions) => core.UnsubscribeWorker = core.createUnsubscribeWorker;
