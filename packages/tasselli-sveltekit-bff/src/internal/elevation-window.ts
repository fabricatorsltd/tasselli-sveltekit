import type { RequestEvent } from '@sveltejs/kit';
import type { KitContext } from '../context.ts';

/** Opens the window a file needs with the held proof, unless one is open; throws when there is none after it. */
export type OpenWindow = (event: RequestEvent, context: KitContext<any>) => Promise<void>;

// By the elevation whose strategy opens windows. Kept off the public Elevation, so a test double of it still fits.
export const elevationWindows = new WeakMap<object, OpenWindow>();

export const windowOpen = (context: { elevatedUntil?: number }): boolean => (context.elevatedUntil ?? 0) > Date.now();
