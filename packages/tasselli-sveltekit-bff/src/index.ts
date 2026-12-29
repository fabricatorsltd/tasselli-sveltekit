import type { RequestEvent } from '@sveltejs/kit';
import * as core from './core/index.ts';
import type { CeremoniesOptions } from './ceremonies.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from './core/index.ts';

export interface BffOptions<Product, State = unknown> extends core.BffOptions<Product, State, RequestEvent> {}

export interface Bff<Product, State = unknown> extends core.Bff<Product, State, RequestEvent> {}

export const createBff: <Product = null, State = unknown>(options: BffOptions<Product, State>) => Bff<Product, State> = core.createBff;
