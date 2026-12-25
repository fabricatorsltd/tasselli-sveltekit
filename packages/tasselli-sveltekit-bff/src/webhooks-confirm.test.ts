import { assert, test } from 'vitest';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliErrorResponse, tasselliSuccessResponse } from './testing.ts';
import { createWebhooks, webhookRoutes, type WebhooksOptions } from './webhooks.ts';

// Tasselli 0.37 action confirmation on the webhook changes (`createWebhooks({ confirm: true })`): the challenge, the
// verification through the table's `actionConfirmation()` entry, the same request sent again with its ticket, and what
// the Kit keeps of it (the outcome, never the answer).

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);

type Product = { scope?: string };
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const id = '6f9619ff-8b86-4011-b42d-00c04fd430c8';
const secretId = '0f9619ff-8b86-4011-b42d-00c04fd430c1';
const secretValue = `whsec_${'A'.padEnd(43, '01234')}=`;
const challengeId = 'c'.repeat(22);
const ticket = `${challengeId}.${'k'.repeat(43)}`;
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const createPath = 'POST /webhooks/subscriptions?scope=company%3A42';
const statePath = 'GET /auth/identity/state';
const verifyPath = 'POST /auth/identity/action-confirmations/verify';
const capable = () => tasselliSuccessResponse(tasselliAuthenticationState({ features: { actionConfirmation: true } }));
const states = (count: number, answer = capable) => Array.from({ length: count }, () => answer());
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

const sample = (overrides: Record<string, unknown> = {}) => ({
  id,
  url: 'https://hooks.example/in',
  types: ['invoice.paid'],
  allTypes: false,
  description: 'Billing',
  state: 'enabled',
  disabledReason: null,
  createdAt: '2026-12-18T10:00:00+00:00',
  urlChangedAt: '2026-12-18T10:00:00+00:00',
  failingSince: null,
  pausedUntil: null,
  secrets: [{ id: secretId, createdAt: '2026-12-18T10:00:00+00:00', expiresAt: null }],
  version: 3,
  ...overrides,
});
const created = () => tasselliSuccessResponse({ subscription: sample(), secret: { id: secretId, value: secretValue } }, { status: 201, headers: { 'cache-control': 'no-store' } });
const challenge = (members: Record<string, unknown> = {}) =>
  tasselliErrorResponse('Authentication.ActionConfirmationRequired', {
    status: 403,
    type: 5,
    error: { challengeId, action: 'webhooks.create', reason: 'required', resource: { kind: 'webhook', displayName: 'company:42' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: in5(), ...members },
  });
const verified = () => tasselliSuccessResponse({ ticket, expiresAt: in5() });
const input = { url: 'https://hooks.example/in', types: ['invoice.paid'], allTypes: false, description: 'Billing' };

interface Sent {
  route: string;
  body: string;
  expected: string | null;
  ticket: string | null;
  key: string | null;
}

function setup(routes: Record<string, Handler[]>, options: Partial<WebhooksOptions<Product>> = {}) {
  const sent: Sent[] = [];
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    if (url.pathname.startsWith('/webhooks/')) {
      sent.push({ route, body: await request.clone().text(), expected: request.headers.get('x-tasselli-action-expected'), ticket: request.headers.get('x-tasselli-action-ticket'), key: request.headers.get('idempotency-key') });
    }
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<Product>({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: webhookRoutes(),
    ceremonies: ceremonyTable({ enable: [], entries: { ...actionConfirmation() } }),
    product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as Product },
  });
  const webhooks = createWebhooks(bff, { scope: (event, context) => event.url.searchParams.get('scope') ?? context.product.scope, confirm: true, ...options });
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`).filter((call) => call !== statePath);
  return { bff, webhooks, sent, calls };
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

async function browser(bff: Bff<Product>) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  const csrf = await bff.layer.withContext(event, async (context) => {
    signedIn(context);
    return bff.layer.csrfToken(event, context);
  });
  return { id: event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!, csrf };
}

type Who = { id: string; csrf: string };

function request(who: Who, method: string, path: string, body: unknown, init: { params?: Record<string, string>; headers?: Record<string, string>; requestId?: string | null; asks?: boolean } = {}) {
  return requestEvent({
    url: `https://app.example/api${path}`,
    method,
    headers: {
      origin: 'https://app.example',
      'x-app-csrf': who.csrf,
      'content-type': 'application/json',
      ...(init.requestId === null ? {} : { 'x-app-request-id': init.requestId ?? newId() }),
      ...(init.asks === false ? {} : { 'x-app-action-expected': '1' }),
      ...init.headers,
    },
    cookies: { '__Host-app-context': who.id },
    body: JSON.stringify(body),
    ...(init.params ? { params: init.params } : {}),
  }) as never;
}

async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text.startsWith('{') ? JSON.parse(text) : text };
}

async function verify(bff: Bff<Product>, who: Who, originalRequestId: string) {
  const response = await bff.operation(actionConfirmationOperations.verify)(
    requestEvent({
      url: `https://app.example/api${actionConfirmationOperations.verify}`,
      method: 'POST',
      headers: { origin: 'https://app.example', 'x-app-csrf': who.csrf, 'content-type': 'application/json', 'x-app-request-id': newId() },
      cookies: { '__Host-app-context': who.id },
      body: JSON.stringify({ originalRequestId }),
    }) as never,
  );
  return answer(response);
}

const sealed = (bff: Bff<Product>, who: Who) => bff.layer.withContext(requestEvent({ cookies: { '__Host-app-context': who.id } }), async (context) => JSON.stringify(context));

test('a confirmed create: the first call asks for the guard, the challenge is held, and the same request goes once more with the ticket', async () => {
  const { bff, webhooks, sent, calls } = setup({ [statePath]: states(8), [createPath]: [challenge(), created()], [verifyPath]: [verified()] });
  const who = await browser(bff);
  const requestId = newId();

  const first = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.deepEqual([first.status, first.body.code], [403, 'Bff.ActionConfirmationRequired']);
  assert.deepEqual(first.body.challenge, {
    originalRequestId: requestId,
    action: 'webhooks.create',
    reason: 'required',
    resource: { kind: 'webhook', displayName: 'company:42' },
    count: 1,
    phrase: null,
    assurance: null,
    methods: [],
    attemptsLeft: 5,
    expiresAt: first.body.challenge.expiresAt,
  });
  assert.notInclude(JSON.stringify(first.body), challengeId);
  assert.equal(sent[0]!.expected, '1');
  assert.isNull(sent[0]!.ticket);
  assert.match(sent[0]!.key!, /^[A-Za-z0-9_-]{16,128}$/);

  const checked = await verify(bff, who, requestId);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.notInclude(JSON.stringify(checked.body), ticket, 'the ticket stays in the Kit');

  const done = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(done.body.secret, { id: secretId, value: secretValue });
  assert.deepEqual(calls(), [createPath, verifyPath, createPath]);
  assert.deepEqual([sent[1]!.ticket, sent[1]!.expected, sent[1]!.key], [ticket, null, sent[0]!.key], 'the ticket and the first key, no guard');
  assert.equal(sent[1]!.body, sent[0]!.body, 'the body as first sent, byte for byte');
  assert.equal(sent[1]!.body, JSON.stringify(input));

  const context = await sealed(bff, who);
  assert.notInclude(context, secretValue, 'the secret is not in the sealed context');
  assert.notInclude(context, 'whsec_');
  assert.notInclude(context, ticket);
  assert.notInclude(context, '"actionChallenges"', 'nothing of the confirmed write is held');
  assert.include(context, '"outcome":"once"', 'the receipt keeps the outcome only');

  // The answer went out once: the same request again is refused here and reaches nothing upstream.
  const again = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
  assert.notInclude(JSON.stringify(again.body), 'whsec_');
  assert.deepEqual(calls(), [createPath, verifyPath, createPath]);
});

test('a confirmed request changed under its request id (body, scope or id) is a conflict and reaches nothing upstream', async () => {
  const other = '7f9619ff-8b86-4011-b42d-00c04fd430c9';
  const patch = `PATCH /webhooks/subscriptions/${id}?scope=company%3A42`;
  const { bff, webhooks, calls } = setup({ [statePath]: states(10), [patch]: [challenge({ action: 'webhooks.update', resource: { kind: 'webhook', displayName: 'hooks.example' } })], [verifyPath]: [verified()] });
  const who = await browser(bff);
  const requestId = newId();
  const body = { ...input, version: 3 };
  const first = await answer(await webhooks.update(request(who, 'PATCH', `/webhooks/subscriptions/${id}`, body, { requestId, params: { id } })));
  assert.equal(first.status, 403);
  assert.equal((await verify(bff, who, requestId)).status, 200);
  const cases: Array<[string, string, unknown, Record<string, string>]> = [
    ['another URL', `/webhooks/subscriptions/${id}`, { ...body, url: 'https://elsewhere.example/in' }, { id }],
    ['another scope the product admits', `/webhooks/subscriptions/${id}?scope=company%3A43`, body, { id }],
    ['another subscription', `/webhooks/subscriptions/${other}`, body, { id: other }],
  ];
  for (const [name, path, changed, params] of cases) {
    const refused = await answer(await webhooks.update(request(who, 'PATCH', path, changed, { requestId, params })));
    assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.RequestConflict'], name);
  }
  assert.deepEqual(calls(), [patch, verifyPath], 'the ticket never went out');
  assert.include(await sealed(bff, who), ticket, 'the verified write is still held for the request as confirmed');
});

test('a resume the host refuses after the ticket drops the ticket: the retry starts a new challenge and never sends it again', async () => {
  const rotate = `POST /webhooks/subscriptions/${id}/secrets?scope=company%3A42`;
  const { bff, webhooks, sent, calls } = setup({
    [statePath]: states(10),
    [rotate]: [challenge({ action: 'webhooks.rotate-secret' }), tasselliErrorResponse('Webhooks.LimitReached', { status: 409 }), challenge({ action: 'webhooks.rotate-secret' })],
    [verifyPath]: [verified()],
  });
  const who = await browser(bff);
  const requestId = newId();
  assert.equal((await answer(await webhooks.rotate(request(who, 'POST', `/webhooks/subscriptions/${id}/secrets`, {}, { requestId, params: { id } })))).status, 403);
  assert.equal((await verify(bff, who, requestId)).status, 200);
  const refused = await answer(await webhooks.rotate(request(who, 'POST', `/webhooks/subscriptions/${id}/secrets`, {}, { requestId, params: { id } })));
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [409, 'Webhooks.LimitReached', 'backend']);
  assert.notInclude(await sealed(bff, who), ticket);
  const retry = await answer(await webhooks.rotate(request(who, 'POST', `/webhooks/subscriptions/${id}/secrets`, {}, { requestId, params: { id } })));
  assert.deepEqual([retry.status, retry.body.code], [403, 'Bff.ActionConfirmationRequired'], 'a fresh challenge');
  assert.deepEqual(calls(), [rotate, verifyPath, rotate, rotate]);
  assert.deepEqual(sent.map((item) => item.ticket), [null, ticket, null], 'the ticket went out once');
});

test('a ticket the host already spent answers Bff.ActionAlreadyCompleted with no secret', async () => {
  const { bff, webhooks } = setup({
    [statePath]: states(8),
    [createPath]: [challenge(), tasselliErrorResponse('Authentication.ActionAlreadyCompleted', { status: 409, type: 4 })],
    [verifyPath]: [verified()],
  });
  const who = await browser(bff);
  const requestId = newId();
  await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId }));
  await verify(bff, who, requestId);
  const done = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.deepEqual([done.status, done.body.code], [409, 'Bff.ActionAlreadyCompleted']);
  assert.notInclude(JSON.stringify(done.body), 'whsec_');
  assert.notInclude(await sealed(bff, who), '"actionChallenges"');
});

test('a create whose answer is lost after the ticket went out is an unknown outcome: it is never sent again and no secret is kept', async () => {
  let lose = false;
  const { bff, webhooks, sent, calls } = setup({
    [statePath]: states(8),
    [createPath]: [
      challenge(),
      () => {
        lose = true;
        throw new TypeError('The connection closed before the answer.');
      },
    ],
    [verifyPath]: [verified()],
  });
  const who = await browser(bff);
  const requestId = newId();
  await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId }));
  await verify(bff, who, requestId);
  const lost = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.isTrue(lose);
  assert.equal(lost.status, 503, JSON.stringify(lost.body));
  const again = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId })));
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.deepEqual(calls(), [createPath, verifyPath, createPath]);
  assert.deepEqual(sent.map((item) => item.ticket), [null, ticket]);
  assert.notInclude(await sealed(bff, who), ticket);
});

test('under confirmation an empty 404 of the host reads as Webhooks.NotFound, and the browser input is checked before any call', async () => {
  const { bff, webhooks, calls } = setup({ [statePath]: states(6), [createPath]: [new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })] });
  const who = await browser(bff);
  const missing = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input)));
  assert.deepEqual([missing.status, missing.body.code, missing.body.source], [404, 'Webhooks.NotFound', 'backend']);
  const invalid = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', { ...input, allTypes: true })));
  assert.deepEqual([invalid.status, invalid.body.code], [400, 'Bff.InvalidInput']);
  const since = await answer(await webhooks.recoverAcrossUrlChange(request(who, 'POST', `/webhooks/subscriptions/${id}/recover-across-url-change`, { since: 'yesterday' }, { params: { id } })));
  assert.deepEqual([since.status, since.body.code], [400, 'Bff.InvalidInput']);
  const unnamed = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { requestId: null })));
  assert.deepEqual([unnamed.status, unnamed.body.code], [400, 'Bff.InvalidRequestId']);
  assert.deepEqual(calls(), [createPath]);
});

test('a first call that asks for the guard is refused when the host says it cannot challenge, and a classic call goes without it', async () => {
  const incapable = () => tasselliSuccessResponse(tasselliAuthenticationState());
  const { bff, webhooks, sent, calls } = setup({ [statePath]: states(6, incapable), [createPath]: [created()] });
  const who = await browser(bff);
  const refused = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input)));
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ActionConfirmationUnavailable']);
  assert.deepEqual(calls(), []);
  const plain = await answer(await webhooks.create(request(who, 'POST', '/webhooks/subscriptions', input, { asks: false })));
  assert.equal(plain.status, 201);
  assert.isNull(sent[0]!.expected);
  assert.notInclude(await sealed(bff, who), secretValue);
});

test('the writes outside the four changes, and every write without confirm, send no guard, ticket or key', async () => {
  const toggle = `POST /webhooks/subscriptions/${id}/disable?scope=company%3A42`;
  const { bff, webhooks, sent } = setup({ [toggle]: [tasselliSuccessResponse(sample({ state: 'disabled', disabledReason: 'person' }))] });
  const who = await browser(bff);
  assert.equal((await webhooks.disable(request(who, 'POST', `/webhooks/subscriptions/${id}/disable`, { version: 3 }, { params: { id }, requestId: null, asks: false }))).status, 200);
  const plain = setup({ [createPath]: [created()] }, { confirm: false });
  const other = await browser(plain.bff);
  assert.equal((await plain.webhooks.create(request(other, 'POST', '/webhooks/subscriptions', input, { requestId: null, asks: false }))).status, 201);
  assert.deepEqual([...sent, ...plain.sent].map((item) => [item.expected, item.ticket, item.key]), [[null, null, null], [null, null, null]]);
  assert.notInclude(await sealed(plain.bff, other), '"receipts"', 'no receipt without confirm');
});

test('createWebhooks checks confirm: a boolean, not with stepUp, with the verification entry and confirmable routes first', () => {
  const store = memoryContextStore();
  const scope = () => 'a';
  const table = ceremonyTable({ enable: [], entries: { ...actionConfirmation() } });
  const bff = createBff({ config, store, routes: webhookRoutes(), ceremonies: table });
  assert.doesNotThrow(() => createWebhooks(bff, { scope, confirm: true }));
  assert.throws(() => createWebhooks(bff, { scope, confirm: 'yes' as never }), TypeError, /confirm/);
  assert.throws(() => createWebhooks(bff, { scope, confirm: true, stepUp: true }), TypeError, /exclude/);
  const unverified = createBff({ config, store, routes: webhookRoutes() });
  assert.throws(() => createWebhooks(unverified, { scope, confirm: true }), TypeError, /actionConfirmation/);
  assert.doesNotThrow(() => createWebhooks(unverified, { scope }));
  const shadowed = createBff({ config, store, routes: [{ method: 'POST', path: /^\/webhooks\/subscriptions$/, query: /^\?scope=.+$/ }, ...webhookRoutes()], ceremonies: table });
  assert.throws(() => createWebhooks(shadowed, { scope, confirm: true }), TypeError, /confirmable/);
  assert.doesNotThrow(() => createWebhooks(shadowed, { scope }));
  assert.deepEqual(webhookRoutes().filter((route) => route.confirmable).map((route) => `${route.method} ${route.path.source}`), [
    'POST ^\\/webhooks\\/subscriptions$',
    'PATCH ^\\/webhooks\\/subscriptions\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    'POST ^\\/webhooks\\/subscriptions\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\/secrets$',
    'POST ^\\/webhooks\\/subscriptions\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\/recover-across-url-change$',
  ]);
});
