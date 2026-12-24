// Tasselli 0.39's check of every request (EvaluateEveryRequest, RFC 0002) through the Kit's BFF, against a contract host that
// refuses the requests of a session from outside its zone (scripts/contract.mjs runs this file alone, on a host of its own,
// with CONTRACT_EVERY_REQUEST=1): a refusal reaches the page with its code, and the session is kept.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const login = setting('CONTRACT_LOGIN');
const password = setting('CONTRACT_PASSWORD');
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');
const inside = '203.0.113.10';
const outside = '198.51.100.20';

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `every-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

// One browser that changes network: `from` is the address the BFF forwards. `unreadable` adds a header the access policy
// does not trust on a request, so the host cannot judge it and answers 503.
function browser() {
  const exchanges: string[] = [];
  exchanged = exchanges;
  const network = { from: inside, unreadable: false };
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (network.unreadable) headers.set('X-Original-For', inside);
        const response = await fetch(input, { ...init, headers });
        exchanges.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname} ${response.status}`);
        return response;
      },
    }),
    ceremonies: ceremonyTable(),
  });
  let id: string | undefined;
  let csrf: string | undefined;
  async function send(handler: (event: any) => Response | Promise<Response>, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const request = requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, clientAddress: network.from, cookies: id ? { [contextCookie]: id } : {} });
    const response = await handler(request);
    for (const write of request.cookieWrites) if (write.name === contextCookie && write.value) id = write.value;
    return { status: response.status, body: await response.json() };
  }
  async function state() {
    const answer = await send(bff.getState);
    csrf = answer.body.csrf;
    return answer;
  }
  async function op(path: string, body: unknown = {}) {
    if (!csrf) await state();
    const answer = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
      body: JSON.stringify(body),
    });
    if (answer.body.state?.csrf) csrf = answer.body.state.csrf;
    return answer;
  }
  const read = (path: string) => send(bff.operation(path), { url: `${publicOrigin}/api${path}` });
  return { network, state, op, read, exchanges };
}

test('a request the host refuses reaches the page with its code, and the same session works again', async () => {
  for (const [change, code, status] of [
    [{ from: outside }, 'Authentication.AccessDenied', 403],
    [{ unreadable: true }, 'Authentication.AccessPolicyUnavailable', 503],
  ] as const) {
    const b = browser();
    const session = (await b.op('/login/password', { login, password })).body.state.identity.session.id;
    const before = b.exchanges.length;

    Object.assign(b.network, change);
    const state = await b.state();
    assert.deepEqual([state.status, state.body.status, state.body.error], [200, 'unavailable', { code, status }]);
    for (const answer of [await b.read('/factors'), await b.read('/sessions'), await b.op('/factors/totp/enrollment', { name: 'Phone' })]) {
      assert.deepEqual([answer.status, answer.body.code, answer.body.source], [status, code, 'backend'], JSON.stringify(answer.body));
    }
    assert.isFalse(b.exchanges.slice(before).some((line) => line.includes('/refresh')), 'a refusal never refreshes: a refresh from there may end the session');

    Object.assign(b.network, { from: inside, unreadable: false });
    const back = await b.state();
    assert.deepEqual([back.body.status, back.body.identity?.session.id], ['authenticated', session]);
    assert.strictEqual((await b.read('/factors')).status, 200);
  }
});

test('a person the host refuses can still sign out', async () => {
  const b = browser();
  await b.op('/login/password', { login, password });
  b.network.from = outside;
  assert.strictEqual((await b.state()).body.status, 'unavailable');
  const out = await b.op('/session/sign-out');
  assert.deepEqual([out.status, out.body.state?.status], [200, 'anonymous'], JSON.stringify(out.body));
  assert.include(b.exchanges, 'POST /auth/session/browser/logout 204');
});
