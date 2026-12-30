// The same comparison in workerd: the adapter-cloudflare build of fixtures/workers-app and the Worker of this fixture, both in
// Miniflare with one stand-in backend. Local only; nothing is deployed.
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tasselliAuthenticationState, tasselliErrorResponse, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse } from '@tasselli/bff/testing';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { compare, cookieOf, jsonOf } from './parity.mjs';

const origin = 'https://app.example';

async function start(directory) {
  const wrangler = JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8'));
  const files = (await readdir(directory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
  let signedIn = false;
  const backend = async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext(), { cookies: tasselliGrantCookies().slice(2) });
    if (pathname === '/auth/identity/login/browser/password') {
      signedIn = true;
      return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers: tasselliGrantCookies().map((line) => ['set-cookie', line]) });
    }
    if (pathname === '/auth/session/browser/logout') {
      signedIn = false;
      return new Response(null, { status: 204 });
    }
    if (pathname === '/auth/identity/state') return signedIn ? tasselliSuccessResponse(tasselliAuthenticationState({ session: { absoluteExpiresAt: '2099-01-01T00:00:00.000Z' } })) : tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
    if (pathname === '/documents') return tasselliSuccessResponse({ size: (await request.arrayBuffer()).byteLength });
    return new Response(null, { status: 404 });
  };
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(directory, file) })),
      modulesRoot: directory,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags,
      bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'), FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'), FIXTURE_BACKEND_BINDING: 'BACKEND' },
      serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: backend },
    }),
  );
  const send = async (path, { host = 'app.example', ...init } = {}) => {
    const response = await miniflare.dispatchFetch(`https://${host}${path}`, { redirect: 'manual', ...init });
    return { status: response.status, headers: Object.fromEntries(response.headers), cookies: response.headers.getSetCookie(), body: await response.text() };
  };
  // A body that declares `length` and of which only a little is sent: the answer comes before the rest, and a client that
  // goes on writing would sometimes lose it.
  send.early = async (path, length, headers, method = 'POST') => {
    const sent = httpRequest(new URL(path, await miniflare.ready), { method, agent: false, headers: { ...headers, 'content-length': length, 'mf-original-url': `${origin}${path}` } });
    const answered = once(sent, 'response');
    sent.write(new Uint8Array(Math.min(length, 1000)));
    const [response] = await answered;
    sent.on('error', () => undefined);
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) body += chunk;
    sent.destroy();
    return { status: response.statusCode, headers: response.headers, cookies: response.headers['set-cookie'] ?? [], body };
  };
  return { send, stop: () => miniflare.dispose() };
}

const get = (path, headers) => (send) => send(path, { headers });
let ids = 0;
const write = (path, body, headers = {}) => async (send, memory) => {
  const answer = await send(path, { method: 'POST', headers: { cookie: memory.cookie, origin, 'content-type': 'application/json', 'x-app-csrf': memory.csrf, 'x-app-request-id': `parity-${String(++ids).padStart(16, '0')}`, ...headers }, body: typeof body === 'function' ? body() : body, duplex: 'half' });
  memory.cookie = cookieOf(answer) ?? memory.cookie;
  memory.csrf = (answer.body.startsWith('{') && jsonOf(answer).state?.csrf) || memory.csrf;
  return answer;
};
const state = async (send, memory) => {
  const answer = await send('/api/rt/state', { headers: memory.cookie ? { cookie: memory.cookie } : {} });
  memory.cookie = cookieOf(answer) ?? memory.cookie;
  memory.csrf = jsonOf(answer).csrf ?? memory.csrf;
  return answer;
};
// Made for each side: a stream is sent once.
const streamed = (chunks) => () => new ReadableStream({
  start(controller) {
    for (let index = 0; index < chunks; index++) controller.enqueue(new Uint8Array(65_536));
    controller.close();
  },
});
const image = (key) => ({ 'content-type': 'image/png', 'idempotency-key': `parity-upload-${key}` });
const form = 'application/x-www-form-urlencoded';

const requests = [
  ['a call to the backend', get('/api/orders/7', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de', 'x-forwarded-for': '198.51.100.1' })],
  ['the same for HEAD', (send) => send('/api/orders/7', { method: 'HEAD' })],
  // Sent whole: fetch makes no such request.
  ['a GET with a body', (send) => send.early('/api/orders/7', 5, {}, 'GET'), 200],
  ['a HEAD with a body', (send) => send.early('/api/orders/7', 5, {}, 'HEAD'), 200],
  ['an error of the backend', get('/api/orders/404')],
  ['the state of a BFF without a store', get('/api/state')],
  ['a path outside the API', get('/health', { 'cf-ray': '0123456789abcdef-MXP' })],
  ['robots.txt', get('/robots.txt')],
  ['another host', (send) => send('/api/orders/7', { host: 'evil.example' }), 421],
  ['an unknown path of the API', get('/api/nothing'), [404, 404]],
  ['a bad escape', get('/api/orders/%zz'), [400, 404]],
  ['the first state of a browser', state],
  ['a write without the token', write('/api/rt/login/password', '{}', { 'x-app-csrf': 'x'.repeat(43) }), 403],
  ['a write from another origin', write('/api/rt/login/password', '{}', { origin: 'https://evil.example' }), 403],
  ['a write that is not JSON', write('/api/rt/login/password', 'login=ada', { 'content-type': form }), 415],
  ['a form from another origin', write('/api/rt/login/password', 'login=ada', { origin: 'https://evil.example', 'content-type': form }), [403, 403]],
  ['a form from null', write('/api/rt/login/password', 'login=ada', { origin: 'null', 'content-type': 'text/plain' }), [403, 403]],
  ['a write over the limit of the operation', write('/api/rt/login/password', JSON.stringify({ login: 'x'.repeat(70_000) })), 413],
  ['the event stream before a sign-in', (send, { cookie }) => send('/api/rt/notifications/stream', { headers: { cookie } })],
  ['a login', write('/api/rt/login/password', JSON.stringify({ login: 'ada@example.com', password: 'correct horse' })), 200],
  ['the state of the signed-in person', state],
  ['an upload', write('/api/rt/documents', new Uint8Array(3_000_000), image('0000000001')), 200],
  ['an upload without a length', write('/api/rt/documents', streamed(20), image('0000000002')), 200],
  ['an upload over its limit', (send, { cookie, csrf }) => send.early('/api/rt/documents', 10_485_761, { cookie, origin, 'x-app-csrf': csrf, ...image('0000000003') }), 413],
  ['a sign-out', write('/api/rt/session/sign-out', '{}'), 200],
  ['the state after it', state],
];

const [kit, web] = await Promise.all([start(join(import.meta.dirname, '..', 'workers-app', '.svelte-kit', 'cloudflare', 'worker')), start(join(import.meta.dirname, 'dist', 'worker'))]);
try {
  await compare(requests, { kit: kit.send, web: web.send });
} finally {
  await Promise.all([kit.stop(), web.stop()]);
}
