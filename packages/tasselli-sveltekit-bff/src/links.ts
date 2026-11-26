// Emailed links whose token travels in the fragment (`#token=...`): the address a mail carries, the shapes a token may
// take, and the headers of the page the link opens. No imports: a page's universal load can use it without pulling the
// BFF into the browser bundle.

/**
 * Tasselli's one-time intent token, in its only canonical spelling: a 22-character base64url selector (16 bytes), a
 * dot and the 43-character base64url secret (32 bytes). The last character of each part carries unused bits that must
 * be zero, so it is one of `AQgw` and one of `AEIMQUYcgkosw048`. Tasselli 0.29 answers 500 instead of its uniform 400
 * for a token whose unused bits are set, so the Kit refuses those before the backend sees them.
 */
export const tasselliLinkToken = /^[A-Za-z0-9_-]{21}[AQgw]\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** A base64url token of exactly `length` characters, for example 43 for 32 random bytes. */
export function base64UrlToken(length: number): RegExp {
  if (!Number.isSafeInteger(length) || length < 16 || length > 512) throw new TypeError('length must be an integer from 16 to 512.');
  return new RegExp(`^[A-Za-z0-9_-]{${length}}$`);
}

/**
 * Headers for a page that takes a token from its link: no Referer leaves it, no cache keeps it and no search engine
 * lists it. Set them from the page's `load` with `setHeaders(linkPageHeaders)`.
 */
export const linkPageHeaders: Readonly<Record<string, string>> = Object.freeze({
  'referrer-policy': 'no-referrer',
  'cache-control': 'private, no-store',
  'x-robots-tag': 'noindex',
});

const localPath = /^\/(?:[A-Za-z0-9._~-]+\/?)*$/;
const tokenCharacters = /^[A-Za-z0-9._~-]{1,512}$/;
const parameterName = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * The absolute address of an emailed link: the configured public origin (pass `config(event)`, never a request
 * header), a local path, and the token in the fragment, which no browser sends to a server. Throws `TypeError` for an
 * origin that is not a bare HTTPS origin, a path that is not local, or a token or parameter that would need encoding.
 */
export function buildLink(settings: { readonly publicOrigin: string }, path: string, token: string, options: { parameter?: string } = {}): string {
  const parameter = options.parameter ?? 'token';
  let origin: URL;
  try {
    origin = new URL(settings.publicOrigin);
  } catch {
    throw new TypeError('publicOrigin is not a URL.');
  }
  if (origin.protocol !== 'https:' || origin.origin !== settings.publicOrigin) throw new TypeError('publicOrigin must be a bare HTTPS origin.');
  if (typeof path !== 'string' || !localPath.test(path) || path.includes('//')) throw new TypeError('path must be a local path.');
  if (typeof token !== 'string' || !tokenCharacters.test(token)) throw new TypeError('token must be 1 to 512 unreserved characters.');
  if (!parameterName.test(parameter)) throw new TypeError('parameter must be a lower-case name.');
  return `${origin.origin}${path}#${parameter}=${token}`;
}
