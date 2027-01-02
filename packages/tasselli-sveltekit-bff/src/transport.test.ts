import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { fakeSend, tasselliErrorResponse, tasselliSuccessResponse, requestEvent } from './testing.ts';
import { AppError, createTransport, errorResponse, forwardedUserAgent, type RouteMatcher, type TransportOptions } from './transport.ts';
import type { Trace } from './trace.ts';

const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  traceSecret: 't'.padEnd(40, '01234'),
  locales: ['en', 'de'],
  baseLocale: 'en',
}));

const routes: RouteMatcher[] = [
  { method: 'GET', path: /^\/orders$/, query: /^\?page=[0-9]{1,3}$/ },
  { method: 'GET', path: /^\/orders\/[0-9a-f]{8}$/ },
  { method: 'POST', path: /^\/orders$/, idempotent: true },
  { method: 'POST', path: /^\/orders\/[0-9a-f]{8}\/cancel$/, bodyless: true },
];

const trace: Trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };

function setup(respond: Parameters<typeof fakeSend>[0], extra: Partial<TransportOptions> = {}) {
  const fake = fakeSend(respond);
  const transport = createTransport({ config, send: fake.send, routes, ...extra });
  const event = requestEvent({
    url: 'https://app.example/api/orders',
    headers: { authorization: 'Bearer browser', cookie: 'session=browser', 'x-forwarded-for': '1.2.3.4', traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    cookies: { PARAGLIDE_LOCALE: 'de' },
    locals: { trace: { ...trace }, presentation: { locale: 'de', timeZone: 'Europe/Berlin' } },
    clientAddress: '198.51.100.7',
  });
  return { ...fake, transport, event };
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

test('requests are built from scratch: provenance, trace and presentation headers, never browser authority', async () => {
  const { transport, event, calls } = setup([tasselliSuccessResponse([{ id: 1 }])]);
  const result = await transport.upstream(event, '/orders', { query: '?page=2' });
  assert.deepEqual(result.data, { isSuccess: true, value: [{ id: 1 }], error: null });
  const sent = calls[0]!;
  assert.strictEqual(sent.url, 'https://backend.test/orders?page=2');
  assert.strictEqual(sent.method, 'GET');
  const headers = Object.fromEntries(sent.headers);
  assert.deepEqual(Object.keys(headers).sort(), ['accept', 'origin', 'traceparent', 'x-bff-client-ip', 'x-bff-secret', 'x-locale', 'x-tasselli-trace-secret', 'x-timezone']);
  assert.strictEqual(headers.origin, 'https://app.example');
  assert.strictEqual(headers['x-bff-client-ip'], '198.51.100.7');
  assert.strictEqual(headers['x-bff-secret'], 's'.padEnd(40, '01234'));
  assert.strictEqual(headers['x-tasselli-trace-secret'], 't'.padEnd(40, '01234'));
  assert.match(headers.traceparent!, new RegExp(`^00-${trace.traceId}-[0-9a-f]{16}-01$`), 'the request trace, never the browser one');
  assert.strictEqual(headers['x-locale'], 'de', 'the chosen UI language');
  assert.strictEqual(headers['x-timezone'], 'Europe/Berlin', 'the resolved zone');
});

test('the client address reaches the backend as one IP address or not at all, and the log says once that it is missing', async () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  try {
    const send = async (transport: ReturnType<typeof createTransport>, clientAddress: unknown) =>
      transport.upstream({ ...requestEvent({ locals: { trace: { ...trace } } }), getClientAddress: () => clientAddress as string }, '/orders/0000abcd');
    const sent: Array<[unknown, string | null]> = [
      // As the platform wrote it.
      ['198.51.100.7', '198.51.100.7'],
      ['2001:DB8::1', '2001:DB8::1'],
      ['::ffff:198.51.100.7', '::ffff:198.51.100.7'],
      // The address alone, without what a proxy or a socket adds.
      ['198.51.100.7:50123', '198.51.100.7'],
      ['[2001:db8::1]:443', '2001:db8::1'],
      ['[2001:db8::1]', '2001:db8::1'],
      ['fe80::1%eth0', 'fe80::1'],
    ];
    const fine = fakeSend(() => tasselliSuccessResponse({}));
    const transport = createTransport({ config, send: fine.send, routes });
    for (const [given] of sent) await send(transport, given);
    assert.deepEqual(fine.calls.map((request) => request.headers.get('x-bff-client-ip')), sent.map(([, header]) => header));
    assert.deepEqual(logged, []);

    const none = ['198.51.100.7, 192.0.2.1', '198.51.100.7:50123, 192.0.2.1', 'client.example', '256.1.1.1:80', '1:2:3', '3325256711', '', undefined, `[${'1:'.repeat(60)}]`];
    const left = fakeSend(() => tasselliSuccessResponse({}));
    const other = createTransport({ config, send: left.send, routes });
    for (const given of none) await send(other, given);
    assert.deepEqual(left.calls.map((request) => [request.headers.has('x-bff-client-ip'), request.headers.get('x-bff-secret')]), none.map(() => [false, 's'.padEnd(40, '01234')]));
    assert.strictEqual(logged.length, 1);
    assert.match(logged[0]!, /^\[address\] the client address the platform gives is not one IP address .*ADDRESS_HEADER/);
    assert.notMatch(logged[0]!, /198\.51|192\.0|client\.example/, 'the log names no address');
  } finally {
    console.warn = original;
  }
});

test('the browser user agent is forwarded only when asked, as printable ASCII of at most 512 characters', async () => {
  const fake = fakeSend([tasselliSuccessResponse({}), tasselliSuccessResponse({}), tasselliSuccessResponse({}), tasselliSuccessResponse({})]);
  const transport = createTransport({ config, send: fake.send, routes });
  const browser = (agent: string) => requestEvent({ url: 'https://app.example/api/orders', headers: { 'user-agent': agent }, locals: { trace: { ...trace } } });
  await transport.upstream(browser('Mozilla/5.0 Browser'), '/orders/0000abcd');
  await transport.upstream(browser('Mozilla/5.0 Browser'), '/orders/0000abcd', { forwardUserAgent: true });
  await transport.upstream(browser(`  Agent\u0007 \u00e9 ${'x'.repeat(600)}`), '/orders/0000abcd', { forwardUserAgent: true });
  await transport.upstream(browser('\u0007'), '/orders/0000abcd', { forwardUserAgent: true, headers: { 'User-Agent': 'strategy' } });
  const sent = fake.calls.map((request) => request.headers.get('user-agent'));
  assert.notStrictEqual(sent[0], 'Mozilla/5.0 Browser', 'not forwarded unless asked');
  assert.strictEqual(sent[1], 'Mozilla/5.0 Browser');
  assert.strictEqual(sent[2], `Agent  ${'x'.repeat(505)}`);
  assert.strictEqual(sent[2]!.length, 512);
  assert.isNull(sent[3], 'nothing printable: no browser value, and none of another source');
  assert.isUndefined(forwardedUserAgent(new Headers()));
});

test('without a chosen language no x-locale is sent; the zone falls back to the configured default', async () => {
  const { transport, calls } = setup([new Response(null, { status: 204 })]);
  const event = requestEvent({ url: 'https://app.example/x' });
  await transport.upstream(event, '/orders/0123abcd');
  assert.isNull(calls[0]!.headers.get('x-locale'));
  assert.strictEqual(calls[0]!.headers.get('x-timezone'), 'UTC');
  assert.match((event.locals as { trace?: Trace }).trace!.traceId, /^[0-9a-f]{32}$/, 'a trace is started when the request has none');
});

test('only registered method, path and query combinations reach the backend', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }));
  for (const [path, options] of [
    ['/orders', { method: 'DELETE' }],
    ['/orders', { query: '?page=abc' }],
    ['/orders/0123abcd', { query: '?x=1' }],
    ['/orders/0123ABCD', {}],
    ['/admin', {}],
    ['/orders/../admin', {}],
    ['/orders/%2e%2e/admin', {}],
    ['//evil.example/orders', {}],
    ['orders', {}],
    ['/orders?page=1', {}],
    ['/orders', { query: 'page=1' }],
    ['/orders', { query: '?page=1#x' }],
    ['/orders', { method: 'TRACE' }],
    ['/orders/..%2F..%2Fadmin', {}],
    ['/orders/a%5Cb', {}],
    ['/orders/a%00', {}],
    ['/orders/%252e%252e', {}],
    // One pass over a long path: a check that tries it again for each character would never end here.
    [`/orders/${'a'.repeat(20_000)}"`, {}],
    [`/orders/${'a/'.repeat(10_000)} `, {}],
  ] as const) {
    const error = await rejected(transport.upstream(event, path, options as never));
    assert.strictEqual(error.code, 'Bff.RouteRejected', `${path.slice(0, 40)} ${JSON.stringify(options)}`);
    assert.strictEqual(error.status, 404);
  }
  assert.strictEqual(calls.length, 0, 'nothing was sent');
});

test('route matchers must be anchored', () => {
  for (const path of [/\/orders/, /^\/orders/, /\/orders$/, /^\/orders$/g]) {
    assert.throws(() => createTransport({ config, routes: [{ method: 'GET', path }] }), TypeError, undefined, String(path));
  }
  assert.throws(() => createTransport({ config, routes: [{ method: 'GET', path: /^\/x$/, query: /page/ }] }), TypeError);
  assert.throws(() => createTransport({ config, routes: [{ method: 'HEAD' as 'GET', path: /^\/x$/ }] }), TypeError);
});

test('a route admits a path or a query its pattern matches as a whole, and nothing around it', async () => {
  const admits = async (route: Omit<RouteMatcher, 'method'>, path: string, query = '') => {
    const { transport, event, calls } = setup(() => tasselliSuccessResponse({}), { routes: [{ method: 'GET', ...route }] });
    const code = await transport.upstream(event, path, { query }).then(() => 'sent', (error: AppError) => error.code);
    assert.strictEqual(calls.length, code === 'sent' ? 1 : 0);
    return code === 'sent' ? true : (assert.strictEqual(code, 'Bff.RouteRejected'), false);
  };
  // Anchored in the text only: an alternation outside parentheses, and a dollar sign that is a character.
  const loose = /^\/orders|\/invoices$/;
  for (const path of ['/orders/1/secret', '/admin/invoices', '/orders/invoices']) assert.isFalse(await admits({ path: loose }, path), path);
  for (const path of ['/orders', '/invoices']) assert.isTrue(await admits({ path: loose }, path), path);
  assert.deepEqual([await admits({ path: /^\/price\$/ }, '/price$'), await admits({ path: /^\/price\$/ }, '/price$/all')], [true, false]);
  const search = { path: /^\/orders$/, query: /^\?page=[0-9]|size=[0-9]$/ };
  assert.deepEqual([await admits(search, '/orders', '?page=1'), await admits(search, '/orders', '?page=1&all=1'), await admits(search, '/orders', '?all=1&size=2')], [true, false, false]);

  // A pattern that already matches whole paths admits the same ones.
  const paths = ['/', '/a', '/A', '/b', '/ab', '/a/b', '/a/a', '/B/b', '/orders', '/ORDERS', '/orders/1', '/orders/12', '/orders/1/2', '/orders/x', '/admin', '/a-b_c', '/a.b', "/it's", '/%C3%A8'];
  const patterns = [/^\/a$/, /^\/a$|^\/b$/, /^(?:\/a|\/b)$/, /^(\/a|\/ab)$/, /^\/orders$/i, /^\/(?<part>[a-z])\/\k<part>$/, /^\/(?<part>[a-z])\/\k<part>$/iu, /^\/([a-z])\/\1$/i, /^(?!\/admin)\/[a-z]+$/, /^\/.*(?<!2)$/s, /^\/orders\/\p{N}+$/u, new RegExp('^\\/[\\p{L}--[b-z]]$', 'v'), /^\/orders(?:\/[0-9]+)?$/m, /^\/[a-z]*?$/d, /^$|^\/$/, /^\/[^$]+$/];
  for (const path of patterns) for (const sample of paths) assert.strictEqual(await admits({ path }, sample), path.test(sample), `${path} ${sample}`);
});

test('the product sees the route it registered, with its own pattern', async () => {
  let seen: RouteMatcher | undefined;
  const { transport, event } = setup(() => tasselliSuccessResponse({}), { extraHeaders: (_event, { route }) => void (seen = route) });
  await transport.upstream(event, '/orders', { query: '?page=1' });
  assert.strictEqual(seen, routes[0]);
});

test('bodies, content type and idempotency keys follow the route', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }));
  await transport.upstream(event, '/orders', { method: 'POST', body: { item: 1 }, idempotencyKey: 'k'.repeat(24) });
  assert.strictEqual(calls[0]!.headers.get('content-type'), 'application/json');
  assert.strictEqual(calls[0]!.headers.get('idempotency-key'), 'k'.repeat(24));
  assert.strictEqual(await calls[0]!.text(), '{"item":1}');
  await transport.upstream(event, '/orders/0123abcd/cancel', { method: 'POST', idempotencyKey: 'k'.repeat(24) });
  assert.isNull(calls[1]!.headers.get('content-type'), 'a bodyless route sends no content type');
  assert.isNull(calls[1]!.headers.get('idempotency-key'), 'the key goes only to idempotent routes');
  const error = await rejected(transport.upstream(event, '/orders', { method: 'POST', body: {}, idempotencyKey: 'short' }));
  assert.strictEqual(error.code, 'Bff.InvalidRequest');
  await transport.upstream(event, '/orders', { method: 'POST', rawBody: 'a=1', contentType: 'application/x-www-form-urlencoded' });
  assert.strictEqual(calls[2]!.headers.get('content-type'), 'application/x-www-form-urlencoded');
});

test('product headers come after the Kit headers and cannot replace them', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }), {
    extraHeaders: (_event, request) => ({ 'X-Team': request.path === '/orders' ? 'red' : 'blue' }),
  });
  await transport.upstream(event, '/orders', { query: '?page=1' });
  assert.strictEqual(calls[0]!.headers.get('x-team'), 'red');
  const hostile = setup(() => new Response(null, { status: 204 }), { extraHeaders: () => ({ 'X-Bff-Secret': 'forged' }) });
  try {
    await hostile.transport.upstream(hostile.event, '/orders/0123abcd');
    assert.fail('must throw');
  } catch (error) {
    assert.instanceOf(error, TypeError);
  }
  assert.strictEqual(hostile.calls.length, 0);
});

test('an error about a header value names the header and never the value', async () => {
  const value = 'credential-of-the-session\nsecond-line';
  const refused = async (extra: Partial<TransportOptions>, request: { headers?: HeadersInit } = {}) => {
    const { transport, event, calls } = setup(() => new Response(null, { status: 204 }), extra);
    const error = await transport.upstream(event, '/orders/0123abcd', request).then(() => assert.fail('must throw'), (reason: unknown) => reason as Error);
    assert.instanceOf(error, TypeError);
    assert.strictEqual(calls.length, 0);
    assert.isUndefined(error.cause);
    assert.notMatch(`${error.message} ${error.stack}`, /credential|second-line/);
    return error.message;
  };
  assert.strictEqual(await refused({}, { headers: { Accept: 'a/b', Cookie: value } }), 'The header "Cookie" has a value that HTTP does not allow.');
  assert.strictEqual(await refused({}, { headers: [['X-Session', value]] }), 'The header "X-Session" has a value that HTTP does not allow.');
  assert.strictEqual(await refused({ extraHeaders: () => ({ 'X-Team-Key': value }) }), 'The header "X-Team-Key" has a value that HTTP does not allow.');
  assert.strictEqual(await refused({ extraHeaders: () => ({ [value]: 'red' }) }), 'A header has a name or a value that HTTP does not allow.');
});

test('product headers cannot set Kit-owned, authority or hop-by-hop headers, even when the Kit leaves them unset', async () => {
  for (const name of ['Idempotency-Key', 'x-locale', 'X-Tasselli-Trace-Secret', 'Content-Type', 'Cookie', 'Authorization', 'Host', 'X-Forwarded-For', 'X-Original-For', 'Forwarded', 'Transfer-Encoding', 'Connection', 'X-HTTP-Method-Override', 'X-Original-URL']) {
    const { transport, event, calls } = setup(() => new Response(null, { status: 204 }), { extraHeaders: () => ({ [name]: 'x' }) });
    try {
      await transport.upstream(requestEvent({ url: event.url.href }), '/orders/0123abcd');
      assert.fail(`${name} must be refused`);
    } catch (error) {
      assert.instanceOf(error, TypeError, name);
    }
    assert.strictEqual(calls.length, 0, name);
  }
});

test('strategy headers may carry cookies but never replace a Kit header or a hop-by-hop header', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }), { extraHeaders: () => ({ 'X-Team': 'red' }) });
  await transport.upstream(event, '/orders/0123abcd', { headers: { Cookie: '__Host-tasselli-access=a', 'X-Session-CSRF': 'c' } });
  assert.strictEqual(calls[0]!.headers.get('cookie'), '__Host-tasselli-access=a');
  assert.strictEqual(calls[0]!.headers.get('x-session-csrf'), 'c');
  for (const name of ['X-Bff-Secret', 'traceparent', 'Content-Length', 'Host']) {
    try {
      await transport.upstream(event, '/orders/0123abcd', { headers: { [name]: 'x' } });
      assert.fail(`${name} must be refused`);
    } catch (error) {
      assert.instanceOf(error, TypeError, name);
    }
  }
  const sneaky = setup(() => new Response(null, { status: 204 }), { extraHeaders: () => ({ 'X-Session-CSRF': 'forged' }) });
  try {
    await sneaky.transport.upstream(sneaky.event, '/orders/0123abcd', { headers: { 'X-Session-CSRF': 'c' } });
    assert.fail('a product header cannot replace a strategy header');
  } catch (error) {
    assert.instanceOf(error, TypeError);
  }
});

test('a GET cannot carry a body', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }));
  try {
    await transport.upstream(event, '/orders/0123abcd', { body: {} });
    assert.fail('must throw');
  } catch (error) {
    assert.instanceOf(error, TypeError);
  }
  assert.strictEqual(calls.length, 0);
});

test('a Location naming the backend never reaches the browser', async () => {
  const { transport, event } = setup(
    [
      new Response(null, { status: 302, headers: { location: 'https://backend.test/internal' } }),
      new Response(null, { status: 201, headers: { location: '/orders/1' } }),
      new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/o/oauth2/auth' } }),
      new Response(null, { status: 302, headers: { location: 'https://api.example/real-backend' } }),
    ],
    { routes: [{ method: 'GET', path: /^\/orders\/[0-9a-f]{8}$/, redirect: true }] },
  );
  const internal = await transport.upstream(event, '/orders/0123abcd');
  assert.strictEqual(internal.status, 302);
  assert.isNull(internal.headers.get('location'));
  assert.strictEqual(internal.upstreamHeaders.get('location'), 'https://backend.test/internal', 'strategies still see it');
  assert.strictEqual(internal.location, 'https://backend.test/internal', 'the caller of a redirect route sees it');
  const created = await transport.upstream(event, '/orders/0123abcd');
  assert.isNull(created.headers.get('location'), 'a backend-relative location');
  assert.isNull(created.location, 'only a redirect carries location');
  assert.strictEqual((await transport.upstream(event, '/orders/0123abcd')).headers.get('location'), 'https://accounts.google.com/o/oauth2/auth');
  assert.isNull((await transport.upstream(event, '/orders/0123abcd')).headers.get('location'), 'the configured backend origin, behind a binding');
});

test('a redirect fails closed unless the route allows one, and is never followed', async () => {
  for (const status of [301, 302, 303, 304, 307, 308]) {
    const { transport, event, calls } = setup([new Response(null, { status, headers: { location: '/elsewhere', 'set-cookie': 'a=1' } })]);
    const seen: number[] = [];
    const error = await rejected(transport.upstream(event, '/orders/0123abcd', { onResponse: (_headers, answered) => seen.push(answered) }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidBackendResponse', 502]);
    assert.deepEqual(seen, [], 'refused before a strategy reads the answer, so no cookie is taken');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0]!.redirect, 'manual');
  }
  const { transport, event } = setup([new Response(null, { status: 303, headers: { location: 'https://idp.example/authorize?x=1' } })], {
    routes: [{ method: 'POST', path: /^\/orders$/, redirect: true }],
  });
  const result = await transport.upstream(event, '/orders', { method: 'POST', body: {} });
  assert.deepEqual([result.status, result.location], [303, 'https://idp.example/authorize?x=1']);
});

test('onError sees the body of a failure before the error is thrown', async () => {
  const { transport, event } = setup([tasselliErrorResponse('Authentication.AccountNotLinked', { status: 403, error: { registration: 'h'.repeat(43) } })]);
  let seen: unknown;
  const error = await rejected(transport.upstream(event, '/orders/0123abcd', { onError: (data) => (seen = data) }));
  assert.strictEqual(error.code, 'Authentication.AccountNotLinked');
  assert.strictEqual((seen as { error: { registration: string } }).error.registration, 'h'.repeat(43));
});

test('header names can be renamed', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }), { headers: { bffSecret: 'x-shop-bff-secret', clientIp: 'x-shop-client-ip' } });
  await transport.upstream(event, '/orders/0123abcd');
  assert.strictEqual(calls[0]!.headers.get('x-shop-bff-secret'), 's'.padEnd(40, '01234'));
  assert.strictEqual(calls[0]!.headers.get('x-shop-client-ip'), '198.51.100.7');
  assert.isNull(calls[0]!.headers.get('x-bff-secret'));
  assert.throws(() => createTransport({ config, routes, headers: { bffSecret: 'bad header' } }), TypeError);
});

test('only allowlisted response headers are passed to the browser', async () => {
  const upstream = new Response('{}', {
    headers: { 'content-type': 'application/json', 'set-cookie': 'a=1', 'x-internal': 'y', 'server-timing': 'db;dur=3', etag: '"1"' },
  });
  const { transport, event } = setup([upstream]);
  const result = await transport.upstream(event, '/orders/0123abcd');
  assert.deepEqual([...result.headers.keys()].sort(), ['content-type', 'server-timing']);
  assert.strictEqual(result.upstreamHeaders.get('set-cookie'), 'a=1', 'strategies still see the raw answer');
  const custom = setup([new Response('{}', { headers: { etag: '"1"' } })], { responseHeaders: ['etag'] });
  assert.deepEqual([...(await custom.transport.upstream(custom.event, '/orders/0123abcd')).headers.keys()], ['etag']);
});

test('Tasselli errors keep their code, the backend trace id and the retry time', async () => {
  const { transport, event } = setup([
    tasselliErrorResponse('Orders.Locked', { status: 409, traceId: '0af7651916cd43dd8448eb211c80319c' }),
    tasselliErrorResponse('Integrations.RateLimited', { status: 429, retryAfterSeconds: 9999 }),
    tasselliErrorResponse('Orders.Limit', { status: 422, extension: { code: 'Orders.LimitReached', params: { limit: 3, '<bad>': 1, note: 'x'.repeat(101) } }, traceId: null }),
    new Response('oops', { status: 500 }),
    new Response(null, { status: 429 }),
  ]);
  let error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.source], ['Orders.Locked', 409, 'backend']);
  assert.strictEqual((event.locals as { trace: Trace }).trace.backendTraceId, '0af7651916cd43dd8448eb211c80319c');
  error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.retryAfterSeconds], ['Integrations.RateLimited', 429, 300], 'capped at 300 seconds');
  error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.strictEqual(error.code, 'Orders.LimitReached', 'a product top-level code wins');
  assert.deepEqual(error.params, { limit: 3 });
  error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status], ['Backend.RequestFailed', 500]);
  error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.strictEqual(error.code, 'Backend.RateLimited');
});

test('an MfaSetupRequired whose factor lives in another client\'s app says so in params.reason, and nothing else does', async () => {
  const { transport, event } = setup([
    tasselliErrorResponse('Authentication.MfaSetupRequired', { status: 403, type: 5, error: { factorElsewhere: true } }),
    tasselliErrorResponse('Authentication.MfaSetupRequired', { status: 403, type: 5 }),
    tasselliErrorResponse('Authentication.MfaSetupRequired', { status: 403, type: 5, error: { factorElsewhere: 'true' } }),
    tasselliErrorResponse('Authentication.AccessDenied', { status: 403, type: 5, error: { factorElsewhere: true } }),
  ]);
  let error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.params], ['Authentication.MfaSetupRequired', 403, { reason: 'factorElsewhere' }]);
  assert.deepEqual(await errorResponse(error, event).json().then((body) => body.params), { reason: 'factorElsewhere' });
  for (const label of ['no hint', 'a hint that is not true', 'another code']) {
    error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.isUndefined(error.params, label);
  }
});

test('an account change refusal of Tasselli 0.36 names its level and methods, and a cooldown its end, in params; another shape names none', async () => {
  const { transport, event } = setup([
    tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'multiFactor', methods: ['totp', 'passkey', 'deviceKey', 'totp'] } }),
    tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'phishingResistant', methods: [] } }),
    tasselliErrorResponse('Authentication.RecentFactorCooldown', { status: 409, type: 3, error: { availableAt: '2026-12-19T10:00:00.123+00:00' } }),
    tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'superUser', methods: ['totp'] } }),
    tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'multiFactor', methods: 'totp' } }),
    tasselliErrorResponse('Authentication.RecentFactorCooldown', { status: 409, type: 3, error: { availableAt: 'tomorrow' } }),
    tasselliErrorResponse('Authentication.StepUpRequired', { status: 401, type: 4, error: { level: 'multiFactor', methods: ['totp'] } }),
  ]);
  const expected: Record<string, string>[] = [
    { level: 'multiFactor', methods: 'totp,passkey' },
    { level: 'phishingResistant', methods: '' },
    { availableAt: '2026-12-19T10:00:00.123+00:00' },
  ];
  for (const params of expected) {
    const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.deepEqual(error.params, params);
    assert.deepEqual(await errorResponse(error, event).json().then((body) => body.params), params);
  }
  for (const label of ['an unknown level', 'methods that are not a list', 'an instant that is not one', 'another code']) {
    const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.isUndefined(error.params, label);
  }
});

test('more error answers: body trace id, Retry-After on 503, problem+json, and no Bff codes from the backend', async () => {
  const { transport, event } = setup([
    new Response(JSON.stringify({ code: 'Orders.Busy', traceId: '0af7651916cd43dd8448eb211c80319c' }), { status: 503, headers: { 'content-type': 'application/problem+json', 'retry-after': '12' } }),
    Response.json({ code: 'Bff.RouteRejected' }, { status: 400 }),
  ]);
  let error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.retryAfterSeconds], ['Orders.Busy', 503, 12]);
  assert.strictEqual((event.locals as { trace: Trace }).trace.backendTraceId, '0af7651916cd43dd8448eb211c80319c', 'adopted from the body');
  error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.source], ['Backend.RequestFailed', 'backend'], 'the backend cannot speak for the BFF');
});

test('the resolved locale must be an allowed one or a region of it', async () => {
  const { transport, event } = setup([
    new Response(null, { status: 204, headers: { 'x-resolved-locale': 'de-DE', 'x-resolved-timezone': 'Europe/Berlin' } }),
    new Response(null, { status: 204, headers: { 'x-resolved-locale': 'fr-FR' } }),
  ]);
  await transport.upstream(event, '/orders/0123abcd');
  const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.strictEqual(error.code, 'Bff.InvalidBackendResponse');
});

test('malformed answers fail closed with 502; an unreachable backend answers 503', async () => {
  const { transport, event } = setup([
    new Response('{not json', { headers: { 'content-type': 'application/json' } }),
    new Response('{}', { headers: { 'content-type': 'application/json', 'x-resolved-timezone': 'Europe/Rome;x' } }),
  ]);
  for (let i = 0; i < 2; i++) {
    const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidBackendResponse', 502]);
  }
  const down = setup(() => Promise.reject(new TypeError('connection refused')));
  const error = await rejected(down.transport.upstream(down.event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status], ['Bff.BackendUnavailable', 503]);
  const slow = setup(() => new Promise<Response>(() => undefined), { timeoutMs: 20 });
  const timeout = await rejected(
    slow.transport.upstream(slow.event, '/orders/0123abcd').catch((failure) => {
      throw failure;
    }),
  );
  assert.strictEqual(timeout.code, 'Bff.BackendUnavailable');
  const stalled = setup(() => new Response(new ReadableStream({ start: () => undefined }), { headers: { 'content-type': 'application/json' } }), { timeoutMs: 20 });
  assert.strictEqual((await rejected(stalled.transport.upstream(stalled.event, '/orders/0123abcd'))).code, 'Bff.BackendUnavailable', 'a body that stalls after the headers');
});

test('a route timeout replaces the transport one for that route only', async () => {
  const limited = (timeoutMs: number): TransportOptions['routes'] => [{ method: 'POST', path: /^\/import$/, timeoutMs }, ...routes];
  const late = () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(null, { status: 204 })), 100));
  const longer = setup(late, { routes: limited(10_000), timeoutMs: 20 });
  assert.strictEqual((await longer.transport.upstream(longer.event, '/import', { method: 'POST' })).status, 204);
  assert.strictEqual((await rejected(longer.transport.upstream(longer.event, '/orders/0123abcd'))).code, 'Bff.BackendUnavailable', 'another route keeps the transport timeout');
  const shorter = setup(late, { routes: limited(20) });
  assert.strictEqual((await rejected(shorter.transport.upstream(shorter.event, '/import', { method: 'POST' }))).code, 'Bff.BackendUnavailable');
  assert.strictEqual((await shorter.transport.upstream(shorter.event, '/orders/0123abcd')).status, 204, 'another route keeps the default');
});

test('a route timeout outside 1 ms to 10 minutes throws at creation', () => {
  const create = (timeoutMs: number) => createTransport({ config, routes: [{ method: 'POST', path: /^\/import$/, timeoutMs }] });
  for (const timeoutMs of [1, 600_000]) assert.doesNotThrow(() => create(timeoutMs));
  for (const timeoutMs of [0, -1, 1.5, 600_001, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => create(timeoutMs), TypeError, 'timeoutMs');
});

test('errorResponse answers the JSON envelope with the visible trace id', async () => {
  const event = requestEvent({ locals: { trace: { ...trace, backendTraceId: '0af7651916cd43dd8448eb211c80319c' } } });
  const response = errorResponse(new AppError('Integrations.RateLimited', 429, { source: 'backend', retryAfterSeconds: 7, params: { limit: 2 } }), event);
  assert.strictEqual(response.status, 429);
  assert.strictEqual(response.headers.get('retry-after'), '7');
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    code: 'Integrations.RateLimited',
    source: 'backend',
    status: 429,
    traceId: '0af7651916cd43dd8448eb211c80319c',
    retryAfterSeconds: 7,
    params: { limit: 2 },
  });
  const unknown = errorResponse(new Error('secret detail'), event);
  const body = await unknown.json();
  assert.strictEqual(unknown.status, 500);
  assert.strictEqual(body.code, 'Bff.Unexpected');
  assert.notInclude(JSON.stringify(body), 'secret');
});

test('an unexpected error leaves one line with the trace id, its class and where it was thrown, never its message', () => {
  const original = console.error;
  const logged: unknown[][] = [];
  console.error = (...values: unknown[]) => void logged.push(values);
  const lineOf = (error: unknown) => {
    logged.length = 0;
    assert.strictEqual(errorResponse(error, requestEvent({ locals: { trace: { ...trace } } })).status, 500);
    assert.deepEqual(logged.map((values) => [values.length, typeof values[0]]), [[1, 'string']]);
    return logged[0]![0] as string;
  };
  const start = `[trace ${trace.traceId}] Unexpected error: `;
  try {
    const place = /^[\w@.+~/-]+\.[cm]?[jt]s:\d+:\d+$/;
    for (const error of [new TypeError('private text'), new RangeError('private text\n    at private (private.js:1:1)\nprivate text'), new Error('')]) {
      const [name, at] = lineOf(error).slice(start.length).split(' at ');
      assert.strictEqual(name, error.name);
      assert.match(at!, place);
    }
    let parse: unknown;
    try {
      JSON.parse('{"password":"private text"');
    } catch (error) {
      parse = error;
    }
    assert.match(lineOf(parse), /Unexpected error: SyntaxError(?: at [\w@.+~/-]+:\d+:\d+)?$/);
    // A message changed after the fact leaves no way to tell a frame from the old text.
    const changed = new Error('private text\n    at private (private.js:1:1)');
    assert.include(changed.stack!, 'private.js');
    changed.message = 'other';
    assert.strictEqual(lineOf(changed), `${start}Error`);
    assert.match(lineOf(Object.assign(new Error('x'), { name: 'private text' })), /Unexpected error: Error(?: at [\w@.+~/-]+:\d+:\d+)?$/);
    assert.strictEqual(lineOf('private text'), `${start}String`);
    assert.strictEqual(lineOf({ private: 'private text' }), `${start}Object`);
    assert.strictEqual(lineOf(undefined), `${start}unknown`);
    assert.strictEqual(lineOf(Object.defineProperty(new Error('x'), 'stack', { get: () => { throw new Error('private text'); } })), `${start}unknown`);

    logged.length = 0;
    for (const known of [new AppError('Bff.InvalidInput', 400), new AppError('Bff.BackendUnavailable', 503), Object.assign(new Error('x'), { status: 413, text: 'Payload Too Large' })]) errorResponse(known, requestEvent());
    assert.deepEqual(logged, [], 'an answer with its own code is no failure of the route');
  } finally {
    console.error = original;
  }
});

test('onResponse sees the headers of success and failure answers; its AppError fails the call', async () => {
  const seen: [number, string | null][] = [];
  const onResponse = (headers: Headers, status: number) => seen.push([status, headers.get('set-cookie')]);
  const { transport, event } = setup([
    new Response(null, { status: 204, headers: { 'set-cookie': 'a=1' } }),
    new Response(null, { status: 410, headers: { 'set-cookie': 'a=; Max-Age=0' } }),
    new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  ]);
  await transport.upstream(event, '/orders/0123abcd', { onResponse });
  await rejected(transport.upstream(event, '/orders/0123abcd', { onResponse }));
  assert.deepEqual(seen, [[204, 'a=1'], [410, 'a=; Max-Age=0']]);
  const error = await rejected(
    transport.upstream(event, '/orders/0123abcd', {
      onResponse: () => {
        throw new AppError('Bff.InvalidBackendResponse', 502);
      },
    }),
  );
  assert.strictEqual(error.code, 'Bff.InvalidBackendResponse');
});

test('backend cookies can never be passed to the browser', () => {
  assert.throws(() => createTransport({ config, routes, responseHeaders: ['content-type', 'Set-Cookie'] }), /set-cookie/);
});

test('a required idempotency key never goes silently missing: a route that is not idempotent sends nothing', async () => {
  const { transport, event, calls } = setup(() => new Response(null, { status: 204 }));
  const error = await rejected(transport.upstream(event, '/orders/0123abcd/cancel', { method: 'POST', idempotencyKey: 'k'.repeat(24), requireIdempotent: true }));
  assert.deepEqual([error.code, error.status, calls.length], ['Bff.InvalidConfiguration', 503, 0]);
  await transport.upstream(event, '/orders', { method: 'POST', body: {}, idempotencyKey: 'k'.repeat(24), requireIdempotent: true });
  assert.strictEqual(calls[0]!.headers.get('idempotency-key'), 'k'.repeat(24));
});

// A 304 that carries a body anyway: Response refuses to build one, so the status is set on a 200.
const withBody304 = () => Object.defineProperty(new Response('{}', { headers: { 'content-type': 'application/json' } }), 'status', { value: 304 });

test('a conditional route sends one validator, keeps a bodyless 304 and reports the entity tag; anything else fails closed', async () => {
  const catalog: RouteMatcher = { method: 'GET', path: /^\/catalog\/[a-z]{2}$/, conditional: true };
  const fresh = new Response(JSON.stringify({ labels: { a: 'A' } }), { headers: { 'content-type': 'application/json', etag: '"v7-en"' } });
  const { transport, event, calls } = setup([fresh, new Response(null, { status: 304, headers: { etag: '"v7-en"' } }), new Response(null, { status: 304 }), withBody304()], { routes: [...routes, catalog] });
  const first = await transport.upstream(event, '/catalog/en');
  assert.deepEqual([first.status, first.etag, first.data], [200, '"v7-en"', { labels: { a: 'A' } }]);
  assert.isNull(new Headers(calls[0]!.headers).get('if-none-match'), 'no validator unless the caller holds one');
  const again = await transport.upstream(event, '/catalog/en', { ifNoneMatch: '"v7-en"' });
  assert.deepEqual([again.status, again.data, again.etag], [304, null, '"v7-en"']);
  assert.strictEqual(new Headers(calls[1]!.headers).get('if-none-match'), '"v7-en"');
  // A 304 to a call that sent no validator, and a 304 with a body, are not answers to this read.
  assert.strictEqual((await rejected(transport.upstream(event, '/catalog/en'))).code, 'Bff.InvalidBackendResponse');
  assert.strictEqual((await rejected(transport.upstream(event, '/catalog/en', { ifNoneMatch: 'W/"v7"' }))).code, 'Bff.InvalidBackendResponse');
  assert.strictEqual(calls.length, 4);
  for (const tag of ['v7', '"a"b"', '*', '"a", "b"', `"${'x'.repeat(201)}"`, '"tab\t"']) {
    const error = await rejected(transport.upstream(event, '/catalog/en', { ifNoneMatch: tag }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidInput', 400], tag);
  }
  const elsewhere = await rejected(transport.upstream(event, '/orders/0123abcd', { ifNoneMatch: '"v1"' }));
  assert.deepEqual([elsewhere.code, elsewhere.status], ['Bff.InvalidConfiguration', 503], 'a route that does not declare it never gets a validator');
  assert.strictEqual(calls.length, 4, 'refused validators send nothing');
});

test('a conditional write route sends the one tag of its precondition, and a 412 reaches the caller with its code', async () => {
  const document: RouteMatcher = { method: 'PUT', path: /^\/documents\/[a-z]+$/, conditional: true };
  const changed = new Response(JSON.stringify({ code: 'Documents.Changed' }), { status: 412, headers: { 'content-type': 'application/json' } });
  const { transport, event, calls } = setup([new Response(null, { status: 204, headers: { etag: '"v2"' } }), new Response(null, { status: 204 }), changed, new Response(null, { status: 412 })], { routes: [...routes, document] });
  const put = (options: Record<string, unknown> = {}) => transport.upstream(event, '/documents/a', { method: 'PUT', body: {}, ...options });
  const saved = await put({ ifMatch: '"v1"' });
  assert.deepEqual([saved.status, saved.etag], [204, '"v2"']);
  assert.strictEqual(calls[0]!.headers.get('if-match'), '"v1"');
  assert.isNull(calls[0]!.headers.get('if-none-match'));
  await put();
  assert.isNull(calls[1]!.headers.get('if-match'), 'no precondition unless the caller holds a tag');
  const refused = await rejected(put({ ifMatch: '"v1"' }));
  assert.deepEqual([refused.code, refused.status, refused.source], ['Documents.Changed', 412, 'backend']);
  const bare = await rejected(put({ ifMatch: '"v1"' }));
  assert.deepEqual([bare.code, bare.status], ['Backend.RequestFailed', 412], 'an answer without a code keeps its status');
});

test('a precondition the route does not declare, or that is not one strong tag, sends nothing', async () => {
  const conditional: RouteMatcher[] = [{ method: 'PUT', path: /^\/documents\/[a-z]+$/, conditional: true }, { method: 'GET', path: /^\/documents\/[a-z]+$/, conditional: true }];
  const { transport, event, calls } = setup([], { routes: [...routes, ...conditional] });
  for (const tag of ['v1', 'W/"v1"', '*', '"a", "b"', '"a"b"', '', '""', `"${'x'.repeat(201)}"`, '"a"\r\nx: y', 7]) {
    const error = await rejected(transport.upstream(event, '/documents/a', { method: 'PUT', body: {}, ifMatch: tag as string }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidInput', 400], String(tag));
  }
  for (const [path, options] of [
    ['/orders', { method: 'POST', body: {}, ifMatch: '"v1"' }],
    ['/documents/a', { ifMatch: '"v1"' }],
    ['/documents/a', { method: 'PUT', body: {}, ifNoneMatch: '"v1"' }],
  ] as const) {
    const error = await rejected(transport.upstream(event, path, options));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidConfiguration', 503], JSON.stringify(options));
  }
  assert.lengthOf(calls, 0);
  const product = setup([tasselliSuccessResponse({})], { routes: conditional, extraHeaders: () => ({ 'If-Match': '"x"' }) });
  let failure: unknown;
  try {
    await product.transport.upstream(product.event, '/documents/a', { method: 'PUT', body: {} });
  } catch (error) {
    failure = error;
  }
  assert.instanceOf(failure, TypeError, 'a product header cannot add one');
});

test('a 304 on a route that is not conditional is a backend fault, and product headers cannot add a validator', async () => {
  const { transport, event } = setup([new Response(null, { status: 304 })]);
  assert.strictEqual((await rejected(transport.upstream(event, '/orders/0123abcd'))).code, 'Bff.InvalidBackendResponse');
  const product = setup([tasselliSuccessResponse({})], { extraHeaders: () => ({ 'If-None-Match': '"x"' }) });
  try {
    await product.transport.upstream(product.event, '/orders/0123abcd');
    assert.fail('expected a TypeError');
  } catch (error) {
    assert.instanceOf(error, TypeError);
  }
});

test('the resolved presentation is a pair: neither or both valid pass, one alone or either malformed is a 502', async () => {
  const answer = (headers: Record<string, string>) => new Response(null, { status: 204, headers });
  const cases: [Record<string, string>, boolean][] = [
    [{}, true],
    [{ 'x-resolved-locale': 'de', 'x-resolved-timezone': 'Europe/Berlin' }, true],
    [{ 'x-resolved-locale': 'de' }, false],
    [{ 'x-resolved-timezone': 'Europe/Berlin' }, false],
    [{ 'x-resolved-locale': 'xx', 'x-resolved-timezone': 'Europe/Berlin' }, false],
    [{ 'x-resolved-locale': 'de', 'x-resolved-timezone': 'Europe/Berlin<' }, false],
  ];
  for (const [headers, ok] of cases) {
    const { transport, event } = setup([answer(headers)]);
    if (ok) assert.strictEqual((await transport.upstream(event, '/orders/0123abcd')).status, 204, JSON.stringify(headers));
    else assert.deepEqual([(await rejected(transport.upstream(event, '/orders/0123abcd'))).status], [502], JSON.stringify(headers));
  }
});

test('a typed projection replaces the success body, and an invalid member answers a 502 without detail', async () => {
  const parse = (data: unknown) => {
    const value = (data as { value?: { total?: unknown } }).value;
    if (typeof value?.total !== 'number') throw new TypeError('total');
    return { total: value.total };
  };
  const { transport, event } = setup([tasselliSuccessResponse({ total: 3, secret: 'x' }), tasselliSuccessResponse({ total: '3' })]);
  assert.deepEqual((await transport.upstream(event, '/orders/0123abcd', { parse })).data, { total: 3 }, 'nothing unparsed passes');
  const error = await rejected(transport.upstream(event, '/orders/0123abcd', { parse }));
  assert.deepEqual([error.code, error.status, error.params], ['Bff.InvalidBackendResponse', 502, undefined]);
});

test('a rate limit keeps its exact deadline apart from the capped wait, and errors stay bounded', async () => {
  const limited = (seconds: string) => new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded', params: { limit: 5, note: 'x'.repeat(101), stack: { deep: true } }, detail: 'internal' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': seconds } });
  const { transport, event } = setup([limited('3600'), limited('172800')]);
  const before = Date.now();
  const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.strictEqual(error.retryAfterSeconds, 300, 'the wait the browser shows is capped');
  assert.ok(error.retryAt! >= before + 3_600_000 && error.retryAt! <= Date.now() + 3_600_000, 'the deadline is exact');
  assert.deepEqual(error.params, { limit: 5 }, 'only short strings and finite numbers');
  const body = await errorResponse(error, event).json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'params', 'retryAfterSeconds', 'retryAt', 'source', 'status', 'traceId']);
  assert.strictEqual(body.retryAt, error.retryAt);
  assert.isUndefined((await rejected(transport.upstream(event, '/orders/0123abcd'))).retryAt, 'a deadline beyond a day is dropped');
});

test('a 401 authentication lockout keeps its Retry-After, flat or in an envelope, with the status unchanged', async () => {
  const flat = new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded', traceId: '0af7651916cd43dd8448eb211c80319c' }), { status: 401, headers: { 'content-type': 'application/json', 'retry-after': '30', 'x-internal': 'secret' } });
  const enveloped = tasselliErrorResponse('Authentication.AttemptsExceeded', { status: 401, headers: { 'retry-after': '3600' } });
  const { transport, event } = setup([flat, enveloped]);
  const before = Date.now();
  const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.source, error.retryAfterSeconds], ['Authentication.AttemptsExceeded', 401, 'backend', 30]);
  assert.ok(error.retryAt! >= before + 30_000 && error.retryAt! <= Date.now() + 30_000, 'the deadline is exact');
  const response = errorResponse(error, event);
  assert.strictEqual(response.status, 401);
  assert.deepEqual([...response.headers.keys()].sort(), ['cache-control', 'content-type', 'retry-after'], 'no other upstream header passes');
  assert.strictEqual(response.headers.get('retry-after'), '30');
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'retryAfterSeconds', 'retryAt', 'source', 'status', 'traceId']);
  assert.deepEqual([body.status, body.retryAfterSeconds], [401, 30]);
  const capped = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([capped.code, capped.status, capped.retryAfterSeconds], ['Authentication.AttemptsExceeded', 401, 300], 'the envelope code counts too, capped as a 429');
});

test('a 401 lockout reads Retry-After exactly as a 429 does', async () => {
  const values = ['1', '30', '86400', '100000', '0', '-5', '1.5', ' 30', '30 ', '+30', '0x1e', '9999999999', '', 'Wed, 21 Oct 2026 07:28:00 GMT'];
  const answer = (status: number, value: string) =>
    new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded' }), { status, headers: { 'content-type': 'application/json', 'retry-after': value } });
  for (const value of values) {
    const { transport, event } = setup([answer(429, value), answer(401, value)]);
    const limited = await rejected(transport.upstream(event, '/orders/0123abcd'));
    const locked = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.strictEqual(locked.retryAfterSeconds, limited.retryAfterSeconds, `wait for "${value}"`);
    assert.strictEqual(locked.retryAt === undefined, limited.retryAt === undefined, `deadline for "${value}"`);
    if (limited.retryAt !== undefined) assert.ok(Math.abs(locked.retryAt! - limited.retryAt) < 1_000, `deadline for "${value}"`);
    assert.strictEqual(errorResponse(locked, event).headers.get('retry-after'), errorResponse(limited, event).headers.get('retry-after'), `header for "${value}"`);
  }
  const { transport, event } = setup([answer(401, '30'), answer(401, '0'), answer(401, '-5'), answer(401, '100000'), answer(401, 'Wed, 21 Oct 2026 07:28:00 GMT')]);
  const seen = [];
  for (let index = 0; index < 5; index++) {
    const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    seen.push([error.retryAfterSeconds, error.retryAt === undefined]);
  }
  assert.deepEqual(seen, [[30, false], [undefined, true], [undefined, true], [300, true], [undefined, true]], 'zero, negative and dates are dropped; beyond a day only the capped wait stays');
});

test('a 409 for an idempotency key whose first request still runs keeps its Retry-After, and no other 409 does', async () => {
  const conflict = (code: string, status = 409) => tasselliErrorResponse(code, { status, headers: { 'retry-after': '5' } });
  const { transport, event } = setup([conflict('Idempotency.InProgress'), conflict('Idempotency.ResponseNotRecorded'), conflict('Authentication.Conflict'), conflict('Idempotency.InProgress', 422)]);
  const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
  assert.deepEqual([error.code, error.status, error.retryAfterSeconds, error.retryAt === undefined], ['Idempotency.InProgress', 409, 5, false]);
  const response = errorResponse(error, event);
  assert.strictEqual(response.headers.get('retry-after'), '5');
  assert.strictEqual((await response.json()).retryAfterSeconds, 5);
  for (const label of ['not recorded', 'a product conflict', 'another status']) {
    const other = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.deepEqual([other.retryAfterSeconds, other.retryAt], [undefined, undefined], label);
  }
});

test('any other 401, and a lockout code on a status other than 401, 429 or 503, drops Retry-After', async () => {
  const header = { 'content-type': 'application/json', 'retry-after': '30' };
  const answers = [
    new Response(JSON.stringify({ code: 'Authentication.InvalidSession' }), { status: 401, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.Unauthorized' }), { status: 401, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.MfaLoginRequired' }), { status: 401, headers: header }),
    new Response(null, { status: 401, headers: { 'retry-after': '30' } }),
    new Response('{"code":"Authentication.AttemptsExceeded"}', { status: 401, headers: { 'content-type': 'text/plain', 'retry-after': '30' } }),
    new Response(JSON.stringify({ code: 'authentication.attemptsexceeded' }), { status: 401, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.AttemptsExceededNow' }), { status: 401, headers: header }),
    new Response(JSON.stringify({ code: 'Bff.AttemptsExceeded' }), { status: 401, headers: header }),
    new Response(JSON.stringify({ isSuccess: true, error: { code: 'Authentication.AttemptsExceeded' } }), { status: 401, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded' }), { status: 400, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded' }), { status: 403, headers: header }),
    new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded' }), { status: 422, headers: header }),
  ];
  const { transport, event } = setup(answers);
  for (const [index] of answers.entries()) {
    const error = await rejected(transport.upstream(event, '/orders/0123abcd'));
    assert.deepEqual([error.retryAfterSeconds, error.retryAt], [undefined, undefined], `answer ${index}`);
    const response = errorResponse(error, event);
    assert.isNull(response.headers.get('retry-after'), `answer ${index}`);
    assert.notProperty(await response.json(), 'retryAfterSeconds', `answer ${index}`);
  }
});

test('a bulk refusal names its person only on a declared route and only as a canonical Guid', async () => {
  const bulk: RouteMatcher = { method: 'POST', path: /^\/roles\/assignments$/, errorUserId: true };
  const person = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const refusal = (userId: unknown, status = 409) =>
    new Response(JSON.stringify({ code: 'Roles.VersionConflict', userId, name: 'Jane', email: 'jane@example.test', traceId: '0af7651916cd43dd8448eb211c80319c' }), { status, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
  const { transport, event } = setup([refusal(person), refusal(person.toUpperCase()), refusal(`${person} `), refusal(42), refusal(person, 429), refusal(person)], { routes: [...routes, bulk] });
  const named = await rejected(transport.upstream(event, '/roles/assignments', { method: 'POST', body: {} }));
  assert.strictEqual(named.userId, person);
  const body = await errorResponse(named, event).json();
  assert.strictEqual(body.userId, person);
  assert.notProperty(body, 'name');
  assert.notProperty(body, 'email');
  assert.strictEqual(body.traceId, '0af7651916cd43dd8448eb211c80319c', 'the trace is kept');
  for (const label of ['upper case', 'padded', 'not a string']) assert.isUndefined((await rejected(transport.upstream(event, '/roles/assignments', { method: 'POST', body: {} }))).userId, label);
  const limited = await rejected(transport.upstream(event, '/roles/assignments', { method: 'POST', body: {} }));
  assert.deepEqual([limited.userId, limited.retryAfterSeconds], [person, 30], 'Retry-After is kept beside it');
  // The same answer on a route that does not declare it drops the person.
  const plain = setup([refusal(person)]);
  assert.isUndefined((await rejected(plain.transport.upstream(plain.event, '/orders', { method: 'POST', body: {} }))).userId);
});

// A backend reached only through a platform binding (a Workers service or VPC binding): no public backend origin.
const bindingConfig = (origin?: string) =>
  defineBffConfig(() => ({
    publicOrigin: 'https://app.example',
    backendBinding: 'BACKEND',
    ...(origin === undefined ? {} : { backendOrigin: origin }),
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
  }));

function bindingSetup(env: unknown, origin?: string) {
  const transport = createTransport({ config: bindingConfig(origin), routes, bindings: () => env });
  const event = requestEvent({ url: 'https://app.example/api/orders', headers: { host: 'app.example', origin: 'https://evil.example' }, locals: { trace: { ...trace } }, clientAddress: '198.51.100.7' });
  return { transport, event };
}

async function withoutGlobalFetch<T>(run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('the global fetch must not be called'));
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('a backend binding carries every request with the Kit headers and needs no public backend origin', async () => {
  const fake = fakeSend([tasselliSuccessResponse([{ id: 1 }]), tasselliSuccessResponse(null)]);
  const binding = { fetch: fake.send(requestEvent()).fetch };
  const { transport, event } = bindingSetup({ BACKEND: binding });
  await withoutGlobalFetch(() => transport.upstream(event, '/orders', { query: '?page=2' }));
  const sent = fake.calls[0]!;
  assert.strictEqual(sent.url, 'https://backend.invalid/orders?page=2', 'a reserved origin that never resolves');
  assert.strictEqual(sent.headers.get('origin'), 'https://app.example', 'the public origin, never the browser one');
  assert.strictEqual(sent.headers.get('x-bff-secret'), 's'.padEnd(40, '01234'));
  assert.match(sent.headers.get('traceparent')!, new RegExp(`^00-${trace.traceId}-[0-9a-f]{16}-01$`));
  assert.strictEqual(sent.redirect, 'manual');
  await rejected(transport.upstream(event, '/admin'));
  assert.lengthOf(fake.calls, 1, 'the route allowlist still decides before the binding is called');
  await transport.upstream(event, '/orders/0123abcd/cancel', { method: 'POST' });
  assert.strictEqual(fake.calls[1]!.url, 'https://backend.invalid/orders/0123abcd/cancel');
});

test('a binding origin names the scheme and Host the binding receives', async () => {
  const fake = fakeSend([tasselliSuccessResponse(null)]);
  const { transport, event } = bindingSetup({ BACKEND: { fetch: fake.send(requestEvent()).fetch } }, 'http://api.internal:8080');
  await transport.upstream(event, '/orders');
  assert.strictEqual(fake.calls[0]!.url, 'http://api.internal:8080/orders');
});

test('a missing binding, or one without fetch, answers 503 Bff.InvalidConfiguration and never uses the network', async () => {
  for (const env of [undefined, {}, { BACKEND: undefined }, { BACKEND: {} }, { BACKEND: { fetch: 'https://api.example' } }, 'env']) {
    const { transport, event } = bindingSetup(env);
    const error = await withoutGlobalFetch(() => rejected(transport.upstream(event, '/orders')));
    assert.strictEqual(error.code, 'Bff.InvalidConfiguration');
    assert.strictEqual(error.status, 503);
  }
  const transport = createTransport({ config: bindingConfig(), routes });
  const error = await withoutGlobalFetch(() => rejected(transport.upstream(requestEvent({ locals: { trace: { ...trace } } }), '/orders')));
  assert.strictEqual(error.code, 'Bff.InvalidConfiguration', 'no bindings function at all');
  assert.throws(() => createTransport({ config: bindingConfig(), routes, bindings: {} as () => unknown }), TypeError);
});

test('forwardPublicOrigin sends the configured public address, whatever the browser sends, and nobody else can', async () => {
  const forwarding = (forwardPublicOrigin?: boolean) =>
    defineBffConfig(() => ({ publicOrigin: 'https://app.example:8443', backendBinding: 'BACKEND', forwardPublicOrigin, bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));
  const event = () =>
    requestEvent({
      url: 'https://evil.example/api/orders',
      headers: { host: 'evil.example', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example', 'x-forwarded-for': '1.2.3.4', forwarded: 'host=evil.example' },
      locals: { trace: { ...trace } },
    });
  const fake = fakeSend(() => tasselliSuccessResponse(null));
  const on = { config: forwarding(true), routes, send: fake.send };
  await createTransport(on).upstream(event(), '/orders', { method: 'POST', body: {} });
  const names = (request: Request) => [...request.headers.keys()].filter((name) => name.includes('forwarded'));
  assert.deepEqual(names(fake.calls[0]!), ['x-forwarded-host', 'x-forwarded-proto']);
  assert.deepEqual([fake.calls[0]!.headers.get('x-forwarded-proto'), fake.calls[0]!.headers.get('x-forwarded-host')], ['https', 'app.example:8443']);

  for (const name of ['X-Forwarded-Proto', 'x-forwarded-host']) {
    const strategy = { headers: { [name]: 'evil.example' } };
    await createTransport(on).upstream(event(), '/orders', strategy).then(() => assert.fail(name), (error: Error) => assert.match(error.message, /owned by the Kit transport/));
    const extra = createTransport({ ...on, extraHeaders: () => ({ [name]: 'evil.example' }) });
    await extra.upstream(event(), '/orders').then(() => assert.fail(name), (error: Error) => assert.match(error.message, /extraHeaders cannot set/));
    assert.lengthOf(fake.calls, 1, 'nothing was sent');
  }

  for (const setting of [undefined, false]) await createTransport({ ...on, config: forwarding(setting) }).upstream(event(), '/orders');
  assert.deepEqual(fake.calls.slice(1).map(names), [[], []], 'off, no such header is sent');
  await createTransport({ ...on, config: forwarding() }).upstream(event(), '/orders', { headers: { 'X-Forwarded-Host': 'set.by.strategy' } });
  assert.strictEqual(fake.calls[3]!.headers.get('x-forwarded-host'), 'set.by.strategy', 'off, a strategy keeps the names it had');
});

test('a custom send port still wins over the configured binding', async () => {
  const fake = fakeSend([tasselliSuccessResponse(null)]);
  const transport = createTransport({ config: bindingConfig(), routes, send: fake.send, bindings: () => ({}) });
  await transport.upstream(requestEvent({ locals: { trace: { ...trace } } }), '/orders');
  assert.strictEqual(fake.calls[0]!.url, 'https://backend.test/orders');
});

test('through a binding, a Location naming the backend is removed and any other one is kept', async () => {
  const responses = [
    new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/o/oauth2/auth' } }),
    new Response(null, { status: 302, headers: { location: 'https://backend.invalid/internal' } }),
    new Response(null, { status: 302, headers: { location: '/relative' } }),
    new Response(null, { status: 302, headers: { location: 'https://api.internal/internal' } }),
  ];
  const fake = fakeSend(responses);
  const redirecting = [{ method: 'GET' as const, path: /^\/orders\/[0-9a-f]{8}$/, redirect: true }];
  const binding = { BACKEND: { fetch: fake.send(requestEvent()).fetch } };
  const event = requestEvent({ locals: { trace: { ...trace } } });
  const bare = createTransport({ config: bindingConfig(), routes: redirecting, bindings: () => binding });
  assert.strictEqual((await bare.upstream(event, '/orders/0123abcd')).headers.get('location'), 'https://accounts.google.com/o/oauth2/auth', 'no configured origin is no reason to drop it');
  assert.isNull((await bare.upstream(event, '/orders/0123abcd')).headers.get('location'));
  assert.isNull((await bare.upstream(event, '/orders/0123abcd')).headers.get('location'));
  const named = createTransport({ config: bindingConfig('https://api.internal'), routes: redirecting, bindings: () => binding });
  assert.isNull((await named.upstream(event, '/orders/0123abcd')).headers.get('location'));
});

const ticket = `${'T'.repeat(22)}.${'s'.repeat(43)}`;
const confirmable: RouteMatcher[] = [
  { method: 'DELETE', path: /^\/projects\/[0-9a-f]{8}$/, confirmable: true, bodyless: true },
  { method: 'POST', path: /^\/orders$/ },
];

test('a confirmable route carries the operation key, the expected guard and the action ticket in their own headers', async () => {
  const { transport, event, calls } = setup([tasselliSuccessResponse({}), tasselliSuccessResponse({})], { routes: confirmable });
  await transport.upstream(event, '/projects/0123abcd', { method: 'DELETE', idempotencyKey: 'k'.repeat(24), requireIdempotent: true, actionExpected: true });
  assert.strictEqual(calls[0]!.headers.get('idempotency-key'), 'k'.repeat(24), 'the key goes without idempotent: true');
  assert.strictEqual(calls[0]!.headers.get('x-tasselli-action-expected'), '1');
  assert.isNull(calls[0]!.headers.get('x-tasselli-action-ticket'));
  await transport.upstream(event, '/projects/0123abcd', { method: 'DELETE', idempotencyKey: 'k'.repeat(24), actionTicket: ticket });
  assert.strictEqual(calls[1]!.headers.get('x-tasselli-action-ticket'), ticket);
  assert.isNull(calls[1]!.headers.get('x-tasselli-action-expected'));
});

test('the expected guard and the action ticket never reach a route that is not confirmable', async () => {
  const { transport, event, calls } = setup([tasselliSuccessResponse({})], { routes: confirmable });
  for (const extra of [{ actionExpected: true }, { actionTicket: ticket }]) {
    const error = await rejected(transport.upstream(event, '/orders', { method: 'POST', body: {}, ...extra }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidConfiguration', 503]);
  }
  assert.lengthOf(calls, 0, 'nothing is sent');
});

test('a malformed action ticket is refused before it is sent', async () => {
  const { transport, event, calls } = setup([tasselliSuccessResponse({})], { routes: confirmable });
  for (const bad of ['', 'abc', `${'T'.repeat(22)}.${'s'.repeat(42)}`, `${ticket}\r\nx: y`]) {
    const error = await rejected(transport.upstream(event, '/projects/0123abcd', { method: 'DELETE', actionTicket: bad }));
    assert.strictEqual(error.code, 'Bff.InvalidConfiguration');
  }
  assert.lengthOf(calls, 0);
});

test('a product cannot set the action ticket or the expected guard in extraHeaders', async () => {
  for (const name of ['X-Tasselli-Action-Ticket', 'x-tasselli-action-expected']) {
    const { transport, event } = setup([tasselliSuccessResponse({})], { routes: confirmable, extraHeaders: () => ({ [name]: '1' }) });
    let failure: unknown;
    try {
      await transport.upstream(event, '/projects/0123abcd', { method: 'DELETE' });
    } catch (error) {
      failure = error;
    }
    assert.instanceOf(failure, TypeError, name);
  }
});

test('an error that carries a held challenge answers it as the challenge member, and no other error does', async () => {
  const challenge = {
    originalRequestId: 'r'.repeat(24),
    action: 'project.delete',
    reason: 'required' as const,
    resource: { kind: 'project', displayName: 'Billing API' },
    count: 1,
    phrase: { text: 'Billing API', caseSensitive: false },
    assurance: null,
    methods: ['totp'],
    attemptsLeft: 5,
    expiresAt: '2026-12-04T10:05:00+00:00',
  };
  const answer = errorResponse(new AppError('Bff.ActionConfirmationRequired', 403, { challenge }), { locals: { trace: { ...trace } } });
  assert.strictEqual(answer.status, 403);
  assert.deepEqual(((await answer.json()) as { challenge: unknown }).challenge, challenge);
  const plain = errorResponse(new AppError('Bff.InvalidInput', 400), { locals: { trace: { ...trace } } });
  assert.notProperty(await plain.json(), 'challenge');
});

test('a remembered factor goes in its own header when it has the secret shape, and a product cannot set that header', async () => {
  const secret = 'S'.padEnd(43, '01234');
  const { transport, event, calls } = setup([tasselliSuccessResponse({})], { routes: confirmable });
  await transport.upstream(event, '/orders', { method: 'POST', body: {}, rememberedFactor: secret });
  assert.strictEqual(calls[0]!.headers.get('x-tasselli-remembered-factor'), secret);
  for (const bad of ['', 'abc', `${'S'.repeat(42)}!`, `${secret}\r\nx: y`]) {
    const error = await rejected(transport.upstream(event, '/orders', { method: 'POST', body: {}, rememberedFactor: bad }));
    assert.strictEqual(error.code, 'Bff.InvalidConfiguration', bad);
  }
  assert.lengthOf(calls, 1, 'a malformed one is never sent');
  const spoof = setup([tasselliSuccessResponse({})], { routes: confirmable, extraHeaders: () => ({ 'X-Tasselli-Remembered-Factor': secret }) });
  let failure: unknown;
  try {
    await spoof.transport.upstream(spoof.event, '/orders', { method: 'POST', body: {} });
  } catch (error) {
    failure = error;
  }
  assert.instanceOf(failure, TypeError);
});

const checked: RouteMatcher = { method: 'POST', path: /^\/customers$/, errorFields: true };
const invalid = (error: unknown) => new Response(JSON.stringify({ isSuccess: false, error }), { status: 400, headers: { 'content-type': 'application/json' } });
const refusedFields = async (error: unknown, route: RouteMatcher = checked) => {
  const { transport, event } = setup([invalid(error)], { routes: [...routes, route] });
  const failure = await rejected(transport.upstream(event, '/customers', { method: 'POST', body: {} }));
  const answer = errorResponse(failure, event);
  return { failure, body: (await answer.json()) as { code: string; fields?: unknown } };
};
const general = (errors: unknown) => ({ code: 'Validation.General', description: 'canary general', errors });
const entry = (field: unknown, code: unknown = 'NotEmptyValidator', max?: unknown) => ({ code, description: 'canary text', field, ...(max === undefined ? {} : { max }) });

test('a route with errorFields names the fields of both shapes, without any text of the backend', async () => {
  const one = await refusedFields({ code: 'Customer.NameTooLong', description: 'canary: Jane is too long', field: 'name', max: 80 });
  assert.deepEqual(one.failure.fields, [{ field: 'name', code: 'Customer.NameTooLong', max: 80 }]);
  assert.deepEqual(one.body.fields, [{ field: 'name', code: 'Customer.NameTooLong', max: 80 }]);
  const several = await refusedFields(general([entry('lines[0].postalCode'), entry('matrix[1][2]', 'Customer.Bad_value', null), entry('vat_number', 'PredicateValidator', 0), { code: 'Order.Rule', description: 'canary rule' }]));
  const expected = [{ field: 'lines[0].postalCode', code: 'NotEmptyValidator' }, { field: 'matrix[1][2]', code: 'Customer.Bad_value' }, { field: 'vat_number', code: 'PredicateValidator', max: 0 }];
  assert.strictEqual(several.failure.code, 'Validation.General');
  assert.deepEqual(several.failure.fields, expected);
  assert.deepEqual(several.body.fields, expected);
  assert.notInclude(JSON.stringify([one.body, several.body]), 'canary');
});

test('an entry that does not fit is left out, and a list keeps the first 20 that do', async () => {
  const longest = 'a'.repeat(100);
  const code = 'C'.repeat(64);
  const bad = [
    entry(`${longest}a`), entry('name', `${code}C`), entry(''), entry('a b'), entry('<img>'), entry('a..b'), entry('a.'), entry('.a'), entry('a[x]'), entry('a[]'), entry('[0]'), entry('citt\u00e0'), entry('a\n'), entry(7),
    entry('name', 'Bff.InvalidInput'), entry('name', 'has space'), entry('name', 'a-b'), entry('name', ''), entry('name', 7), entry('name', 'Max', -1), entry('name', 'Max', 1.5), entry('name', 'Max', '10'),
    null, 'name', [], {},
  ];
  assert.isUndefined((await refusedFields(general(bad))).failure.fields);
  const fitting = [entry(longest, code), ...Array.from({ length: 24 }, (_, index) => entry(`f${index}`))];
  const { failure, body } = await refusedFields(general([...bad, ...fitting]));
  assert.lengthOf(failure.fields!, 20);
  assert.deepEqual(failure.fields![0], { field: longest, code });
  assert.strictEqual(failure.fields![19]!.field, 'f18');
  assert.deepEqual(body.fields, failure.fields);
});

test('an answer without fields, with a malformed list or on a route without errorFields is as before', async () => {
  for (const error of [{ code: 'Validation.General' }, general('name'), general({ 0: entry('name') }), general([]), general(null), undefined, 'name']) {
    const { failure, body } = await refusedFields(error);
    assert.isUndefined(failure.fields, JSON.stringify(error));
    assert.notProperty(body, 'fields');
  }
  const plain = await refusedFields(general([entry('name')]), { method: 'POST', path: /^\/customers$/ });
  assert.isUndefined(plain.failure.fields);
  assert.notProperty(plain.body, 'fields');
  // A flat body is no envelope, whatever it names.
  const flat = setup([new Response(JSON.stringify({ code: 'Customer.Bad', field: 'name', errors: [entry('name')] }), { status: 400, headers: { 'content-type': 'application/json' } })], { routes: [...routes, checked] });
  assert.isUndefined((await rejected(flat.transport.upstream(flat.event, '/customers', { method: 'POST', body: {} }))).fields);
});

test('errorResponse bounds the fields of an AppError the application built', async () => {
  const { event } = setup([]);
  const built = new AppError('Customer.Bad', 400, { fields: [{ field: 'name', code: 'Required', description: 'canary' } as never, { field: 'a b', code: 'Required' }] });
  assert.deepEqual(((await errorResponse(built, event).json()) as { fields: unknown }).fields, [{ field: 'name', code: 'Required' }]);
});
