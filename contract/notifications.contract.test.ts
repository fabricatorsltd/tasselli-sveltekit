// The notification inbox through the Kit's BFF (createNotifications), against a Tasselli 0.32 host that maps
// MapTasselliNotifications and seeds one person's inbox (contract/tasselli-host/Notifications.cs). Runs only when
// scripts/contract.mjs built the host with the notification package (CONTRACT_NOTIFICATIONS).
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createNotifications, notificationRoutes, type NotificationsOptions } from '@tasselli/sveltekit-bff/notifications';
import { createUnsubscribeWorker } from '@tasselli/sveltekit-bff/unsubscribe-worker';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';
import { createNotificationFeed, type NotificationClient } from '@tasselli/sveltekit-ui/notifications';

const serves = process.env.CONTRACT_NOTIFICATIONS === '1';
// The removal and the push channel, from Tasselli 0.41.
const pushes = process.env.CONTRACT_NOTIFICATION_PUSH === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = serves ? setting('CONTRACT_BACKEND') : '';
const publicOrigin = serves ? setting('CONTRACT_PUBLIC_ORIGIN') : '';
const bffSecret = serves ? setting('CONTRACT_BFF_SECRET') : '';
const password = serves ? setting('CONTRACT_PASSWORD') : '';
// The host's person with the seeded inbox, its scopes and the origin its AllowedLinkOrigins names.
const login = 'inbox@contract.test';
const scope = 'contract:inbox';
const otherScope = 'contract/other';
const helpOrigin = 'https://help.contract.test';
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `inbox-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

// One browser: the BFF with the inbox routes, its context cookie and synchronizer token. The scope comes from the
// browser's `scope` query value when the product's list admits it, else the product's default.
function browser(options: Partial<NotificationsOptions<null>> = {}, as = login) {
  const exchanges: string[] = [];
  exchanged = exchanges;
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        const url = new URL(input instanceof Request ? input.url : input);
        const code = response.status >= 400 ? (/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? '') : '';
        exchanges.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search} ${response.status} ${code}`.trim());
        return response;
      },
    }),
    routes: notificationRoutes(),
    ceremonies: ceremonyTable({ enable: ['/login/password'] }),
  });
  const admitted = new Set([scope, otherScope, 'contract:closed', 'tasselli:account']);
  const notifications = createNotifications(bff, {
    scope: (event) => {
      const asked = event.url.searchParams.get('scope');
      return asked === null ? scope : admitted.has(asked) ? asked : null;
    },
    ...options,
  });
  let id: string | undefined;
  let csrf: string | undefined;

  async function send(handler: (event: any) => Response | Promise<Response>, init: { path?: string; method?: string; headers?: Record<string, string>; body?: string; params?: Record<string, string> } = {}) {
    const event = requestEvent({ url: `${publicOrigin}/api${init.path ?? '/state'}`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {}, ...(init.params ? { params: init.params } : {}) });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
    if (write?.value) id = write.value;
    return response;
  }

  async function signIn() {
    csrf = (await (await send(bff.getState)).json()).csrf;
    const response = await send(bff.operation('/login/password'), {
      method: 'POST',
      path: '/login/password',
      headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
      body: JSON.stringify({ login: as, password }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    csrf = body.state.csrf;
  }

  async function read(handler: keyof typeof notifications, path: string) {
    const response = await send(notifications[handler], { path });
    return { status: response.status, body: await response.json() };
  }

  async function write(handler: keyof typeof notifications, path: string, body: unknown, init: { params?: Record<string, string>; csrf?: string | null } = {}) {
    const token = init.csrf === undefined ? csrf : init.csrf;
    const response = await send(notifications[handler], {
      path,
      method: handler === 'setPreference' || handler === 'setDigest' ? 'PUT' : 'POST',
      headers: { origin: publicOrigin, 'content-type': 'application/json', ...(token ? { 'x-app-csrf': token } : {}) },
      body: JSON.stringify(body),
      ...(init.params ? { params: init.params } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  return { signIn, read, write, exchanges };
}

// Password sign-ins count against the account's login limit: the cases share one signed-in browser.
let shared: ReturnType<typeof browser> | undefined;
async function person() {
  if (!shared) {
    shared = browser();
    await shared.signIn();
  }
  exchanged = shared.exchanges;
  return shared;
}

test.runIf(serves)('the list pages the seeded inbox newest first with checked fields, and a host-allowed link the Kit does not allow reaches the browser as null', async () => {
  const b = await person();
  const first = await b.read('list', '/notifications');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.items.length, 20, 'the host default page');
  assert.deepEqual(Object.keys(first.body).sort(), ['items', 'nextAfter', 'unread', 'unreadCapped']);
  assert.deepEqual([first.body.unread, first.body.unreadCapped], [25, false]);
  assert.match(first.body.nextAfter, /^[A-Za-z0-9_-]+$/);
  const newest = first.body.items[0];
  assert.deepEqual(Object.keys(newest).sort(), ['createdAt', 'id', 'link', 'locale', 'read', 'text', 'title', 'tone', 'type']);
  assert.match(newest.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual([newest.type, newest.title, newest.text, newest.locale, newest.read, newest.link], ['contract.inbox.notice', 'Notice 25', 'Contract notice number 25.', 'en', false, null]);
  assert.ok(Number.isFinite(Date.parse(newest.createdAt)));
  assert.deepEqual(first.body.items.slice(1, 3).map((item: { title: string; link: string; tone: string }) => [item.title, item.link, item.tone]), [
    ['Notice 24', '/inbox/24', 'success'],
    ['Notice 23', '/inbox/23', 'info'],
  ]);

  const second = await b.read('list', `/notifications?after=${first.body.nextAfter}&limit=10`);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body.items.map((item: { title: string }) => item.title), ['Notice 5', 'Notice 4', 'Notice 3', 'Notice 2', 'Notice 1']);
  assert.equal(second.body.nextAfter, null);

  // A product that allowlists the origin passes the same link.
  const allowing = browser({ links: { allowedOrigins: [helpOrigin] } });
  await allowing.signIn();
  const page = await allowing.read('list', '/notifications?limit=1');
  assert.equal(page.body.items[0].link, `${helpOrigin}/articles/25`);
});

test.runIf(serves)('the unread count, the scope list and a scope the browser asks for, which the product admits', async () => {
  const b = await person();
  assert.deepEqual(await b.read('unread', '/notifications/unread'), { status: 200, body: { unread: 25, capped: false } });
  assert.deepEqual(await b.read('scopes', '/notifications/scopes'), { status: 200, body: { scopes: [{ scope, label: 'Contract inbox' }, { scope: otherScope, label: 'Other' }] } });
  const other = await b.read('list', `/notifications?scope=${encodeURIComponent(otherScope)}`);
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.deepEqual(other.body.items.map((item: { type: string; title: string }) => [item.type, item.title]), [['contract.inbox.security', 'Security']]);
  const closed = await b.read('unread', '/notifications/unread?scope=contract:closed');
  assert.deepEqual([closed.status, closed.body.code, closed.body.source], [404, 'Notifications.NotFound', 'backend'], 'a scope with no reader');
  const before = b.exchanges.length;
  for (const asked of ['tasselli:account', 'contract:unlisted']) {
    const refused = await b.read('unread', `/notifications/unread?scope=${encodeURIComponent(asked)}`);
    assert.deepEqual([refused.status, refused.body.code], [404, 'Bff.RouteRejected'], asked);
  }
  assert.equal(b.exchanges.length, before, 'a refused scope reaches no host route');
});

test.runIf(serves)('mark read, an unknown id and read-all change the count at the host; a write without the CSRF token changes nothing', async () => {
  const b = await person();
  const page = await b.read('list', '/notifications?limit=1');
  const id = page.body.items[0].id;
  const refused = await b.write('read', `/notifications/${id}/read`, {}, { params: { id }, csrf: null });
  assert.deepEqual([refused.status, refused.body.code], [403, 'Bff.CsrfRejected']);
  assert.equal((await b.read('unread', '/notifications/unread')).body.unread, 25);

  assert.equal((await b.write('read', `/notifications/${id}/read`, {}, { params: { id } })).status, 204);
  assert.equal((await b.write('read', `/notifications/${id}/read`, {}, { params: { id } })).status, 204, 'idempotent');
  assert.equal((await b.read('unread', '/notifications/unread')).body.unread, 24);
  assert.equal((await b.read('list', '/notifications?limit=1')).body.items[0].read, true);
  const unknown = '00000000-0000-4000-8000-000000000000';
  const missing = await b.write('read', `/notifications/${unknown}/read`, {}, { params: { id: unknown } });
  assert.deepEqual([missing.status, missing.body.code], [404, 'Notifications.NotFound']);

  assert.equal((await b.write('readAll', '/notifications/read-all', {})).status, 204);
  assert.deepEqual((await b.read('unread', '/notifications/unread')).body, { unread: 0, capped: false });
  assert.equal((await b.read('unread', `/notifications/unread?scope=${encodeURIComponent(otherScope)}`)).body.unread, 1, 'read-all is per scope');
});

test.runIf(serves)('preferences: a type setting and the digest are stored at the host; a mandatory type and a setting its channel refuses are refused there', async () => {
  const b = await person();
  const before = await b.read('preferences', '/notifications/preferences');
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body.digest, { enabled: true, hour: 8, weekday: 1 });
  const notice = before.body.types.find((type: { type: string }) => type.type === 'contract.inbox.notice');
  assert.deepEqual(notice, { type: 'contract.inbox.notice', category: 'contract', mandatory: false, channels: { inApp: 'on', mail: 'immediate' } });
  const security = before.body.types.find((type: { type: string }) => type.type === 'contract.inbox.security');
  assert.deepEqual(security, { type: 'contract.inbox.security', category: null, mandatory: true, channels: { inApp: 'on', mail: 'off' } });

  const type = { type: 'contract.inbox.notice' };
  assert.equal((await b.write('setPreference', '/notifications/preferences/contract.inbox.notice', { channel: 'mail', setting: 'weekly' }, { params: type })).status, 204);
  assert.equal((await b.write('setDigest', '/notifications/preferences/digest', { enabled: false, hour: 18, weekday: 5 })).status, 204);
  const after = await b.read('preferences', '/notifications/preferences');
  assert.deepEqual(after.body.digest, { enabled: false, hour: 18, weekday: 5 });
  assert.equal(after.body.types.find((item: { type: string }) => item.type === 'contract.inbox.notice').channels.mail, 'weekly');

  const mandatory = await b.write('setPreference', '/notifications/preferences/contract.inbox.security', { channel: 'inApp', setting: 'off' }, { params: { type: 'contract.inbox.security' } });
  assert.deepEqual([mandatory.status, mandatory.body.code], [409, 'Notifications.Mandatory']);
  const wrong = await b.write('setPreference', '/notifications/preferences/contract.inbox.notice', { channel: 'inApp', setting: 'daily' }, { params: type });
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'Notifications.InvalidSetting']);
  const unknown = await b.write('setPreference', '/notifications/preferences/contract.inbox.unknown', { channel: 'mail', setting: 'off' }, { params: { type: 'contract.inbox.unknown' } });
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'Notifications.NotFound']);
});

test.runIf(serves)('a browser without a session gets 401 from the BFF and reaches no inbox route', async () => {
  const b = browser();
  const answer = await b.read('unread', '/notifications/unread');
  assert.deepEqual([answer.status, answer.body.code], [401, 'Bff.SignInRequired']);
  assert.ok(b.exchanges.every((line) => !line.includes('/notifications')), b.exchanges.join('\n'));
});

// The UI's feed (createNotificationFeed of @tasselli/sveltekit-ui/notifications) over the BFF handlers: the paths it
// asks for and the shapes it reads are the ones the routes serve. The client hands each call to the handler the
// product's route files would mount at that path.
function feedClient(b: ReturnType<typeof browser>): NotificationClient {
  const failed = (status: number, body: { code?: string } | null) => Object.assign(new Error(body?.code ?? String(status)), { code: body?.code, status });
  return {
    async get<T>(path: string) {
      const local = path.replace(/^\/api/, '');
      const name = local.split('?')[0]!;
      const handler = name === '/notifications' ? 'list' : name === '/notifications/unread' ? 'unread' : name === '/notifications/scopes' ? 'scopes' : 'preferences';
      const answer = await b.read(handler, local);
      if (answer.status !== 200) throw failed(answer.status, answer.body);
      return answer.body as T;
    },
    async operation(path, body) {
      const name = path.split('?')[0]!;
      const [, id, action] = /^\/notifications\/([0-9a-f-]{36})\/(read|remove)$/.exec(name) ?? [];
      const answer = id
        ? await b.write(action as 'read' | 'remove', path, body, { params: { id } })
        : name === '/notifications/read-all'
          ? await b.write('readAll', path, body)
          : name === '/notifications/preferences/digest'
            ? await b.write('setDigest', path, body)
            : await b.write('setPreference', path, body, { params: { type: name.slice('/notifications/preferences/'.length) } });
      if (answer.status !== 204) throw failed(answer.status, answer.body);
      return undefined;
    },
  };
}

test.runIf(serves)('the UI feed reads the count and the list of a scope, marks an item read and marks all read through the BFF at the host', async () => {
  const b = await person();
  const feed = createNotificationFeed(feedClient(b), { scope: otherScope, page: { visible: () => true, onFocus: () => () => {}, onVisible: () => () => {} } });
  const stop = feed.start();
  await feed.refresh();
  // The other scope holds one seeded notification that no other case reads or marks.
  assert.deepEqual([feed.current().counted, feed.current().unread, feed.current().capped], [true, 1, false], JSON.stringify(feed.current().error));
  const hide = feed.showList();
  await feed.refresh();
  const state = feed.current();
  assert.equal(state.listed, true, JSON.stringify(state.error));
  assert.deepEqual(state.items.map((item) => [item.type, item.title, item.read]), [['contract.inbox.security', 'Security', false]]);
  await feed.markRead(state.items[0]!.id);
  assert.equal(feed.current().items[0]!.read, true);
  assert.equal((await b.read('unread', `/notifications/unread?scope=${encodeURIComponent(otherScope)}`)).body.unread, 0);

  // The seeded scope: two pages, then read-all by the feed itself, whatever earlier cases marked.
  feed.setScope(scope);
  await feed.refresh();
  assert.equal(feed.current().items.length, 20);
  assert.equal(feed.current().more, true);
  await feed.loadMore();
  assert.equal(feed.current().items.length, 25);
  assert.equal(feed.current().more, false);
  await feed.markAllRead();
  assert.deepEqual([feed.current().unread, feed.current().items.every((item) => item.read)], [0, true]);
  assert.deepEqual((await b.read('unread', '/notifications/unread')).body, { unread: 0, capped: false });

  feed.setScope('contract:closed');
  await feed.refresh();
  assert.equal((feed.current().error as { code?: string }).code, 'Notifications.NotFound');
  hide();
  stop();
});

test.runIf(pushes)('a removal takes a notification out of the inbox at the host, except a mandatory one not read yet, and the push setting of a type is stored there', async () => {
  const b = await person();
  const feed = createNotificationFeed(feedClient(b), { scope, page: { visible: () => true, onFocus: () => () => {}, onVisible: () => () => {} } });
  const stop = feed.start();
  const hide = feed.showList();
  assert.equal((await fetch(`${backend}/contract/test/notifications/mail/${login}/mandatory`, { method: 'POST' })).status, 204);
  await feed.refresh();
  const before = feed.current();
  const [mandatory, notice] = before.items;
  assert.deepEqual([before.unread, mandatory?.type, mandatory?.read, notice?.title], [1, 'contract.inbox.alert', false, 'Notice 25'], JSON.stringify(before.error));

  const refused = await feed.remove(mandatory!.id).then(
    () => undefined,
    (error: { code?: string; status?: number }) => [error.status, error.code],
  );
  assert.deepEqual(refused, [409, 'Notifications.Mandatory']);
  await feed.refresh();
  assert.deepEqual([feed.current().items[0]!.id, feed.current().unread], [mandatory!.id, 1], 'it stays');
  await feed.markRead(mandatory!.id);
  await feed.remove(mandatory!.id);
  await feed.remove(notice!.id);
  const after = await b.read('list', '/notifications');
  assert.deepEqual([after.body.items[0].title, after.body.unread], ['Notice 24', 0]);
  assert.equal(after.body.items.some((item: { id: string }) => item.id === mandatory!.id || item.id === notice!.id), false);
  const uncovered = await b.write('remove', `/notifications/${notice!.id}/remove`, {}, { params: { id: notice!.id }, csrf: null });
  assert.deepEqual([uncovered.status, uncovered.body.code], [403, 'Bff.CsrfRejected']);
  const unknown = '00000000-0000-4000-8000-000000000000';
  const missing = await b.write('remove', `/notifications/${unknown}/remove`, {}, { params: { id: unknown } });
  assert.deepEqual([missing.status, missing.body.code], [404, 'Notifications.NotFound']);

  const channelsOf = async (type: string) => (await b.read('preferences', '/notifications/preferences')).body.types.find((item: { type: string }) => item.type === type).channels;
  const type = 'contract.inbox.push';
  assert.equal((await channelsOf(type)).push, 'on');
  assert.equal('push' in (await channelsOf('contract.inbox.notice')), false, 'a type without push has no such setting');
  const set = (setting: string) => b.write('setPreference', `/notifications/preferences/${type}`, { channel: 'push', setting }, { params: { type } });
  assert.equal((await set('off')).status, 204);
  assert.equal((await channelsOf(type)).push, 'off');
  const wrong = await set('daily');
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'Notifications.InvalidSetting']);
  hide();
  stop();
});

// NT 10.2 and 11.2: eventSourceLive against the real notification stream runs in notification-stream.contract.test.ts,
// with the stream's own person. signalrLive against the notification hub through the relay is covered by unit tests with
// a fake hub connection; the relay itself runs against a real hub in kit.contract.test.ts.
test.skip('signalrLive against the notification hub through the relay (pending: not written)', () => undefined);

// NT 9.6 and 12: the one-click unsubscribe from a received mail. The host's dispatcher mails a person of its own into an
// in-memory outbox; the List-Unsubscribe URL of that mail is posted, as a mailbox provider posts it (a form, no Origin,
// no cookie), through the Node pre-handler of startNodeServer and through the unsubscribe Worker. The pre-handler runs
// in a child process on a stand-in adapter-node build, reaching the host through a TLS front, since the forwarders
// need an https backend; the Worker runs in this process with a stand-in binding to the host. The built app servers
// and SvelteKit's refusal of the same post are covered by the fixtures' unsubscribe smoke tests.
const mailLogin = 'mail@contract.test';
const tokenUrl = /^https:\/\/app\.contract\.test\/notifications\/unsubscribe\/(u1\.[A-Za-z0-9_-]{35}\.[A-Za-z0-9_-]{43})$/;
type Mail = { model: unknown; listUnsubscribe: string | null; oneClick: boolean };

// The host's synthetic address of the mail person (ContractNotifications.Address): its user id without hyphens.
const mailAddress = '9f2b4d6e3a5c4e7b8d1f5b7d9e1a3c4f@mail.contract.test';

async function mails(): Promise<Mail[]> {
  return (await (await fetch(`${backend}/contract/test/notifications/mail?to=${encodeURIComponent(mailAddress)}`)).json()) as Mail[];
}

async function waitForMail(count: number) {
  const end = Date.now() + 20_000;
  for (;;) {
    const list = await mails();
    if (list.length >= count) return list;
    if (Date.now() > end) assert.fail(`the dispatcher mailed ${list.length} of ${count} mails`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function publishMail(kind: 'notice' | 'mandatory') {
  const response = await fetch(`${backend}/contract/test/notifications/mail/${mailLogin}/${kind}`, { method: 'POST' });
  assert.equal(response.status, 204);
}

// startNodeServer with the unsubscribe forwarder on a stand-in adapter-node build, in a child process.
async function nodeForwarder() {
  const directory = mkdtempSync(join(tmpdir(), 'contract-unsubscribe-'));
  const [keyFile, certFile] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  // The TLS front: every request passes to the host as it came.
  const front = createHttpsServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
    const upstream = httpRequest(new URL(req.url!, backend), { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(directory, 'index.js'),
    `import { createServer } from 'node:http';
export const server = createServer((req, res) => res.writeHead(403).end('Cross-site POST form submissions are forbidden'));
server.listen(0, '127.0.0.1', () => console.log('Listening on ' + server.address().port));
`,
  );
  writeFileSync(join(directory, 'handler.js'), 'export const handler = (req, res) => res.writeHead(404).end();\n');
  const module = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'packages', 'tasselli-sveltekit-bff', 'dist', `${name}.js`)).href);
  const script = join(directory, 'server.mjs');
  writeFileSync(
    script,
    `import { readFileSync } from 'node:fs';
import { defineBffConfig } from ${module('config')};
import { startNodeServer } from ${module('node-server')};
const config = defineBffConfig(() => ({ publicOrigin: ${JSON.stringify(publicOrigin)}, backendOrigin: ${JSON.stringify(`https://127.0.0.1:${(front.address() as AddressInfo).port}`)}, bffSecret: ${JSON.stringify(bffSecret)}, locales: ['en'], baseLocale: 'en' }));
await startNodeServer({ build: ${JSON.stringify(directory)}, unsubscribe: { config, tls: { ca: readFileSync(${JSON.stringify(certFile)}) } }, realtime: false });
console.log('READY');
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setInterval(() => {
      const found = /Listening on (\d+)/.exec(output)?.[1];
      if (found && output.includes('READY')) {
        clearInterval(timer);
        resolve(Number(found));
      }
    }, 20);
    child.once('exit', (code) => {
      clearInterval(timer);
      reject(new Error(`the forwarder exited ${code}: ${output}`));
    });
  });
  const send = (path: string, method: 'GET' | 'POST') =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: 'app.contract.test', ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
      });
      request.on('error', reject);
      request.end(method === 'POST' ? 'List-Unsubscribe=One-Click' : undefined);
    });
  const stop = () => {
    child.kill('SIGKILL');
    front.close();
  };
  return { send, stop, output: () => output };
}

test.runIf(serves)('one-click unsubscribe from a received mail through the Node pre-handler and the unsubscribe Worker; GET and a replayed old link change nothing, and mandatory mail has no link', async () => {
  const b = browser({}, mailLogin);
  await b.signIn();
  exchanged = b.exchanges;
  const mailSetting = async () => (await b.read('preferences', '/notifications/preferences')).body.types.find((type: { type: string }) => type.type === 'contract.inbox.notice').channels.mail;
  assert.equal(await mailSetting(), 'immediate');

  await publishMail('notice');
  await publishMail('mandatory');
  const first = await waitForMail(2);
  const linked = first.filter((mail) => mail.listUnsubscribe !== null);
  const plain = first.filter((mail) => mail.listUnsubscribe === null);
  assert.equal(linked.length, 1, JSON.stringify(first));
  assert.equal(plain.length, 1, 'mandatory mail carries no List-Unsubscribe');
  assert.include(JSON.stringify(plain[0]!.model), 'Security');
  assert.equal(plain[0]!.oneClick, false);
  assert.equal(linked[0]!.oneClick, true, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  const url = tokenUrl.exec(linked[0]!.listUnsubscribe!);
  assert.ok(url, linked[0]!.listUnsubscribe!);
  const path = new URL(linked[0]!.listUnsubscribe!).pathname;

  const node = await nodeForwarder();
  try {
    // A GET (a scanner, a person opening the link) changes nothing and goes to the preferences page.
    const scanner = await node.send(path, 'GET');
    assert.deepEqual([scanner.status, scanner.headers.location, scanner.headers['cache-control'], scanner.headers['referrer-policy'], scanner.headers['x-robots-tag']], [303, '/settings/notifications', 'no-store', 'no-referrer', 'noindex']);
    assert.equal(await mailSetting(), 'immediate', 'a GET changes nothing');

    const posted = await node.send(path, 'POST');
    assert.deepEqual([posted.status, posted.body], [200, '']);
    assert.equal(await mailSetting(), 'off', 'the one-click post switched the mail of the type off');

    // Mail turned back on later: the old link, issued before that choice, cannot undo it.
    assert.equal((await b.write('setPreference', '/notifications/preferences/contract.inbox.notice', { channel: 'mail', setting: 'immediate' }, { params: { type: 'contract.inbox.notice' } })).status, 204);
    const replay = await node.send(path, 'POST');
    assert.deepEqual([replay.status, replay.body], [200, '']);
    assert.equal(await mailSetting(), 'immediate', 'a replayed old link is ignored');
    assert.notInclude(node.output(), url[1]!.slice(3, 30), 'the forwarder never logs the token');
  } finally {
    node.stop();
  }

  // A new mail, issued after the choice (the issue time has one-second precision), through the unsubscribe Worker.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await publishMail('notice');
  const second = (await waitForMail(3)).filter((mail) => mail.listUnsubscribe !== null && mail.listUnsubscribe !== linked[0]!.listUnsubscribe);
  assert.equal(second.length, 1);
  const workerConfig = defineBffConfig(() => ({ publicOrigin, backendBinding: 'BACKEND', backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en' }));
  const env = { BACKEND: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(new URL(new URL(input instanceof Request ? input.url : input).pathname, backend), init) } };
  const worker = createUnsubscribeWorker({ config: workerConfig });
  const answer = await worker.fetch(
    new Request(second[0]!.listUnsubscribe!, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.7', cookie: '__Host-app-context=abc' }, body: 'List-Unsubscribe=One-Click' }),
    env,
  );
  assert.deepEqual([answer.status, await answer.text(), answer.headers.get('referrer-policy')], [200, '', 'no-referrer']);
  assert.equal(await mailSetting(), 'off', 'the Worker forwarded the one-click post');
});
