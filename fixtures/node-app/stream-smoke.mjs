// The notification stream on the real adapter-node build: an open-ended text/event-stream body through adapter-node's
// handler (build/index.js, and node server.js beside the realtime wrapper), with the upstream hub socket from
// /node-server over TLS to a stand-in hub that speaks enough of SignalR's JSON hub protocol (handshake, Watch and its
// completion, a pushed inbox notice). Raw HTTP on the browser side, so every chunk of the body is visible.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const directory = mkdtempSync(join(tmpdir(), 'fixture-node-stream-'));
const [keyFile, certFile] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });

const separator = '\u001e';
const accept = (key) => createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
const frame = (text) => {
  const payload = Buffer.from(text);
  return Buffer.concat([payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]), payload]);
};

// The stand-in hub: a 101 only for the signed-in session cookie; Watch completes for fixture:inbox and throws the
// Denied HubException for any other scope. `connections` holds the open, watching sockets.
const connections = new Set();
const handshakes = [];
const hub = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (_req, res) => res.writeHead(404).end());
hub.on('upgrade', (req, socket) => {
  socket.on('error', () => undefined);
  handshakes.push({ url: req.url, cookie: req.headers.cookie ?? '', origin: req.headers.origin, secret: req.headers['x-bff-secret'] });
  if (req.url !== '/hubs/notifications' || !(req.headers.cookie ?? '').includes('__Host-tasselli-access=a1')) return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(req.headers['sec-websocket-key'])}\r\n\r\n`);
  const connection = { socket, send: (message) => socket.writable && socket.write(frame(JSON.stringify(message) + separator)) };
  socket.on('close', () => connections.delete(connection));
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 6) {
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        length = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length).map((byte, index) => byte ^ mask[index % 4]));
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) return socket.destroy();
      if (opcode !== 1) continue;
      for (const text of payload.toString().split(separator).filter(Boolean)) {
        const message = JSON.parse(text);
        if (message.protocol === 'json') socket.write(frame(`{}${separator}`));
        else if (message.type === 1 && message.target === 'Watch') {
          if (message.arguments[0] === 'fixture:inbox') {
            connections.add(connection);
            connection.send({ type: 3, invocationId: message.invocationId, result: null });
          } else {
            connection.send({ type: 3, invocationId: message.invocationId, error: "An unexpected error occurred invoking 'Watch' on the server. HubException: Notifications.Denied" });
          }
        }
      }
    }
  });
});
hub.listen(0, '127.0.0.1');
await once(hub, 'listening');

const env = {
  FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
  FIXTURE_BACKEND_ORIGIN: `https://127.0.0.1:${hub.address().port}`,
  FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
  FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
  FIXTURE_SINGLE_NODE: 'true',
  FIXTURE_PROVIDERS: 'apple',
  FIXTURE_REALTIME_CA: certFile,
};

let servers = 0;
function start(entry) {
  const merged = { ...process.env, HOST: '127.0.0.1', PORT: '0', ORIGIN: 'https://app.example', ...env, FIXTURE_STATE_DIRECTORY: join(directory, `contexts-${++servers}`) };
  const child = spawn(process.execPath, [entry], { env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exit = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const match = /Listening on (http:\/\/\S+)/.exec(output);
      if (match) {
        clearInterval(timer);
        setTimeout(() => resolve(match[1]), 300);
      }
    }, 20);
    void exit.then((code) => {
      clearInterval(timer);
      reject(new Error(`exited ${code}: ${output}`));
    });
  });
  ready.catch(() => undefined);
  return { child, ready, exit, output: () => output };
}

function http(base, path, headers = {}, method = 'GET', body = undefined) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), { method, headers: { host: 'app.example', ...headers } }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text, json: () => JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

// An EventSource-like reader: the status, the headers and every chunk as it arrives; `ended` once the body ends.
function open(base, path, headers = {}) {
  const seen = { status: 0, headers: {}, text: '', ended: false };
  const request = httpRequest(new URL(path, base), { headers: { host: 'app.example', accept: 'text/event-stream', ...headers } }, (response) => {
    seen.status = response.statusCode;
    seen.headers = response.headers;
    response.setEncoding('utf8');
    response.on('data', (chunk) => (seen.text += chunk));
    response.on('end', () => (seen.ended = true));
    response.on('error', () => (seen.ended = true));
  });
  request.on('error', () => (seen.ended = true));
  request.end();
  return { seen, abort: () => request.destroy() };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(20);
  return check();
}

async function signIn(base) {
  const state = await http(base, '/api/state');
  let cookie = state.headers['set-cookie'].find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const login = await http(base, '/api/login/password', { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': state.json().csrf, 'x-app-request-id': 'stream-smoke-login-00001' }, 'POST', JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }));
  assert.equal(login.status, 200, login.body);
  return login.headers['set-cookie'].find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
}

const publish = () => {
  for (const connection of connections) connection.send({ type: 1, target: 'inbox', arguments: [{ v: 42 }] });
};

try {
  // Plain adapter-node: the stream needs no upgrade listener and no wrapper.
  const plain = start('build/index.js');
  try {
    const base = await plain.ready;
    const cookie = await signIn(base);

    const crossSite = await http(base, '/api/notifications/stream', { cookie, 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json().code, 'Bff.CsrfRejected');

    const anonymous = await http(base, '/api/notifications/stream');
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.body, 'event: denied\ndata: {}\n\n', 'no context cookie: denied, with no hub connection');

    const before = handshakes.length;
    const stream = open(base, '/api/notifications/stream', { cookie, origin: 'https://app.example' });
    assert.ok(await until(() => /^retry: \d+\n\n/.test(stream.seen.text)), stream.seen.text);
    assert.equal(stream.seen.status, 200);
    assert.match(stream.seen.headers['content-type'], /^text\/event-stream/);
    assert.equal(stream.seen.headers['cache-control'], 'private, no-store');
    assert.equal(handshakes.length, before + 1);
    const handshake = handshakes.at(-1);
    assert.match(handshake.cookie, /__Host-tasselli-access=a1/);
    assert.doesNotMatch(handshake.cookie, /__Host-app-context/, 'the browser cookie never reaches the hub');
    assert.equal(handshake.origin, 'https://app.example');
    assert.equal(handshake.secret, env.FIXTURE_BFF_SECRET);
    assert.equal(connections.size, 1);

    // Two notices, each while the body is still open: the body streams, adapter-node does not buffer it.
    publish();
    assert.ok(await until(() => stream.seen.text.split('event: inbox').length === 2), stream.seen.text);
    assert.ok(!stream.seen.ended);
    publish();
    assert.ok(await until(() => stream.seen.text.split('event: inbox').length === 3), stream.seen.text);
    assert.ok(!stream.seen.ended);
    assert.ok(stream.seen.text.endsWith('event: inbox\ndata: {}\n\n'));
    assert.doesNotMatch(stream.seen.text, /^data:.*42/m, 'the notice value never reaches the browser');

    // The browser leaving closes the upstream socket and frees the place.
    stream.abort();
    assert.ok(await until(() => connections.size === 0), 'the hub socket closed after the browser left');
    assert.ok(await until(() => /Notification stream closed cause=browser/.test(plain.output())), plain.output());

    const denied = await http(base, '/api/notifications/stream?scope=fixture:closed', { cookie });
    assert.equal(denied.body, 'event: denied\ndata: {}\n\n', 'a Denied Watch answers denied');
    const unknown = await http(base, '/api/notifications/stream?scope=other', { cookie });
    assert.equal(unknown.body, 'event: denied\ndata: {}\n\n', 'a scope the product refuses answers denied');

    // The hub dropping the connection ends the body with only the retry the stream began with.
    const dropped = open(base, '/api/notifications/stream', { cookie });
    assert.ok(await until(() => connections.size === 1));
    for (const connection of connections) connection.socket.destroy();
    assert.ok(await until(() => dropped.seen.ended, 5_000), dropped.seen.text);
    assert.match(dropped.seen.text, /^retry: \d+\n\n$/);

    // A sign-out through the BFF ends the open stream as denied.
    const signedOut = open(base, '/api/notifications/stream', { cookie });
    assert.ok(await until(() => connections.size === 1));
    const state = await http(base, '/api/state', { cookie });
    const signOut = await http(base, '/api/session/sign-out', { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': state.json().csrf, 'x-app-request-id': 'stream-smoke-signout-0001' }, 'POST', '{}');
    assert.equal(signOut.status, 200, signOut.body);
    assert.ok(await until(() => signedOut.seen.ended, 5_000), signedOut.seen.text);
    assert.ok(signedOut.seen.text.endsWith('event: denied\ndata: {}\n\n'), signedOut.seen.text);
    assert.ok(await until(() => connections.size === 0));
  } finally {
    plain.child.kill('SIGKILL');
    await plain.exit;
  }

  // Beside the realtime wrapper (node server.js): the same body through adapter-node's handler.
  const served = start('server.js');
  try {
    const base = await served.ready;
    const cookie = await signIn(base);
    const stream = open(base, '/api/notifications/stream', { cookie });
    assert.ok(await until(() => connections.size === 1 && stream.seen.text.startsWith('retry:')));
    publish();
    assert.ok(await until(() => stream.seen.text.includes('event: inbox\ndata: {}\n\n')), stream.seen.text);
    assert.ok(!stream.seen.ended);
    stream.abort();
    assert.ok(await until(() => connections.size === 0));
  } finally {
    served.child.kill('SIGKILL');
    await served.exit;
  }
  console.log('node fixture: notification stream checks passed on the built server');
} finally {
  hub.closeAllConnections();
  hub.close();
  rmSync(directory, { recursive: true, force: true });
}
