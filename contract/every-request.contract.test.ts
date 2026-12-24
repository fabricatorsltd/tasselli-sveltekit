// Tasselli 0.39's check of every request (EvaluateEveryRequest, RFC 0002) through the Kit's BFF, against a contract host that
// refuses the requests of a session from outside its zone (scripts/contract.mjs runs this file alone, on a host of its own,
// with CONTRACT_EVERY_REQUEST=1): a refusal reaches the page with its code, and the session is kept.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, field } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { nodeHubConnector, openUpstreamSocket } from '@tasselli/sveltekit-bff/node-server';
import { createNotifications, notificationRoutes } from '@tasselli/sveltekit-bff/notifications';
import { createRealtime, realtimeSinkKey, realtimeSinkVersion, type RealtimeAdmission } from '@tasselli/sveltekit-bff/realtime';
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
    ceremonies: ceremonyTable({
      entries: { ...actionConfirmation(), '/projects/delete': { kind: 'write', access: 'session', method: 'DELETE', path: '/contract/projects/{id}', fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }) }, confirm: true } },
    }),
    routes: notificationRoutes(),
  });
  // The gate and the stream name the configured origin; the host listens on the loopback address behind it.
  const upstreamHeaders = (headers: Readonly<Record<string, string>>) => (network.unreadable ? { ...headers, 'X-Original-For': inside } : headers);
  const connect = nodeHubConnector();
  const notifications = createNotifications(bff, {
    scope: () => 'contract:inbox',
    stream: { enabled: true, connect: (request) => connect({ ...request, headers: upstreamHeaders(request.headers), url: backend + new URL(request.url).pathname }) },
  });
  const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  // A prepare that finds the access credential about to lapse, whatever is left of it.
  const lapsing = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], minAccessMs: 3_600_000 });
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
  async function op(path: string, body: unknown = {}, id = requestId()) {
    if (!csrf) await state();
    const answer = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': id, 'x-app-action-expected': '1' },
      body: JSON.stringify(body),
    });
    if (answer.body.state?.csrf) csrf = answer.body.state.csrf;
    return answer;
  }
  const read = (path: string) => send(bff.operation(path), { url: `${publicOrigin}/api${path}` });
  // The first line of the notification stream; an open stream is closed after it.
  async function stream(): Promise<string> {
    const response = await notifications.stream(requestEvent({ url: `${publicOrigin}/api/notifications/stream`, clientAddress: network.from, cookies: { [contextCookie]: id! } }) as never);
    const reader = response.body!.getReader();
    const first = await reader.read();
    await reader.cancel();
    return new TextDecoder().decode(first.value);
  }
  // One upgrade through the gate, as the Node server wrapper runs it; an admitted socket is closed at once.
  async function hub() {
    const sink = {
      version: realtimeSinkVersion,
      kind: 'upgrade' as const,
      async connect(admission: RealtimeAdmission) {
        const answer = await openUpstreamSocket({ url: backend + new URL(admission.url).pathname, headers: upstreamHeaders(admission.headers), timeoutMs: admission.handshakeTimeoutMs });
        if (!('socket' in answer)) return answer;
        answer.socket.destroy();
        return { status: answer.status };
      },
    };
    const response = await realtime.handle({
      event: requestEvent({
        url: `${publicOrigin}/realtime/notices`,
        headers: { upgrade: 'websocket', 'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13', origin: publicOrigin },
        clientAddress: network.from,
        cookies: { [contextCookie]: id! },
        platform: { req: { [realtimeSinkKey]: sink } } as never,
      }),
      resolve: async () => new Response('resolved'),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
  }
  // The prepare request of the browser's realtime helper after a connection that dropped.
  const prepare = (from = realtime) => send(from.prepare, { method: 'POST', url: `${publicOrigin}/api/realtime/prepare`, headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf! }, body: '{"verify":true}' });
  return { network, state, op, read, stream, hub, prepare, prepareLapsing: () => prepare(lapsing), exchanges };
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

test.runIf(process.env.CONTRACT_NOTIFICATIONS === '1')('a hub handshake the host refuses answers a retry on the stream and the code at the gate and at prepare; the same session connects again', async () => {
  for (const [change, code, status] of [
    [{ from: outside }, 'Authentication.AccessDenied', 403],
    [{ unreadable: true }, 'Authentication.AccessPolicyUnavailable', 503],
  ] as const) {
    const b = browser();
    await b.op('/login/password', { login, password });
    assert.strictEqual((await b.hub()).status, 204);
    const before = b.exchanges.length;

    Object.assign(b.network, change);
    assert.match(await b.stream(), /^retry: [3-6]\d{4}\n\n$/, code);
    for (const answer of [await b.hub(), await b.prepare()]) assert.deepEqual([answer.status, answer.body.code, answer.body.source], [status, code, 'backend']);
    assert.isFalse(b.exchanges.slice(before).some((line) => line.includes('/refresh')));

    Object.assign(b.network, { from: inside, unreadable: false });
    assert.match(await b.stream(), /^retry: (?:[3-9]\d{3}|10000)\n\n$/, 'watching');
    assert.strictEqual((await b.hub()).status, 204);
    assert.strictEqual((await b.prepare()).status, 200);
  }
});

test('after a refusal a prepare that would refresh the session answers it without a call, until a request of the person passes', async () => {
  const b = browser();
  const session = (await b.op('/login/password', { login, password })).body.state.identity.session.id;
  b.network.from = outside;
  assert.strictEqual((await b.state()).body.error.code, 'Authentication.AccessDenied');
  const before = b.exchanges.length;
  const refused = await b.prepareLapsing();
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [403, 'Authentication.AccessDenied', 'backend']);
  assert.strictEqual(b.exchanges.length, before, 'a refresh from outside would have ended the session');

  b.network.from = inside;
  assert.strictEqual((await b.prepareLapsing()).status, 403, 'the helper alone does not try');
  assert.strictEqual((await b.state()).body.identity?.session.id, session);
  assert.strictEqual((await b.prepareLapsing()).status, 200);
  assert.include(b.exchanges.slice(before).join('\n'), 'POST /auth/session/browser/refresh 200');
});

test('a confirmed write the host refuses from outside is finished by its resume from inside, with no new confirmation', async () => {
  for (const [change, code, status] of [
    [{ from: outside }, 'Authentication.AccessDenied', 403],
    [{ unreadable: true }, 'Authentication.AccessPolicyUnavailable', 503],
  ] as const) {
    const b = browser();
    await b.op('/login/password', { login, password });
    const project = ((await (await fetch(`${backend}/contract/test/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Billing API' }) })).json()) as { id: string }).id;
    const first = requestId();
    assert.strictEqual((await b.op('/projects/delete', { id: project }, first)).body.code, 'Bff.ActionConfirmationRequired');
    assert.strictEqual((await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'Billing API' })).status, 200);

    Object.assign(b.network, change);
    const refused = await b.op('/projects/delete', { id: project }, first);
    assert.deepEqual([refused.status, refused.body.code], [status, code]);

    Object.assign(b.network, { from: inside, unreadable: false });
    const done = await b.op('/projects/delete/resume', { originalRequestId: first });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual(b.exchanges.filter((line) => line.startsWith('DELETE')).map((line) => line.split(' ').at(-1)), ['403', String(status), '204']);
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
