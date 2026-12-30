// How long a store keeps one record after its write, when that is less than the store's own time. The context layer notes
// it for the sealed bytes it writes, and the Kit's stores look it up for the bytes they get. Kept off the public
// ContextStore: a store that wraps another one passes the bytes on, and a product's store keeps every record as it does.
export const recordLifetimes = new WeakMap<Uint8Array, number>();
