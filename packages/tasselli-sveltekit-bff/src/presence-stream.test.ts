import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import type { HubSocket } from '../../tasselli-bff/src/internal/hub-protocol.ts';
import { createNotifications, notificationRoutes } from './notifications.ts';
import { createPresence, presenceRoutes, type PresenceHubConnector, type PresenceStreamOptions } from './presence.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliSessionResponse } from './testing.ts';

// The presence stream with a stand-in hub behind the connector option. The admission checks, the caps, the eviction
// and the lifetime are the notification stream's own code (internal/hub-stream.ts, covered by notifications-stream.test.ts);
// these tests cover what presence adds: Watch(type, id), the `presence` event, the pushed `denied` and the resource check.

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
const separator = '\u001e';
type Product = Record<string, never>;

function standIn(watch: (args: string[]) => Record<string, unknown> | undefined = () => ({})) {
  const sent: unknown[] = [];
  let text: ((value: string) => void) | undefined;
  const closers: Array<() => void> = [];
  let closed = false;
  const reply = (value: unknown) => setTimeout(() => !closed && text?.(`${JSON.stringify(value)}${separator}`), 0);
  const socket: HubSocket = {
    send(value) {
      for (const record of value.split(separator).filter(Boolean)) {
        const message = JSON.parse(record);
        sent.push(message);
        if (message.protocol === 'json') reply({});
        else if (message.type === 1 && message.target === 'Watch') {
          const answer = watch(message.arguments);
          if (answer) reply({ type: 3, invocationId: message.invocationId, ...answer });
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const close of closers) close();
    },
    onText(listener) {
      text = listener;
    },
    onClose(listener) {
      closers.push(listener);
    },
  };
  return { socket, sent, push: (value: unknown) => text?.(`${JSON.stringify(value)}${separator}`), closed: () => closed };
}

type Hub = ReturnType<typeof standIn>;

function setup(answers: Array<Hub | number> = [], stream: Partial<PresenceStreamOptions> = {}, routes: Record<string, Response[]> = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const next = routes[`${request.method} ${url.pathname}`]?.shift();
    if (!next) throw new Error(`unexpected ${request.method} ${url.pathname}`);
    return next;
  });
  const requests: Parameters<PresenceHubConnector>[0][] = [];
  const connect: PresenceHubConnector = async (request) => {
    requests.push(request);
    const next = answers.shift();
    if (next === undefined) throw new Error('no hub answer left');
    return typeof next === 'number' ? { status: next } : { status: 101, socket: next.socket };
  };
  const bff = createBff<Product>({ config, store: memoryContextStore(), send: fake.send, routes: presenceRoutes(), product: { initial: () => ({}), validate: (value) => value as Product } });
  return { bff, presence: createPresence(bff, { stream: { enabled: true, connect, ...stream } }), requests };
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
  await bff.layer.withContext(event, async (context) => jar(context));
  return event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
}

const streamEvent = (id: string | undefined, params: Record<string, string> = { type: 'order', id: '8812' }, headers: Record<string, string> = {}, method = 'GET') =>
  requestEvent({ url: 'https://app.example/api/presence/order/8812/stream', method, params, headers: { 'user-agent': 'Test/1.0', ...headers }, cookies: id ? { '__Host-app-context': id } : {} }) as never;

async function read(response: Response, done: (text: string) => boolean = () => false, ms = 3_000) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let ended = false;
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const next = await Promise.race([reader.read(), new Promise<'wait'>((resolve) => setTimeout(() => resolve('wait'), deadline - Date.now()))]);
    if (next === 'wait') break;
    if (next.done) {
      ended = true;
      break;
    }
    text += decoder.decode(next.value, { stream: true });
  }
  return { text, ended, cancel: () => reader.cancel() };
}

test('the stream watches the type and the id on the sealed session and passes each change as an empty presence event', async () => {
  const hub = standIn();
  const { bff, presence, requests } = setup([hub]);
  const id = await browser(bff);
  const response = await presence.stream(streamEvent(id, undefined, { origin: 'https://app.example', cookie: `__Host-app-context=${id}; other=1` }));
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  const { url, headers } = requests[0]!;
  assert.strictEqual(url, 'https://api.example/hubs/presence');
  assert.strictEqual(headers.Cookie, `${prefix}access=a1; ${prefix}client=binding-1`);
  assert.strictEqual(headers['X-Bff-Secret'], 's'.padEnd(40, '01234'));
  assert.deepEqual(hub.sent.slice(0, 2), [{ protocol: 'json', version: 1 }, { type: 1, invocationId: '1', target: 'Watch', arguments: ['order', '8812'] }]);

  hub.push({ type: 1, target: 'changed', arguments: [{ eventId: 'e', type: 'presence.changed', revision: 123456789 }] });
  hub.push({ type: 1, target: 'inbox', arguments: [] });
  hub.push({ type: 6 });
  const body = await read(response, (text) => text.includes('event: presence'));
  assert.match(body.text, /^retry: \d+\n\n/);
  assert.include(body.text, 'event: presence\ndata: {}\n\n');
  assert.notInclude(body.text, '123456789', 'the notice carries nothing to the browser');
  assert.notInclude(body.text, 'inbox');
  await body.cancel();
  assert.ok(hub.closed(), 'the browser leaving closes the upstream');
});

test('a pushed denied ends the stream with event: denied and closes the hub socket', async () => {
  const hub = standIn();
  const { bff, presence } = setup([hub]);
  const response = await presence.stream(streamEvent(await browser(bff)));
  hub.push({ type: 1, target: 'denied', arguments: [] });
  const body = await read(response, () => false, 4_000);
  assert.ok(body.ended, body.text);
  assert.match(body.text, /event: denied\ndata: \{\}\n\n$/);
  assert.ok(hub.closed());
}, 10_000);

test('the handshake and Watch answers map to denied or a retry', async () => {
  const cases: Array<[Hub | number, 'denied' | 'retry']> = [
    [401, 'denied'],
    [403, 'denied'],
    [404, 'denied'],
    [503, 'retry'],
    [standIn(() => ({ error: "An unexpected error occurred invoking 'Watch' on the server. HubException: Presence.Denied" })), 'denied'],
    [standIn(() => ({ error: "An unexpected error occurred invoking 'Watch' on the server. HubException: Presence.Unavailable" })), 'retry'],
    [standIn(() => ({ error: 'HubException: Notifications.Denied' })), 'retry'],
  ];
  for (const [answer, outcome] of cases) {
    const { bff, presence } = setup([answer]);
    const text = await (await presence.stream(streamEvent(await browser(bff)))).text();
    if (outcome === 'denied') assert.strictEqual(text, 'event: denied\ndata: {}\n\n');
    else assert.match(text, /^retry: \d+\n\n$/);
  }
});

test('a malformed resource, no context cookie and no session answer denied without a hub connection', async () => {
  const { bff, presence, requests } = setup([standIn(), standIn(), standIn(), standIn()]);
  const anonymous = await browser(bff, (context) => {
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
  });
  const id = await browser(bff);
  for (const [who, params] of [
    [undefined, undefined],
    [anonymous, undefined],
    [id, { type: 'Order', id: '1' }],
    [id, { type: 'order', id: '..' }],
    [id, { type: 'order', id: 'a/b' }],
    [id, { type: '', id: '1' }],
  ] as const) {
    const response = await presence.stream(streamEvent(who, params ? { ...params } : undefined));
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'event: denied\ndata: {}\n\n', JSON.stringify(params));
  }
  assert.strictEqual(requests.length, 0);
}, 15_000);

test('admission: another method, another Origin or a cross-site fetch answer before any hub work', async () => {
  const { bff, presence, requests } = setup();
  const id = await browser(bff);
  assert.strictEqual((await presence.stream(streamEvent(id, undefined, {}, 'POST'))).status, 404);
  for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-dest': 'iframe' }] as Array<Record<string, string>>) {
    const response = await presence.stream(streamEvent(id, undefined, headers));
    assert.strictEqual(response.status, 403);
    assert.strictEqual((await response.json()).code, 'Bff.CsrfRejected');
  }
  assert.strictEqual(requests.length, 0);
});

test('a sign-out of the browser ends its presence stream as denied', async () => {
  const hub = standIn();
  const { bff, presence } = setup([hub], {}, { 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  const id = await browser(bff);
  const response = await presence.stream(streamEvent(id));
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  const body = await read(response, () => false, 3_000);
  assert.ok(body.ended);
  assert.match(body.text, /event: denied\ndata: \{\}\n\n$/);
  assert.ok(hub.closed());
}, 15_000);

test('a stream option that is not valid throws at creation, and the stream is off without enabled', async () => {
  const bff = createBff<null>({ config, store: memoryContextStore(), send: fakeSend(() => new Response(null, { status: 500 })).send, routes: presenceRoutes() });
  assert.throws(() => createPresence(bff, { stream: { enabled: true, limits: { perContext: 0 } } }), TypeError, /perContext/);
  assert.throws(() => createPresence(bff, { stream: 3 as never }), TypeError, /stream/);
  assert.throws(() => createPresence(bff, { stream: { enabled: true, connect: 'x' as never } }), TypeError, /connect/);
  const off = createPresence(bff, { stream: { hub: '/hubs/other' } });
  assert.strictEqual((await off.stream(streamEvent(undefined))).status, 404);
});

test('the hub path option reaches the connector', async () => {
  const hub = standIn();
  const { bff, presence, requests } = setup([hub], { hub: '/hubs/doc-presence' });
  const response = await presence.stream(streamEvent(await browser(bff)));
  assert.strictEqual(requests[0]!.url, 'https://api.example/hubs/doc-presence');
  await (await read(response, () => true)).cancel();
});

test('the caps and the eviction are shared with the notification stream of the same BFF', async () => {
  const first = standIn();
  const second = standIn();
  const hubs = [first, second];
  const connect: PresenceHubConnector = async () => ({ status: 101, socket: hubs.shift()!.socket });
  const bff = createBff<Product>({
    config,
    store: memoryContextStore(),
    send: fakeSend(() => new Response(null, { status: 500 })).send,
    routes: [...presenceRoutes(), ...notificationRoutes()],
    product: { initial: () => ({}), validate: (value) => value as Product },
  });
  const presence = createPresence(bff, { stream: { enabled: true, connect, limits: { perContext: 1 } } });
  const notifications = createNotifications(bff, { scope: () => 'company:42', stream: { enabled: true, connect } });
  const id = await browser(bff);
  const old = await presence.stream(streamEvent(id));

  // The notification stream finds the browser at the cap its neighbor set: it takes the place of the oldest, which ends.
  const replacing = await notifications.stream(requestEvent({ url: 'https://app.example/api/notifications/stream', cookies: { '__Host-app-context': id } }) as never);
  const kept = await read(replacing, (text) => text.startsWith('retry:'));
  assert.ok(!kept.ended, 'admitted in place of the presence stream');
  const evicted = await read(old, () => false, 3_000);
  assert.ok(evicted.ended, 'the presence stream gave way');
  assert.match(evicted.text, /retry: \d+\n\n$/);
  assert.ok(first.closed());
  assert.ok(!second.closed());
  await kept.cancel();

  assert.throws(() => createNotifications(bff, { scope: () => 'a', stream: { enabled: true, connect, limits: { perContext: 2 } } }), TypeError, /shared/);
  assert.doesNotThrow(() => createNotifications(bff, { scope: () => 'a', stream: { enabled: true, connect, limits: { perContext: 1 } } }));
}, 15_000);
