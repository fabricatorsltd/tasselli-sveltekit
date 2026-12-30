import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { ContextStore, KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { identityListeners } from '../../tasselli-bff/src/internal/identity-listeners.ts';
import { createRealtimeLimiter, realtimeSessionChangedReason, relayWorkersSockets } from '../../tasselli-bff/src/internal/realtime-relay.ts';
import {
  createRealtime,
  realtimeSignedOutReason,
  realtimeDefaults,
  realtimeSinkKey,
  realtimeSinkVersion,
  type RealtimeAdmission,
  type RealtimeConnectResult,
  type RealtimeEndCause,
  type RealtimeOptions,
  type RealtimeProbeAnswer,
} from './realtime.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliAuthenticationState,
  tasselliGrantCookies,
  tasselliSessionErrorResponse,
  tasselliSessionGrant,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  tasselliErrorResponse,
  type TestRequestEvent,
} from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    traceSecret: 't'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

const prefix = '__Host-tasselli-';
const key = 'dGhlIHNhbXBsZSBub25jZQ==';
type Handler = Response | ((request: Request) => Response | Promise<Response>);

function countingStore() {
  const inner = memoryContextStore();
  const counts = { reads: 0, writes: 0 };
  const store: ContextStore & { counts: typeof counts; fail: boolean } = {
    counts,
    fail: false,
    read: (id) => (counts.reads++, inner.read(id)),
    write: async (id, sealed, version) => (counts.writes++, store.fail ? false : inner.write(id, sealed, version)),
    rotate: (from, to, sealed, version) => (counts.writes++, inner.rotate(from, to, sealed, version)),
    remove: (id) => inner.remove(id),
  };
  return store;
}

function setup(routes: Record<string, Handler[]> = {}, options: Partial<RealtimeOptions> = {}) {
  const store = countingStore();
  const fake = fakeSend(async (request) => {
    const route = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff({ config, store, send: fake.send });
  const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], ...options });
  return { bff, realtime, store, fake };
}

// A browser with a stored context: signed in unless `jar` says otherwise.
async function browser(bff: Bff<null>, jar: (context: KitContext<null>) => void = signedIn): Promise<string> {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  await bff.layer.withContext(event, async (context) => {
    jar(context);
  });
  return event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
}

// `null` signs in without an access expiry: a login without "remember me".
function signedIn(context: KitContext<null>, accessExpiresAt: number | null = Date.now() + 300_000) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', ...(accessExpiresAt === null ? {} : { expiresAt: accessExpiresAt }), path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
    [`${prefix}context`]: { value: 'scoped', expiresAt: Date.now() + 86_400_000, path: '/auth/session' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

// Bound to the backend, nobody signed in.
function bound(context: KitContext<null>) {
  context.cookies = { [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' } };
}

interface Sink {
  admissions: RealtimeAdmission[];
  status: number;
  code?: string;
  ends: Array<() => RealtimeEndCause>;
  during?: (admission: RealtimeAdmission) => Promise<void>;
}

function sink(status = 101, code?: string): Sink {
  return { admissions: [], status, code, ends: [] };
}

function upgrade(id: string | undefined, init: { sink?: Sink; headers?: Record<string, string>; url?: string; method?: string; clientAddress?: string } = {}): TestRequestEvent {
  const target = init.sink;
  const platform = target
    ? {
        req: {
          [realtimeSinkKey]: {
            version: realtimeSinkVersion,
            kind: 'upgrade',
            async connect(admission: RealtimeAdmission): Promise<RealtimeConnectResult> {
              target.admissions.push(admission);
              await target.during?.(admission);
              if (target.status === 101) admission.opened((cause) => target.ends.push(() => cause) && admission.ended(cause));
              return { status: target.status, ...(target.code === undefined ? {} : { code: target.code }) };
            },
          },
        },
      }
    : undefined;
  return requestEvent({
    url: init.url ?? 'https://app.example/realtime/notices',
    method: init.method ?? 'GET',
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': key,
      'sec-websocket-version': '13',
      origin: 'https://app.example',
      'user-agent': 'Browser/1.0',
      ...init.headers,
    },
    cookies: id === undefined ? {} : { '__Host-app-context': id },
    platform: platform as App.Platform,
    clientAddress: init.clientAddress ?? '203.0.113.10',
  });
}

const resolved = () => Promise.resolve(new Response('resolved'));
async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, code: text.startsWith('{') ? (JSON.parse(text) as { code: string }).code : text, retryAfter: response.headers.get('retry-after') };
}

const node = () => typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'function';

test('the gate refuses in order, and touches no context before the cookie check', async () => {
  const { bff, realtime, store } = setup();
  const id = await browser(bff);
  store.counts.reads = 0;
  const cases: Array<[string, TestRequestEvent, number, string]> = [
    ['method', upgrade(id, { sink: sink(), method: 'POST' }), 404, 'Bff.RouteRejected'],
    ['no upgrade header', upgrade(id, { sink: sink(), headers: { upgrade: '' } }), 404, 'Bff.RouteRejected'],
    ['bad key', upgrade(id, { sink: sink(), headers: { 'sec-websocket-key': 'short' } }), 404, 'Bff.RouteRejected'],
    ['bad version', upgrade(id, { sink: sink(), headers: { 'sec-websocket-version': '8' } }), 404, 'Bff.RouteRejected'],
    ['unknown hub', upgrade(id, { sink: sink(), url: 'https://app.example/realtime/other' }), 404, 'Bff.RouteRejected'],
    ['the prefix alone', upgrade(id, { sink: sink(), url: 'https://app.example/realtime' }), 404, 'Bff.RouteRejected'],
    ['a query', upgrade(id, { sink: sink(), url: 'https://app.example/realtime/notices?access_token=x' }), 404, 'Bff.RouteRejected'],
    ['a bare ?', upgrade(id, { sink: sink(), url: 'https://app.example/realtime/notices?' }), 404, 'Bff.RouteRejected'],
    ['wrong Origin', upgrade(id, { sink: sink(), headers: { origin: 'https://evil.example' } }), 403, 'Bff.CsrfRejected'],
    ['no Origin', upgrade(id, { sink: sink(), headers: { origin: '' } }), 403, 'Bff.CsrfRejected'],
    ['cross-site', upgrade(id, { sink: sink(), headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'Bff.CsrfRejected'],
    ['no context cookie', upgrade(undefined, { sink: sink() }), 401, 'Bff.SignInRequired'],
    ['a malformed context cookie', upgrade('short', { sink: sink() }), 401, 'Bff.SignInRequired'],
  ];
  for (const [name, event, status, code] of cases) {
    const seen = await answer(await realtime.handle({ event, resolve: resolved }));
    assert.deepEqual([seen.status, seen.code], [status, code], name);
  }
  assert.strictEqual(store.counts.reads, 0, 'no context was read for any refusal before the cookie check');

  const anonymous = await browser(bff, bound);
  const noSession = await answer(await realtime.handle({ event: upgrade(anonymous, { sink: sink() }), resolve: resolved }));
  assert.deepEqual([noSession.status, noSession.code], [401, 'Bff.SignInRequired']);
  assert.strictEqual((await realtime.handle({ event: upgrade(id, { url: 'https://app.example/other' }), resolve: resolved })).status, 200, 'other paths resolve');
  const wrongHost = await realtime.handle({ event: upgrade(id, { sink: sink(), headers: { host: 'evil.example' } }), resolve: resolved });
  assert.strictEqual(wrongHost.status, 421);
});

test('the gate never refreshes: a lapsed access credential answers 401 Bff.RefreshRequired and nothing is sent or stored', async () => {
  const { bff, realtime, fake, store } = setup();
  const id = await browser(bff, (context) => signedIn(context, Date.now() - 1));
  store.counts.writes = 0;
  const event = upgrade(id, { sink: sink() });
  const seen = await answer(await realtime.handle({ event, resolve: resolved }));
  assert.deepEqual([seen.status, seen.code], [401, 'Bff.RefreshRequired']);
  assert.strictEqual(fake.calls.length, 0, 'no refresh token is spent by an answer that could not store the grant');
  assert.deepEqual(event.cookieWrites, []);
  const kept = await bff.layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => [context.cookies[`${prefix}refresh`]?.value, context.refreshRetry]);
  assert.deepEqual(kept, ['r1', undefined], 'the session stays for prepare to refresh');
});

test('prepare: a refused refresh ends the session; a refresh conflict and a version race answer a retryable 409 and keep it', async () => {
  for (const [answerOf, status, code, ended] of [
    [() => tasselliSessionErrorResponse('Authentication.InvalidRefreshToken', { status: 401 }), 401, 'Bff.SessionExpired', true],
    [() => tasselliSessionErrorResponse('Authentication.RefreshSuperseded', { status: 409 }), 401, 'Bff.SessionExpired', true],
    [() => tasselliSessionErrorResponse('Authentication.InvalidRequest', { status: 400 }), 401, 'Bff.SessionExpired', true],
    [() => tasselliSessionErrorResponse('Authentication.RefreshConflict', { status: 409 }), 409, 'Authentication.RefreshConflict', false],
  ] as const) {
    const { bff, realtime } = setup({ 'POST /auth/session/browser/refresh': [answerOf()] });
    const id = await browser(bff, (context) => signedIn(context, Date.now() + 10_000));
    const seen = await answer(await realtime.prepare(prepareEvent(id, await tokenOf(bff, id)) as never));
    assert.deepEqual([seen.status, seen.code], [status, code], code);
    if (status === 409) assert.strictEqual(seen.retryAfter, '1');
    const refresh = await bff.layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.cookies[`${prefix}refresh`]?.value);
    assert.strictEqual(refresh === undefined, ended, `${code}: the session ${ended ? 'ended' : 'stays'}`);
  }

  const { bff, realtime, store } = setup({ 'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })] });
  const id = await browser(bff, (context) => signedIn(context, Date.now() + 10_000));
  const csrf = await tokenOf(bff, id);
  store.fail = true;
  const raced = await answer(await realtime.prepare(prepareEvent(id, csrf) as never));
  assert.deepEqual([raced.status, raced.code, raced.retryAfter], [409, 'Bff.ContextConflict', '1']);
});

test('the upstream handshake is built from scratch: Kit headers, the session cookies for the hub path, nothing of the browser', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff);
  const target = sink();
  const response = await realtime.handle({
    event: upgrade(id, {
      sink: target,
      headers: {
        cookie: `__Host-app-context=${id}; theirs=1`,
        authorization: 'Bearer browser',
        'x-forwarded-for': '198.51.100.1',
        forwarded: 'for=198.51.100.1',
        'sec-websocket-extensions': 'permessage-deflate',
        'sec-websocket-protocol': 'chat',
        'x-http-method-override': 'POST',
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      },
    }),
    resolve: resolved,
  });
  assert.strictEqual(response.status, 204, 'the relay took the socket');
  const admission = target.admissions[0]!;
  assert.strictEqual(admission.url, 'https://api.example/hubs/notices');
  assert.deepEqual(Object.keys(admission.headers).map((name) => name.toLowerCase()).sort(), [
    'connection',
    'cookie',
    'origin',
    'sec-websocket-key',
    'sec-websocket-version',
    'traceparent',
    'upgrade',
    'user-agent',
    'x-bff-client-ip',
    'x-bff-secret',
    'x-tasselli-trace-secret',
  ]);
  assert.strictEqual(admission.headers.Cookie, `${prefix}access=a1; ${prefix}client=binding-1`, 'the cookie scoped to /auth/session stays out');
  assert.strictEqual(admission.headers.Origin, 'https://app.example');
  assert.strictEqual(admission.headers['X-Bff-Secret'], 's'.padEnd(40, '01234'));
  assert.strictEqual(admission.headers['X-Bff-Client-IP'], '203.0.113.10');
  assert.strictEqual(admission.headers['Sec-WebSocket-Key'], key);
  assert.notMatch(admission.headers.traceparent!, /^00-0af7651916cd43dd8448eb211c80319c-/, 'a browser traceparent is not trusted by default');
  assert.notInclude(JSON.stringify(admission.headers), 'access_token');
  assert.isUndefined(admission.protocol, 'no subprotocol is accepted unless listed');
  target.ends.length = 0;
});

test('a listed subprotocol is the only one forwarded', async () => {
  const { bff, realtime } = setup({}, { protocols: ['signalr.v1'] });
  const id = await browser(bff);
  const target = sink();
  await realtime.handle({ event: upgrade(id, { sink: target, headers: { 'sec-websocket-protocol': 'chat, signalr.v1' } }), resolve: resolved });
  assert.strictEqual(target.admissions[0]!.protocol, 'signalr.v1');
  assert.strictEqual(target.admissions[0]!.headers['Sec-WebSocket-Protocol'], 'signalr.v1');
});

test('upstream answers other than 101 map to Kit codes and carry nothing of the backend', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff);
  for (const [status, code, mapped] of [
    [401, 'Bff.SessionExpired', 401],
    [403, 'Bff.Forbidden', 403],
    [404, 'Bff.RouteRejected', 404],
    [500, 'Bff.InvalidBackendResponse', 502],
    [302, 'Bff.InvalidBackendResponse', 502],
    [0, 'Bff.BackendUnavailable', 503],
  ] as const) {
    const response = await realtime.handle({ event: upgrade(id, { sink: sink(status) }), resolve: resolved });
    assert.deepEqual([response.status, (await answer(response.clone())).code], [mapped, code], String(status));
    assert.isNull(response.headers.get('location'));
    assert.isNull(response.headers.get('set-cookie'));
    assert.match(response.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  }
});

test('a handshake the access policy refuses keeps its code and status; no other backend code passes', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff);
  for (const [status, sent, code, mapped, source] of [
    [403, 'Authentication.AccessDenied', 'Authentication.AccessDenied', 403, 'backend'],
    [503, 'Authentication.AccessPolicyUnavailable', 'Authentication.AccessPolicyUnavailable', 503, 'backend'],
    [403, 'Authentication.SessionRestricted', 'Bff.Forbidden', 403, 'bff'],
    [403, 'Authentication.AccessPolicyUnavailable', 'Bff.Forbidden', 403, 'bff'],
    [503, 'Backend.Internal', 'Bff.InvalidBackendResponse', 502, 'bff'],
  ] as const) {
    const response = await realtime.handle({ event: upgrade(id, { sink: sink(status, sent) }), resolve: resolved });
    const body = (await response.json()) as { code: string; source: string };
    assert.deepEqual([response.status, body.code, body.source], [mapped, code, source], `${status} ${sent}`);
    assert.isNull(response.headers.get('set-cookie'));
  }
});

test('the gate admits a short-lived credential as it is, writes no cookie and releases the browser before the relay starts', async () => {
  const { bff, realtime, fake } = setup();
  const expiry = Date.now() + 10_000;
  const id = await browser(bff, (context) => signedIn(context, expiry));
  const target = sink();
  target.during = async () => {
    // Another request of the same browser that holds the lock: it must not wait for the socket.
    const write = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
    const done = bff.layer.withContext(write, async (context) => context.cookies[`${prefix}access`]?.value);
    const late = new Promise((resolve) => setTimeout(() => resolve('blocked'), 500));
    assert.strictEqual(await Promise.race([done, late]), 'a1', 'the lock is free');
  };
  const event = upgrade(id, { sink: target });
  assert.strictEqual((await realtime.handle({ event, resolve: resolved })).status, 204);
  assert.deepEqual(event.cookieWrites, [], 'the upgrade answer sets no cookie');
  assert.strictEqual(fake.calls.length, 0, 'no refresh');
  assert.strictEqual(target.admissions[0]!.closeAt, expiry + realtimeDefaults.closeGraceMs, 'the connection ends with the credential it has');
  target.ends.length = 0;
});

test('closeAt: the access expiry plus the grace, or the lifetime cap for a transient session', async () => {
  const { bff, realtime } = setup({}, { closeGraceMs: 1_000, maxLifetimeMs: 600_000 });
  const expiry = Date.now() + 200_000;
  const known = await browser(bff, (context) => signedIn(context, expiry));
  const transient = await browser(bff, (context) => signedIn(context, null));
  const first = sink();
  const second = sink();
  await realtime.handle({ event: upgrade(known, { sink: first }), resolve: resolved });
  await realtime.handle({ event: upgrade(transient, { sink: second }), resolve: resolved });
  assert.strictEqual(first.admissions[0]!.closeAt, expiry + 1_000);
  assert.approximately(second.admissions[0]!.closeAt, Date.now() + 600_000, 2_000);
});

test('on Node without the server wrapper the prefix answers 404 and nothing is sent upstream', async () => {
  // In workerd the same request relays through WebSocketPair (realtime.workers.test.ts).
  if (!node()) return;
  const { bff, realtime, fake, store } = setup();
  const id = await browser(bff);
  store.counts.reads = 0;
  const seen = await answer(await realtime.handle({ event: upgrade(id), resolve: resolved }));
  assert.deepEqual([seen.status, seen.code], [404, 'Bff.RouteRejected']);
  assert.strictEqual(fake.calls.length, 0);
  assert.strictEqual(store.counts.reads, 0);
});

test('the decided limits are the defaults: 6 per context, 30 per client address, 5000 per process, 45 s idle', () => {
  assert.deepEqual({ ...realtimeDefaults.limits, idle: realtimeDefaults.idleTimeoutMs }, { perContext: 6, perClientIp: 30, perProcess: 5_000, bufferedBytes: 1 << 20, messageBytes: 65_536, idle: 45_000 });
  const limiter = createRealtimeLimiter(realtimeDefaults.limits);
  const context = (index: number) => `c${index}`.padEnd(43, 'x');
  const address = (index: number) => `198.51.100.${index}`;
  const held: Array<() => void> = [];
  for (let index = 0; index < 6; index++) held.push(limiter.reserve(context(0), address(0))!);
  assert.isUndefined(limiter.reserve(context(0), address(1)), 'the seventh of one context');
  for (let index = 1; index < 25; index++) held.push(limiter.reserve(context(index), address(0))!);
  assert.isUndefined(limiter.reserve(context(99), address(0)), 'the 31st of one address');
  let index = 0;
  while (limiter.counts().total < 5_000) held.push(limiter.reserve(context(1_000 + index), address(1_000 + index++))!);
  assert.isUndefined(limiter.reserve(context(9_999), address(9_999)), 'the 5001st of the process');
  for (const release of held) release();
  held[0]!();
  assert.deepEqual(limiter.counts(), { total: 0, contexts: 0, addresses: 0 }, 'every reservation released once');
});

test('the limits apply per gate as defaults and as overrides, and every refusal after the reservation releases it', async () => {
  const defaults = setup();
  const opened = await browser(defaults.bff);
  const held: Sink[] = [];
  for (let index = 0; index < 6; index++) {
    const target = sink();
    held.push(target);
    assert.strictEqual((await defaults.realtime.handle({ event: upgrade(opened, { sink: target }), resolve: resolved })).status, 204);
  }
  const seventh = await answer(await defaults.realtime.handle({ event: upgrade(opened, { sink: sink() }), resolve: resolved }));
  assert.deepEqual([seventh.status, seventh.code, seventh.retryAfter], [429, 'Bff.RateLimited', '10']);
  for (const target of held) target.admissions[0]!.ended('browser');
  assert.strictEqual((await defaults.realtime.handle({ event: upgrade(opened, { sink: sink(500) }), resolve: resolved })).status, 502);
  for (let index = 0; index < 6; index++) {
    assert.strictEqual((await defaults.realtime.handle({ event: upgrade(opened, { sink: sink(401) }), resolve: resolved })).status, 401, 'a refused upstream releases its place');
  }
  assert.strictEqual((await defaults.realtime.handle({ event: upgrade(opened, { sink: sink() }), resolve: resolved })).status, 204, 'nothing leaked');

  const custom = setup({}, { limits: { perContext: 2, perClientIp: 3 }, idleTimeoutMs: 60_000 });
  const first = await browser(custom.bff);
  const second = await browser(custom.bff);
  const statuses: number[] = [];
  for (const id of [first, first, first, second, second]) statuses.push((await custom.realtime.handle({ event: upgrade(id, { sink: sink() }), resolve: resolved })).status);
  assert.deepEqual(statuses, [204, 204, 429, 204, 429], 'two per context, three per address');
  const target = sink();
  await custom.realtime.handle({ event: upgrade(second, { sink: target, clientAddress: '198.51.100.7' }), resolve: resolved });
  assert.strictEqual(target.admissions[0]!.idleTimeoutMs, 60_000);
  assert.throws(() => createRealtime(custom.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], idleTimeoutMs: 30_000 }), TypeError, /idleTimeoutMs/);
  assert.throws(() => createRealtime(custom.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], limits: { perProcess: 0 } }), TypeError, /perProcess/);
});

test('the cap per client address counts an IPv6 client under its /64 network, and the hub gets one IP address or none', async () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  try {
    const { bff, realtime } = setup({}, { limits: { perClientIp: 2 } });
    const id = await browser(bff);
    const open = async (clientAddress: string) => {
      const target = sink();
      const { status } = await realtime.handle({ event: upgrade(id, { sink: target, clientAddress }), resolve: resolved });
      const headers = target.admissions[0]?.headers;
      target.admissions[0]?.ended('browser');
      return { status, target, header: headers?.['X-Bff-Client-IP'] };
    };
    const hold = async (clientAddress: string) => (await realtime.handle({ event: upgrade(id, { sink: sink(), clientAddress }), resolve: resolved })).status;
    assert.deepEqual([await hold('2001:db8:1:2::1'), await hold('[2001:DB8:1:2:ffff::9]:443'), await hold('2001:db8:1:2::3')], [204, 204, 429]);
    assert.strictEqual(await hold('2001:db8:1:3::1'), 204, 'another network');
    assert.deepEqual([await hold('198.51.100.7'), await hold('::ffff:198.51.100.7'), await hold('198.51.100.7:50123')], [204, 204, 429]);

    assert.strictEqual((await open('198.51.100.8:50123')).header, '198.51.100.8');
    assert.deepEqual(logged, []);
    const list = await open('198.51.100.8, 192.0.2.1');
    assert.deepEqual([list.status, list.header], [204, undefined]);
    assert.strictEqual((await open('192.0.2.1, 198.51.100.8')).status, 204);
    assert.strictEqual(logged.length, 1);
    assert.match(logged[0]!, /^\[address\]/);
  } finally {
    console.warn = original;
  }
});

test('identity events end the connections the browser opened, under the id it presented', async () => {
  const { bff, realtime } = setup({ 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  const id = await browser(bff);
  const other = await browser(bff);
  const mine = sink();
  const theirs = sink();
  await realtime.handle({ event: upgrade(id, { sink: mine }), resolve: resolved });
  await realtime.handle({ event: upgrade(id, { sink: mine }), resolve: resolved });
  await realtime.handle({ event: upgrade(other, { sink: theirs }), resolve: resolved });
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  assert.deepEqual(mine.ends.map((end) => end()), ['signOut', 'signOut'], 'both of this browser');
  assert.deepEqual(theirs.ends, [], 'another browser keeps its connection');
});

test('a sign-in on the same browser ends its connections with their own cause, not as a sign-out', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff);
  const target = sink();
  await realtime.handle({ event: upgrade(id, { sink: target }), resolve: resolved });
  const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
  const listeners = identityListeners.get(bff.session)!;
  await bff.layer.withContext(event, async (context) => {
    for (const listener of listeners) listener(event, context as never, 'signIn', {});
  });
  assert.deepEqual(target.ends.map((end) => end()), ['signIn']);
});

test('a sign-out while the handshake is in flight ends the connection as soon as it opens', async () => {
  const { bff, realtime } = setup({ 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  const id = await browser(bff);
  const racing = sink();
  racing.during = async () => {
    const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } });
    await bff.layer.withContext(event, (context) => bff.session.signOut(event, context));
  };
  assert.strictEqual((await realtime.handle({ event: upgrade(id, { sink: racing }), resolve: resolved })).status, 204);
  assert.deepEqual(racing.ends.map((end) => end()), ['signOut']);
});

test('the start-up probe is answered before anything else, with the prefix, the hubs and customSend', async () => {
  const { realtime } = setup();
  let seen: RealtimeProbeAnswer | undefined;
  const event = requestEvent({ url: 'https://whatever.invalid/__probe', platform: { req: { [realtimeSinkKey]: { version: realtimeSinkVersion, kind: 'probe', answer: (info: RealtimeProbeAnswer) => (seen = info) } } } as App.Platform });
  assert.strictEqual((await realtime.handle({ event, resolve: resolved })).status, 204);
  assert.deepEqual(seen, { version: realtimeSinkVersion, prefix: '/realtime', hubs: ['notices'], customSend: true });
});

test('createRealtime checks its options and the customSend declaration', () => {
  const { bff } = setup();
  const hubs = [{ name: 'notices', path: '/hubs/notices' }];
  assert.throws(() => createRealtime(bff, { hubs, customSend: false }), TypeError, /customSend is true/);
  assert.throws(() => createRealtime(bff, { hubs: [] }), TypeError);
  assert.throws(() => createRealtime(bff, { hubs: [{ name: 'Notices', path: '/hubs/x' }] }), TypeError);
  assert.throws(() => createRealtime(bff, { hubs: [...hubs, ...hubs] }), TypeError, /twice/);
  assert.throws(() => createRealtime(bff, { hubs: [{ name: 'a', path: '/hubs/../x' }] }), TypeError);
  assert.throws(() => createRealtime(bff, { hubs, prefix: '/realtime/' }), TypeError);
  assert.throws(() => createRealtime({} as Bff<null>, { hubs }), TypeError);
  const plain = createBff({ config, store: memoryContextStore() });
  assert.throws(() => createRealtime(plain, { hubs, customSend: true }), TypeError, /customSend is false/);
});

// The prepare request the client helper sends before every connect.
function prepareEvent(id: string, csrf: string | undefined, body?: unknown): TestRequestEvent {
  return requestEvent({
    url: 'https://app.example/api/realtime/prepare',
    method: 'POST',
    headers: { origin: 'https://app.example', ...(csrf ? { 'x-app-csrf': csrf } : {}), 'content-type': 'application/json' },
    cookies: { '__Host-app-context': id },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

async function tokenOf(bff: Bff<null>, id: string) {
  const event = requestEvent({ cookies: { '__Host-app-context': id } });
  return bff.layer.withContext(event, (context) => bff.layer.csrfToken(event, context));
}

test('prepare needs the CSRF token and answers the access expiry, refreshing only below minAccessMs', async () => {
  const { bff, realtime, fake } = setup({ 'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ accessMaxAge: 600 }) })] });
  const expiry = Date.now() + 300_000;
  const id = await browser(bff, (context) => signedIn(context, expiry));
  const csrf = await tokenOf(bff, id);
  assert.deepEqual(await answer(await realtime.prepare(prepareEvent(id, undefined) as never)), { status: 403, code: 'Bff.CsrfRejected', retryAfter: null });
  const fresh = await realtime.prepare(prepareEvent(id, csrf) as never);
  assert.deepEqual([fresh.status, await fresh.json()], [200, { expiresAt: expiry }]);
  assert.strictEqual(fake.calls.length, 0, 'nothing sent while the credential has time left');
  const low = await browser(bff, (context) => signedIn(context, Date.now() + 10_000));
  const renewed = (await (await realtime.prepare(prepareEvent(low, await tokenOf(bff, low)) as never)).json()) as { expiresAt: number };
  assert.approximately(renewed.expiresAt, Date.now() + 600_000, 5_000);
  const transient = await browser(bff, (context) => signedIn(context, null));
  assert.deepEqual(await (await realtime.prepare(prepareEvent(transient, await tokenOf(bff, transient)) as never)).json(), { expiresAt: null }, 'Infinity is not JSON');
  const anonymous = await browser(bff, bound);
  assert.deepEqual((await answer(await realtime.prepare(prepareEvent(anonymous, await tokenOf(bff, anonymous)) as never))).code, 'Bff.SignInRequired');
  assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf, { verify: 'yes' }) as never)).status, 400);
});

test('prepare reads its body only for an admitted write, and at most 1 KiB of it', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff, (context) => signedIn(context, Date.now() + 300_000));
  const csrf = await tokenOf(bff, id);
  const send = async (token: string | undefined, { chunks = 100_000, headers = {} }: { chunks?: number; headers?: Record<string, string> } = {}) => {
    let read = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => (read++ < chunks ? controller.enqueue(new TextEncoder().encode(' '.repeat(64))) : controller.close()) }, { highWaterMark: 0 });
    const event = prepareEvent(id, token);
    const request = new Request(event.request.url, { method: 'POST', headers: { ...Object.fromEntries(event.request.headers), ...headers }, body, duplex: 'half' } as RequestInit);
    const { status, code } = await answer(await realtime.prepare({ ...event, request } as never));
    return { status, code, read };
  };
  assert.deepEqual(await send(undefined), { status: 403, code: 'Bff.CsrfRejected', read: 0 });
  assert.deepEqual(await send(csrf, { headers: { origin: 'https://other.example' } }), { status: 403, code: 'Bff.CsrfRejected', read: 0 });
  assert.deepEqual(await send(csrf), { status: 413, code: 'Bff.InputTooLarge', read: 17 });
  assert.deepEqual(await send(csrf, { headers: { 'content-length': '6400000' } }), { status: 413, code: 'Bff.InputTooLarge', read: 0 });
  // No content type is asked of it, as before.
  const plain = prepareEvent(id, csrf);
  const headers = new Headers(plain.request.headers);
  headers.set('content-type', 'text/plain');
  const ok = await realtime.prepare({ ...plain, request: new Request(plain.request.url, { method: 'POST', headers, body: '{"verify":false}' }) } as never);
  assert.strictEqual(ok.status, 200);
});

test('an unexpected failure logs its class and place with the trace id, never its message', async () => {
  const { bff, realtime } = setup();
  const id = await browser(bff);
  const csrf = await tokenOf(bff, id);
  const failure = () => new RangeError('__Host-tasselli-access=private');
  const broken = sink();
  broken.during = () => Promise.reject(failure());
  const prepare = prepareEvent(id, csrf);
  const body = new ReadableStream<Uint8Array>({ pull: () => Promise.reject(failure()) }, { highWaterMark: 0 });
  const original = console.error;
  const logged: unknown[][] = [];
  console.error = (...values: unknown[]) => void logged.push(values);
  try {
    const answers = [
      await realtime.handle({ event: { ...upgrade(id, { sink: sink() }), getClientAddress: () => { throw failure(); } }, resolve: resolved }),
      await realtime.handle({ event: upgrade(id, { sink: broken }), resolve: resolved }),
      await realtime.prepare({ ...prepare, request: new Request(prepare.request.url, { method: 'POST', headers: prepare.request.headers, body, duplex: 'half' } as RequestInit) } as never),
    ];
    assert.deepEqual(answers.map(({ status }) => status), [500, 500, 500]);
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged.map((values) => values.length), [1, 1, 1]);
  const lines = logged.map(([line]) => String(line));
  assert.deepEqual(lines.map((line) => /^\[trace \w+\] (Realtime \w+ failed: RangeError)(?: at [\w@.+~/-]+:\d+:\d+)?$/.exec(line)?.[1]), ['gate', 'relay', 'prepare'].map((what) => `Realtime ${what} failed: RangeError`));
});

test('a verified prepare reads the state once for a live session, and ends a session revoked on the backend', async () => {
  const revoked = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { bff, realtime, fake } = setup({
    'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState()), revoked()],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidRefreshToken', { status: 401 })],
  });
  const id = await browser(bff);
  const csrf = await tokenOf(bff, id);
  assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never)).status, 200);
  assert.deepEqual(fake.calls.map((request) => new URL(request.url).pathname), ['/auth/identity/state'], 'one state read, no refresh');
  const seen = await answer(await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never));
  assert.deepEqual([seen.status, seen.code], [401, 'Bff.SessionExpired'], 'the access cookie had time left; the state read proved the session gone');
});

test('a verified prepare the access policy refuses answers its code, refreshes nothing and leaves the session working', async () => {
  for (const [code, status] of [['Authentication.AccessDenied', 403], ['Authentication.AccessPolicyUnavailable', 503]] as const) {
    const { bff, realtime, fake } = setup({ 'GET /auth/identity/state': [tasselliSessionErrorResponse(code, { status }), tasselliSuccessResponse(tasselliAuthenticationState())] });
    const id = await browser(bff);
    const csrf = await tokenOf(bff, id);
    const refused = await answer(await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never));
    assert.deepEqual([refused.status, refused.code], [status, code]);
    assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never)).status, 200);
    assert.deepEqual(fake.calls.map((request) => new URL(request.url).pathname), ['/auth/identity/state', '/auth/identity/state']);
  }
});

test('once the access policy refused the place, prepare answers its code instead of renewing the session, until the person renews it', async () => {
  const refused = () => tasselliSessionErrorResponse('Authentication.AccessDenied', { status: 403 });
  const grant = () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() });
  const age = (bff: Bff<null>, id: string, leftMs: number) =>
    bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': id } }), async (context) => {
      context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs;
    });
  for (const by of ['prepare', 'gate'] as const) {
    const { bff, realtime, fake } = setup({ 'GET /auth/identity/state': [...(by === 'prepare' ? [refused()] : []), tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), tasselliSuccessResponse(tasselliAuthenticationState())], 'POST /auth/session/browser/refresh': [grant()] });
    const id = await browser(bff);
    const csrf = await tokenOf(bff, id);
    if (by === 'prepare') assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never)).status, 403);
    else {
      const event = upgrade(id, { sink: sink(403, 'Authentication.AccessDenied') });
      assert.strictEqual((await realtime.handle({ event, resolve: resolved })).status, 403);
      assert.deepEqual(event.cookieWrites, []);
    }
    const before = fake.calls.length;
    for (const leftMs of [20_000, -1_000]) {
      await age(bff, id, leftMs);
      for (const body of [undefined, { verify: true }]) {
        const seen = await answer(await realtime.prepare(prepareEvent(id, csrf, body) as never));
        assert.deepEqual([seen.status, seen.code], [403, 'Authentication.AccessDenied'], `${by} ${leftMs}`);
      }
    }
    assert.strictEqual(fake.calls.length, before, 'nothing sent');
    const page = requestEvent({ url: 'https://app.example/page', cookies: { '__Host-app-context': id } });
    await bff.layer.withContext(page, (context) => bff.session.currentAuth(page, context));
    assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf) as never)).status, 200, by);
  }
});

test("a verified prepare with verify: 'refresh' holds back after a refused handshake, and a handshake that passes lets it renew again", async () => {
  const { bff, realtime, fake } = setup({ 'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })] }, { verify: 'refresh' });
  const id = await browser(bff);
  const csrf = await tokenOf(bff, id);
  const connect = async (target: Sink) => (await realtime.handle({ event: upgrade(id, { sink: target }), resolve: resolved })).status;
  assert.strictEqual(await connect(sink(403, 'Authentication.AccessDenied')), 403);
  assert.strictEqual((await answer(await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never))).code, 'Authentication.AccessDenied');
  assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf) as never)).status, 200, 'nothing to renew: the handshake asks the host');
  assert.strictEqual(fake.calls.length, 0);
  assert.strictEqual(await connect(sink()), 204);
  assert.strictEqual((await realtime.prepare(prepareEvent(id, csrf, { verify: true }) as never)).status, 200);
  assert.strictEqual(fake.calls.length, 1);
});

test("prepare with verify: 'refresh' ends a revoked session on a backend without the state route", async () => {
  const { bff, realtime, fake } = setup({ 'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidRefreshToken', { status: 401 })] }, { verify: 'refresh' });
  const id = await browser(bff);
  const seen = await answer(await realtime.prepare(prepareEvent(id, await tokenOf(bff, id), { verify: true }) as never));
  assert.deepEqual([seen.status, seen.code], [401, 'Bff.SessionExpired']);
  assert.deepEqual(fake.calls.map((request) => new URL(request.url).pathname), ['/auth/session/browser/refresh']);
});

test('the place of a request that never ended is free again after the longest life of a connection, and not before', async () => {
  const { bff, realtime } = setup({}, { limits: { perContext: 1 }, handshakeTimeoutMs: 10_000, maxLifetimeMs: 100_000 });
  const id = await browser(bff);
  const dropped = sink();
  let reached!: () => void;
  const connecting = new Promise<void>((resolve) => (reached = resolve));
  dropped.during = () => (reached(), new Promise<void>(() => undefined));
  void realtime.handle({ event: upgrade(id, { sink: dropped }), resolve: resolved });
  await connecting;
  const clock = Date.now;
  const connect = async (later: number) => {
    Date.now = () => clock() + later;
    try {
      return (await realtime.handle({ event: upgrade(id, { sink: sink() }), resolve: resolved })).status;
    } finally {
      Date.now = clock;
    }
  };
  assert.deepEqual([await connect(170_000), await connect(181_000)], [429, 204]);
  dropped.admissions[0]!.ended('upstream');
  assert.strictEqual(await connect(181_000), 429, 'the late end of the dropped one frees nothing twice');
});

test('an unexpected failure in the gate answers 500 without detail and releases its place', async () => {
  const { bff, realtime } = setup({}, { limits: { perContext: 1 } });
  const id = await browser(bff);
  const original = console.error;
  console.error = () => undefined;
  try {
    const broken = sink();
    broken.during = () => Promise.reject(new Error('relay exploded'));
    const seen = await answer(await realtime.handle({ event: upgrade(id, { sink: broken }), resolve: resolved }));
    assert.deepEqual([seen.status, seen.code], [500, 'Bff.Unexpected']);
  } finally {
    console.error = original;
  }
  assert.strictEqual((await realtime.handle({ event: upgrade(id, { sink: sink() }), resolve: resolved })).status, 204);
});


// A socket of the Workers relay, in memory: sending on a closed socket throws, as workerd does.
function fakeSocket() {
  const listeners: Record<string, Array<(event: never) => void>> = {};
  const socket = {
    readyState: 0,
    sent: [] as unknown[],
    closed: undefined as [number, string] | undefined,
    accept() {
      socket.readyState = 1;
    },
    send(data: unknown) {
      if (socket.readyState !== 1) throw new TypeError("Can't call WebSocket send() after close().");
      socket.sent.push(data);
    },
    close(code: number, reason: string) {
      if (socket.readyState !== 1) throw new TypeError('already closed');
      socket.readyState = 3;
      socket.closed = [code, reason];
    },
    addEventListener(type: string, listener: (event: never) => void) {
      (listeners[type] ??= []).push(listener);
    },
    emit(type: string, event: unknown) {
      for (const listener of listeners[type] ?? []) listener(event as never);
    },
  };
  return socket;
}

test('Workers relay: what waits for a reader that does not keep up is bounded in each direction, a message for an idle one never', () => {
  for (const direction of ['up', 'down'] as const) {
    const [upstream, browser] = [fakeSocket(), fakeSocket()];
    const [from, to] = direction === 'up' ? [browser, upstream] : [upstream, browser];
    const ended: RealtimeEndCause[] = [];
    relayWorkersSockets(upstream, browser, { closeAt: Date.now() + 60_000, opened: () => undefined, ended: (cause) => void ended.push(cause) }, 16, 20);
    const queue = (bytes: number | undefined) => Object.assign(to, { bufferedAmount: bytes });
    queue(0);
    from.emit('message', { data: 'x'.repeat(16) });
    queue(10);
    from.emit('message', { data: 'x'.repeat(10) });
    from.emit('message', { data: '' });
    assert.deepEqual([to.sent.length, ended], [2, []], 'up to the bound, and an empty message is left out');
    from.emit('message', { data: 'x'.repeat(11) });
    assert.deepEqual([to.sent.length, ended, browser.closed, upstream.closed], [2, ['limit'], [1013, 'Bff.ReaderTooSlow'], [1013, 'Bff.ReaderTooSlow']]);
  }
  // A runtime that does not count: as before.
  const { upstream, browser, ended } = relayed();
  for (let n = 0; n < 100; n++) browser.emit('message', { data: 'x'.repeat(16) });
  assert.deepEqual([upstream.sent.length, ended], [100, []]);
});

function relayed(closeAt = Date.now() + 60_000) {
  const upstream = fakeSocket();
  const browser = fakeSocket();
  const ended: string[] = [];
  let end: ((cause: RealtimeEndCause) => void) | undefined;
  relayWorkersSockets(upstream, browser, { closeAt, opened: (fn) => void (end = fn), ended: (cause, bytes) => void ended.push(`${cause} ${bytes?.up ?? 0}/${bytes?.down ?? 0}`) }, 16);
  return { upstream, browser, ended, end: (cause: RealtimeEndCause) => end!(cause) };
}

test('Workers relay: messages pass both ways; a message after the other side closed sends nothing and throws nothing', () => {
  const { upstream, browser, ended } = relayed();
  browser.emit('message', { data: 'hello' });
  upstream.emit('message', { data: '{}' });
  assert.deepEqual([upstream.sent, browser.sent], [['hello'], ['{}']]);
  browser.readyState = 3;
  browser.emit('close', { code: 1000, reason: '' });
  assert.deepEqual(upstream.closed, [1000, '']);
  upstream.emit('message', { data: 'late' });
  browser.emit('message', { data: 'late' });
  assert.deepEqual(browser.sent, ['{}'], 'nothing sent after the close');
  assert.deepEqual(ended, ['browser 5/2']);
});

test('Workers relay: the message cap closes 1009, a sign-out 1008 with the BFF reason, the backend close passes through', () => {
  const capped = relayed();
  capped.browser.emit('message', { data: 'x'.repeat(17) });
  assert.deepEqual([capped.browser.closed, capped.upstream.closed, capped.ended], [[1009, 'Bff.MessageTooBig'], [1009, 'Bff.MessageTooBig'], ['limit 0/0']]);
  const signedOut = relayed();
  signedOut.end('signOut');
  assert.isUndefined(signedOut.browser.closed, 'another request only marks the connection');
  signedOut.upstream.emit('message', { data: 'next' });
  assert.deepEqual([signedOut.browser.closed, signedOut.browser.sent, signedOut.ended], [[1008, realtimeSignedOutReason], [], ['signOut 0/0']]);
  signedOut.end('signOut');
  signedOut.upstream.emit('message', { data: 'later' });
  assert.deepEqual(signedOut.ended, ['signOut 0/0'], 'ended once');
  const revoked = relayed();
  revoked.upstream.readyState = 3;
  revoked.upstream.emit('close', { code: 1008, reason: 'Authentication.SessionRevoked' });
  assert.deepEqual([revoked.browser.closed, revoked.ended], [[1008, 'Authentication.SessionRevoked'], ['upstream 0/0']]);
  const binary = relayed();
  binary.browser.emit('message', { data: new ArrayBuffer(4) });
  assert.deepEqual([binary.browser.closed, binary.upstream.sent, binary.ended], [[1003, 'Bff.BinaryRefused'], [], ['limit 0/0']]);
  binary.upstream.emit('message', { data: 'late' });
  const changed = relayed();
  changed.end('signIn');
  changed.upstream.emit('message', { data: 'next' });
  assert.deepEqual(changed.browser.closed, [1008, realtimeSessionChangedReason], 'the helper reconnects on it');
  const reserved = relayed();
  reserved.upstream.readyState = 3;
  reserved.upstream.emit('close', { code: 1006, reason: '' });
  assert.deepEqual(reserved.browser.closed, [1000, ''], 'a reserved code is not sent');
  const expired = relayed(Date.now() - 1);
  expired.browser.emit('message', { data: 'x' });
  assert.deepEqual([expired.browser.closed, expired.upstream.sent], [[1001, 'Bff.ConnectionExpired'], []]);
});

test('Workers relay: its own periodic check closes a marked connection without any message', async () => {
  const quiet = relayed();
  quiet.end('signOut');
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.deepEqual([quiet.browser.closed, quiet.upstream.closed, quiet.ended], [[1008, realtimeSignedOutReason], [1008, realtimeSignedOutReason], ['signOut 0/0']]);
});
