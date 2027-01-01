import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { createNotifications, notificationRoutes, type NotificationsOptions } from './notifications.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliErrorResponse, tasselliGrantCookies, tasselliSessionErrorResponse, tasselliSessionGrant, tasselliSessionResponse, tasselliSuccessResponse, type TestRequestEvent } from './testing.ts';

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
const id = '6f9619ff-8b86-4011-b42d-00c04fd430c8';
type Handler = Response | ((request: Request) => Response | Promise<Response>);

function setup(routes: Record<string, Handler[]> = {}, options: Partial<NotificationsOptions<{ scope?: string }>> = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<{ scope?: string }>({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: notificationRoutes(),
    product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as { scope?: string } },
  });
  const notifications = createNotifications(bff, { scope: (_event, context) => context.product.scope, ...options });
  return { bff, notifications, fake };
}

function signedIn(context: KitContext<{ scope?: string }>) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

async function browser(bff: Bff<{ scope?: string }>, jar: (context: KitContext<{ scope?: string }>) => void = signedIn) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  const csrf = await bff.layer.withContext(event, async (context) => {
    jar(context);
    return bff.layer.csrfToken(event, context);
  });
  return { id: event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!, csrf };
}

function get(who: { id: string }, path: string, init: { params?: Record<string, string> } = {}): TestRequestEvent {
  return requestEvent({ url: `https://app.example/api${path}`, cookies: { '__Host-app-context': who.id }, ...init });
}

function send(who: { id: string; csrf: string }, method: string, path: string, body: unknown, init: { params?: Record<string, string>; headers?: Record<string, string> } = {}): TestRequestEvent {
  return requestEvent({
    url: `https://app.example/api${path}`,
    method,
    headers: { origin: 'https://app.example', 'x-app-csrf': who.csrf, 'content-type': 'application/json', ...init.headers },
    cookies: { '__Host-app-context': who.id },
    body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
    ...(init.params ? { params: init.params } : {}),
  });
}

async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
}

const sample = (overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'helpdesk.ticket.assigned',
  tone: 'info',
  title: 'Ticket assigned',
  text: 'Ada assigned you a ticket.',
  link: '/tickets/7',
  locale: 'en',
  createdAt: '2026-12-03T10:00:00.1234567+00:00',
  read: false,
  ...overrides,
});

test('the list reads the product scope with the sealed session and answers checked fields without the envelope', async () => {
  const { bff, notifications, fake } = setup({
    'GET /notifications?scope=company%3A42&after=YWJj&limit=2': [
      tasselliSuccessResponse({ items: [sample({ extra: 'dropped' })], unread: 3, unreadCapped: false, nextAfter: 'ZGVm', more: true }),
    ],
  });
  const who = await browser(bff);
  const response = await notifications.list(get(who, '/notifications?after=YWJj&limit=2&scope=browser:1') as never);
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { items: [sample()], unread: 3, unreadCapped: false, nextAfter: 'ZGVm' });
  const request = fake.calls[0]!;
  assert.strictEqual(request.headers.get('cookie'), `${prefix}access=a1; ${prefix}client=binding-1`);
  assert.strictEqual(request.headers.get('x-bff-secret'), 's'.padEnd(40, '01234'));
});

test('the unread count, the scope list and the preferences are re-shaped and checked', async () => {
  const preferences = {
    digest: { enabled: true, hour: 8, weekday: 1 },
    types: [{ type: 'helpdesk.ticket.assigned', category: 'tickets', mandatory: false, channels: { inApp: 'on', mail: 'daily' }, hint: 'x' }],
  };
  const { bff, notifications } = setup({
    'GET /notifications/unread?scope=company%3A42': [tasselliSuccessResponse({ unread: 999, capped: true })],
    'GET /notifications/scopes': [tasselliSuccessResponse({ scopes: [{ scope: 'company:42', label: 'Acme' }] })],
    'GET /notifications/preferences?scope=company%3A42': [tasselliSuccessResponse(preferences)],
  });
  const who = await browser(bff);
  assert.deepEqual(await answer(await notifications.unread(get(who, '/notifications/unread') as never)), { status: 200, body: { unread: 999, capped: true } });
  assert.deepEqual(await answer(await notifications.scopes(get(who, '/notifications/scopes') as never)), { status: 200, body: { scopes: [{ scope: 'company:42', label: 'Acme' }] } });
  const read = await answer(await notifications.preferences(get(who, '/notifications/preferences') as never));
  assert.deepEqual(read.body.types[0], { type: 'helpdesk.ticket.assigned', category: 'tickets', mandatory: false, channels: { inApp: 'on', mail: 'daily' } });
  assert.deepEqual(read.body.digest, { enabled: true, hour: 8, weekday: 1 });
});

test('push is in the preferences only for a type whose answer has it, and only as on or off', async () => {
  const answerWith = (...channels: Array<Record<string, unknown>>) =>
    tasselliSuccessResponse({ digest: { enabled: true, hour: 8, weekday: 1 }, types: channels.map((value, index) => ({ type: `app.type${index}`, category: null, mandatory: false, channels: value })) });
  const wrong = ['daily', 'On', true, null, 1];
  const { bff, notifications } = setup({
    'GET /notifications/preferences?scope=company%3A42': [
      answerWith({ inApp: 'on', mail: 'off', push: 'on' }, { inApp: 'on', mail: 'off', push: 'off' }, { inApp: 'on', mail: 'off' }),
      ...wrong.map((push) => answerWith({ inApp: 'on', mail: 'off', push })),
    ],
  });
  const who = await browser(bff);
  const read = async () => answer(await notifications.preferences(get(who, '/notifications/preferences') as never));
  assert.deepEqual((await read()).body.types.map((type: { channels: unknown }) => type.channels), [
    { inApp: 'on', mail: 'off', push: 'on' },
    { inApp: 'on', mail: 'off', push: 'off' },
    { inApp: 'on', mail: 'off' },
  ]);
  for (const value of wrong) {
    const seen = await read();
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], String(value));
  }
});

test('a HEAD on a read route runs as its GET; a HEAD on a write route is refused', async () => {
  const { bff, notifications, fake } = setup({ 'GET /notifications/unread?scope=company%3A42': [tasselliSuccessResponse({ unread: 1, capped: false })] });
  const who = await browser(bff);
  const head = (path: string) => requestEvent({ url: `https://app.example/api${path}`, method: 'HEAD', cookies: { '__Host-app-context': who.id } });
  assert.strictEqual((await notifications.unread(head('/notifications/unread') as never)).status, 200);
  assert.strictEqual((await notifications.readAll(head('/notifications/read-all') as never)).status, 404);
  assert.strictEqual(fake.calls.length, 1);
});

test('a backend answer outside the shapes answers 502 with nothing of the body', async () => {
  const bad: unknown[] = [
    { items: [sample({ id: id.toUpperCase() })], unread: 0, unreadCapped: false, nextAfter: null },
    { items: [sample({ tone: 'loud' })], unread: 0, unreadCapped: false, nextAfter: null },
    { items: [sample({ title: 'x'.repeat(161) })], unread: 0, unreadCapped: false, nextAfter: null },
    { items: [sample({ createdAt: 'yesterday' })], unread: 0, unreadCapped: false, nextAfter: null },
    { items: [sample({ link: 7 })], unread: 0, unreadCapped: false, nextAfter: null },
    { items: [], unread: 1000, unreadCapped: true, nextAfter: null },
    { items: [], unread: 0, unreadCapped: false, nextAfter: 'a b' },
  ];
  const { bff, notifications } = setup({ 'GET /notifications?scope=company%3A42': bad.map((value) => tasselliSuccessResponse(value)) });
  const who = await browser(bff);
  for (const value of bad) {
    const seen = await answer(await notifications.list(get(who, '/notifications') as never));
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(value));
  }
});

test('links reach the browser only as local paths or allowlisted https origins; any other becomes null', async () => {
  const links: Array<[unknown, string | null]> = [
    ['/tickets/7?tab=a#b', '/tickets/7?tab=a#b'],
    ['https://app.example/tickets/7', 'https://app.example/tickets/7'],
    ['https://help.example/a', 'https://help.example/a'],
    [null, null],
    ['//evil.example/x', null],
    ['/\\evil.example', null],
    ['\\\\evil.example', null],
    ['/tickets\u0000', null],
    ['/tick\u200bets', null],
    ['/a b', null],
    ['https://user:pw@app.example/x', null],
    ['https://app.example:8443/x', null],
    ['https://app.example.evil.test/x', null],
    ['http://app.example/x', null],
    ['javascript:alert(1)', null],
    ['tickets/7', null],
    ['', null],
  ];
  const items = links.map(([link], index) => sample({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, link }));
  const { bff, notifications } = setup(
    { 'GET /notifications?scope=company%3A42': [tasselliSuccessResponse({ items, unread: 0, unreadCapped: false, nextAfter: null })] },
    { links: { allowedOrigins: ['https://help.example'] } },
  );
  const who = await browser(bff);
  const seen = (await answer(await notifications.list(get(who, '/notifications') as never))).body as { items: Array<{ link: string | null }> };
  assert.deepEqual(seen.items.map((entry) => entry.link), links.map(([, expected]) => expected));
});

test('the scope callback decides: null, malformed or reserved scopes answer 404 with no backend call', async () => {
  for (const scope of [null, undefined, '', 'a b', 'x'.repeat(201), 'tasselli:account', 'TASSELLI:other', 7]) {
    const { bff, notifications, fake } = setup({}, { scope: () => scope as string });
    const who = await browser(bff);
    for (const response of [
      await notifications.list(get(who, '/notifications') as never),
      await notifications.unread(get(who, '/notifications/unread') as never),
      await notifications.readAll(send(who, 'POST', '/notifications/read-all', {}) as never),
    ]) {
      assert.deepEqual((await answer(response)).body.code, 'Bff.RouteRejected', String(scope));
    }
    assert.strictEqual(fake.calls.length, 0);
  }
  // A browser value is used only when the callback admits it.
  const { bff, notifications } = setup(
    { 'GET /notifications/unread?scope=team%2F7': [tasselliSuccessResponse({ unread: 1, capped: false })] },
    { scope: (event) => (['team/7'].includes(event.url.searchParams.get('scope') ?? '') ? event.url.searchParams.get('scope') : null) },
  );
  const who = await browser(bff);
  assert.strictEqual((await notifications.unread(get(who, '/notifications/unread?scope=team/7') as never)).status, 200);
  assert.strictEqual((await notifications.unread(get(who, '/notifications/unread?scope=team/8') as never)).status, 404);
});

test('writes need the Origin and the CSRF token, carry the backend CSRF header and rebuild the body', async () => {
  const bodies: unknown[] = [];
  const keep = (request: Request) => request.text().then((body) => (bodies.push([request.headers.get('x-session-csrf'), JSON.parse(body)]), new Response(null, { status: 204 })));
  const { bff, notifications, fake } = setup({
    [`POST /notifications/${id}/read?scope=company%3A42`]: [keep],
    [`POST /notifications/${id}/remove?scope=company%3A42`]: [keep],
    'POST /notifications/read-all?scope=company%3A42': [keep],
    'PUT /notifications/preferences/helpdesk.ticket.assigned?scope=company%3A42': [keep, keep],
    'PUT /notifications/preferences/digest?scope=company%3A42': [keep],
  });
  const who = await browser(bff);
  assert.strictEqual((await answer(await notifications.readAll(send({ ...who, csrf: 'x'.repeat(43) }, 'POST', '/notifications/read-all', {}) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await notifications.readAll(send(who, 'POST', '/notifications/read-all', {}, { headers: { origin: 'https://evil.example' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await notifications.readAll(send(who, 'POST', '/notifications/read-all', {}, { headers: { 'sec-fetch-site': 'cross-site' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual(fake.calls.length, 0);

  const read = await notifications.read(send(who, 'POST', `/notifications/${id}/read`, undefined, { params: { id } }) as never);
  assert.deepEqual([read.status, read.headers.get('cache-control')], [204, 'private, no-store']);
  assert.strictEqual((await answer(await notifications.remove(send({ ...who, csrf: 'x'.repeat(43) }, 'POST', `/notifications/${id}/remove`, {}, { params: { id } }) as never))).body.code, 'Bff.CsrfRejected');
  const removed = await notifications.remove(send(who, 'POST', `/notifications/${id}/remove`, {}, { params: { id } }) as never);
  assert.deepEqual([removed.status, removed.headers.get('cache-control')], [204, 'private, no-store']);
  assert.strictEqual((await notifications.readAll(send(who, 'POST', '/notifications/read-all', {}) as never)).status, 204);
  assert.strictEqual((await notifications.setPreference(send(who, 'PUT', '/notifications/preferences/helpdesk.ticket.assigned', { setting: 'off', channel: 'mail' }, { params: { type: 'helpdesk.ticket.assigned' } }) as never)).status, 204);
  assert.strictEqual((await notifications.setPreference(send(who, 'PUT', '/notifications/preferences/helpdesk.ticket.assigned', { channel: 'push', setting: 'off' }, { params: { type: 'helpdesk.ticket.assigned' } }) as never)).status, 204);
  assert.strictEqual((await notifications.setDigest(send(who, 'PUT', '/notifications/preferences/digest', { enabled: false, hour: 23, weekday: 7 }) as never)).status, 204);
  assert.deepEqual(bodies, [
    ['csrf-1', {}],
    ['csrf-1', {}],
    ['csrf-1', {}],
    ['csrf-1', { channel: 'mail', setting: 'off' }],
    ['csrf-1', { channel: 'push', setting: 'off' }],
    ['csrf-1', { enabled: false, hour: 23, weekday: 7 }],
  ]);
});

test('malformed ids, types, bodies and queries are refused before the backend', async () => {
  const { bff, notifications, fake } = setup();
  const who = await browser(bff);
  const cases: Array<[string, Response | Promise<Response>, number, string]> = [
    ['upper-case id', notifications.read(send(who, 'POST', '/x', {}, { params: { id: id.toUpperCase() } }) as never), 404, 'Bff.RouteRejected'],
    ['short id', notifications.read(send(who, 'POST', '/x', {}, { params: { id: '1' } }) as never), 404, 'Bff.RouteRejected'],
    ['upper-case id to remove', notifications.remove(send(who, 'POST', '/x', {}, { params: { id: id.toUpperCase() } }) as never), 404, 'Bff.RouteRejected'],
    ['a member on remove', notifications.remove(send(who, 'POST', '/x', { all: true }, { params: { id } }) as never), 400, 'Bff.InvalidInput'],
    ['one-segment type', notifications.setPreference(send(who, 'PUT', '/x', { channel: 'mail', setting: 'off' }, { params: { type: 'digest' } }) as never), 404, 'Bff.RouteRejected'],
    ['upper-case type', notifications.setPreference(send(who, 'PUT', '/x', { channel: 'mail', setting: 'off' }, { params: { type: 'Help.desk' } }) as never), 404, 'Bff.RouteRejected'],
    ['a member on read-all', notifications.readAll(send(who, 'POST', '/x', { all: true }) as never), 400, 'Bff.InvalidInput'],
    ['an array', notifications.readAll(send(who, 'POST', '/x', []) as never), 400, 'Bff.InvalidInput'],
    ['a form', notifications.readAll(send(who, 'POST', '/x', 'a=1', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }) as never), 415, 'Bff.JsonRequired'],
    ['too large', notifications.readAll(send(who, 'POST', '/x', JSON.stringify({ a: 'x'.repeat(9000) })) as never), 413, 'Bff.InputTooLarge'],
    ['unknown channel', notifications.setPreference(send(who, 'PUT', '/x', { channel: 'sms', setting: 'off' }, { params: { type: 'a.b' } }) as never), 400, 'Bff.InvalidInput'],
    ['numeric setting', notifications.setPreference(send(who, 'PUT', '/x', { channel: 'mail', setting: 0 }, { params: { type: 'a.b' } }) as never), 400, 'Bff.InvalidInput'],
    ['extra member', notifications.setPreference(send(who, 'PUT', '/x', { channel: 'mail', setting: 'off', at: 1 }, { params: { type: 'a.b' } }) as never), 400, 'Bff.InvalidInput'],
    ['hour 24', notifications.setDigest(send(who, 'PUT', '/x', { enabled: true, hour: 24, weekday: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['weekday 0', notifications.setDigest(send(who, 'PUT', '/x', { enabled: true, hour: 8, weekday: 0 }) as never), 400, 'Bff.InvalidInput'],
    ['fractional hour', notifications.setDigest(send(who, 'PUT', '/x', { enabled: true, hour: 8.5, weekday: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['string flag', notifications.setDigest(send(who, 'PUT', '/x', { enabled: 'true', hour: 8, weekday: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['limit 51', notifications.list(get(who, '/notifications?limit=51') as never), 400, 'Bff.InvalidInput'],
    ['limit 0', notifications.list(get(who, '/notifications?limit=0') as never), 400, 'Bff.InvalidInput'],
    ['two cursors', notifications.list(get(who, '/notifications?after=a&after=b') as never), 400, 'Bff.InvalidInput'],
    ['cursor with a slash', notifications.list(get(who, '/notifications?after=a/b') as never), 400, 'Bff.InvalidInput'],
    ['POST to a read route', notifications.list(send(who, 'POST', '/notifications', {}) as never), 404, 'Bff.RouteRejected'],
    ['GET to remove', notifications.remove(get(who, '/x', { params: { id } }) as never), 404, 'Bff.RouteRejected'],
    ['GET to a write route', notifications.readAll(get(who, '/notifications/read-all') as never), 404, 'Bff.RouteRejected'],
  ];
  for (const [name, pending, status, code] of cases) {
    const seen = await answer(await pending);
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('a browser without a session gets 401 before any backend call; backend refusals pass with their code', async () => {
  const { bff, notifications, fake } = setup({
    'GET /notifications/unread?scope=company%3A42': [tasselliErrorResponse('Notifications.NotFound', { status: 404 })],
    'PUT /notifications/preferences/helpdesk.ticket.assigned?scope=company%3A42': [tasselliErrorResponse('Notifications.Mandatory', { status: 409 })],
    [`POST /notifications/${id}/remove?scope=company%3A42`]: [tasselliErrorResponse('Notifications.Mandatory', { status: 409 })],
  });
  const anonymous = await browser(bff, (context) => void (context.cookies = {}));
  assert.deepEqual((await answer(await notifications.unread(get(anonymous, '/notifications/unread') as never))).body.code, 'Bff.SignInRequired');
  assert.strictEqual(fake.calls.length, 0);
  const who = await browser(bff);
  const missing = await answer(await notifications.unread(get(who, '/notifications/unread') as never));
  assert.deepEqual([missing.status, missing.body.code, missing.body.source], [404, 'Notifications.NotFound', 'backend']);
  const mandatory = await answer(await notifications.setPreference(send(who, 'PUT', '/x', { channel: 'mail', setting: 'off' }, { params: { type: 'helpdesk.ticket.assigned' } }) as never));
  assert.deepEqual([mandatory.status, mandatory.body.code], [409, 'Notifications.Mandatory']);
  const unread = await answer(await notifications.remove(send(who, 'POST', '/x', {}, { params: { id } }) as never));
  assert.deepEqual([unread.status, unread.body.code, unread.body.source], [409, 'Notifications.Mandatory', 'backend']);
});

// Leaves the access credential of the stored session `leftMs`, as the minutes that pass do.
const age = (bff: Bff<{ scope?: string }>, who: { id: string }, leftMs: number) =>
  bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': who.id } }), async (context) => {
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs;
  });
const refreshRoute = 'POST /auth/session/browser/refresh';
const outside = () => tasselliErrorResponse('Authentication.AccessDenied', { status: 403 });
const calledPaths = (calls: Request[]) => calls.map((request) => new URL(request.url).pathname);

test('once the access policy refused the place, the inbox reads never renew the session, not even in the scope callback; a write still does', async () => {
  let scopes = 0;
  const { bff, notifications, fake } = setup(
    {
      'GET /notifications/unread?scope=company%3A42': [outside()],
      'POST /notifications/read-all?scope=company%3A42': [new Response(null, { status: 204 })],
      [refreshRoute]: [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
    },
    { scope: () => (scopes++, 'company:42') },
  );
  const who = await browser(bff);
  assert.strictEqual((await notifications.unread(get(who, '/notifications/unread') as never)).status, 403);
  await age(bff, who, -1_000);
  for (const response of [await notifications.unread(get(who, '/notifications/unread') as never), await notifications.list(get(who, '/notifications') as never)]) {
    const seen = await answer(response);
    assert.deepEqual([seen.status, seen.body.code], [403, 'Authentication.AccessDenied']);
  }
  assert.deepEqual([fake.calls.length, scopes], [1, 1]);
  await notifications.readAll(send(who, 'POST', '/notifications/read-all', {}) as never);
  assert.include(calledPaths(fake.calls), '/auth/session/browser/refresh', 'the person marks them as read');
});

test('once the access policy refused the place, a later page of the inbox is the request of the person and renews', async () => {
  const { bff, notifications, fake } = setup({
    'GET /notifications/unread?scope=company%3A42': [outside()],
    'GET /notifications?scope=company%3A42&after=YWJj': [
      tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }),
      tasselliSuccessResponse({ items: [], unread: 0, unreadCapped: false, nextAfter: null }),
    ],
    [refreshRoute]: [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
  });
  const who = await browser(bff);
  assert.strictEqual((await notifications.unread(get(who, '/notifications/unread') as never)).status, 403);
  await age(bff, who, -1_000);
  assert.strictEqual((await notifications.list(get(who, '/notifications?after=YWJj') as never)).status, 200);
  assert.include(calledPaths(fake.calls), '/auth/session/browser/refresh');
});

test('a product whose own routes lack the removal still starts: remove answers 404 and reaches no backend, not even to renew', async () => {
  const fake = fakeSend(() => assert.fail('no backend call'));
  const bff = createBff<{ scope?: string }>({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: notificationRoutes().filter((route) => !route.path.source.includes('remove')),
    product: { initial: () => ({}), validate: (value) => value as { scope?: string } },
  });
  const notifications = createNotifications(bff, { scope: () => assert.fail('no scope asked') });
  const who = await browser(bff);
  await age(bff, who, -1_000);
  const seen = await answer(await notifications.remove(send(who, 'POST', '/x', {}, { params: { id } }) as never));
  assert.deepEqual([seen.status, seen.body.code], [404, 'Bff.RouteRejected']);
  assert.strictEqual(fake.calls.length, 0);
});

test('any other route missing from the list of a product still fails at the start', () => {
  const all = notificationRoutes();
  const needed = all.filter((route) => !route.path.source.includes('remove'));
  assert.strictEqual(needed.length, all.length - 1);
  for (const missing of needed) {
    const bff = createBff({ config, store: memoryContextStore(), routes: all.filter((route) => route !== missing) });
    assert.throws(() => createNotifications(bff, { scope: () => 'a' }), TypeError, /notificationRoutes/, missing.path.source);
  }
});

test('createNotifications checks its options and that the BFF accepts its upstream routes', () => {
  const store = memoryContextStore();
  const scope = () => 'a';
  const plain = createBff({ config, store });
  assert.throws(() => createNotifications(plain, { scope }), TypeError, /notificationRoutes\("\/notifications"\)/);
  const bff = createBff({ config, store, routes: notificationRoutes('/inbox') });
  assert.throws(() => createNotifications(bff, { scope }), TypeError, /notificationRoutes/);
  assert.doesNotThrow(() => createNotifications(bff, { scope, upstream: '/inbox' }));
  assert.throws(() => createNotifications(bff, { upstream: '/inbox' } as never), TypeError, /scope/);
  assert.throws(() => createNotifications({} as never, { scope }), TypeError);
  assert.throws(() => createNotifications(bff, { scope, upstream: '/inbox/' }), TypeError);
  for (const origin of ['http://help.example', 'https://help.example/', 'https://u@help.example', 'help.example']) {
    assert.throws(() => createNotifications(bff, { scope, upstream: '/inbox', links: { allowedOrigins: [origin] } }), TypeError, /allowedOrigins/);
  }
  assert.throws(() => notificationRoutes('/a/../b'), TypeError);
});
