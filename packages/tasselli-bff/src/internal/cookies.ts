import type { BffCookieOptions, BffCookies } from '../event.ts';

// The cookies of one request for a server without a framework: what the browser sent, and what the request sets. A cookie
// goes out with `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/` unless the caller names another value.

const cookieName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const cookieValue = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
const cookiePath = /^\/[\x20-\x3a\x3c-\x7e]*$/;
const cookieDomain = /^\.?[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?$/i;
const sites: Readonly<Record<string, string>> = { true: 'Strict', strict: 'Strict', lax: 'Lax', none: 'None' };
const priorities: Readonly<Record<string, string>> = { low: 'Low', medium: 'Medium', high: 'High' };

// A percent sign is escaped too, so what is read back is what was set.
const encodeValue = (value: string) => (cookieValue.test(value) && !value.includes('%') ? value : encodeURIComponent(value));

function decodeValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// The error names the cookie, never its value.
function refuse(name: string, what: string): never {
  throw new TypeError(`Cookie "${name}": invalid ${what}.`);
}

function cookieLine(name: string, value: string, options: Partial<BffCookieOptions>): string {
  if (!cookieName.test(name)) refuse(name, 'name');
  const encoded = (options.encode ?? encodeValue)(value);
  if (!cookieValue.test(encoded)) refuse(name, 'value');
  const parts = [`${name}=${encoded}`];
  const { maxAge, domain, path = '/', expires, httpOnly = true, secure = true, partitioned, priority, sameSite = 'lax' } = options;
  if (maxAge !== undefined) {
    if (!Number.isSafeInteger(maxAge)) refuse(name, 'maxAge');
    parts.push(`Max-Age=${maxAge}`);
  }
  if (domain) {
    if (!cookieDomain.test(domain)) refuse(name, 'domain');
    parts.push(`Domain=${domain}`);
  }
  if (!cookiePath.test(path)) refuse(name, 'path');
  parts.push(`Path=${path}`);
  if (expires) {
    if (Number.isNaN(expires.getTime())) refuse(name, 'expires');
    parts.push(`Expires=${expires.toUTCString()}`);
  }
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (partitioned) parts.push('Partitioned');
  if (priority) parts.push(`Priority=${priorities[priority] ?? refuse(name, 'priority')}`);
  if (sameSite) parts.push(`SameSite=${sites[String(sameSite)] ?? refuse(name, 'sameSite')}`);
  return parts.join('; ');
}

const blank = (code: number) => code === 32 || code === 9;

/** Without the spaces and tabs around it. */
function trimmed(text: string): string {
  let [start, end] = [0, text.length];
  while (start < end && blank(text.charCodeAt(start))) start++;
  while (end > start && blank(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/** The cookies the browser sent. Of two with one name the first counts: browsers put the more specific path in front. */
function sentCookies(header: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals < 0) continue;
    const name = trimmed(pair.slice(0, equals));
    if (!found.has(name)) found.set(name, decodeValue(trimmed(pair.slice(equals + 1))));
  }
  return found;
}

interface Written {
  name: string;
  value: string;
  domain: string | undefined;
  path: string;
  gone: boolean;
  line: string;
}

/**
 * The `cookies` of an event, one object for the whole request, and the `Set-Cookie` lines it owes the response. Its methods
 * keep their state in this closure, so they work through a copy or an object derived from it.
 */
export function requestCookies(request: Request, url: URL): { cookies: BffCookies; lines(): string[] } {
  let sent: Map<string, string> | undefined;
  const written = new Map<string, Written>();
  const reaches = ({ domain, path }: Written) => {
    const host = domain?.replace(/^\./, '').toLowerCase();
    const folder = path.endsWith('/') ? path : `${path}/`;
    return (host === undefined || url.hostname === host || url.hostname.endsWith(`.${host}`)) && (url.pathname === path || url.pathname.startsWith(folder));
  };
  /** What this request would send now: the cookies of the browser, under those written since that reach its address. */
  const current = () => {
    const values = new Map((sent ??= sentCookies(request.headers.get('cookie') ?? '')));
    // The longest path last, so it wins.
    for (const { name, value, gone } of [...written.values()].filter(reaches).sort((a, b) => a.path.length - b.path.length)) {
      if (gone) values.delete(name);
      else values.set(name, value);
    }
    return values;
  };
  const set = (name: string, value: string, options: BffCookieOptions) => {
    const line = cookieLine(name, value, options);
    const domain = options.domain || undefined;
    const path = options.path ?? '/';
    written.set(`${domain ?? ''}${path}?${name}`, { name, value, domain, path, gone: options.maxAge === 0, line });
  };
  return {
    cookies: {
      get: (name) => current().get(name),
      getAll: () => [...current()].map(([name, value]) => ({ name, value })),
      set,
      delete: (name, options) => set(name, '', { ...options, maxAge: 0 }),
      serialize: (name, value, options) => cookieLine(name, value, options),
    },
    lines: () => [...written.values()].map(({ line }) => line),
  };
}
