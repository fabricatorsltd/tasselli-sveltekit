import type { BffEvent } from '../core/event.ts';
import type { KitContext } from '../core/context.ts';

/** Spends a held proof on the window a file needs; throws when none is open after it. */
export type OpenWindow<E extends BffEvent = BffEvent> = (event: E, context: KitContext<any>) => Promise<void>;

// By the elevation whose strategy opens windows. Kept off the public Elevation, so a test double of it still fits.
export const elevationWindows = new WeakMap<object, OpenWindow>();

/** Browser requests whose exchange was sent again after a lapsed session: their file goes at most once, as any such write. */
export const lapseResends = new WeakSet<Request>();

export const windowOpen = (context: { elevatedUntil?: number }): boolean => (context.elevatedUntil ?? 0) > Date.now();
