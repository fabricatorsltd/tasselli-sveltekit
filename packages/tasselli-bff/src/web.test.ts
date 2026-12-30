import { defineRoutes } from '@tasselli/seo/policy';
import { PageNotFoundError } from '@tasselli/seo/head';
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { BffEvent } from './event.ts';
import { AppError, createTransport } from './transport.ts';
import { fakeSend } from './testing.ts';
import { createWebHandler, type WebHandlerOptions, type WebRoute } from './web.ts';

// Every rule of the web handler with a hostile request for it, on Node and in workerd.

const origin = 'https://app.example';
const settings = { publicOrigin: origin, backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en', 'de'], baseLocale: 'en' };
const config = defineBffConfig(() => settings);

interface Host {
  address?: string;
}
const ok = () => new Response('ok');
const route = (path: string, handler: WebRoute['handler'] = ok, rest: Partial<WebRoute> = {}): WebRoute => ({ method: 'GET', path, handler, ...rest });
const post = (path: string, handler: WebRoute['handler'] = ok, rest: Partial<WebRoute> = {}) => route(path, handler, { method: 'POST', ...rest });

const handlerOf = (routes: readonly WebRoute[], options: Partial<WebHandlerOptions<Host>> = {}) => createWebHandler<Host>({ config, routes, clientAddress: (_request, host) => host.address, ...options });

function request(path: string, init: RequestInit & { duplex?: 'half' } = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', 'app.example');
  return new Request(`${origin}${path}`, { ...init, headers });
}

type Handle = ReturnType<typeof handlerOf>;
const ask = async (handle: Handle, path: string, init?: RequestInit & { duplex?: 'half' }) => {
  const response = await handle(request(path, init), { address: '203.0.113.10' });
  if (!response) throw new Error(`${path} was left to the host`);
  return response;
};
const codeOf = async (response: Response) => [response.status, ((await response.json()) as { code?: string }).code];

async function quiet<T>(run: () => Promise<T>): Promise<{ result: T; log: unknown[][] }> {
  const log: unknown[][] = [];
  const before = console.error;
  console.error = (...line) => void log.push(line);
  try {
    return { result: await run(), log };
  } finally {
    console.error = before;
  }
}

/** A body of `chunks` chunks of 1 KiB, or without an end, that counts what was taken of it. */
function chunked(chunks = Infinity) {
  const taken = { chunks: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (taken.chunks >= chunks) return controller.close();
        taken.chunks++;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel: () => void (taken.cancelled = true),
    },
    { highWaterMark: 0 },
  );
  return { body, taken, duplex: 'half' as const };
}

test('a route gets its parameters decoded once, and its answer the headers of every answer', async () => {
  let seen: BffEvent | undefined;
  const handle = handlerOf([route('/api/orders/{id}', (event) => ((seen = event), new Response('order')))]);
  const response = await ask(handle, '/api/orders/a%20b%2541?x=1');
  assert.equal(await response.text(), 'order');
  assert.deepEqual([seen!.params, seen!.route.id, seen!.url.search, seen!.getClientAddress(), seen!.platform], [{ id: 'a b%41' }, '/api/orders/[id]', '?x=1', '203.0.113.10', { address: '203.0.113.10' }]);
  const headers = Object.fromEntries(response.headers);
  assert.match(headers['x-trace-id']!, /^[0-9a-f]{32}$/);
  assert.deepInclude(headers, { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-language': 'en', vary: 'Cookie, Accept-Language' });
});

test('the event keeps the rules of an adapter: one cookies object, own members, methods without this', async () => {
  let checked = false;
  const handle = handlerOf([
    route('/api/x', (event) => {
      const copy = { ...event };
      assert.strictEqual(copy.cookies, event.cookies);
      const derived = Object.create(event.cookies) as typeof event.cookies;
      derived.set('a', '1', { path: '/' });
      assert.equal(event.cookies.get('a'), '1');
      copy.cookies.delete('sent', { path: '/' });
      assert.isUndefined(derived.get('sent'));
      assert.deepEqual(derived.getAll(), [{ name: 'a', value: '1' }]);
      copy.setHeaders({ 'x-own': 'yes' });
      assert.equal(copy.getClientAddress(), '203.0.113.10');
      checked = true;
      return ok();
    }),
  ]);
  const response = await ask(handle, '/api/x', { headers: { cookie: 'sent=1' } });
  assert.isTrue(checked);
  assert.equal(response.headers.get('x-own'), 'yes');
  assert.deepEqual(response.headers.getSetCookie(), ['a=1; Path=/; HttpOnly; Secure; SameSite=Lax', 'sent=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax']);
});

test('another host answers 421, by the header or by the URL', async () => {
  const handle = handlerOf([route('/api/x')]);
  assert.equal((await ask(handle, '/api/x', { headers: { host: 'evil.example' } })).status, 421);
  assert.equal((await ask(handle, '/index.html', { headers: { host: 'evil.example' } })).status, 421, 'also for a path that is the host\'s');
  const byUrl = handlerOf([route('/api/x')], { hostCheck: 'url' });
  assert.equal((await byUrl(new Request('https://evil.example/api/x', { headers: { host: 'app.example' } }), {}))!.status, 421);
});

test('a form from another origin, from null or without an origin answers 403 and runs nothing', async () => {
  let runs = 0;
  const count = () => (runs++, ok());
  const handle = handlerOf((['POST', 'PUT', 'PATCH', 'DELETE'] as const).map((method) => ({ method, path: '/api/x', handler: count })));
  const types = ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=b', 'Text/Plain ;charset=utf-8', undefined];
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const type of types) {
      const send = (from?: string) => ask(handle, '/api/x', { method, headers: { ...(type ? { 'content-type': type } : {}), ...(from ? { origin: from } : {}) } });
      for (const from of ['https://evil.example', 'null', 'http://app.example', undefined]) assert.deepEqual(await codeOf(await send(from)), [403, 'Bff.CsrfRejected'], `${method} ${type} ${from}`);
      assert.equal((await send(origin)).status, 200, `${method} ${type}`);
    }
  }
  assert.equal(runs, 16);
  assert.equal((await ask(handle, '/api/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200, 'no page of another site can send JSON without asking first');
  assert.deepEqual(await codeOf(await ask(handle, '/elsewhere', { method: 'POST' })), [403, 'Bff.CsrfRejected'], 'also where no route is');
});

test('a route takes a form of its own origins only, and crossOriginWrites leaves it that', async () => {
  const provider = 'https://appleid.apple.com';
  const routes = [post('/auth/callback', ok, { formOrigins: [provider] }), post('/auth/other', ok, { formOrigins: ['https://accounts.google.com'] }), post('/api/x')];
  for (const crossOriginWrites of [undefined, []]) {
    const handle = handlerOf(routes, { crossOriginWrites });
    const send = async (path: string, from: string, type = 'application/x-www-form-urlencoded') => (await ask(handle, path, { method: 'POST', headers: { origin: from, 'content-type': type }, body: 'a=1' })).status;
    assert.equal(await send('/auth/callback', provider), 200);
    assert.equal(await send('/auth/callback', 'https://accounts.google.com'), 403);
    assert.equal(await send('/auth/other', provider), 403);
    assert.deepEqual([await send('/auth/callback', provider, 'application/json'), await send('/auth/callback', 'https://evil.example', 'application/json'), await send('/auth/callback', 'null', 'application/json')], [200, 403, 403], 'its other writes too');
    assert.equal(await send('/api/x', provider), 403);
    assert.equal(await send('/api/x', provider, 'application/json'), crossOriginWrites ? 403 : 200);
  }
});

test('a path that is not plain matches nothing, and an unknown one is a JSON 404 under the API only', async () => {
  const handle = handlerOf([route('/api/files/{name}'), route('/api/files/{name}/content'), route('/')]);
  for (const path of ['/api/files/a%2Fcontent', '/api/files/a%5Cb', '/api/files/%zz', '/api/files/%ff', '/api//files/a', '/api/files/a/', '/api/files/', '/api', '/api/', '/api/none', '/%61pi/none', '/%61pi/a%2Fb', '/%61pi/%zz', '/%61pi//x']) {
    assert.deepEqual(await codeOf(await ask(handle, path)), [404, 'Bff.RouteRejected'], path);
  }
  for (const path of ['/apis', '/index.html', '//api/files/a', '/a%2Fb', '/api%2Fx', '/%zz/x', '/x/']) assert.isUndefined(await handle(request(path), {}), path);
  assert.equal((await ask(handle, '/')).status, 200);
  assert.equal((await ask(handle, '/x/../api/./files/a')).status, 200, 'the URL parser resolves these');
  assert.equal((await ask(handle, '/api/files\\a')).status, 200);
  assert.equal((await ask(handle, '/%61pi/files/a')).status, 200, 'the same path in other letters');
});

test('the order of the routes does not matter, and the path decides before the method', async () => {
  const name = (text: string) => () => new Response(text);
  const routes = [route('/api/{kind}/{id}', name('any')), { ...route('/api/preferences/digest', name('digest')), method: 'PUT' as const }, route('/api/preferences/{type}', name('type'))];
  for (const listed of [routes, [...routes].reverse()]) {
    const handle = handlerOf(listed);
    assert.equal(await (await ask(handle, '/api/preferences/mail')).text(), 'type');
    assert.equal(await (await ask(handle, '/api/other/1')).text(), 'any');
    const refused = await ask(handle, '/api/preferences/digest');
    assert.equal(refused.headers.get('allow'), 'PUT');
    assert.deepEqual(await codeOf(refused), [405, 'Bff.MethodNotAllowed']);
  }
  const get = await ask(handlerOf([route('/api/x')]), '/api/x', { method: 'OPTIONS' });
  assert.deepEqual([get.status, get.headers.get('allow'), get.headers.get('cache-control')], [405, 'GET, HEAD', 'private, no-store']);
});

test('a body past the limit answers 413, declared or not, and the rest is not taken', async () => {
  const read = async ({ request: sent }: BffEvent) => Response.json({ size: (await sent.arrayBuffer()).byteLength });
  // A route whose own reader hides what went wrong.
  const wrap = async ({ request: sent }: BffEvent) => {
    try {
      return Response.json({ size: (await sent.text()).length });
    } catch {
      throw new Error('unreadable');
    }
  };
  const handle = handlerOf([post('/api/default', read), post('/api/small', read, { bodyLimit: 2048 }), post('/api/large', read, { bodyLimit: 1_048_576 }), post('/api/wrap', wrap, { bodyLimit: 2048 }), post('/api/unread')]);
  const send = (path: string, chunks?: number, declared?: number) => {
    const { taken, ...sent } = chunked(chunks);
    return { taken, answer: ask(handle, path, { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream', ...(declared === undefined ? {} : { 'content-length': String(declared) }) }, ...sent }) };
  };
  assert.deepEqual(await (await send('/api/default', 512).answer).json(), { size: 524_288 });
  assert.deepEqual(await (await send('/api/small', 2).answer).json(), { size: 2048 });
  assert.deepEqual(await (await send('/api/large', 600).answer).json(), { size: 614_400 });
  for (const [path, most] of [['/api/default', 513], ['/api/small', 3], ['/api/wrap', 3]] as const) {
    const { answer, taken } = send(path);
    assert.deepEqual(await codeOf(await answer), [413, 'Bff.InputTooLarge'], path);
    assert.deepEqual([taken.chunks, taken.cancelled], [most, false], path);
  }
  const declared = send('/api/small', undefined, 2049);
  assert.deepEqual(await codeOf(await declared.answer), [413, 'Bff.InputTooLarge']);
  assert.equal(declared.taken.chunks, 0, 'nothing is read of a body that says it is too long');
  assert.equal((await send('/api/unread').answer).status, 200, 'a body nobody reads is not in the way');
});

test('the request left to the host is as it was, with its body', async () => {
  const handle = handlerOf([route('/api/x')]);
  const sent = request('/upload', { method: 'POST', headers: { origin }, body: 'for the host' });
  assert.isUndefined(await handle(sent, {}));
  assert.equal(await sent.text(), 'for the host');
});

test('the signal of the client reaches the route through the body limit', async () => {
  const client = new AbortController();
  let signal: AbortSignal | undefined;
  const handle = handlerOf([post('/api/x', (event) => ((signal = event.request.signal), ok()))]);
  const sent = request('/api/x', { method: 'POST', headers: { origin }, body: 'x', signal: client.signal });
  await handle(sent, {});
  assert.strictEqual(signal, sent.signal);
  client.abort();
  assert.isTrue(signal!.aborted);
});

test('HEAD runs the GET, which sees it, and drops the body', async () => {
  const { body, taken } = chunked();
  const seen: string[] = [];
  const handle = handlerOf([route('/api/stream', (event) => (seen.push(event.request.method), new Response(body, { headers: { 'content-type': 'text/event-stream', 'content-length': '7' } })))]);
  const response = await ask(handle, '/api/stream', { method: 'HEAD' });
  assert.deepEqual([response.status, response.body, response.headers.get('content-type'), response.headers.get('content-length')], [200, null, 'text/event-stream', '7']);
  assert.deepEqual([seen, taken.cancelled], [['HEAD'], true]);
  for (const [path, headers] of [['/api/none', {}], ['/api/x', { host: 'evil.example' }]] as const) assert.isNull((await ask(handle, path, { method: 'HEAD', headers })).body);
});

test('a GET or HEAD with a body, which Workers let through, reaches the route without it', async () => {
  let seen: Request | undefined;
  const handle = handlerOf([route('/api/x', (event) => ((seen = event.request), ok()))]);
  for (const method of ['GET', 'HEAD']) {
    const client = new AbortController();
    const sent = request('/api/x', { method, headers: { 'x-own': 'yes' }, signal: client.signal });
    // No Request can be made this way, only received.
    Object.defineProperty(sent, 'body', { value: chunked(1).body });
    assert.equal((await handle(sent, {}))!.status, 200, method);
    assert.deepEqual([seen!.method, seen!.body, seen!.headers.get('x-own'), seen!.url], [method, null, 'yes', sent.url]);
    assert.strictEqual(seen!.signal, sent.signal);
  }
});

test('an error answer has none of the headers the route set for its body, and keeps the cookies', async () => {
  const own = { 'Content-Type': 'application/pdf', 'content-length': '4000', 'content-encoding': 'gzip', 'content-disposition': 'attachment', etag: '"1"' };
  const handle = handlerOf([
    route('/api/x', (event) => {
      event.setHeaders({ ...own, 'x-own': 'yes' });
      event.cookies.set('a', '1', { path: '/' });
      if (event.url.search) throw new AppError('App.No', 409);
      return ok();
    }),
  ]);
  const refused = await ask(handle, '/api/x?no');
  assert.deepEqual([refused.headers.get('content-type'), refused.headers.get('content-length'), refused.headers.get('content-encoding'), refused.headers.get('content-disposition'), refused.headers.get('etag')], ['application/json', null, null, null, null]);
  assert.deepEqual([refused.headers.get('x-own'), refused.headers.getSetCookie().length], ['yes', 1]);
  assert.deepEqual(await codeOf(refused), [409, 'App.No']);
  assert.equal((await ask(handle, '/api/x')).headers.get('etag'), '"1"');
});

test('an AppError keeps its answer, a missing page is a 404, and anything else a 500 that says nothing', async () => {
  const secret = 'password=hunter2';
  const handle = handlerOf([
    route('/api/known', (event) => {
      event.cookies.set('rotated', '1', { path: '/' });
      event.setHeaders({ 'cache-control': 'public, max-age=60' });
      throw new AppError('Orders.Locked', 409, { retryAfterSeconds: 3 });
    }),
    route('/page', () => {
      throw new PageNotFoundError('Not found');
    }),
    route('/api/broken', () => {
      throw new Error(secret);
    }),
    route('/api/nothing', () => undefined as unknown as Response),
  ]);
  const known = await ask(handle, '/api/known');
  assert.deepEqual([known.headers.get('retry-after'), known.headers.get('cache-control'), known.headers.getSetCookie().length], ['3', 'private, no-store', 1], 'a cookie set before the error is kept, and the error never stored');
  assert.deepEqual(await codeOf(known), [409, 'Orders.Locked']);
  assert.deepEqual(await codeOf(await ask(handle, '/page')), [404, 'Bff.RouteRejected']);
  for (const path of ['/api/broken', '/api/nothing']) {
    const { result, log } = await quiet(() => ask(handle, path));
    const text = await result.text();
    assert.notInclude(text, 'hunter2');
    assert.deepInclude(JSON.parse(text), { code: 'Bff.Unexpected', status: 500, traceId: result.headers.get('x-trace-id') });
    assert.equal(log.length, 1);
    assert.include(String(log[0]![0]), `[trace ${result.headers.get('x-trace-id')}] GET ${path}`);
  }
});

test('a configuration that is not valid answers 503, and one that throws a finished 500', async () => {
  const refused = handlerOf([route('/api/x')], { config: defineBffConfig(() => ({ ...settings, bffSecret: 'short' })) });
  const { result } = await quiet(() => ask(refused, '/api/x'));
  assert.deepEqual(await codeOf(result), [503, 'Bff.InvalidConfiguration']);
  const throwing = handlerOf([route('/api/x')], {
    config: () => {
      throw new Error('vault down');
    },
  });
  const { result: broken } = await quiet(() => ask(throwing, '/api/x'));
  assert.deepEqual([broken.headers.get('cache-control'), broken.headers.get('x-frame-options')], ['private, no-store', 'DENY']);
  const text = await broken.text();
  assert.notInclude(text, 'vault');
  assert.deepInclude(JSON.parse(text), { code: 'Bff.Unexpected', status: 500, traceId: broken.headers.get('x-trace-id') });
});

test('a decoy answer comes before the routes, is never stored and varies on what would choose it', async () => {
  const fake = fakeSend(() => new Response(null, { status: 404 }));
  const answer = (event: BffEvent, entry: string) => {
    event.cookies.set('seen', '1', { path: '/' });
    return new Response(`none: ${entry}`, { status: 404, headers: { 'cache-control': 'public, max-age=600' } });
  };
  const handle = handlerOf([route('/api/x')], { honeypot: { send: fake.send, answer } });
  const decoy = await ask(handle, '/wp-login.php', { headers: { cookie: 'PARAGLIDE_LOCALE=de' } });
  assert.deepEqual([decoy.status, await decoy.text()], [404, 'none: /wp-login.php']);
  assert.deepEqual([decoy.headers.get('cache-control'), decoy.headers.get('vary'), decoy.headers.get('content-language'), decoy.headers.get('x-frame-options')], ['private, no-store', 'Cookie, Accept-Language', null, 'DENY']);
  assert.equal(decoy.headers.getSetCookie().length, 1);
  await Promise.resolve();
  assert.equal(new URL(fake.calls[0]!.url).pathname, '/wp-login.php');
  assert.equal(fake.calls[0]!.headers.get('x-bff-client-ip'), '203.0.113.10');
  assert.equal((await ask(handle, '/wp-login.php', { method: 'POST' })).status, 403, 'a form of another site is refused first, as SvelteKit does');
  const without = handlerOf([route('/api/x')], { honeypot: { send: fake.send } });
  assert.isUndefined(await without(request('/.env'), {}), 'without an answer the host gives its own');
});

test('no answer carries the cookies of another request, even one the route keeps', async () => {
  const kept = new Response(null, { status: 204 });
  const handle = handlerOf([
    route('/api/x', (event) => {
      const name = event.url.searchParams.get('name');
      if (name) event.cookies.set('who', name, { path: '/' });
      return kept;
    }),
  ]);
  assert.lengthOf((await ask(handle, '/api/x?name=ada')).headers.getSetCookie(), 1);
  assert.lengthOf((await ask(handle, '/api/x')).headers.getSetCookie(), 0);
});

test('a localized page of the list is redirected and served, and the visitor\'s language decides nothing else', async () => {
  const policy = defineRoutes({ public: ['/pricing'], localized: { locales: ['en', 'de'] } });
  const handle = handlerOf([route('/pricing', (event) => new Response(event.route.id))], { policy });
  const redirect = await ask(handle, '/pricing', { headers: { 'accept-language': 'de' } });
  assert.deepEqual([redirect.status, redirect.headers.get('location'), redirect.headers.get('vary')], [307, '/de/pricing', 'Accept-Language, Cookie']);
  const page = await ask(handle, '/de/pricing', { headers: { cookie: 'PARAGLIDE_LOCALE=en' } });
  assert.deepEqual([page.status, await page.text(), page.headers.get('content-language'), page.headers.get('cache-control'), page.headers.get('vary')], [200, '/pricing', 'de', 'private, max-age=60', null]);
  assert.isUndefined(await handle(request('/about'), {}));
});

test('the address of the client is the one the host names, and no header stands in for it', async () => {
  const fake = fakeSend(() => Response.json({ isSuccess: true, value: 1, error: null }));
  const transport = createTransport({ config, send: fake.send, routes: [{ method: 'GET', path: /^\/orders$/ }] });
  const handle = handlerOf([route('/api/orders', async (event) => Response.json((await transport.upstream(event, '/orders')).data))]);
  const headers = { 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2', forwarded: 'for=198.51.100.3', 'cf-connecting-ip': '198.51.100.4', 'x-bff-client-ip': '198.51.100.5' };
  await ask(handle, '/api/orders', { headers });
  assert.equal(fake.calls[0]!.headers.get('x-bff-client-ip'), '203.0.113.10');
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    await handle(request('/api/orders', { headers }), {});
  } finally {
    console.warn = warn;
  }
  assert.isNull(fake.calls[1]!.headers.get('x-bff-client-ip'), 'unknown: not sent, and not taken from the client');
});

test('setHeaders sets a header once and no cookie', async () => {
  const handle = handlerOf([
    route('/api/x', (event) => {
      event.setHeaders({ 'server-timing': 'a' });
      event.setHeaders({ 'Server-Timing': 'b', ETag: '"1"' });
      assert.throws(() => event.setHeaders({ etag: '"2"' }), /already set/);
      assert.throws(() => event.setHeaders({ 'Set-Cookie': 'a=1' }), /event\.cookies/);
      return ok();
    }),
  ]);
  const response = await ask(handle, '/api/x');
  assert.deepEqual([response.headers.get('server-timing'), response.headers.get('etag')], ['a, b', '"1"']);
});

test('a wrong option or route throws when the handler is made', () => {
  const make = (options: object) => () => createWebHandler({ config, routes: [], clientAddress: () => undefined, ...options } as WebHandlerOptions);
  assert.throws(make({ clientAddress: undefined }), /clientAddress/);
  assert.throws(make({ config: undefined }), /config/);
  assert.throws(make({ routes: undefined }), /routes/);
  assert.throws(make({ apiBase: '/bff', policy: defineRoutes() }), /give both the same/);
  for (const [wrong, message] of [
    [route('api/x'), /start with a slash/],
    [route('/api/x/'), /plain text or a \{name\}/],
    [route('/api/../x'), /plain text/],
    [route('/api/[id]'), /plain text/],
    [route('/api/(group)/x'), /plain text/],
    [route('/api/x-{id}'), /plain text/],
    [route('/api/{id}/{id}'), /named twice/],
    [{ ...route('/api/x'), method: 'HEAD' }, /method must be/],
    [{ ...route('/api/x'), handler: undefined }, /handler/],
    [post('/api/x', ok, { bodyLimit: 0 }), /bodyLimit/],
    [post('/api/x', ok, { formOrigins: ['null'] }), /formOrigins/],
    [post('/api/x', ok, { formOrigins: ['https://accounts.example/'] }), /formOrigins/],
    [post('/api/{id}', ok, { formOrigins: ['https://accounts.example'] }), /without parameters/],
  ] as const) assert.throws(make({ routes: [wrong] }), message);
  assert.throws(make({ routes: [route('/api/x'), route('/api/x')] }), /listed twice/);
  assert.throws(make({ routes: [route('/api/{a}'), post('/api/{b}')] }), /other names/);
});
