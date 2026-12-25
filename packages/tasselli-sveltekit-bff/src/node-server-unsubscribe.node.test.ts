/// <reference types="node" />
// The one-click unsubscribe pre-handler of the Node server wrapper, on a stand-in adapter-node build whose handler
// refuses a cross-site form POST as SvelteKit does, and a stand-in backend over TLS. Each run is a child process, as a
// product starts it. The real build is exercised by the node fixture (fixtures/node-app/unsubscribe-smoke.mjs).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, assert, beforeAll, test } from 'vitest';
import type { NodeServer, NodeServerOptions } from './node-server.ts';
import type { RealtimeProbeAnswer } from './realtime.ts';

const token = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;
const secret = 's'.padEnd(40, '01234');
const directory = mkdtempSync(join(tmpdir(), 'kit-node-unsubscribe-'));
const [keyFile, certFile] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });

writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
writeFileSync(
  join(directory, 'index.js'),
  `import { createServer } from 'node:http';
import { handler } from './handler.js';
export const server = createServer((req, res) => handler(req, res, () => res.writeHead(404).end()));
server.listen(0, '127.0.0.1', () => console.log('Listening on ' + server.address().port));
`,
);
// SvelteKit's check in miniature: a form POST whose Origin is not the app's is refused before any hook.
writeFileSync(
  join(directory, 'handler.js'),
  `const sink = Symbol.for('tasselli.realtime.upgrade');
export const handler = (req, res) => {
  const target = req[sink];
  if (target?.kind === 'probe') {
    target.answer({ version: 1, prefix: '/realtime', hubs: ['notices'], customSend: process.env.FAKE_CUSTOM === '1' });
    return res.writeHead(204).end();
  }
  if (req.method === 'POST' && req.headers.origin !== 'https://app.example') return res.writeHead(403).end('Cross-site POST form submissions are forbidden');
  res.writeHead(200).end('page');
};
`,
);
const script = join(directory, 'server.mjs');
writeFileSync(
  script,
  `import { readFileSync } from 'node:fs';
import { startNodeServer } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'node-server.ts')).href)};
import { defineBffConfig } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'config.ts')).href)};
const base = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  ...(process.env.FAKE_BINDING ? { backendBinding: 'BACKEND' } : { backendOrigin: process.env.FAKE_BACKEND }),
  bffSecret: ${JSON.stringify(secret)},
  locales: ['en'],
  baseLocale: 'en',
}));
// FAKE_CONFIG_FAILS: the configuration answers at start and fails on every request after it.
let calls = 0;
const config = (event) => {
  if (process.env.FAKE_CONFIG_FAILS && calls++ > 0) throw new TypeError('configuration source down');
  return base(event);
};
const tls = process.env.FAKE_NO_TLS ? undefined : { ca: readFileSync(${JSON.stringify(certFile)}) };
await startNodeServer({
  build: ${JSON.stringify(directory)},
  unsubscribe: { config, ...(process.env.FAKE_REALTIME_TLS ? {} : { tls }), customSend: process.env.FAKE_UNSUBSCRIBE_CUSTOM === '1' },
  realtime: process.env.FAKE_REALTIME ? { ...(process.env.FAKE_REALTIME_TLS ? { tls } : {}) } : false,
});
console.log('READY');
`,
);

type Seen = { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string };
const seen: Seen[] = [];
let backend: Server;
let backendOrigin: string;
let nextAnswer: { status: number; headers?: Record<string, string> } = { status: 200 };
beforeAll(async () => {
  backend = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.writeHead(nextAnswer.status, { server: 'Kestrel', 'set-cookie': 'backend=1', ...nextAnswer.headers }).end('{"detail":"backend"}');
    });
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  backendOrigin = `https://127.0.0.1:${(backend.address() as AddressInfo).port}`;
});
afterAll(() => backend.close());

interface Running {
  child: ChildProcess;
  port: number;
  output: () => string;
}

function start(env: Record<string, string> = {}): Promise<Running> {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, script], { env: { ...process.env, FAKE_BACKEND: backendOrigin, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const port = /Listening on (\d+)/.exec(output)?.[1];
      if (port && output.includes('READY')) {
        clearInterval(timer);
        resolve({ child, port: Number(port), output: () => output });
      }
    }, 20);
    void exit.then((code) => {
      clearInterval(timer);
      reject(Object.assign(new Error(`exited ${code}: ${output}`), { code, output }));
    });
  });
}

function http(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: { host: 'app.example', ...init.headers } }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end(init.body);
  });
}

const formPost = (body = 'List-Unsubscribe=One-Click', headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: '__Host-app-context=abc', 'x-forwarded-for': '203.0.113.9, 198.51.100.4', ...headers },
  body,
});

test('a form POST without Origin under the prefix is forwarded before SvelteKit; outside it SvelteKit refuses it', async () => {
  const server = await start();
  try {
    const refused = await http(server.port, '/account/settings', formPost());
    assert.deepEqual([refused.status, refused.body], [403, 'Cross-site POST form submissions are forbidden']);
    seen.length = 0;
    const answer = await http(server.port, `/notifications/unsubscribe/${token}`, formPost());
    assert.deepEqual([answer.status, answer.body, answer.headers['cache-control'], answer.headers['set-cookie'], answer.headers.server], [200, '', 'no-store', undefined, undefined]);
    assert.strictEqual(seen.length, 1);
    const request = seen[0]!;
    assert.deepEqual([request.method, request.url, request.body], ['POST', `/notifications/unsubscribe/${token}`, 'List-Unsubscribe=One-Click']);
    assert.strictEqual(request.headers['x-bff-secret'], secret);
    assert.strictEqual(request.headers['x-bff-client-ip'], '127.0.0.1', 'the connecting address without ADDRESS_HEADER');
    assert.strictEqual(request.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.strictEqual(request.headers.cookie, undefined);
    assert.strictEqual(request.headers['x-forwarded-for'], undefined);
    assert.strictEqual(request.headers.origin, undefined);
    assert.strictEqual((await http(server.port, '/')).body, 'page', 'other requests reach the build');
    assert.notInclude(server.output(), token, 'the token is never logged');
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('ADDRESS_HEADER and XFF_DEPTH name the client as adapter-node does; a missing header forwards nothing', async () => {
  const server = await start({ ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: '2' });
  try {
    seen.length = 0;
    assert.strictEqual((await http(server.port, `/notifications/unsubscribe/${token}`, formPost())).status, 200);
    assert.strictEqual(seen.at(-1)!.headers['x-bff-client-ip'], '203.0.113.9');
    const missing = await http(server.port, `/notifications/unsubscribe/${token}`, formPost('List-Unsubscribe=One-Click', { 'x-forwarded-for': '' }));
    assert.strictEqual(missing.status, 200);
    const one = await http(server.port, `/notifications/unsubscribe/${token}`, formPost('List-Unsubscribe=One-Click', { 'x-forwarded-for': '203.0.113.9' }));
    assert.strictEqual(one.status, 200);
    assert.strictEqual(seen.length, 1, 'only the request with two addresses was forwarded');
    assert.match(server.output(), /no client address/);
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('large bodies, other types and malformed tokens reach nothing; a 429 passes with Retry-After; a GET passes the 303', async () => {
  const server = await start();
  try {
    seen.length = 0;
    for (const [path, init] of [
      [`/notifications/unsubscribe/${token}`, formPost(`a=${'x'.repeat(9000)}`)],
      [`/notifications/unsubscribe/${token}`, formPost('{}', { 'content-type': 'application/json' })],
      [`/notifications/unsubscribe/${token}x`, formPost()],
      [`/notifications/unsubscribe/${token}?a=1`, formPost()],
    ] as const) {
      const answer = await http(server.port, path, init);
      assert.deepEqual([answer.status, answer.body], [200, ''], path);
    }
    assert.strictEqual(seen.length, 0);
    nextAnswer = { status: 429, headers: { 'retry-after': '12' } };
    const limited = await http(server.port, `/notifications/unsubscribe/${token}`, formPost());
    assert.deepEqual([limited.status, limited.headers['retry-after']], [429, '12']);
    nextAnswer = { status: 303, headers: { location: 'https://app.example/settings/notifications' } };
    const scanner = await http(server.port, `/notifications/unsubscribe/${token}`);
    assert.deepEqual([scanner.status, scanner.headers.location], [303, 'https://app.example/settings/notifications']);
    assert.strictEqual(seen.at(-1)!.method, 'GET');
    nextAnswer = { status: 303, headers: { location: `${backendOrigin}/x` } };
    assert.strictEqual((await http(server.port, `/notifications/unsubscribe/${token}`)).status, 404, 'a redirect naming the backend never passes');
  } finally {
    nextAnswer = { status: 200 };
    server.child.kill('SIGKILL');
  }
});

test('an unreachable backend answers the same 200; realtime stays optional and keeps its start-up checks', async () => {
  const unreachable = await start({ FAKE_NO_TLS: '1' });
  try {
    seen.length = 0;
    const answer = await http(unreachable.port, `/notifications/unsubscribe/${token}`, formPost());
    assert.deepEqual([answer.status, answer.body], [200, '']);
    assert.strictEqual(seen.length, 0, 'the self-signed backend refuses the connection without the CA');
    assert.match(unreachable.output(), /the backend could not be reached/);
  } finally {
    unreachable.child.kill('SIGKILL');
  }
  const withRealtime = await start({ FAKE_REALTIME: '1', FAKE_REALTIME_TLS: '1', FAKE_CUSTOM: '1' });
  try {
    assert.strictEqual((await http(withRealtime.port, `/notifications/unsubscribe/${token}`, formPost())).status, 200);
    assert.strictEqual(seen.length, 1, 'realtime.tls serves the unsubscribe forwarder too');
  } finally {
    withRealtime.child.kill('SIGKILL');
  }
  for (const [env, message] of [
    [{ FAKE_BINDING: '1' }, /a backend binding cannot be reached from Node/],
    [{ FAKE_REALTIME: '1', FAKE_CUSTOM: '1', FAKE_NO_TLS: '1' }, /needs realtime\.tls/],
    [{ FAKE_UNSUBSCRIBE_CUSTOM: '1', FAKE_NO_TLS: '1' }, /unsubscribe\.customSend\): startNodeServer needs unsubscribe\.tls or realtime\.tls/],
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
});

// Every answer on the prefix carries the token-path headers, the failure path included.
test('a request that fails inside the forwarder still answers with the token-path headers', async () => {
  const server = await start({ FAKE_CONFIG_FAILS: '1' });
  try {
    for (const [init, status] of [[formPost(), 200], [{}, 404]] as const) {
      const answer = await http(server.port, `/notifications/unsubscribe/${token}`, init);
      assert.strictEqual(answer.status, status);
      assert.deepEqual([answer.headers['cache-control'], answer.headers['referrer-policy'], answer.headers['x-robots-tag'], answer.body], ['no-store', 'no-referrer', 'noindex', '']);
    }
    assert.match(server.output(), /the request failed: TypeError/);
  } finally {
    server.child.kill('SIGKILL');
  }
});

// Type-level (svelte-check): a caller that does not pass realtime: false keeps a defined probe answer. Never called.
async function typedStart(options: NodeServerOptions): Promise<[RealtimeProbeAnswer, undefined, NodeServer]> {
  const { startNodeServer } = await import('./node-server.ts');
  const on = await startNodeServer(options);
  const off = await startNodeServer({ ...options, realtime: false });
  return [on.realtime, off.realtime, on];
}

test('startNodeServer keeps a defined realtime answer for callers that keep realtime on', () => {
  assert.isFunction(typedStart);
});
