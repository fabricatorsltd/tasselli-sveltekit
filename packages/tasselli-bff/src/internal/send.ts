import type { BffEvent } from '../core/event.ts';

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

// Allows one checked resend after a backend lapse, and tracks uncertain delivery of the elevation itself.
export const retryLapsedElevation = Symbol('retryLapsedElevation');
export const onAmbiguousElevation = Symbol('onAmbiguousElevation');
export const singleElevationWrite = Symbol('singleElevationWrite');
export interface ElevationRecovery {
  [retryLapsedElevation]?: () => void;
  [onAmbiguousElevation]?: () => void;
  [singleElevationWrite]?: true;
}

// Internal tag of a Kit session call, reported as `operation` to the transport's observer.
export const observedOperation = Symbol('observedOperation');
/** The Kit's own session calls the observer names: binding, sign-in completion, refresh, the step-up exchange, sign-out. */
export type UpstreamOperation = 'bind' | 'sign_in' | 'refresh' | 'step_up' | 'sign_out';
export interface ObservedOperation {
  [observedOperation]?: UpstreamOperation;
}

// Internal limit of one call, in ms, when it is shorter than the one of its route.
export const shortLimit = Symbol('shortLimit');
export interface ShortLimit {
  [shortLimit]?: number;
}

/** Where and how one request reaches the backend: a base origin and a fetch (the global one, or a service binding). */
export interface Upstream {
  origin: string;
  fetch: typeof fetch;
  /** Reserved field for an optional trusted replacement for fetch on all requests to this target. */
  dispatch?: Dispatch;
}

/** The send port: the only way the Kit reaches the backend. */
export type Send<E extends BffEvent = BffEvent> = (event: E) => Upstream;
