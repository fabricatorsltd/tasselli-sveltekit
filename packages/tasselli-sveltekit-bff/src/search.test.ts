import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { createBff, type Bff } from './index.ts';
import { createSearch, searchRoutes, usageRoutes } from './search.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliErrorResponse, tasselliGrantCookies, tasselliSessionGrant, tasselliSessionResponse, tasselliSuccessResponse, type TestRequestEvent } from './testing.ts';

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

const prefix = '__Host-tasselli-';
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Product = Record<string, never>;

function setup(routes: Record<string, Handler[]> = {}, options: Parameters<typeof createSearch>[1] = {}) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<Product>({ config, store: memoryContextStore(), send: fake.send, routes: [...searchRoutes(), ...usageRoutes()], product: { initial: () => ({}), validate: (value) => value as Product } });
  return { bff, search: createSearch(bff, options), fake };
}

function signedIn(context: KitContext<Product>) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

async function browser(bff: Bff<Product>, jar: (context: KitContext<Product>) => void = signedIn) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  const csrf = await bff.layer.withContext(event, async (context) => {
    jar(context);
    return bff.layer.csrfToken(event, context);
  });
  return { id: event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!, csrf };
}

function get(who: { id: string }, path: string): TestRequestEvent {
  return requestEvent({ url: `https://app.example/api${path}`, cookies: { '__Host-app-context': who.id } });
}

function send(who: { id: string; csrf: string }, path: string, body: unknown, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}): TestRequestEvent {
  return requestEvent({
    url: `https://app.example/api${path}`,
    method: 'POST',
    headers: { origin: 'https://app.example', 'x-app-csrf': who.csrf, 'content-type': 'application/json', ...init.headers },
    cookies: { '__Host-app-context': who.id },
    body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
    signal: init.signal,
  });
}

async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
}

const hit = (overrides: Record<string, unknown> = {}) => ({ type: 'invoice', id: '142', title: 'INV-2026-000142', subtitle: 'Example Ltd, 1,234.56 EUR', link: '/invoices/142', score: 1, group: 'invoices', ...overrides });
const found = (overrides: Record<string, unknown> = {}) => ({ results: [hit()], incomplete: ['products'], truncated: false, ...overrides });
const item = (overrides: Record<string, unknown> = {}) => ({ kind: 'record', id: 'order:8812', title: 'Order 8812', subtitle: null, link: '/orders/8812', ...overrides });
const list = (overrides: Record<string, unknown> = {}) => ({ items: [item()], optedOut: false, incomplete: false, ...overrides });

test('a search sends the checked query with the sealed session and answers the results without the envelope', async () => {
  const seen: Array<[string | null, string | null, unknown, string | null]> = [];
  const { bff, search, fake } = setup({
    'POST /search': [async (request) => (seen.push([request.headers.get('x-session-csrf'), request.headers.get('x-bff-secret'), await request.json(), request.headers.get('content-type')]), tasselliSuccessResponse(found()))],
  });
  const who = await browser(bff);
  const response = await search.search(send(who, '/search', { query: '  inv   142 ', limit: 10 }) as never);
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), found());
  assert.deepEqual(seen, [['csrf-1', 's'.padEnd(40, '01234'), { query: 'inv 142', limit: 10 }, 'application/json']]);
  assert.strictEqual(fake.calls[0]!.headers.get('cookie'), `${prefix}access=a1; ${prefix}client=binding-1`);
});

test('the limit is sent only when the browser asked for one', async () => {
  const seen: unknown[] = [];
  const { bff, search } = setup({ 'POST /search': [async (request) => (seen.push(await request.json()), tasselliSuccessResponse(found()))] });
  const who = await browser(bff);
  await search.search(send(who, '/search', { query: 'ab' }) as never);
  assert.deepEqual(seen, [{ query: 'ab' }]);
});

test('results the backend adds to, or breaks the rules of, are dropped from the answer', async () => {
  const extra = found({
    results: [
      hit({ sessionId: 'x', extra: 1 }),
      hit({ id: '1', link: 'https://evil.example/x' }),
      hit({ id: '2', link: '//evil.example/x' }),
      hit({ id: '3', link: '/\\evil.example' }),
      hit({ id: '4', link: 'javascript:alert(1)' }),
      hit({ id: '5', link: '/a\u0001b' }),
      hit({ id: '6', title: 'x\u202ey' }),
      hit({ id: '15', title: 'x\u200fy' }),
      hit({ id: '16', subtitle: 'x\u061cy' }),
      hit({ id: '7', title: '' }),
      hit({ id: '8', subtitle: 'a'.repeat(201) }),
      hit({ id: '9', score: 11 }),
      hit({ id: '10', score: -0.1 }),
      hit({ id: '11', score: '1' }),
      hit({ id: '12', type: 'Invoice' }),
      hit({ id: 'a b' }),
      hit({ id: '13', group: 'Invoices' }),
      hit({ id: '14', subtitle: undefined, score: 3.5 }),
    ],
    revision: 3,
  });
  const { bff, search } = setup({ 'POST /search': [tasselliSuccessResponse(extra)] });
  const who = await browser(bff);
  const body = (await answer(await search.search(send(who, '/search', { query: 'inv' }) as never))).body;
  assert.deepEqual(body, { results: [hit(), hit({ id: '14', subtitle: null, score: 3.5 })], incomplete: ['products'], truncated: false });
});

test('a title with a zero-width joiner or non-joiner or a soft hyphen is kept, as the host accepts it', async () => {
  const title = 'Mi\u200cnu \u{1f469}\u200d\u{1f4bb} co\u00adop';
  const { bff, search } = setup({ 'POST /search': [tasselliSuccessResponse(found({ results: [hit({ title, subtitle: title })] }))] });
  const who = await browser(bff);
  const body = (await answer(await search.search(send(who, '/search', { query: 'inv' }) as never))).body;
  assert.deepEqual(body, { results: [hit({ title, subtitle: title })], incomplete: ['products'], truncated: false });
});

test('malformed queries, limits and bodies are refused with 400 before the backend', async () => {
  const { bff, search, fake } = setup();
  const who = await browser(bff);
  const cases: Array<[string, unknown, number, string]> = [
    ['no body', undefined, 400, 'Bff.InvalidInput'],
    ['malformed JSON', '{', 400, 'Bff.InvalidInput'],
    ['an array', [], 400, 'Bff.InvalidInput'],
    ['no query', {}, 400, 'Bff.InvalidInput'],
    ['a numeric query', { query: 12 }, 400, 'Bff.InvalidInput'],
    ['a blank query', { query: '   ' }, 400, 'Bff.InvalidInput'],
    ['one character', { query: 'a' }, 400, 'Bff.InvalidInput'],
    ['one character with blanks around', { query: '  a  ' }, 400, 'Bff.InvalidInput'],
    ['201 characters', { query: 'a'.repeat(201) }, 400, 'Bff.InvalidInput'],
    ['a control character', { query: 'ab\u0001' }, 400, 'Bff.InvalidInput'],
    ['a null character', { query: 'a\u0000b' }, 400, 'Bff.InvalidInput'],
    ['a lone surrogate', '{"query":"ab\\ud800"}', 400, 'Bff.InvalidInput'],
    ['an extra member', { query: 'ab', scope: 'other' }, 400, 'Bff.InvalidInput'],
    ['a zero limit', { query: 'ab', limit: 0 }, 400, 'Bff.InvalidInput'],
    ['51 results', { query: 'ab', limit: 51 }, 400, 'Bff.InvalidInput'],
    ['a fractional limit', { query: 'ab', limit: 1.5 }, 400, 'Bff.InvalidInput'],
    ['a string limit', { query: 'ab', limit: '5' }, 400, 'Bff.InvalidInput'],
    ['a null limit', { query: 'ab', limit: null }, 400, 'Bff.InvalidInput'],
    ['a form', 'query=ab', 415, 'Bff.JsonRequired'],
    ['over the body cap', JSON.stringify({ query: 'ab', pad: 'x'.repeat(1500) }), 413, 'Bff.InputTooLarge'],
  ];
  for (const [name, body, status, code] of cases) {
    const form = name === 'a form';
    const seen = await answer(await search.search(send(who, '/search', body, form ? { headers: { 'content-type': 'application/x-www-form-urlencoded' } } : {}) as never));
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('the query bounds follow the options, and a query of 200 characters passes', async () => {
  const seen: unknown[] = [];
  const answerWith = async (request: Request) => (seen.push(await request.json()), tasselliSuccessResponse(found()));
  const { bff, search, fake } = setup({ 'POST /search': [answerWith, answerWith] }, { minimumQueryLength: 3, maximumQueryLength: 16, maximumResults: 5 });
  const who = await browser(bff);
  assert.strictEqual((await search.search(send(who, '/search', { query: 'ab' }) as never)).status, 400);
  assert.strictEqual((await search.search(send(who, '/search', { query: 'a'.repeat(17) }) as never)).status, 400);
  assert.strictEqual((await search.search(send(who, '/search', { query: 'abc', limit: 6 }) as never)).status, 400);
  assert.strictEqual((await search.search(send(who, '/search', { query: 'a'.repeat(16), limit: 5 }) as never)).status, 200);
  assert.strictEqual(fake.calls.length, 1);
  const wide = setup({ 'POST /search': [answerWith] });
  assert.strictEqual((await wide.search.search(send(await browser(wide.bff), '/search', { query: 'a'.repeat(200) }) as never)).status, 200);
});

test('a backend answer outside the shapes answers 502 with nothing of the body', async () => {
  const bad: unknown[] = [
    found({ results: 'none' }),
    found({ results: Array.from({ length: 201 }, () => hit()) }),
    found({ incomplete: 'products' }),
    found({ incomplete: [1] }),
    found({ incomplete: ['Products'] }),
    found({ incomplete: Array.from({ length: 33 }, () => 'a') }),
    found({ truncated: 0 }),
    null,
    [],
  ];
  const { bff, search } = setup({ 'POST /search': bad.map((value) => tasselliSuccessResponse(value)) });
  const who = await browser(bff);
  for (const value of bad) {
    const seen = await answer(await search.search(send(who, '/search', { query: 'ab' }) as never));
    assert.deepEqual([seen.status, seen.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(value)?.slice(0, 80));
  }
  const plain = setup({ 'POST /search': [new Response(JSON.stringify(found()), { headers: { 'content-type': 'application/json' } })] });
  assert.strictEqual((await answer(await plain.search.search(send(await browser(plain.bff), '/search', { query: 'ab' }) as never))).status, 502, 'a body without the result envelope');
});

test('a browser without a session gets 401 before any backend call; the host codes pass with their status', async () => {
  const { bff, search, fake } = setup({
    'POST /search': [
      tasselliErrorResponse('Search.InvalidInput', { status: 400 }),
      tasselliErrorResponse('Search.Forbidden', { status: 403 }),
      tasselliErrorResponse('Search.Unavailable', { status: 503 }),
      new Response('slow down', { status: 429 }),
    ],
  });
  const anonymous = await browser(bff, (context) => void (context.cookies = {}));
  assert.strictEqual((await answer(await search.search(send(anonymous, '/search', { query: 'ab' }) as never))).body.code, 'Bff.SignInRequired');
  assert.strictEqual(fake.calls.length, 0);
  const who = await browser(bff);
  const codes = [];
  for (let index = 0; index < 4; index++) {
    const seen = await answer(await search.search(send(who, '/search', { query: 'ab' }) as never));
    codes.push([seen.status, seen.body.code, seen.body.source]);
  }
  assert.deepEqual(codes, [
    [400, 'Search.InvalidInput', 'backend'],
    [403, 'Search.Forbidden', 'backend'],
    [503, 'Search.Unavailable', 'backend'],
    [429, 'Backend.RateLimited', 'backend'],
  ]);
});

test('writes need the Origin and the CSRF token', async () => {
  const { bff, search, fake } = setup();
  const who = await browser(bff);
  const code = async (response: Response) => (await answer(response)).body.code;
  assert.strictEqual(await code(await search.search(send({ ...who, csrf: 'x'.repeat(43) }, '/x', { query: 'ab' }) as never)), 'Bff.CsrfRejected');
  assert.strictEqual(await code(await search.search(send(who, '/x', { query: 'ab' }, { headers: { origin: 'https://evil.example' } }) as never)), 'Bff.CsrfRejected');
  assert.strictEqual(await code(await search.events(send(who, '/x', { events: [{ kind: 'page', id: 'orders.list' }] }, { headers: { 'sec-fetch-site': 'cross-site' } }) as never)), 'Bff.CsrfRejected');
  assert.strictEqual(await code(await search.settings(send({ ...who, csrf: 'x'.repeat(43) }, '/x', { enabled: false }) as never)), 'Bff.CsrfRejected');
  assert.strictEqual(fake.calls.length, 0);
});

test('a browser abort ends a search at once instead of at the call timeout', async () => {
  const { bff, search } = setup({ 'POST /search': [() => new Promise<Response>(() => undefined)] });
  const who = await browser(bff);
  const browserAbort = new AbortController();
  const started = Date.now();
  const pending = search.search(send(who, '/search', { query: 'ab' }, { signal: browserAbort.signal }) as never);
  setTimeout(() => browserAbort.abort(), 20);
  const seen = await answer(await pending);
  assert.deepEqual([seen.status, seen.body.code], [503, 'Bff.BackendUnavailable']);
  assert.isBelow(Date.now() - started, 1500, 'well under the 3 second call timeout');
});

test('the events route sends the rebuilt batch and answers 204', async () => {
  const seen: unknown[] = [];
  const { bff, search } = setup({ 'POST /usage/events': [async (request) => (seen.push(await request.json()), new Response(null, { status: 204 }))] });
  const who = await browser(bff);
  const response = await search.events(send(who, '/usage/events', { events: [{ id: 'orders.list', kind: 'page' }, { kind: 'record', id: 'order:8812' }] }) as never);
  assert.deepEqual([response.status, response.headers.get('cache-control')], [204, 'private, no-store']);
  assert.deepEqual(seen, [{ events: [{ kind: 'page', id: 'orders.list' }, { kind: 'record', id: 'order:8812' }] }]);
});

test('malformed events, forgets and settings are refused with 400 before the backend', async () => {
  const { bff, search, fake } = setup();
  const who = await browser(bff);
  const ok = { kind: 'page', id: 'orders.list' };
  const cases: Array<[string, Response | Promise<Response>, number, string]> = [
    ['no events', search.events(send(who, '/x', {}) as never), 400, 'Bff.InvalidInput'],
    ['an empty batch', search.events(send(who, '/x', { events: [] }) as never), 400, 'Bff.InvalidInput'],
    ['33 events', search.events(send(who, '/x', { events: Array.from({ length: 33 }, (_, index) => ({ kind: 'page', id: `p${index}` })) }) as never), 400, 'Bff.InvalidInput'],
    ['events that are not an array', search.events(send(who, '/x', { events: ok }) as never), 400, 'Bff.InvalidInput'],
    ['an unknown kind', search.events(send(who, '/x', { events: [{ kind: 'Page', id: 'a' }] }) as never), 400, 'Bff.InvalidInput'],
    ['a numeric kind', search.events(send(who, '/x', { events: [{ kind: 0, id: 'a' }] }) as never), 400, 'Bff.InvalidInput'],
    ['an id with a space', search.events(send(who, '/x', { events: [{ kind: 'page', id: 'a b' }] }) as never), 400, 'Bff.InvalidInput'],
    ['an id of 201 characters', search.events(send(who, '/x', { events: [{ kind: 'page', id: 'a'.repeat(201) }] }) as never), 400, 'Bff.InvalidInput'],
    ['an empty id', search.events(send(who, '/x', { events: [{ kind: 'page', id: '' }] }) as never), 400, 'Bff.InvalidInput'],
    ['an event with a title', search.events(send(who, '/x', { events: [{ ...ok, title: 'x' }] }) as never), 400, 'Bff.InvalidInput'],
    ['an extra member', search.events(send(who, '/x', { events: [ok], at: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['over 8 KiB', search.events(send(who, '/x', JSON.stringify({ events: [ok], pad: 'x'.repeat(9000) })) as never), 413, 'Bff.InputTooLarge'],
    ['a forget with nothing', search.forget(send(who, '/x', {}) as never), 400, 'Bff.InvalidInput'],
    ['a forget with all false', search.forget(send(who, '/x', { all: false }) as never), 400, 'Bff.InvalidInput'],
    ['a forget with all and items', search.forget(send(who, '/x', { all: true, items: [ok] }) as never), 400, 'Bff.InvalidInput'],
    ['a forget with an empty list', search.forget(send(who, '/x', { items: [] }) as never), 400, 'Bff.InvalidInput'],
    ['settings without enabled', search.settings(send(who, '/x', {}) as never), 400, 'Bff.InvalidInput'],
    ['settings with a string', search.settings(send(who, '/x', { enabled: 'false' }) as never), 400, 'Bff.InvalidInput'],
    ['settings with an extra member', search.settings(send(who, '/x', { enabled: true, other: 1 }) as never), 400, 'Bff.InvalidInput'],
    ['settings over 256 bytes', search.settings(send(who, '/x', JSON.stringify({ enabled: true, pad: 'x'.repeat(300) })) as never), 413, 'Bff.InputTooLarge'],
  ];
  for (const [name, pending, status, code] of cases) {
    const seen = await answer(await pending);
    assert.deepEqual([seen.status, seen.body.code], [status, code], name);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('frequent and recent rebuild their query in one order and answer the checked list', async () => {
  const extra = list({ items: [item({ sessionId: 'x' }), item({ id: 'b', link: 'https://evil.example' }), item({ id: 'c', kind: 'other' }), item({ id: 'd', title: '' }), item({ id: 'e space' })], tenant: 't' });
  const { bff, search } = setup({
    'GET /usage/frequent': [tasselliSuccessResponse(extra)],
    'GET /usage/frequent?kind=record&limit=5': [tasselliSuccessResponse(list({ optedOut: true, items: [] }))],
    'GET /usage/recent?limit=3': [tasselliSuccessResponse(list({ incomplete: true, items: [] }))],
    'GET /usage/recent?kind=page': [tasselliSuccessResponse(list())],
  });
  const who = await browser(bff);
  assert.deepEqual((await answer(await search.frequent(get(who, '/usage/frequent') as never))).body, list());
  assert.deepEqual((await answer(await search.frequent(get(who, '/usage/frequent?limit=5&kind=record') as never))).body, list({ optedOut: true, items: [] }));
  assert.deepEqual((await answer(await search.recent(get(who, '/usage/recent?limit=3') as never))).body, list({ incomplete: true, items: [] }));
  const recent = await search.recent(get(who, '/usage/recent?kind=page') as never);
  assert.deepEqual([recent.status, recent.headers.get('cache-control')], [200, 'private, no-store']);
});

test('reads refuse an unknown kind, a repeated or unknown parameter and a limit outside 1 to 20 before the backend', async () => {
  const { bff, search, fake } = setup();
  const who = await browser(bff);
  for (const query of ['?kind=Page', '?kind=x', '?kind=page&kind=record', '?limit=0', '?limit=21', '?limit=1.5', '?limit=a', '?limit=1&limit=2', '?after=1', '?kind=', '?limit=']) {
    const seen = await answer(await search.frequent(get(who, `/usage/frequent${query}`) as never));
    assert.deepEqual([seen.status, seen.body.code], [400, 'Bff.InvalidInput'], query);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('forget sends a checked item list or all, and settings read and write the person setting', async () => {
  const seen: unknown[] = [];
  const record = async (request: Request) => (seen.push(await request.json()), new Response(null, { status: 204 }));
  const { bff, search } = setup({
    'POST /usage/forget': [record, record],
    'GET /usage/settings': [tasselliSuccessResponse({ enabled: false, other: 1 })],
    'POST /usage/settings': [record],
  });
  const who = await browser(bff);
  assert.strictEqual((await search.forget(send(who, '/usage/forget', { items: [{ kind: 'record', id: 'order:8812' }] }) as never)).status, 204);
  assert.strictEqual((await search.forget(send(who, '/usage/forget', { all: true }) as never)).status, 204);
  assert.deepEqual((await answer(await search.settings(get(who, '/usage/settings') as never))).body, { enabled: false });
  assert.strictEqual((await search.settings(send(who, '/usage/settings', { enabled: true }) as never)).status, 204);
  assert.deepEqual(seen, [{ items: [{ kind: 'record', id: 'order:8812' }] }, { all: true }, { enabled: true }]);
});

test('an impersonation session gets the host 409 on the settings and the usage codes pass', async () => {
  const { bff, search } = setup({
    'GET /usage/settings': [tasselliErrorResponse('Impersonation.ActorRefused', { status: 409 })],
    'POST /usage/events': [tasselliErrorResponse('Usage.InvalidInput', { status: 400 }), tasselliErrorResponse('Usage.Forbidden', { status: 403 })],
    'GET /usage/frequent': [tasselliErrorResponse('Usage.Unavailable', { status: 503 })],
    'POST /usage/forget': [tasselliSuccessResponse(null)],
  });
  const who = await browser(bff);
  const batch = { events: [{ kind: 'page', id: 'orders.list' }] };
  const codes = [];
  for (const pending of [search.settings(get(who, '/x') as never), search.events(send(who, '/x', batch) as never), search.events(send(who, '/x', batch) as never), search.frequent(get(who, '/x') as never)]) {
    const seen = await answer(await pending);
    codes.push([seen.status, seen.body.code]);
  }
  assert.deepEqual(codes, [[409, 'Impersonation.ActorRefused'], [400, 'Usage.InvalidInput'], [403, 'Usage.Forbidden'], [503, 'Usage.Unavailable']]);
});

test('a malformed usage answer answers 502', async () => {
  const bad: unknown[] = [list({ items: 'none' }), list({ optedOut: 'no' }), list({ incomplete: 1 }), list({ items: Array.from({ length: 51 }, () => item()) }), null];
  const { bff, search } = setup({ 'GET /usage/frequent': bad.map((value) => tasselliSuccessResponse(value)), 'GET /usage/settings': [tasselliSuccessResponse({ enabled: 'yes' })] });
  const who = await browser(bff);
  for (const value of bad) assert.strictEqual((await search.frequent(get(who, '/x') as never)).status, 502, JSON.stringify(value)?.slice(0, 60));
  assert.strictEqual((await search.settings(get(who, '/x') as never)).status, 502);
});

test('a HEAD on a read runs as its GET; a GET on a write route and a POST on a read route are refused', async () => {
  const { bff, search, fake } = setup({ 'GET /usage/frequent': [tasselliSuccessResponse(list())] });
  const who = await browser(bff);
  const head = requestEvent({ url: 'https://app.example/api/usage/frequent', method: 'HEAD', cookies: { '__Host-app-context': who.id } });
  assert.strictEqual((await search.frequent(head as never)).status, 200);
  assert.strictEqual((await search.search(get(who, '/search') as never)).status, 404);
  assert.strictEqual((await search.events(get(who, '/x') as never)).status, 404);
  assert.strictEqual((await search.forget(get(who, '/x') as never)).status, 404);
  assert.strictEqual((await search.frequent(send(who, '/x', {}) as never)).status, 404);
  assert.strictEqual((await search.recent(send(who, '/x', {}) as never)).status, 404);
  assert.strictEqual((await search.search(head as never)).status, 404);
  assert.strictEqual(fake.calls.length, 1);
});

// Leaves the access credential of the stored session `leftMs`, as the minutes that pass do.
const age = (bff: Bff<Product>, who: { id: string }, leftMs: number) =>
  bff.layer.withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': who.id } }), async (context) => {
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs;
  });
const refreshRoute = 'POST /auth/session/browser/refresh';
const outside = () => tasselliErrorResponse('Authentication.AccessDenied', { status: 403 });
const calledPaths = (calls: Request[]) => calls.map((request) => new URL(request.url).pathname);

test('once the access policy refused the place, a usage batch and the setting never renew the session; a search still does', async () => {
  const { bff, search, fake } = setup({
    'POST /usage/events': [outside()],
    'POST /search': [tasselliSuccessResponse(found())],
    [refreshRoute]: [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
  });
  const who = await browser(bff);
  const batch = { events: [{ kind: 'page', id: 'orders.list' }] };
  assert.strictEqual((await search.events(send(who, '/usage/events', batch) as never)).status, 403);
  await age(bff, who, -1_000);
  for (const response of [await search.events(send(who, '/usage/events', batch) as never), await search.settings(get(who, '/usage/settings') as never)]) {
    const seen = await answer(response);
    assert.deepEqual([seen.status, seen.body.code], [403, 'Authentication.AccessDenied']);
  }
  assert.strictEqual(fake.calls.length, 1);
  assert.strictEqual((await search.search(send(who, '/search', { query: 'invoice' }) as never)).status, 200, 'the person searches');
  assert.deepEqual(calledPaths(fake.calls), ['/usage/events', '/auth/session/browser/refresh', '/search']);
});

test('usage false leaves the usage handlers answering 404 and needs no usage routes', async () => {
  const fake = fakeSend([]);
  const bff = createBff<Product>({ config, store: memoryContextStore(), send: fake.send, routes: searchRoutes(), product: { initial: () => ({}), validate: (value) => value as Product } });
  assert.throws(() => createSearch(bff), TypeError, /usageRoutes/);
  const search = createSearch(bff, { usage: false });
  const who = await browser(bff);
  assert.strictEqual((await search.frequent(get(who, '/x') as never)).status, 404);
  assert.strictEqual((await search.events(send(who, '/x', { events: [{ kind: 'page', id: 'a' }] }) as never)).status, 404);
  assert.strictEqual((await search.settings(get(who, '/x') as never)).status, 404);
  assert.strictEqual(fake.calls.length, 0);
});

test('the routes carry the abort, the timeouts and a strict query', () => {
  const [query] = searchRoutes();
  assert.deepEqual([query!.method, query!.timeoutMs, query!.abortWithRequest], ['POST', 3000, true]);
  assert.strictEqual(searchRoutes('/s', { timeoutMs: 7000 })[0]!.timeoutMs, 7000);
  assert.throws(() => searchRoutes('/s', { timeoutMs: 0 }), TypeError);
  const routes = usageRoutes();
  const events = routes.find((route) => route.path.test('/usage/events'))!;
  assert.deepEqual([events.method, events.timeoutMs], ['POST', 5000]);
  assert.ok(routes.filter((route) => route !== events).every((route) => route.timeoutMs === undefined && route.abortWithRequest === undefined));
  const takes = (method: string, path: string, q = '') => routes.some((route) => route.method === method && route.path.test(path) && (q === '' || route.query?.test(q) === true));
  assert.ok(takes('GET', '/usage/frequent'));
  assert.ok(takes('GET', '/usage/recent', '?kind=action&limit=20'));
  assert.ok(takes('GET', '/usage/frequent', '?limit=5'));
  assert.ok(takes('GET', '/usage/settings'));
  assert.ok(takes('POST', '/usage/settings'));
  for (const q of ['?limit=5&kind=page', '?kind=x', '?kind=page&limit=', '?limit=123', '?x=1', '?kind=page&limit=1&x=2']) assert.ok(!takes('GET', '/usage/frequent', q), q);
  assert.ok(!takes('GET', '/usage/events'));
  assert.ok(!takes('POST', '/usage/frequent'));
  assert.ok(!takes('GET', '/usage/other'));
  assert.ok(!takes('DELETE', '/usage/settings'));
  assert.throws(() => usageRoutes('/u/'), TypeError);
  assert.throws(() => searchRoutes('/a/../b'), TypeError);
});

test('createSearch checks its options and that the BFF accepts its upstream routes', () => {
  const store = memoryContextStore();
  const plain = createBff({ config, store });
  assert.throws(() => createSearch(plain), TypeError, /searchRoutes\("\/search"\)/);
  const bff = createBff({ config, store, routes: [...searchRoutes('/find'), ...usageRoutes('/memory')] });
  assert.throws(() => createSearch(bff), TypeError, /searchRoutes/);
  assert.doesNotThrow(() => createSearch(bff, { upstream: '/find', usageUpstream: '/memory' }));
  assert.throws(() => createSearch(bff, { upstream: '/find' }), TypeError, /usageRoutes/);
  assert.throws(() => createSearch({} as never), TypeError);
  assert.throws(() => createSearch(bff, null as never), TypeError);
  assert.throws(() => createSearch(bff, { upstream: '/find/', usageUpstream: '/memory' }), TypeError);
  for (const bad of [{ minimumQueryLength: 0 }, { minimumQueryLength: 11 }, { maximumQueryLength: 15 }, { maximumQueryLength: 501 }, { maximumResults: 0 }, { maximumResults: 201 }, { maximumReadLimit: 51 }, { maximumReadLimit: 1.5 }, { usage: 'no' as never }]) {
    assert.throws(() => createSearch(bff, { upstream: '/find', usageUpstream: '/memory', ...bad }), TypeError);
  }
  const loose = createBff({ config, store, routes: [{ method: 'POST', path: /^\/search$/ }, ...usageRoutes()] });
  assert.throws(() => createSearch(loose), TypeError, /abortWithRequest/);
  const slow = createBff({ config, store, routes: [...searchRoutes(), ...usageRoutes().map((route) => ({ ...route, timeoutMs: undefined }))] });
  assert.throws(() => createSearch(slow), TypeError, /timeoutMs of 5000/);
});
