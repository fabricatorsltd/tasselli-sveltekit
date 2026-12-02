import type { RequestEvent } from '@sveltejs/kit';
import type { IdentityEvent, IdentityEventInfo, KitContext } from '../context.ts';

// What the realtime gate needs from the session functions and no product gets: a call after every identity event, so
// it can end the connections the browser opened before. Kept off the public Session.
export type IdentityListener = (event: RequestEvent, context: KitContext<unknown>, name: IdentityEvent, info: IdentityEventInfo) => void;

export const identityListeners = new WeakMap<object, Set<IdentityListener>>();
