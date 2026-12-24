/// <reference types="node" />
// The HTTPS listener of the Node server wrapper on a stand-in adapter-node build. Each run is a child process, as a
// product starts it, and every certificate is made here, valid for one day. The real build, with its origin rules, the
// realtime relay and the shutdown, is exercised by the node fixture (fixtures/node-app/realtime-smoke.mjs).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type ConnectionOptions } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { assert, test } from 'vitest';
import { startNodeServer, type NodeHttpsOptions } from './node-server.ts';

const directory = mkdtempSync(join(tmpdir(), 'kit-node-https-'));
function certificate(name: string) {
  const [keyFile, certFile] = [join(directory, `${name}-key.pem`), join(directory, `${name}-cert.pem`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const cert = readFileSync(certFile, 'utf8');
  return { keyFile, certFile, cert, key: readFileSync(keyFile, 'utf8'), fingerprint: new X509Certificate(cert).fingerprint256 };
}
const first = certificate('first');
const second = certificate('second');

writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
writeFileSync(
  join(directory, 'index.js'),
  `import { createServer } from 'node:http';
import { handler } from './handler.js';
export const server = createServer((req, res) => handler(req, res, () => res.writeHead(404).end()));
if (process.env.FAKE_BARE) server.removeAllListeners('connection');
server.listen(process.env.LISTEN_FDS ? { fd: 3 } : { port: 0, host: '0.0.0.0' }, () => console.log('Listening on ' + server.address().port));
setInterval(() => server.getConnections((_error, count) => console.log('OPEN ' + count)), 100).unref();
// adapter-node's shutdown in miniature.
process.on('SIGTERM', () => {
  server.closeIdleConnections();
  const timer = setTimeout(() => server.closeAllConnections(), Number(process.env.SHUTDOWN_TIMEOUT) * 1000);
  server.close(() => clearTimeout(timer));
});
`,
);
writeFileSync(join(directory, 'handler.js'), `if (process.env.FAKE_HANGUP) {
  process.kill(process.pid, 'SIGHUP');
  await new Promise((resolve) => setTimeout(resolve, 200));
}
export const handler = (req, res) => res.writeHead(200).end(JSON.stringify({ encrypted: req.socket.encrypted === true, address: req.socket.remoteAddress }));\n`);
const script = join(directory, 'server.mjs');
writeFileSync(
  script,
  `import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import tls from 'node:tls';
if (process.env.FAKE_ACTIVATION) {
  process.env.LISTEN_PID = String(process.pid);
  for await (const _ of process.stdin);
}
if (process.env.FAKE_LIMIT) {
  const { createServer } = tls;
  tls.createServer = (options) => {
    console.log('LIMIT ' + options.handshakeTimeout);
    return createServer({ ...options, handshakeTimeout: Number(process.env.FAKE_LIMIT) });
  };
  syncBuiltinESMExports();
}
const { startNodeServer } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'node-server.ts')).href)});
const { FAKE_CERT: certFile, FAKE_KEY: keyFile, FAKE_VALUES: values } = process.env;
const https = values ? { cert: readFileSync(certFile), key: readFileSync(keyFile, 'utf8') } : { certFile, keyFile };
await startNodeServer({ build: ${JSON.stringify(directory)}, realtime: false, ...(certFile ? { https } : {}) });
console.log('READY');
`,
);

interface Running {
  child: ChildProcess;
  port: number;
  output: () => string;
}

// `inherited` is a listening socket the child gets as fd 3; the child goes on once `ready` settles.
function start(env: Record<string, string> = {}, inherited?: { fd: number; ready: Promise<unknown> }): Promise<Running> {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, script], { env: { ...process.env, ADDRESS_HEADER: '', ...env }, stdio: inherited ? ['pipe', 'pipe', 'pipe', inherited.fd] : ['ignore', 'pipe', 'pipe'] });
  void inherited?.ready.then(() => child.stdin!.end());
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const port = /Listening on (\d+)/.exec(output)?.[1];
      if (port && output.includes('READY')) {
        clearInterval(timer);
        resolve({ child, port: Number(port), output: () => output });
      }
    }, 20);
    child.once('exit', (code) => {
      clearInterval(timer);
      reject(Object.assign(new Error(`exited ${code}: ${output}`), { code, output }));
    });
  });
}

async function until(check: () => boolean) {
  for (let waited = 0; waited < 5_000 && !check(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
}

function get(port: number, ca: string, host = '127.0.0.1') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    // Another address of this machine is not in the certificate, so only its chain is checked there.
    const request = httpsRequest({ host, port, path: '/', ca, agent: false, ...(host === '127.0.0.1' ? {} : { checkServerIdentity: () => undefined }) }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode!, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

// One handshake: the version, the protocol and the certificate the server answered, or the error code.
function handshake(port: number, options: ConnectionOptions = {}) {
  return new Promise<{ version?: string | null; alpn?: string | false | null; fingerprint?: string; error?: string }>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...options }, () => {
      resolve({ version: socket.getProtocol(), alpn: socket.alpnProtocol, fingerprint: socket.getPeerCertificate().fingerprint256 });
      socket.destroy();
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve({ error: error.code }));
  });
}

// What a plain-text request gets before the server closes the connection. `sent` runs once the request is written.
function plain(port: number, sent: () => void = () => undefined) {
  return new Promise<string>((resolve) => {
    let received = '';
    const socket = netConnect(port, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost: app.example\r\nConnection: close\r\n\r\n', () => sent()));
    socket.on('data', (chunk) => (received += chunk.toString('latin1')));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(received));
  });
}

const files = { FAKE_CERT: first.certFile, FAKE_KEY: first.keyFile };

test('without https the build answers plain HTTP as before', async () => {
  const server = await start();
  try {
    assert.match(await plain(server.port), /^HTTP\/1\.1 200 OK\r\n[\s\S]*"encrypted":false/);
    assert.isDefined((await handshake(server.port)).error);
    assert.notInclude(server.output(), '[https]');
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('a verified HTTPS request is served from certificate files and from values, and plain HTTP gets no answer', async () => {
  for (const env of [files, { ...files, FAKE_VALUES: '1' }]) {
    const server = await start(env);
    try {
      const answer = await get(server.port, first.cert);
      assert.strictEqual(answer.status, 200);
      assert.deepEqual(JSON.parse(answer.body), { encrypted: true, address: '127.0.0.1' }, 'the request keeps the address of its peer');
      assert.notInclude(await plain(server.port), 'HTTP/1.1');
      const offered = await handshake(server.port, { ALPNProtocols: ['h2', 'http/1.1'] });
      assert.strictEqual(offered.alpn, 'http/1.1');
      assert.include(server.output(), '[https] serving HTTPS only');
    } finally {
      server.child.kill('SIGKILL');
    }
  }
}, 20_000);

const external = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;

test.skipIf(external === undefined)('the client address warning works over HTTPS', async () => {
  const server = await start(files);
  try {
    assert.strictEqual((await get(server.port, first.cert, external!)).status, 200);
    assert.isTrue(await until(() => server.output().includes('[address]')), server.output());
    assert.include(server.output(), 'Without a proxy leave it unset');
  } finally {
    server.child.kill('SIGKILL');
  }
});

// The child runs with Node's own minimum lowered to TLS 1.0 and every cipher allowed: only the listener's minimum refuses.
const permissive = { ...files, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --tls-min-v1.0 --tls-cipher-list=DEFAULT@SECLEVEL=0`.trim() };
const tls11: ConnectionOptions = { minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' };

test('TLS 1.2 and 1.3 are served and TLS 1.1 is refused by version, and a Node flag can only raise the minimum', async () => {
  const server = await start(permissive);
  try {
    assert.strictEqual((await handshake(server.port, { maxVersion: 'TLSv1.2' })).version, 'TLSv1.2');
    assert.strictEqual((await handshake(server.port)).version, 'TLSv1.3');
    assert.deepEqual(await handshake(server.port, tls11), { error: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
  } finally {
    server.child.kill('SIGKILL');
  }
  const strict = await start({ ...files, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --tls-min-v1.3`.trim() });
  try {
    assert.strictEqual((await handshake(strict.port)).version, 'TLSv1.3');
    assert.deepEqual(await handshake(strict.port, { maxVersion: 'TLSv1.2' }), { error: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
  } finally {
    strict.child.kill('SIGKILL');
  }
}, 20_000);

test('a peer that leaves before or fails the handshake leaves no connection open', async () => {
  const server = await start(files);
  try {
    const gone = netConnect(server.port, '127.0.0.1', () => gone.end());
    await new Promise((resolve) => gone.once('close', resolve));
    await plain(server.port);
    const from = server.output().length;
    assert.isTrue(await until(() => server.output().slice(from).includes('OPEN 0')), server.output());
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('a silent connection is dropped at the handshake limit of 10 seconds', async () => {
  // The child shortens the limit it was given, after printing it.
  const server = await start({ ...files, FAKE_LIMIT: '200' });
  try {
    assert.include(server.output(), 'LIMIT 10000\n');
    const silent = netConnect(server.port, '127.0.0.1');
    let closed = false;
    silent.once('close', () => (closed = true));
    assert.isTrue(await until(() => closed), server.output());
  } finally {
    server.child.kill('SIGKILL');
  }
});

// POSIX signals and inherited sockets only: on Windows child.kill(signal) ends the child without running any handler.
const posix = process.platform !== 'win32';

test.runIf(posix)('a silent connection does not outlive the shutdown timeout', async () => {
  const server = await start({ ...files, SHUTDOWN_TIMEOUT: '1' });
  try {
    const silent = netConnect(server.port, '127.0.0.1');
    silent.on('error', () => undefined);
    assert.isTrue(await until(() => server.output().includes('OPEN 1')), server.output());
    server.child.kill('SIGTERM');
    // Well before the handshake limit.
    assert.isTrue(await until(() => server.child.exitCode !== null), 'still running');
    assert.strictEqual(server.child.exitCode, 0);
  } finally {
    server.child.kill('SIGKILL');
  }
}, 20_000);

test.runIf(posix)('a handshake that starts after the shutdown timeout is not served', async () => {
  const server = await start({ ...files, SHUTDOWN_TIMEOUT: '1' });
  try {
    const late = netConnect(server.port, '127.0.0.1');
    late.on('error', () => undefined);
    assert.isTrue(await until(() => server.output().includes('OPEN 1')), server.output());
    server.child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.strictEqual(late.destroyed ? 'closed' : (await handshake(server.port, { socket: late })).version, 'closed');
    assert.isTrue(await until(() => server.child.exitCode !== null), 'still running');
    assert.strictEqual(server.child.exitCode, 0);
  } finally {
    server.child.kill('SIGKILL');
  }
}, 20_000);

test.runIf(posix)('an inherited socket serves HTTPS, and a plain request already waiting on it gets no answer', async () => {
  const listener = createNetServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  let sent = () => undefined as void;
  const ready = new Promise<void>((resolve) => (sent = resolve));
  const starting = start({ ...files, FAKE_ACTIVATION: '1', LISTEN_FDS: '1' }, { fd: (listener as unknown as { _handle: { fd: number } })._handle.fd, ready });
  // The child holds the socket now and accepts nothing yet: the request waits in the backlog until the build listens.
  listener.close();
  const waiting = plain(port, sent);
  const server = await starting;
  try {
    assert.strictEqual(server.port, port);
    assert.notInclude(await waiting, 'HTTP/1.1');
    assert.strictEqual((await get(port, first.cert)).status, 200);
  } finally {
    server.child.kill('SIGKILL');
  }
}, 20_000);

test.runIf(posix)('SIGHUP while the build is imported reads the files again instead of ending the process', async () => {
  const server = await start({ ...files, FAKE_HANGUP: '1' });
  try {
    assert.include(server.output(), '[https] the certificate was read again.');
    assert.strictEqual((await get(server.port, first.cert)).status, 200);
  } finally {
    server.child.kill('SIGKILL');
  }
});

// On Windows a new certificate needs a restart.
test.runIf(posix)('SIGHUP reads the files again, keeps the minimum version, and keeps the certificate in use when they are wrong', async () => {
  const current = { FAKE_CERT: join(directory, 'current-cert.pem'), FAKE_KEY: join(directory, 'current-key.pem') };
  const put = (cert: string, key: string) => {
    copyFileSync(cert, current.FAKE_CERT);
    copyFileSync(key, current.FAKE_KEY);
  };
  put(first.certFile, first.keyFile);
  const server = await start({ ...permissive, ...current });
  try {
    assert.strictEqual((await handshake(server.port)).fingerprint, first.fingerprint);
    put(second.certFile, second.keyFile);
    assert.strictEqual((await handshake(server.port)).fingerprint, first.fingerprint, 'not before the signal');
    server.child.kill('SIGHUP');
    assert.isTrue(await until(() => server.output().includes('[https] the certificate was read again.')), server.output());
    assert.strictEqual((await handshake(server.port)).fingerprint, second.fingerprint);
    assert.deepEqual(await handshake(server.port, tls11), { error: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });

    put(first.certFile, second.keyFile);
    server.child.kill('SIGHUP');
    assert.isTrue(await until(() => /cannot be used \(\w+\): the certificate in use stays\./.test(server.output())), server.output());
    assert.strictEqual((await handshake(server.port)).fingerprint, second.fingerprint);
    assert.strictEqual((await get(server.port, second.cert)).status, 200);
  } finally {
    server.child.kill('SIGKILL');
  }
}, 20_000);

test('a certificate or key that cannot be read or used stops the start before the build listens, and prints neither path nor key', async () => {
  const empty = join(directory, 'empty.pem');
  writeFileSync(empty, '');
  const missing = join(directory, 'missing.pem');
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ FAKE_CERT: missing }, /\[https\] https\.certFile cannot be read \(ENOENT\)/],
    [{ FAKE_KEY: missing }, /\[https\] https\.keyFile cannot be read \(ENOENT\)/],
    [{ FAKE_KEY: directory }, /\[https\] https\.keyFile cannot be read \(EISDIR\)/],
    // The key itself where its path belongs.
    [{ FAKE_KEY: first.key }, /\[https\] https\.keyFile cannot be read \(\w+\)/],
    [{ FAKE_KEY: second.keyFile }, /\[https\] the certificate and key of https cannot be used \(\w+\)/],
    [{ FAKE_CERT: empty }, /cannot be used \(\w+\)/],
    [{ FAKE_KEY: empty }, /cannot be used \(\w+\)/],
  ];
  for (const [env, message] of cases) {
    const failed = await start({ ...files, ...env }).then(
      (running) => {
        running.child.kill('SIGKILL');
        return { code: -1, output: running.output() };
      },
      (error: { code: number; output: string }) => error,
    );
    assert.strictEqual(failed.code, 1, failed.output);
    assert.match(failed.output, message);
    assert.notMatch(failed.output, /Listening|unknown error|PRIVATE KEY|\.pem/);
    assert.notInclude(failed.output, first.key.split('\n')[1]!);
  }
}, 20_000);

test('a build whose server takes no connections stops the start', async () => {
  const failed = await start({ ...files, FAKE_BARE: '1' }).then(
    (running) => {
      running.child.kill('SIGKILL');
      return { code: -1, output: running.output() };
    },
    (error: { code: number; output: string }) => error,
  );
  assert.strictEqual(failed.code, 1, failed.output);
  assert.match(failed.output, /\[https\] adapter-node's server has no connection listener/);
});

test('https without a full pair, or with values and files together, throws before the build is imported', async () => {
  const { cert, key, certFile, keyFile } = first;
  for (const https of [null, {}, { cert }, { key }, { certFile }, { keyFile }, { cert, keyFile }, { cert, key, certFile, keyFile }, { cert: '', key }, { cert, key: 5 }, { certFile, keyFile: '' }, { certFile, keyFile: Buffer.from(key) }]) {
    const failed = await startNodeServer({ build: join(directory, 'no-build'), realtime: false, https: https as unknown as NodeHttpsOptions }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.instanceOf(failed, TypeError);
    assert.strictEqual((failed as TypeError).message, 'https needs cert and key, or certFile and keyFile.');
  }
});
