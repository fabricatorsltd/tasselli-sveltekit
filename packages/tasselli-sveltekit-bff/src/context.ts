import type { RequestEvent } from '@sveltejs/kit';
import * as core from './core/context.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from './core/context.ts';

export interface ContextOptions<Product> extends core.ContextOptions<Product, RequestEvent> {}

export interface ContextLayer<Product> extends core.ContextLayer<Product, RequestEvent> {}

export const createContextLayer: <Product = null>(options: ContextOptions<Product>) => ContextLayer<Product> = core.createContextLayer;
