// A tenant's outbound webhook subscriptions through the Kit's BFF (createWebhooks), against a Tasselli 0.37 host that maps
// MapTasselliWebhooks over its SQLite database (contract/tasselli-host/Webhooks.cs). The host admits one private endpoint
// while its network switch is on and refuses every send at connect while it is off, so a delivery fails as `unreachable`
// and nothing leaves the machine; its clock moves (the clock control) to run a delivery out of its age. Runs only when
// scripts/contract.mjs built the host with the webhook packages (CONTRACT_WEBHOOKS). The host maps the routes again under
// /webhooks-stepped with a step-up on their Changes group, which the BFF serves with `stepUp: true`, and with action
// confirmation (CONTRACT_ACCESS) a third time under /webhooks-confirmed with RFC 0001 confirmation on each change route,
// which the BFF serves with `confirm: true`.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createWebhooks, webhookRoutes } from '@tasselli/sveltekit-bff/webhooks';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

const serves = process.env.CONTRACT_WEBHOOKS === '1';
const confirms = serves && process.env.CONTRACT_ACCESS === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = serves ? setting('CONTRACT_BACKEND') : '';
const publicOrigin = serves ? setting('CONTRACT_PUBLIC_ORIGIN') : '';
const bffSecret = serves ? setting('CONTRACT_BFF_SECRET') : '';
const login = serves ? setting('CONTRACT_LOGIN') : '';
const password = serves ? setting('CONTRACT_PASSWORD') : '';
const scope = 'contract:hooks';
const otherScope = 'contract/hooks-other';
const paid = 'contract.invoice.paid';
const voided = 'contract.invoice.voided';
const url = 'https://10.0.0.5/hooks/billing';
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const secretShape = /^whsec_[A-Za-z0-9+/]{43}=$/;

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `hooks-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

const exchanges: string[] = [];
// The last upstream write that carried an action ticket, to send it again past the Kit.
let ticketed: { url: string; init: RequestInit } | undefined;
// The Cache-Control of every upstream answer that carried a secret.
const secretCaches: Array<string | null> = [];

const bff = createBff<null>({
  config,
  store: memoryContextStore(),
  send: () => ({
    origin: backend,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      const target = new URL(input instanceof Request ? input.url : input);
      const code = response.status >= 400 ? (/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? '') : '';
      const headers = new Headers(init?.headers);
      const proof = headers.has('x-tasselli-step-up') ? ' (proof)' : '';
      const action = headers.has('x-tasselli-action-ticket') ? ' (ticket)' : headers.get('x-tasselli-action-expected') === '1' ? ' (expected)' : '';
      if (action === ' (ticket)') ticketed = { url: target.toString(), init: { ...init, headers: new Headers(headers) } };
      exchanges.push(`${init?.method ?? 'GET'} ${target.pathname}${target.search} ${response.status} ${code}`.trim() + proof + action);
      if (response.status === 201 && /\/(subscriptions|secrets)$/.test(target.pathname)) secretCaches.push(response.headers.get('cache-control'));
      return response;
    },
  }),
  routes: [...webhookRoutes(), ...webhookRoutes('/webhooks-stepped'), ...webhookRoutes('/webhooks-confirmed')],
  ceremonies: ceremonyTable({ enable: ['/login/password', '/reauthentication/password'], entries: { ...actionConfirmation() } }),
});
// The browser's `scope` query value is used when the product admits it, else the product's own scope.
const admitted = new Set([scope, otherScope, 'contract:closed', 'tasselli:account']);
const productScope = (event: { url: URL }) => {
  const asked = event.url.searchParams.get('scope');
  return asked === null ? scope : admitted.has(asked) ? asked : null;
};
const webhooks = createWebhooks(bff, { scope: productScope });
// The same routes where the host steps up the Changes group.
const stepped = createWebhooks(bff, { upstream: '/webhooks-stepped', scope: productScope, stepUp: true });
// The routes where the host confirms each change, and the plain routes told to confirm (the host declared nothing there).
const confirmed = createWebhooks(bff, { upstream: '/webhooks-confirmed', scope: productScope, confirm: true });
const unconfirmed = createWebhooks(bff, { scope: productScope, confirm: true });
type Handler = keyof typeof webhooks;

let id: string | undefined;
let csrf: string | undefined;

async function send(handler: (event: any) => Response | Promise<Response>, init: { path?: string; method?: string; headers?: Record<string, string>; body?: string; params?: Record<string, string> } = {}) {
  const event = requestEvent({ url: `${publicOrigin}/api${init.path ?? '/state'}`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {}, ...(init.params ? { params: init.params } : {}) });
  const response = await handler(event);
  const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
  if (write?.value) id = write.value;
  return response;
}

async function signIn() {
  csrf = (await (await send(bff.getState)).json()).csrf;
  const response = await send(bff.operation('/login/password'), {
    method: 'POST',
    path: '/login/password',
    headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
    body: JSON.stringify({ login, password }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  csrf = body.state.csrf;
}

async function read(handler: Handler, path: string, params: Record<string, string> = {}) {
  const response = await send(webhooks[handler], { path, params });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

async function write(handler: Handler, method: string, path: string, body: unknown, params: Record<string, string> = {}, token: string | null | undefined = undefined, on = webhooks) {
  // The host checks an address when it is written, so the endpoint is admitted for that write only.
  const checks = handler === 'create' || handler === 'update';
  if (checks) await network(true);
  try {
    return await writeOnce(handler, method, path, body, params, token, on);
  } finally {
    if (checks) await network(false);
  }
}

async function writeOnce(handler: Handler, method: string, path: string, body: unknown, params: Record<string, string>, token: string | null | undefined, on = webhooks) {
  const csrfToken = token === undefined ? csrf : token;
  const response = await send(on[handler], {
    path,
    method,
    headers: { origin: publicOrigin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(csrfToken ? { 'x-app-csrf': csrfToken } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    params,
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const control = (path: string) => fetch(`${backend}/contract/test/${path}`, { method: 'POST' });
async function network(admit: boolean) {
  assert.equal((await control(`webhooks/network?admit=${admit}`)).status, 204);
}
async function publish(type: string, key: string, inScope = scope) {
  const response = await control(`webhooks/publish?scope=${encodeURIComponent(inScope)}&type=${type}&key=${key}`);
  assert.equal(response.status, 200);
  return ((await response.json()) as { messageId: string }).messageId;
}
async function advance(seconds: number) {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds: seconds }) });
  assert.equal(response.status, 200);
  // The session may have outlived its lifetime on the host's moved clock: sign in again.
  if ((await read('list', '/webhooks/subscriptions')).status === 401) await signIn();
}

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`gave up waiting for ${what}`);
}

const subscriptionPath = (subscription: string) => `/webhooks/subscriptions/${subscription}`;
const input = (extra: Record<string, unknown> = {}) => ({ url, types: [paid], allTypes: false, description: 'Billing', ...extra });
const deliveries = async (subscription: string, query = '') => (await read('deliveries', `${subscriptionPath(subscription)}/deliveries${query}`, { id: subscription })).body;
const found = async (subscription: string) => (await read('list', '/webhooks/subscriptions')).body.subscriptions.find((item: { id: string }) => item.id === subscription);

// The cases share one subscription and the host's clock, in order.
let main: { id: string; version: number } | undefined;
let firstSecret: { id: string; value: string } | undefined;

test.runIf(serves)('the type catalog lists the declared types with their description and example, and no reserved type', async () => {
  await signIn();
  const types = await read('types', '/webhooks/types');
  assert.equal(types.status, 200, JSON.stringify(types.body));
  assert.equal(types.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(types.body.types, [
    { key: paid, description: 'An invoice was paid.', example: { invoiceId: 'inv_1', amount: 120 }, deprecated: false, replacedBy: null },
    { key: voided, description: 'An invoice was voided.', example: null, deprecated: false, replacedBy: null },
  ]);
});

test.runIf(serves)('a create answers the subscription and its secret once, with no-store at the host and at the BFF; a list never holds the secret', async () => {
  const created = await write('create', 'POST', '/webhooks/subscriptions', input());
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(secretCaches, ['no-store'], 'the host answered the secret with no-store');
  const { subscription, secret } = created.body;
  assert.deepEqual(Object.keys(created.body).sort(), ['secret', 'subscription']);
  assert.deepEqual(Object.keys(secret).sort(), ['id', 'value']);
  assert.match(secret.value, secretShape);
  assert.match(secret.id, guid);
  assert.deepEqual(
    [subscription.url, subscription.types, subscription.allTypes, subscription.description, subscription.state, subscription.disabledReason, subscription.failingSince, subscription.pausedUntil],
    [url, [paid], false, 'Billing', 'enabled', null, null, null],
  );
  assert.deepEqual(subscription.secrets.map((item: { id: string; expiresAt: string | null }) => [item.id, item.expiresAt]), [[secret.id, null]]);
  assert.equal(subscription.version, 1);
  main = { id: subscription.id, version: subscription.version };
  firstSecret = secret;

  const list = await read('list', '/webhooks/subscriptions');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.subscriptions.map((item: { id: string }) => item.id), [main.id]);
  assert.deepEqual(Object.keys(list.body.subscriptions[0]).sort(), ['allTypes', 'createdAt', 'description', 'disabledReason', 'failingSince', 'id', 'pausedUntil', 'secrets', 'state', 'types', 'url', 'urlChangedAt', 'version']);
  const one = await read('get', subscriptionPath(main.id), { id: main.id });
  assert.equal(one.status, 200);
  assert.notInclude(JSON.stringify([list.body, one.body]), 'whsec_');
  assert.notInclude(JSON.stringify([list.body, one.body]), secret.value);
});

test.runIf(serves)('the host refuses an unacceptable URL, an unknown type and an unknown type with its own codes', async () => {
  const cases: Array<[string, Record<string, unknown>, number, string]> = [
    ['an http URL', input({ url: 'http://10.0.0.5/hooks' }), 400, 'Webhooks.InvalidUrl'],
    ['an endpoint the host does not admit', input({ url: 'https://10.0.0.6/hooks' }), 400, 'Webhooks.InvalidUrl'],
    ['a public name that does not resolve', input({ url: 'https://hooks.contract.invalid/in' }), 400, 'Webhooks.InvalidUrl'],
    ['an unknown type', input({ types: ['contract.invoice.unknown'] }), 400, 'Webhooks.UnknownType'],
  ];
  for (const [name, body, status, code] of cases) {
    const refused = await write('create', 'POST', '/webhooks/subscriptions', body);
    assert.deepEqual([refused.status, refused.body.code, refused.body.source], [status, code, 'backend'], name);
  }
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, 1, 'nothing was created');
  const refused = await write('create', 'POST', '/webhooks/subscriptions', input({ allTypes: true }));
  assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput'], 'types and all types never reach the host');
});

test.runIf(serves)('an edit takes the version it read: a stale one is a conflict, and only a URL change moves the URL change time', async () => {
  const before = await found(main!.id);
  const retyped = await write('update', 'PATCH', subscriptionPath(main!.id), input({ types: [paid, voided], description: null, version: before.version }), { id: main!.id });
  assert.equal(retyped.status, 200, JSON.stringify(retyped.body));
  assert.deepEqual([retyped.body.types, retyped.body.description, retyped.body.version], [[paid, voided], null, before.version + 1]);
  assert.equal(retyped.body.urlChangedAt, before.urlChangedAt, 'a types-only edit leaves the URL change time alone');
  const stale = await write('update', 'PATCH', subscriptionPath(main!.id), input({ version: before.version }), { id: main!.id });
  assert.deepEqual([stale.status, stale.body.code, stale.body.source], [409, 'Webhooks.Conflict', 'backend']);
  const all = await write('update', 'PATCH', subscriptionPath(main!.id), input({ types: [], allTypes: true, version: retyped.body.version }), { id: main!.id });
  assert.deepEqual([all.status, all.body.allTypes, all.body.types], [200, true, []]);
  const moved = await write('update', 'PATCH', subscriptionPath(main!.id), input({ types: [], allTypes: true, url: 'https://10.0.0.5/hooks/v2', version: all.body.version }), { id: main!.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.url, 'https://10.0.0.5/hooks/v2');
  assert.isAbove(Date.parse(moved.body.urlChangedAt), Date.parse(before.urlChangedAt));
  const back = await write('update', 'PATCH', subscriptionPath(main!.id), input({ types: [paid, voided], version: moved.body.version }), { id: main!.id });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  main = { id: main!.id, version: back.body.version };
});

test.runIf(serves)('disable and enable take the version and record who disabled it', async () => {
  const disabled = await write('disable', 'POST', `${subscriptionPath(main!.id)}/disable`, { version: main!.version }, { id: main!.id });
  assert.deepEqual([disabled.status, disabled.body.state, disabled.body.disabledReason], [200, 'disabled', 'person']);
  const stale = await write('enable', 'POST', `${subscriptionPath(main!.id)}/enable`, { version: main!.version }, { id: main!.id });
  assert.deepEqual([stale.status, stale.body.code], [409, 'Webhooks.Conflict']);
  const recovery = await write('recover', 'POST', `${subscriptionPath(main!.id)}/recover`, { since: new Date(Date.now() - 3_600_000).toISOString() }, { id: main!.id });
  assert.deepEqual([recovery.status, recovery.body.code], [409, 'Webhooks.Conflict'], 'a disabled subscription is not recovered');
  const enabled = await write('enable', 'POST', `${subscriptionPath(main!.id)}/enable`, { version: disabled.body.version }, { id: main!.id });
  assert.deepEqual([enabled.status, enabled.body.state, enabled.body.disabledReason], [200, 'enabled', null]);
  main = { id: main!.id, version: enabled.body.version };
});

test.runIf(serves)('a rotation adds a secret once and ends the older ones; the last secret cannot be expired', async () => {
  const rotated = await write('rotate', 'POST', `${subscriptionPath(main!.id)}/secrets`, {}, { id: main!.id });
  assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
  assert.equal(rotated.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(secretCaches, ['no-store', 'no-store']);
  assert.match(rotated.body.secret.value, secretShape);
  assert.notEqual(rotated.body.secret.value, firstSecret!.value);
  const subscription = await found(main!.id);
  assert.deepEqual(
    subscription.secrets.map((item: { id: string; expiresAt: string | null }) => [item.id, item.expiresAt === null]),
    [[firstSecret!.id, false], [rotated.body.secret.id, true]],
  );
  assert.notInclude(JSON.stringify(subscription), rotated.body.secret.value);
  const expired = await write('expireSecret', 'DELETE', `${subscriptionPath(main!.id)}/secrets/${firstSecret!.id}`, undefined, { id: main!.id, secretId: firstSecret!.id });
  assert.equal(expired.status, 204);
  const last = await write('expireSecret', 'DELETE', `${subscriptionPath(main!.id)}/secrets/${rotated.body.secret.id}`, undefined, { id: main!.id, secretId: rotated.body.secret.id });
  assert.deepEqual([last.status, last.body.code], [409, 'Webhooks.LastSecret']);
  assert.deepEqual((await found(main!.id)).secrets.map((item: { id: string }) => item.id), [rotated.body.secret.id]);
});

test.runIf(serves)('a ping fails at a refused address: the log reads it as one unreachable attempt, with no duration', async () => {
  const started = await write('test', 'POST', `${subscriptionPath(main!.id)}/test`, {}, { id: main!.id });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(Object.keys(started.body), ['deliveryId']);
  const finished = await until(async () => {
    const page = await deliveries(main!.id, '?state=failed');
    return page.items.find((item: { id: string }) => item.id === started.body.deliveryId);
  }, 'the ping to end');
  assert.deepEqual([finished.type, finished.endReason, finished.attempts, finished.lastClass, finished.lastStatusCode], ['tasselli.webhook.ping', 'attempted', 1, 'unreachable', null]);
  const detail = await read('delivery', `/webhooks/deliveries/${finished.id}`, { id: finished.id });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.delivery.id, finished.id);
  assert.deepEqual(detail.body.attempts.map((attempt: { number: number; class: string; statusCode: number | null; durationMilliseconds: number | null; excerpt: string | null }) => [attempt.number, attempt.class, attempt.statusCode, attempt.durationMilliseconds, attempt.excerpt]), [[1, 'unreachable', null, null, null]]);
  const again = await write('redeliver', 'POST', `/webhooks/deliveries/${finished.id}/redeliver`, {}, { id: finished.id });
  assert.deepEqual([again.status, again.body.code], [409, 'Webhooks.NotRedeliverable'], 'a ping is never sent again');
});

test.runIf(serves)('events that cannot be delivered run out of their age; one is redelivered, and a recovery resets the other', async () => {
  await publish(paid, 'invoice-1-paid');
  await publish(voided, 'invoice-1-voided');
  await publish(paid, 'invoice-2-paid', otherScope);
  const waiting = await until(async () => {
    const page = await deliveries(main!.id);
    const events = page.items.filter((item: { type: string }) => item.type !== 'tasselli.webhook.ping');
    // The host counts an attempt when it starts and writes its class when it ends.
    return events.length === 2 && events.every((item: { lastClass: string | null }) => item.lastClass !== null) ? events : undefined;
  }, 'both deliveries to be attempted');
  assert.deepEqual(waiting.map((item: { type: string }) => item.type).sort(), [paid, voided]);
  assert.ok(waiting.every((item: { state: string; lastClass: string }) => ['pending', 'leased'].includes(item.state) && item.lastClass === 'unreachable'));

  // Past the maximum age (one hour), the pending deliveries end Expired.
  await advance(2 * 3600);
  const expired = await until(async () => {
    const page = await deliveries(main!.id, '?state=failed');
    const events = page.items.filter((item: { endReason: string }) => item.endReason === 'expired');
    return events.length === 2 ? events : undefined;
  }, 'both deliveries to expire');
  const filtered = await deliveries(main!.id, `?state=failed&type=${paid}`);
  assert.deepEqual(filtered.items.map((item: { type: string }) => item.type), [paid]);
  assert.equal((await deliveries(main!.id, '?limit=1')).items.length, 1);
  const paged = await deliveries(main!.id, '?limit=1');
  assert.match(paged.nextAfter, /^\d+:[0-9a-f]{32}$/);
  const next = await deliveries(main!.id, `?limit=100&after=${encodeURIComponent(paged.nextAfter)}`);
  assert.ok(next.items.every((item: { id: string }) => item.id !== paged.items[0].id));

  const target = expired.find((item: { type: string }) => item.type === paid);
  const redelivered = await write('redeliver', 'POST', `/webhooks/deliveries/${target.id}/redeliver`, {}, { id: target.id });
  assert.deepEqual([redelivered.status, redelivered.body], [202, {}]);
  const refused = await write('redeliver', 'POST', `/webhooks/deliveries/${target.id}/redeliver`, {}, { id: target.id });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Webhooks.NotRedeliverable'], 'a pending delivery is not sent again');

  const since = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const recovered = await write('recover', 'POST', `${subscriptionPath(main!.id)}/recover`, { since }, { id: main!.id });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.deepEqual(recovered.body, { inserted: 0, reset: 1, skipped: 1, hasMore: false });
});

test.runIf(serves)('a URL change ends the waiting deliveries; plain recovery never reaches them and the recovery across the change does', async () => {
  const waiting = await until(async () => {
    const page = await deliveries(main!.id);
    return page.items.filter((item: { type: string; state: string }) => item.type !== 'tasselli.webhook.ping' && ['pending', 'leased'].includes(item.state)).length === 2 ? true : undefined;
  }, 'both deliveries to wait again');
  assert.ok(waiting);
  const moved = await write('update', 'PATCH', subscriptionPath(main!.id), input({ url: 'https://10.0.0.5/hooks/v3', types: [paid, voided], version: (await found(main!.id)).version }), { id: main!.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const ended = await until(async () => {
    const page = await deliveries(main!.id, '?state=failed');
    const events = page.items.filter((item: { endReason: string }) => item.endReason === 'urlChanged');
    return events.length === 2 ? events : undefined;
  }, 'the deliveries to end');
  assert.equal(ended.length, 2);
  const since = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const plain = await write('recover', 'POST', `${subscriptionPath(main!.id)}/recover`, { since }, { id: main!.id });
  assert.deepEqual(plain.body, { inserted: 0, reset: 0, skipped: 0, hasMore: false });
  const across = await write('recoverAcrossUrlChange', 'POST', `${subscriptionPath(main!.id)}/recover-across-url-change`, { since }, { id: main!.id });
  assert.equal(across.status, 200, JSON.stringify(across.body));
  assert.deepEqual([across.body.inserted, across.body.reset, across.body.hasMore], [0, 2, false]);
  const refused = await write('recoverAcrossUrlChange', 'POST', `${subscriptionPath(main!.id)}/recover-across-url-change`, { since: 'yesterday' }, { id: main!.id });
  assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput']);
});

test.runIf(serves)('scopes are separate: another scope sees none of it, an id of another scope is not found, and a scope the product refuses reaches no host route', async () => {
  const other = await write('create', 'POST', `/webhooks/subscriptions?scope=${encodeURIComponent(otherScope)}`, input());
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const otherId = other.body.subscription.id;
  const listed = await read('list', `/webhooks/subscriptions?scope=${encodeURIComponent(otherScope)}`);
  assert.deepEqual(listed.body.subscriptions.map((item: { id: string }) => item.id), [otherId]);
  assert.ok(!(await read('list', '/webhooks/subscriptions')).body.subscriptions.some((item: { id: string }) => item.id === otherId));
  const crossed = await read('get', subscriptionPath(otherId), { id: otherId });
  assert.deepEqual([crossed.status, crossed.body.code, crossed.body.source], [404, 'Webhooks.NotFound', 'backend']);
  const unknown = await read('get', subscriptionPath('00000000-0000-4000-8000-000000000000'), { id: '00000000-0000-4000-8000-000000000000' });
  assert.deepEqual({ ...unknown.body, traceId: null }, { ...crossed.body, traceId: null }, 'an unknown id answers the same body');
  const closed = await read('list', '/webhooks/subscriptions?scope=contract:closed');
  assert.deepEqual([closed.status, closed.body.code, closed.body.source], [404, 'Webhooks.NotFound', 'backend'], 'a scope the host refuses');
  const before = exchanges.length;
  for (const asked of ['tasselli:account', 'contract:unlisted']) {
    const refused = await read('list', `/webhooks/subscriptions?scope=${encodeURIComponent(asked)}`);
    assert.deepEqual([refused.status, refused.body.code], [404, 'Bff.RouteRejected'], asked);
  }
  assert.equal(exchanges.length, before, 'a refused scope reaches no host route');
  assert.equal((await write('remove', 'DELETE', `${subscriptionPath(otherId)}?scope=${encodeURIComponent(otherScope)}`, undefined, { id: otherId })).status, 204);
});

// A step-up through the BFF's ceremonies: the BFF holds the proof, the browser only learns that it worked.
async function verify() {
  const response = await send(bff.operation('/reauthentication/password'), {
    method: 'POST',
    path: '/reauthentication/password',
    headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200, await response.clone().text());
}
const openContext = () => bff.layer.withContext(requestEvent({ url: `${publicOrigin}/api/state`, cookies: { [contextCookie]: id! } }), async (context) => context);

test.runIf(serves)('a host that steps up its changes: each change needs a proof, sent once in the header, and the other writes need none', async () => {
  const on = stepped;
  const at = (path: string) => path.replace('/webhooks/', '/webhooks-stepped/');
  const before = (await read('list', '/webhooks/subscriptions')).body.subscriptions.length;
  // Without a proof the host refuses the create before anything is written, and the BFF asks for a step-up.
  let mark = exchanges.length;
  const refused = await write('create', 'POST', '/webhooks/subscriptions', input({ description: 'Stepped' }), {}, undefined, on);
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], JSON.stringify(refused.body));
  assert.deepEqual(exchanges.slice(mark), ['POST /webhooks-stepped/subscriptions?scope=contract%3Ahooks 401 Authentication.ReauthenticationRequired']);
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, before, 'nothing was created');

  // After a verification the same create goes with the proof, once, and answers the secret once.
  await verify();
  mark = exchanges.length;
  const created = await write('create', 'POST', '/webhooks/subscriptions', input({ description: 'Stepped' }), {}, undefined, on);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.secret.value, secretShape);
  assert.deepEqual(exchanges.slice(mark), ['POST /webhooks-stepped/subscriptions?scope=contract%3Ahooks 201 (proof)']);
  const subscription: string = created.body.subscription.id;
  let version: number = created.body.subscription.version;
  const context = await openContext();
  assert.isTrue(context.stepUp?.used, 'the proof is spent');
  assert.notInclude(JSON.stringify(context), created.body.secret.value, 'the secret is not in the sealed context');
  assert.notInclude(JSON.stringify(context), 'whsec_');

  // The proof served one change: a rotation needs another. A write outside Changes needs none.
  const spent = await write('rotate', 'POST', at(`${subscriptionPath(subscription)}/secrets`), {}, { id: subscription }, undefined, on);
  assert.deepEqual([spent.status, spent.body.code], [409, 'Bff.StepUpRequired']);
  mark = exchanges.length;
  const disabled = await write('disable', 'POST', at(`${subscriptionPath(subscription)}/disable`), { version }, { id: subscription }, undefined, on);
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  version = disabled.body.version;
  const enabled = await write('enable', 'POST', at(`${subscriptionPath(subscription)}/enable`), { version }, { id: subscription }, undefined, on);
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  version = enabled.body.version;
  assert.ok(exchanges.slice(mark).every((line) => !line.endsWith('(proof)')), exchanges.slice(mark).join('\n'));

  await verify();
  const rotated = await write('rotate', 'POST', at(`${subscriptionPath(subscription)}/secrets`), {}, { id: subscription }, undefined, on);
  assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
  assert.match(rotated.body.secret.value, secretShape);
  assert.notInclude(JSON.stringify(await openContext()), rotated.body.secret.value);
  assert.ok(secretCaches.length >= 4 && secretCaches.every((value) => value === 'no-store'), JSON.stringify(secretCaches));

  const unproved = await write('update', 'PATCH', at(subscriptionPath(subscription)), { ...input({ description: 'Stepped' }), version }, { id: subscription }, undefined, on);
  assert.deepEqual([unproved.status, unproved.body.code], [409, 'Bff.StepUpRequired'], 'an edit is a change too');
  await verify();
  const updated = await write('update', 'PATCH', at(subscriptionPath(subscription)), { ...input({ description: 'Stepped' }), url: 'https://10.0.0.5/hooks/stepped', version }, { id: subscription }, undefined, on);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.url, 'https://10.0.0.5/hooks/stepped');

  const across = await write('recoverAcrossUrlChange', 'POST', at(`${subscriptionPath(subscription)}/recover-across-url-change`), { since: new Date(Date.now() - 3_600_000).toISOString() }, { id: subscription }, undefined, on);
  assert.deepEqual([across.status, across.body.code], [409, 'Bff.StepUpRequired']);
  await verify();
  const recovered = await write('recoverAcrossUrlChange', 'POST', at(`${subscriptionPath(subscription)}/recover-across-url-change`), { since: new Date(Date.now() - 3_600_000).toISOString() }, { id: subscription }, undefined, on);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));

  // A scope the product refuses never reaches the host, with or without a held proof.
  await verify();
  mark = exchanges.length;
  const foreign = await write('create', 'POST', '/webhooks/subscriptions?scope=contract:unlisted', input(), {}, undefined, on);
  assert.deepEqual([foreign.status, foreign.body.code], [404, 'Bff.RouteRejected']);
  assert.deepEqual(exchanges.slice(mark).filter((line) => line.includes('/webhooks')), []);
  assert.equal((await openContext()).stepUp?.used, undefined, 'the proof is left unspent');

  assert.equal((await write('remove', 'DELETE', at(subscriptionPath(subscription)), undefined, { id: subscription }, undefined, on)).status, 204);
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, before);
});

// A confirmed change as the browser sends it: its request id, and the guard asked for on the first send.
async function confirmedWrite(on: typeof webhooks, handler: Handler, method: string, path: string, body: unknown, params: Record<string, string>, request: string, asks = true) {
  const checks = handler === 'create' || handler === 'update';
  if (checks) await network(true);
  try {
    const response = await send(on[handler], {
      path,
      method,
      headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': request, ...(asks ? { 'x-app-action-expected': '1' } : {}) },
      body: JSON.stringify(body),
      params,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  } finally {
    if (checks) await network(false);
  }
}
// The verification through the table's entry; the held proof of a fresh reauthentication meets the challenge's assurance.
async function confirm(originalRequestId: string) {
  await verify();
  const response = await send(bff.operation(actionConfirmationOperations.verify), {
    method: 'POST',
    path: actionConfirmationOperations.verify,
    headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
    body: JSON.stringify({ originalRequestId }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.notMatch(text, /[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/, 'no ticket reaches the browser');
}

test.runIf(confirms)('a host that confirms its changes: challenge, verification, the same request sent once with the ticket, the secret once and no replay', async () => {
  const on = confirmed;
  const at = (path: string) => path.replace('/webhooks/', '/webhooks-confirmed/');
  const before = (await read('list', '/webhooks/subscriptions')).body.subscriptions.length;
  const body = input({ description: 'Confirmed' });

  // The first send asks for the guard and is challenged before anything is written.
  const create = requestId();
  let mark = exchanges.length;
  const challenged = await confirmedWrite(on, 'create', 'POST', '/webhooks/subscriptions', body, {}, create);
  assert.deepEqual([challenged.status, challenged.body.code], [403, 'Bff.ActionConfirmationRequired'], JSON.stringify(challenged.body));
  const challenge = challenged.body.challenge;
  assert.deepEqual([challenge.originalRequestId, challenge.action, challenge.reason, challenge.resource, challenge.count], [create, 'webhooks.create', 'required', { kind: 'webhook', displayName: scope }, 1]);
  assert.isNotNull(challenge.assurance, 'the challenge carries the assurance the verification must meet');
  assert.deepEqual(exchanges.slice(mark).filter((line) => line.includes('/webhooks')), ['POST /webhooks-confirmed/subscriptions?scope=contract%3Ahooks 403 Authentication.ActionConfirmationRequired (expected)']);
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, before, 'nothing was created');

  await confirm(create);
  // A changed body under the confirmed request id is refused here; the ticket stays for the request as confirmed.
  mark = exchanges.length;
  const changed = await confirmedWrite(on, 'create', 'POST', '/webhooks/subscriptions', { ...body, url: 'https://10.0.0.5/hooks/elsewhere' }, {}, create);
  assert.deepEqual([changed.status, changed.body.code], [409, 'Bff.RequestConflict']);
  const rescoped = await confirmedWrite(on, 'create', 'POST', `/webhooks/subscriptions?scope=${encodeURIComponent(otherScope)}`, body, {}, create);
  assert.deepEqual([rescoped.status, rescoped.body.code], [409, 'Bff.RequestConflict']);
  assert.deepEqual(exchanges.slice(mark).filter((line) => line.includes('/webhooks')), []);

  const created = await confirmedWrite(on, 'create', 'POST', '/webhooks/subscriptions', body, {}, create);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.headers.get('cache-control'), 'private, no-store');
  assert.match(created.body.secret.value, secretShape);
  assert.deepEqual(exchanges.slice(mark).filter((line) => line.includes('/webhooks')), ['POST /webhooks-confirmed/subscriptions?scope=contract%3Ahooks 201 (ticket)']);
  const subscription: string = created.body.subscription.id;
  let context = JSON.stringify(await openContext());
  assert.notInclude(context, created.body.secret.value, 'the secret is not in the sealed context');
  assert.notInclude(context, 'whsec_');
  assert.notInclude(context, new Headers(ticketed!.init.headers).get('x-tasselli-action-ticket')!, 'the spent ticket is gone');

  // The answer went out once: the Kit refuses the same request, and the host refuses its spent ticket with no secret.
  mark = exchanges.length;
  const again = await confirmedWrite(on, 'create', 'POST', '/webhooks/subscriptions', body, {}, create);
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
  assert.deepEqual(exchanges.slice(mark).filter((line) => line.includes('/webhooks')), []);
  const replayed = await fetch(ticketed!.url, ticketed!.init);
  const replayText = await replayed.text();
  assert.equal(replayed.status, 409);
  assert.include(replayText, 'Authentication.ActionAlreadyCompleted');
  assert.notInclude(replayText, 'whsec_');
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, before + 1, 'created once');

  // A rotation names the subscription by the host of its URL, and shows the new secret once.
  const rotate = requestId();
  const rotation = await confirmedWrite(on, 'rotate', 'POST', at(`${subscriptionPath(subscription)}/secrets`), {}, { id: subscription }, rotate);
  assert.deepEqual([rotation.status, rotation.body.challenge?.action, rotation.body.challenge?.resource], [403, 'webhooks.rotate-secret', { kind: 'webhook', displayName: '10.0.0.5' }]);
  await confirm(rotate);
  const rotated = await confirmedWrite(on, 'rotate', 'POST', at(`${subscriptionPath(subscription)}/secrets`), {}, { id: subscription }, rotate);
  assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
  assert.match(rotated.body.secret.value, secretShape);
  context = JSON.stringify(await openContext());
  assert.notInclude(context, rotated.body.secret.value);
  assert.notInclude(context, 'whsec_');

  // An edit the route refuses after the ticket was spent (a stale version): the Kit drops the ticket, and the same request
  // again starts a new challenge without it.
  const stale = requestId();
  const version = (await found(subscription)).version;
  const edit = { ...body, version: version - 1 };
  assert.equal((await confirmedWrite(on, 'update', 'PATCH', at(subscriptionPath(subscription)), edit, { id: subscription }, stale)).status, 403);
  await confirm(stale);
  const conflict = await confirmedWrite(on, 'update', 'PATCH', at(subscriptionPath(subscription)), edit, { id: subscription }, stale);
  assert.deepEqual([conflict.status, conflict.body.code], [409, 'Webhooks.Conflict']);
  mark = exchanges.length;
  const restarted = await confirmedWrite(on, 'update', 'PATCH', at(subscriptionPath(subscription)), edit, { id: subscription }, stale);
  assert.deepEqual([restarted.status, restarted.body.code, restarted.body.challenge?.action], [403, 'Bff.ActionConfirmationRequired', 'webhooks.update']);
  assert.ok(exchanges.slice(mark).every((line) => !line.endsWith('(ticket)')), exchanges.slice(mark).join('\n'));

  // An edit and a recovery across the URL change, each confirmed.
  const update = requestId();
  const moved = { ...body, url: 'https://10.0.0.5/hooks/confirmed', version };
  assert.equal((await confirmedWrite(on, 'update', 'PATCH', at(subscriptionPath(subscription)), moved, { id: subscription }, update)).status, 403);
  await confirm(update);
  const updated = await confirmedWrite(on, 'update', 'PATCH', at(subscriptionPath(subscription)), moved, { id: subscription }, update);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.url, 'https://10.0.0.5/hooks/confirmed');
  const recover = requestId();
  const since = { since: new Date(Date.now() - 3_600_000).toISOString() };
  const recovery = await confirmedWrite(on, 'recoverAcrossUrlChange', 'POST', at(`${subscriptionPath(subscription)}/recover-across-url-change`), since, { id: subscription }, recover);
  assert.deepEqual([recovery.status, recovery.body.challenge?.action], [403, 'webhooks.recover-across-url-change']);
  await confirm(recover);
  const recovered = await confirmedWrite(on, 'recoverAcrossUrlChange', 'POST', at(`${subscriptionPath(subscription)}/recover-across-url-change`), since, { id: subscription }, recover);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));

  // A scope the host does not let the person manage: the confirmation filter's empty 404, read as Webhooks.NotFound.
  const closed = await confirmedWrite(on, 'create', 'POST', '/webhooks/subscriptions?scope=contract:closed', body, {}, requestId());
  assert.deepEqual([closed.status, closed.body.code, closed.body.source], [404, 'Webhooks.NotFound', 'backend']);

  // The guard: a route that declares no action refuses a first send that asks for it, and writes nothing.
  const count = (await read('list', '/webhooks/subscriptions')).body.subscriptions.length;
  const refused = await confirmedWrite(unconfirmed, 'create', 'POST', '/webhooks/subscriptions', input({ description: 'Unconfirmed' }), {}, requestId());
  assert.deepEqual([refused.status, refused.body.code], [400, 'Authentication.ActionConfirmationNotConfigured'], JSON.stringify(refused.body));
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, count);

  context = JSON.stringify(await openContext());
  assert.notInclude(context, 'whsec_');
  assert.equal((await write('remove', 'DELETE', subscriptionPath(subscription), undefined, { id: subscription })).status, 204);
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, before);
});

test.runIf(serves)('a write without the CSRF token changes nothing; a delete removes the subscription with its log', async () => {
  const refused = await write('create', 'POST', '/webhooks/subscriptions', input(), {}, null);
  assert.deepEqual([refused.status, refused.body.code], [403, 'Bff.CsrfRejected']);
  assert.equal((await read('list', '/webhooks/subscriptions')).body.subscriptions.length, 1);
  const removed = await write('remove', 'DELETE', subscriptionPath(main!.id), undefined, { id: main!.id });
  assert.equal(removed.status, 204);
  assert.deepEqual((await read('list', '/webhooks/subscriptions')).body.subscriptions, []);
  const gone = await read('deliveries', `${subscriptionPath(main!.id)}/deliveries`, { id: main!.id });
  assert.deepEqual([gone.status, gone.body.code], [404, 'Webhooks.NotFound']);
  const again = await write('remove', 'DELETE', subscriptionPath(main!.id), undefined, { id: main!.id });
  assert.deepEqual([again.status, again.body.code], [404, 'Webhooks.NotFound']);
});
