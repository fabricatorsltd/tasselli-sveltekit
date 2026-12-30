import type { ContextStore } from '../core/context.ts';
import { sha256Base64url } from './crypto.ts';

// The name a store sees for a browser's record: the SHA-256 of the browser id, in the shape of an id (43 characters of
// base64url). The id is the cookie, so it stays in the context layer: the names of a store, or of a copy of one, open
// nothing.
export const recordName = (browserId: string, prefix = ''): Promise<string> => sha256Base64url(prefix + browserId);

// The file store names a file by the SHA-256 of the key it gets, and so do its files from before the layer took the
// digest. For it, and for a namespace over it, the layer takes that same digest (with the namespace before the id) and
// gives it to `store`, the same store without a digest of its own: those files keep their names.
export const digestStores = new WeakMap<ContextStore, { store: ContextStore; prefix: string }>();
