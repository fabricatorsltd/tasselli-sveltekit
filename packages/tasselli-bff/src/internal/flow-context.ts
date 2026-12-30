import type { BffEvent } from '../core/event.ts';
import type { KitContext } from '../core/context.ts';

// What the OIDC callback needs from the context layer and no product gets: the id a context is stored under, and
// opening a stored context by the id an OIDC flow cookie names, for a cross-site form_post that carries no context
// cookie. Kept off the public ContextLayer.
export interface FlowAccess<E extends BffEvent = BffEvent> {
  /** The browser id the context is stored under when the request ends (after a rotation, the new one). */
  id(context: KitContext<unknown>): string | undefined;
  /** The browser id the context was opened under, before any rotation of this request. */
  openedId(context: KitContext<unknown>): string | undefined;
  /**
   * Opens the stored context `id` without its cookie. A missing, expired or unreadable record, or one `admit` refuses
   * before anything else runs, answers 409 `Bff.FlowExpired`: nothing is created, stored or set.
   */
  open<T>(event: E, id: string, admit: (context: KitContext<unknown>) => boolean, action: (context: KitContext<unknown>) => Promise<T>): Promise<T>;
}

export const flowAccess = new WeakMap<object, FlowAccess>();
