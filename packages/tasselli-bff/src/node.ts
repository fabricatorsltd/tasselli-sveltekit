import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, type Agent as HttpAgent, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest, type Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BffConfig } from './config.ts';
import type { BffEvent } from './event.ts';
import { accessRefusalIn, mayRefuseAccess, refusalBodyBytes, refusalBodyMs } from './internal/access-refusal.ts';
import { withSignal } from './internal/request-signal.ts';
import {
  answerUnsubscribe,
  unsubscribeAnswerHeaders,
  checkUnsubscribePrefix,
  defaultUnsubscribePrefix,
  underUnsubscribePrefix,
  unsubscribeBodyLimit,
  unsubscribeTimeoutMs,
  type UnsubscribeSend,
} from './internal/unsubscribe.ts';
import { webForwarders } from './internal/web-forwarder.ts';
import type { NotificationHubConnector, NotificationHubSocket } from './notifications.ts';
import type { WebRoute } from './web.ts';

// Node-only: the upstream WebSocket of the realtime relay and of the server-sent event streams, and the forwarder of
// one-click unsubscribe requests, for the server of any framework on Node; and the listener for the handler of `/web`. No
// WebSocket library: the bytes are relayed.

/** The GUID of RFC 6455 section 1.3, appended to the key for `Sec-WebSocket-Accept`. */
export const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** The `Sec-WebSocket-Accept` value for a `Sec-WebSocket-Key`. */
export function websocketAccept(key: string): string {
  return createHash('sha1').update(key + websocketGuid).digest('base64');
}

/**
 * How the realtime relay reaches the backend over TLS: the options of `https.request`, or an agent. Required when the
 * BFF was given its own send port (`customSend`), whose transport the relay cannot use.
 */
export interface NodeRealtimeTls {
  ca?: string | Buffer | Array<string | Buffer>;
  cert?: string | Buffer | Array<string | Buffer>;
  key?: string | Buffer | Array<string | Buffer>;
  passphrase?: string;
  servername?: string;
  agent?: HttpsAgent | HttpAgent;
}

export interface UpstreamSocketOptions {
  /** The hub URL, `https:` or `http:`. */
  url: string | URL;
  /** The handshake headers; `Upgrade`, `Connection` and the key and version are added when absent. */
  headers: Readonly<Record<string, string>>;
  tls?: NodeRealtimeTls;
  timeoutMs: number;
  /** The subprotocol asked for, which the 101 must name; none by default. */
  protocol?: string;
}

/**
 * A 101 with a matching accept (the socket and the bytes that came with it), or the status (0: no answer), with `code` when
 * the refusal is the access policy's. Nothing else of a refused handshake's body is kept.
 */
export type UpstreamSocketResult = { status: 101; socket: Socket; head: Buffer; headers: IncomingHttpHeaders } | { status: number; code?: string };

// It stays on a relayed socket: a listener made inside a handshake would hold its request and headers.
const ignore = () => undefined;

/**
 * Opens a WebSocket handshake to the backend with `node:https` (or `node:http`) and its `upgrade` event; Node's global
 * fetch refuses an upgrade. Only a 101 with `Upgrade: websocket`, the accept for the key sent, the asked subprotocol
 * and no extension passes; anything else is closed here and answers 502. Also used by the server-sent event fallback.
 */
export function openUpstreamSocket(options: UpstreamSocketOptions): Promise<UpstreamSocketResult> {
  const url = new URL(options.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('The upstream socket needs an http or https URL.');
  const headers: Record<string, string> = { ...options.headers };
  const has = (name: string) => Object.keys(headers).some((item) => item.toLowerCase() === name);
  if (!has('upgrade')) headers.Upgrade = 'websocket';
  if (!has('connection')) headers.Connection = 'Upgrade';
  if (!has('sec-websocket-version')) headers['Sec-WebSocket-Version'] = '13';
  if (!has('sec-websocket-key')) headers['Sec-WebSocket-Key'] = randomBytes(16).toString('base64');
  const key = Object.entries(headers).find(([name]) => name.toLowerCase() === 'sec-websocket-key')![1];
  const { agent, ...tls } = options.tls ?? {};
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: UpstreamSocketResult) => {
      if (settled) {
        if ('socket' in result) result.socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const request = send(url, { method: 'GET', headers, ...(agent ? { agent } : {}), ...(url.protocol === 'https:' ? tls : {}) });
    let timer = setTimeout(() => {
      request.destroy();
      settle({ status: 0 });
    }, options.timeoutMs);
    // The status of a refusal whose body is being read: it stands whatever becomes of the body.
    let refused = 0;
    request.on('response', (answer) => {
      refused = answer.statusCode ?? 0;
      const finish = (code?: string) => {
        settle({ status: refused, ...(code === undefined ? {} : { code }) });
        request.destroy();
      };
      answer.on('error', () => finish());
      if (!mayRefuseAccess(refused)) {
        answer.resume();
        return finish();
      }
      clearTimeout(timer);
      timer = setTimeout(finish, refusalBodyMs);
      const chunks: Buffer[] = [];
      let size = 0;
      answer.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > refusalBodyBytes) return finish();
        chunks.push(chunk);
      });
      answer.on('end', () => finish(accessRefusalIn(refused, Buffer.concat(chunks).toString('utf8'))));
    });
    request.on('upgrade', (answer: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on('error', ignore);
      const protocol = answer.headers['sec-websocket-protocol'];
      if (
        answer.statusCode !== 101 ||
        answer.headers.upgrade?.toLowerCase() !== 'websocket' ||
        answer.headers['sec-websocket-accept'] !== websocketAccept(key) ||
        answer.headers['sec-websocket-extensions'] !== undefined ||
        protocol !== options.protocol
      ) {
        socket.destroy();
        settle({ status: 502 });
        return;
      }
      settle({ status: 101, socket, head, headers: answer.headers });
    });
    request.on('error', () => settle({ status: refused }));
    request.end();
  });
}

/**
 * The upstream of the notification stream on Node (`createNotifications(bff, { stream: { connect } })`): the hub
 * handshake through `openUpstreamSocket`, then client WebSocket frames over the socket. `tls` as for `realtime.tls`;
 * needed when the BFF has its own send port, which the stream cannot use.
 */
export function nodeHubConnector(options: { tls?: NodeRealtimeTls } = {}): NotificationHubConnector {
  return async (request) => {
    const answer = await openUpstreamSocket({ url: request.url, headers: request.headers, timeoutMs: request.timeoutMs, ...(options.tls ? { tls: options.tls } : {}) });
    if (!('socket' in answer)) return answer;
    return { status: 101, socket: clientFrames(answer.socket, answer.head) };
  };
}

// The largest message the framer assembles; the hub client caps a message at 64 KiB itself.
const maxFramedBytes = 1 << 20;

// RFC 6455 as a client: masked frames out; unmasked text frames in, with continuations, pings answered with pongs, a
// close answered and ended. A binary frame, a masked server frame or an oversized message ends the socket.
function clientFrames(socket: Socket, head: Buffer): NotificationHubSocket {
  const textListeners: Array<(text: string) => void> = [];
  // Messages that arrive before a listener is registered are kept for the first one.
  const early: string[] = [];
  const closeListeners: Array<() => void> = [];
  let buffer: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let closed = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const frame = (opcode: number, payload: Buffer) => {
    const mask = randomBytes(4);
    const length = payload.length;
    const header = length < 126 ? Buffer.from([0x80 | opcode, 0x80 | length]) : length < 65_536 ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff]) : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), (() => {
      const size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(length));
      return size;
    })()]);
    const masked = Buffer.alloc(length);
    for (let index = 0; index < length; index++) masked[index] = payload[index]! ^ mask[index % 4]!;
    return Buffer.concat([header, mask, masked]);
  };
  const notify = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
  };
  const end = () => {
    socket.destroy();
    notify();
  };
  // A close frame, then the socket ends; it is destroyed if the hub does not finish the close in a second.
  const closeWith = (code: number) => {
    if (closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    if (socket.writable) socket.write(frame(8, payload));
    socket.end();
    setTimeout(() => socket.destroy(), 1_000).unref();
    notify();
  };
  const read = (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (!closed && buffer.length >= 2) {
      const first = buffer[0]!;
      const second = buffer[1]!;
      const opcode = first & 0x0f;
      if (second & 0x80) return closeWith(1002);
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(maxFramedBytes)) return closeWith(1009);
        length = Number(big);
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) {
        if (socket.writable) socket.write(frame(8, Buffer.from(payload.subarray(0, 2))));
        return end();
      }
      if (opcode === 9) {
        if (socket.writable) socket.write(frame(10, Buffer.from(payload)));
        continue;
      }
      if (opcode === 10) continue;
      if (opcode !== 1 && opcode !== 0) return closeWith(1003);
      if (opcode === 1 && fragments.length) return closeWith(1002);
      if (opcode === 0 && !fragments.length) return closeWith(1002);
      fragmentBytes += payload.length;
      if (fragmentBytes > maxFramedBytes) return closeWith(1009);
      fragments.push(Buffer.from(payload));
      if (!(first & 0x80)) continue;
      const whole = Buffer.concat(fragments);
      fragments = [];
      fragmentBytes = 0;
      let text: string;
      try {
        text = decoder.decode(whole);
      } catch {
        return closeWith(1007);
      }
      if (textListeners.length) for (const listener of textListeners) listener(text);
      else early.push(text);
    }
  };
  socket.setNoDelay(true);
  socket.on('data', read);
  socket.on('end', end);
  socket.on('close', end);
  socket.on('error', end);
  if (head.length) queueMicrotask(() => read(head));
  return {
    send(text) {
      if (!closed && socket.writable) socket.write(frame(1, Buffer.from(text)));
    },
    close() {
      closeWith(1000);
    },
    onText(listener) {
      textListeners.push(listener);
      for (const text of early.splice(0)) listener(text);
    },
    onClose(listener) {
      closeListeners.push(listener);
      if (closed) listener();
    },
  };
}

/** The one-click unsubscribe forwarder of a Node server. */
export interface NodeUnsubscribeOptions<E extends BffEvent = BffEvent> {
  /**
   * The BFF configuration, as `createBff` gets it (`bffConfigFromEnv()` from `/config/node`): the backend origin and
   * the BFF secret are read from it. A backend binding cannot be used on Node.
   */
  config: BffConfig<E>;
  /** The public path prefix the mail's unsubscribe URL names. Default `/notifications/unsubscribe/`. */
  prefix?: string;
  /** The backend prefix of `MapTasselliNotificationUnsubscribe`. Default: the same as `prefix`. */
  upstream?: string;
  /** TLS or agent options to reach the backend. The forwarder does not use the send port of `createBff`. */
  tls?: NodeRealtimeTls;
  /** The header names of `createBff({ headers })`, when the product renamed them. */
  headers?: { bffSecret?: string; clientIp?: string };
}

export interface NodeUnsubscribeForwarder {
  /** Whether the path of the request is under the prefix: only then `forward` may answer it. */
  takes(req: IncomingMessage): boolean;
  /** Answers the request and closes its connection. The token in the path is never logged. */
  forward(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

interface UnsubscribeSettings {
  prefix: string;
  upstream: string;
  names: { bffSecret: string; clientIp: string };
}

/** Throws `TypeError` for options `nodeUnsubscribeForwarder` refuses, without reading the configuration. */
export function checkNodeUnsubscribeOptions<E extends BffEvent = BffEvent>(options: NodeUnsubscribeOptions<E>): void {
  unsubscribeSettings(options);
}

function unsubscribeSettings<E extends BffEvent>(options: NodeUnsubscribeOptions<E>): UnsubscribeSettings {
  if (!options || typeof options.config !== 'function') throw new TypeError('unsubscribe.config must be the BFF configuration function.');
  const prefix = checkUnsubscribePrefix(options.prefix ?? defaultUnsubscribePrefix, 'unsubscribe.prefix');
  const upstream = checkUnsubscribePrefix(options.upstream ?? prefix, 'unsubscribe.upstream');
  const names = { bffSecret: options.headers?.bffSecret ?? 'X-Bff-Secret', clientIp: options.headers?.clientIp ?? 'X-Bff-Client-IP' };
  for (const name of Object.values(names)) if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new TypeError(`"${name}" is not a valid header name.`);
  return { prefix, upstream, names };
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function readNodeBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > unsubscribeBodyLimit) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (value: Uint8Array<ArrayBuffer> | undefined) => {
      clearTimeout(timer);
      req.removeAllListeners('data');
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), unsubscribeTimeoutMs);
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > unsubscribeBodyLimit) return finish(undefined);
      chunks.push(chunk);
    });
    req.on('end', () => finish(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', () => finish(undefined));
  });
}

function nodeSend(tls: NodeRealtimeTls | undefined): UnsubscribeSend {
  const { agent, ...options } = tls ?? {};
  return (url, init) =>
    new Promise((resolve, reject) => {
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const headers = { ...init.headers, ...(init.body ? { 'Content-Length': String(init.body.byteLength) } : {}) };
      const request = send(url, { method: init.method, headers, ...(agent ? { agent } : {}), ...(url.protocol === 'https:' ? options : {}) });
      const timer = setTimeout(() => request.destroy(new Error('timeout')), unsubscribeTimeoutMs);
      const one = (value: string | string[] | undefined) => (typeof value === 'string' ? value : null);
      request.on('response', (answer) => {
        clearTimeout(timer);
        answer.resume();
        resolve({ status: answer.statusCode ?? 0, location: one(answer.headers.location), retryAfter: one(answer.headers['retry-after']) });
      });
      request.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      request.end(init.body);
    });
}

/**
 * Forwards one-click unsubscribe requests to the backend. Call `forward` for the requests it `takes`, before the framework
 * sees them: a mailbox provider posts a form without the app's Origin. `clientAddress` answers the address of the
 * client, which the backend limits by, or undefined when it is not known; it is required, and no header is trusted without
 * it. Throws for an invalid option, for a configuration that cannot be used and for a backend binding.
 */
export function nodeUnsubscribeForwarder<E extends BffEvent = BffEvent>(options: NodeUnsubscribeOptions<E>, clientAddress: (req: IncomingMessage) => string | undefined): NodeUnsubscribeForwarder {
  unsubscribeSettings(options);
  if (typeof clientAddress !== 'function') throw new TypeError('nodeUnsubscribeForwarder needs clientAddress, the function that answers the address of the client.');
  const { prefix, answer } = unsubscribeAnswers(options);
  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    // The forwarder answers before the body may be read in full: the connection is not reused.
    res.shouldKeepAlive = false;
    const { status, headers } = await answer(
      () => ({ url: new URL(req.url ?? '/', 'http://localhost'), contentType: req.headers['content-type'] ?? null, readBody: () => readNodeBody(req), clientAddress: clientAddress(req) }),
      (req.method ?? 'GET').toUpperCase(),
      { req },
    );
    if (res.headersSent) return;
    res.writeHead(status, headers);
    res.end();
  };
  return Object.freeze({ takes: (req: IncomingMessage) => underUnsubscribePrefix(requestPath(req), prefix), forward });
}

interface UnsubscribeSource {
  url: URL;
  contentType: string | null;
  readBody: () => Promise<Uint8Array<ArrayBuffer> | undefined>;
  clientAddress: string | undefined;
}

/** What answers a request under the prefix, whatever server it came through. Throws as `nodeUnsubscribeForwarder` does. */
function unsubscribeAnswers<E extends BffEvent>(options: NodeUnsubscribeOptions<E>) {
  const { prefix, upstream, names } = unsubscribeSettings(options);
  const send = nodeSend(options.tls);
  let checked: ReturnType<BffConfig<E>>;
  try {
    checked = options.config({ platform: undefined } as Pick<E, 'platform'>);
  } catch (error) {
    throw new TypeError(`unsubscribe.config is invalid: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  if (checked.backend.kind !== 'origin') throw new TypeError('unsubscribe needs a backend origin: a backend binding cannot be reached from Node.');
  const answer = async (read: () => UnsubscribeSource, method: string, platform: unknown): Promise<{ status: number; headers: Record<string, string> }> => {
    try {
      const config = options.config({ platform } as never);
      if (config.backend.kind !== 'origin') throw new TypeError('unsubscribe needs a backend origin.');
      const { url, ...source } = read();
      return await answerUnsubscribe(
        { ...source, method, pathname: url.pathname, search: url.search },
        { prefix, upstream, origin: config.backend.origin, backendOrigins: [new URL(config.backend.origin).origin], bffSecret: config.bffSecret, headers: names, send },
      );
    } catch (error) {
      console.error(`[unsubscribe] the request failed: ${error instanceof Error ? error.name : 'unknown'}`);
      return { status: method === 'POST' ? 200 : 404, headers: { ...unsubscribeAnswerHeaders } };
    }
  };
  return { prefix, answer };
}

// As `readNodeBody`: past the limit or the time the rest is left alone, since to cancel it can close the connection.
async function readWebBody(request: Request): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(request.headers.get('content-length') ?? 0) > unsubscribeBodyLimit) return undefined;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), unsubscribeTimeoutMs)));
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (!next) return undefined;
      if (next.done) return new Uint8Array(Buffer.concat(chunks));
      size += next.value.byteLength;
      if (size > unsubscribeBodyLimit) return undefined;
      chunks.push(next.value);
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The one-click unsubscribe forwarder as a route of `createWebHandler`: it answers everything under its prefix with the
 * answers of `nodeUnsubscribeForwarder`. The one route without a check of the origin, since a mailbox provider posts its
 * form without one: it reads no cookie, and the path, which holds a token, stays out of the log. The configuration and
 * the host are checked as on every route. Throws as `nodeUnsubscribeForwarder` does. Workers keep `/unsubscribe-worker`.
 */
export function unsubscribeRoute<E extends BffEvent = BffEvent>(options: NodeUnsubscribeOptions<E>): WebRoute<E> {
  const { prefix, answer } = unsubscribeAnswers(options);
  const route: WebRoute<E> = Object.freeze({
    method: 'POST',
    path: prefix,
    handler: () => {
      throw new TypeError('unsubscribeRoute() works in the routes of createWebHandler only.');
    },
  });
  webForwarders.set(route, {
    prefix,
    async answer(request, url, platform, clientAddress) {
      const { status, headers } = await answer(() => ({ url, contentType: request.headers.get('content-type'), readBody: () => readWebBody(request), clientAddress: clientAddress() }), request.method, platform);
      return new Response(null, { status, headers });
    },
  });
  return route;
}

/** What the listener passes to the handler: `req` is the request of Node, with the address of its socket. */
export interface NodePlatform {
  readonly req: IncomingMessage;
}

export interface NodeListenerOptions {
  /** The public origin, such as `https://app.example`: the base of every request URL. The `Host` header is not used for it. */
  origin: string;
}

// The body of a request, read from the connection only when something asks for it: a host that serves the request itself
// after the handler finds it untouched. `drop` throws the rest away, so the connection can take another request.
function nodeBody(req: IncomingMessage): { stream: ReadableStream<Uint8Array> | null; drop(): void } {
  if (req.headers['transfer-encoding'] === undefined && !(Number(req.headers['content-length']) > 0)) return { stream: null, drop: () => undefined };
  let started = false;
  let dropped = false;
  const drop = () => {
    dropped = true;
    req.resume();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!started) {
          started = true;
          let ended = false;
          const end = (finish: () => void) => {
            if (ended) return;
            ended = true;
            if (!dropped) finish();
          };
          req.pause();
          req.on('data', (chunk: Buffer) => {
            if (dropped) return;
            controller.enqueue(new Uint8Array(chunk));
            req.pause();
          });
          req.on('end', () => end(() => controller.close()));
          req.on('error', (error) => end(() => controller.error(error)));
          req.on('close', () => end(() => controller.error(new Error('The connection closed before the end of the body.'))));
          if (req.destroyed) return end(() => controller.error(new Error('The connection is closed.')));
        }
        req.resume();
      },
      // Not the end of the connection: the client may still get its answer.
      cancel: drop,
    },
    { highWaterMark: 0 },
  );
  return { stream, drop };
}

/**
 * The listener of a `node:http` server for the handler of `/web`: `createServer(createNodeListener(handle, { origin }))`.
 * What the handler leaves goes to `next`, as in Express, or answers an empty 404. That one, the 400 of a request that is
 * none for this server and the 500 of a failed one have no header of the handler: only `no-store`, and no body. The signal of the request aborts when
 * the client leaves before its answer is complete. The time limits are those of the server (`requestTimeout`).
 */
export function createNodeListener(
  handle: (request: Request, platform: NodePlatform) => Promise<Response | undefined>,
  options: NodeListenerOptions,
): (req: IncomingMessage, res: ServerResponse, next?: () => void) => void {
  if (typeof handle !== 'function') throw new TypeError('createNodeListener needs the handler of createWebHandler.');
  const origin = options?.origin;
  if (typeof origin !== 'string' || !URL.canParse(origin) || new URL(origin).origin !== origin) throw new TypeError('createNodeListener needs origin, the public origin such as https://app.example.');

  const empty = (res: ServerResponse, status: number) => {
    if (res.headersSent) return void res.destroy();
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.writeHead(status, { 'cache-control': 'private, no-store', 'content-length': '0' }).end();
  };

  async function serve(req: IncomingMessage, res: ServerResponse, next: (() => void) | undefined): Promise<void> {
    const left = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) left.abort();
    });
    const body = nodeBody(req);
    let request: Request;
    try {
      // The path alone: a target with an origin of its own (a proxy request) or none is not for this server.
      const url = new URL(origin + req.url);
      if (!req.url?.startsWith('/') || url.origin !== origin) return empty(res, 400);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) for (const item of [value ?? []].flat()) headers.append(name, item);
      const bodyless = req.method === 'GET' || req.method === 'HEAD';
      request = withSignal(new Request(url, { method: req.method, headers, signal: left.signal, ...(bodyless ? {} : { body: body.stream, duplex: 'half' }) } as RequestInit), left.signal);
    } catch {
      // A method or a header the Request class refuses, such as TRACE.
      return empty(res, 400);
    }
    const response = await handle(request, { req });
    if (!response) return next ? next() : empty(res, 404);
    res.once('finish', body.drop);
    for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.writeHead(response.status);
    if (!response.body) return void res.end();
    // An event stream says nothing for a while, and its reader waits for the head.
    res.flushHeaders();
    // Cancels the body when the client leaves, and closes the connection when the body fails halfway.
    await pipeline(Readable.fromWeb(response.body as never), res).catch(() => undefined);
  }

  return (req, res, next) => {
    serve(req, res, next).catch((error: unknown) => {
      empty(res, 500);
      try {
        console.error(`[web] a request failed: ${error instanceof Error ? error.name : 'unknown'}`);
      } catch {
        // A log that throws here would end the process.
      }
    });
  };
}
