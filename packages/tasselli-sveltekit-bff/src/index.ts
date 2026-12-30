import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff';
import type { CeremoniesOptions } from './ceremonies.ts';

// The SvelteKit entry: the factory of the core bound to RequestEvent. The event of the core is not one of its names.

export interface BffOptions<Product, State = unknown> extends core.BffOptions<Product, State, RequestEvent> {}

export interface Bff<Product, State = unknown> extends core.Bff<Product, State, RequestEvent> {}

export const createBff: <Product = null, State = unknown>(options: BffOptions<Product, State>) => Bff<Product, State> = core.createBff;
