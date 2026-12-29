import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest, IncomingMessage, ServerResponse, type Agent as HttpAgent, type IncomingHttpHeaders, type Server } from 'node:http';
import { request as httpsRequest, type Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { Duplex } from 'node:stream';
import { createSecureContext, createServer as createTlsServer, DEFAULT_MIN_VERSION, type SecureContextOptions, type TLSSocket } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { accessRefusalIn, mayRefuseAccess, refusalBodyBytes, refusalBodyMs } from './internal/access-refusal.ts';
import { realtimeSinkKey, realtimeSinkVersion } from './internal/realtime-sink.ts';
import type { BffSettings } from './internal/settings.ts';
import type { BffConfig } from './config.ts';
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
import type { NotificationHubConnector, NotificationHubSocket } from './notifications.ts';
import type { RealtimeAdmission, RealtimeConnectResult, RealtimeEndCause, RealtimeProbeAnswer, RealtimeUpgradeSink } from './realtime.ts';

// The Node entry around adapter-node's build: it imports build/index.js (which starts adapter-node's own server) and
// build/handler.js, and adds an upgrade listener. An upgrade under the realtime prefix goes through adapter-node's own
// handler with a sink on the request, so the realtime handle runs the gate on the real SvelteKit request; once the
// gate admits it, this module opens the upstream socket and relays bytes. No WebSocket library: a byte relay. With
// `unsubscribe`, requests under the one-click unsubscribe prefix are answered before adapter-node's handler, since
// SvelteKit refuses a cross-site form POST without Origin, and forwarded to the backend. With `https`, each connection
// adapter-node's server accepts goes through a TLS handshake before that server reads it.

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

// Listeners that stay on a relayed socket are made here: one made inside a handshake would hold its request and headers.
const ignore = () => undefined;
const clearOnClose = (socket: Socket, timer: ReturnType<typeof setTimeout>) => void socket.once('close', () => clearTimeout(timer));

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

/** The one-click unsubscribe forwarder of `startNodeServer`. */
export interface NodeUnsubscribeOptions {
  /**
   * The BFF configuration, as `createBff` gets it (`bffConfigFromEnv()` from `/config/node`): the backend origin and
   * the BFF secret are read from it. A backend binding cannot be used on Node.
   */
  config: BffConfig;
  /** The public path prefix the mail's unsubscribe URL names. Default `/notifications/unsubscribe/`. */
  prefix?: string;
  /** The backend prefix of `MapTasselliNotificationUnsubscribe`. Default: the same as `prefix`. */
  upstream?: string;
  /** TLS or agent options to reach the backend. Default `realtime.tls`; required when the BFF has its own send port. */
  tls?: NodeRealtimeTls;
  /**
   * True when `createBff` got a `send` port: the forwarder cannot use it, so the start fails without `tls` (here or in
   * `realtime.tls`). With realtime on, the start-up probe reports it as well; with `realtime: false` only this says it.
   */
  customSend?: boolean;
  /** The header names of `createBff({ headers })`, when the product renamed them. */
  headers?: { bffSecret?: string; clientIp?: string };
}

/**
 * The certificate of the HTTPS listener, in PEM: the values, or the files that hold them. `cert` is the server's
 * certificate followed by its intermediates. Files are read at the start and again on SIGHUP.
 */
export type NodeHttpsOptions =
  | { cert: string | Buffer; key: string | Buffer; certFile?: undefined; keyFile?: undefined }
  | { certFile: string | URL; keyFile: string | URL; cert?: undefined; key?: undefined };

export interface NodeServerOptions {
  /** The adapter-node output directory (with `index.js` and `handler.js`): a path, or a file URL such as `new URL('./build/', import.meta.url)`. */
  build: string | URL;
  /** Serves HTTPS only (TLS 1.2 or later) on adapter-node's own address. Default: plain HTTP, for a proxy that ends TLS. */
  https?: NodeHttpsOptions;
  /** Forwards one-click unsubscribe requests to the backend before SvelteKit sees them. */
  unsubscribe?: NodeUnsubscribeOptions;
  /** `false` when the build serves no realtime hub: no upgrade listener and no start-up probe. */
  realtime?: false | {
    /** TLS or agent options for the upstream socket; required when the BFF declares `customSend`. */
    tls?: NodeRealtimeTls;
    /** On SIGTERM and SIGINT the open connections end spread over this long. Default 5 seconds. */
    shutdownSpreadMs?: number;
    /** How long the start-up probe may take. Default 10 seconds. */
    probeTimeoutMs?: number;
  };
  /** adapter-node's `envPrefix`, when the build sets one. */
  envPrefix?: string;
}

export interface NodeServer<Realtime extends RealtimeProbeAnswer | undefined = RealtimeProbeAnswer> {
  /** adapter-node's server. */
  readonly server: Server;
  /** What the realtime handle answered the probe; undefined with `realtime: false`. */
  readonly realtime: Realtime;
  /** Open relayed connections. */
  connections(): number;
}

const probePath = '/__tasselli_realtime_probe';
// The longest an upgrade may wait for the gate and the upstream handshake before its socket is dropped.
const handOffLimitMs = 30_000;
const maxTimer = 2 ** 31 - 1;
// How long a TLS handshake may take; Node's own limit is 120 seconds.
const tlsHandshakeLimitMs = 10_000;

function fatal(reason: string, area = 'realtime'): never {
  console.error(`[${area}] ${reason}`);
  process.exit(1);
}

function refuseRaw(socket: Socket, status: 404 | 503) {
  const text = status === 404 ? 'Not Found' : 'Service Unavailable';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  setTimeout(() => socket.destroy(), 1_000).unref();
}

// A request through adapter-node's handler with a probe sink: no socket, no network, no `request` event.
function probe(handler: Handler, env: (name: string) => string | undefined, timeoutMs: number): Promise<{ answer?: RealtimeProbeAnswer; status?: number }> {
  const socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } }) as unknown as Socket;
  const req = new IncomingMessage(socket);
  req.method = 'GET';
  req.url = probePath;
  // Without ORIGIN adapter-node derives the origin from these headers; the handle answers the probe before any check.
  const headers: Record<string, string> = { host: 'localhost' };
  const hostHeader = env('HOST_HEADER')?.toLowerCase();
  const protocolHeader = env('PROTOCOL_HEADER')?.toLowerCase();
  if (hostHeader) headers[hostHeader] = 'localhost';
  if (protocolHeader) headers[protocolHeader] = 'https';
  req.headers = headers;
  req.rawHeaders = Object.entries(headers).flat();
  req.push(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({}), timeoutMs);
    const sink: RealtimeUpgradeSink = {
      version: realtimeSinkVersion,
      kind: 'probe',
      answer: (answer) => {
        clearTimeout(timer);
        resolve({ answer });
      },
    };
    (req as unknown as Record<symbol, unknown>)[realtimeSinkKey] = sink;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.on('finish', () =>
      setImmediate(() => {
        clearTimeout(timer);
        resolve({ status: res.statusCode });
      }),
    );
    try {
      handler(req, res, () => {
        res.statusCode = 404;
        res.end();
      });
    } catch {
      clearTimeout(timer);
      resolve({});
    }
  });
}

type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

interface Relay {
  end(cause: RealtimeEndCause): void;
}

/**
 * Starts the product's adapter-node build with the realtime upgrade listener: `node server.js` instead of
 * `node build/index.js`. Exits the process with code 1, after logging why, when no realtime handle answers the start-up
 * probe, when the handle speaks another sink version, when the BFF declares `customSend` without `realtime.tls`,
 * when `IDLE_TIMEOUT` is set with socket activation (adapter-node's idle shutdown does not see relayed connections), or
 * when the certificate or the key of `https` cannot be read or used.
 */
export function startNodeServer(options: NodeServerOptions & { realtime: false }): Promise<NodeServer<undefined>>;
export function startNodeServer(options: NodeServerOptions): Promise<NodeServer>;
export async function startNodeServer(options: NodeServerOptions): Promise<NodeServer<RealtimeProbeAnswer | undefined>> {
  const envPrefix = options.envPrefix ?? '';
  const env = (name: string) => process.env[envPrefix + name];
  const socketActivation = Number(env('LISTEN_PID') ?? 0) === process.pid && Number(env('LISTEN_FDS') ?? 0) === 1;
  if (socketActivation && Number(env('IDLE_TIMEOUT') ?? 0) > 0) fatal(`${envPrefix}IDLE_TIMEOUT cannot be used with socket activation: adapter-node's idle shutdown does not count relayed connections.`);
  const realtimeOn = options.realtime !== false;
  const realtimeOptions = options.realtime === false ? {} : (options.realtime ?? {});
  const spreadMs = realtimeOptions.shutdownSpreadMs ?? 5_000;
  const unsubscribe = options.unsubscribe === undefined ? undefined : unsubscribeOptions(options.unsubscribe);
  if (!Number.isSafeInteger(spreadMs) || spreadMs < 0) throw new TypeError('realtime.shutdownSpreadMs must be a whole number of milliseconds.');
  const secure = options.https === undefined ? undefined : httpsFront(options.https);
  let directory = typeof options.build !== 'string' ? options.build.href : options.build.startsWith('file:') ? options.build : pathToFileURL(resolvePath(options.build)).href;
  if (!directory.endsWith('/')) directory += '/';

  // handler.js first: index.js imports it too, so both share one initialised SvelteKit server.
  const exported = (await import(new URL('handler.js', directory).href)) as { handler?: Handler };
  if (typeof exported.handler !== 'function') fatal(`${directory}handler.js exports no handler: is this an adapter-node build?`);
  const handler: Handler = exported.handler;
  const { server } = (await import(new URL('index.js', directory).href)) as { server?: Server };
  if (!server || typeof server.on !== 'function') fatal(`${directory}index.js exports no server: is this an adapter-node 6 build?`);
  // Before anything else can await: index.js listens as soon as it is imported, and no request is read before then.
  secure?.(server);
  // Requests under the prefix never reach adapter-node's listener, so its request count (idle and shutdown handling)
  // does not see them; each answer closes its connection, so none outlives a shutdown. A listener added after this
  // one also runs for them.
  if (unsubscribe) {
    if (unsubscribe.customSend && !unsubscribe.tls && !realtimeOptions.tls) fatal('the BFF has its own send port (unsubscribe.customSend): startNodeServer needs unsubscribe.tls or realtime.tls to reach the backend the same way.');
    const forward = unsubscribeForwarder(unsubscribe, env, unsubscribe.tls ?? realtimeOptions.tls);
    const others = server.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
    server.removeAllListeners('request');
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (underUnsubscribePrefix(requestPath(req), unsubscribe.prefix)) return void forward(req, res);
      for (const listener of others) listener.call(server, req, res);
    });
  }
  warnWithoutAddressHeader(server, env, envPrefix, secure !== undefined);
  if (!realtimeOn) return Object.freeze({ server, realtime: undefined, connections: () => 0 });

  let ready: RealtimeProbeAnswer | undefined;
  let warnedPlain = false;
  let closing = false;
  const relays = new Set<Relay>();

  // Registered before the probe: until it answers, every upgrade is refused.
  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => undefined);
    if (!ready || closing) return refuseRaw(socket, 503);
    const path = (req.url ?? '').split('?')[0]!;
    if (path !== ready.prefix && !path.startsWith(`${ready.prefix}/`)) return refuseRaw(socket, 404);
    handOff(req, socket, head);
  });

  const probed = await probe(handler, env, realtimeOptions.probeTimeoutMs ?? 10_000);
  if (!probed.answer) {
    const why = probed.status === 400 ? 'adapter-node could not determine the request origin (set ORIGIN, or HOST_HEADER and PROTOCOL_HEADER)' : `the build answered ${probed.status ?? 'nothing'}`;
    fatal(`no realtime handle answered the start-up probe (${why}): put realtime.handle first in sequence(realtime.handle, ...) in hooks.server.`);
  }
  const answer = probed.answer;
  if (answer.version !== realtimeSinkVersion) fatal(`the realtime handle in the build speaks sink version ${String(answer.version)}, this server ${realtimeSinkVersion}: install the same @tasselli/sveltekit-bff version for both.`);
  if (answer.customSend && !realtimeOptions.tls) fatal('the BFF has its own send port (customSend): startNodeServer needs realtime.tls to reach the backend the same way.');
  ready = answer;

  function handOff(req: IncomingMessage, socket: Socket, head: Buffer) {
    let taken = false;
    const res = new ServerResponse(req);
    res.shouldKeepAlive = false;
    res.assignSocket(socket);
    const guard = setTimeout(() => {
      if (!taken) socket.destroy();
    }, handOffLimitMs);
    clearOnClose(socket, guard);
    // A refusal (or any answer the realtime handle did not take) is written through res, then the socket ends.
    res.on('finish', () => {
      clearTimeout(guard);
      if (taken) return;
      socket.end();
      setTimeout(() => socket.destroy(), 1_000).unref();
    });
    const sink: RealtimeUpgradeSink = {
      version: realtimeSinkVersion,
      kind: 'upgrade',
      async connect(admission: RealtimeAdmission): Promise<RealtimeConnectResult> {
        if (taken || socket.destroyed || closing) return { status: 0 };
        if (answer.customSend && admission.url.startsWith('http:') && !warnedPlain) {
          // The TLS options only apply to an https origin: the backend is reached in plain text past the send port.
          warnedPlain = true;
          console.warn('[realtime] the BFF has its own send port, but the backend origin is http: realtime.tls is not used.');
        }
        const upstream = await openUpstreamSocket({ url: admission.url, headers: admission.headers, tls: realtimeOptions.tls, timeoutMs: admission.handshakeTimeoutMs, ...(admission.protocol === undefined ? {} : { protocol: admission.protocol }) });
        if (!('socket' in upstream)) return upstream;
        if (socket.destroyed || closing) {
          upstream.socket.destroy();
          return { status: 0 };
        }
        taken = true;
        clearTimeout(guard);
        res.detachSocket(socket);
        // The handle's marker answer still goes through res: nothing of it may reach the relayed socket.
        res.writeHead = (() => res) as never;
        res.write = (() => true) as never;
        res.end = (() => res) as never;
        const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${websocketAccept(String(req.headers['sec-websocket-key']))}`];
        if (admission.protocol !== undefined) lines.push(`Sec-WebSocket-Protocol: ${admission.protocol}`);
        lines.push(`X-Trace-Id: ${admission.traceId}`);
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        relay(socket, head, upstream.socket, upstream.head, admission);
        return { status: 101 };
      },
    };
    (req as unknown as Record<symbol, unknown>)[realtimeSinkKey] = sink;
    try {
      handler(req, res, () => {
        res.statusCode = 404;
        res.end();
      });
    } catch {
      socket.destroy();
    }
  }

  function relay(browser: Socket, browserHead: Buffer, upstream: Socket, upstreamHead: Buffer, admission: RealtimeAdmission) {
    // Taken apart, so the relay does not hold the handshake headers of the admission.
    const { closeAt, idleTimeoutMs, bufferedBytes, opened, ended } = admission;
    const bytes = { up: 0, down: 0 };
    let finished = false;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const end = (cause: RealtimeEndCause) => {
      if (finished) return;
      finished = true;
      clearTimeout(expiry);
      relays.delete(entry);
      browser.destroy();
      upstream.destroy();
      ended(cause, bytes);
    };
    const entry: Relay = { end };
    relays.add(entry);
    upstream.on('error', () => undefined);
    browser.setNoDelay(true);
    upstream.setNoDelay(true);
    const pump = (from: Socket, to: Socket, direction: 'up' | 'down') => {
      from.on('data', (chunk: Buffer) => {
        if (finished) return;
        if (to.writableLength + chunk.length > bufferedBytes) return end('limit');
        bytes[direction] += chunk.length;
        if (!to.write(chunk)) {
          from.pause();
          to.once('drain', () => from.resume());
        }
      });
    };
    // Bytes that arrived with either 101 go first, in order, before any later chunk.
    if (upstreamHead.length) {
      bytes.down += upstreamHead.length;
      browser.write(upstreamHead);
    }
    if (browserHead.length) {
      bytes.up += browserHead.length;
      upstream.write(browserHead);
    }
    pump(browser, upstream, 'up');
    pump(upstream, browser, 'down');
    // Upgraded sockets are outside headersTimeout and requestTimeout; the browser socket carries both directions.
    browser.setTimeout(idleTimeoutMs, () => end('idle'));
    // adapter-node's server keeps a socket half open after the peer's FIN: either side ending ends the pair.
    browser.on('end', () => end('browser'));
    browser.on('close', () => end('browser'));
    upstream.on('end', () => end('upstream'));
    upstream.on('close', () => end('upstream'));
    expiry = setTimeout(() => end('expiry'), Math.min(maxTimer, Math.max(0, closeAt - Date.now())));
    opened(end);
  }

  // Beside adapter-node's own listeners: no new upgrade from now on, and the open relays end spread over a few
  // seconds, so the reconnects do not all land on the remaining instances at once.
  const shutdown = () => {
    if (closing) return;
    closing = true;
    const open = [...relays];
    open.forEach((entry, index) => setTimeout(() => entry.end('shutdown'), open.length > 1 ? Math.floor((spreadMs * index) / (open.length - 1)) : 0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  // Over HTTPS the end of adapter-node's shutdown timeout destroys the browser sockets of the relays too: they end for the
  // shutdown, not because the browser left.
  if (secure) {
    const closeAll = server.closeAllConnections;
    server.closeAllConnections = () => {
      for (const entry of relays) entry.end('shutdown');
      closeAll.call(server);
    };
  }

  return Object.freeze({ server, realtime: answer, connections: () => relays.size });
}

// Node's flags can raise the minimum of the HTTPS listener, not lower it.
const minVersion = DEFAULT_MIN_VERSION === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2';

// Reads and checks the certificate. The errors name the option and a code, never a path or the message of the cause: a
// key passed where its path belongs would be printed with either.
function httpsCertificate(options: NodeHttpsOptions): () => SecureContextOptions {
  const { cert, key, certFile, keyFile } = options ?? {};
  const values = cert !== undefined || key !== undefined;
  const usable = (item: unknown) => (typeof item === 'string' ? item !== '' : values ? Buffer.isBuffer(item) : item instanceof URL);
  if (values === (certFile !== undefined || keyFile !== undefined) || !(values ? [cert, key] : [certFile, keyFile]).every(usable)) {
    throw new TypeError('https needs cert and key, or certFile and keyFile.');
  }
  const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error';
  const read = (name: 'certFile' | 'keyFile') => {
    try {
      return readFileSync(options[name]!);
    } catch (error) {
      throw new Error(`https.${name} cannot be read (${code(error)})`);
    }
  };
  return () => {
    const context: SecureContextOptions = { cert: cert ?? read('certFile'), key: key ?? read('keyFile'), minVersion };
    try {
      createSecureContext(context);
    } catch (error) {
      throw new Error(`the certificate and key of https cannot be used (${code(error)})`);
    }
    return context;
  };
}

// adapter-node 6 makes a plain http server and listens at import, so there is no https server to hand it. Its server
// stays the listener, with its port, socket activation, timeouts, connection tracking and shutdown. The TLS server made
// here never listens: it takes each accepted connection, and the decrypted socket goes to the listeners the connection
// was for, which is how node:https feeds the same http code. The certificate is checked before the build is imported.
function httpsFront(options: NodeHttpsOptions): (server: Server) => void {
  const certificate = httpsCertificate(options);
  let context: SecureContextOptions;
  try {
    context = certificate();
  } catch (error) {
    fatal((error as Error).message, 'https');
  }
  const front = createTlsServer({ ...context, ALPNProtocols: ['http/1.1'], handshakeTimeout: tlsHandshakeLimitMs });
  // As node:https does it: a handshake that takes too long leaves the connection open otherwise.
  front.on('tlsClientError', (_error, socket) => socket.destroy());
  if (options.certFile !== undefined) {
    // Before the build is imported: a renewal during the start would end the process. Open connections keep the
    // certificate they started with. The options are passed whole: setSecureContext resets each one it does not get, the
    // minimum version included.
    process.on('SIGHUP', () => {
      try {
        front.setSecureContext(certificate());
        console.log('[https] the certificate was read again.');
      } catch (error) {
        console.error(`[https] ${(error as Error).message}: the certificate in use stays.`);
      }
    });
  }
  return (server) => {
    const others = server.listeners('connection') as Array<(socket: Socket) => void>;
    if (!others.length) fatal("adapter-node's server has no connection listener to hand a decrypted connection to: is this an adapter-node 6 build?", 'https');
    server.removeAllListeners('connection');
    // The http code knows a connection only after its handshake, so its closeAllConnections, the end of adapter-node's
    // shutdown, would leave one still in it to finish later and keep the process alive.
    const open = new Set<Socket>();
    const closeAll = server.closeAllConnections;
    server.closeAllConnections = () => {
      closeAll.call(server);
      for (const socket of open) socket.destroy();
    };
    server.on('connection', (socket: Socket) => {
      open.add(socket);
      socket.once('close', () => open.delete(socket));
      // A node:http server accepts half-open connections, a node:https one does not: a peer that leaves during the
      // handshake ends the connection.
      socket.allowHalfOpen = false;
      front.emit('connection', socket);
    });
    front.on('secureConnection', (socket: TLSSocket) => {
      for (const listener of others) listener.call(server, socket);
    });
    console.log("[https] serving HTTPS only; adapter-node's listening line still says http.");
  };
}

interface UnsubscribeSettings extends NodeUnsubscribeOptions {
  prefix: string;
  upstream: string;
  names: { bffSecret: string; clientIp: string };
}

// Checked before the build is imported, so a wrong option throws before the server listens.
function unsubscribeOptions(options: NodeUnsubscribeOptions): UnsubscribeSettings {
  if (!options || typeof options.config !== 'function') throw new TypeError('unsubscribe.config must be the BFF configuration function.');
  const prefix = checkUnsubscribePrefix(options.prefix ?? defaultUnsubscribePrefix, 'unsubscribe.prefix');
  const upstream = checkUnsubscribePrefix(options.upstream ?? prefix, 'unsubscribe.upstream');
  const names = { bffSecret: options.headers?.bffSecret ?? 'X-Bff-Secret', clientIp: options.headers?.clientIp ?? 'X-Bff-Client-IP' };
  for (const name of Object.values(names)) if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new TypeError(`"${name}" is not a valid header name.`);
  return { ...options, prefix, upstream, names };
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

// Whether a socket address is this machine's own: 127.0.0.0/8, ::1 and the IPv4-mapped spelling of 127.0.0.0/8.
function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const bare = address.toLowerCase().replace(/^::ffff:/, '');
  return bare === '::1' || /^127(?:\.\d{1,3}){3}$/.test(bare);
}

const forwardingHeaders = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'];

// Whether a request from this machine came through a proxy on it: it carries a header only a proxy adds, or it asks over
// plain HTTP for a host that is not this machine.
function throughLocalProxy(req: IncomingMessage, https: boolean): boolean {
  if (forwardingHeaders.some((name) => req.headers[name] !== undefined)) return true;
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d{1,5}$/, '');
  return !https && host !== '' && host !== '[::1]' && !/(?:^|\.)localhost$/.test(host) && !isLoopbackAddress(host);
}

// Behind a reverse proxy every client reaches adapter-node from the proxy's address unless ADDRESS_HEADER names the
// header that carries the client's. Tasselli's access policy, rate limits and honeypot read that address. The Kit cannot
// tell a proxy from a direct connection, so it does not refuse: the first request from a peer that is not this machine,
// or from a proxy on it, while ADDRESS_HEADER is unset, logs one warning. Over HTTPS the peer may well be the browser,
// which could send that header itself.
function warnWithoutAddressHeader(server: Server, env: (name: string) => string | undefined, envPrefix: string, https: boolean) {
  if ((env('ADDRESS_HEADER') ?? '') !== '') return;
  const check = (req: IncomingMessage) => {
    if (!req.socket?.remoteAddress) return;
    const local = isLoopbackAddress(req.socket.remoteAddress);
    if (local && !throughLocalProxy(req, https)) return;
    server.off('request', check);
    console.warn(
      `[address] a request came ${local ? 'through a proxy on this machine' : 'from a peer that is not this machine'} and ${envPrefix}ADDRESS_HEADER is not set: behind a reverse proxy every client has the proxy's address, and the backend's access policy, rate limits and honeypot see that one. Set ${envPrefix}ADDRESS_HEADER (and ${envPrefix}XFF_DEPTH for X-Forwarded-For) to the header your proxy sets${https ? '. Without a proxy leave it unset, since a client could then forge its address' : ''}.`,
    );
  };
  server.on('request', check);
}

// adapter-node's client address (ADDRESS_HEADER and XFF_DEPTH, src/handler.js): the forwarder runs before its
// handler, so the backend's per-client limit would otherwise see the proxy. Undefined where adapter-node would throw.
function nodeClientAddress(req: IncomingMessage, env: (name: string) => string | undefined): string | undefined {
  const header = (env('ADDRESS_HEADER') ?? '').toLowerCase();
  if (!header) return req.socket?.remoteAddress;
  const raw = req.headers[header];
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (header !== 'x-forwarded-for') return value;
  const depth = Number.parseInt(env('XFF_DEPTH') ?? '1', 10);
  const addresses = value.split(',');
  if (!(depth >= 1) || depth > addresses.length) return undefined;
  return addresses[addresses.length - depth]!.trim();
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

function unsubscribeForwarder(settings: UnsubscribeSettings, env: (name: string) => string | undefined, tls: NodeRealtimeTls | undefined) {
  const send = nodeSend(tls);
  let checked: Readonly<BffSettings> | undefined;
  try {
    checked = settings.config({ platform: undefined });
  } catch (error) {
    fatal(`unsubscribe.config is invalid: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  if (checked.backend.kind !== 'origin') fatal('unsubscribe needs a backend origin: a backend binding cannot be reached from Node.');
  return async (req: IncomingMessage, res: ServerResponse) => {
    // The forwarder answers before the body may be read in full: the connection is not reused.
    res.shouldKeepAlive = false;
    let status = 200;
    let headers: Record<string, string> = { ...unsubscribeAnswerHeaders };
    try {
      const config = settings.config({ platform: { req } } as never);
      if (config.backend.kind !== 'origin') throw new TypeError('unsubscribe needs a backend origin.');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const answer = await answerUnsubscribe(
        {
          method: req.method ?? 'GET',
          pathname: url.pathname,
          search: url.search,
          contentType: req.headers['content-type'] ?? null,
          readBody: () => readNodeBody(req),
          clientAddress: nodeClientAddress(req, env),
        },
        { prefix: settings.prefix, upstream: settings.upstream, origin: config.backend.origin, backendOrigins: [new URL(config.backend.origin).origin], bffSecret: config.bffSecret, headers: settings.names, send },
      );
      status = answer.status;
      headers = answer.headers;
    } catch (error) {
      console.error(`[unsubscribe] the request failed: ${error instanceof Error ? error.name : 'unknown'}`);
      if ((req.method ?? '').toUpperCase() !== 'POST') status = 404;
    }
    if (res.headersSent) return;
    res.writeHead(status, headers);
    res.end();
  };
}
