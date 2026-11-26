// Takes the token of an emailed link from the address. The link carries it in the fragment (`#token=...`), which the
// browser never sends: not to the server, not in a Referer and not to a mail scanner's GET. Once read, the fragment
// leaves the address bar and the history entry, so a reload, a bookmark or a shared address does not carry it.

let captured: { path: string; name: string; token: string } | undefined;

function readFragment(name: string): string {
  const fragment = window.location.hash.slice(1);
  if (!fragment) return '';
  const token = new URLSearchParams(fragment).get(name) ?? '';
  // Same entry, same history state (the router keeps its own data there), no fragment.
  if (token) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  return token;
}

/**
 * Takes the token at client boot, before the router starts: call it from `init` in `hooks.client.ts`. SvelteKit awaits
 * `init` before it reads the address, so `page.url` and anything the router keeps never hold the token. Only the pages
 * in `paths` (exact path names) are read; elsewhere a fragment is left alone. The token is held in memory for the
 * page's `takeLinkToken`, once. Does nothing on the server.
 */
export function captureLinkToken(options: { paths: readonly string[]; name?: string }): void {
  if (typeof window === 'undefined') return;
  const name = options.name ?? 'token';
  const path = window.location.pathname;
  if (!options.paths.includes(path)) return;
  const token = readFragment(name);
  if (token) captured = { path, name, token };
}

/**
 * The token of the link that opened this page: the one `captureLinkToken` took at boot for this path, else `name` read
 * from the fragment, which is then removed. Each token is answered once. Answers '' when there is none or on the server.
 * A token in the query is never read: it has already reached the server's logs.
 */
export function takeLinkToken(name = 'token'): string {
  if (typeof window === 'undefined') return '';
  const held = captured;
  captured = undefined;
  if (held && held.name === name && held.path === window.location.pathname) return held.token;
  return readFragment(name);
}
