import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { hubClient, workersHubSocket, type HubSocket } from '../../tasselli-bff/src/internal/hub-protocol.ts';
import { createRealtimeLimiter } from '../../tasselli-bff/src/internal/realtime-relay.ts';
import { createNotifications, notificationRoutes, type NotificationHubConnector, type NotificationStreamOptions } from './notifications.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliGrantCookies, tasselliSessionErrorResponse, tasselliSessionGrant, tasselliSessionResponse, tasselliSuccessResponse } from './testing.ts';

// The notification stream (NT 10.2) with a stand-in hub behind the connector option: the same code runs on Node and
// in workerd, where only the default (send port) upstream differs.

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

// A hub that answers the handshake and Watch as told; `push` sends a server message, `drop` ends the socket.
function standIn(watch: (scope: string) => Record<string, unknown> | undefined = () => ({})) {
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
          const answer = watch(message.arguments[0]);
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
  return { socket, sent, push: (value: unknown) => text?.(`${JSON.stringify(value)}${separator}`), drop: () => socket.close(), closed: () => closed };
}

type Hub = ReturnType<typeof standIn>;

interface Refusal {
  status: number;
  code: string;
}

function setup(answers: Array<Hub | number | Refusal> = [], stream: Partial<NotificationStreamOptions> = {}, routes: Record<string, Response[]> = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const next = routes[`${request.method} ${url.pathname}`]?.shift();
    if (!next) throw new Error(`unexpected ${request.method} ${url.pathname}`);
    return next;
  });
  const requests: Parameters<NotificationHubConnector>[0][] = [];
  const connect: NotificationHubConnector = async (request) => {
    requests.push(request);
    const next = answers.shift();
    if (next === undefined) throw new Error('no hub answer left');
    if (typeof next === 'number') return { status: next };
    return 'code' in next ? next : { status: 101, socket: next.socket };
  };
  const bff = createBff<{ scope: string | null }>({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: notificationRoutes(),
    product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as { scope: string | null } },
  });
  const notifications = createNotifications(bff, { scope: (_event, context) => context.product.scope, stream: { enabled: true, connect, ...stream } });
  return { bff, notifications, requests, fake };
}

function signedIn(accessMs = 300_000) {
  return (context: KitContext<{ scope: string | null }>) => {
    context.cookies = {
      [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + accessMs, path: '/' },
      [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
      [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
    };
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
  };
}

async function browser(bff: Bff<{ scope: string | null }>, jar: (context: KitContext<{ scope: string | null }>) => void = signedIn()) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  await bff.layer.withContext(event, async (context) => jar(context));
  return event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
}

const streamEvent = (id: string | undefined, headers: Record<string, string> = {}, method = 'GET') =>
  requestEvent({ url: 'https://app.example/api/notifications/stream', method, headers: { 'user-agent': 'Test/1.0', ...headers }, cookies: id ? { '__Host-app-context': id } : {} }) as never;

// Reads the body until `done` holds for the text so far, the body ends, or the time runs out.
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

test('the stream watches the product scope on the sealed session and passes inbox notices as an empty event', async () => {
  const hub = standIn();
  const { bff, notifications, requests } = setup([hub]);
  const id = await browser(bff);
  const response = await notifications.stream(streamEvent(id, { origin: 'https://app.example', cookie: `__Host-app-context=${id}; other=1` }));
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  const { url, headers } = requests[0]!;
  assert.strictEqual(url, 'https://api.example/hubs/notifications');
  assert.strictEqual(headers.Cookie, `${prefix}access=a1; ${prefix}client=binding-1`, 'the sealed cookies, never the browser ones');
  assert.strictEqual(headers.Origin, 'https://app.example');
  assert.strictEqual(headers['X-Bff-Secret'], 's'.padEnd(40, '01234'));
  assert.strictEqual(headers['User-Agent'], 'Test/1.0');
  assert.notProperty(headers, 'Authorization');
  assert.deepEqual(hub.sent.slice(0, 2), [{ protocol: 'json', version: 1 }, { type: 1, invocationId: '1', target: 'Watch', arguments: ['company:42'] }]);

  hub.push({ type: 1, target: 'inbox', arguments: [{ v: 123456789 }] });
  hub.push({ type: 1, target: 'other', arguments: [] });
  hub.push({ type: 6 });
  const body = await read(response, (text) => text.includes('event: inbox'));
  const retry = Number(/^retry: (\d+)\n\n/.exec(body.text)?.[1]);
  assert.ok(retry >= 3_000 && retry <= 10_000, body.text);
  assert.include(body.text, 'event: inbox\ndata: {}\n\n');
  assert.notInclude(body.text, '123456789', 'the notice value never reaches the browser (D14)');
  assert.notInclude(body.text, 'other');
  await body.cancel();
  assert.ok(hub.closed(), 'the browser leaving closes the upstream');
});

test('admission: another method, another Origin or a cross-site fetch answer before any context or hub work', async () => {
  const { bff, notifications, requests } = setup();
  const id = await browser(bff);
  assert.strictEqual((await notifications.stream(streamEvent(id, {}, 'POST'))).status, 404);
  for (const headers of [
    { origin: 'https://evil.example' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-mode': 'no-cors' },
    { 'sec-fetch-dest': 'document' },
    { 'sec-fetch-dest': 'iframe' },
  ] as Array<Record<string, string>>) {
    const response = await notifications.stream(streamEvent(id, headers));
    assert.strictEqual(response.status, 403);
    assert.strictEqual((await response.json()).code, 'Bff.CsrfRejected');
  }
  assert.strictEqual(requests.length, 0);
});

test('a disabled stream answers 404 and an invalid stream option throws at creation', async () => {
  const bff = createBff<null>({ config, store: memoryContextStore(), send: fakeSend(() => new Response(null, { status: 500 })).send, routes: notificationRoutes() });
  const off = createNotifications(bff, { scope: () => 'a' });
  assert.strictEqual((await off.stream(streamEvent(undefined))).status, 404);
  assert.throws(() => createNotifications(bff, { scope: () => 'a', stream: { enabled: true, hub: 'hubs' } }), TypeError, /stream\.hub/);
  assert.throws(() => createNotifications(bff, { scope: () => 'a', stream: { enabled: true, limits: { perContext: 0 } } }), TypeError, /perContext/);
});

test('no context cookie, no session or no scope answers denied without a hub connection', async () => {
  const { bff, notifications, requests } = setup();
  const anonymous = await browser(bff, (context) => {
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
  });
  const scopeless = await browser(bff, (context) => {
    signedIn()(context);
    context.product.scope = null;
  });
  for (const id of [undefined, anonymous, scopeless]) {
    const response = await notifications.stream(streamEvent(id));
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'event: denied\ndata: {}\n\n');
  }
  assert.strictEqual(requests.length, 0);
});

test('the handshake and Watch answers map to denied or a retry', async () => {
  const cases: Array<[Hub | number, 'denied' | 'retry']> = [
    [401, 'denied'],
    [403, 'denied'],
    [404, 'denied'],
    [429, 'retry'],
    [503, 'retry'],
    [0, 'retry'],
    [standIn(() => ({ error: "An unexpected error occurred invoking 'Watch' on the server. HubException: Notifications.Denied" })), 'denied'],
    [standIn(() => ({ error: "An unexpected error occurred invoking 'Watch' on the server. HubException: Notifications.Unavailable" })), 'retry'],
    [standIn(() => ({ error: "An unexpected error occurred invoking 'Watch' on the server." })), 'retry'],
  ];
  for (const [answer, outcome] of cases) {
    const { bff, notifications } = setup([answer]);
    const response = await notifications.stream(streamEvent(await browser(bff)));
    const text = await response.text();
    if (outcome === 'denied') assert.strictEqual(text, 'event: denied\ndata: {}\n\n', String(typeof answer === 'number' ? answer : 'watch'));
    else assert.match(text, /^retry: \d+\n\n$/, String(typeof answer === 'number' ? answer : 'watch'));
    if (typeof answer !== 'number') assert.ok(answer.closed(), 'a refused watch closes the hub socket');
  }
});

test('a handshake the access policy refuses answers a retry in 30 to 60 seconds; a code it does not know changes nothing', async () => {
  for (const [answer, outcome] of [
    [{ status: 403, code: 'Authentication.AccessDenied' }, 'wait'],
    [{ status: 503, code: 'Authentication.AccessPolicyUnavailable' }, 'wait'],
    [{ status: 403, code: 'Authentication.SessionRestricted' }, 'denied'],
    [{ status: 403, code: 'Authentication.AccessPolicyUnavailable' }, 'denied'],
    [{ status: 401, code: 'Authentication.AccessDenied' }, 'denied'],
    [{ status: 503, code: 'Backend.Internal' }, 'retry'],
  ] as const) {
    const { bff, notifications, fake } = setup([answer, standIn()]);
    const id = await browser(bff);
    const text = await (await notifications.stream(streamEvent(id))).text();
    const label = `${answer.status} ${answer.code}`;
    const wait = Number(/^retry: (\d+)\n\n$/.exec(text)?.[1]);
    if (outcome === 'denied') assert.strictEqual(text, 'event: denied\ndata: {}\n\n', label);
    else assert.isTrue(outcome === 'wait' ? wait >= 30_000 && wait <= 60_000 : wait >= 3_000 && wait <= 10_000, `${label}: ${text}`);
    assert.notInclude(text, answer.code, 'no code reaches the event stream');
    // The session is as it was: the reconnect watches with it, and brings the short delay back.
    const again = await read(await notifications.stream(streamEvent(id)), (seen) => seen !== '');
    assert.isAtMost(Number(/^retry: (\d+)/.exec(again.text)?.[1]), 10_000, label);
    await again.cancel();
    assert.strictEqual(fake.calls.length, 0, 'no refresh');
  }
});

test('a refused place waits whatever is left of the access credential, and an admission from there never renews the session', async () => {
  const { bff, notifications, requests, fake } = setup([{ status: 403, code: 'Authentication.AccessDenied' }, standIn()], {}, {
    'GET /auth/identity/state': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), tasselliSuccessResponse(tasselliAuthenticationState())],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
  });
  // A scope callback that reads the state, which renews below 30 seconds.
  const scoped = createNotifications(bff, { scope: async (event, context) => (await bff.session.currentAuth(event, context)).userId, stream: { enabled: true, connect: () => assert.fail('no hub connection') } });
  const id = await browser(bff, signedIn(120_000));
  const wait = /^retry: [3-6]\d{4}\n\n$/;
  assert.match(await (await notifications.stream(streamEvent(id))).text(), wait);
  // Below the 90 seconds under which an admission renews, and after the credential lapsed.
  for (const leftMs of [60_000, -1_000]) {
    await bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } }), async (context) => {
      context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs;
    });
    for (const inbox of [notifications, scoped]) assert.match(await (await inbox.stream(streamEvent(id))).text(), wait, String(leftMs));
  }
  assert.deepEqual([fake.calls.length, requests.length], [0, 1], 'no refresh and no second handshake');
  // A request of the person renews the session: the stream opens again.
  const page = requestEvent({ url: 'https://app.example/page', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(page, (context) => bff.session.currentAuth(page, context));
  const again = await read(await notifications.stream(streamEvent(id)), (seen) => seen !== '');
  assert.isAtMost(Number(/^retry: (\d+)/.exec(again.text)?.[1]), 10_000);
  await again.cancel();
  assert.strictEqual(fake.calls.length, 3, 'one refresh, for the state the person read');
});

test('a handshake that passes from an allowed place lets the streams renew the session again', async () => {
  const { bff, notifications, fake } = setup([{ status: 403, code: 'Authentication.AccessDenied' }, standIn(), standIn()], {}, { 'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })] });
  const id = await browser(bff);
  await (await notifications.stream(streamEvent(id))).text();
  const back = await read(await notifications.stream(streamEvent(id)), (seen) => seen !== '');
  await back.cancel();
  await bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } }), async (context) => {
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 60_000;
  });
  const renewed = await read(await notifications.stream(streamEvent(id)), (seen) => seen !== '');
  assert.isAtMost(Number(/^retry: (\d+)/.exec(renewed.text)?.[1]), 10_000);
  await renewed.cancel();
  assert.strictEqual(fake.calls.length, 1);
});

test('an access refusal inside the scope callback answers a retry, not denied', async () => {
  const refusal = () => tasselliSessionResponse({ code: 'Authentication.AccessDenied' }, { status: 403 });
  const { bff } = setup([], {}, { 'GET /auth/identity/state': [refusal(), refusal()] });
  const scopes: Array<Parameters<typeof createNotifications<{ scope: string | null }>>[1]['scope']> = [
    async (event, context) => (await bff.session.currentAuth(event, context)).userId,
    async (event, context) => void (await bff.session.call(event, context, '/auth/identity/state')),
  ];
  for (const scope of scopes) {
    const notifications = createNotifications(bff, { scope, stream: { enabled: true, connect: () => assert.fail('no hub connection') } });
    const text = await (await notifications.stream(streamEvent(await browser(bff)))).text();
    assert.match(text, /^retry: [3-6]\d{4}\n\n$/);
  }
});

test('the hub ending, a close message or an oversized message ends the stream with a retry only; a close message naming Denied ends it as denied', async () => {
  const runs: Promise<void>[] = [];
  for (const [end, denied] of [
    [(hub: Hub) => hub.drop(), false],
    [(hub: Hub) => hub.push({ type: 7, allowReconnect: true }), false],
    [(hub: Hub) => hub.push({ type: 1, target: 'inbox', arguments: ['x'.repeat(70_000)] }), false],
    [(hub: Hub) => hub.push({ type: 7, error: 'HubException: Notifications.Denied' }), true],
  ] as const) {
    // Side by side: each end waits up to two seconds (a retry waits a second for a sign-out that would deny).
    runs.push(
      (async () => {
        const hub = standIn();
        const { bff, notifications } = setup([hub]);
        const response = await notifications.stream(streamEvent(await browser(bff)));
        end(hub);
        const body = await read(response, () => false, 4_000);
        assert.ok(body.ended, 'the stream ended');
        assert.strictEqual(body.text.includes('event: denied'), denied, body.text);
        assert.ok(hub.closed());
      })(),
    );
  }
  await Promise.all(runs);
}, 15_000);

test('a sign-out of the browser ends its stream as denied; another browser keeps its own', async () => {
  const mine = standIn();
  const theirs = standIn();
  const { bff, notifications } = setup([mine, theirs], {}, { 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  const id = await browser(bff);
  const other = await browser(bff);
  const response = await notifications.stream(streamEvent(id));
  const kept = await notifications.stream(streamEvent(other));
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  const body = await read(response, () => false, 3_000);
  assert.ok(body.ended);
  assert.match(body.text, /event: denied\ndata: \{\}\n\n$/);
  assert.ok(mine.closed());
  assert.ok(!theirs.closed(), 'another browser keeps its stream');
  await (await read(kept, () => true)).cancel();
}, 15_000);

test('a sign-out that closes the hub connection before its identity event still ends the stream as denied', async () => {
  const hub = standIn();
  const { bff, notifications } = setup([hub], {}, { 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  const id = await browser(bff);
  const response = await notifications.stream(streamEvent(id));
  hub.drop();
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  const body = await read(response, () => false, 4_000);
  assert.ok(body.ended);
  assert.match(body.text, /event: denied\ndata: \{\}\n\n$/);
}, 15_000);

test('an access credential below 90 seconds is renewed before the first byte; a refused renewal answers denied', async () => {
  const hub = standIn();
  const grant = tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() });
  const { bff, notifications, fake, requests } = setup([hub], {}, { 'POST /auth/session/browser/refresh': [grant] });
  const id = await browser(bff, signedIn(60_000));
  const response = await notifications.stream(streamEvent(id));
  assert.strictEqual(fake.calls.length, 1, 'one refresh');
  assert.notMatch(requests[0]!.headers.Cookie!, new RegExp(`${prefix}access=a1(;|$)`), 'the hub gets the renewed credential');
  await (await read(response, () => true)).cancel();

  const refused = setup([], {}, { 'POST /auth/session/browser/refresh': [tasselliSessionResponse({ code: 'Authentication.InvalidSession' }, { status: 401 })] });
  const lapsed = await browser(refused.bff, signedIn(60_000));
  assert.strictEqual(await (await refused.notifications.stream(streamEvent(lapsed))).text(), 'event: denied\ndata: {}\n\n');
  assert.strictEqual(refused.requests.length, 0);
});

test('at the per-browser cap a new stream that watches takes the place of the oldest, once a minute; a refused one ends nothing', async () => {
  const first = standIn();
  const refusedWatch = standIn(() => ({ error: 'HubException: Notifications.Denied' }));
  const second = standIn();
  const { bff, notifications, requests } = setup([first, refusedWatch, second, standIn()], { limits: { perContext: 1 } });
  const id = await browser(bff);
  const old = await notifications.stream(streamEvent(id));

  // A request the hub refuses, at the cap: denied, and the open stream lives on.
  assert.strictEqual(await (await notifications.stream(streamEvent(id))).text(), 'event: denied\ndata: {}\n\n');
  assert.ok(!first.closed(), 'a refused request ends no stream');

  // A request that watches takes the place: the oldest ends with a retry only.
  const replacing = await notifications.stream(streamEvent(id));
  const kept = await read(replacing, (text) => text.startsWith('retry:'));
  assert.ok(!kept.ended, 'the new stream is admitted');
  const evicted = await read(old, () => false, 3_000);
  assert.ok(evicted.ended, 'the oldest ends');
  assert.match(evicted.text, /^retry: \d+\n\n$/);
  assert.ok(first.closed());

  // Within the minute the browser gets a retry instead, before any hub work.
  const connects = requests.length;
  assert.match(await (await notifications.stream(streamEvent(id))).text(), /^retry: \d+\n\n$/);
  assert.strictEqual(requests.length, connects, 'no hub connection');
  assert.ok(!second.closed(), 'the stream that took the place stays');
  await kept.cancel();
}, 15_000);

test('the address and process caps answer a retry and evict nothing', async () => {
  for (const limits of [{ perContext: 1, perClientIp: 1 }, { perContext: 1, perProcess: 1 }]) {
    const first = standIn();
    const { bff, notifications, requests } = setup([first, standIn()], { limits });
    const id = await browser(bff);
    const open = await read(await notifications.stream(streamEvent(id)), (text) => text.startsWith('retry:'));
    assert.match(await (await notifications.stream(streamEvent(id))).text(), /^retry: \d+\n\n$/, JSON.stringify(limits));
    assert.strictEqual(requests.length, 1, 'no second hub connection');
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.ok(!first.closed(), `the open stream stays (${JSON.stringify(limits)})`);
    await open.cancel();
  }
}, 15_000);

test('the cap per client address counts an IPv6 client under its /64 network, and the hub gets one IP address', async () => {
  const { bff, notifications, requests } = setup([standIn(), standIn()], { limits: { perClientIp: 1 } });
  const from = (id: string, address: string) => ({ ...(streamEvent(id) as object), getClientAddress: () => address }) as never;
  const open = await read(await notifications.stream(from(await browser(bff), '[2001:db8:1:2::1]:50123')), (text) => text.startsWith('retry:'));
  assert.strictEqual(requests[0]!.headers['X-Bff-Client-IP'], '2001:db8:1:2::1');
  assert.match(await (await notifications.stream(from(await browser(bff), '2001:db8:1:2:ffff::1'))).text(), /^retry: \d+\n\n$/);
  assert.strictEqual(requests.length, 1, 'the same network: no second hub connection');
  const other = await read(await notifications.stream(from(await browser(bff), '2001:db8:1:3::1')), (text) => text.startsWith('retry:'));
  assert.strictEqual(requests.length, 2);
  await open.cancel();
  await other.cancel();
}, 15_000);

test('the limiter names the cap that blocks: the process, then the address, then the context', () => {
  const limiter = createRealtimeLimiter({ perContext: 1, perClientIp: 2, perProcess: 3 });
  assert.ok('release' in limiter.take('a', 'x'));
  assert.deepEqual(limiter.take('a', 'y'), { blocked: 'perContext' });
  assert.ok('release' in limiter.take('b', 'x'));
  assert.deepEqual(limiter.take('c', 'x'), { blocked: 'perClientIp' });
  assert.ok('release' in limiter.take('c', 'y'));
  assert.deepEqual(limiter.take('d', 'z'), { blocked: 'perProcess' });
});

test('without a connector a runtime without WebSocketPair answers 503 instead of a fetch that cannot upgrade', async () => {
  if (typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === 'function') return;
  const bff = createBff<null>({ config, store: memoryContextStore(), send: fakeSend(() => new Response(null, { status: 500 })).send, routes: notificationRoutes() });
  const notifications = createNotifications(bff, { scope: () => 'a', stream: { enabled: true } });
  const response = await notifications.stream(streamEvent(undefined));
  assert.strictEqual(response.status, 503);
  assert.strictEqual((await response.json()).code, 'Bff.InvalidConfiguration');
});

test('the hub client joins records split across messages and sends pings', async () => {
  const sent: string[] = [];
  let text: (value: string) => void = () => undefined;
  const socket: HubSocket = { send: (value) => void sent.push(value), close: () => undefined, onText: (listener) => (text = listener), onClose: () => undefined };
  let notices = 0;
  const client = hubClient(socket, { messageBytes: 1_000, method: 'Watch', arguments: ['a'], target: 'inbox', deniedCode: 'Notifications.Denied', pushed: () => notices++, ended: () => undefined });
  const watching = client.watch(1_000);
  text('{');
  text(`}${separator}{"type":3,"invoca`);
  text(`tionId":"1"}${separator}{"type":1,"target":"inbox","arguments":[{"v":1}]}${separator}`);
  assert.strictEqual(await watching, 'watching');
  assert.strictEqual(notices, 1);
  client.ping();
  assert.strictEqual(sent.at(-1), `{"type":6}${separator}`);
});

test('the Workers socket adapter refuses a binary message and reports the close once', () => {
  const listeners: Record<string, Array<(event: { data?: unknown }) => void>> = {};
  const closes: Array<[number | undefined, string | undefined]> = [];
  const source = {
    readyState: 1,
    accept: () => undefined,
    send: () => undefined,
    close: (code?: number, reason?: string) => void closes.push([code, reason]),
    addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void (listeners[type] ??= []).push(listener),
  };
  const socket = workersHubSocket(source as never);
  let ended = 0;
  const texts: string[] = [];
  socket.onText((value) => texts.push(value));
  socket.onClose(() => ended++);
  for (const listener of listeners.message!) listener({ data: '{}' });
  for (const listener of listeners.message!) listener({ data: new ArrayBuffer(2) });
  for (const listener of listeners.close!) listener({});
  assert.deepEqual(texts, ['{}']);
  assert.deepEqual(closes, [[1003, 'Bff.BinaryRefused']]);
  assert.strictEqual(ended, 1);
});

test('the fetch metadata of an EventSource (cors, empty, same-origin) is admitted', async () => {
  const hub = standIn();
  const { bff, notifications } = setup([hub]);
  const response = await notifications.stream(streamEvent(await browser(bff), { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' }));
  const body = await read(response, (text) => text.startsWith('retry:'));
  assert.ok(!body.ended, body.text);
  await body.cancel();
});

test('a session that cannot renew ends its stream within five seconds after the access credential, below the 30-second floor', async () => {
  const hub = standIn();
  const { bff, notifications } = setup([hub]);
  const id = await browser(bff, (context) => {
    signedIn(1_500)(context);
    delete context.cookies[`${prefix}refresh`];
  });
  const started = Date.now();
  const response = await notifications.stream(streamEvent(id));
  const body = await read(response, () => false, 10_000);
  assert.ok(body.ended, body.text);
  assert.ok(Date.now() - started < 8_500, `ended after ${Date.now() - started} ms`);
  assert.match(body.text, /^retry: \d+\n\n$/);
}, 15_000);

test('a reader that does not keep up gets one inbox event for the notices it missed', async () => {
  const hub = standIn();
  const { bff, notifications } = setup([hub]);
  const response = await notifications.stream(streamEvent(await browser(bff)));
  for (let index = 0; index < 5; index++) hub.push({ type: 1, target: 'inbox', arguments: [{ v: index }] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const chunk = async () => {
    const next = await reader.read();
    return next.done ? '' : decoder.decode(next.value);
  };
  assert.match(await chunk(), /^retry: \d+\n\n$/);
  assert.strictEqual(await chunk(), 'event: inbox\ndata: {}\n\n');
  const third = chunk();
  const waited = await Promise.race([third, new Promise<'none'>((resolve) => setTimeout(() => resolve('none'), 200))]);
  assert.strictEqual(waited, 'none', 'the five notices made one event');
  hub.push({ type: 1, target: 'inbox', arguments: [{ v: 9 }] });
  assert.strictEqual(await third, 'event: inbox\ndata: {}\n\n', 'a later notice still arrives');
  await reader.cancel();
});

test('a reservation whose release never ran frees its slot once it is older than the expiry', async () => {
  const limiter = createRealtimeLimiter({ perContext: 1, perClientIp: 10, perProcess: 10 }, { expireMs: 50 });
  assert.ok(limiter.reserve('c', 'a'));
  assert.strictEqual(limiter.reserve('c', 'a'), undefined);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const again = limiter.reserve('c', 'a');
  assert.ok(again, 'the abandoned reservation expired');
  again!();
  assert.deepEqual(limiter.counts(), { total: 0, contexts: 0, addresses: 0 });
  const kept = createRealtimeLimiter({ perContext: 1, perClientIp: 10, perProcess: 10 });
  assert.ok(kept.reserve('c', 'a'));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.strictEqual(kept.reserve('c', 'a'), undefined, 'without an expiry a reservation holds until released');
});
