import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliCookie,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliSessionContext,
  tasselliSessionGrant,
  tasselliSessionInfo,
  tasselliSessionResponse,
  tasselliSuccessResponse,
} from './testing.ts';
import { AppError, createTransport, type NotDispatched, type RouteMatcher, type TransportOptions, type UpstreamObservation } from './transport.ts';
import type { Trace } from './trace.ts';
import { retryUndispatchedElevation } from '../../tasselli-bff/src/internal/send.ts';

const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  traceSecret: 't'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
}));

const routes: RouteMatcher[] = [
  { method: 'GET', path: /^\/orders$/, query: /^\?q=[a-z0-9-]{1,64}$/, name: 'orders.list' },
  { method: 'GET', path: /^\/orders\/[a-z0-9-]{1,64}$/, name: 'orders.read' },
  { method: 'POST', path: /^\/orders$/, idempotent: true, name: 'orders.create' },
  { method: 'GET', path: /^\/plain$/ },
  { method: 'GET', path: /^\/begin$/, redirect: true, name: 'begin' },
  { method: 'GET', path: /^\/moved$/, name: 'moved' },
];

const trace: Trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };
const allowed = ['route', 'operation', 'method', 'status', 'outcome', 'durationMs', 'errorCode', 'traceId', 'spanId', 'backendTraceId'];

function setup(respond: Parameters<typeof fakeSend>[0], extra: Partial<TransportOptions> = {}) {
  const seen: UpstreamObservation[] = [];
  const fake = fakeSend(respond);
  const transport = createTransport({ config, send: fake.send, routes, observe: (observation) => void seen.push(observation), ...extra });
  const event = () => requestEvent({ url: 'https://app.example/api/orders', locals: { trace: { ...trace } } });
  return { ...fake, transport, event, seen };
}

async function rejected(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, AppError);
    return error as AppError;
  }
  assert.fail('expected a rejection');
}

function only(seen: UpstreamObservation[]): UpstreamObservation {
  assert.lengthOf(seen, 1, 'one observation per call');
  const observation = seen[0]!;
  for (const key of Object.keys(observation)) assert.include(allowed, key);
  assert.isTrue(Object.isFrozen(observation));
  assert.isAtLeast(observation.durationMs, 0);
  return observation;
}

test('a success reports the route name, method, status, outcome, duration and the trace ids it sent', async () => {
  const { transport, event, calls, seen } = setup([tasselliSuccessResponse([], { traceId: 'a'.repeat(32) })]);
  await transport.upstream(event(), '/orders', { query: '?q=x' });
  const observation = only(seen);
  const span = calls[0]!.headers.get('traceparent')!.split('-')[2];
  assert.deepEqual({ ...observation, durationMs: 0 }, {
    route: 'orders.list',
    method: 'GET',
    status: 200,
    outcome: 'ok',
    durationMs: 0,
    traceId: trace.traceId,
    spanId: span!,
    backendTraceId: 'a'.repeat(32),
  });
});

test('a route without a name reports unnamed, and an unmatched call reports unmatched and not_dispatched', async () => {
  const { transport, event, calls, seen } = setup([new Response(null, { status: 204 })]);
  await transport.upstream(event(), '/plain');
  assert.strictEqual(only(seen).route, 'unnamed');
  seen.length = 0;
  await rejected(transport.upstream(event(), '/secret/path-canary'));
  assert.deepEqual({ ...only(seen), durationMs: 0 }, { route: 'unmatched', method: 'GET', outcome: 'not_dispatched', durationMs: 0, errorCode: 'Bff.RouteRejected' });
  assert.lengthOf(calls, 1);
});

test('a backend error reports its status and a known code only; a code the Kit does not know is left out', async () => {
  const { transport, event, seen } = setup([
    tasselliErrorResponse('Authentication.AccessDenied', { status: 403 }),
    tasselliErrorResponse('Orders.CustomerCanaryMissing', { status: 404 }),
    new Response('slow down', { status: 429 }),
  ]);
  for (let index = 0; index < 3; index++) await rejected(transport.upstream(event(), '/orders/x'));
  assert.deepEqual(
    seen.map(({ route, status, outcome, errorCode }) => ({ route, status, outcome, errorCode })),
    [
      { route: 'orders.read', status: 403, outcome: 'error', errorCode: 'Authentication.AccessDenied' },
      { route: 'orders.read', status: 404, outcome: 'error', errorCode: undefined },
      { route: 'orders.read', status: 429, outcome: 'error', errorCode: 'Backend.RateLimited' },
    ],
  );
  assert.notProperty(seen[1]!, 'errorCode');
});

test('a timeout, a network failure and an abort of the send port report their own outcome, with no status', async () => {
  const slow = setup(() => new Promise<Response>(() => undefined), { timeoutMs: 20 });
  assert.strictEqual((await rejected(slow.transport.upstream(slow.event(), '/orders/x'))).code, 'Bff.BackendUnavailable');
  assert.deepEqual([only(slow.seen).outcome, slow.seen[0]!.status, slow.seen[0]!.errorCode], ['timeout', undefined, 'Bff.BackendUnavailable']);

  const stalled = setup(() => new Response(new ReadableStream({ start: () => undefined }), { headers: { 'content-type': 'application/json' } }), { timeoutMs: 20 });
  await rejected(stalled.transport.upstream(stalled.event(), '/orders/x'));
  assert.deepEqual([only(stalled.seen).outcome, stalled.seen[0]!.status], ['timeout', 200], 'a body that never ends is a timeout after the status');

  const down = setup(() => Promise.reject(new TypeError('fetch failed')));
  await rejected(down.transport.upstream(down.event(), '/orders/x'));
  assert.strictEqual(only(down.seen).outcome, 'error');

  const aborted = setup(() => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')));
  await rejected(aborted.transport.upstream(aborted.event(), '/orders/x'));
  assert.deepEqual([only(aborted.seen).outcome, aborted.seen[0]!.status], ['aborted', undefined]);
});

test('a call refused before the send, or one the dispatch port attests it never sent, is not_dispatched', async () => {
  const { transport, event, seen } = setup([]);
  await rejected(transport.upstream(event(), '/orders/x', { actionTicket: 'x' }));
  const refused = only(seen);
  assert.deepEqual([refused.route, refused.outcome, refused.errorCode], ['orders.read', 'not_dispatched', 'Bff.InvalidConfiguration']);

  const held: UpstreamObservation[] = [];
  const local = createTransport({
    config,
    routes,
    observe: (observation) => void held.push(observation),
    send: () => ({ origin: 'https://backend.test', fetch: (() => assert.fail('no fetch')) as typeof fetch, dispatch: (_url, _init, token: NotDispatched) => token }),
  });
  await rejected(local.upstream(event(), '/orders/x'));
  assert.deepEqual([only(held).outcome, held[0]!.errorCode, held[0]!.status], ['not_dispatched', 'Bff.BackendUnavailable', undefined]);

  // A held-proof exchange may try once more after a token: what the second attempt does decides the outcome.
  const retried: UpstreamObservation[] = [];
  const answers: (Response | 'token')[] = ['token', new Response(null, { status: 204 }), 'token'];
  const once = createTransport({
    config,
    routes,
    observe: (observation) => void retried.push(observation),
    send: () => ({ origin: 'https://backend.test', fetch: (() => assert.fail('no fetch')) as typeof fetch, dispatch: (_url, _init, token: NotDispatched) => { const next = answers.shift()!; return next === 'token' ? token : next; } }),
  });
  await once.upstream(event(), '/orders/x', { [retryUndispatchedElevation]: () => true } as never);
  assert.strictEqual((await rejected(once.upstream(event(), '/orders/x', { [retryUndispatchedElevation]: () => false } as never))).code, 'Bff.StepUpRequired');
  assert.deepEqual(retried.map(({ outcome, status, errorCode }) => [outcome, status, errorCode]), [['ok', 204, undefined], ['not_dispatched', undefined, 'Bff.StepUpRequired']]);
});

test('an allowed redirect is ok with its status; a redirect on another route is an error with the 3xx status', async () => {
  const { transport, event, seen } = setup([
    new Response(null, { status: 302, headers: { location: 'https://idp.example/authorize' } }),
    new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }),
  ]);
  await transport.upstream(event(), '/begin');
  await rejected(transport.upstream(event(), '/moved'));
  assert.deepEqual(
    seen.map(({ route, status, outcome, errorCode }) => ({ route, status, outcome, errorCode })),
    [
      { route: 'begin', status: 302, outcome: 'ok', errorCode: undefined },
      { route: 'moved', status: 302, outcome: 'error', errorCode: 'Bff.InvalidBackendResponse' },
    ],
  );
});

test('no observation carries the path, query, body, headers, cookies, tokens or anything the backend answered', async () => {
  const canary = 'canary-7f3a';
  const answer = () =>
    tasselliErrorResponse('Orders.Canary', {
      status: 409,
      description: canary,
      extension: { params: { who: canary }, userId: canary },
      headers: { 'set-cookie': `s=${canary}; Path=/`, location: `https://x.example/${canary}`, 'x-other': canary },
    });
  const { transport, seen } = setup([answer(), answer(), tasselliSuccessResponse({ secret: canary }, { headers: { 'x-other': canary } }), tasselliErrorResponse('Backend.CanaryCode', { status: 500 })], {
    extraHeaders: () => ({ 'x-team': canary }),
  });
  const event = requestEvent({
    url: `https://app.example/api/${canary}?q=${canary}`,
    headers: { authorization: `Bearer ${canary}`, cookie: `session=${canary}`, 'user-agent': canary },
    cookies: { session: canary },
    locals: { trace: { ...trace } },
  });
  await rejected(transport.upstream(event, `/orders/${canary}`, { forwardUserAgent: true }));
  await rejected(transport.upstream(event, '/orders', { query: `?q=${canary}`, headers: { 'x-strategy': canary } }));
  await transport.upstream(event, '/orders', { method: 'POST', body: { canary }, idempotencyKey: `${canary}-0000000000` });
  assert.strictEqual((await rejected(transport.upstream(event, '/orders/x'))).code, 'Backend.CanaryCode', 'a backend may answer a Backend.* code');
  assert.lengthOf(seen, 4);
  assert.notProperty(seen[3]!, 'errorCode', 'a backend code outside the closed list is left out');
  for (const observation of seen) {
    for (const key of Object.keys(observation)) assert.include(allowed, key);
    assert.notInclude(JSON.stringify(observation), canary);
    assert.notInclude(JSON.stringify(observation), 'Canary');
  }
});

test('an observer that throws or rejects changes nothing in the call', async () => {
  const answer = () => tasselliSuccessResponse({ id: 1 });
  const quiet = setup([answer(), tasselliErrorResponse('Authentication.AccessDenied', { status: 403 })]);
  const throwing = setup([answer(), tasselliErrorResponse('Authentication.AccessDenied', { status: 403 })], {
    observe: () => {
      throw new Error('observer failed');
    },
  });
  const rejecting = setup([answer()], { observe: (async () => Promise.reject(new Error('observer failed'))) as unknown as TransportOptions['observe'] });
  const expected = await quiet.transport.upstream(quiet.event(), '/orders/x');
  const result = await throwing.transport.upstream(throwing.event(), '/orders/x');
  assert.deepEqual(result.data, expected.data);
  assert.strictEqual(result.status, expected.status);
  assert.deepEqual((await rejecting.transport.upstream(rejecting.event(), '/orders/x')).data, expected.data);
  const failure = await rejected(throwing.transport.upstream(throwing.event(), '/orders/x'));
  const reference = await rejected(quiet.transport.upstream(quiet.event(), '/orders/x'));
  assert.deepEqual([failure.code, failure.status, failure.source], [reference.code, reference.status, reference.source]);
});

test('without an observer nothing is reported; a route name and the observer are checked at creation', async () => {
  const fake = fakeSend([tasselliSuccessResponse({})]);
  const transport = createTransport({ config, send: fake.send, routes });
  assert.strictEqual((await transport.upstream(requestEvent({ locals: { trace: { ...trace } } }), '/orders/x')).status, 200);
  const create = (name: unknown) => createTransport({ config, routes: [{ method: 'GET', path: /^\/x$/, name } as RouteMatcher], observe: () => undefined });
  for (const name of ['a', 'orders.list', 'orders_list-2', `a${'b'.repeat(63)}`]) assert.doesNotThrow(() => create(name));
  for (const name of ['', 'Orders', '1orders', '/orders/{id}', 'orders list', `a${'b'.repeat(64)}`, 7]) assert.throws(() => create(name), TypeError, 'name');
  assert.doesNotThrow(() => createTransport({ config, routes: [{ method: 'GET', path: /^\/x$/, name: '/any/{thing}' }] }), 'a host without observe sees no new check');
  assert.throws(() => createTransport({ config, routes, observe: 'yes' as unknown as TransportOptions['observe'] }), TypeError, 'observe');
});

const sessionConfig = defineBffConfig(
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

test('the session reports its own backend calls by operation: bind, refresh, sign-in, step-up and sign-out', async () => {
  const prefix = '__Host-tasselli-';
  const answers: Record<string, Response[]> = {
    'GET /auth/session/browser/context': [tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [tasselliCookie(`${prefix}client`, 'binding-1', { maxAge: 86_400 })] })],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ access: 'a2' }) })],
    'POST /orders': [tasselliSessionResponse({})],
    'POST /auth/session/browser/login': [tasselliErrorResponse('Authentication.InvalidLoginInformation', { status: 400 })],
    'POST /auth/session/browser/elevate': [tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: new Date(Date.now() + 300_000).toISOString() }) })],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null)],
  };
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = answers[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return next;
  });
  const seen: UpstreamObservation[] = [];
  const layer = createContextLayer({ config: sessionConfig, store: memoryContextStore() });
  const session = createSession({ layer, transport: { config: sessionConfig, send: fake.send, routes: [{ method: 'POST', path: /^\/orders$/, name: 'orders.create' }], observe: (observation) => void seen.push(observation) } });
  const event = requestEvent({ url: 'https://app.example/api/x' });
  await layer.withContext(event, async (context: KitContext<null>) => {
    await session.ensureBinding(event, context);
    context.cookies[`${prefix}access`] = { value: 'a1', expiresAt: Date.now() + 10_000, path: '/' };
    context.cookies[`${prefix}refresh`] = { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' };
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    await rejected(session.upstream(event, context, '/auth/session/browser/login', { method: 'POST', body: { userId: 'u', proof: 'p' } }));
    await session.upstream(event, context, '/auth/session/browser/elevate', { method: 'POST', body: { proof: 'p' } });
    await session.signOut(event, context);
  });
  assert.deepEqual(
    seen.map(({ route, operation, outcome }) => [route, operation, outcome]),
    [
      ['unnamed', 'bind', 'ok'],
      ['unnamed', 'refresh', 'ok'],
      ['orders.create', undefined, 'ok'],
      ['unnamed', 'sign_in', 'error'],
      ['unnamed', 'step_up', 'ok'],
      ['unnamed', 'sign_out', 'ok'],
    ],
  );
  assert.notProperty(seen[2]!, 'operation');
});
