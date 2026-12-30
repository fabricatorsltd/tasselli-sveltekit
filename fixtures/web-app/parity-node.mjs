// The requests of the static application and of a hostile client, against the adapter-node build of fixtures/node-app and the
// plain Node server of this fixture: one backend, one configuration.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, cookieOf, jsonOf } from './parity.mjs';

const origin = 'https://app.example';
const directory = await mkdtemp(join(tmpdir(), 'fixture-web-parity-'));
const builds = { kit: ['../node-app', 'build/index.js'], web: ['.', 'dist/server.js'] };

async function start(side, env) {
  const [folder, entry] = builds[side];
  const server = spawn(process.execPath, [entry], {
    cwd: join(import.meta.dirname, folder),
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      ORIGIN: origin,
      FIXTURE_PUBLIC_ORIGIN: origin,
      FIXTURE_BACKEND_ORIGIN: 'https://api.example',
      FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
      FIXTURE_STATE_DIRECTORY: join(await mkdtemp(join(directory, side)), 'contexts'),
      FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
      FIXTURE_SINGLE_NODE: 'true',
      FIXTURE_PROVIDERS: 'apple,google',
      ...env,
    },
  });
  const base = await new Promise((resolve, reject) => {
    let output = '';
    server.stdout.on('data', (chunk) => {
      output += chunk;
      const found = /Listening on (http:\/\/\S+)/.exec(output);
      if (found) resolve(found[1]);
    });
    server.once('exit', (code) => reject(new Error(`${side} exited with ${code}: ${output}`)));
  });
  // The path as it is: URL would resolve the hostile ones.
  const send = (path, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const { hostname, port } = new URL(base);
      const request = httpRequest({ hostname, port, path, method, headers: { host: 'app.example', ...headers } }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => resolve({ status: response.statusCode, headers: response.headers, cookies: response.headers['set-cookie'] ?? [], body: text }));
      });
      request.on('error', reject);
      request.end(body);
    });
  return { send, stop: async () => (server.kill(), await once(server, 'exit')) };
}

const get = (path, headers) => (send) => send(path, { headers });
let ids = 0;
// A write of the browser in `memory`, which keeps its cookie and token.
const write = (path, body, { headers = {}, method = 'POST', id = `parity-${String(++ids).padStart(16, '0')}` } = {}) => async (send, memory) => {
  const answer = await send(path, { method, headers: { cookie: memory.cookie, origin, 'content-type': 'application/json', 'x-app-csrf': memory.csrf, 'x-app-request-id': id, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  memory.cookie = cookieOf(answer) ?? memory.cookie;
  memory.flow = cookieOf(answer, '__Host-app-context-oidc') ?? memory.flow;
  memory.csrf = (answer.body.startsWith('{') && jsonOf(answer).state?.csrf) || memory.csrf;
  return answer;
};
const state = (query = '', method = 'GET') => async (send, memory) => {
  const answer = await send(`/api/state${query}`, { method, headers: memory.cookie ? { cookie: memory.cookie } : {} });
  memory.cookie = cookieOf(answer) ?? memory.cookie;
  if (answer.body.startsWith('{')) memory.csrf = jsonOf(answer).csrf ?? memory.csrf;
  return answer;
};
const forget = (next) => (send, memory) => (Object.assign(memory, { cookie: undefined, csrf: undefined, flow: undefined }), next(send, memory));
const callback = (from, { path = '/auth/oidc/callback/apple', body = 'code=c1&state=s1' } = {}) => (send, { flow }) =>
  send(path, { method: 'POST', headers: { ...(flow ? { cookie: flow } : {}), ...(from ? { origin: from } : {}), 'content-type': 'application/x-www-form-urlencoded' }, body });
const productWrite = (method, from, type, path = '/api/product-write') => (send) => send(path, { method, headers: { ...(from ? { origin: from } : {}), ...(type ? { 'content-type': type } : {}) }, body: type === 'application/json' ? '{}' : '' });
const own = `/auth/external/return/${'0a'.repeat(32)}`;
const evil = 'https://evil.example';
const form = 'application/x-www-form-urlencoded';

const browser = [
  ['the first state of a browser, with its cookie', state(), 200],
  ['the state again', state()],
  ['the state for HEAD', state('', 'HEAD')],
  ['a state with a query it does not take', state('?renew=maybe')],
  ['the state in another language and zone', (send, { cookie }) => send('/api/state', { headers: { cookie: `${cookie}; PARAGLIDE_LOCALE=de; tz=Europe/Berlin` } })],
  ['a write without the token', write('/api/login/email-link', { login: 'ada@example.com' }, { headers: { 'x-app-csrf': 'x'.repeat(43) } }), 403],
  ['a write from another origin', write('/api/login/email-link', { login: 'ada@example.com' }, { headers: { origin: evil } }), 403],
  ['a write a browser calls cross-site', write('/api/login/email-link', { login: 'ada@example.com' }, { headers: { 'sec-fetch-site': 'cross-site' } }), 403],
  ['a write without a request id', write('/api/login/email-link', { login: 'ada@example.com' }, { headers: { 'x-app-request-id': 'short' } })],
  ['a write that is not JSON', write('/api/login/email-link', 'login=ada', { headers: { 'content-type': form } }), 415],
  ['a write with a member it does not take', write('/api/login/email-link', { login: 'ada@example.com', admin: true })],
  ['a write over the limit of the operation', write('/api/login/email-link', { login: 'x'.repeat(70_000) }), 413],
  ['a write over the limit of the server', write('/api/login/email-link', { login: 'x'.repeat(600_000) }), 413],
  ['an email link', write('/api/login/email-link', { login: 'ada@example.com' }), 200],
  ['an operation by the wrong method', get('/api/login/password'), [405, 405]],
  ['a login', write('/api/login/password', { login: 'ada@example.com', password: 'correct horse' }, { id: 'parity-login-0000000001' }), 200],
  ['the state of the signed-in person', state()],
  ['a code by email', write('/api/email-confirmation/request', {})],
  ['a wrong code', write('/api/email-confirmation/code', { code: '111111' })],
  ['the right code', write('/api/email-confirmation/code', { code: '123456' }), 200],
  ['a link', write('/api/email-confirmation/complete', { token: `${'s'.repeat(21)}g.${'t'.repeat(42)}w` }, { id: 'parity-confirm-00000001' })],
  ['the same link again, with the same request id', write('/api/email-confirmation/complete', { token: `${'s'.repeat(21)}g.${'t'.repeat(42)}w` }, { id: 'parity-confirm-00000001' })],
  ['a sign-out', write('/api/session/sign-out', {}), 200],
  ['the state after it', state()],
];
const oidc = [
  ['a new browser', forget(state())],
  ['the navigation without a flow', get('/api/oidc/navigate')],
  ['the begin of a provider flow', write('/api/oidc/apple/begin', {})],
  ['the navigation to the provider', (send, { cookie }) => send('/api/oidc/navigate', { headers: { cookie } }), 303],
  ['a callback by form from another origin', callback(evil), [403, 403]],
  ['a callback by form from null', callback('null'), [403, 403]],
  ['a callback by form without an origin', callback(undefined), [403, 403]],
  ['a callback by form from a provider of another one', callback('https://accounts.google.com'), [303, 403]],
  ['a callback by form from the provider', callback('https://appleid.apple.com'), 303],
  ['the same callback again', callback('https://appleid.apple.com')],
  ['the outcome in the state', state()],
  ['the begin of a flow with an own return address', write('/api/oidc/google/begin', {})],
  ['its callback at an encoded address', (send, { cookie }) => send(`${own.replace(/a$/, '%61')}?code=c2`, { headers: { cookie } })],
  ['its callback at a short address', (send, { cookie }) => send('/auth/external/return/0a?code=c2', { headers: { cookie } })],
  ['its callback', (send, { cookie }) => send(`${own}?code=c2&state=s2`, { headers: { cookie } })],
  ['its outcome', state()],
];
const plain = [
  ['a call to the backend', get('/api/orders/7', { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; session=x', authorization: 'Bearer x', 'x-forwarded-for': '198.51.100.1' }), 200],
  ['the same for HEAD', (send) => send('/api/orders/7', { method: 'HEAD' })],
  ['an error of the backend', get('/api/orders/404')],
  ['a route the transport refuses', get('/api/orders/abc'), 404],
  ['an encoded letter in the path', get('/%61pi/orders/%37')],
  ['a parameter decoded once', get('/api/orders/%2537')],
  ['dots in the path', get('/x/../api/./orders/7')],
  ['a page outside the API with the presentation', get('/health', { cookie: 'tz=Mars/Olympus; PARAGLIDE_LOCALE=fr' })],
  ['robots.txt', get('/robots.txt')],
  ['another host', get('/api/orders/7', { host: 'evil.example' }), 421],
  ['another host with the port of this one', get('/api/orders/7', { host: 'app.example:8443' }), 421],
  ['a trailing slash', get('/api/orders/7/'), [308, 404]],
  ['an encoded slash', get('/api/orders/7%2F8'), [404, 404]],
  ['a bad escape', get('/api/orders/%zz'), [400, 404]],
  ['an empty segment', get('/api//orders/7'), [404, 404]],
  ['an unknown path of the API', get('/api/nothing'), [404, 404]],
  ['a method the path does not have', (send) => send('/api/orders/7', { method: 'DELETE', headers: { origin } }), [405, 405]],
];
const writes = ['POST', 'PUT', 'PATCH', 'DELETE'].flatMap((method) => [
  ...[form, 'multipart/form-data; boundary=b', 'text/plain', undefined].flatMap((type) => [
    [`${method} of ${type ?? 'no type'} from this origin`, productWrite(method, origin, type)],
    ...[evil, 'null', undefined].map((from) => [`${method} of ${type ?? 'no type'} from ${from ?? 'nowhere'}`, productWrite(method, from, type), [403, 403]]),
  ]),
  ...[origin, evil, undefined].map((from) => [`${method} of JSON from ${from ?? 'nowhere'}`, productWrite(method, from, 'application/json')]),
]);

try {
  for (const [env, requests] of [
    [{}, [...browser, ...oidc, ...plain, ...writes]],
    // With the list of the writes that may come from elsewhere, one rule refuses the rest on both sides.
    [{ FIXTURE_CROSS_ORIGIN_WRITES: '/auth/oidc/callback/apple' }, [['with crossOriginWrites, JSON from another origin', productWrite('POST', evil, 'application/json')], ['with crossOriginWrites, a form from the provider elsewhere', productWrite('POST', 'https://appleid.apple.com', form)], ['with crossOriginWrites, the callback', callback('https://appleid.apple.com')]]],
    // Without the unsubscribe route, which refuses such a configuration at the start.
    [{ FIXTURE_BFF_SECRET: 'short', FIXTURE_UNSUBSCRIBE: 'false' }, [['without a valid configuration', get('/api/state')], ['without a valid configuration, outside the API', get('/health')]]],
  ]) {
    const [kit, web] = await Promise.all([start('kit', env), start('web', env)]);
    try {
      await compare(requests, { kit: kit.send, web: web.send });
    } finally {
      await Promise.all([kit.stop(), web.stop()]);
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
