import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { createPresence, presenceRoutes } from './presence.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliErrorResponse, tasselliGrantCookies, tasselliSessionErrorResponse, tasselliSessionGrant, tasselliSessionResponse, tasselliSuccessResponse, type TestRequestEvent } from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

const prefix = '__Host-tasselli-';
const client = 'AAAAAAAAAAAAAAAAAAAAAA';
const user = '1f0c5c1e-6a43-4a8e-9c1b-2d4b0f3c9a10';
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Product = Record<string, never>;

function setup(routes: Record<string, Handler[]> = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<Product>({ config, store: memoryContextStore(), send: fake.send, routes: presenceRoutes(), product: { initial: () => ({}), validate: (value) => value as Product } });
  return { bff, presence: createPresence(bff), fake };
}

function signedIn(context: KitContext<Product>) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

async function browser(bff: Bff<Product>, jar: (context: KitContext<Product>) => void = signedIn) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  const csrf = await bff.layer.withContext(event, async (context) => {
    jar(context);
    return bff.layer.csrfToken(event, context);
  });
  return { id: event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!, csrf };
}

const params = { type: 'order', id: '8812' };

function get(who: { id: string }, path: string, init: { params?: Record<string, string> } = {}): TestRequestEvent {
  return requestEvent({ url: `https://app.example/api${path}`, cookies: { '__Host-app-context': who.id }, params: init.params ?? params });
}

function send(who: { id: string; csrf: string }, path: string, body: unknown, init: { params?: Record<string, string>; headers?: Record<string, string> } = {}): TestRequestEvent {
  return requestEvent({
    url: `https://app.example/api${path}`,
    method: 'POST',
    headers: { origin: 'https://app.example', 'x-app-csrf': who.csrf, 'content-type': 'application/json', ...init.headers },
    cookies: { '__Host-app-context': who.id },
    body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
    params: init.params ?? params,
  });
}

async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
}

const snapshot = (overrides: Record<string, unknown> = {}) => ({
  viewers: [{ subject: { authority: 'https://id.example', userId: user }, state: 'editing', self: false }],
  truncated: false,
  beatIntervalSeconds: 20,
  ...overrides,
});

test('a beat sends the checked client id and state with the sealed session and answers the snapshot without the envelope', async () => {
  const seen: Array<[string | null, string | null, unknown]> = [];
  const { bff, presence, fake } = setup({
    'POST /presence/order/8812/beat': [
      async (request) => (seen.push([request.headers.get('x-session-csrf'), request.headers.get('x-bff-secret'), await request.json()]), tasselliSuccessResponse(snapshot())),
    ],
  });
  const who = await browser(bff);
  const response = await presence.beat(send(who, '/presence/order/8812/beat', { state: 'editing', clientId: client }) as never);
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), snapshot());
  assert.deepEqual(seen, [['csrf-1', 's'.padEnd(40, '01234'), { clientId: client, state: 'editing' }]]);
  assert.strictEqual(fake.calls[0]!.headers.get('cookie'), `${prefix}access=a1; ${prefix}client=binding-1`);
});

test('a leave answers 204 and a read sends its client id only when the browser has one', async () => {
  const { bff, presence } = setup({
    'POST /presence/order/8812/leave': [new Response(null, { status: 204 })],
    [`GET /presence/order/8812?clientId=${client}`]: [tasselliSuccessResponse(snapshot({ viewers: [], truncated: true }))],
    'GET /presence/order/8812': [tasselliSuccessResponse(snapshot())],
  });
  const who = await browser(bff);
  const left = await presence.leave(send(who, '/presence/order/8812/leave', { clientId: client }) as never);
  assert.deepEqual([left.status, left.headers.get('cache-control')], [204, 'private, no-store']);
  assert.deepEqual((await answer(await presence.read(get(who, `/presence/order/8812?clientId=${client}`) as never))).body, { viewers: [], truncated: true, beatIntervalSeconds: 20 });
  assert.strictEqual((await presence.read(get(who, '/presence/order/8812') as never)).status, 200);
});

test('a HEAD on the read route runs as its GET; a HEAD or a GET on a write route is refused', async () => {
  const { bff, presence, fake } = setup({ 'GET /presence/order/8812': [tasselliSuccessResponse(snapshot())] });
  const who = await browser(bff);
  const head = requestEvent({ url: 'https://app.example/api/presence/order/8812', method: 'HEAD', cookies: { '__Host-app-context': who.id }, params });
  assert.strictEqual((await presence.read(head as never)).status, 200);
  assert.strictEqual((await presence.beat(get(who, '/presence/order/8812/beat') as never)).status, 404);
  assert.strictEqual((await presence.leave(get(who, '/presence/order/8812/leave') as never)).status, 404);
  assert.strictEqual((await presence.read(send(who, '/presence/order/8812', {}) as never)).status, 404);
  assert.strictEqual(fake.calls.length, 1);
});

test('writes need the Origin and the CSRF token', async () => {
  const { bff, presence, fake } = setup();
  const who = await browser(bff);
  const beat = { clientId: client, state: 'viewing' };
  assert.strictEqual((await answer(await presence.beat(send({ ...who, csrf: 'x'.repeat(43) }, '/x', beat) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await presence.beat(send(who, '/x', beat, { headers: { origin: 'https://evil.example' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await presence.leave(send(who, '/x', { clientId: client }, { headers: { 'sec-fetch-site': 'cross-site' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual(fake.calls.length, 0);
});

test('malformed resources, client ids, states, bodies and queries are refused with 400 before the backend', async () => {
  const { bff, presence, fake } = setup();
  const who = await browser(bff);
  const ok = { clientId: client, state: 'viewing' };
  const cases: Array<[string, Response | Promise<Response>, number, string]> = [
    ['upper-case type', presence.beat(send(who, '/x', ok, { params: { type: 'Order', id: '1' } }) as never), 400, 'Bff.InvalidInput'],
    ['type starting with a dot', presence.beat(send(who, '/x', ok, { params: { type: '.order', id: '1' } }) as never), 400, 'Bff.InvalidInput'],
    ['type of 65 characters', presence.beat(send(who, '/x', ok, { params: { type: 'a'.repeat(65), id: '1' } }) as never), 400, 'Bff.InvalidInput'],
    ['id with a slash', presence.beat(send(who, '/x', ok, { params: { type: 'order', id: 'a/b' } }) as never), 400, 'Bff.InvalidInput'],
    ['id of one dot', presence.beat(send(who, '/x', ok, { params: { type: 'order', id: '.' } }) as never), 400, 'Bff.InvalidInput'],
    ['id of two dots', presence.leave(send(who, '/x', { clientId: client }, { params: { type: 'order', id: '..' } }) as never), 400, 'Bff.InvalidInput'],
    ['id of 129 characters', presence.read(get(who, '/x', { params: { type: 'order', id: 'a'.repeat(129) } }) as never), 400, 'Bff.InvalidInput'],
    ['encoded id', presence.read(get(who, '/x', { params: { type: 'order', id: 'a%2Fb' } }) as never), 400, 'Bff.InvalidInput'],
    ['short client id', presence.beat(send(who, '/x', { ...ok, clientId: 'short' }) as never), 400, 'Bff.InvalidInput'],
    ['client id with a space', presence.beat(send(who, '/x', { ...ok, clientId: `${client} ` }) as never), 400, 'Bff.InvalidInput'],
    ['client id of 65 characters', presence.leave(send(who, '/x', { clientId: 'a'.repeat(65) }) as never), 400, 'Bff.InvalidInput'],
    ['numeric client id', presence.leave(send(who, '/x', { clientId: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['unknown state', presence.beat(send(who, '/x', { ...ok, state: 'idle' }) as never), 400, 'Bff.InvalidInput'],
    ['upper-case state', presence.beat(send(who, '/x', { ...ok, state: 'Editing' }) as never), 400, 'Bff.InvalidInput'],
    ['numeric state', presence.beat(send(who, '/x', { ...ok, state: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['a beat without a state', presence.beat(send(who, '/x', { clientId: client }) as never), 400, 'Bff.InvalidInput'],
    ['a leave with a state', presence.leave(send(who, '/x', { clientId: client, state: 'viewing' }) as never), 400, 'Bff.InvalidInput'],
    ['an extra member', presence.beat(send(who, '/x', { ...ok, at: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['an array', presence.beat(send(who, '/x', []) as never), 400, 'Bff.InvalidInput'],
    ['no body', presence.leave(send(who, '/x', undefined) as never), 400, 'Bff.InvalidInput'],
    ['malformed JSON', presence.leave(send(who, '/x', '{') as never), 400, 'Bff.InvalidInput'],
    ['a form', presence.leave(send(who, '/x', 'a=1', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }) as never), 415, 'Bff.JsonRequired'],
    ['over 1 KiB', presence.leave(send(who, '/x', JSON.stringify({ clientId: client, pad: 'x'.repeat(1100) })) as never), 413, 'Bff.InputTooLarge'],
    ['a read with a short client id', presence.read(get(who, '/x?clientId=short') as never), 400, 'Bff.InvalidInput'],
    ['a read with two client ids', presence.read(get(who, `/x?clientId=${client}&clientId=${client}`) as never), 400, 'Bff.InvalidInput'],
    ['a read with another parameter', presence.read(get(who, `/x?clientId=${client}&after=1`) as never), 400, 'Bff.InvalidInput'],
  ];
  for (const [name, pending, status, code] of cases) {
    const seen = await answer(await pending);
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('a backend answer outside the shapes answers 502 with nothing of the body', async () => {
  const viewer = (overrides: Record<string, unknown>) => ({ subject: { authority: 'https://id.example', userId: user }, state: 'viewing', self: false, ...overrides });
  const bad: unknown[] = [
    snapshot({ viewers: [viewer({ state: 'away' })] }),
    snapshot({ viewers: [viewer({ self: 'no' })] }),
    snapshot({ viewers: [viewer({ subject: { authority: 'https://id.example', userId: user.toUpperCase() } })] }),
    snapshot({ viewers: [viewer({ subject: { authority: '', userId: user } })] }),
    snapshot({ viewers: [viewer({ subject: { authority: 'a'.repeat(129), userId: user } })] }),
    snapshot({ viewers: [viewer({ subject: { authority: 'a\u0000b', userId: user } })] }),
    snapshot({ viewers: Array.from({ length: 201 }, () => viewer({})) }),
    snapshot({ viewers: 'none' }),
    snapshot({ truncated: 0 }),
    snapshot({ beatIntervalSeconds: 0 }),
    snapshot({ beatIntervalSeconds: 601 }),
    snapshot({ beatIntervalSeconds: 2.5 }),
    snapshot({ beatIntervalSeconds: '20' }),
  ];
  const { bff, presence } = setup({ 'POST /presence/order/8812/beat': bad.map((value) => tasselliSuccessResponse(value)) });
  const who = await browser(bff);
  for (const value of bad) {
    const seen = await answer(await presence.beat(send(who, '/x', { clientId: client, state: 'viewing' }) as never));
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(value).slice(0, 120));
  }
});

test('members the backend adds are dropped from the snapshot', async () => {
  const extra = snapshot({
    viewers: [{ subject: { authority: 'https://id.example', userId: user, name: 'Ada' }, state: 'viewing', self: true, sessionId: 'x' }],
    revision: 3,
  });
  const { bff, presence } = setup({ 'GET /presence/order/8812': [tasselliSuccessResponse(extra)] });
  const who = await browser(bff);
  assert.deepEqual((await answer(await presence.read(get(who, '/x') as never))).body, {
    viewers: [{ subject: { authority: 'https://id.example', userId: user }, state: 'viewing', self: true }],
    truncated: false,
    beatIntervalSeconds: 20,
  });
});

test('a browser without a session gets 401 before any backend call; the host codes pass with their status', async () => {
  const { bff, presence, fake } = setup({
    'POST /presence/order/8812/beat': [
      tasselliErrorResponse('Presence.NotFound', { status: 404 }),
      tasselliErrorResponse('Presence.InvalidInput', { status: 400 }),
      tasselliErrorResponse('Presence.TooManyResources', { status: 409 }),
      tasselliErrorResponse('Presence.Unavailable', { status: 503 }),
    ],
    'GET /presence/order/8812': [new Response('slow down', { status: 429 })],
  });
  const anonymous = await browser(bff, (context) => void (context.cookies = {}));
  assert.strictEqual((await answer(await presence.read(get(anonymous, '/x') as never))).body.code, 'Bff.SignInRequired');
  assert.strictEqual(fake.calls.length, 0);
  const who = await browser(bff);
  const beat = { clientId: client, state: 'viewing' };
  const codes = [];
  for (let index = 0; index < 4; index++) {
    const seen = await answer(await presence.beat(send(who, '/x', beat) as never));
    codes.push([seen.status, seen.body.code, seen.body.source]);
  }
  assert.deepEqual(codes, [
    [404, 'Presence.NotFound', 'backend'],
    [400, 'Presence.InvalidInput', 'backend'],
    [409, 'Presence.TooManyResources', 'backend'],
    [503, 'Presence.Unavailable', 'backend'],
  ]);
  assert.strictEqual((await presence.read(get(who, '/x') as never)).status, 429);
});

// Leaves the access credential of the stored session `leftMs`, as the minutes that pass do.
const age = (bff: Bff<Product>, who: { id: string }, leftMs: number) =>
  bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': who.id } }), async (context) => {
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs;
  });
const refreshRoute = 'POST /auth/session/browser/refresh';
const outside = () => tasselliErrorResponse('Authentication.AccessDenied', { status: 403 });
const calledPaths = (calls: Request[]) => calls.map((request) => new URL(request.url).pathname);

const beatBody = { clientId: client, state: 'viewing' };
const renewed = () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) });

test('once the access policy refused the place, a beat, a leave and a read never renew the session: they answer the refusal without a call', async () => {
  const { bff, presence, fake } = setup({
    'POST /presence/order/8812/beat': [outside(), tasselliSuccessResponse(snapshot())],
    'GET /auth/identity/state': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), tasselliSuccessResponse(tasselliAuthenticationState())],
    [refreshRoute]: [renewed()],
  });
  const who = await browser(bff);
  await age(bff, who, 80_000);
  assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, 403);
  for (const leftMs of [20_000, -1_000]) {
    await age(bff, who, leftMs);
    for (const response of [
      await presence.beat(send(who, '/x', beatBody) as never),
      await presence.leave(send(who, '/x', { clientId: client }) as never),
      ...(leftMs < 0 ? [await presence.read(get(who, '/x') as never)] : []),
    ]) {
      const seen = await answer(response);
      assert.deepEqual([seen.status, seen.body.code, seen.body.source], [403, 'Authentication.AccessDenied', 'backend'], String(leftMs));
    }
  }
  assert.strictEqual(fake.calls.length, 1, 'the refused beat only: no refresh, which would end the session from there');
  // A request of the person renews the session, from an allowed place again, and the helper goes on.
  const event = get(who, '/page');
  await bff.layer.withContext(event as never, (context) => bff.session.currentAuth(event as never, context));
  assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, 200);
  assert.deepEqual(calledPaths(fake.calls), ['/presence/order/8812/beat', '/auth/identity/state', '/auth/session/browser/refresh', '/auth/identity/state', '/presence/order/8812/beat']);
});

test('without a refusal, after a 503 of the policy, and after a beat that passed, a beat renews the session as before', async () => {
  for (const first of [undefined, tasselliErrorResponse('Authentication.AccessPolicyUnavailable', { status: 503 })]) {
    const { bff, presence, fake } = setup({ 'POST /presence/order/8812/beat': [...(first ? [first] : []), tasselliSuccessResponse(snapshot())], [refreshRoute]: [renewed()] });
    const who = await browser(bff);
    if (first) assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, 503);
    await age(bff, who, 20_000);
    assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, 200);
    assert.include(calledPaths(fake.calls), '/auth/session/browser/refresh');
  }
  const { bff, presence, fake } = setup({ 'POST /presence/order/8812/beat': [outside(), tasselliSuccessResponse(snapshot()), tasselliSuccessResponse(snapshot())], [refreshRoute]: [renewed()] });
  const who = await browser(bff);
  for (const status of [403, 200]) assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, status);
  await age(bff, who, 20_000);
  assert.strictEqual((await presence.beat(send(who, '/x', beatBody) as never)).status, 200, 'back on an allowed network');
  assert.strictEqual(fake.calls.length, 4);
});

test('a session the host finds lapsed before its cookie does is not renewed from a refused place either', async () => {
  const lapsed = () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { bff, presence, fake } = setup({ 'POST /presence/order/8812/beat': [outside(), lapsed()], 'GET /presence/order/8812': [lapsed()] });
  const who = await browser(bff);
  await presence.beat(send(who, '/x', beatBody) as never);
  for (const response of [await presence.beat(send(who, '/x', beatBody) as never), await presence.read(get(who, '/x') as never)]) {
    assert.deepEqual((await answer(response)).body.code, 'Authentication.AccessDenied');
  }
  assert.notInclude(calledPaths(fake.calls), '/auth/session/browser/refresh');
});

test('the refused place is forgotten when the session ends, by the refresh of the person or by a sign-out', async () => {
  const lapsed = () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 });
  for (const by of ['refresh', 'sign-out'] as const) {
    const { bff, presence } = setup({ 'POST /presence/order/8812/beat': [outside(), outside()], 'GET /auth/identity/state': [lapsed()], [refreshRoute]: [lapsed()], 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
    const who = await browser(bff);
    const marked = () => bff.layer.withContext(get(who, '/x') as never, async (context) => 'accessRefused' in context);
    assert.isFalse(await marked());
    for (let index = 0; index < 2; index++) {
      await presence.beat(send(who, '/x', beatBody) as never);
      assert.isTrue(await marked());
    }
    const event = send(who, '/x', undefined);
    if (by === 'refresh') assert.strictEqual((await bff.layer.withContext(event as never, (context) => bff.session.readState(event as never, context))).status, 'anonymous');
    else await bff.layer.withContext(event as never, (context) => bff.session.signOut(event as never, context));
    assert.isFalse(await marked(), by);
  }
});

test('presenceRoutes accept the host routes and no dot segment', () => {
  const routes = presenceRoutes();
  const takes = (method: string, path: string, query = '') => routes.some((route) => route.method === method && route.path.test(path) && (query === '' || route.query?.test(query) === true));
  assert.ok(takes('POST', '/presence/order/8812/beat'));
  assert.ok(takes('POST', '/presence/a.b-c/A._:-z/leave'));
  assert.ok(takes('GET', '/presence/order/8812'));
  assert.ok(takes('GET', '/presence/order/8812', `?clientId=${client}`));
  assert.ok(takes('POST', '/presence/order/...'.concat('/beat')), 'three dots are a name, not a dot segment');
  for (const path of ['/presence/order/./beat', '/presence/order/../beat', '/presence/order/../leave', '/presence/Order/1/beat', '/presence/order/a%2Fb/beat', '/presence/order/1/beat/x', '/presence/order//beat', '/presence/order/1/other']) {
    assert.ok(!takes('POST', path), path);
  }
  assert.ok(!takes('GET', '/presence/order/..'));
  assert.ok(!takes('GET', '/presence/order/8812', '?clientId=short'));
  assert.ok(!takes('GET', '/presence/order/8812', `?clientId=${client}&x=1`));
  assert.ok(!takes('PUT', '/presence/order/8812/beat'));
  assert.ok(!takes('DELETE', '/presence/order/8812'));
  assert.deepEqual(
    presenceRoutes('/p').map((route) => route.path.test('/p/order/1/beat') || route.path.test('/p/order/1')),
    [true, false, true],
  );
});

test('createPresence checks its options and that the BFF accepts its upstream routes', () => {
  const store = memoryContextStore();
  const plain = createBff({ config, store });
  assert.throws(() => createPresence(plain), TypeError, /presenceRoutes\("\/presence"\)/);
  const bff = createBff({ config, store, routes: presenceRoutes('/live') });
  assert.throws(() => createPresence(bff), TypeError, /presenceRoutes/);
  assert.doesNotThrow(() => createPresence(bff, { upstream: '/live' }));
  assert.throws(() => createPresence({} as never), TypeError);
  assert.throws(() => createPresence(bff, null as never), TypeError);
  assert.throws(() => createPresence(bff, { upstream: '/live/' }), TypeError);
  assert.throws(() => createPresence(bff, { upstream: '/live', stream: { enabled: true, hub: 'hubs' } }), TypeError, /stream\.hub/);
  assert.throws(() => presenceRoutes('/a/../b'), TypeError);
});

test('a disabled stream answers 404', async () => {
  const { presence } = setup();
  const response = await presence.stream(requestEvent({ url: 'https://app.example/api/presence/order/8812/stream', params }) as never);
  assert.strictEqual(response.status, 404);
});
