// A file through the BFF on the adapter-cloudflare build in workerd (Miniflare): a backend that is a real HTTP server
// behind the binding, and a browser on a real connection, so a length, a connection that breaks and one that is left are
// what they are on the wire. Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { tasselliErrorBody, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionGrant } from '@tasselli/sveltekit-bff/testing';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

const bytes = randomBytes(3_000_000);
const table = Buffer.from('a,b\n'.repeat(100_000));
// How the backend's answer of each file ended: true when it was sent in full.
const closed = {};
let access = 'a1';
const envelope = (value) => JSON.stringify({ isSuccess: true, value, error: null });
const answers = {
  '/auth/session/browser/context': (_request, response) => response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': tasselliGrantCookies().slice(2) }).end(JSON.stringify(tasselliSessionContext())),
  '/auth/identity/login/browser/password': (_request, response) => response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': tasselliGrantCookies({ access: 'a1' }) }).end(envelope(tasselliLoginSignedIn())),
  '/auth/session/browser/refresh': (_request, response) => response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': tasselliGrantCookies({ access }) }).end(JSON.stringify(tasselliSessionGrant())),
  '/documents/picture/content': (_request, response) => response.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length, 'content-disposition': 'attachment; filename="a.png"', 'x-internal': 'hidden' }).end(bytes),
  '/documents/table/content': (_request, response) => response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync(table)),
  '/documents/broken/content': (_request, response) => {
    response.writeHead(200, { 'content-length': bytes.length }).write(bytes.subarray(0, 100_000));
    setTimeout(() => response.destroy(), 200);
  },
  '/documents/stalled/content': (_request, response) => response.writeHead(200, { 'content-length': bytes.length }).write(bytes.subarray(0, 100_000)),
  '/documents/endless/content': (_request, response) => {
    const push = () => {
      while (!response.destroyed && response.write(bytes.subarray(0, 65_536)));
    };
    response.on('drain', push).writeHead(200);
    push();
  },
  '/documents/missing/content': (_request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify(tasselliErrorBody('Documents.NotFound'))),
};
const asked = [];
const encodings = [];
const backend = createServer((request, response) => {
  asked.push(request.url);
  if (request.url === '/documents/picture/content') encodings.push(request.headers['accept-encoding']);
  if (request.url.startsWith('/documents/')) {
    if (!request.headers.cookie?.includes(`access=${access}`)) return response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify(tasselliErrorBody('Authentication.InvalidSession')));
    response.on('close', () => (closed[request.url.split('/')[2]] = response.writableFinished));
  }
  (answers[request.url] ?? ((_request, other) => other.writeHead(404).end()))(request, response);
});
backend.listen(0, '127.0.0.1');
await once(backend, 'listening');

const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    upstream: 'https://app.example',
    modules,
    modulesRoot: workerDirectory,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'), FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234') },
    serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: { external: { address: `127.0.0.1:${backend.address().port}`, http: {} } } },
  }),
);

const request = (path, init) => miniflare.dispatchFetch(`https://app.example${path}`, init);
const until = async (check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), check.toString());
};
const cookieOf = (answer) => answer.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];

try {
  const base = await miniflare.ready;
  const state = await request('/api/rt/state');
  const login = await request('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie: cookieOf(state), origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': (await state.json()).csrf, 'x-app-request-id': 'workers-download-login-0001' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = cookieOf(login);

  // A browser: `leaveAfter` closes the connection once that many bytes came, `pauseAfter` stops reading until `resume`.
  const download = (path, { leaveAfter, pauseAfter, method = 'GET' } = {}) =>
    new Promise((resolve, reject) => {
      const sent = httpRequest(new URL(path, base), { method, agent: false, headers: { cookie } }, (answer) => {
        const chunks = [];
        let size = 0;
        const done = () => resolve({ status: answer.statusCode, headers: answer.headers, body: Buffer.concat(chunks), complete: answer.complete });
        answer.on('data', (chunk) => {
          chunks.push(chunk);
          size += chunk.length;
          if (leaveAfter !== undefined && size >= leaveAfter) sent.destroy();
          if (pauseAfter !== undefined && size >= pauseAfter.bytes) {
            answer.pause();
            void pauseAfter.until().then(() => answer.resume(), reject);
            pauseAfter = undefined;
          }
        });
        answer.on('error', () => undefined);
        answer.on('close', done);
      });
      sent.on('error', (error) => (sent.res ? undefined : reject(error)));
      sent.end();
    });
  let reported = 0;
  // The outcomes the BFF observed since the last look.
  const outcomes = async () => {
    const all = await (await request('/api/rt/documents')).json();
    return all.slice(reported, (reported = all.length));
  };

  const picture = await download('/api/rt/documents/picture?inline');
  assert.deepEqual([picture.status, picture.complete, picture.body.equals(bytes)], [200, true, true]);
  assert.equal(picture.headers['content-length'], String(bytes.length), 'the browser can show how much is left');
  assert.deepEqual(encodings, ['identity'], 'a compressed file would have no length');
  assert.equal(picture.headers['content-type'], 'image/png');
  assert.equal(picture.headers['content-disposition'], 'inline; filename="a.png"');
  assert.match(picture.headers['content-security-policy'], /; sandbox$/);
  assert.equal(picture.headers['x-frame-options'], 'DENY', 'from the handle');
  assert.equal(picture.headers['x-internal'], undefined);

  const unpacked = await download('/api/rt/documents/table?inline');
  assert.ok(unpacked.complete && unpacked.body.equals(table));
  assert.deepEqual([unpacked.headers['content-length'], unpacked.headers['content-type'], unpacked.headers['content-disposition']], [undefined, 'application/octet-stream', 'attachment']);
  assert.deepEqual(await outcomes(), ['ok', 'ok']);

  const missing = await download('/api/rt/documents/missing');
  assert.deepEqual([missing.status, JSON.parse(missing.body).code], [404, 'Documents.NotFound']);
  assert.deepEqual(await outcomes(), ['error']);

  const broken = await download('/api/rt/documents/broken');
  assert.ok(!broken.complete && broken.body.length <= 100_000);
  assert.deepEqual(await outcomes(), ['error']);

  const stalled = await download('/api/rt/documents/stalled');
  assert.ok(!stalled.complete);
  await until(() => closed.stalled === false);
  assert.deepEqual(await outcomes(), ['timeout']);

  // The browser leaves: a file that flows, and one whose backend is silent just then.
  for (const name of ['endless', 'stalled']) {
    delete closed[name];
    await download(`/api/rt/documents/${name}`, { leaveAfter: 1_000 });
    await until(() => closed[name] === false);
    assert.deepEqual(await outcomes(), ['aborted'], name);
  }

  // A HEAD request gets the headers at once, and the call to the backend ends.
  delete closed.stalled;
  const head = await download('/api/rt/documents/stalled', { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers['content-length'], head.body.length], [200, String(bytes.length), 0]);
  await until(() => closed.stalled === false);
  assert.deepEqual(await outcomes(), ['aborted']);

  delete closed.endless;
  const paused = await download('/api/rt/documents/endless', { pauseAfter: { bytes: 1_000, until: () => until(() => closed.endless === false) } });
  assert.ok(!paused.complete, 'a pause longer than the time limit loses the file');
  assert.deepEqual(await outcomes(), ['timeout']);

  // The session is renewed before the first byte, and another request of the browser is served during the file.
  access = 'a2';
  let during;
  const renewed = await download('/api/rt/documents/picture', { pauseAfter: { bytes: 1_000, until: async () => (during = await request('/api/rt/hold?hold=0', { method: 'POST', headers: { cookie, origin: 'https://app.example' } })) } });
  assert.ok(renewed.complete && renewed.body.equals(bytes));
  assert.equal(during.status, 200);
  assert.deepEqual(asked.slice(-3), ['/documents/picture/content', '/auth/session/browser/refresh', '/documents/picture/content']);
  assert.deepEqual(await outcomes(), ['error', 'ok']);
} finally {
  await miniflare.dispose();
  backend.closeAllConnections();
  backend.close();
}
console.log('workers fixture: download checks passed in workerd');
