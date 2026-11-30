import type { RequestEvent } from '@sveltejs/kit';

declare const deliveryAttestation: unique symbol;

/** A delivery attestation issued by the Kit for one dispatch attempt. */
export type NotDispatched = symbol & { readonly [deliveryAttestation]: true };

/**
 * A trusted send port. Return the supplied token only when this exact attempt never reached a network, binding or
 * queue and cannot do so later. Deliver the supplied request unchanged. Once handed off, return its Response or
 * surface its failure. Never catch a fetch, binding or queue failure and return the token.
 */
export type Dispatch = (url: URL, init: RequestInit, notDispatched: NotDispatched) => Response | NotDispatched | Promise<Response | NotDispatched>;

// Internal capability carried only by a held-proof elevation exchange.
export const retryUndispatchedElevation = Symbol('retryUndispatchedElevation');
export interface ElevationRetry {
  [retryUndispatchedElevation]?: () => boolean;
}

// Session-only guard, checked again after binding and credential preparation.
export const checkElevationReplay = Symbol('checkElevationReplay');
export interface ElevationReplayGuard {
  [checkElevationReplay]?: () => void;
}

/** Where and how one request reaches the backend: a base origin and a fetch (the global one, or a service binding). */
export interface Upstream {
  origin: string;
  fetch: typeof fetch;
  /** Reserved field for an optional trusted replacement for fetch on all requests to this target. */
  dispatch?: Dispatch;
}

/** The send port: the only way the Kit reaches the backend. */
export type Send = (event: RequestEvent) => Upstream;
