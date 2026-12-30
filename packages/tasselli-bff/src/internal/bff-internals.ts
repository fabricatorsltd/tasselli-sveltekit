import type { BffEvent } from '../event.ts';
import type { Send } from './send.ts';
import type { RouteMatcher, TransportHeaderNames } from '../transport.ts';

// What the realtime gate, the notification routes and the route list of the web handler need from createBff and no product gets: the send port it was
// given, the bindings, the header names the transport uses and the upstream routes it accepts. Kept off the public Bff.
export interface BffInternals<E extends BffEvent = BffEvent> {
  send: Send<E> | undefined;
  bindings: ((event: E) => unknown) | undefined;
  headers: Readonly<TransportHeaderNames>;
  routes: readonly RouteMatcher[];
  /** Where `navigate` is served: the begin of a provider flow answers it to the browser. */
  navigatePath: string;
}

export const defaultNavigatePath = '/api/oidc/navigate';

export const bffInternals = new WeakMap<object, BffInternals>();
