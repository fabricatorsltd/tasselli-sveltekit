import type { RequestEvent } from '@sveltejs/kit';
import type { KitContext } from '../context.ts';

// What the session functions and the ceremonies need from the context layer and no product gets: the per-browser lock
// of this process. Kept off the public ContextLayer.
export interface ContextLock {
  /**
   * Runs `section` holding the browser's lock: first the context takes what other calls stored since it was opened,
   * and what the section changed is stored before the lock is released. Inside a call that already holds the lock,
   * runs `section` as it is.
   */
  exclusive<T>(event: RequestEvent, context: KitContext<unknown>, section: () => Promise<T>): Promise<T>;
  /** Opens the context holding the browser's lock for the whole action, whatever the request method. */
  withContext<T>(event: RequestEvent, action: (context: KitContext<unknown>) => Promise<T>): Promise<T>;
}

export const contextLocks = new WeakMap<object, ContextLock>();
