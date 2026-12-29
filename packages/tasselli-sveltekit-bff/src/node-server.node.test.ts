/// <reference types="node" />
// The Node server wrapper around a stand-in adapter-node build: an index.js that starts its own server and a
// handler.js that plays the realtime handle (probe, refusal, admission). Each run is a child process, as a product
// starts it, so the fatal start-up exits and the shutdown signals are real. The real build is exercised by the node
// fixture (fixtures/node-app/realtime-smoke.mjs).
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, assert, beforeAll, test } from 'vitest';
import { websocketAccept, websocketGuid } from './node-server.ts';

const key = 'dGhlIHNhbXBsZSBub25jZQ==';
const directory = mkdtempSync(join(tmpdir(), 'kit-node-server-'));

// adapter-node's build in miniature: index.js listens at import and exports the server.
writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
writeFileSync(
  join(directory, 'index.js'),
  `import { createServer } from 'node:http';
export const server = createServer((req, res) => res.writeHead(200).end('page'));
server.listen(0, '127.0.0.1', () => console.log('Listening on ' + server.address().port));
`,
);
writeFileSync(
  join(directory, 'handler.js'),
  `import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
const sink = Symbol.for('tasselli.realtime.upgrade');
const mode = process.env.FAKE_MODE ?? '';
export const handler = async (req, res) => {
  const target = req[sink];
  if (target?.kind === 'probe') {
    if (mode === 'no-answer') return res.writeHead(200).end('page');
    if (mode === 'origin') return res.writeHead(400).end('Bad Request');
    target.answer({ version: mode === 'version' ? 99 : 1, prefix: '/realtime', hubs: ['notices'], customSend: mode === 'custom' });
    return res.writeHead(204).end();
  }
  if (!target) return res.writeHead(404).end();
  if (req.url === '/realtime/refuse') return res.writeHead(403, { 'content-type': 'application/json' }).end('{"code":"Bff.CsrfRejected"}');
  const path = req.url.replace('/realtime/', '/hubs/');
  const signOut = req.url === '/realtime/sign-out';
  const headers = { 'Sec-WebSocket-Key': req.headers['sec-websocket-key'], 'Sec-WebSocket-Version': '13', Connection: 'Upgrade', Upgrade: 'websocket', Cookie: 'access=a1' };
  if (req.url === '/realtime/held') held({ req: new WeakRef(req), res: new WeakRef(res), sink: new WeakRef(target), headers: new WeakRef(headers) });
  const result = await target.connect({
    hub: 'notices',
    url: process.env.FAKE_UPSTREAM + path,
    headers,
    protocol: undefined,
    traceId: 'f'.repeat(32),
    closeAt: Date.now() + Number(process.env.FAKE_CLOSE_MS ?? 60000),
    handshakeTimeoutMs: 2000,
    idleTimeoutMs: Number(process.env.FAKE_IDLE_MS ?? 45000),
    bufferedBytes: 1 << 20,
    opened(end) {
      console.log('OPENED');
      if (signOut) setTimeout(() => end('signOut'), 100);
    },
    ended(cause, bytes) {
      console.log('ENDED ' + cause + ' ' + JSON.stringify(bytes) + ' ' + Date.now());
    },
  });
  if (result.status === 101) return res.writeHead(204, { 'x-marker': '1' }).end('MARKER');
  res.writeHead(401, { 'content-type': 'application/json', 'set-cookie': 'leak=1' }).end(JSON.stringify({ code: 'Bff.SessionExpired', upstream: result.status, refusal: result.code }));
};
// Says what is still reachable once the hand-off is over and garbage was collected.
async function held(refs) {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const alive = () => Object.keys(refs).filter((name) => refs[name].deref());
  for (let round = 0; round < 40 && alive().length; round++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    gc();
  }
  console.log('HELD [' + alive() + ']');
}
`,
);
const script = join(directory, 'server.mjs');
writeFileSync(
  script,
  `import { startNodeServer } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'node-server.ts')).href)};
if (process.env.FAKE_ACTIVATION) process.env.LISTEN_PID = String(process.pid);
await startNodeServer({ build: ${JSON.stringify(directory)}, realtime: { ...(process.env.FAKE_TLS ? { tls: {} } : {}), shutdownSpreadMs: 400 } });
console.log('READY');
`,
);

// The backend hub in miniature: a 101 with one frame in the same write, then an echo. Modes by path.
let upstream: Server;
let upstreamOrigin: string;
const seenUpstream: Array<Record<string, string | string[] | undefined>> = [];
beforeAll(async () => {
  upstream = createServer((_req, res) => res.writeHead(500).end());
  upstream.on('upgrade', (req, socket: Socket) => {
    seenUpstream.push(req.headers);
    if (req.url === '/hubs/deny') return socket.end('HTTP/1.1 401 Unauthorized\r\nSet-Cookie: backend=1\r\nLocation: https://api.internal/x\r\nServer: Kestrel\r\nContent-Length: 0\r\n\r\n');
    if (req.url === '/hubs/outside') return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 38\r\n\r\n{"code":"Authentication.AccessDenied"}');
    const accept = req.url === '/hubs/wrong-accept' ? websocketAccept('b3RoZXIga2V5IGF0IGFsbA==') : websocketAccept(String(req.headers['sec-websocket-key']));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nServer: Kestrel\r\nSet-Cookie: backend=1\r\nLocation: https://api.internal/x\r\n\r\nHELLO`);
    socket.on('data', (chunk) => socket.write(`echo:${chunk}`));
    socket.on('error', () => undefined);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(() => upstream.close());

// On Windows child.kill('SIGTERM') ends the child without running any handler: there the signal goes through IPC, and
// this preload runs the listeners of the child, as a delivered signal does. It does not keep the child running.
const windows = process.platform === 'win32';
const signals = `data:text/javascript,${encodeURIComponent("process.on('message', (signal) => process.emit(signal)); process.channel.unref();")}`;
const terminate = (child: ChildProcess) => void (windows ? child.send('SIGTERM') : child.kill('SIGTERM'));

interface Running {
  child: ChildProcess;
  port: number;
  output: () => string;
  exit: Promise<number | null>;
}

function start(env: Record<string, string> = {}): Promise<Running> {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, ...(windows ? ['--import', signals] : []), script], { env: { ...process.env, FAKE_UPSTREAM: upstreamOrigin, ...env }, stdio: ['ignore', 'pipe', 'pipe', ...(windows ? ['ipc' as const] : [])] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const port = /Listening on (\d+)/.exec(output)?.[1];
      if (port && output.includes('READY')) {
        clearInterval(timer);
        resolve({ child, port: Number(port), output: () => output, exit });
      }
    }, 20);
    void exit.then((code) => {
      clearInterval(timer);
      reject(Object.assign(new Error(`exited ${code}: ${output}`), { code, output }));
    });
  });
}

// A raw upgrade from the browser side, with the first frame bytes in the same write (the browser `head`).
function raw(port: number, path: string, firstBytes = '') {
  const socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk) => (received += chunk));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.on('error', () => undefined);
  socket.write(`GET ${path} HTTP/1.1\r\nHost: app.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://app.example\r\n\r\n${firstBytes}`);
  return { socket, received: () => received, closed };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(20);
  return check();
};

test('the accept value follows RFC 6455 (its sample key)', () => {
  assert.strictEqual(websocketGuid, '258EAFA5-E914-47DA-95CA-C5AB0DC85B11');
  assert.strictEqual(websocketAccept(key), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('the hand-off: a refusal is written through res, an accepted upgrade relays with both head buffers and nothing of res', async () => {
  const server = await start();
  try {
    const refused = raw(server.port, '/realtime/refuse');
    await refused.closed;
    assert.match(refused.received(), /^HTTP\/1\.1 403 Forbidden\r\n/);
    assert.match(refused.received(), /\r\nConnection: close\r\n/i);
    assert.include(refused.received(), `{"code":"Bff.CsrfRejected"}`);

    const accepted = raw(server.port, '/realtime/notices', 'PING');
    assert.isTrue(await until(() => accepted.received().includes('echo:PING')), accepted.received());
    accepted.socket.write('MORE');
    assert.isTrue(await until(() => accepted.received().includes('echo:MORE')));
    const [head, body] = accepted.received().split('\r\n\r\n');
    assert.deepEqual(head!.split('\r\n'), ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=', `X-Trace-Id: ${'f'.repeat(32)}`]);
    assert.strictEqual(body, 'HELLOecho:PINGecho:MORE', 'the upstream head first, then the browser head, then the stream; no marker answer');
    assert.strictEqual(seenUpstream.at(-1)!['sec-websocket-key'], key, 'the browser key reaches the backend');
    assert.strictEqual(seenUpstream.at(-1)!.cookie, 'access=a1');
    accepted.socket.destroy();
    assert.isTrue(await until(() => /ENDED browser \{"up":8,"down":23\}/.test(server.output())), server.output());

    const outside = raw(server.port, '/elsewhere');
    await outside.closed;
    assert.match(outside.received(), /^HTTP\/1\.1 404 Not Found\r\n/);
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('an open relay keeps neither the request, the response, the sink nor the handshake headers', async () => {
  const server = await start();
  try {
    const browser = raw(server.port, '/realtime/held');
    assert.isTrue(await until(() => server.output().includes('HELD')), server.output());
    assert.include(server.output(), 'HELD []');
    browser.socket.write('PING');
    assert.isTrue(await until(() => browser.received().includes('echo:PING')), 'the relay still runs');
    browser.socket.destroy();
    assert.isTrue(await until(() => /ENDED browser/.test(server.output())), server.output());
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('an upstream refusal, a wrong accept or a backend header never reaches the browser', async () => {
  const server = await start();
  try {
    for (const [path, status] of [['/realtime/deny', 401], ['/realtime/wrong-accept', 502]] as const) {
      const browser = raw(server.port, path);
      await browser.closed;
      assert.match(browser.received(), /^HTTP\/1\.1 401 /, path);
      assert.include(browser.received(), `"upstream":${status}`, path);
      assert.notInclude(browser.received(), 'refusal', path);
      assert.notMatch(browser.received(), /Kestrel|backend=1|api\.internal/, path);
    }
    // The gate learns the access policy's code, and decides what the browser gets.
    const outside = raw(server.port, '/realtime/outside');
    await outside.closed;
    assert.include(outside.received(), '"upstream":403,"refusal":"Authentication.AccessDenied"');
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('the relay ends on the idle timeout, at closeAt and on a sign-out, destroying both sockets', async () => {
  for (const [env, path, cause] of [
    [{ FAKE_IDLE_MS: '300' }, '/realtime/notices', 'idle'],
    [{ FAKE_CLOSE_MS: '300' }, '/realtime/notices', 'expiry'],
    [{}, '/realtime/sign-out', 'signOut'],
  ] as const) {
    const server = await start(env);
    try {
      const browser = raw(server.port, path);
      assert.isTrue(await until(() => browser.received().includes('HELLO')));
      await browser.closed;
      assert.isTrue(await until(() => server.output().includes(`ENDED ${cause}`)), server.output());
    } finally {
      server.child.kill('SIGKILL');
    }
  }
});

test('SIGTERM ends the open relays spread over the shutdown window and refuses new upgrades', async () => {
  const server = await start();
  try {
    const browsers = [raw(server.port, '/realtime/notices'), raw(server.port, '/realtime/notices'), raw(server.port, '/realtime/notices')];
    for (const browser of browsers) assert.isTrue(await until(() => browser.received().includes('HELLO')));
    terminate(server.child);
    await Promise.all(browsers.map((browser) => browser.closed));
    await until(() => (server.output().match(/ENDED shutdown/g) ?? []).length === 3);
    const times = [...server.output().matchAll(/ENDED shutdown \S+ (\d+)/g)].map((match) => Number(match[1]));
    assert.strictEqual(times.length, 3, server.output());
    assert.isAtLeast(times[2]! - times[0]!, 300, 'spread over the window');
    const late = raw(server.port, '/realtime/notices');
    await late.closed;
    assert.match(late.received(), /^(?:HTTP\/1\.1 503 |)/, 'no relay after the signal');
    assert.notInclude(late.received(), '101');
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('start-up exits with code 1: no realtime handle, an origin it cannot derive, another sink version, customSend without tls, IDLE_TIMEOUT with socket activation', async () => {
  for (const [env, message] of [
    [{ FAKE_MODE: 'no-answer' }, /no realtime handle answered the start-up probe \(the build answered 200\)/],
    [{ FAKE_MODE: 'origin' }, /could not determine the request origin/],
    [{ FAKE_MODE: 'version' }, /sink version 99/],
    [{ FAKE_MODE: 'custom' }, /needs realtime\.tls/],
    [{ FAKE_ACTIVATION: '1', LISTEN_FDS: '1', IDLE_TIMEOUT: '30' }, /IDLE_TIMEOUT cannot be used with socket activation/],
  ] as const) {
    const failed = await start(env).then(
      (running) => {
        running.child.kill('SIGKILL');
        return { code: -1, output: running.output() };
      },
      (error: { code: number; output: string }) => error,
    );
    assert.strictEqual(failed.code, 1, failed.output);
    assert.match(failed.output, message);
  }
  const withTls = await start({ FAKE_MODE: 'custom', FAKE_TLS: '1' });
  try {
    // The stand-in hub is plain http: the TLS options cannot apply, which the wrapper says once.
    const browser = raw(withTls.port, '/realtime/notices');
    assert.isTrue(await until(() => browser.received().includes('HELLO')));
    browser.socket.destroy();
    assert.isTrue(await until(() => /realtime\.tls is not used/.test(withTls.output())), withTls.output());
  } finally {
    withTls.child.kill('SIGKILL');
  }
});
