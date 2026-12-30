// Runs only in workerd (scripts/workers-tests.mjs): the Workers relay with real WebSocketPair sockets, against an
// upstream that answers its own 101 through the send port, as a service binding does.
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createBff } from './index.ts';
import { createNotifications, notificationRoutes } from './notifications.ts';
import { createPresence, presenceRoutes } from './presence.ts';
import { relayWorkersSockets, workersQueuedBytes, type WorkersSocket } from '../../tasselli-bff/src/internal/realtime-relay.ts';
import { createRealtime, realtimeSignedOutReason } from './realtime.ts';
import { memoryContextStore, requestEvent, tasselliSessionResponse } from './testing.ts';

interface Socket {
  readyState: number;
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
}
const Pair = (globalThis as unknown as { WebSocketPair: new () => Record<'0' | '1', Socket> }).WebSocketPair;

const configWith = (forwardPublicOrigin?: boolean) =>
  defineBffConfig(
    () => ({ publicOrigin: 'https://app.example', backendBinding: 'BACKEND', backendOrigin: 'https://api.example', forwardPublicOrigin, bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey: 'q'.padEnd(43, '01234') }),
    { sealedContext: true, contextStore: 'shared' },
  );
const config = configWith();
const prefix = '__Host-tasselli-';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(answer: 'socket' | 'protocol' | 'redirect' | number | (() => Response) = 'socket', used = config) {
  const upstreamRequests: Request[] = [];
  const server: Socket[] = [];
  const binding = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/auth/session/browser/logout') return tasselliSessionResponse(null);
      upstreamRequests.push(request);
      if (answer === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/hubs/notices' } });
      if (typeof answer === 'function') return answer();
      if (typeof answer === 'number') return new Response('Kestrel detail', { status: answer, headers: { server: 'Kestrel', 'set-cookie': 'leak=1', location: 'https://api.example/x' } });
      const pair = new Pair();
      pair[1].accept();
      server.push(pair[1]);
      const headers: Record<string, string> = { server: 'Kestrel' };
      if (answer === 'protocol') headers['sec-websocket-protocol'] = 'chosen-by-backend';
      return new Response(null, { status: 101, webSocket: pair[0], headers } as ResponseInit);
    },
  };
  const bff = createBff({ config: used, store: memoryContextStore(), routes: [...notificationRoutes(), ...presenceRoutes()], bindings: () => ({ BACKEND: binding }) });
  const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], limits: { messageBytes: 64 } });
  return { bff, realtime, upstreamRequests, server };
}

async function signedInBrowser(bff: ReturnType<typeof setup>['bff']) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  await bff.layer.withContext(event, async (context) => {
    const later = Date.now() + 300_000;
    context.cookies = {
      [`${prefix}access`]: { value: 'a1', expiresAt: later, path: '/' },
      [`${prefix}refresh`]: { value: 'r1', expiresAt: later, path: '/' },
      [`${prefix}client`]: { value: 'binding-1', expiresAt: later, path: '/' },
    };
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
  });
  return event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
}

function upgrade(id: string) {
  return requestEvent({
    url: 'https://app.example/realtime/notices',
    headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', 'sec-websocket-extensions': 'permessage-deflate', origin: 'https://app.example' },
    cookies: { '__Host-app-context': id },
  });
}

function collect(socket: Socket) {
  const seen = { messages: [] as unknown[], closed: undefined as [number | undefined, string | undefined] | undefined };
  socket.addEventListener('message', (event) => void seen.messages.push(event.data));
  socket.addEventListener('close', (event) => void (seen.closed = [event.code, event.reason]));
  return seen;
}

test('the Workers relay answers its own 101 and relays through the binding, without the browser key or extensions upstream', async () => {
  const { bff, realtime, upstreamRequests, server } = setup();
  const id = await signedInBrowser(bff);
  const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
  assert.strictEqual(response.status, 101);
  assert.isNull(response.headers.get('server'), 'no backend header reaches the browser');
  assert.match(response.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  const sent = upstreamRequests[0]!;
  assert.strictEqual(new URL(sent.url).pathname, '/hubs/notices');
  assert.isNull(sent.headers.get('sec-websocket-extensions'));
  assert.isNull(sent.headers.get('sec-websocket-key'));
  assert.include(sent.headers.get('cookie') ?? '', `${prefix}access=a1`);
  assert.strictEqual(sent.headers.get('origin'), 'https://app.example');

  const browser = (response as Response & { webSocket: Socket }).webSocket;
  browser.accept();
  const toBrowser = collect(browser);
  const toBackend = collect(server[0]!);
  browser.send('{"protocol":"json","version":1}\u001e');
  server[0]!.send('{}\u001e');
  await sleep(20);
  assert.deepEqual([toBackend.messages, toBrowser.messages], [['{"protocol":"json","version":1}\u001e'], ['{}\u001e']]);
  browser.send('x'.repeat(65));
  await sleep(20);
  assert.deepEqual(toBrowser.closed, [1009, 'Bff.MessageTooBig']);
  // The backend still talks after the browser leg closed: nothing is sent, nothing throws.
  if (server[0]!.readyState === 1) server[0]!.send('late');
  await sleep(20);
  assert.deepEqual(toBrowser.messages, ['{}\u001e']);
});

test('a sign-out in the same isolate closes the relay with 1008 and the BFF reason', async () => {
  const { bff, realtime } = setup();
  const id = await signedInBrowser(bff);
  const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
  const browser = (response as Response & { webSocket: Socket }).webSocket;
  browser.accept();
  const seen = collect(browser);
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  await sleep(1_100);
  assert.deepEqual(seen.closed, [1008, realtimeSignedOutReason]);
});

test('a refused upstream handshake on Workers answers the mapped code and nothing of the backend', async () => {
  const { bff, realtime } = setup(403);
  const id = await signedInBrowser(bff);
  const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
  assert.strictEqual(response.status, 403);
  const text = await response.text();
  assert.strictEqual((JSON.parse(text) as { code: string }).code, 'Bff.Forbidden');
  assert.notInclude(text, 'Kestrel');
  for (const name of ['server', 'set-cookie', 'location']) assert.isNull(response.headers.get(name), name);
});

test('an upstream handshake the access policy refuses keeps its code on Workers, and a body that does not end is given up', async () => {
  const endless = () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{"code":"Authentication.AccessDenied"')) }), { status: 403 });
  for (const [answer, status, code] of [
    [() => tasselliSessionResponse({ code: 'Authentication.AccessDenied', traceId: 'a'.repeat(32) }, { status: 403 }), 403, 'Authentication.AccessDenied'],
    [() => tasselliSessionResponse({ code: 'Authentication.AccessPolicyUnavailable' }, { status: 503 }), 503, 'Authentication.AccessPolicyUnavailable'],
    [() => tasselliSessionResponse({ code: 'Authentication.SessionRestricted' }, { status: 403 }), 403, 'Bff.Forbidden'],
    [endless, 403, 'Bff.Forbidden'],
  ] as const) {
    const { bff, realtime } = setup(answer);
    const id = await signedInBrowser(bff);
    const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
    assert.deepEqual([response.status, ((await response.json()) as { code: string }).code], [status, code]);
  }
});

test('a refused handshake marks the place on Workers, and one that passes clears it', async () => {
  let refused = true;
  const { bff, realtime } = setup(() => {
    if (refused) return tasselliSessionResponse({ code: 'Authentication.AccessDenied', traceId: 'a'.repeat(32) }, { status: 403 });
    const pair = new Pair();
    pair[1].accept();
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  });
  const id = await signedInBrowser(bff);
  const connect = async () => (await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) })).status;
  const marked = () => bff.layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => 'accessRefused' in context);
  assert.deepEqual([await connect(), await marked()], [403, true]);
  refused = false;
  assert.deepEqual([await connect(), await marked()], [101, false]);
});

test('a hub 101 that names a subprotocol nobody asked for is refused', async () => {
  const { bff, realtime } = setup('protocol');
  const id = await signedInBrowser(bff);
  const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
  assert.strictEqual(response.status, 502);
  assert.strictEqual(((await response.json()) as { code: string }).code, 'Bff.InvalidBackendResponse');
});

test('a redirect from the backend is never followed: the handshake carries the BFF secret and the session cookies', async () => {
  const { bff, realtime, upstreamRequests } = setup('redirect');
  const id = await signedInBrowser(bff);
  const response = await realtime.handle({ event: upgrade(id), resolve: () => Promise.resolve(new Response('resolved')) });
  assert.strictEqual(response.status, 502);
  assert.strictEqual(((await response.json()) as { code: string }).code, 'Bff.InvalidBackendResponse');
  assert.isNull(response.headers.get('location'));
  assert.strictEqual(upstreamRequests.length, 1, 'one request, to the backend only');
  assert.strictEqual(upstreamRequests[0]!.redirect, 'manual');
});

test('the Workers relay carries any amount to a reader that keeps up, and ends a connection whose reader stopped', async () => {
  const message = 'x'.repeat(60_000);
  const relay = () => {
    const [hub, page] = [new Pair(), new Pair()];
    const ended: string[] = [];
    relayWorkersSockets(hub[0] as unknown as WorkersSocket, page[1] as unknown as WorkersSocket, { closeAt: Date.now() + 60_000, opened: () => undefined, ended: (cause) => void ended.push(cause) }, 65_536);
    hub[1].accept();
    return { hub: hub[1], page: page[0], ended };
  };
  // Three times the bound, in one burst.
  const count = Math.ceil((3 * workersQueuedBytes) / message.length);
  const reading = relay();
  const seen = collect(reading.page);
  reading.page.accept();
  for (let n = 0; n < count; n++) reading.hub.send(message);
  for (let turn = 0; turn < 100 && seen.messages.length < count; turn++) await sleep(10);
  assert.deepEqual([seen.messages.length, reading.ended], [count, []]);
  reading.page.close(1000, '');

  // Never accepted: nothing takes what the relay sends.
  const stopped = relay();
  const hub = collect(stopped.hub);
  for (let n = 0; n < count; n++) stopped.hub.send(message);
  for (let turn = 0; turn < 100 && !hub.closed; turn++) await sleep(10);
  assert.deepEqual([stopped.ended, hub.closed], [['limit'], [1013, 'Bff.ReaderTooSlow']]);
});

test('forwardPublicOrigin reaches the handshakes of the relay and of both streams, from the configuration alone', async () => {
  const claimed = { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example', 'x-forwarded-for': '1.2.3.4' };
  for (const [on, expected] of [[true, ['https', 'app.example', null]], [undefined, [null, null, null]]] as const) {
    const { bff, realtime, upstreamRequests } = setup(404, configWith(on));
    const id = await signedInBrowser(bff);
    const relayed = upgrade(id);
    for (const [name, value] of Object.entries(claimed)) relayed.request.headers.set(name, value);
    await realtime.handle({ event: relayed, resolve: () => Promise.resolve(new Response('resolved')) });
    const stream = (url: string, params = {}) => requestEvent({ url, params, headers: claimed, cookies: { '__Host-app-context': id } }) as never;
    await (await createNotifications(bff, { scope: () => 'company:42', stream: { enabled: true } }).stream(stream('https://app.example/api/notifications/stream'))).text();
    await (await createPresence(bff, { stream: { enabled: true } }).stream(stream('https://app.example/api/presence/order/8812/stream', { type: 'order', id: '8812' }))).text();
    assert.lengthOf(upstreamRequests, 3);
    for (const { headers } of upstreamRequests) assert.deepEqual([headers.get('x-forwarded-proto'), headers.get('x-forwarded-host'), headers.get('x-forwarded-for')], [...expected]);
  }
});
