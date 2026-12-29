import type { RequestEvent } from '@sveltejs/kit';
import * as core from './core/elevation.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from './core/elevation.ts';

export interface ElevationOptions<Product> extends core.ElevationOptions<Product, RequestEvent> {}

export interface Elevation<Product> extends core.Elevation<Product, RequestEvent> {}

export const createElevation: <Product>(options: ElevationOptions<Product>) => Elevation<Product> = core.createElevation;
