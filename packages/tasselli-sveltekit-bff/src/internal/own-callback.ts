// The own return address of a runtime provider (RFC 0031), without the public path base. The host tells it apart from the
// shared one, so it only ever comes from the address a request arrived on.
export const ownCallbackPath = '/auth/external/return/';
export const ownCallback = new RegExp(`^${ownCallbackPath}[0-9a-f]{64}$`);
/** The route a site mounts for all of them. */
export const ownCallbackRoute = `${ownCallbackPath}[address]`;
