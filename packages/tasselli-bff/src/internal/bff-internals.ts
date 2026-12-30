import type { BffEvent } from '../core/event.ts';
import type { Send } from './send.ts';
import type { RouteMatcher, TransportHeaderNames } from '../core/transport.ts';

// What the realtime gate and the notification routes need from createBff and no product gets: the send port it was
// given, the bindings, the header names the transport uses and the upstream routes it accepts. Kept off the public Bff.
export interface BffInternals<E extends BffEvent = BffEvent> {
  send: Send<E> | undefined;
  bindings: ((event: E) => unknown) | undefined;
  headers: Readonly<TransportHeaderNames>;
  routes: readonly RouteMatcher[];
}

export const bffInternals = new WeakMap<object, BffInternals>();
