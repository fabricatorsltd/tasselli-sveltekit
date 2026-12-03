import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, IncomingMessage, ServerResponse, type Agent as HttpAgent, type IncomingHttpHeaders, type Server } from 'node:http';
import { request as httpsRequest, type Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { realtimeSinkKey, realtimeSinkVersion } from './internal/realtime-sink.ts';
import type { RealtimeAdmission, RealtimeConnectResult, RealtimeEndCause, RealtimeProbeAnswer, RealtimeUpgradeSink } from './realtime.ts';

// The Node entry around adapter-node's build: it imports build/index.js (which starts adapter-node's own server) and
// build/handler.js, and adds an upgrade listener. An upgrade under the realtime prefix goes through adapter-node's own
// handler with a sink on the request, so the realtime handle runs the gate on the real SvelteKit request; once the
// gate admits it, this module opens the upstream socket and relays bytes. No WebSocket library: a byte relay.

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

/** A 101 with a matching accept (the socket and the bytes that came with it), or the status (0: no answer). */
export type UpstreamSocketResult = { status: 101; socket: Socket; head: Buffer; headers: IncomingHttpHeaders } | { status: number };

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
    const timer = setTimeout(() => {
      request.destroy();
      settle({ status: 0 });
    }, options.timeoutMs);
    request.on('response', (answer) => {
      answer.resume();
      request.destroy();
      settle({ status: answer.statusCode ?? 0 });
    });
    request.on('upgrade', (answer: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on('error', () => undefined);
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
    request.on('error', () => settle({ status: 0 }));
    request.end();
  });
}

export interface NodeServerOptions {
  /** The adapter-node output directory (with `index.js` and `handler.js`): a path, or a file URL such as `new URL('./build/', import.meta.url)`. */
  build: string | URL;
  realtime?: {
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

export interface NodeServer {
  /** adapter-node's server. */
  readonly server: Server;
  /** What the realtime handle answered the probe. */
  readonly realtime: RealtimeProbeAnswer;
  /** Open relayed connections. */
  connections(): number;
}

const probePath = '/__tasselli_realtime_probe';
// The longest an upgrade may wait for the gate and the upstream handshake before its socket is dropped.
const handOffLimitMs = 30_000;
const maxTimer = 2 ** 31 - 1;

function fatal(reason: string): never {
  console.error(`[realtime] ${reason}`);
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
 * probe, when the handle speaks another sink version, when the BFF declares `customSend` without `realtime.tls`, or
 * when `IDLE_TIMEOUT` is set with socket activation (adapter-node's idle shutdown does not see relayed connections).
 */
export async function startNodeServer(options: NodeServerOptions): Promise<NodeServer> {
  const envPrefix = options.envPrefix ?? '';
  const env = (name: string) => process.env[envPrefix + name];
  const socketActivation = Number(env('LISTEN_PID') ?? 0) === process.pid && Number(env('LISTEN_FDS') ?? 0) === 1;
  if (socketActivation && Number(env('IDLE_TIMEOUT') ?? 0) > 0) fatal(`${envPrefix}IDLE_TIMEOUT cannot be used with socket activation: adapter-node's idle shutdown does not count relayed connections.`);
  const realtimeOptions = options.realtime ?? {};
  const spreadMs = realtimeOptions.shutdownSpreadMs ?? 5_000;
  if (!Number.isSafeInteger(spreadMs) || spreadMs < 0) throw new TypeError('realtime.shutdownSpreadMs must be a whole number of milliseconds.');
  let directory = typeof options.build !== 'string' ? options.build.href : options.build.startsWith('file:') ? options.build : pathToFileURL(resolvePath(options.build)).href;
  if (!directory.endsWith('/')) directory += '/';

  // handler.js first: index.js imports it too, so both share one initialised SvelteKit server.
  const exported = (await import(new URL('handler.js', directory).href)) as { handler?: Handler };
  if (typeof exported.handler !== 'function') fatal(`${directory}handler.js exports no handler: is this an adapter-node build?`);
  const handler: Handler = exported.handler;
  const { server } = (await import(new URL('index.js', directory).href)) as { server?: Server };
  if (!server || typeof server.on !== 'function') fatal(`${directory}index.js exports no server: is this an adapter-node 6 build?`);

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
    socket.once('close', () => clearTimeout(guard));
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
        if (!('socket' in upstream)) return { status: upstream.status };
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
      admission.ended(cause, bytes);
    };
    const entry: Relay = { end };
    relays.add(entry);
    upstream.on('error', () => undefined);
    browser.setNoDelay(true);
    upstream.setNoDelay(true);
    const pump = (from: Socket, to: Socket, direction: 'up' | 'down') => {
      from.on('data', (chunk: Buffer) => {
        if (finished) return;
        if (to.writableLength + chunk.length > admission.bufferedBytes) return end('limit');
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
    browser.setTimeout(admission.idleTimeoutMs, () => end('idle'));
    // adapter-node's server keeps a socket half open after the peer's FIN: either side ending ends the pair.
    browser.on('end', () => end('browser'));
    browser.on('close', () => end('browser'));
    upstream.on('end', () => end('upstream'));
    upstream.on('close', () => end('upstream'));
    expiry = setTimeout(() => end('expiry'), Math.min(maxTimer, Math.max(0, admission.closeAt - Date.now())));
    admission.opened(end);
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

  return Object.freeze({ server, realtime: answer, connections: () => relays.size });
}
