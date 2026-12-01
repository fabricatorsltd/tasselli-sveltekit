import type { RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import type { BffConfig } from './internal/settings.ts';
import type { Send } from './internal/send.ts';
import { createTransport, type TransportHeaderNames } from './transport.ts';

// A Tasselli host records honeypot hits in UseTasselliHoneypots, keyed by the client address UseBffClientIp
// authenticated. Behind a private binding the host never sees the decoy paths the public BFF serves, so the BFF
// repeats a hit to the host: a GET of the configured entry (never the requested path or query) through the transport,
// which sends the BFF secret and the client address the platform resolved. The forward is fire-and-forget, bounded and
// rate limited; the decoy answer never waits for it and never depends on it.

/** The paths `UseTasselliHoneypots` watches by default (Tasselli 0.29 and later). */
export const defaultHoneypotPaths: readonly string[] = Object.freeze([
  '/.env',
  '/.git/config',
  '/.git/HEAD',
  '/wp-admin*',
  '/wp-login.php',
  '/xmlrpc.php',
  '/phpmyadmin*',
  '/.aws/credentials',
  '/server-status',
  '/actuator/env',
]);

export interface HoneypotOptions {
  config: BffConfig;
  /** The send port of the transport, for example a Workers service or VPC binding. Defaults to the global fetch. */
  send?: Send;
  /** The transport's header names, when the host renamed them (`bffSecret`, `clientIp`, trace headers). */
  headers?: Partial<TransportHeaderNames>;
  /**
   * Exact paths, or prefixes ending in `*`, compared case-insensitively; an exact path ignores a trailing slash.
   * Defaults to `defaultHoneypotPaths`. Use the same list as the host's `HoneypotOptions.Paths`: the host records only
   * an entry it watches.
   */
  paths?: readonly string[];
  /** The answer for a decoy request. Defaults to the app's own answer (`resolve(event)`), as for any unknown path. */
  answer?: (event: RequestEvent, entry: string) => Response | Promise<Response>;
  /** Keeps the forward alive after the answer, for example `waitUntil` from `cloudflare:workers`. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Milliseconds before a forward is abandoned. Defaults to 5000. */
  timeoutMs?: number;
  /** Forwards in flight at once; a hit beyond them is not forwarded. Defaults to 4. */
  maxInFlight?: number;
  /** Forwards per minute across all sources. Defaults to 60. */
  maxPerMinute?: number;
  /** Forwards per source (an IPv4 address or an IPv6 /64) in `windowMs`. Defaults to 3 in 10 minutes. */
  perSource?: { limit: number; windowMs: number };
  /**
   * Called when a hit is not forwarded: `'address'` when the platform gave no single plain IP address (the host would
   * count the hit under the binding peer instead), `'limit'` when a limit refused it. Never called with visitor data.
   */
  onSkip?: (reason: 'address' | 'limit') => void;
  /** Sources tracked for `perSource`, least recently used evicted. Defaults to 10000. */
  maxTrackedSources?: number;
}

interface Entry {
  /** The entry as configured, the name the host reports. */
  name: string;
  /** The path sent to the host, which matches the same entry there. */
  forward: string;
  exact?: string;
  prefix?: string;
}

const segment = /^[A-Za-z0-9._~!$&'()*+,;=:@-]+$/;

function parseEntry(raw: string): Entry {
  const isPrefix = raw.endsWith('*');
  const path = isPrefix ? raw.slice(0, -1) : raw;
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path;
  const segments = trimmed.split('/').slice(1);
  if (
    !trimmed.startsWith('/') ||
    trimmed.length < 2 ||
    trimmed.length > 200 ||
    segments.some((part) => !segment.test(part) || part.includes('*') || part === '.' || part === '..')
  ) {
    throw new TypeError(`Honeypot path "${raw}" must be an absolute path of plain segments, or such a prefix ending in "*".`);
  }
  const lower = trimmed.toLowerCase();
  // The host compares a prefix as written and an exact path without its trailing slash; each forward matches there.
  return isPrefix ? { name: raw, forward: path, prefix: path.toLowerCase() } : { name: raw, forward: trimmed, exact: lower };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ipv4 = /^(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

/**
 * The address as one plain IPv4 or IPv6 literal (lowercase, IPv4-mapped IPv6 unwrapped), or undefined for anything the
 * host's `UseBffClientIp` would not take: a list, a zone id, a name, more than 45 characters.
 */
function plainAddress(address: string): string | undefined {
  if (address.length === 0 || address.length > 45 || /[%,\s/[\]]/.test(address)) return undefined;
  if (ipv4.test(address)) return address;
  if (!address.includes(':')) return undefined;
  let host: string;
  try {
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** The network a source counts under: an IPv4 address, or the /64 of an IPv6 address, the same networks the host counts. */
export function honeypotSource(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(':')) return address;
  const [head = '', tail] = address.split('%')[0]!.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return address;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * A handle that records hits on decoy paths and forwards each to the Tasselli host's honeypot middleware with the
 * real client address. Compose it after `createHandle`: `sequence(createHandle(...), createHoneypotHandle(...))`.
 * Invalid paths or limits throw at creation.
 */
export function createHoneypotHandle(options: HoneypotOptions): Handle {
  const entries = (options.paths ?? defaultHoneypotPaths).map(parseEntry);
  const limit = options.perSource?.limit ?? 3;
  const windowMs = options.perSource?.windowMs ?? 600_000;
  const maxInFlight = options.maxInFlight ?? 4;
  const maxPerMinute = options.maxPerMinute ?? 60;
  const maxTracked = options.maxTrackedSources ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  for (const [name, value] of Object.entries({ limit, windowMs, maxInFlight, maxPerMinute, maxTracked, timeoutMs })) {
    if (!Number.isInteger(value) || value < 1) throw new TypeError(`Honeypot option ${name} must be a positive integer.`);
  }
  const transport = createTransport({
    config: options.config,
    ...(options.send ? { send: options.send } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    routes: [...new Set(entries.map((entry) => entry.forward))].map((path) => ({ method: 'GET', path: new RegExp(`^${escape(path)}$`), bodyless: true })),
    // Nothing of the visitor beyond the address the host expects: no language, no zone.
    presentation: () => ({}),
    timeoutMs,
  });

  const sources = new Map<string, { start: number; count: number }>();
  // A slot frees when its forward settles, or once it is past the timeout: a runtime that cancels the forward after the
  // answer (Workers without waitUntil) may never settle it, and the handle must not stop forwarding for good.
  const inFlight = new Set<{ start: number }>();
  let tokens = maxPerMinute;
  let refilled = Date.now();

  function match(pathname: string): Entry | undefined {
    let path = pathname;
    try {
      path = decodeURIComponent(pathname);
    } catch {
      // Malformed escapes: matched as written.
    }
    const lower = path.toLowerCase();
    const exact = lower.length > 1 ? lower.replace(/\/+$/, '') : lower;
    return entries.find((entry) => (entry.exact !== undefined ? entry.exact === exact : lower.startsWith(entry.prefix!)));
  }

  // Whether this hit may be forwarded; spends the source's and the global allowance when it may.
  function admit(source: string): boolean {
    const now = Date.now();
    for (const slot of inFlight) if (now - slot.start > timeoutMs + 1_000) inFlight.delete(slot);
    if (inFlight.size >= maxInFlight) return false;
    tokens = Math.min(maxPerMinute, tokens + ((now - refilled) * maxPerMinute) / 60_000);
    refilled = now;
    if (tokens < 1) return false;
    let seen = sources.get(source);
    if (seen && now - seen.start >= windowMs) seen = undefined;
    if (seen && seen.count >= limit) return false;
    sources.delete(source);
    sources.set(source, seen ? { start: seen.start, count: seen.count + 1 } : { start: now, count: 1 });
    while (sources.size > maxTracked) sources.delete(sources.keys().next().value!);
    tokens -= 1;
    return true;
  }

  function skip(reason: 'address' | 'limit'): void {
    try {
      options.onSkip?.(reason);
    } catch {
      // The decoy answer never depends on the product's counter.
    }
  }

  function forward(event: RequestEvent, entry: Entry): void {
    // Fail closed: an address the host cannot take would be counted under the binding peer, so it is not sent.
    let address: string | undefined;
    try {
      address = plainAddress(event.getClientAddress());
    } catch {
      address = undefined;
    }
    if (address === undefined) return skip('address');
    if (!admit(honeypotSource(address))) return skip('limit');
    const slot = { start: Date.now() };
    inFlight.add(slot);
    let sent: Promise<unknown>;
    try {
      sent = transport.upstream(event, entry.forward, { method: 'GET' });
    } catch (error) {
      sent = Promise.reject(error);
    }
    // The host answers its own not-found; any answer or failure is the end of the forward.
    const done = sent.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      inFlight.delete(slot);
    });
    try {
      options.waitUntil?.(done);
    } catch {
      // A platform that refuses to extend the request leaves the forward to finish on its own.
    }
  }

  return async ({ event, resolve }) => {
    const entry = event.isSubRequest ? undefined : match(event.url.pathname);
    if (!entry) return resolve(event);
    forward(event, entry);
    return options.answer ? options.answer(event, entry.name) : resolve(event);
  };
}
