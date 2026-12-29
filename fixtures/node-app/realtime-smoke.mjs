// The realtime relay on the real adapter-node build: node server.js (startNodeServer) hands each upgrade to
// adapter-node's handler, the realtime handle runs the gate, and the wrapper relays bytes to a stand-in hub over TLS.
// Raw sockets on both sides, so every byte of the handshakes is visible. The last run serves the same app over HTTPS.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { request as httpRequest } from 'node:http';
import { Agent, createServer, request as httpsRequest } from 'node:https';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import assert from 'node:assert/strict';

const directory = mkdtempSync(join(tmpdir(), 'fixture-node-realtime-'));
const [keyFile, certFile] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });

// RFC 6455 section 1.3; the wrapper's own value is checked against the RFC sample in its unit tests.
const accept = (key) => createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
const sampleKey = 'dGhlIHNhbXBsZSBub25jZQ==';

// The hub: a 101 only for the signed-in session cookie, with one frame in the same write, then an echo.
const seen = [];
const hub = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (_req, res) => res.writeHead(500).end());
hub.on('upgrade', (req, socket) => {
  seen.push(req.headers);
  socket.on('error', () => undefined);
  if (!(req.headers.cookie ?? '').includes('__Host-tasselli-access=a1')) return socket.end('HTTP/1.1 401 Unauthorized\r\nServer: Kestrel\r\nContent-Length: 0\r\n\r\n');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(req.headers['sec-websocket-key'])}\r\nServer: Kestrel\r\n\r\nHELLO`);
  socket.on('data', (chunk) => socket.write(`echo:${chunk}`));
});
hub.listen(0, '127.0.0.1');
await once(hub, 'listening');

const valid = {
  FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
  FIXTURE_BACKEND_ORIGIN: `https://127.0.0.1:${hub.address().port}`,
  FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
  FIXTURE_STATE_DIRECTORY: join(directory, 'contexts'),
  FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
  FIXTURE_SINGLE_NODE: 'true',
  FIXTURE_PROVIDERS: 'apple',
  FIXTURE_REALTIME_CA: certFile,
  FIXTURE_SHUTDOWN_SPREAD_MS: '200',
};

// On Windows child.kill('SIGTERM') ends the child without running any handler: there the signal goes through IPC, and
// this preload runs the listeners of the child, as a delivered signal does. It does not keep the child running.
const windows = process.platform === 'win32';
const signals = `data:text/javascript,${encodeURIComponent("process.on('message', (signal) => process.emit(signal)); process.channel.unref();")}`;
const terminate = (child) => void (windows ? child.send('SIGTERM') : child.kill('SIGTERM'));

// Each server gets its own context directory: the file store of a killed one leaves its lock behind.
// `inherited` is a listening socket the server takes over as fd 3 (socket activation), once its stdin ends.
let servers = 0;
function start(entry, env, inherited) {
  // An undefined value leaves the variable out.
  const merged = Object.fromEntries(Object.entries({ ...process.env, HOST: '127.0.0.1', PORT: '0', ORIGIN: 'https://app.example', ...env, FIXTURE_STATE_DIRECTORY: join(directory, `contexts-${++servers}`) }).filter(([, value]) => value !== undefined));
  const child =
    inherited === undefined
      ? spawn(process.execPath, [...(windows ? ['--import', signals] : []), entry], { env: merged, stdio: ['ignore', 'pipe', 'pipe', ...(windows ? ['ipc'] : [])] })
      : spawn('sh', ['-c', 'read go; LISTEN_PID=$$ LISTEN_FDS=1 exec "$0" "$1"', process.execPath, entry], { env: merged, stdio: ['pipe', 'pipe', 'pipe', inherited] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exit = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const match = /Listening on (http:\/\/\S+|file descriptor 3)/.exec(output);
      // server.js is ready once the probe answered: give it a moment after the listen line.
      if (match) {
        clearInterval(timer);
        setTimeout(() => resolve(match[1]), 300);
      }
    }, 20);
    void exit.then((code) => {
      clearInterval(timer);
      reject(Object.assign(new Error(`exited ${code}: ${output}`), { code, output }));
    });
  });
  ready.catch(() => undefined);
  return { child, ready, exit, output: () => output };
}

// An https base is the server's own listener, with the certificate made above. Its connections stay open between requests.
const agent = new Agent({ keepAlive: true, ca: readFileSync(certFile), servername: '' });

function http(base, path, headers = {}, method = 'GET', body = undefined) {
  return new Promise((resolve, reject) => {
    const [send, options] = base.startsWith('https:') ? [httpsRequest, { agent }] : [httpRequest, {}];
    const request = send(new URL(path, base), { ...options, method, headers: { host: 'app.example', ...headers } }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text, json: () => JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

function upgrade(base, path, headers = {}, firstBytes = '') {
  const url = new URL(base);
  const socket = url.protocol === 'https:' ? tlsConnect({ port: Number(url.port), host: url.hostname, ca: readFileSync(certFile) }) : connect(Number(url.port), url.hostname);
  let received = '';
  socket.on('data', (chunk) => (received += chunk));
  socket.on('error', () => undefined);
  const closed = new Promise((resolve) => socket.once('close', resolve));
  const lines = { Host: 'app.example', Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': sampleKey, 'Sec-WebSocket-Version': '13', Origin: 'https://app.example', ...headers };
  socket.write(`GET ${path} HTTP/1.1\r\n${Object.entries(lines).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n${firstBytes}`);
  return { socket, closed, received: () => received };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(20);
  return check();
}

// Signs in through the fixture's routes; answers the context cookie and the CSRF token.
async function signIn(base, extra = {}) {
  const state = await http(base, '/api/state', extra);
  let cookie = state.headers['set-cookie'].find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const login = await http(base, '/api/login/password', { ...extra, cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': state.json().csrf, 'x-app-request-id': 'realtime-smoke-login-0001' }, 'POST', JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }));
  assert.equal(login.status, 200, login.body);
  cookie = login.headers['set-cookie'].find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  return { cookie, csrf: login.json().state.csrf };
}

try {
  // customSend without realtime.tls: the wrapper refuses to start (RT decision 6).
  const withoutTls = start('server.js', { ...valid, FIXTURE_REALTIME_CA: '' });
  assert.equal(await withoutTls.exit, 1, withoutTls.output());
  assert.match(withoutTls.output(), /customSend\): startNodeServer needs realtime\.tls/);

  // Plain adapter-node without the wrapper: the prefix answers 404 and nothing is relayed.
  const plain = start('build/index.js', valid);
  try {
    const base = await plain.ready;
    const { cookie } = await signIn(base);
    const upgraded = upgrade(base, '/realtime/notices', { Cookie: cookie });
    await until(() => upgraded.received().includes('\r\n\r\n{'));
    assert.match(upgraded.received(), /^HTTP\/1\.1 404 /);
    assert.match(upgraded.received(), /"code":"Bff\.RouteRejected"/);
    upgraded.socket.destroy();
  } finally {
    plain.child.kill();
    await plain.exit;
  }

  const served = start('server.js', valid);
  const base = await served.ready;
  try {
    const { cookie, csrf } = await signIn(base);
    const prepared = await http(base, '/api/realtime/prepare', { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf }, 'POST', '{}');
    assert.equal(prepared.status, 200, prepared.body);
    assert.ok(typeof prepared.json().expiresAt === 'number', prepared.body);

    // Relayed: the BFF's own 101, the hub's first frame, the browser's first frame, then the stream.
    const relayed = upgrade(base, '/realtime/notices', { Cookie: `${cookie}; theirs=1`, Authorization: 'Bearer browser', 'X-Forwarded-For': '198.51.100.9', 'Sec-WebSocket-Extensions': 'permessage-deflate' }, 'PING');
    assert.ok(await until(() => relayed.received().includes('echo:PING')), relayed.received());
    const [head, body] = relayed.received().split('\r\n\r\n');
    const lines = head.split('\r\n');
    assert.deepEqual(lines.slice(0, 4), ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept(sampleKey)}`]);
    assert.match(lines[4], /^X-Trace-Id: [0-9a-f]{32}$/);
    assert.equal(lines.length, 5, 'nothing else in the 101');
    assert.equal(body, 'HELLOecho:PING');
    const upstream = seen.at(-1);
    assert.equal(upstream['sec-websocket-key'], sampleKey);
    assert.deepEqual(upstream.cookie.split('; ').sort(), ['__Host-tasselli-access=a1', '__Host-tasselli-client=binding-2'], 'the sealed session without its refresh cookie, not the browser cookies');
    assert.equal(upstream.origin, 'https://app.example');
    assert.equal(upstream['x-bff-secret'], valid.FIXTURE_BFF_SECRET);
    assert.equal(upstream['x-bff-client-ip'], '127.0.0.1', 'adapter-node address rules apply');
    for (const name of ['authorization', 'x-forwarded-for', 'sec-websocket-extensions']) assert.equal(upstream[name], undefined, name);

    // Refusals go through SvelteKit and adapter-node's response, then the socket ends.
    const crossSite = upgrade(base, '/realtime/notices', { Cookie: cookie, Origin: 'https://evil.example' });
    await crossSite.closed;
    assert.match(crossSite.received(), /^HTTP\/1\.1 403 /);
    assert.match(crossSite.received(), /"code":"Bff\.CsrfRejected"/);
    const query = upgrade(base, '/realtime/notices?access_token=x', { Cookie: cookie });
    await query.closed;
    assert.match(query.received(), /^HTTP\/1\.1 404 [\s\S]*"code":"Bff\.RouteRejected"/);
    const anonymous = upgrade(base, '/realtime/notices');
    await anonymous.closed;
    assert.match(anonymous.received(), /^HTTP\/1\.1 401 [\s\S]*"code":"Bff\.SignInRequired"/);
    const outside = upgrade(base, '/elsewhere', { Cookie: cookie });
    await outside.closed;
    assert.match(outside.received(), /^HTTP\/1\.1 404 Not Found\r\n/);
    assert.doesNotMatch(crossSite.received() + query.received() + anonymous.received(), /Kestrel|127\.0\.0\.1:\d+/, 'nothing of the backend');

    // A sign-out through the BFF ends this browser's relay at once.
    const signOut = await http(base, '/api/session/sign-out', { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': 'realtime-smoke-signout-01' }, 'POST', '{}');
    assert.equal(signOut.status, 200, signOut.body);
    await relayed.closed;
    assert.ok(await until(() => /Realtime closed hub=notices cause=signOut/.test(served.output())), served.output());

    // SIGTERM with an open relay: the wrapper ends it within its spread and adapter-node shuts down.
    const second = await signIn(base);
    const open = upgrade(base, '/realtime/notices', { Cookie: second.cookie });
    assert.ok(await until(() => open.received().includes('HELLO')));
    terminate(served.child);
    await open.closed;
    assert.equal(await Promise.race([served.exit, sleep(10_000).then(() => 'still running')]), 0, served.output());
    assert.match(served.output(), /Realtime closed hub=notices cause=shutdown/);
  } finally {
    served.child.kill('SIGKILL');
  }

  // Without ORIGIN adapter-node derives the origin from the headers, for the probe and for the upgrade alike; the
  // client address follows ADDRESS_HEADER and XFF_DEPTH as for any request.
  const derived = start('server.js', { ...valid, ORIGIN: undefined, ADDRESS_HEADER: 'x-forwarded-for', XFF_DEPTH: '1' });
  try {
    const derivedBase = await derived.ready;
    const { cookie } = await signIn(derivedBase, { 'x-forwarded-for': '198.51.100.7' });
    const relayed = upgrade(derivedBase, '/realtime/notices', { Cookie: cookie, 'X-Forwarded-For': '198.51.100.7' });
    assert.ok(await until(() => relayed.received().includes('HELLO')), relayed.received() + derived.output());
    assert.equal(seen.at(-1)['x-bff-client-ip'], '198.51.100.7');
    relayed.socket.destroy();
  } finally {
    derived.child.kill('SIGKILL');
  }
  // adapter-node behind a proxy that names the host, protocol and port in its own headers, without ORIGIN: the probe
  // sends the host and protocol too, and the upgrade's origin comes from them as for any request.
  const proxied = start('server.js', { ...valid, ORIGIN: undefined, HOST_HEADER: 'x-forwarded-host', PROTOCOL_HEADER: 'x-forwarded-proto', PORT_HEADER: 'x-forwarded-port' });
  try {
    const proxiedBase = await proxied.ready;
    const forwarded = { 'x-forwarded-host': 'app.example', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443' };
    const { cookie } = await signIn(proxiedBase, forwarded);
    const relayed = upgrade(proxiedBase, '/realtime/notices', { Cookie: cookie, 'X-Forwarded-Host': 'app.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443' });
    assert.ok(await until(() => relayed.received().includes('HELLO')), relayed.received() + proxied.output());
    relayed.socket.destroy();
    // A port header that is not a number fails adapter-node's origin detection: a 400 through res, nothing relayed.
    const badPort = upgrade(proxiedBase, '/realtime/notices', { Cookie: cookie, 'X-Forwarded-Host': 'app.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': 'x' });
    await badPort.closed;
    assert.match(badPort.received(), /^HTTP\/1\.1 400 /);
    const again = upgrade(proxiedBase, '/realtime/notices', { Cookie: cookie, 'X-Forwarded-Host': 'app.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443' });
    assert.ok(await until(() => again.received().includes('HELLO')), again.received() + proxied.output());
    again.socket.destroy();
  } finally {
    proxied.child.kill('SIGKILL');
  }

  // A build with adapter-node's instrumentation entry: build/index.js loads the instrumentation first, then the server.
  const instrumented = join(directory, 'build-instrumented');
  const instrumentation = join(import.meta.dirname, 'src', 'instrumentation.server.ts');
  writeFileSync(instrumentation, "console.log('fixture instrumentation loaded');\n");
  try {
    const vite = join(dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin', 'vite.js');
    execFileSync(process.execPath, [vite, 'build', '--logLevel', 'error'], { cwd: import.meta.dirname, env: { ...process.env, FIXTURE_ADAPTER_OUT: instrumented }, stdio: 'inherit' });
  } finally {
    rmSync(instrumentation, { force: true });
  }
  const traced = start('server.js', { ...valid, FIXTURE_BUILD: instrumented });
  try {
    const tracedBase = await traced.ready;
    assert.match(traced.output(), /fixture instrumentation loaded[\s\S]*Listening on/, 'the instrumentation ran before the server');
    const { cookie } = await signIn(tracedBase);
    const relayed = upgrade(tracedBase, '/realtime/notices', { Cookie: cookie });
    assert.ok(await until(() => relayed.received().includes('HELLO')), relayed.received() + traced.output());
    relayed.socket.destroy();
  } finally {
    traced.child.kill('SIGKILL');
  }

  // The HTTPS listener, without ORIGIN or a proxy header: the request origin is https, so the Kit's and SvelteKit's origin
  // checks pass, and adapter-node's limits and shutdown apply. The two timeouts are longer than the wait for the exit.
  // The secrets come from files here.
  const [secretFile, stateKeyFile] = [join(directory, 'bff-secret'), join(directory, 'state-key')];
  writeFileSync(secretFile, `${valid.FIXTURE_BFF_SECRET}\n`);
  writeFileSync(stateKeyFile, `${valid.FIXTURE_STATE_KEY}\n`);
  const secrets = { FIXTURE_BFF_SECRET: undefined, FIXTURE_BFF_SECRET_FILE: secretFile, FIXTURE_STATE_KEY: undefined, FIXTURE_STATE_KEY_FILE: stateKeyFile };
  const direct = start('server.js', { ...valid, ...secrets, ORIGIN: undefined, FIXTURE_HTTPS_CERT: certFile, FIXTURE_HTTPS_KEY: keyFile, BODY_SIZE_LIMIT: '1K', KEEP_ALIVE_TIMEOUT: '60', SHUTDOWN_TIMEOUT: '60' });
  try {
    const directBase = (await direct.ready).replace('http:', 'https:');
    const { cookie, csrf } = await signIn(directBase);
    const state = await http(directBase, '/api/state');
    assert.match(state.headers['set-cookie'].find((line) => line.startsWith('__Host-app-context=')), /; Secure/i);
    const form = (origin, body) => http(directBase, '/settings/email?/request', { cookie, origin, accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' }, 'POST', body);
    assert.notEqual((await form('https://app.example', 'a=1')).status, 403);
    assert.equal((await form('http://app.example', 'a=1')).status, 403, 'the same host over http is another origin');
    const tooLarge = await http(directBase, '/api/realtime/prepare', { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf }, 'POST', JSON.stringify({ pad: 'x'.repeat(2_000) }));
    assert.deepEqual([tooLarge.status, JSON.parse(tooLarge.body).code], [413, 'Bff.InputTooLarge'], "adapter-node's limit");
    assert.doesNotMatch(direct.output(), /exceeds limit of/, 'anyone can send one: nothing is logged');
    const relayed = upgrade(directBase, '/realtime/notices', { Cookie: cookie }, 'PING');
    assert.ok(await until(() => relayed.received().includes('echo:PING')), relayed.received() + direct.output());
    assert.equal(seen.at(-1)['x-bff-client-ip'], '127.0.0.1');
    assert.equal(seen.at(-1)['x-bff-secret'], valid.FIXTURE_BFF_SECRET);
    // Open at the signal: the relay, the idle connections of the requests above and one that never starts its handshake.
    const silent = connect(Number(new URL(directBase).port), '127.0.0.1');
    silent.on('error', () => undefined);
    await once(silent, 'connect');
    terminate(direct.child);
    await relayed.closed;
    assert.equal(await Promise.race([direct.exit, sleep(20_000).then(() => 'still running')]), 0, direct.output());
    assert.match(direct.output(), /Realtime closed hub=notices cause=shutdown/);
  } finally {
    direct.child.kill('SIGKILL');
  }

  // A shutdown timeout that ends within the spread: the first relay ends with the signal, the timeout ends the second.
  const cut = start('server.js', { ...valid, FIXTURE_HTTPS_CERT: certFile, FIXTURE_HTTPS_KEY: keyFile, SHUTDOWN_TIMEOUT: '1', FIXTURE_SHUTDOWN_SPREAD_MS: '3000' });
  try {
    const cutBase = (await cut.ready).replace('http:', 'https:');
    const { cookie } = await signIn(cutBase);
    const relays = [1, 2].map(() => upgrade(cutBase, '/realtime/notices', { Cookie: cookie }));
    for (const relay of relays) assert.ok(await until(() => relay.received().includes('HELLO')), relay.received() + cut.output());
    terminate(cut.child);
    assert.equal(await Promise.race([cut.exit, sleep(10_000).then(() => 'still running')]), 0, cut.output());
    assert.deepEqual(cut.output().match(/cause=\w+/g), ['cause=shutdown', 'cause=shutdown'], cut.output());
  } finally {
    cut.child.kill('SIGKILL');
  }

  // A plain GET that waits on an inherited socket before the build listens gets no answer, and HTTPS is served on it.
  // Socket activation is a systemd feature: Windows has no inherited sockets.
  if (!windows) {
    const listener = createNetServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    const activated = start('server.js', { ...valid, FIXTURE_HTTPS_CERT: certFile, FIXTURE_HTTPS_KEY: keyFile }, listener._handle.fd);
    // Only the child holds the socket now, and it accepts nothing yet.
    listener.close();
    try {
      let received = '';
      const waiting = connect(port, '127.0.0.1', () => waiting.write('GET /api/state HTTP/1.1\r\nHost: app.example\r\nConnection: close\r\n\r\n', () => activated.child.stdin.end()));
      waiting.on('data', (chunk) => (received += chunk.toString('latin1')));
      waiting.on('error', () => undefined);
      const closed = new Promise((resolve) => waiting.once('close', resolve));
      await activated.ready;
      await closed;
      assert.doesNotMatch(received, /HTTP\/1\.1/, activated.output());
      assert.equal((await http(`https://127.0.0.1:${port}`, '/api/state')).status, 200, activated.output());
    } finally {
      activated.child.kill('SIGKILL');
    }
  }
  console.log('realtime smoke: passed');
} finally {
  agent.destroy();
  hub.close();
  // Windows refuses to remove the files of a server that is still ending.
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
