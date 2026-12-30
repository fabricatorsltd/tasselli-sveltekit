// The member under which the sealed strategy names its continuation cookie: what a provider's callback leaves for the
// sign-in to spend. It is a session cookie of the host, so `isBridgeCookie` does not count it, and the ceremonies tie it
// to the flow that came back. Kept off the public SessionStrategy.
export const continuationCookieName = Symbol('continuationCookieName');
