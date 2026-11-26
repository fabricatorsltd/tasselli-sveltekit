// Takes the token of an emailed link from the address. The link carries it in the fragment (`#token=...`), which the
// browser never sends: not to the server, not in a Referer and not to a mail scanner's GET. Once read, the fragment
// leaves the address bar and the history entry, so a reload, a bookmark or a shared address does not carry it.

/** Reads `name` from the fragment of the current address and removes the fragment. Answers '' when there is none or on the server. */
export function takeLinkToken(name = 'token'): string {
  if (typeof window === 'undefined') return '';
  const fragment = window.location.hash.slice(1);
  if (!fragment) return '';
  const token = new URLSearchParams(fragment).get(name) ?? '';
  if (token) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  return token;
}
