import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { Duplex } from 'node:stream';
import { createSecureContext, createServer as createTlsServer, DEFAULT_MIN_VERSION, type SecureContextOptions, type TLSSocket } from 'node:tls';
import { pathToFileURL } from 'node:url';
import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/node';
import { openUpstreamSocket, websocketAccept, type NodeRealtimeTls } from '@tasselli/bff/node';
import { realtimeSinkKey, realtimeSinkVersion, type RealtimeAdmission, type RealtimeConnectResult, type RealtimeEndCause, type RealtimeProbeAnswer, type RealtimeUpgradeSink } from '@tasselli/bff/realtime';

export { nodeHubConnector, openUpstreamSocket, websocketAccept, websocketGuid } from '@tasselli/bff/node';
export type { NodeRealtimeTls, UpstreamSocketOptions, UpstreamSocketResult } from '@tasselli/bff/node';

// The Node entry around adapter-node's build: it imports build/index.js (which starts adapter-node's own server) and
// build/handler.js, and adds an upgrade listener. An upgrade under the realtime prefix goes through adapter-node's own
// handler with a sink on the request, so the realtime handle runs the gate on the real SvelteKit request; once the
// gate admits it, this module opens the upstream socket and relays bytes. No WebSocket library: a byte relay. With
// `unsubscribe`, requests under the one-click unsubscribe prefix are answered before adapter-node's handler, since
// SvelteKit refuses a cross-site form POST without Origin, and forwarded to the backend. With `https`, each connection
// adapter-node's server accepts goes through a TLS handshake before that server reads it.

/** The one-click unsubscribe forwarder of `startNodeServer`. */
export interface NodeUnsubscribeOptions extends core.NodeUnsubscribeOptions<RequestEvent> {
  /** TLS or agent options to reach the backend. Default `realtime.tls`; required when the BFF has its own send port. */
  tls?: NodeRealtimeTls;
  /**
   * True when `createBff` got a `send` port: the forwarder cannot use it, so the start fails without `tls` (here or in
   * `realtime.tls`). With realtime on, the start-up probe reports it as well; with `realtime: false` only this says it.
   */
  customSend?: boolean;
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

// Made here and not in the hand-off: a listener made there would hold the request and its headers on the relayed socket.
const clearOnClose = (socket: Socket, timer: ReturnType<typeof setTimeout>) => void socket.once('close', () => clearTimeout(timer));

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
  const { unsubscribe } = options;
  // Checked before the build is imported, so a wrong option throws before the server listens.
  if (unsubscribe !== undefined) core.checkNodeUnsubscribeOptions(unsubscribe);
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
    let forwarder: core.NodeUnsubscribeForwarder;
    try {
      forwarder = core.nodeUnsubscribeForwarder({ ...unsubscribe, tls: unsubscribe.tls ?? realtimeOptions.tls }, (req) => nodeClientAddress(req, env));
    } catch (error) {
      fatal((error as Error).message);
    }
    const others = server.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
    server.removeAllListeners('request');
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (forwarder.takes(req)) return void forwarder.forward(req, res);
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
