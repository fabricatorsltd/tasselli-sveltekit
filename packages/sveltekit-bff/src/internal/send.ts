import type { RequestEvent } from '@sveltejs/kit';

/** Where and how one request reaches the backend: a base origin and a fetch (the global one, or a service binding). */
export interface Upstream {
  origin: string;
  fetch: typeof fetch;
}

/** The send port: the only way the Kit reaches the backend. */
export type Send = (event: RequestEvent) => Upstream;
