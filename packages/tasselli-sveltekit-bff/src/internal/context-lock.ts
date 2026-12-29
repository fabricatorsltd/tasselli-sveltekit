import type { BffEvent } from '../core/event.ts';
import type { KitContext } from '../core/context.ts';

// What the session functions and the ceremonies need from the context layer and no product gets: the per-browser lock
// of this process, and what the layer needs to know of the session. Kept off the public ContextLayer.
export interface ContextLock<E extends BffEvent = BffEvent> {
  /** Tells the layer how to find a session in a context, so the record of a browser without one is kept for hours only. */
  recognise(view: SessionView<E>): void;
  /** Tells the layer how long one call may hold the lock, so that a call waiting for it does not give up before. */
  waitAtLeast(milliseconds: number): void;
  /**
   * Runs `section` holding the browser's lock: first the context takes what other calls stored since it was opened,
   * and what the section changed is stored before the lock is released. Inside a call that already holds the lock,
   * runs `section` as it is.
   */
  exclusive<T>(event: E, context: KitContext<unknown>, section: () => Promise<T>): Promise<T>;
  /** Opens the context holding the browser's lock for the whole action, whatever the request method. */
  withContext<T>(event: E, action: (context: KitContext<unknown>) => Promise<T>): Promise<T>;
  /** A checkpoint that may wait until the next backend send (`flush`) or the end of the call. */
  stage(event: E, context: KitContext<unknown>): Promise<void>;
  /** Stores a staged checkpoint; the session calls it before every backend send. */
  flush(event: E, context: KitContext<unknown>): Promise<void>;
  /** Mints the id of the next rotation and warms its store beside the backend call that may lead to it. */
  prepareRotation(context: KitContext<unknown>): void;
  /**
   * Runs `task` once this call has stored its context and released the lock, before the caller gets its result. A call
   * whose context is not stored runs none. The task answers for its own failures.
   */
  afterStored(context: KitContext<unknown>, task: () => Promise<void>): void;
  /** Runs `task` when this call fails, also because its context could not be stored: its caller gets no result then. */
  onFailure(context: KitContext<unknown>, task: () => void): void;
  /**
   * This call only looks: what lapsed since the record was stored is no change by itself. Another process may be renewing
   * the session, and a write that only drops the lapsed credential would make its write lose.
   */
  onlyLooks(context: KitContext<unknown>): void;
  /** Marks the session ended in this call: its rotation is stored even when another process wrote the record meanwhile. */
  end(context: KitContext<unknown>): void;
}

export interface SessionView<E extends BffEvent = BffEvent> {
  signedIn(event: E, context: KitContext<unknown>): boolean;
  /** The backend cookie a browser holds before it signs in too, and gets again with its next call. */
  bindingCookie: string | undefined;
}

export const contextLocks = new WeakMap<object, ContextLock>();
