// A file from the browser through the BFF on the adapter-cloudflare build in workerd (Miniflare), with a backend that is a
// real HTTP server behind the binding and a browser on a real connection: the largest files at once, bodies with and
// without a length, and refusals a browser gets while it still sends. Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tasselliAuthenticationState, tasselliErrorBody, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionGrant } from '@tasselli/sveltekit-bff/testing';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

const MiB = 1_048_576;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const userOf = (number) => `00000000-0000-4000-8000-00000000000${number}`;

// The person of each access and client cookie, and the access cookies the backend takes for a lapsed session.
const people = new Map();
const lapsed = new Set();
const received = [];
const envelope = (value) => JSON.stringify({ isSuccess: true, value, error: null });
const grant = (user, client) => {
  const [access, refresh, own] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex'), client ?? randomBytes(24).toString('hex')];
  for (const value of [access, refresh, own]) people.set(value, user);
  return tasselliGrantCookies({ access, refresh, client: own });
};
const cookieIn = (request, name) => new RegExp(`__Host-tasselli-${name}=([^;]+)`).exec(request.headers.cookie ?? '')?.[1];
const backend = createServer(async (request, response) => {
  const chunks = [];
  try {
    for await (const chunk of request) chunks.push(chunk);
  } catch {
    return;
  }
  const body = Buffer.concat(chunks);
  const json = (value, status = 200, cookies = []) => response.writeHead(status, { 'content-type': 'application/json', 'set-cookie': cookies }).end(value);
  const user = people.get(cookieIn(request, 'access'));
  if (request.url === '/auth/session/browser/context') return json(JSON.stringify(tasselliSessionContext()), 200, tasselliGrantCookies().slice(2));
  if (request.url === '/auth/identity/login/browser/password') {
    const person = userOf(JSON.parse(body).login[0]);
    return json(envelope(tasselliLoginSignedIn({ session: { userId: person } })), 200, grant(person));
  }
  if (request.url === '/auth/session/browser/refresh') {
    const person = people.get(cookieIn(request, 'refresh'));
    return json(JSON.stringify(tasselliSessionGrant({ session: { userId: person } })), 200, grant(person, cookieIn(request, 'client')));
  }
  if (request.url === '/auth/identity/state') return json(envelope(tasselliAuthenticationState({ userId: user })));
  if (request.url !== '/documents') return response.writeHead(404).end();
  received.push({ user, digest: digest(body), size: body.length, type: request.headers['content-type'], length: request.headers['content-length'], key: request.headers['idempotency-key'] });
  if (lapsed.delete(cookieIn(request, 'access'))) return json(JSON.stringify(tasselliErrorBody('Authentication.InvalidSession')), 401);
  return json(envelope({ size: body.length }));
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
const cookieOf = (answer) => answer.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
try {
  const base = await miniflare.ready;
  // A browser in which person `number` is signed in.
  const signedIn = async (number) => {
    const state = await request('/api/rt/state');
    const login = await request('/api/rt/login/password', {
      method: 'POST',
      headers: { cookie: cookieOf(state), origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': (await state.json()).csrf, 'x-app-request-id': `workers-upload-login-000${number}` },
      body: JSON.stringify({ login: `${number}@example.com`, password: 'correct horse' }),
    });
    assert.equal(login.status, 200, await login.clone().text());
    const cookie = cookieOf(login);
    const { csrf } = await (await request('/api/rt/state', { headers: { cookie } })).json();
    return { cookie, 'x-app-csrf': csrf };
  };
  let keys = 0;
  // An upload the check writes itself, and its answer: whether the browser was still sending when it came.
  const upload = (browser, headers = {}) => {
    const sent = httpRequest(new URL('/api/rt/documents', base), {
      method: 'POST',
      agent: false,
      headers: { origin: 'https://app.example', 'content-type': 'image/png', 'idempotency-key': `workers-upload-${++keys}-0001`, ...browser, ...headers },
    });
    const answer = once(sent, 'response').then(async ([response]) => {
      const sending = !sent.writableEnded;
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      return { status: response.statusCode, sending, code: body.code, size: body.value?.size, wait: Number(response.headers['retry-after']) };
    });
    answer.catch(() => undefined);
    // Workers close the connection of a refused request, which a browser that goes on writing sees after the answer.
    sent.on('error', () => undefined);
    return { sent, answer };
  };
  const whole = (browser, bytes, headers) => {
    const { sent, answer } = upload(browser, { 'content-length': bytes.length, ...headers });
    sent.end(bytes);
    return answer;
  };

  const [ada, ben, cleo] = [await signedIn(1), await signedIn(2), await signedIn(3)];

  // Two of the largest files at once, each sent twice, and again: what they took was given back.
  for (let round = 0; round < 2; round++) {
    received.length = 0;
    lapsed.clear();
    for (const [value, user] of people) if (user) lapsed.add(value);
    const sent = [randomBytes(10 * MiB), randomBytes(10 * MiB)];
    const answers = await Promise.all([whole(ada, sent[0]), whole(ben, sent[1])]);
    assert.deepEqual(answers.map(({ status, size }) => [status, size]), [[200, 10 * MiB], [200, 10 * MiB]]);
    for (const [index, bytes] of sent.entries()) {
      const copies = received.filter(({ user }) => user === userOf(index + 1));
      assert.deepEqual(copies.map((copy) => [copy.digest, copy.length, copy.type]), Array(2).fill([digest(bytes), String(10 * MiB), 'image/png']));
      assert.equal(new Set(copies.map(({ key }) => key)).size, 1);
    }
  }
  lapsed.clear();

  // Without a length, in small pieces and across the blocks.
  received.length = 0;
  const bytes = randomBytes(200_001);
  const pieces = upload(ada);
  for (let from = 0; from < bytes.length; from += 1_001) pieces.sent.write(bytes.subarray(from, from + 1_001));
  pieces.sent.end();
  assert.equal((await pieces.answer).status, 200);
  assert.deepEqual(received.map((copy) => copy.digest), [digest(bytes)]);
  assert.equal((await whole(ada, randomBytes(1))).status, 200);
  assert.equal((await whole(ada, Buffer.alloc(0))).status, 200);
  received.length = 0;

  // A refusal reaches a browser that is still sending: before the read, and in the middle of it.
  const early = async (browser, headers, first) => {
    const { sent, answer } = upload(browser, headers);
    sent.write(first);
    const { status, code, sending, wait } = await answer;
    sent.destroy();
    return { status, code, sending, wait };
  };
  const refused = (status, code) => ({ status, code, sending: true, wait: NaN });
  assert.deepEqual(await early(ada, { 'content-type': 'text/html', 'content-length': MiB }, randomBytes(100_000)), refused(415, 'Bff.UnsupportedMediaType'));
  assert.deepEqual(await early(ada, { 'content-length': 10 * MiB + 1 }, randomBytes(100_000)), refused(413, 'Bff.InputTooLarge'));
  assert.deepEqual(await early(ada, {}, randomBytes(10 * MiB + 65_536)), refused(413, 'Bff.InputTooLarge'));

  // One person has half of the memory, and all of them the whole.
  const holding = [ada, ben].map((browser) => upload(browser));
  for (const { sent } of holding) sent.write(randomBytes(10));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const own = await early(ada, { 'content-length': MiB }, randomBytes(100_000));
  assert.deepEqual([own.status, own.code, own.sending], [429, 'Bff.RateLimited', true]);
  assert.ok(own.wait > 0 && own.wait <= 40, String(own.wait));
  const busy = await early(cleo, { 'content-length': 5 * MiB }, randomBytes(100_000));
  assert.deepEqual([busy.status, busy.code, busy.sending], [503, 'Bff.UploadsBusy', true]);
  for (const { sent } of holding) sent.end();
  assert.deepEqual((await Promise.all(holding.map(({ answer }) => answer))).map(({ status, size }) => [status, size]), [[200, 10], [200, 10]]);
  assert.equal((await whole(cleo, randomBytes(5 * MiB))).status, 200);
  assert.equal((await whole(ada, randomBytes(MiB))).status, 200);
  assert.deepEqual(received.map(({ size }) => size).sort((a, b) => a - b), [10, 10, MiB, 5 * MiB]);

  // A browser that leaves half way sends nothing to the backend.
  received.length = 0;
  const leaving = upload(ada, { 'content-length': MiB });
  leaving.sent.write(randomBytes(100_000), () => leaving.sent.destroy());
  assert.equal((await whole(ben, randomBytes(3))).status, 200);
  assert.deepEqual(received.map(({ size }) => size), [3]);
} finally {
  await miniflare.dispose();
  backend.closeAllConnections();
  backend.close();
}
console.log('workers fixture: upload checks passed in workerd');
