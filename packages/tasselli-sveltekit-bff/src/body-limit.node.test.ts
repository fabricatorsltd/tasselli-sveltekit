import { once } from 'node:events';
import { Agent, createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from '@sveltejs/kit';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { afterEach, assert, beforeEach, test, vi } from 'vitest';
import { ceremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createBff } from './index.ts';
import { createNotifications, notificationRoutes } from './notifications.ts';
import { createRealtime } from './realtime.ts';
import { fakeSend, memoryContextStore, requestEvent } from './testing.ts';
import { errorResponse } from './transport.ts';

// A body over adapter-node's BODY_SIZE_LIMIT: SvelteKit's own request (`getRequest`, which adapter-node calls with that limit)
// behind a real server, so the failure the routes see is the one of a running product.

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);
const prefix = '__Host-tasselli-';
const later = Date.now() + 86_400_000;

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined));
afterEach(() => void vi.restoreAllMocks());

async function setup() {
  const fake = fakeSend([]);
  const bff = createBff({ config, store: memoryContextStore(), send: fake.send, routes: notificationRoutes(), ceremonies: ceremonyTable() });
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  let csrf = '';
  await bff.layer.withContext(event, async (context) => {
    context.cookies = {
      [`${prefix}access`]: { value: 'a1', expiresAt: later, path: '/' },
      [`${prefix}refresh`]: { value: 'r1', expiresAt: later, path: '/' },
      [`${prefix}client`]: { value: 'binding-1', expiresAt: later, path: '/' },
    };
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
    csrf = await bff.layer.csrfToken(event, context);
  });
  const id = event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
  return { bff, fake, id, csrf };
}

// Sends the bodies in turn to `handler` over one kept connection, through a server whose requests carry the limit;
// `chunked` leaves the length out.
async function post(handler: RequestHandler, { id, csrf }: { id: string; csrf: string }, bodies: string[], limit: number, chunked: boolean) {
  const headers = { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': 'body-limit-0000000001' };
  const server = createServer((req, res) => {
    void (async () => {
      const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST', headers, cookies: { '__Host-app-context': id } });
      Object.assign(event, { request: await getRequest({ request: req, base: 'https://app.example', bodySizeLimit: limit }) });
      const response = await handler(event as never);
      await setResponse(res, response);
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const ports = new Set<number | undefined>();
  const one = (body: string) =>
    new Promise<{ status: number; body: { code?: string; source?: string } }>((resolve, reject) => {
      const request = httpRequest({ agent, port: (server.address() as AddressInfo).port, method: 'POST', headers: { ...headers, ...(chunked ? {} : { 'content-length': String(body.length) }) } }, (answer) => {
        ports.add(answer.socket.localPort);
        let text = '';
        answer.on('data', (chunk) => (text += chunk));
        answer.on('end', () => resolve({ status: answer.statusCode!, body: JSON.parse(text || '{}') }));
      });
      request.on('error', reject);
      if (chunked) request.write(body);
      request.end(chunked ? undefined : body);
    });
  try {
    const answers = [];
    for (const body of bodies) answers.push(await one(body));
    return { answers, connections: ports.size };
  } finally {
    agent.destroy();
    server.closeAllConnections();
    server.close();
  }
}

test('a body over the limit of the runtime answers 413 Bff.InputTooLarge from every JSON route, and nothing is sent', async () => {
  const session = await setup();
  const { bff, fake } = session;
  const notifications = createNotifications(bff, { scope: () => 'company:42' });
  const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  const padded = JSON.stringify({ verify: true, pad: 'x'.repeat(2_000) });
  for (const chunked of [false, true]) {
    for (const [label, handler] of [
      ['prepare', realtime.prepare],
      ['a route under its own limit', notifications.readAll],
      ['a ceremony', bff.operation('/login/password')],
    ] as const) {
      const { answers } = await post(handler, session, [padded], 1_024, chunked);
      assert.deepEqual(answers.map(({ status, body }) => [status, body.code, body.source]), [[413, 'Bff.InputTooLarge', 'bff']], `${label}, chunked: ${chunked}`);
    }
  }
  assert.strictEqual(fake.calls.length, 0);
  assert.deepEqual(vi.mocked(console.error).mock.calls, [], 'anyone can send one: nothing is logged');
});

test('a kept connection serves the next request after a 413, and a body under the limit is read as before', async () => {
  const session = await setup();
  const realtime = createRealtime(session.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  for (const chunked of [false, true]) {
    for (const size of [2_000, 300_000]) {
      const { answers, connections } = await post(realtime.prepare, session, [JSON.stringify({ pad: 'x'.repeat(size) }), JSON.stringify({ verify: false })], 1_024, chunked);
      assert.deepEqual([answers.map(({ status }) => status), connections], [[413, 200], 1], `${size}, chunked: ${chunked}`);
    }
  }
});

test('a body over the limit of the route alone answers 413 while it still arrives, and the connection serves the next one', async () => {
  const session = await setup();
  const { bff, fake } = session;
  const notifications = createNotifications(bff, { scope: () => 'company:42' });
  for (const [label, handler] of [
    ['a JSON route', notifications.readAll],
    ['a ceremony', bff.operation('/login/password')],
  ] as const) {
    for (const chunked of [false, true]) {
      const { answers, connections } = await post(handler, session, [JSON.stringify({ pad: 'x'.repeat(300_000) }), '[]'], 524_288, chunked);
      assert.deepEqual([answers.map(({ status, body }) => [status, body.code]), connections], [[[413, 'Bff.InputTooLarge'], [400, 'Bff.InvalidInput']], 1], `${label}, chunked: ${chunked}`);
    }
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('another failure stays 500 Bff.Unexpected, one with the status 413 alone included', async () => {
  for (const error of [new Error('boom'), Object.assign(new Error('boom'), { status: 413 }), Object.assign(new Error('boom'), { status: 500, text: 'Payload Too Large' }), { status: 413, text: 'Payload Too Large' }]) {
    const response = errorResponse(error, requestEvent());
    assert.deepEqual([response.status, ((await response.json()) as { code: string }).code], [500, 'Bff.Unexpected']);
  }
});
