import type { RequestEvent } from '@sveltejs/kit';
import type { Send } from './send.ts';
import type { TransportHeaderNames } from '../transport.ts';

// What the realtime gate needs from createBff and no product gets: the send port it was given, the bindings, and the
// header names the transport uses. Kept off the public Bff.
export interface BffInternals {
  send: Send | undefined;
  bindings: ((event: RequestEvent) => unknown) | undefined;
  headers: Readonly<TransportHeaderNames>;
}

export const bffInternals = new WeakMap<object, BffInternals>();
