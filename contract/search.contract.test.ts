// Search and usage memory (RFC 0007) through the Kit's BFF against a Tasselli 0.37 host that maps MapTasselliSearch and
// MapTasselliUsage (contract/tasselli-host/Search.cs): the search route and its answer rebuilt from checked fields, the
// host's partial answers and codes, the browser's abort reaching the host's providers, the usage routes, the person's
// setting and the browser helpers (the search client and the usage recorder) over both. The host's four providers are
// described in Search.cs. Runs only when scripts/contract.mjs built the host with search (CONTRACT_SEARCH); against a
// host before 0.37 only the last case runs: the routes answer 404 and the helpers stop.
import { randomBytes, randomUUID } from 'node:crypto';
import { assert, describe, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createSearch, searchRoutes, usageRoutes } from '@tasselli/sveltekit-bff/search';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';
import { createSearchClient, createUsageRecorder, type SearchHttp } from '@tasselli/sveltekit-presentation/search-client';

const serves = process.env.CONTRACT_SEARCH === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const password = setting('CONTRACT_PASSWORD');
// The host's two people of the presence cases serve here as two people with a memory of their own.
const loginA = 'presence-a@contract.test';
const loginB = 'presence-b@contract.test';
const contextCookie = '__Host-app-context';

const stateKey = randomBytes(32).toString('base64url');
const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `search-${Date.now()}-${String(++counter).padStart(6, '0')}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unique = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

type Json = Record<string, any>;

function browser(login: string) {
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({ origin: backend, fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }),
    routes: [...searchRoutes(), ...usageRoutes()],
    ceremonies: ceremonyTable({ enable: ['/login/password', '/session/sign-out'] }),
  });
  const search = createSearch(bff);
  let id: string | undefined;
  let csrf: string | undefined;
  const calls: string[] = [];

  async function send(handler: (event: any) => Response | Promise<Response>, init: { path?: string; method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) {
    const event = requestEvent({ url: `${publicOrigin}/api${init.path ?? '/state'}`, method: init.method ?? 'GET', headers: init.headers, body: init.body, signal: init.signal, cookies: id ? { [contextCookie]: id } : {} });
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

  const handlers: Record<string, (event: any) => Response | Promise<Response>> = {
    '/search': search.search,
    '/usage/events': search.events,
    '/usage/forget': search.forget,
    '/usage/settings': search.settings,
    '/usage/frequent': search.frequent,
    '/usage/recent': search.recent,
  };
  const write = (path: string, body: unknown, init: { headers?: Record<string, string>; signal?: AbortSignal; raw?: string } = {}) =>
    send(handlers[path]!, { method: 'POST', path, headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': csrf!, ...init.headers }, body: init.raw ?? JSON.stringify(body), signal: init.signal });
  const read = (path: string, query = '') => send(handlers[path]!, { path: path + query, headers: { origin: publicOrigin } });

  const fail = async (response: Response) => {
    const answer = await response.json();
    return Object.assign(new Error(answer.code), { status: response.status, code: answer.code });
  };

  return {
    calls,
    async signIn() {
      csrf = (await (await send(bff.getState)).json()).csrf;
      await op('/login/password');
    },
    search: (query: unknown, extra: Json = {}, signal?: AbortSignal) => write('/search', { query, ...extra }, { signal }),
    searchRaw: (raw: string) => write('/search', undefined, { raw }),
    events: (events: Array<{ kind: string; id: string }>) => write('/usage/events', { events }),
    frequent: (query = '') => read('/usage/frequent', query),
    recent: (query = '') => read('/usage/recent', query),
    forget: (body: unknown) => write('/usage/forget', body),
    getSettings: () => read('/usage/settings'),
    setSettings: (enabled: boolean) => write('/usage/settings', { enabled }),
    withCsrf: (token: string, path: string, body: unknown) => send(handlers[path]!, { method: 'POST', path, headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': token }, body: JSON.stringify(body) }),
    csrf: () => csrf!,
    // The client the helpers take, as `createClient` would give it over this browser's handlers.
    helperClient(): SearchHttp {
      return {
        operation: async (path: string, body?: unknown, options?: { signal?: AbortSignal }) => {
          calls.push(`POST ${path}`);
          options?.signal?.throwIfAborted();
          const response = await write(path, body, { signal: options?.signal });
          if (response.status >= 400) throw await fail(response);
          return response.status === 204 ? undefined : response.json();
        },
        get: async <T>(path: string, init?: { signal?: AbortSignal }) => {
          const url = new URL(path, publicOrigin);
          const route = url.pathname.slice('/api'.length);
          calls.push(`GET ${route}`);
          init?.signal?.throwIfAborted();
          const response = await send(handlers[route]!, { path: route + url.search, headers: { origin: publicOrigin }, signal: init?.signal });
          if (response.status >= 400) throw await fail(response);
          return (await response.json()) as T;
        },
        keepalive(path: string, body?: unknown) {
          calls.push(`KEEPALIVE ${path}`);
          void write(path, body);
          return true;
        },
        // One person per browser here: the recorder's change of person is a unit case.
        owner: () => login,
      };
    },
  };
}

async function signedIn(login: string) {
  const b = browser(login);
  await b.signIn();
  return b;
}

const json = async (response: Response): Promise<Json> => response.json();
const waiter = async () => (await (await fetch(`${backend}/contract/test/search/waiter`)).json()) as { held: number; cancelled: number };
/** Waits until the host's provider holds one more query than `before`: an abort sent earlier may end the call on the way. */
async function held(before: { held: number }) {
  const end = Date.now() + 5_000;
  while ((await waiter()).held === before.held && Date.now() < end) await sleep(20);
  assert.equal((await waiter()).held, before.held + 1, 'the query reached the provider');
}
/** The cancellations counted until 3 seconds after `since`, so the provider's own 4 second timeout cannot be what fired its token. */
async function cancellations(before: { cancelled: number }, since: number) {
  let seen = before.cancelled;
  while ((seen = (await waiter()).cancelled) === before.cancelled && Date.now() < since + 3_000) await sleep(50);
  return seen - before.cancelled;
}
const quietDocument = { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined };
const quietWindow = { addEventListener: () => undefined, removeEventListener: () => undefined };

describe.runIf(serves)('search against a Tasselli 0.37 host', () => {
  test('a search answers the permitted results in rank order, rebuilt from checked fields, without the envelope', async () => {
    const a = await signedIn(loginA);
    const response = await a.search('order 88');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await json(response);
    assert.deepEqual(Object.keys(body).sort(), ['incomplete', 'results', 'truncated']);
    assert.deepEqual(body.results.map((result: Json) => result.id), ['8812', '8813']);
    assert.deepEqual(Object.keys(body.results[0]).sort(), ['group', 'id', 'link', 'score', 'subtitle', 'title', 'type']);
    assert.deepEqual(body.results[0], { type: 'order', id: '8812', title: 'Order 8812', subtitle: 'Example Ltd', link: '/orders/8812', score: 0.9, group: 'orders' });
    assert.equal(body.results[1].subtitle, null);
    assert.deepEqual([body.incomplete, body.truncated], [[], false]);
    // The invoices provider needs a permission the host's authorizer refuses: its hit never arrives, and it is not "incomplete".
    assert.ok(!body.results.some((result: Json) => result.type === 'invoice'));
    assert.deepEqual((await json(await a.search('nothing here'))).results, []);
  });

  test('a provider that outlasts its timeout makes the answer incomplete, without naming more than its id', async () => {
    const a = await signedIn(loginA);
    const started = Date.now();
    const body = await json(await a.search('order slow'));
    assert.deepEqual(body.incomplete, ['slow']);
    assert.deepEqual(body.results.map((result: Json) => result.id), ['8812', '8813']);
    assert.isBelow(Date.now() - started, 3_000, 'the 300 ms provider timeout, not the host deadline');
  });

  test('input the BFF refuses never reaches the host, and the host\'s own refusals pass with their code', async () => {
    const a = await signedIn(loginA);
    for (const [raw, status, code] of [
      ['{"query":"a"}', 400, 'Bff.InvalidInput'],
      ['{"query":"ab","limit":0}', 400, 'Bff.InvalidInput'],
      ['{"query":"ab","tenant":"other"}', 400, 'Bff.InvalidInput'],
      ['{"query":"ab\\ud800"}', 400, 'Bff.InvalidInput'],
      // 21 is inside the BFF's default of 50 and outside this host's MaximumResults of 20.
      ['{"query":"ab","limit":21}', 400, 'Search.InvalidInput'],
    ] as const) {
      const response = await a.searchRaw(raw);
      const body = await json(response);
      assert.deepEqual([response.status, body.code], [status, code], raw);
      assert.equal(body.source, code.startsWith('Bff.') ? 'bff' : 'backend');
    }
    const limited = await json(await a.search('order', { limit: 1 }));
    assert.equal(limited.results.length, 1);
    assert.equal(limited.truncated, true);
  });

  test('a browser that is not signed in gets 401 on a read and a wrong CSRF token 403 on a write, both before the host', async () => {
    const anonymous = browser(loginA);
    assert.equal((await anonymous.frequent()).status, 401);
    const a = await signedIn(loginA);
    const refused = await a.withCsrf('x'.repeat(43), '/search', { query: 'order' });
    assert.deepEqual([refused.status, (await json(refused)).code], [403, 'Bff.CsrfRejected']);
  });

  test('a browser abort ends the BFF call at once and reaches the host\'s provider as a cancellation', async () => {
    const a = await signedIn(loginA);
    const before = await waiter();
    const browserAbort = new AbortController();
    const pending = a.search('wait for it', {}, browserAbort.signal);
    await held(before);
    const started = Date.now();
    browserAbort.abort();
    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal((await json(response)).code, 'Bff.BackendUnavailable');
    // The provider's own timeout is 4 seconds and the host's deadline 5: only the abort ends it this soon.
    assert.isBelow(Date.now() - started, 2_500);
    assert.equal(await cancellations(before, started), 1, 'the provider saw its cancellation token fire');
  });

  test('the search client debounces, aborts the stale request and answers the checked results', async () => {
    const a = await signedIn(loginA);
    const client = createSearchClient(a.helperClient(), { debounceMs: 50 });
    const before = await waiter();
    const stale = client.search('wait for it');
    await held(before);
    const started = Date.now();
    const fresh = client.search('order 88');
    assert.equal(await stale, undefined, 'the older search is released without an answer');
    const answer = await fresh;
    assert.deepEqual(answer!.results.map((result) => result.id), ['8812', '8813']);
    assert.equal(await cancellations(before, started), 1, 'the aborted request cancelled the waiting provider');
    assert.equal(await client.search('a'), undefined, 'below the minimum length nothing is sent');
    assert.deepEqual(a.calls.filter((call) => call === 'POST /search').length, 2);
  });
});

describe.runIf(serves)('usage memory against a Tasselli 0.37 host', () => {
  test('the recorder batches uses, and the lists answer what the person may still see, in rank and recency order', async () => {
    const a = await signedIn(loginA);
    const tag = unique('u');
    const recorder = createUsageRecorder(a.helperClient(), { document: quietDocument, window: quietWindow });
    recorder.record('page', `${tag}.orders`);
    recorder.record('record', `order:${tag}`);
    recorder.record('action', `${tag}.create`);
    recorder.record('record', `order:hidden-${tag}`);
    recorder.record('record', `order:gone-${tag}`);
    recorder.record('page', `${tag}.orders`);
    await recorder.flush();
    recorder.stop();
    assert.deepEqual(a.calls.filter((call) => call.startsWith('POST /usage/events')), ['POST /usage/events']);
    assert.equal(a.calls.filter((call) => call === 'GET /usage/settings').length, 1);

    const frequent = await json(await a.frequent('?limit=20'));
    assert.deepEqual(Object.keys(frequent).sort(), ['incomplete', 'items', 'optedOut']);
    assert.deepEqual([frequent.optedOut, frequent.incomplete], [false, false]);
    const ids = frequent.items.map((item: Json) => item.id);
    for (const id of [`${tag}.orders`, `order:${tag}`, `${tag}.create`]) assert.include(ids, id);
    assert.notInclude(ids, `order:hidden-${tag}`, 'what the resolver leaves out is not shown');
    assert.notInclude(ids, `order:gone-${tag}`, 'what the resolver forgets is not shown');
    const orders = frequent.items.find((item: Json) => item.id === `order:${tag}`);
    assert.deepEqual(orders, { kind: 'record', id: `order:${tag}`, title: `Record order:${tag}`, subtitle: 'Remembered', link: `/records/order/${tag}` });
    assert.deepEqual(Object.keys(frequent.items[0]).sort(), ['id', 'kind', 'link', 'subtitle', 'title']);

    const recent = await json(await a.recent(`?kind=page&limit=5`));
    assert.ok(recent.items.every((item: Json) => item.kind === 'page'));
    assert.equal(recent.items[0].id, `${tag}.orders`, 'the newest use first');
    assert.isAtMost(recent.items.length, 5);
    // The usage client reads the same lists.
    const client = createSearchClient(a.helperClient());
    assert.deepEqual((await client.frequent({ kind: 'action', limit: 3 }))!.items.map((item) => item.id).includes(`${tag}.create`), true);
  });

  test('another person sees none of it, and forgetting removes items or the whole memory of the scope', async () => {
    const [a, b] = await Promise.all([signedIn(loginA), signedIn(loginB)]);
    const tag = unique('f');
    assert.equal((await a.events([{ kind: 'page', id: `${tag}.one` }, { kind: 'page', id: `${tag}.two` }])).status, 204);
    const mine = (await json(await a.frequent('?limit=20'))).items.map((item: Json) => item.id);
    assert.include(mine, `${tag}.one`);
    assert.notInclude((await json(await b.frequent('?limit=20'))).items.map((item: Json) => item.id), `${tag}.one`);

    assert.equal((await a.forget({ items: [{ kind: 'page', id: `${tag}.one` }] })).status, 204);
    const after = (await json(await a.frequent('?limit=20'))).items.map((item: Json) => item.id);
    assert.notInclude(after, `${tag}.one`);
    assert.include(after, `${tag}.two`);
    assert.equal((await a.forget({ all: true })).status, 204);
    assert.deepEqual((await json(await a.frequent('?limit=20'))).items, []);
  });

  test('the BFF refuses malformed usage input before the host', async () => {
    const a = await signedIn(loginA);
    const answer = async (response: Response) => [response.status, (await json(response)).code];
    assert.deepEqual(await answer(await a.frequent('?kind=Page')), [400, 'Bff.InvalidInput']);
    assert.deepEqual(await answer(await a.frequent('?limit=51')), [400, 'Bff.InvalidInput']);
    assert.deepEqual(await answer(await a.events([])), [400, 'Bff.InvalidInput']);
    assert.deepEqual(await answer(await a.events([{ kind: 'page', id: 'a b' }])), [400, 'Bff.InvalidInput']);
    assert.deepEqual(await answer(await a.frequent('?limit=21')), [400, 'Bff.InvalidInput']);
  });

  test('the person\'s setting: opting out empties the memory and ignores later uses, opting in starts empty', async () => {
    const b = await signedIn(loginB);
    const tag = unique('s');
    assert.deepEqual(await json(await b.getSettings()), { enabled: true });
    assert.equal((await b.events([{ kind: 'page', id: `${tag}.before` }])).status, 204);
    assert.include((await json(await b.frequent('?limit=20'))).items.map((item: Json) => item.id), `${tag}.before`);

    assert.equal((await b.setSettings(false)).status, 204);
    assert.deepEqual(await json(await b.getSettings()), { enabled: false });
    assert.deepEqual(await json(await b.frequent()), { items: [], optedOut: true, incomplete: false });
    assert.equal((await b.events([{ kind: 'page', id: `${tag}.after` }])).status, 204, 'a write while opted out is accepted and ignored');

    // The recorder reads the setting once and records nothing.
    const quiet = createUsageRecorder(b.helperClient(), { document: quietDocument, window: quietWindow });
    quiet.record('page', `${tag}.quiet`);
    await quiet.flush();
    quiet.stop();
    assert.deepEqual(b.calls.filter((call) => call.startsWith('POST /usage/events')), [], 'the recorder sent nothing');
    assert.equal(b.calls.filter((call) => call === 'GET /usage/settings').length, 1);

    assert.equal((await b.setSettings(true)).status, 204);
    const back = await json(await b.frequent('?limit=20'));
    assert.equal(back.optedOut, false);
    assert.notInclude(back.items.map((item: Json) => item.id), `${tag}.before`, 'memory starts empty after opting in again');
    assert.notInclude(back.items.map((item: Json) => item.id), `${tag}.after`);
  });
});

describe.skipIf(serves)('search against a host before Tasselli 0.37', () => {
  test('the routes answer 404, the search client stops and the recorder stops', async () => {
    const b = await signedIn(setting('CONTRACT_LOGIN'));
    assert.equal((await b.search('order')).status, 404);
    assert.equal((await b.frequent()).status, 404);

    const client = createSearchClient(b.helperClient(), { debounceMs: 0 });
    assert.equal(await client.search('order'), undefined);
    assert.equal(client.unavailable.search, true);
    assert.equal(await client.search('order again'), undefined);
    assert.equal(b.calls.filter((call) => call === 'POST /search').length, 1, 'the second search sent nothing');
    assert.equal(await client.frequent(), undefined);
    assert.equal(client.unavailable.usage, true);

    const recorder = createUsageRecorder(b.helperClient(), { document: quietDocument, window: quietWindow });
    recorder.record('page', 'orders.list');
    await recorder.flush();
    recorder.record('page', 'orders.new');
    await recorder.flush();
    recorder.stop();
    assert.equal(b.calls.filter((call) => call === 'POST /usage/events').length, 0, 'the setting read ended the recorder');
  });
});
