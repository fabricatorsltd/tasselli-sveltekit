// Tasselli 0.38's webhook delivery control (RFC 0015) through the Kit's BFF, against a contract host started with
// VerifyEndpoints, a delivery gate, DisableOnStatus and a CollapsePending() type (scripts/contract.mjs runs this file alone,
// on a host of its own, with CONTRACT_WEBHOOK_CONTROL set). The guarded client refuses loopback, so the endpoint is a server
// of this process on the machine's own address, which CONTRACT_WEBHOOK_CONTROL names and the host alone admits.
import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, assert, beforeAll, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createWebhooks, webhookRoutes } from '@tasselli/sveltekit-bff/webhooks';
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
const address = setting('CONTRACT_WEBHOOK_CONTROL');
const scope = 'contract:hooks';
const paid = 'contract.invoice.paid';
const feed = 'contract.feed.changed';
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

const exchanges: string[] = [];
afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanges.join('\n')}`);
});

const bff = createBff<null>({
  config,
  store: memoryContextStore(),
  send: () => ({
    origin: backend,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      exchanges.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname} ${response.status}`);
      return response;
    },
  }),
  routes: webhookRoutes(),
  ceremonies: ceremonyTable({ enable: ['/login/password'] }),
});
const webhooks = createWebhooks(bff, { scope: () => scope });

let id: string | undefined;
let csrf: string | undefined;

async function send(handler: (event: any) => Response | Promise<Response>, method: string, path: string, body?: unknown, params: Record<string, string> = {}) {
  const event = requestEvent({
    url: `${publicOrigin}/api${path}`,
    method,
    headers: method === 'GET' ? {} : { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': `control-${randomBytes(8).toString('hex')}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cookies: id ? { [contextCookie]: id } : {},
    params,
  });
  const response = await handler(event);
  const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
  if (write?.value) id = write.value;
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function signIn() {
  csrf = (await send(bff.getState, 'GET', '/state')).body.csrf;
  const signedIn = await send(bff.operation('/login/password'), 'POST', '/login/password', { login, password });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  csrf = signedIn.body.state.csrf;
}

async function control(path: string, body?: unknown) {
  const response = await fetch(`${backend}/contract/test/${path}`, { method: 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  assert.ok(response.ok, `${path} ${response.status}`);
}
let published = 0;
const publish = (type: string) => control(`webhooks/publish?scope=${encodeURIComponent(scope)}&type=${type}&key=control-${++published}`);

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`gave up waiting for ${what}`);
}

// The endpoint: what each request asked, and how the case at hand answers it.
interface Received {
  id: string;
  type: string;
  data: { challenge?: string };
}
let received: Received[] = [];
let answer: (message: Received, response: ServerResponse) => void = (_, response) => void response.writeHead(200).end();
const server = createServer((request, response) => {
  let text = '';
  request.setEncoding('utf8').on('data', (chunk) => (text += chunk));
  request.on('end', () => {
    // The port is open to the network: anything but a webhook gets no answer of a case.
    if (!request.headers['webhook-id']) return void response.writeHead(400).end();
    const message = { ...JSON.parse(text), id: request.headers['webhook-id'] } as Received;
    received.push(message);
    answer(message, response);
  });
});

let subscription = '';
const path = () => `/webhooks/subscriptions/${subscription}`;
const act = (handler: 'verify' | 'test' | 'enable' | 'recover', body: unknown = {}) => send(webhooks[handler], 'POST', `${path()}/${handler}`, body, { id: subscription });
const current = async () => (await send(webhooks.get, 'GET', path(), undefined, { id: subscription })).body;
const log = async (type: string) => {
  const page = await send(webhooks.deliveries, 'GET', `${path()}/deliveries?type=${type}`, undefined, { id: subscription });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  return page.body.items as Array<{ id: string; messageId: string; state: string; endReason: string | null; attempts: number; lastClass: string | null; lastStatusCode: number | null }>;
};
// One delivery once it ended, with its attempts.
const ended = (delivery: string) =>
  until(async () => {
    const detail = await send(webhooks.delivery, 'GET', `/webhooks/deliveries/${delivery}`, undefined, { id: delivery });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    return ['delivered', 'failed'].includes(detail.body.delivery.state) ? detail.body : undefined;
  }, 'the delivery to end');

beforeAll(async () => {
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, address, done));
  await signIn();
}, 60_000);
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

// The cases share one subscription, in order.
test('a new subscription is unverified, with verifiedAt null, and takes no test message and no recovery', async () => {
  const url = `http://${address}:${(server.address() as AddressInfo).port}/hooks`;
  const created = await send(webhooks.create, 'POST', '/webhooks/subscriptions', { url, types: [paid, feed], allTypes: false });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  subscription = created.body.subscription.id;
  assert.deepEqual([created.body.subscription.state, created.body.subscription.disabledReason, created.body.subscription.verifiedAt], ['unverified', null, null]);
  const listed = (await send(webhooks.list, 'GET', '/webhooks/subscriptions')).body.subscriptions;
  assert.deepEqual(listed.map((item: { id: string; state: string; verifiedAt: string | null }) => [item.id, item.state, item.verifiedAt]), [[subscription, 'unverified', null]]);

  const ping = await act('test');
  assert.deepEqual([ping.status, ping.body.code, ping.body.source], [409, 'Webhooks.NotVerified', 'backend']);
  const recovery = await act('recover', { since: new Date(Date.now() - 3_600_000).toISOString() });
  assert.deepEqual([recovery.status, recovery.body.code], [409, 'Webhooks.Conflict']);
  assert.deepEqual(received, [], 'nothing was sent');
});

test('a challenge answered with another value ends unconfirmed; the next one waits a minute, and its echo enables the subscription', async () => {
  const echo = (response: ServerResponse, challenge: string | undefined) => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ challenge }));
  answer = (message, response) => echo(response, `${message.data.challenge}x`);
  const first = await act('verify');
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.deepEqual(Object.keys(first.body), ['deliveryId']);
  const refused = await ended(first.body.deliveryId);
  assert.deepEqual([refused.delivery.type, refused.delivery.state, refused.delivery.endReason, refused.delivery.lastStatusCode], ['tasselli.webhook.challenge', 'failed', 'unconfirmed', 200]);
  assert.deepEqual(refused.attempts.map((attempt: { number: number; class: string; statusCode: number }) => [attempt.number, attempt.class, attempt.statusCode]), [[1, 'delivered', 200]]);
  const unchanged = await current();
  assert.deepEqual([unchanged.state, unchanged.verifiedAt], ['unverified', null]);

  const early = await act('verify');
  assert.deepEqual([early.status, early.body.code], [409, 'Webhooks.TestPending']);
  await control('clock', { advanceSeconds: 61 });
  answer = (message, response) => echo(response, message.data.challenge);
  const second = await act('verify');
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const confirmed = await ended(second.body.deliveryId);
  assert.deepEqual([confirmed.delivery.state, confirmed.delivery.endReason, confirmed.delivery.lastStatusCode], ['delivered', null, 200]);
  assert.deepEqual(received.map((message) => message.type), ['tasselli.webhook.challenge', 'tasselli.webhook.challenge']);
  const verified = await current();
  assert.equal(verified.state, 'enabled');
  assert.isAbove(Date.parse(verified.verifiedAt), Date.parse(verified.createdAt));

  const again = await act('verify');
  assert.deepEqual([again.status, again.body.code], [409, 'Webhooks.Conflict'], 'the address is already verified');
});

test('deliveries of a collapsing type that waited behind a first attempt end collapsed, with no attempt', async () => {
  received = [];
  // The host sends one delivery of a subscription at a time: the first is held here until the other three wait. A third
  // request, which the host may start between the second answer and the collapse, is held until the collapse is seen.
  const held: ServerResponse[] = [];
  let open = false;
  answer = (_, response) => void (open || received.length === 2 ? response.writeHead(200).end() : held.push(response));
  const release = () => held.splice(0).forEach((response) => response.writeHead(200).end());
  await publish(feed);
  await until(async () => (held.length === 1 ? true : undefined), 'the first request');
  for (let count = 0; count < 3; count++) await publish(feed);
  await until(async () => ((await log(feed)).filter((item) => item.state === 'pending').length === 3 ? true : undefined), 'three deliveries to wait');
  release();
  await until(async () => (await log(feed)).find((item) => item.endReason === 'collapsed'), 'a delivery to collapse');
  open = true;
  release();
  const items = await until(async () => {
    const all = await log(feed);
    return all.every((item) => item.state === 'delivered') ? all : undefined;
  }, 'the deliveries to end');

  // The first left before the others existed, so it ended none; the second ended those that still waited.
  assert.equal(items.length, 4);
  const collapsed = items.filter((item) => item.endReason === 'collapsed');
  assert.ok(collapsed.every((item) => item.attempts === 0 && item.lastClass === null && item.lastStatusCode === null), JSON.stringify(collapsed));
  const sent = items.filter((item) => item.endReason === null);
  assert.ok(sent.every((item) => item.attempts === 1 && item.lastClass === 'delivered' && item.lastStatusCode === 200), JSON.stringify(sent));
  assert.equal(collapsed.length + sent.length, 4);
  assert.isAtLeast(sent.length, 2, 'the first delivery ended none of the later ones');
  assert.sameMembers(received.map((message) => message.id), sent.map((item) => item.messageId));
  assert.deepEqual((await ended(collapsed[0]!.id)).attempts, []);
}, 240_000);

// The delivery of the invoice type that is not among `known`, once it ended.
async function nextPaid(known: string[]) {
  const item = await until(async () => (await log(paid)).find((entry) => !known.includes(entry.id)), 'the delivery to appear');
  return ended(item.id);
}

test('the host\'s gate disables the subscription with the reason host and nothing is sent; enabling keeps the verification', async () => {
  received = [];
  const { verifiedAt } = await current();
  await control('webhooks/gate?disable=true');
  try {
    await publish(paid);
    const refused = await nextPaid([]);
    assert.deepEqual([refused.delivery.state, refused.delivery.endReason, refused.delivery.attempts, refused.attempts], ['failed', 'refused', 0, []]);
  } finally {
    await control('webhooks/gate?disable=false');
  }
  const disabled = await current();
  assert.deepEqual([disabled.state, disabled.disabledReason, disabled.verifiedAt], ['disabled', 'host', verifiedAt]);
  assert.deepEqual(received, [], 'nothing was sent');
  const enabled = await act('enable', { version: disabled.version });
  assert.deepEqual([enabled.status, enabled.body.state, enabled.body.disabledReason, enabled.body.verifiedAt], [200, 'enabled', null, verifiedAt]);
});

test('an answer the host takes as final disables the subscription with the reason rejected', async () => {
  const known = (await log(paid)).map((item) => item.id);
  answer = (_, response) => void response.writeHead(404).end();
  await publish(paid);
  const rejected = await nextPaid(known);
  assert.deepEqual([rejected.delivery.state, rejected.delivery.endReason, rejected.delivery.attempts, rejected.delivery.lastClass, rejected.delivery.lastStatusCode], ['failed', 'disabled', 1, 'status', 404]);
  const disabled = await current();
  assert.deepEqual([disabled.state, disabled.disabledReason], ['disabled', 'rejected']);
});
