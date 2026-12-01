import it from './messages/it.json' with { type: 'json' };
import type { KitMessageKey } from './messages.js';

/**
 * The Italian translation of every `kit` key, as shipped in `messages/it.json`. Pass it as the `messages` source, or
 * copy the file into the product's catalog. A subpath of its own, so a product without Italian never bundles it.
 */
export const kitMessagesIt = Object.freeze({ ...(it satisfies Record<KitMessageKey, string>) }) as Readonly<Record<KitMessageKey, string>>;
