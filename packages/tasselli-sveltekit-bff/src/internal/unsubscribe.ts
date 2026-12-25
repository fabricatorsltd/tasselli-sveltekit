import { oneAddress } from './client-address.ts';
import { safePath } from './target.ts';

// The one-click unsubscribe forwarder (RFC 8058) shared by the Node server wrapper and the unsubscribe Worker. A
// mailbox provider posts a form without the app's Origin, which SvelteKit refuses before any hook, so the request is
// served outside SvelteKit and forwarded to Tasselli's unsubscribe route. Only the method, the token path segment, the
// form's Content-Type and at most 8 KiB of body pass, with the BFF secret and the client address; never a cookie, a
// query string or another header. Every POST answers the same empty 200, except a 429 with Retry-After, so the answer
// tells nothing about the token. The path holds the token: nothing here logs it.

/** `u1.` + base64url(26-byte payload) + `.` + base64url(HMAC-SHA256): the token Tasselli signs (NT 9.6). */
export const unsubscribeTokenPattern = /^u1\.[A-Za-z0-9_-]{35}\.[A-Za-z0-9_-]{43}$/;
/** The largest body forwarded, multipart boundaries and headers included. */
export const unsubscribeBodyLimit = 8 * 1024;
export const unsubscribeTimeoutMs = 10_000;
export const defaultUnsubscribePrefix = '/notifications/unsubscribe/';

/** What a send function reports of the backend's answer. */
export interface UnsubscribeUpstreamAnswer {
  status: number;
  location: string | null;
  retryAfter: string | null;
}

/** Sends one request to the backend; rejects when it could not (network, timeout). */
export type UnsubscribeSend = (url: URL, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: Uint8Array<ArrayBuffer> }) => Promise<UnsubscribeUpstreamAnswer>;

export interface UnsubscribeRequest {
  method: string;
  pathname: string;
  search: string;
  contentType: string | null;
  /** Reads the body; undefined when it is larger than `unsubscribeBodyLimit`. */
  readBody: () => Promise<Uint8Array<ArrayBuffer> | undefined>;
  /** The connecting client as the platform names it; undefined when it cannot. */
  clientAddress: string | undefined;
}

export interface UnsubscribeTarget {
  prefix: string;
  upstream: string;
  /** The backend origin requests go to (for a binding, the origin it routes by). */
  origin: string;
  /** Origins that name the backend, which a redirect must never disclose. */
  backendOrigins: readonly string[];
  bffSecret: string;
  headers: { bffSecret: string; clientIp: string };
  /** The headers of `forwardPublicOrigin`, which needs a binding: the Node forwarder never has them. */
  forwarded?: Record<string, string>;
  send: UnsubscribeSend;
}

export interface UnsubscribeAnswer {
  status: 200 | 303 | 404 | 429;
  headers: Record<string, string>;
}

/** Throws `TypeError` unless the prefix is a local path that ends with a slash. */
export function checkUnsubscribePrefix(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.endsWith('/') || value === '/' || !safePath(value.slice(0, -1)) || value.includes('%')) {
    throw new TypeError(`${name} must be a path that starts and ends with a slash.`);
  }
  return value;
}

/** True when the path is under the prefix, whatever follows it: the forwarder answers every such request itself. */
export function underUnsubscribePrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix);
}

const formType = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\s*(?:;[\x20-\x7e]*)?$/i;
const retryAfterPattern = /^[0-9]{1,9}$/;

/**
 * The headers of every answer on the unsubscribe prefix, refusals and failures included: the path holds a token, so no
 * cache keeps it, no Referer leaves with it and no search engine lists it.
 */
export const unsubscribeAnswerHeaders: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'content-length': '0',
});

const answer = (status: UnsubscribeAnswer['status'], extra: Record<string, string> = {}): UnsubscribeAnswer => ({
  status,
  headers: { ...unsubscribeAnswerHeaders, ...extra },
});

// A redirect to the preferences page passes only as a local path or an https URL that does not name the backend.
function redirectTarget(location: string | null, origin: string, backendOrigins: readonly string[]): string | undefined {
  if (location === null || location.length > 2048 || /[\x00-\x20\x7f\\]/.test(location)) return undefined;
  if (location.startsWith('/')) return location.startsWith('//') ? undefined : location;
  try {
    const url = new URL(location);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    if (url.origin === new URL(origin).origin || backendOrigins.includes(url.origin)) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Answers one request under the prefix: forwards a well-formed one, refuses the rest with the same answer. */
export async function answerUnsubscribe(request: UnsubscribeRequest, target: UnsubscribeTarget): Promise<UnsubscribeAnswer> {
  const method = request.method.toUpperCase();
  const post = method === 'POST';
  if (!post && method !== 'GET' && method !== 'HEAD') return answer(404);
  const token = request.pathname.slice(target.prefix.length);
  const quiet = () => answer(post ? 200 : 404);
  if (request.search !== '' || !unsubscribeTokenPattern.test(token)) return quiet();
  if (request.clientAddress === undefined || request.clientAddress === '' || /[^\x21-\x7e]/.test(request.clientAddress)) {
    console.error('[unsubscribe] no client address: the request was not forwarded');
    return quiet();
  }
  const headers: Record<string, string> = { [target.headers.bffSecret]: target.bffSecret, ...target.forwarded };
  // Forwarded all the same: a person who unsubscribes must not be kept on the list by a proxy's setting.
  const address = oneAddress(request.clientAddress);
  if (address !== undefined) headers[target.headers.clientIp] = address;
  else console.warn("[unsubscribe] the client address is not one IP address: it is not sent, and the backend counts the request under the BFF's own address");
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (post) {
    const type = request.contentType;
    if (type === null || type.length > 256 || !formType.test(type)) return quiet();
    body = await request.readBody();
    if (body === undefined) return quiet();
    headers['Content-Type'] = type;
  }
  let upstream: UnsubscribeUpstreamAnswer;
  try {
    upstream = await target.send(new URL(target.upstream + token, target.origin), { method: post ? 'POST' : 'GET', headers, ...(body ? { body } : {}) });
  } catch {
    console.error('[unsubscribe] the backend could not be reached');
    return quiet();
  }
  if (upstream.status === 429) {
    const wait = upstream.retryAfter !== null && retryAfterPattern.test(upstream.retryAfter) ? upstream.retryAfter : '60';
    return answer(429, { 'retry-after': wait });
  }
  if (post) {
    if (upstream.status !== 200) console.error(`[unsubscribe] the backend answered ${upstream.status}`);
    return answer(200);
  }
  if (upstream.status === 303) {
    const location = redirectTarget(upstream.location, target.origin, target.backendOrigins);
    if (location !== undefined) return answer(303, { location });
  }
  return answer(404);
}

/** Reads a web body stream up to the limit; undefined past it (the rest is not read). */
export async function readLimitedStream(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      // The client went away mid-body: refused as any unreadable body is, with the uniform answer.
      return undefined;
    }
    const { done, value } = next;
    if (done) break;
    size += value.byteLength;
    if (size > unsubscribeBodyLimit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
