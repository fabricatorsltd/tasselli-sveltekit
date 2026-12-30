import { once } from 'node:events';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { afterEach, assert, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createBff } from './index.ts';
import type { HubSocket } from '../../tasselli-bff/src/internal/hub-protocol.ts';
import { relayWorkersSockets, type WorkersSocket } from '../../tasselli-bff/src/internal/realtime-relay.ts';
import { createNotifications, notificationRoutes } from './notifications.ts';
import { createRealtime, realtimeSinkKey, realtimeSinkVersion, type RealtimeAdmission, type RealtimeEndCause } from './realtime.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliSessionResponse } from './testing.ts';

// What an open relay or stream keeps alive: nothing of the request that opened it. Node only: it collects garbage.

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const turn = () => new Promise((resolve) => setImmediate(resolve));

async function reachable(refs: Record<string, WeakRef<object>>): Promise<string[]> {
  const alive = () => Object.keys(refs).filter((name) => refs[name]!.deref());
  for (let index = 0; index < 20 && alive().length; index++) {
    await turn();
    gc();
  }
  return alive();
}

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
};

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

// A hub that answers the handshake and Watch, and nothing more.
function hub(): HubSocket {
  let text: ((value: string) => void) | undefined;
  const closers: Array<() => void> = [];
  return {
    send(value) {
      for (const record of value.split('\u001e').filter(Boolean)) {
        const message = JSON.parse(record) as { protocol?: string; type?: number; invocationId?: string };
        const answer = message.protocol ? {} : message.type === 1 ? { type: 3, invocationId: message.invocationId } : undefined;
        if (answer) setImmediate(() => text?.(`${JSON.stringify(answer)}\u001e`));
      }
    },
    close: () => closers.splice(0).forEach((close) => close()),
    onText: (listener) => void (text = listener),
    onClose: (listener) => void closers.push(listener),
  };
}

function setup() {
  const bff = createBff<{ scope: string }>({
    config,
    store: memoryContextStore(),
    send: fakeSend([tasselliSessionResponse(null)]).send,
    routes: notificationRoutes(),
    product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as { scope: string } },
  });
  const handshakes: WeakRef<object>[] = [];
  const notifications = createNotifications(bff, {
    scope: (_event, context) => context.product.scope,
    stream: {
      enabled: true,
      connect: async (request) => {
        handshakes.push(new WeakRef(request.headers));
        return { status: 101, socket: hub() };
      },
    },
  });
  const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  const browser = async () => {
    const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
    await bff.layer.withContext(event, async (context) => {
      const cookie = (value: string) => ({ value, expiresAt: Date.now() + 300_000, path: '/' });
      context.cookies = { '__Host-tasselli-access': cookie('a1'), '__Host-tasselli-refresh': cookie('r1'), '__Host-tasselli-client': cookie('c1') };
      context.backendCsrf = 'csrf-1';
      context.backendCsrfAt = Date.now();
    });
    return event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
  };
  return { bff, notifications, realtime, browser, handshakes };
}

const servers: Server[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

test('an admitted connection keeps nothing of its request, and still ends once', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const { realtime, browser } = setup();
  const id = await browser();
  // As the relays do: they keep what they call and let go of the admission.
  const relay: Pick<RealtimeAdmission, 'opened' | 'ended'>[] = [];
  const refs = await (async () => {
    let headers!: WeakRef<object>;
    const req = {
      [realtimeSinkKey]: {
        version: realtimeSinkVersion,
        kind: 'upgrade',
        connect: async (admission: RealtimeAdmission) => {
          headers = new WeakRef(admission.headers);
          relay.push({ opened: admission.opened, ended: admission.ended });
          return { status: 101 };
        },
      },
    };
    const event = requestEvent({
      url: 'https://app.example/realtime/notices',
      headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', origin: 'https://app.example' },
      cookies: { '__Host-app-context': id },
      platform: { req } as never,
    });
    const answer = await realtime.handle({ event, resolve: async () => new Response() } as never);
    assert.strictEqual(answer.headers.get('X-Realtime-Relayed'), '1');
    return { event: new WeakRef(event), request: new WeakRef(event.request), cookies: new WeakRef(event.cookies), locals: new WeakRef(event.locals), req: new WeakRef(req), headers };
  })();
  const ends: RealtimeEndCause[] = [];
  relay[0]!.opened((cause) => void ends.push(cause));
  assert.deepEqual(await reachable(refs), []);
  relay[0]!.ended('browser', { up: 1, down: 2 });
  relay[0]!.ended('idle');
  assert.strictEqual(log.mock.calls.filter(([line]) => /closed hub=notices cause=browser .*bytesUp=1 bytesDown=2$/.test(String(line))).length, 1);
  assert.strictEqual(log.mock.calls.filter(([line]) => /closed/.test(String(line))).length, 1);
});

test('the Workers relay does not keep the handshake headers', async () => {
  const listeners: Array<(event: never) => void> = [];
  const socket = () => ({ readyState: 1, accept() {}, send() {}, close() {}, addEventListener: (_type: string, listener: (event: never) => void) => void listeners.push(listener) }) as unknown as WorkersSocket;
  const ended: string[] = [];
  let end!: (cause: RealtimeEndCause) => void;
  const headers = (() => {
    const admission = { headers: { Cookie: 'a=1' }, closeAt: Date.now() + 60_000, opened: (fn: typeof end) => void (end = fn), ended: (cause: string) => void ended.push(cause) };
    relayWorkersSockets(socket(), socket(), admission, 16);
    return new WeakRef(admission.headers);
  })();
  assert.deepEqual(await reachable({ headers }), []);
  end('signOut');
  assert.ok(await until(() => ended.length === 1));
  assert.deepEqual(ended, ['signOut']);
  assert.isAbove(listeners.length, 0);
});

test('an open stream keeps nothing of its request, and still ends on a sign-out', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const { bff, notifications, browser, handshakes } = setup();
  const id = await browser();
  const { refs, reader } = await (async () => {
    const event = requestEvent({ url: 'https://app.example/api/notifications/stream', cookies: { '__Host-app-context': id } });
    const response = await notifications.stream(event as never);
    return {
      reader: response.body!.getReader(),
      refs: { event: new WeakRef<object>(event), request: new WeakRef<object>(event.request), cookies: new WeakRef<object>(event.cookies), locals: new WeakRef<object>(event.locals) },
    };
  })();
  assert.match(new TextDecoder().decode((await reader.read()).value), /^retry: /);
  assert.deepEqual(await reachable({ ...refs, handshake: handshakes[0]! }), []);
  const out = requestEvent({ url: 'https://app.example/api/x', method: 'POST', cookies: { '__Host-app-context': id } });
  await bff.layer.withContext(out, (context) => bff.session.signOut(out, context));
  assert.strictEqual(new TextDecoder().decode((await reader.read()).value), 'event: denied\ndata: {}\n\n');
  assert.isTrue((await reader.read()).done);
  assert.ok(log.mock.calls.some(([line]) => /closed cause=signOut/.test(String(line))));
});

test("a browser that leaves ends its stream as before, after its request was collected (SvelteKit's Node request and response)", async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const { notifications, browser } = setup();
  const id = await browser();
  let request: WeakRef<object> | undefined;
  const server = createServer((req, res) => {
    void (async () => {
      const event = requestEvent({ url: 'https://app.example/api/notifications/stream', cookies: { '__Host-app-context': id } });
      Object.assign(event, { request: getRequest({ request: req, response: res, base: 'https://app.example' }) });
      request = new WeakRef(event.request);
      setResponse(res, await notifications.stream(event as never));
    })();
  }).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const client = get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1' });
  client.on('error', () => undefined);
  const [answer] = (await once(client, 'response')) as [import('node:http').IncomingMessage];
  await once(answer, 'data');
  answer.on('error', () => undefined);
  assert.deepEqual(await reachable({ request: request! }), []);
  client.destroy();
  assert.ok(await until(() => log.mock.calls.some(([line]) => /closed cause=browser/.test(String(line)))));
});
