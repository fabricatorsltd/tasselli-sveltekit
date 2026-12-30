import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/context';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/context';

export interface ContextOptions<Product> extends core.ContextOptions<Product, RequestEvent> {}

export interface ContextLayer<Product> extends core.ContextLayer<Product, RequestEvent> {}

export const createContextLayer: <Product = null>(options: ContextOptions<Product>) => ContextLayer<Product> = core.createContextLayer;
