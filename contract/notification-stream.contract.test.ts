// The notification stream (createNotifications' `stream`, NT 10.2) against a Tasselli 0.32 host that maps
// MapTasselliNotificationHub and runs the notification dispatcher (contract/tasselli-host/Notifications.cs). On Node the
// upstream hub socket comes from nodeHubConnector (/node-server), aimed at the host's loopback address. Runs only when
// scripts/contract.mjs built the host with the notification package (CONTRACT_NOTIFICATIONS); the case that needs a
// dispatched notice runs only when the host's hub registers a realtime channel.
import { randomBytes } from 'node:crypto';
import { assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { nodeHubConnector } from '@tasselli/sveltekit-bff/node-server';
import { createNotifications, notificationRoutes } from '@tasselli/sveltekit-bff/notifications';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';
import { createNotificationFeed, eventSourceLive, type NotificationEventSource } from '@tasselli/sveltekit-ui/notifications';

const serves = process.env.CONTRACT_NOTIFICATIONS === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = serves ? setting('CONTRACT_BACKEND') : '';
const publicOrigin = serves ? setting('CONTRACT_PUBLIC_ORIGIN') : '';
const bffSecret = serves ? setting('CONTRACT_BFF_SECRET') : '';
const password = serves ? setting('CONTRACT_PASSWORD') : '';
// The host's person of the stream cases and the scopes its access port answers: a reader for the first, none for the
// second.
const login = 'stream@contract.test';
const scope = 'contract:inbox';
const closedScope = 'contract:closed';
const contextCookie = '__Host-app-context';

// Whether the host's hub sends dispatched notices: a Tasselli build without the hub's realtime channel claims them unsent.
const channel = serves ? ((await (await fetch(`${backend}/contract/test/notifications/realtime`)).json()) as { channel: boolean }).channel : false;
if (serves && !channel) console.warn('contract: the host hub registers no realtime channel; the dispatched notice case is pending (needs Tasselli with the hub realtime channel).');

const stateKey = randomBytes(32).toString('base64url');
const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `stream-${Date.now()}-${String(++counter).padStart(6, '0')}`;

// The BFF names the configured origin; the host listens on the loopback address behind it.
const connect = nodeHubConnector();
const handshakes: number[] = [];

function browser() {
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({ origin: backend, fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }),
    routes: notificationRoutes(),
    ceremonies: ceremonyTable({ enable: ['/login/password', '/session/sign-out'] }),
  });
  const notifications = createNotifications(bff, {
    scope: (event) => event.url.searchParams.get('scope') ?? scope,
    stream: {
      enabled: true,
      connect: async (request) => {
        const answer = await connect({ ...request, url: backend + new URL(request.url).pathname });
        handshakes.push(answer.status);
        return answer;
      },
    },
  });
  let id: string | undefined;
  let csrf: string | undefined;

  async function send(handler: (event: any) => Response | Promise<Response>, init: { path?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const event = requestEvent({ url: `${publicOrigin}/api${init.path ?? '/state'}`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {} });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
    if (write?.value) id = write.value;
    return response;
  }

  async function op(path: string) {
    const response = await send(bff.operation(path), {
      method: 'POST',
      path,
      headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
      body: path === '/login/password' ? JSON.stringify({ login, password }) : '{}',
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    csrf = body.state.csrf;
    return body;
  }

  return {
    async signIn() {
      csrf = (await (await send(bff.getState)).json()).csrf;
      await op('/login/password');
    },
    signOut: () => op('/session/sign-out'),
    stream: (query = '') => send(notifications.stream, { path: `/notifications/stream${query}`, headers: { origin: publicOrigin, accept: 'text/event-stream' } }),
    // A GET under /api as the browser's fetch would send it: the feed's reads and the stream.
    get: (path: string) => {
      const route = new URL(path, publicOrigin).pathname;
      const handler = route === '/api/notifications/unread' ? notifications.unread : route === '/api/notifications/stream' ? notifications.stream : route === '/api/notifications' ? notifications.list : undefined;
      if (!handler) throw new Error(`no route for ${path}`);
      return send(handler, { path: path.slice('/api'.length), headers: { origin: publicOrigin } });
    },
  };
}

// Node has no EventSource and the Kit has no polyfill: the part of the WHATWG one eventSourceLive uses, over the
// stream handler's answer. It opens on a 200 event stream, dispatches `event:` blocks with their `data`, reconnects an
// ended body after the server's `retry`, and gives up (CLOSED, then error) on any other answer.
function testEventSource(open: (url: string) => Promise<Response>) {
  return class implements NotificationEventSource {
    readyState = 0;
    #listeners = new Map<string, Array<(event: Event) => void>>();
    #body: ReadableStreamDefaultReader<Uint8Array> | undefined;
    #retry = 3_000;
    #closed = false;

    constructor(readonly url: string) {
      void this.#connect();
    }

    addEventListener(type: string, listener: (event: Event) => void) {
      this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
    }

    close() {
      this.#closed = true;
      this.readyState = 2;
      void this.#body?.cancel().catch(() => undefined);
    }

    #dispatch(type: string, data?: string) {
      const event = data === undefined ? new Event(type) : new MessageEvent(type, { data });
      for (const listener of this.#listeners.get(type) ?? []) listener(event);
    }

    async #connect() {
      const response = await open(this.url);
      if (this.#closed) return void response.body?.cancel().catch(() => undefined);
      if (response.status !== 200 || !(response.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
        this.readyState = 2;
        return this.#dispatch('error');
      }
      this.readyState = 1;
      this.#dispatch('open');
      this.#body = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      for (;;) {
        const next = await this.#body.read().catch(() => ({ done: true as const, value: undefined }));
        if (next.done || this.#closed) break;
        buffered += decoder.decode(next.value, { stream: true });
        let end: number;
        while ((end = buffered.indexOf('\n\n')) >= 0) {
          const block = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          let type = 'message';
          let data: string | undefined;
          for (const line of block.split('\n')) {
            if (line.startsWith('retry: ')) this.#retry = Number(line.slice(7));
            else if (line.startsWith('event: ')) type = line.slice(7);
            else if (line.startsWith('data: ')) data = data === undefined ? line.slice(6) : `${data}\n${line.slice(6)}`;
          }
          if (data !== undefined && !this.#closed) this.#dispatch(type, data);
        }
      }
      if (this.#closed) return;
      this.readyState = 0;
      this.#dispatch('error');
      setTimeout(() => void this.#connect(), this.#retry);
    }
  };
}

// Reads the body as it arrives; `until` waits for a condition on the text so far or for the end.
function reader(response: Response) {
  const body = response.body!.getReader();
  const decoder = new TextDecoder();
  const seen = { text: '', ended: false };
  void (async () => {
    for (;;) {
      const next = await body.read().catch(() => ({ done: true as const, value: undefined }));
      if (next.done) break;
      seen.text += decoder.decode(next.value, { stream: true });
    }
    seen.ended = true;
  })();
  return {
    seen,
    cancel: () => body.cancel().catch(() => undefined),
    until: async (check: () => boolean, ms = 10_000) => {
      const end = Date.now() + ms;
      while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
      return check();
    },
  };
}

const publish = async () => assert.equal((await fetch(`${backend}/contract/test/notifications/publish/${login}`, { method: 'POST' })).status, 204);
const denied = 'event: denied\ndata: {}\n\n';

let shared: ReturnType<typeof browser> | undefined;
async function person() {
  if (!shared) {
    shared = browser();
    await shared.signIn();
  }
  return shared;
}

test.runIf(serves && channel)('a notification published to the person reaches the open stream as an empty inbox event, sent by the dispatcher through the hub', async () => {
  const b = await person();
  const response = await b.stream();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
  assert.equal(handshakes.at(-1), 101);
  const stream = reader(response);
  assert.ok(await stream.until(() => /^retry: \d+\n\n/.test(stream.seen.text)), stream.seen.text);
  await publish();
  assert.ok(await stream.until(() => stream.seen.text.includes('event: inbox\ndata: {}\n\n')), stream.seen.text);
  assert.ok(!stream.seen.ended);
  await publish();
  assert.ok(await stream.until(() => stream.seen.text.split('event: inbox').length === 3), stream.seen.text);
  assert.notMatch(stream.seen.text, /"v"/, 'the notice value never reaches the browser');
  await stream.cancel();
});

test.runIf(serves)('the hub stays open past its client timeout on the stream\'s pings, and Watch of a scope with no reader answers denied', async () => {
  const b = await person();
  const stream = reader(await b.stream());
  // The host's notification hub drops a client that sends nothing for 20 seconds (SignalR's default is 30): the stream
  // pings every 15. Its own end comes 30 seconds in, the floor of its lifetime under the host's one-minute access.
  await new Promise((resolve) => setTimeout(resolve, 27_000));
  assert.ok(!stream.seen.ended, stream.seen.text);
  assert.match(stream.seen.text, /^retry: \d+\n\n:\n\n/, 'the heartbeat comment after 25 seconds');
  await stream.cancel();

  const refused = await b.stream(`?scope=${encodeURIComponent(closedScope)}`);
  assert.equal(await refused.text(), denied, 'the host Watch throws Notifications.Denied');
  assert.equal(handshakes.at(-1), 101, 'the handshake passed, the Watch refused');
}, 60_000);

test.runIf(serves && channel)('the UI feed with eventSourceLive over the stream reads the count when it connects and again after a dispatched notice', async () => {
  const b = await person();
  const reads: string[] = [];
  const client = {
    get: async <T>(path: string) => {
      reads.push(path);
      const response = await b.get(path);
      const body = await response.json();
      if (response.status !== 200) throw Object.assign(new Error(body.code), body);
      return body as T;
    },
    operation: async () => {
      throw new Error('no writes in this case');
    },
  };
  const page = { visible: () => true, onVisible: () => () => undefined, onFocus: () => () => undefined };
  let denied = 0;
  const live = eventSourceLive('/api/notifications/stream', { EventSource: testEventSource((url) => b.get(url)), page, onDenied: () => denied++ });
  const feed = createNotificationFeed(client, { live, scope, spreadMs: 0, page });
  const stop = feed.start();
  const until = async (check: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    return check();
  };
  try {
    assert.ok(await until(() => feed.current().counted && handshakes.at(-1) === 101), JSON.stringify(feed.current()));
    // The connect read follows the open, which the stream sends only once Watch completed.
    assert.ok(await until(() => reads.length >= 2));
    const before = feed.current().unread;
    const readsBefore = reads.length;
    await publish();
    assert.ok(await until(() => feed.current().unread === before + 1), `unread ${feed.current().unread}, was ${before}`);
    assert.ok(reads.slice(readsBefore).every((path) => path.startsWith(`/api/notifications/unread?scope=${encodeURIComponent(scope)}`)), reads.join(' '));
    assert.equal(denied, 0);
  } finally {
    stop();
  }
});

test.runIf(serves)('a sign-out through the BFF ends the open stream as denied, and the next stream of that browser is denied', async () => {
  const b = await person();
  const stream = reader(await b.stream());
  assert.ok(await stream.until(() => stream.seen.text.startsWith('retry:')));
  await b.signOut();
  assert.ok(await stream.until(() => stream.seen.ended, 5_000), stream.seen.text);
  assert.ok(stream.seen.text.endsWith(denied), stream.seen.text);
  assert.equal(await (await b.stream()).text(), denied);
  shared = undefined;
});

test.runIf(serves)('a subject invalidation on the host ends the open stream at once (the realtime registry aborts the hub connection), and the reconnect is denied', async () => {
  const b = browser();
  await b.signIn();
  const stream = reader(await b.stream());
  assert.ok(await stream.until(() => stream.seen.text.startsWith('retry:')));
  const started = Date.now();
  assert.equal((await fetch(`${backend}/contract/test/realtime/invalidate/${login}`, { method: 'POST' })).status, 204);
  assert.ok(await stream.until(() => stream.seen.ended, 10_000), stream.seen.text);
  assert.ok(Date.now() - started < 5_000, `the stream ended ${Date.now() - started} ms after the invalidation`);
  assert.match(stream.seen.text, /^retry: \d+\n\n(?::\n\n)*$/, 'a retry only: the reconnect decides');
  assert.equal(await (await b.stream()).text(), denied, 'the reconnect: a refused renewal or a 401 handshake');
});

// The same stream on Workers: stream-worker.mjs bundled from the Kit's sources and run in workerd (Miniflare), where
// the upstream is the default one, a fetch with Upgrade through the send port to the host's loopback address.
async function workersApp() {
  const { build } = await import('vite');
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const { sourceAliases } = await import('../scripts/source-aliases.mjs');
  const { join } = await import('node:path');
  // Inside the checkout (.artifacts is ignored), as the Workers unit run keeps its bundle.
  const out = join(import.meta.dirname, '..', '.artifacts', 'contract-stream-worker');
  await build({
    configFile: false,
    root: join(import.meta.dirname, '..'),
    logLevel: 'warn',
    resolve: { alias: sourceAliases() },
    ssr: { target: 'webworker', noExternal: true, resolve: { conditions: ['workerd', 'worker', 'import', 'default'], externalConditions: ['workerd', 'worker'] } },
    build: { ssr: join(import.meta.dirname, 'stream-worker.mjs'), outDir: out, emptyOutDir: true, target: 'es2022', minify: false, rolldownOptions: { output: { entryFileNames: 'worker.mjs' } } },
  });
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(out, 'worker.mjs'),
      compatibilityDate: '2026-11-01',
      compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
      bindings: { PUBLIC_ORIGIN: publicOrigin, BFF_SECRET: bffSecret, STATE_KEY: randomBytes(32).toString('base64url'), BACKEND: backend },
    }),
  );
  let cookie = '';
  const request = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const response = await miniflare.dispatchFetch(`${publicOrigin}${path}`, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
    const set = response.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return response as unknown as Response;
  };
  return { miniflare, request };
}

test.runIf(serves)('on Workers: the stream opens the host hub with an Upgrade fetch through the send port, passes a dispatched notice and maps a Denied watch', async () => {
  const app = await workersApp();
  try {
    const state = await (await app.request('/api/state')).json();
    const signedIn = await app.request('/api/login/password', {
      method: 'POST',
      headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': state.csrf, 'x-app-request-id': requestId() },
      body: JSON.stringify({ login, password }),
    });
    assert.equal(signedIn.status, 200, await signedIn.clone().text());

    const response = await app.request('/api/notifications/stream', { headers: { origin: publicOrigin } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
    const stream = reader(response);
    assert.ok(await stream.until(() => /^retry: \d+\n\n/.test(stream.seen.text)), stream.seen.text);
    assert.ok(!stream.seen.ended, `the hub watch opened: ${stream.seen.text}`);
    if (channel) {
      await publish();
      assert.ok(await stream.until(() => stream.seen.text.includes('event: inbox\ndata: {}\n\n')), stream.seen.text);
    }
    await stream.cancel();

    const refused = await app.request(`/api/notifications/stream?scope=${encodeURIComponent(closedScope)}`);
    assert.equal(await refused.text(), denied);
  } finally {
    await app.miniflare.dispose();
  }
}, 120_000);
