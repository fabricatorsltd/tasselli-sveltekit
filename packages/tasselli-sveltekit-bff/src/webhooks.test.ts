import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { elevation } from './elevation.ts';
import { createBff, type Bff } from './index.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliErrorResponse, tasselliSuccessResponse, type TestRequestEvent } from './testing.ts';
import { createWebhooks, webhookRoutes, type WebhooksOptions } from './webhooks.ts';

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
const secretId = '0f9619ff-8b86-4011-b42d-00c04fd430c1';
const deliveryId = '1f9619ff-8b86-4011-b42d-00c04fd430c2';
const secretValue = `whsec_${'A'.padEnd(43, '01234')}=`;
const cursor = '639000000000000000:6f9619ff8b864011b42d00c04fd430c8';
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Product = { scope?: string };

function setup(routes: Record<string, Handler[]> = {}, options: Partial<WebhooksOptions<Product>> = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<Product>({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: webhookRoutes(),
    product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as Product },
  });
  const webhooks = createWebhooks(bff, { scope: (_event, context) => context.product.scope, ...options });
  return { bff, webhooks, fake };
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
  url: 'https://hooks.example/in',
  types: ['invoice.paid'],
  allTypes: false,
  description: 'Billing',
  state: 'enabled',
  disabledReason: null,
  createdAt: '2026-12-18T10:00:00.1234567+00:00',
  urlChangedAt: '2026-12-18T10:00:00.1234567+00:00',
  failingSince: null,
  pausedUntil: null,
  secrets: [{ id: secretId, createdAt: '2026-12-18T10:00:00+00:00', expiresAt: null }],
  version: 3,
  ...overrides,
});

const deliverySample = (overrides: Record<string, unknown> = {}) => ({
  id: deliveryId,
  messageId: 'msg_2c8a0d8f6e0b4a77b3b1f0c5a9e4d210',
  type: 'invoice.paid',
  state: 'failed',
  endReason: 'expired',
  attempts: 4,
  createdAt: '2026-12-18T10:00:00+00:00',
  nextDue: null,
  lastClass: 'status',
  lastStatusCode: 500,
  completedAt: '2026-12-19T10:00:00+00:00',
  ...overrides,
});

// What the handlers wrote to the console: a failure is named, a body never. Put back after each test (the Workers run has no `vi`).
const logged: unknown[][] = [];
const original = console.error;
function capture() {
  logged.length = 0;
  console.error = (...args: unknown[]) => void logged.push(args);
}
afterEach(() => {
  console.error = original;
});

test('the list reads the product scope with the sealed session and answers checked fields without the envelope', async () => {
  const { bff, webhooks, fake } = setup({
    'GET /webhooks/subscriptions?scope=company%3A42': [tasselliSuccessResponse({ subscriptions: [{ ...sample(), extra: 'dropped', secrets: [{ ...sample().secrets[0], hash: 'dropped' }] }] })],
    'GET /webhooks/types?scope=company%3A42': [tasselliSuccessResponse({ types: [{ key: 'invoice.paid', description: 'Paid.', example: { amount: 5 }, deprecated: false, replacedBy: null, extra: 1 }] })],
    [`GET /webhooks/subscriptions/${id}?scope=company%3A42`]: [tasselliSuccessResponse(sample())],
  });
  const who = await browser(bff);
  const list = await webhooks.list(get(who, '/webhooks/subscriptions?scope=browser:1') as never);
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await list.json(), { subscriptions: [sample()] });
  assert.deepEqual(await (await webhooks.types(get(who, '/webhooks/types') as never)).json(), { types: [{ key: 'invoice.paid', description: 'Paid.', example: { amount: 5 }, deprecated: false, replacedBy: null }] });
  assert.deepEqual(await (await webhooks.get(get(who, `/webhooks/subscriptions/${id}`, { params: { id } }) as never)).json(), sample());
  const request = fake.calls[0]!;
  assert.strictEqual(request.headers.get('cookie'), `${prefix}access=a1; ${prefix}client=binding-1`);
  assert.strictEqual(request.headers.get('x-bff-secret'), 's'.padEnd(40, '01234'));
});

test('a create sends the rebuilt body and passes the secret to the browser in that answer only', async () => {
  const bodies: unknown[] = [];
  capture();
  const { bff, webhooks, fake } = setup({
    'POST /webhooks/subscriptions?scope=company%3A42': [
      (request) => request.text().then((body) => (bodies.push([request.headers.get('x-session-csrf'), JSON.parse(body)]), tasselliSuccessResponse({ subscription: sample(), secret: { id: secretId, value: secretValue, hash: 'dropped' } }, { status: 201 }))),
      (request) => request.text().then((body) => (bodies.push(JSON.parse(body)), tasselliSuccessResponse({ subscription: sample(), secret: { id: secretId, value: 'not a secret' } }, { status: 201 }))),
    ],
  });
  const who = await browser(bff);
  const input = { url: 'https://hooks.example/in', types: ['invoice.paid'], allTypes: false, description: 'Billing' };
  const response = await webhooks.create(send(who, 'POST', '/webhooks/subscriptions', input) as never);
  assert.deepEqual([response.status, response.headers.get('cache-control')], [201, 'private, no-store']);
  assert.deepEqual(await response.json(), { subscription: sample(), secret: { id: secretId, value: secretValue } });
  // An answer with a secret outside the shape is refused with nothing of it, and nothing is logged.
  const bad = await answer(await webhooks.create(send(who, 'POST', '/webhooks/subscriptions', { url: 'https://hooks.example/in', types: [], allTypes: true }) as never));
  assert.deepEqual([bad.status, bad.body.code], [502, 'Bff.InvalidBackendResponse']);
  assert.notInclude(JSON.stringify(bad.body), 'not a secret');
  assert.deepEqual(bodies, [
    ['csrf-1', input],
    { url: 'https://hooks.example/in', types: [], allTypes: true, description: null },
  ]);
  assert.strictEqual(fake.calls.length, 2);
  assert.notInclude(JSON.stringify(logged), secretValue);
});

test('an update always sends the url and the version; a stale version passes with its code', async () => {
  const bodies: unknown[] = [];
  const keep = (request: Request) => request.text().then((body) => (bodies.push(JSON.parse(body)), tasselliSuccessResponse(sample({ version: 4 }))));
  const { bff, webhooks } = setup({
    [`PATCH /webhooks/subscriptions/${id}?scope=company%3A42`]: [keep, tasselliErrorResponse('Webhooks.Conflict', { status: 409 })],
  });
  const who = await browser(bff);
  const input = { url: 'https://hooks.example/in', types: [], allTypes: true, version: 3 };
  const updated = await answer(await webhooks.update(send(who, 'PATCH', `/webhooks/subscriptions/${id}`, input, { params: { id } }) as never));
  assert.deepEqual([updated.status, updated.body.version], [200, 4]);
  const stale = await answer(await webhooks.update(send(who, 'PATCH', `/webhooks/subscriptions/${id}`, input, { params: { id } }) as never));
  assert.deepEqual([stale.status, stale.body.code, stale.body.source], [409, 'Webhooks.Conflict', 'backend']);
  assert.deepEqual(bodies, [{ ...input, description: null }]);
});

test('enable, disable, delete, expire, rotate, test, redeliver and recover call their routes with rebuilt bodies', async () => {
  const seen: unknown[] = [];
  const keep = (answerWith: () => Response) => (request: Request) => request.text().then((body) => (seen.push([request.method, new URL(request.url).pathname, body === '' ? null : JSON.parse(body)]), answerWith()));
  const q = '?scope=company%3A42';
  const { bff, webhooks } = setup({
    [`POST /webhooks/subscriptions/${id}/enable${q}`]: [keep(() => tasselliSuccessResponse(sample()))],
    [`POST /webhooks/subscriptions/${id}/disable${q}`]: [keep(() => tasselliSuccessResponse(sample({ state: 'disabled', disabledReason: 'person' })))],
    [`DELETE /webhooks/subscriptions/${id}${q}`]: [keep(() => new Response(null, { status: 204 }))],
    [`DELETE /webhooks/subscriptions/${id}/secrets/${secretId}${q}`]: [keep(() => new Response(null, { status: 204 }))],
    [`POST /webhooks/subscriptions/${id}/secrets${q}`]: [keep(() => tasselliSuccessResponse({ secret: { id: secretId, value: secretValue } }, { status: 201 }))],
    [`POST /webhooks/subscriptions/${id}/test${q}`]: [keep(() => tasselliSuccessResponse({ deliveryId }, { status: 202 }))],
    [`POST /webhooks/deliveries/${deliveryId}/redeliver${q}`]: [keep(() => tasselliSuccessResponse({}, { status: 202 }))],
    [`POST /webhooks/subscriptions/${id}/recover${q}`]: [keep(() => tasselliSuccessResponse({ inserted: 2, reset: 1, skipped: 4, hasMore: true }))],
    [`POST /webhooks/subscriptions/${id}/recover-across-url-change${q}`]: [keep(() => tasselliSuccessResponse({ inserted: 0, reset: 0, skipped: 0, hasMore: false }))],
  });
  const who = await browser(bff);
  const params = { id };
  const s = `/webhooks/subscriptions/${id}`;
  assert.strictEqual((await answer(await webhooks.enable(send(who, 'POST', `${s}/enable`, { version: 3 }, { params }) as never))).body.state, 'enabled');
  const disabled = await answer(await webhooks.disable(send(who, 'POST', `${s}/disable`, { version: 4 }, { params }) as never));
  assert.deepEqual([disabled.body.state, disabled.body.disabledReason], ['disabled', 'person']);
  const removed = await webhooks.remove(send(who, 'DELETE', s, undefined, { params }) as never);
  assert.deepEqual([removed.status, removed.headers.get('cache-control')], [204, 'private, no-store']);
  assert.strictEqual((await webhooks.expireSecret(send(who, 'DELETE', `${s}/secrets/${secretId}`, undefined, { params: { id, secretId } }) as never)).status, 204);
  const rotated = await webhooks.rotate(send(who, 'POST', `${s}/secrets`, {}, { params }) as never);
  assert.deepEqual([rotated.status, await rotated.json()], [201, { secret: { id: secretId, value: secretValue } }]);
  const started = await webhooks.test(send(who, 'POST', `${s}/test`, {}, { params }) as never);
  assert.deepEqual([started.status, await started.json()], [202, { deliveryId }]);
  const again = await webhooks.redeliver(send(who, 'POST', `/webhooks/deliveries/${deliveryId}/redeliver`, {}, { params: { id: deliveryId } }) as never);
  assert.deepEqual([again.status, await again.json()], [202, {}]);
  const recovered = await webhooks.recover(send(who, 'POST', `${s}/recover`, { since: '2026-12-01T00:00:00.5+01:00' }, { params }) as never);
  assert.deepEqual(await recovered.json(), { inserted: 2, reset: 1, skipped: 4, hasMore: true });
  assert.strictEqual((await webhooks.recoverAcrossUrlChange(send(who, 'POST', `${s}/recover-across-url-change`, { since: '2026-12-01T00:00:00Z' }, { params }) as never)).status, 200);
  assert.deepEqual(seen, [
    ['POST', `${s}/enable`, { version: 3 }],
    ['POST', `${s}/disable`, { version: 4 }],
    ['DELETE', s, null],
    ['DELETE', `${s}/secrets/${secretId}`, null],
    ['POST', `${s}/secrets`, {}],
    ['POST', `${s}/test`, {}],
    ['POST', `/webhooks/deliveries/${deliveryId}/redeliver`, {}],
    ['POST', `${s}/recover`, { since: '2026-11-30T23:00:00.500Z' }],
    ['POST', `${s}/recover-across-url-change`, { since: '2026-12-01T00:00:00.000Z' }],
  ]);
});

test('the delivery log and a delivery are read with their filters and answered as checked fields', async () => {
  const { bff, webhooks, fake } = setup({
    [`GET /webhooks/subscriptions/${id}/deliveries?scope=company%3A42`]: [tasselliSuccessResponse({ items: [], nextAfter: null })],
    [`GET /webhooks/subscriptions/${id}/deliveries?scope=company%3A42&state=failed&type=invoice.paid&after=${encodeURIComponent(cursor)}&limit=100`]: [
      tasselliSuccessResponse({ items: [{ ...deliverySample(), extra: 1 }], nextAfter: cursor }),
    ],
    [`GET /webhooks/deliveries/${deliveryId}?scope=company%3A42`]: [
      tasselliSuccessResponse({ delivery: deliverySample(), attempts: [{ number: 1, at: '2026-12-18T10:00:01+00:00', class: 'status', statusCode: 500, durationMilliseconds: 120, excerpt: 'oops', extra: 1 }, { number: 2, at: '2026-12-18T10:05:00+00:00', class: 'unreachable', statusCode: null, durationMilliseconds: null, excerpt: null }] }),
    ],
  });
  const who = await browser(bff);
  const params = { id };
  assert.deepEqual(await (await webhooks.deliveries(get(who, `/x?scope=other`, { params }) as never)).json(), { items: [], nextAfter: null });
  const page = await webhooks.deliveries(get(who, `/x?limit=100&after=${encodeURIComponent(cursor)}&type=invoice.paid&state=failed`, { params }) as never);
  assert.deepEqual(await page.json(), { items: [deliverySample()], nextAfter: cursor });
  const detail = await (await webhooks.delivery(get(who, '/x', { params: { id: deliveryId } }) as never)).json();
  assert.deepEqual(detail, {
    delivery: deliverySample(),
    attempts: [
      { number: 1, at: '2026-12-18T10:00:01+00:00', class: 'status', statusCode: 500, durationMilliseconds: 120, excerpt: 'oops' },
      { number: 2, at: '2026-12-18T10:05:00+00:00', class: 'unreachable', statusCode: null, durationMilliseconds: null, excerpt: null },
    ],
  });
  assert.strictEqual(fake.calls.length, 3);
});

test('a HEAD on a read route runs as its GET; a HEAD on a write route is refused', async () => {
  const { bff, webhooks, fake } = setup({ 'GET /webhooks/types?scope=company%3A42': [tasselliSuccessResponse({ types: [] })] });
  const who = await browser(bff);
  const head = (path: string) => requestEvent({ url: `https://app.example/api${path}`, method: 'HEAD', cookies: { '__Host-app-context': who.id } });
  assert.strictEqual((await webhooks.types(head('/webhooks/types') as never)).status, 200);
  assert.strictEqual((await webhooks.create(head('/webhooks/subscriptions') as never)).status, 404);
  assert.strictEqual(fake.calls.length, 1);
});

test('a backend answer outside the shapes answers 502 with nothing of the body', async () => {
  const bad: unknown[] = [
    { subscriptions: [sample({ id: id.toUpperCase() })] },
    { subscriptions: [sample({ state: 'Paused!' })] },
    { subscriptions: [sample({ state: 7 })] },
    { subscriptions: [sample({ disabledReason: 'bored person' })] },
    { subscriptions: [sample({ verifiedAt: 'yesterday' })] },
    { subscriptions: [sample({ url: 'ftp://hooks.example' })] },
    { subscriptions: [sample({ url: 'not a url' })] },
    { subscriptions: [sample({ createdAt: 'yesterday' })] },
    { subscriptions: [sample({ version: 1.5 })] },
    { subscriptions: [sample({ types: ['Invoice'] })] },
    { subscriptions: [sample({ allTypes: 'yes' })] },
    { subscriptions: [sample({ description: 'x'.repeat(201) })] },
    { subscriptions: [sample({ description: 'a\u2069\u202eb' })] },
    { subscriptions: [sample({ description: 'a\u0007b' })] },
    { subscriptions: [sample({ secrets: [{ id: 'nope', createdAt: '2026-12-18T10:00:00Z', expiresAt: null }] })] },
    { subscriptions: 'many' },
  ];
  const { bff, webhooks } = setup({ 'GET /webhooks/subscriptions?scope=company%3A42': bad.map((value) => tasselliSuccessResponse(value)) });
  const who = await browser(bff);
  for (const value of bad) {
    const seen = await answer(await webhooks.list(get(who, '/webhooks/subscriptions') as never));
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(value));
    assert.notInclude(JSON.stringify(seen.body), 'hooks.example');
  }
  const pages: unknown[] = [
    { items: [deliverySample({ state: 'stuck' })], nextAfter: null },
    { items: [deliverySample({ endReason: '<b>' })], nextAfter: null },
    { items: [deliverySample({ messageId: 'a b' })], nextAfter: null },
    { items: [deliverySample({ attempts: -1 })], nextAfter: null },
    { items: [deliverySample({ lastClass: 'slow' })], nextAfter: null },
    { items: [], nextAfter: 'a b' },
  ];
  const second = setup({ [`GET /webhooks/subscriptions/${id}/deliveries?scope=company%3A42`]: pages.map((value) => tasselliSuccessResponse(value)) });
  const other = await browser(second.bff);
  for (const value of pages) {
    const seen = await answer(await second.webhooks.deliveries(get(other, '/x', { params: { id } }) as never));
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(value));
  }
});

test('a 0.37 subscription has no verifiedAt, and one that the host verifies keeps its null or its time', async () => {
  const { bff, webhooks } = setup({
    'GET /webhooks/subscriptions?scope=company%3A42': [
      tasselliSuccessResponse({ subscriptions: [sample(), sample({ state: 'unverified', verifiedAt: null }), sample({ verifiedAt: '2026-12-21T10:00:00+00:00' })] }),
    ],
  });
  const who = await browser(bff);
  const { subscriptions } = (await (await webhooks.list(get(who, '/x') as never)).json()) as { subscriptions: Array<Record<string, unknown>> };
  assert.isFalse(Object.hasOwn(subscriptions[0]!, 'verifiedAt'));
  assert.deepEqual([subscriptions[1]!.state, subscriptions[1]!.verifiedAt], ['unverified', null]);
  assert.strictEqual(subscriptions[2]!.verifiedAt, '2026-12-21T10:00:00+00:00');
});

test('a state or reason a newer host adds reaches the page as unknown, and the new reasons pass as they are', async () => {
  const { bff, webhooks } = setup({
    'GET /webhooks/subscriptions?scope=company%3A42': [
      tasselliSuccessResponse({
        subscriptions: [
          sample({ state: 'paused', disabledReason: 'quota' }),
          sample({ state: 'disabled', disabledReason: 'host' }),
          sample({ state: 'disabled', disabledReason: 'rejected' }),
        ],
      }),
    ],
    [`GET /webhooks/subscriptions/${id}/deliveries?scope=company%3A42`]: [
      tasselliSuccessResponse({ items: ['refused', 'unconfirmed', 'collapsed', 'someday'].map((endReason) => deliverySample({ endReason })), nextAfter: null }),
    ],
  });
  const who = await browser(bff);
  const { subscriptions } = (await (await webhooks.list(get(who, '/x') as never)).json()) as { subscriptions: Array<Record<string, unknown>> };
  assert.deepEqual(subscriptions.map((item) => [item.state, item.disabledReason]), [['unknown', 'unknown'], ['disabled', 'host'], ['disabled', 'rejected']]);
  const page = (await (await webhooks.deliveries(get(who, '/x', { params: { id } }) as never)).json()) as { items: Array<Record<string, unknown>> };
  assert.deepEqual(page.items.map((item) => item.endReason), ['refused', 'unconfirmed', 'collapsed', 'unknown']);
});

test('verify posts an empty object to the verify route and answers the delivery id; its refusals pass with their code', async () => {
  capture();
  const seen: unknown[] = [];
  const q = '?scope=company%3A42';
  const keep = (answerWith: () => Response) => (request: Request) => request.text().then((body) => (seen.push([request.method, new URL(request.url).pathname, body === '' ? null : JSON.parse(body), request.headers.get('x-tasselli-step-up')]), answerWith()));
  const { bff, webhooks, fake } = setup(
    {
      [`POST /webhooks/subscriptions/${id}/verify${q}`]: [
        keep(() => tasselliSuccessResponse({ deliveryId }, { status: 202 })),
        tasselliErrorResponse('Webhooks.TestPending', { status: 409 }),
        tasselliErrorResponse('Webhooks.Conflict', { status: 409 }),
        new Response('{}', { status: 404 }),
      ],
    },
    { stepUp: true },
  );
  const who = await browser(bff);
  const params = { id };
  const started = await webhooks.verify(send(who, 'POST', '/x', {}, { params }) as never);
  assert.deepEqual([started.status, started.headers.get('cache-control'), await started.json()], [202, 'private, no-store', { deliveryId }]);
  assert.deepEqual(seen, [['POST', `/webhooks/subscriptions/${id}/verify`, {}, null]]);
  for (const code of ['Webhooks.TestPending', 'Webhooks.Conflict']) {
    const refused = await answer(await webhooks.verify(send(who, 'POST', '/x', {}, { params }) as never));
    assert.deepEqual([refused.status, refused.body.code, refused.body.source], [409, code, 'backend']);
  }
  assert.strictEqual((await answer(await webhooks.verify(send(who, 'POST', '/x', {}, { params }) as never))).status, 404, 'a host without the option has no route');
  assert.strictEqual(fake.calls.length, 4);
  assert.strictEqual(logged.length, 0);
});

test('verify has the checks of its neighbours: method, origin, CSRF, sign-in, identifier and body, all before the backend', async () => {
  const { bff, webhooks, fake } = setup();
  const who = await browser(bff);
  const p = { params: { id } };
  const cases: Array<[string, Response | Promise<Response>, number, string]> = [
    ['GET', webhooks.verify(get(who, '/x', p) as never), 404, 'Bff.RouteRejected'],
    ['bad csrf', webhooks.verify(send({ ...who, csrf: 'x'.repeat(43) }, 'POST', '/x', {}, p) as never), 403, 'Bff.CsrfRejected'],
    ['foreign origin', webhooks.verify(send(who, 'POST', '/x', {}, { ...p, headers: { origin: 'https://evil.example' } }) as never), 403, 'Bff.CsrfRejected'],
    ['cross-site', webhooks.verify(send(who, 'POST', '/x', {}, { ...p, headers: { 'sec-fetch-site': 'cross-site' } }) as never), 403, 'Bff.CsrfRejected'],
    ['upper-case id', webhooks.verify(send(who, 'POST', '/x', {}, { params: { id: id.toUpperCase() } }) as never), 404, 'Bff.RouteRejected'],
    ['short id', webhooks.verify(send(who, 'POST', '/x', {}, { params: { id: '1' } }) as never), 404, 'Bff.RouteRejected'],
    ['a member', webhooks.verify(send(who, 'POST', '/x', { challenge: 'x' }, p) as never), 400, 'Bff.InvalidInput'],
    ['an array', webhooks.verify(send(who, 'POST', '/x', [], p) as never), 400, 'Bff.InvalidInput'],
  ];
  for (const [name, pending, status, code] of cases) {
    const seen = await answer(await pending);
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  const anonymous = await browser(bff, (context) => void (context.cookies = {}));
  assert.strictEqual((await answer(await webhooks.verify(send(anonymous, 'POST', '/x', {}, p) as never))).body.code, 'Bff.SignInRequired');
  assert.strictEqual(fake.calls.length, 0);
});

test('a scope the callback refuses stops verify before any backend call', async () => {
  const { bff, webhooks, fake } = setup({}, { scope: () => null });
  const who = await browser(bff);
  assert.strictEqual((await answer(await webhooks.verify(send(who, 'POST', '/x', {}, { params: { id } }) as never))).body.code, 'Bff.RouteRejected');
  assert.strictEqual(fake.calls.length, 0);
});

test('the scope callback decides: null, malformed or reserved scopes answer 404 with no backend call', async () => {
  for (const scope of [null, undefined, '', 'a b', 'x'.repeat(201), 'tasselli:account', 'TASSELLI:other', 7]) {
    const { bff, webhooks, fake } = setup({}, { scope: () => scope as string });
    const who = await browser(bff);
    for (const response of [
      await webhooks.list(get(who, '/webhooks/subscriptions') as never),
      await webhooks.types(get(who, '/webhooks/types') as never),
      await webhooks.test(send(who, 'POST', '/x', {}, { params: { id } }) as never),
    ]) {
      assert.deepEqual((await answer(response)).body.code, 'Bff.RouteRejected', String(scope));
    }
    assert.strictEqual(fake.calls.length, 0);
  }
  // A browser value is used only when the callback admits it.
  const { bff, webhooks } = setup(
    { 'GET /webhooks/subscriptions?scope=team%2F7': [tasselliSuccessResponse({ subscriptions: [] })] },
    { scope: (event) => (['team/7'].includes(event.url.searchParams.get('scope') ?? '') ? event.url.searchParams.get('scope') : null) },
  );
  const who = await browser(bff);
  assert.strictEqual((await webhooks.list(get(who, '/webhooks/subscriptions?scope=team/7') as never)).status, 200);
  assert.strictEqual((await webhooks.list(get(who, '/webhooks/subscriptions?scope=team/8') as never)).status, 404);
});

test('writes need the Origin and the CSRF token before anything is sent', async () => {
  const { bff, webhooks, fake } = setup();
  const who = await browser(bff);
  const input = { url: 'https://hooks.example/in', types: [], allTypes: true };
  assert.strictEqual((await answer(await webhooks.create(send({ ...who, csrf: 'x'.repeat(43) }, 'POST', '/x', input) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await webhooks.create(send(who, 'POST', '/x', input, { headers: { origin: 'https://evil.example' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual((await answer(await webhooks.remove(send(who, 'DELETE', '/x', undefined, { params: { id }, headers: { 'sec-fetch-site': 'cross-site' } }) as never))).body.code, 'Bff.CsrfRejected');
  assert.strictEqual(fake.calls.length, 0);
});

test('malformed ids, bodies and queries are refused before the backend', async () => {
  const { bff, webhooks, fake } = setup();
  const who = await browser(bff);
  const ok = { url: 'https://hooks.example/in', types: ['invoice.paid'], allTypes: false };
  const p = { params: { id } };
  const cases: Array<[string, Response | Promise<Response>, number, string]> = [
    ['upper-case id', webhooks.get(get(who, '/x', { params: { id: id.toUpperCase() } }) as never), 404, 'Bff.RouteRejected'],
    ['short id', webhooks.remove(send(who, 'DELETE', '/x', undefined, { params: { id: '1' } }) as never), 404, 'Bff.RouteRejected'],
    ['bad secret id', webhooks.expireSecret(send(who, 'DELETE', '/x', undefined, { params: { id, secretId: 'x' } }) as never), 404, 'Bff.RouteRejected'],
    ['no url', webhooks.create(send(who, 'POST', '/x', { types: [], allTypes: true }) as never), 400, 'Bff.InvalidInput'],
    ['url with a space', webhooks.create(send(who, 'POST', '/x', { ...ok, url: 'https://a.example/a b' }) as never), 400, 'Bff.InvalidInput'],
    ['url with a control character', webhooks.create(send(who, 'POST', '/x', { ...ok, url: 'https://a.example/\u0000' }) as never), 400, 'Bff.InvalidInput'],
    ['url too long', webhooks.create(send(who, 'POST', '/x', { ...ok, url: `https://a.example/${'a'.repeat(2048)}` }) as never), 400, 'Bff.InvalidInput'],
    ['numeric url', webhooks.create(send(who, 'POST', '/x', { ...ok, url: 7 }) as never), 400, 'Bff.InvalidInput'],
    ['types and all types', webhooks.create(send(who, 'POST', '/x', { ...ok, allTypes: true }) as never), 400, 'Bff.InvalidInput'],
    ['bad type key', webhooks.create(send(who, 'POST', '/x', { ...ok, types: ['Invoice'] }) as never), 400, 'Bff.InvalidInput'],
    ['101 types', webhooks.create(send(who, 'POST', '/x', { ...ok, types: Array.from({ length: 101 }, (_, i) => `a.t${i}`) }) as never), 400, 'Bff.InvalidInput'],
    ['string flag', webhooks.create(send(who, 'POST', '/x', { ...ok, allTypes: 'false' }) as never), 400, 'Bff.InvalidInput'],
    ['long description', webhooks.create(send(who, 'POST', '/x', { ...ok, description: 'x'.repeat(201) }) as never), 400, 'Bff.InvalidInput'],
    ['extra member', webhooks.create(send(who, 'POST', '/x', { ...ok, secret: 'x' }) as never), 400, 'Bff.InvalidInput'],
    ['version on a create', webhooks.create(send(who, 'POST', '/x', { ...ok, version: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['no version on an update', webhooks.update(send(who, 'PATCH', '/x', ok, p) as never), 400, 'Bff.InvalidInput'],
    ['fractional version', webhooks.update(send(who, 'PATCH', '/x', { ...ok, version: 1.5 }, p) as never), 400, 'Bff.InvalidInput'],
    ['string version', webhooks.enable(send(who, 'POST', '/x', { version: '1' }, p) as never), 400, 'Bff.InvalidInput'],
    ['no body on disable', webhooks.disable(send(who, 'POST', '/x', undefined, p) as never), 400, 'Bff.InvalidInput'],
    ['a member on rotate', webhooks.rotate(send(who, 'POST', '/x', { overlap: 5 }, p) as never), 400, 'Bff.InvalidInput'],
    ['a member on test', webhooks.test(send(who, 'POST', '/x', { to: 'x' }, p) as never), 400, 'Bff.InvalidInput'],
    ['recover without since', webhooks.recover(send(who, 'POST', '/x', {}, p) as never), 400, 'Bff.InvalidInput'],
    ['recover with a date only', webhooks.recover(send(who, 'POST', '/x', { since: '2026-12-01' }, p) as never), 400, 'Bff.InvalidInput'],
    ['recover with a number', webhooks.recoverAcrossUrlChange(send(who, 'POST', '/x', { since: 5 }, p) as never), 400, 'Bff.InvalidInput'],
    ['an array', webhooks.create(send(who, 'POST', '/x', []) as never), 400, 'Bff.InvalidInput'],
    ['a form', webhooks.create(send(who, 'POST', '/x', 'a=1', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }) as never), 415, 'Bff.JsonRequired'],
    ['too large', webhooks.create(send(who, 'POST', '/x', JSON.stringify({ a: 'x'.repeat(9000) })) as never), 413, 'Bff.InputTooLarge'],
    ['state filter', webhooks.deliveries(get(who, '/x?state=stuck', p) as never), 400, 'Bff.InvalidInput'],
    ['type filter', webhooks.deliveries(get(who, '/x?type=Invoice', p) as never), 400, 'Bff.InvalidInput'],
    ['cursor', webhooks.deliveries(get(who, '/x?after=abc', p) as never), 400, 'Bff.InvalidInput'],
    ['limit 101', webhooks.deliveries(get(who, '/x?limit=101', p) as never), 400, 'Bff.InvalidInput'],
    ['limit 0', webhooks.deliveries(get(who, '/x?limit=0', p) as never), 400, 'Bff.InvalidInput'],
    ['two states', webhooks.deliveries(get(who, '/x?state=failed&state=pending', p) as never), 400, 'Bff.InvalidInput'],
    ['GET to a write route', webhooks.create(get(who, '/x') as never), 404, 'Bff.RouteRejected'],
    ['POST to a read route', webhooks.list(send(who, 'POST', '/x', {}) as never), 404, 'Bff.RouteRejected'],
    ['PATCH to the create route', webhooks.create(send(who, 'PATCH', '/x', ok) as never), 404, 'Bff.RouteRejected'],
  ];
  for (const [name, pending, status, code] of cases) {
    const seen = await answer(await pending);
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('a browser without a session gets 401 before any backend call; backend refusals pass with their code and log nothing of the body', async () => {
  capture();
  const { bff, webhooks, fake } = setup({
    'GET /webhooks/subscriptions?scope=company%3A42': [tasselliErrorResponse('Webhooks.NotFound', { status: 404 })],
    [`POST /webhooks/subscriptions/${id}/test?scope=company%3A42`]: [tasselliErrorResponse('Webhooks.TestPending', { status: 409 })],
    [`POST /webhooks/deliveries/${deliveryId}/redeliver?scope=company%3A42`]: [tasselliErrorResponse('Webhooks.NotRedeliverable', { status: 409 })],
  });
  const anonymous = await browser(bff, (context) => void (context.cookies = {}));
  assert.deepEqual((await answer(await webhooks.list(get(anonymous, '/x') as never))).body.code, 'Bff.SignInRequired');
  assert.strictEqual(fake.calls.length, 0);
  const who = await browser(bff);
  const missing = await answer(await webhooks.list(get(who, '/x') as never));
  assert.deepEqual([missing.status, missing.body.code, missing.body.source], [404, 'Webhooks.NotFound', 'backend']);
  const pending = await answer(await webhooks.test(send(who, 'POST', '/x', {}, { params: { id } }) as never));
  assert.deepEqual([pending.status, pending.body.code], [409, 'Webhooks.TestPending']);
  const refused = await answer(await webhooks.redeliver(send(who, 'POST', '/x', {}, { params: { id: deliveryId } }) as never));
  assert.deepEqual([refused.status, refused.body.code], [409, 'Webhooks.NotRedeliverable']);
  assert.strictEqual(logged.length, 0);
});

test('an unexpected failure logs the step and the error name only', async () => {
  capture();
  const { bff, webhooks } = setup({
    'POST /webhooks/subscriptions?scope=company%3A42': [
      () => {
        throw new TypeError(`boom ${secretValue} https://hooks.example/in?token=abc`);
      },
    ],
  });
  const who = await browser(bff);
  const seen = await answer(await webhooks.create(send(who, 'POST', '/x', { url: 'https://hooks.example/in?token=abc', types: [], allTypes: true }) as never));
  assert.isAtLeast(seen.status, 500);
  for (const call of logged) {
    assert.notInclude(JSON.stringify(call), secretValue);
    assert.notInclude(JSON.stringify(call), 'token=abc');
  }
});

// A browser that holds a step-up proof, as a verification through the ceremonies leaves it.
function proofHeld(context: KitContext<Product>) {
  signedIn(context);
  context.bindingId = 'binding-b1';
  context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: 'binding-b1' };
}

const heldProof = (bff: Bff<Product>, who: { id: string }) => bff.layer.withContext(get(who, '/x'), async (context) => context.stepUp);
const sealedContext = (bff: Bff<Product>, who: { id: string }) => bff.layer.withContext(get(who, '/x'), async (context) => JSON.stringify(context));

test('with stepUp a refused change answers 409 Bff.StepUpRequired, and after a verification the proof goes once in the header', async () => {
  capture();
  const q = '?scope=company%3A42';
  const headers: Array<string | null> = [];
  const keep = (answerWith: () => Response) => (request: Request) => (headers.push(request.headers.get('x-tasselli-step-up')), answerWith());
  const { bff, webhooks, fake } = setup(
    {
      [`POST /webhooks/subscriptions${q}`]: [
        keep(() => tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })),
        keep(() => tasselliSuccessResponse({ subscription: sample(), secret: { id: secretId, value: secretValue } }, { status: 201 })),
      ],
    },
    { stepUp: true },
  );
  const input = { url: 'https://hooks.example/in', types: [], allTypes: true };
  const plain = await browser(bff);
  const refused = await answer(await webhooks.create(send(plain, 'POST', '/x', input) as never));
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired']);
  const verified = await browser(bff, proofHeld);
  const response = await webhooks.create(send(verified, 'POST', '/x', input) as never);
  assert.deepEqual([response.status, await response.json()], [201, { subscription: sample(), secret: { id: secretId, value: secretValue } }]);
  assert.deepEqual(headers, [null, 'proof-1']);
  assert.strictEqual(fake.calls.length, 2, 'no elevation exchange, no resend');
  assert.isTrue((await heldProof(bff, verified))?.used, 'the proof is spent');
  // The secret is in that answer only: not in the sealed context, not in a log.
  assert.notInclude(await sealedContext(bff, verified), secretValue);
  assert.notInclude(JSON.stringify(logged), secretValue);
});

test('with stepUp the four changes send a held proof and every other write leaves it held', async () => {
  const q = '?scope=company%3A42';
  const seen: Array<[string, string | null]> = [];
  const keep = (answerWith: () => Response) => (request: Request) => (seen.push([`${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`, request.headers.get('x-tasselli-step-up')]), answerWith());
  const subscriptionAnswer = () => tasselliSuccessResponse(sample());
  const recoveryAnswer = () => tasselliSuccessResponse({ inserted: 1, reset: 0, skipped: 0, hasMore: false });
  const { bff, webhooks } = setup(
    {
      [`PATCH /webhooks/subscriptions/${id}${q}`]: [keep(subscriptionAnswer)],
      [`POST /webhooks/subscriptions/${id}/secrets${q}`]: [keep(() => tasselliSuccessResponse({ secret: { id: secretId, value: secretValue } }, { status: 201 }))],
      [`POST /webhooks/subscriptions/${id}/recover-across-url-change${q}`]: [keep(recoveryAnswer)],
      [`POST /webhooks/subscriptions/${id}/enable${q}`]: [keep(subscriptionAnswer)],
      [`POST /webhooks/subscriptions/${id}/disable${q}`]: [keep(subscriptionAnswer)],
      [`DELETE /webhooks/subscriptions/${id}${q}`]: [keep(() => new Response(null, { status: 204 }))],
      [`DELETE /webhooks/subscriptions/${id}/secrets/${secretId}${q}`]: [keep(() => new Response(null, { status: 204 }))],
      [`POST /webhooks/subscriptions/${id}/test${q}`]: [keep(() => tasselliSuccessResponse({ deliveryId }, { status: 202 }))],
      [`POST /webhooks/subscriptions/${id}/recover${q}`]: [keep(recoveryAnswer)],
      [`POST /webhooks/deliveries/${deliveryId}/redeliver${q}`]: [keep(() => tasselliSuccessResponse({}, { status: 202 }))],
    },
    { stepUp: true },
  );
  const since = { since: '2026-12-18T10:00:00Z' };
  const who = await browser(bff, proofHeld);
  // Every other write first: the proof stays held and unspent.
  assert.strictEqual((await webhooks.enable(send(who, 'POST', '/x', { version: 3 }, { params: { id } }) as never)).status, 200);
  assert.strictEqual((await webhooks.disable(send(who, 'POST', '/x', { version: 3 }, { params: { id } }) as never)).status, 200);
  assert.strictEqual((await webhooks.expireSecret(send(who, 'DELETE', '/x', undefined, { params: { id, secretId } }) as never)).status, 204);
  assert.strictEqual((await webhooks.test(send(who, 'POST', '/x', {}, { params: { id } }) as never)).status, 202);
  assert.strictEqual((await webhooks.recover(send(who, 'POST', '/x', since, { params: { id } }) as never)).status, 200);
  assert.strictEqual((await webhooks.redeliver(send(who, 'POST', '/x', {}, { params: { id: deliveryId } }) as never)).status, 202);
  assert.strictEqual((await webhooks.remove(send(who, 'DELETE', '/x', undefined, { params: { id } }) as never)).status, 204);
  const held = await heldProof(bff, who);
  assert.deepEqual([held?.token, held?.used], ['proof-1', undefined]);
  // Each change spends one proof.
  const again = async () => {
    await bff.layer.withContext(send(who, 'POST', '/x', {}), async (context) => void proofHeld(context));
  };
  assert.strictEqual((await webhooks.update(send(who, 'PATCH', '/x', { url: 'https://hooks.example/in', types: [], allTypes: true, version: 3 }, { params: { id } }) as never)).status, 200);
  await again();
  assert.strictEqual((await webhooks.rotate(send(who, 'POST', '/x', {}, { params: { id } }) as never)).status, 201);
  await again();
  assert.strictEqual((await webhooks.recoverAcrossUrlChange(send(who, 'POST', '/x', since, { params: { id } }) as never)).status, 200);
  assert.isTrue((await heldProof(bff, who))?.used);
  assert.notInclude(await sealedContext(bff, who), secretValue);
  assert.deepEqual(
    seen.map(([route, proof]) => [route.split('?')[0]!.replace(`/webhooks/subscriptions/${id}`, '~').replace(`/webhooks/deliveries/${deliveryId}`, '~d'), proof]),
    [
      ['POST ~/enable', null],
      ['POST ~/disable', null],
      [`DELETE ~/secrets/${secretId}`, null],
      ['POST ~/test', null],
      ['POST ~/recover', null],
      ['POST ~d/redeliver', null],
      ['DELETE ~', null],
      ['PATCH ~', 'proof-1'],
      ['POST ~/secrets', 'proof-1'],
      ['POST ~/recover-across-url-change', 'proof-1'],
    ],
  );
  assert.isTrue(seen.every(([route]) => route.endsWith(q)), 'the scope of the callback on every send');
});

test('with stepUp a change still takes its scope from the callback and checks its input before the proof is touched', async () => {
  const { bff, webhooks, fake } = setup(
    { 'POST /webhooks/subscriptions?scope=team%2F7': [tasselliSuccessResponse({ subscription: sample(), secret: { id: secretId, value: secretValue } }, { status: 201 })] },
    { stepUp: true, scope: (event) => (event.url.searchParams.get('scope') === 'team/7' ? 'team/7' : null) },
  );
  const who = await browser(bff, proofHeld);
  const input = { url: 'https://hooks.example/in', types: [], allTypes: true };
  // A scope the callback does not admit, and a malformed body, answer before any send and leave the proof held.
  assert.strictEqual((await answer(await webhooks.create(send(who, 'POST', '/x?scope=team/8', input) as never))).body.code, 'Bff.RouteRejected');
  assert.strictEqual((await answer(await webhooks.create(send(who, 'POST', '/x?scope=team/7', { ...input, extra: 1 }) as never))).body.code, 'Bff.InvalidInput');
  assert.strictEqual((await answer(await webhooks.rotate(send(who, 'POST', '/x?scope=team/7', {}, { params: { id: 'not-a-guid' } }) as never))).body.code, 'Bff.RouteRejected');
  assert.strictEqual(fake.calls.length, 0);
  assert.deepEqual([(await heldProof(bff, who))?.used], [undefined]);
  assert.strictEqual((await webhooks.create(send(who, 'POST', '/x?scope=team/7', input) as never)).status, 201);
  assert.strictEqual(fake.calls[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
});

test('without stepUp a change goes as a plain write: a held proof is neither sent nor spent, and a refusal passes with its code', async () => {
  const q = '?scope=company%3A42';
  const { bff, webhooks, fake } = setup({
    [`POST /webhooks/subscriptions/${id}/secrets${q}`]: [
      tasselliSuccessResponse({ secret: { id: secretId, value: secretValue } }, { status: 201 }),
      tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 }),
    ],
  });
  const who = await browser(bff, proofHeld);
  assert.strictEqual((await webhooks.rotate(send(who, 'POST', '/x', {}, { params: { id } }) as never)).status, 201);
  assert.isNull(fake.calls[0]!.headers.get('x-tasselli-step-up'));
  const held = await heldProof(bff, who);
  assert.deepEqual([held?.token, held?.used], ['proof-1', undefined]);
  const refused = await answer(await webhooks.rotate(send(who, 'POST', '/x', {}, { params: { id } }) as never));
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [401, 'Authentication.StepUpRequired', 'backend']);
  assert.strictEqual((await heldProof(bff, who))?.token, 'proof-1');
});

test('createWebhooks checks its options and that the BFF accepts its upstream routes', () => {
  const store = memoryContextStore();
  const scope = () => 'a';
  const plain = createBff({ config, store });
  assert.throws(() => createWebhooks(plain, { scope }), TypeError, /webhookRoutes\("\/webhooks"\)/);
  const bff = createBff({ config, store, routes: webhookRoutes('/hooks') });
  assert.throws(() => createWebhooks(bff, { scope }), TypeError, /webhookRoutes/);
  assert.doesNotThrow(() => createWebhooks(bff, { scope, upstream: '/hooks' }));
  assert.throws(() => createWebhooks(bff, { upstream: '/hooks' } as never), TypeError, /scope/);
  assert.throws(() => createWebhooks({} as never, { scope }), TypeError);
  assert.throws(() => createWebhooks(bff, { scope, upstream: '/hooks/' }), TypeError);
  assert.throws(() => createWebhooks(bff, { scope, upstream: '/hooks', stepUp: 'yes' as never }), TypeError, /stepUp/);
  assert.doesNotThrow(() => createWebhooks(bff, { scope, upstream: '/hooks', stepUp: false }));
  const headless = createBff({ config, store, routes: webhookRoutes(), stepUp: { strategy: elevation({ header: null }) } });
  assert.throws(() => createWebhooks(headless, { scope, stepUp: true }), TypeError, /header/);
  assert.doesNotThrow(() => createWebhooks(headless, { scope }));
  assert.throws(() => webhookRoutes('/a/../b'), TypeError);
  // A BFF whose routes predate verify still starts; the transport refuses that one route.
  const withoutVerify = createBff({ config, store, routes: webhookRoutes().filter((route) => !/\/verify/.test(route.path.source)) });
  assert.doesNotThrow(() => createWebhooks(withoutVerify, { scope }));
});
