import type { BffEvent } from '../core/event.ts';
import type { KitContext } from '../core/context.ts';
import type { UpstreamResult } from '../core/transport.ts';

// A confirmable write of a product route outside the ceremony table (the webhook changes): the ceremonies run it with
// the table's own machinery (the context lock, the request id, an outcome-only receipt, the held challenge and the
// ticket), so `actionConfirmation()` verifies its challenge as any other. Kept off the public Ceremonies.

/** The write, built once on the server side: what the receipt digest and the held challenge are bound to. */
export interface ConfirmedWrite {
  method: 'POST' | 'PATCH';
  /** The upstream path and its query (with the leading `?`). */
  path: string;
  query: string;
  /** The JSON body as it is sent, byte for byte. */
  body: string;
}

export interface ConfirmedWrites<E extends BffEvent = BffEvent> {
  /** Whether the table has the verification entry (`actionConfirmation()`). */
  readonly verifies: boolean;
  /** Opens the browser's context under the lock the ceremonies hold. */
  withContext<T>(event: E, action: (context: KitContext<unknown>) => Promise<T>): Promise<T>;
  /** Sends the write: no answer is kept, only its outcome. */
  send(event: E, context: KitContext<unknown>, write: ConfirmedWrite): Promise<UpstreamResult>;
}

export const confirmedWrites = new WeakMap<object, ConfirmedWrites>();
