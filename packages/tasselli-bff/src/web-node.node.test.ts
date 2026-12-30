/// <reference types="node" />
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, assert, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createNodeListener, unsubscribeRoute, type NodePlatform } from './node.ts';
import { createWebHandler, type WebHandlerOptions, type WebRoute } from './web.ts';

// The listener on a real server of node:http, and the unsubscribe route behind it.

const origin = 'https://app.example';
const secret = 's'.padEnd(40, '01234');
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

async function listen(listener: RequestListener): Promise<number> {
  const server = createServer(listener);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}
const config = defineBffConfig(() => ({ publicOrigin: origin, backendOrigin: 'https://api.example', bffSecret: secret, locales: ['en'], baseLocale: 'en' }));
const serve = (routes: readonly WebRoute<never>[], options: Partial<WebHandlerOptions<NodePlatform>> = {}, next?: (req: IncomingMessage, res: Parameters<RequestListener>[1]) => void) => {
  const listener = createNodeListener(createWebHandler<NodePlatform>({ config, routes: routes as never, clientAddress: (_request, { req }) => req.socket.remoteAddress, ...options }), { origin });
  return listen((req, res) => listener(req, res, next && (() => next(req, res))));
};

function send(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<{ status: number; headers: IncomingMessage['headers']; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ port, host: '127.0.0.1', path, method: init.method ?? 'GET', headers: { host: 'app.example', ...init.headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

/** What the server writes for these bytes, until it closes or `until` matches. */
async function raw(port: number, bytes: string, until?: RegExp): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8').on('error', () => undefined);
  socket.write(bytes);
  for await (const chunk of socket) {
    text += chunk;
    if (until?.test(text)) break;
  }
  socket.destroy();
  return text;
}

test('a request keeps its method, headers and body, and the answer its cookies as headers of their own', async () => {
  const port = await serve([
    {
      method: 'POST',
      path: '/api/echo',
      async handler(event: { request: Request; url: URL; cookies: { get(name: string): string | undefined; set(name: string, value: string, options: object): void }; getClientAddress(): string }) {
        event.cookies.set('a', '1', { path: '/' });
        event.cookies.set('b', '2', { path: '/' });
        return Response.json({ url: event.url.href, sent: event.cookies.get('sent'), body: await event.request.text(), address: event.getClientAddress() }, { status: 201 });
      },
    } as never,
  ]);
  const answer = await send(port, '/api/echo?q=1', { method: 'POST', headers: { origin, cookie: 'sent=yes', 'x-forwarded-for': '198.51.100.1' }, body: 'é'.repeat(50_000) });
  assert.equal(answer.status, 201);
  assert.deepEqual(JSON.parse(answer.text), { url: `${origin}/api/echo?q=1`, sent: 'yes', body: 'é'.repeat(50_000), address: '127.0.0.1' });
  assert.lengthOf(answer.headers['set-cookie']!, 2);
});

test('the Host header is checked, and never becomes the address of the request', async () => {
  const port = await serve([{ method: 'GET', path: '/api/x', handler: () => new Response('x') }]);
  assert.equal((await send(port, '/api/x', { headers: { host: 'evil.example' } })).status, 421);
  assert.equal((await send(port, '/x', { headers: { host: 'app.example/api' } })).status, 421);
  for (const target of ['http://evil.example/api/x', 'https://app.example/api/x', '*']) assert.match(await raw(port, `${target === '*' ? 'OPTIONS' : 'GET'} ${target} HTTP/1.1\r\nHost: app.example\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 400 /, target);
  assert.match(await raw(port, 'TRACE /api/x HTTP/1.1\r\nHost: app.example\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400 /);
  assert.equal((await send(port, '//evil.example/api/x')).status, 404);
});

test('what the handler leaves goes to the host with its body unread, or is an empty 404', async () => {
  const port = await serve([], {}, (req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk)).on('end', () => res.end(`host: ${text}`));
  });
  assert.equal((await send(port, '/upload', { method: 'POST', headers: { origin }, body: 'kept' })).text, 'host: kept');
  assert.deepEqual([(await send(await serve([]), '/index.html')).status], [404]);
});

test('a client that sends too much still gets the 413, and its connection takes the next request', async () => {
  const port = await serve([{ method: 'POST', path: '/api/x', bodyLimit: 1000, handler: async ({ request }: { request: Request }) => new Response(String((await request.text()).length)) } as never]);
  const big = 'x'.repeat(400_000);
  const text = await raw(port, `POST /api/x HTTP/1.1\r\nHost: app.example\r\nOrigin: ${origin}\r\nTransfer-Encoding: chunked\r\n\r\n${big.length.toString(16)}\r\n${big}\r\n0\r\n\r\nGET /api/none HTTP/1.1\r\nHost: app.example\r\nConnection: close\r\n\r\n`);
  assert.match(text, /^HTTP\/1\.1 413 [\s\S]*Bff\.InputTooLarge[\s\S]*HTTP\/1\.1 404 [\s\S]*Bff\.RouteRejected/);
});

test('a client that leaves aborts the signal and ends the stream, and one that stops sending fails the read', async () => {
  const pending = () => {
    let resolve!: (value?: unknown) => void;
    const promise = new Promise<unknown>((done) => (resolve = done));
    return { promise, resolve };
  };
  const [aborted, cancelled, failed] = [pending(), pending(), pending()];
  const port = await serve([
    {
      method: 'GET',
      path: '/api/stream',
      handler({ request }: { request: Request }) {
        request.signal.addEventListener('abort', () => aborted.resolve());
        return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('data: 1\n\n')), cancel: () => cancelled.resolve() }), { headers: { 'content-type': 'text/event-stream' } });
      },
    } as never,
    { method: 'POST', path: '/api/slow', handler: ({ request }: { request: Request }) => request.text().then(() => new Response('read'), (error) => (failed.resolve(error), new Response('failed'))) } as never,
  ]);
  assert.match(await raw(port, 'GET /api/stream HTTP/1.1\r\nHost: app.example\r\n\r\n', /data: 1/), /data: 1/, 'the head and the first event come at once');
  await Promise.all([aborted.promise, cancelled.promise]);
  const socket = connect(port, '127.0.0.1');
  socket.write(`POST /api/slow HTTP/1.1\r\nHost: app.example\r\nOrigin: ${origin}\r\nContent-Length: 100\r\n\r\nabc`);
  setTimeout(() => socket.destroy(), 100);
  assert.instanceOf(await failed.promise, Error);
});

test('HEAD sends no body, and an answer Node cannot write is an empty 500', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const port = await serve([{ method: 'GET', path: '/api/x', handler: () => new Response('text') }]);
  const head = await send(port, '/api/x', { method: 'HEAD' });
  assert.deepEqual([head.status, head.text], [200, '']);
  const broken = await listen(createNodeListener(async () => { throw new Error('secret'); }, { origin }));
  const answer = await send(broken, '/');
  assert.deepEqual([answer.status, answer.text, answer.headers['cache-control']], [500, '', 'private, no-store']);
  assert.notInclude(JSON.stringify(error.mock.calls), 'secret');
  // A log that throws: the answer goes out, and nothing is left to end the process.
  error.mockImplementation(() => {
    throw new Error('no log');
  });
  const unhandled: unknown[] = [];
  const caught = (reason: unknown) => void unhandled.push(reason);
  process.on('unhandledRejection', caught);
  assert.equal((await send(broken, '/')).status, 500);
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', caught);
  assert.deepEqual(unhandled, []);
});

test('a wrong option of the listener throws', () => {
  const handle = async () => undefined;
  for (const wrong of [undefined, 'app.example', 'https://app.example/', 'null']) assert.throws(() => createNodeListener(handle, { origin: wrong as string }), /origin/);
  assert.throws(() => createNodeListener(undefined as never, { origin }), /handler/);
});

test('the unsubscribe route takes a form without an origin, reads no cookie, answers the same for all and logs no token', async () => {
  const seen: { method: string | undefined; url: string | undefined; headers: IncomingMessage['headers']; body: string }[] = [];
  const backend = await listen((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk)).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(req.method === 'GET' ? 303 : 200, req.method === 'GET' ? { location: '/settings/notifications' } : {}).end();
    });
  });
  const logs = (['log', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
  // A loopback backend stands in for the one of the configuration, which must be HTTPS.
  const loopback: typeof config = (event) => ({ ...config(event), backend: { kind: 'origin', origin: `http://127.0.0.1:${backend}` } });
  const port = await serve([unsubscribeRoute({ config: loopback }) as never, { method: 'POST', path: '/api/x', handler: () => new Response('x') }], { crossOriginWrites: [], config: loopback });
  const token = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;
  const path = `/notifications/unsubscribe/${token}`;
  const form = { 'content-type': 'application/x-www-form-urlencoded', cookie: '__Host-app-context=c' };
  const body = 'List-Unsubscribe=One-Click';
  for (const from of [{} as Record<string, string>, { origin: 'https://mail.example' }, { origin: 'null' }]) {
    const answer = await send(port, path, { method: 'POST', headers: { ...form, ...from }, body });
    assert.deepEqual([answer.status, answer.text, answer.headers['set-cookie'], answer.headers['referrer-policy'], answer.headers['cache-control'], answer.headers['x-frame-options']], [200, '', undefined, 'no-referrer', 'private, no-store', 'DENY']);
    assert.match(String(answer.headers['x-trace-id']), /^[0-9a-f]{32}$/);
  }
  assert.lengthOf(seen, 3);
  assert.deepEqual([seen[0]!.method, seen[0]!.url, seen[0]!.body, seen[0]!.headers.cookie, seen[0]!.headers['x-bff-secret'], seen[0]!.headers['x-bff-client-ip']], ['POST', path, body, undefined, secret, '127.0.0.1']);
  assert.deepEqual([(await send(port, path)).status, (await send(port, path)).headers.location], [303, '/settings/notifications']);
  const before = seen.length;
  const uniform = [
    await send(port, `${path}x`, { method: 'POST', headers: form, body }),
    await send(port, `${path}?a=1`, { method: 'POST', headers: form, body }),
    await send(port, path, { method: 'POST', headers: form, body: Buffer.alloc(20_000, 'x') }),
    await send(port, path, { method: 'POST', headers: { ...form, 'content-type': 'application/json' }, body: '{}' }),
  ];
  assert.deepEqual(uniform.map(({ status, text }) => [status, text]), Array(4).fill([200, '']));
  assert.deepEqual([(await send(port, path, { method: 'PUT' })).status, (await send(port, `${path}/x`)).status], [404, 404]);
  // One without a length that never ends is answered at the limit, not at the end of the time.
  const endless = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: 'app.example', ...form } }, (answer) => (resolve(answer.statusCode), request.destroy()));
    request.on('error', reject);
    request.write(Buffer.alloc(20_000, 'x'));
  });
  assert.equal(endless, 200);
  assert.equal(seen.length, before, 'none of these reached the backend');
  assert.equal((await send(port, path, { method: 'POST', headers: { ...form, host: 'evil.example' }, body })).status, 421, 'the host is checked here too');
  assert.equal((await send(port, '/api/x', { method: 'POST', headers: form, body })).status, 403, 'no other route is without the check');
  assert.notInclude(JSON.stringify(logs.map(({ mock }) => mock.calls)), token);
});

test('a copy of the unsubscribe route is no route without a check', () => {
  const route = unsubscribeRoute({ config });
  assert.throws(() => createWebHandler({ config, routes: [{ ...route }], clientAddress: () => undefined }), /plain text or a \{name\}/);
});
