// Document presence (RFC 0003) through the Kit's BFF against a Tasselli 0.35 host that maps MapTasselliPresence and
// MapTasselliPresenceHub (contract/tasselli-host/Presence.cs): the beat, leave and read routes, the host's codes, the
// event stream over the real hub (on Node through nodeHubConnector, aimed at the host's loopback address) and the
// browser helper over both. The host's beat interval is 5 seconds, an entry lives 15 seconds, one write per entry per
// 5 seconds, three resources per session, and the hub checks its watches every 10 seconds. Runs only when
// scripts/contract.mjs built the host with presence (CONTRACT_PRESENCE); against a host before 0.35 only the last case
// runs: the routes answer 404, the helper stops and the stream is denied.
import { randomBytes, randomUUID } from 'node:crypto';
import { assert, describe, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { nodeHubConnector } from '@tasselli/sveltekit-bff/node-server';
import { createPresence, presenceRoutes } from '@tasselli/sveltekit-bff/presence';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';
import { trackPresence, type PresenceSnapshot } from '@tasselli/sveltekit-presentation/presence-client';

const serves = process.env.CONTRACT_PRESENCE === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const password = setting('CONTRACT_PASSWORD');
// The host's two people of the presence cases.
const loginA = 'presence-a@contract.test';
const loginB = 'presence-b@contract.test';
const userA = '3b5d7f9a-1c2e-4d6f-8a0b-4c6e8a0b2d4f';
const userB = '7e9a1c3b-5d6f-4a8c-b0d2-6f8a0c2e4b6d';
const contextCookie = '__Host-app-context';

const stateKey = randomBytes(32).toString('base64url');
const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `presence-${Date.now()}-${String(++counter).padStart(6, '0')}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const connect = nodeHubConnector();
const handshakes: number[] = [];
const clientId = () => randomUUID();
// A resource of its own for each case: entries of two cases never meet, and the three-resource cap counts per session.
const resource = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

type Json = Record<string, any>;

function browser(login: string) {
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({ origin: backend, fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }),
    routes: presenceRoutes(),
    ceremonies: ceremonyTable({ enable: ['/login/password', '/session/sign-out'] }),
  });
  const presence = createPresence(bff, {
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

  async function send(handler: (event: any) => Response | Promise<Response>, init: { path?: string; method?: string; headers?: Record<string, string>; body?: string; params?: Record<string, string> } = {}) {
    const event = requestEvent({ url: `${publicOrigin}/api${init.path ?? '/state'}`, method: init.method ?? 'GET', headers: init.headers, body: init.body, params: init.params, cookies: id ? { [contextCookie]: id } : {} });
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

  const target = (type: string, resourceId: string) => ({ path: `/presence/${type}/${resourceId}`, params: { type, id: resourceId } });
  const write = (handler: (event: any) => Response | Promise<Response>, suffix: string, type: string, resourceId: string, body: unknown, headers: Record<string, string> = {}) =>
    send(handler, {
      method: 'POST',
      ...target(type, resourceId),
      path: `${target(type, resourceId).path}/${suffix}`,
      headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, ...headers },
      body: JSON.stringify(body),
    });

  return {
    async signIn() {
      csrf = (await (await send(bff.getState)).json()).csrf;
      await op('/login/password');
    },
    signOut: () => op('/session/sign-out'),
    beat: (resourceId: string, client: string, state: 'viewing' | 'editing' = 'viewing', type = 'order') => write(presence.beat, 'beat', type, resourceId, { clientId: client, state }),
    leave: (resourceId: string, client: string, type = 'order') => write(presence.leave, 'leave', type, resourceId, { clientId: client }),
    read: (resourceId: string, client?: string, type = 'order') => send(presence.read, { ...target(type, resourceId), path: `${target(type, resourceId).path}${client ? `?clientId=${client}` : ''}`, headers: { origin: publicOrigin } }),
    stream: (resourceId: string, type = 'order') => send(presence.stream, { ...target(type, resourceId), path: `${target(type, resourceId).path}/stream`, headers: { origin: publicOrigin, accept: 'text/event-stream' } }),
    // The client the helper takes, as `createClient` would give it over this browser's handlers.
    helperClient() {
      return {
        operation: async (path: string, body?: unknown) => {
          const [, , type, resourceId, suffix] = path.split('/');
          const response = await (suffix === 'beat'
            ? write(presence.beat, 'beat', type!, resourceId!, body)
            : write(presence.leave, 'leave', type!, resourceId!, body));
          const answer = response.status === 204 ? undefined : await response.json();
          if (response.status >= 400) throw Object.assign(new Error(answer.code), { status: response.status, code: answer.code });
          return answer;
        },
        get: async <T>(path: string) => {
          const url = new URL(path, publicOrigin);
          const [, , , type, resourceId] = url.pathname.split('/');
          const response = await send(presence.read, { path: url.pathname.slice('/api'.length) + url.search, params: { type: type!, id: resourceId! }, headers: { origin: publicOrigin } });
          const answer = await response.json();
          if (response.status >= 400) throw Object.assign(new Error(answer.code), { status: response.status, code: answer.code });
          return answer as T;
        },
        keepalive(path: string, body?: unknown) {
          const [, , type, resourceId] = path.split('/');
          void write(presence.leave, 'leave', type!, resourceId!, body);
          return true;
        },
      };
    },
  };
}

async function signedIn(login: string) {
  const b = browser(login);
  await b.signIn();
  return b;
}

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
      while (!check() && Date.now() < end) await sleep(20);
      return check();
    },
  };
}

const json = async (response: Response): Promise<Json> => response.json();
const count = (text: string, what: string) => text.split(what).length - 1;
const denied = 'event: denied\ndata: {}\n\n';
const notice = 'event: presence\ndata: {}\n\n';

test.runIf(serves)('a beat joins and the other person sees it; the caller never sees its own client, and the snapshot is rebuilt from checked fields', async () => {
  const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
  const doc = resource('join');
  const clientA = clientId();
  const first = await a.beat(doc, clientA);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await json(first), { viewers: [], truncated: false, beatIntervalSeconds: 5 });

  const seenByB = await json(await b.beat(doc, clientId()));
  assert.equal(seenByB.viewers.length, 1);
  assert.deepEqual(Object.keys(seenByB.viewers[0]).sort(), ['self', 'state', 'subject']);
  assert.deepEqual(seenByB.viewers[0].subject.userId, userA);
  assert.deepEqual([seenByB.viewers[0].state, seenByB.viewers[0].self], ['viewing', false]);

  const read = await json(await a.read(doc, clientA));
  assert.deepEqual(read.viewers.map((viewer: Json) => viewer.subject.userId), [userB]);
  // A read without a client id lists the caller's own entries as `self`.
  const anonymousRead = await json(await a.read(doc));
  assert.deepEqual(anonymousRead.viewers.map((viewer: Json) => [viewer.subject.userId, viewer.self]).sort(), [[userA, true], [userB, false]].sort());
});

test.runIf(serves)('a state change shows as editing for the others, another tab of the person is listed as self, and a leave removes the entry', async () => {
  const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
  const doc = resource('state');
  const tab1 = clientId();
  const tab2 = clientId();
  const clientB = clientId();
  await a.beat(doc, tab1);
  await b.beat(doc, clientB);
  await sleep(5_200);
  assert.equal((await a.beat(doc, tab1, 'editing')).status, 200);
  const editing = (await json(await b.read(doc, clientB))).viewers.find((viewer: Json) => viewer.subject.userId === userA);
  assert.equal(editing.state, 'editing');

  await a.beat(doc, tab2);
  const own = (await json(await a.read(doc, tab1))).viewers.find((viewer: Json) => viewer.subject.userId === userA);
  assert.deepEqual([own.self, own.state], [true, 'viewing'], 'the other tab is self, in its own state');

  assert.equal((await a.leave(doc, tab1)).status, 204);
  assert.equal((await a.leave(doc, tab2)).status, 204);
  assert.equal((await a.leave(doc, tab2)).status, 204, 'a second leave is a success too');
  assert.deepEqual((await json(await b.read(doc, clientB))).viewers.map((viewer: Json) => viewer.subject.userId), []);
});

test.runIf(serves)("the host's refusals pass with their codes: a denied resource, a failing authorizer, the cap of resources and the BFF's own input checks", async () => {
  const a = await signedIn(loginA);
  const forbidden = await a.beat('denied-1', clientId());
  assert.deepEqual([forbidden.status, (await json(forbidden)).code], [404, 'Presence.NotFound']);
  const broken = await a.beat('broken-1', clientId());
  assert.deepEqual([broken.status, (await json(broken)).code], [503, 'Presence.Unavailable']);

  const client = clientId();
  for (const name of ['cap-one', 'cap-two', 'cap-three']) assert.equal((await a.beat(resource(name), client)).status, 200);
  const fourth = await a.beat(resource('cap-four'), client);
  assert.deepEqual([fourth.status, (await json(fourth)).code], [409, 'Presence.TooManyResources']);

  // The BFF refuses these before the host: the host would answer 400 as well, but nothing is sent.
  for (const refused of [a.beat(resource('x'), 'short'), a.beat(resource('x'), clientId(), 'idle' as never), a.beat('..', clientId()), a.read(resource('x'), 'short')]) {
    const answer = await refused;
    assert.deepEqual([answer.status, (await json(answer)).code], [400, 'Bff.InvalidInput']);
  }
});

test.runIf(serves)('a browser without a session is refused before the host, and the host rate limit answers 429 for the session that exceeded it', async () => {
  const anonymous = browser(loginA);
  assert.equal((await json(await anonymous.read(resource('anon')))).code, 'Bff.SignInRequired');

  const flooder = await signedIn(loginB);
  const doc = resource('flood');
  const statuses: number[] = [];
  for (let index = 0; index < 45; index++) statuses.push((await flooder.read(doc)).status);
  assert.ok(statuses.includes(429), statuses.join(','));
  assert.ok(statuses.slice(0, 5).every((status) => status === 200));
  // Another session is unaffected: the policy is partitioned per session.
  const other = await signedIn(loginA);
  assert.equal((await other.read(doc)).status, 200);
});

test.runIf(serves)('the stream sends an empty presence event when the resource changes, and nothing of the change reaches the browser', async () => {
  const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
  const doc = resource('stream');
  const response = await b.stream(doc);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
  assert.equal(handshakes.at(-1), 101);
  const stream = reader(response);
  assert.ok(await stream.until(() => /^retry: \d+\n\n/.test(stream.seen.text)), stream.seen.text);

  const clientA = clientId();
  await a.beat(doc, clientA);
  assert.ok(await stream.until(() => stream.seen.text.includes(notice)), `a join: ${stream.seen.text}`);
  await sleep(5_200);
  await a.beat(doc, clientA, 'editing');
  assert.ok(await stream.until(() => count(stream.seen.text, 'event: presence') >= 2), `a state change: ${stream.seen.text}`);
  await a.leave(doc, clientA);
  assert.ok(await stream.until(() => count(stream.seen.text, 'event: presence') >= 3), `a leave: ${stream.seen.text}`);
  assert.ok(!stream.seen.ended);
  assert.notMatch(stream.seen.text, /presence\.changed|eventId|revision|3b5d7f9a/, 'no notice member, no subject');
  await stream.cancel();
});

test.runIf(serves)('a stream of a resource the host refuses ends as denied, and so does one that the host stops allowing while it is open', async () => {
  const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
  assert.equal(await (await b.stream('denied-stream')).text(), denied, 'the host Watch throws Presence.Denied');
  assert.equal(await (await b.stream('..')).text(), denied, 'a malformed resource never reaches the hub');

  const doc = resource('revoked');
  const stream = reader(await b.stream(doc));
  assert.ok(await stream.until(() => stream.seen.text.startsWith('retry:')));
  await a.beat(doc, clientId());
  assert.ok(await stream.until(() => stream.seen.text.includes(notice)));
  assert.equal((await fetch(`${backend}/contract/test/presence/revoke/${doc}`, { method: 'POST' })).status, 204);
  // The hub's check runs every 10 seconds and drops the watch with a pushed `denied`; the BFF ends within its second.
  assert.ok(await stream.until(() => stream.seen.ended, 30_000), stream.seen.text);
  assert.ok(stream.seen.text.endsWith(denied), stream.seen.text);
}, 60_000);

test.runIf(serves)('a sign-out through the BFF ends the open stream as denied', async () => {
  const b = await signedIn(loginB);
  const stream = reader(await b.stream(resource('signout')));
  assert.ok(await stream.until(() => stream.seen.text.startsWith('retry:')));
  await b.signOut();
  assert.ok(await stream.until(() => stream.seen.ended, 5_000), stream.seen.text);
  assert.ok(stream.seen.text.endsWith(denied), stream.seen.text);
  assert.equal(await (await b.stream(resource('signout'))).text(), denied);
});

test.runIf(serves)('the browser helper over the BFF: two people see each other, a state change and a stop reach the other within the host intervals', async () => {
  const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
  const doc = resource('helper');
  const fromA: PresenceSnapshot[] = [];
  const fromB: PresenceSnapshot[] = [];
  const visible = { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined };
  const page = { addEventListener: () => undefined, removeEventListener: () => undefined };
  let bEditing = false;
  const stopA = trackPresence(a.helperClient(), { type: 'order', id: doc, onChange: (value) => fromA.push(value), document: visible, window: page, apiBase: '/api' });
  const stopB = trackPresence(b.helperClient(), { type: 'order', id: doc, editing: () => bEditing, onChange: (value) => fromB.push(value), document: visible, window: page, apiBase: '/api' });
  const until = async (check: () => boolean, ms = 30_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await sleep(50);
    return check();
  };
  try {
    // A's first beat found nobody; B's first beat found A; A hears of B at its next beat (5 seconds).
    assert.ok(await until(() => fromB.at(-1)?.viewers.some((viewer) => viewer.subject.userId === userA) === true), JSON.stringify(fromB));
    assert.ok(await until(() => fromA.at(-1)?.viewers.some((viewer) => viewer.subject.userId === userB) === true), JSON.stringify(fromA));
    bEditing = true;
    assert.ok(await until(() => fromA.at(-1)?.viewers.find((viewer) => viewer.subject.userId === userB)?.state === 'editing'), JSON.stringify(fromA.at(-1)));
  } finally {
    stopB();
    stopA();
  }
  // B's stop left with the keepalive write: A no longer sees it once its own read runs.
  await sleep(500);
  assert.deepEqual((await json(await a.read(doc))).viewers.map((viewer: Json) => viewer.subject.userId), [], 'both left');
}, 60_000);

describe.skipIf(serves)('presence against a host before Tasselli 0.35', () => {
  test('the routes answer 404, the helper stops after its first beat and the stream is denied', async () => {
    const b = await signedIn(setting('CONTRACT_LOGIN'));
    const doc = resource('old');
    assert.equal((await b.beat(doc, clientId())).status, 404);
    assert.equal((await b.read(doc)).status, 404);

    const errors: Array<[number, boolean]> = [];
    const stop = trackPresence(b.helperClient(), {
      type: 'order',
      id: doc,
      onChange: () => assert.fail('no snapshot from a host without presence'),
      onError: (error, stopped) => errors.push([(error as { status: number }).status, stopped]),
      document: { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined },
      window: { addEventListener: () => undefined, removeEventListener: () => undefined },
    });
    const end = Date.now() + 10_000;
    while (errors.length === 0 && Date.now() < end) await sleep(50);
    stop();
    assert.deepEqual(errors, [[404, true]]);

    assert.equal(await (await b.stream(doc)).text(), denied, 'the hub handshake answers 404');
  });
});
