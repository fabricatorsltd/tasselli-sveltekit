import { assert, test } from 'vitest';
import { ceremonyTable, oidcBegin } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createBff } from './index.ts';
import { createNotifications, notificationRoutes } from './notifications.ts';
import { createPresence, presenceRoutes } from './presence.ts';
import { apple, google } from './providers.ts';
import { createSearch, searchRoutes, usageRoutes } from './search.ts';
import { fakeSend, memoryContextStore, tasselliAuthenticationState, tasselliGrantCookies, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse, tasselliErrorResponse } from './testing.ts';
import { bffRoutes, createWebHandler, notificationWebRoutes, presenceWebRoutes, searchWebRoutes, webhookWebRoutes, workflowWebRoutes } from './web.ts';
import { createWebhooks, webhookRoutes } from './webhooks.ts';
import { createWorkflows, workflowRoutes } from './workflows.ts';

// The lists of the package's own handlers, and a browser that signs in through them.

const origin = 'https://app.example';
const config = defineBffConfig(
  () => ({ publicOrigin: origin, backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true', providers: 'apple,google' }),
  { sealedContext: true, knownProviders: ['apple', 'google'] },
);
const flows = ceremonyTable({
  entries: {
    '/oidc/apple/begin': oidcBegin({ provider: 'apple', path: '/auth/oidc/apple/begin' }),
    '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/product/external/google/begin', callbackPath: '/auth/external/callback' }),
  },
});
const callbacks = { callbacks: { apple: '/auth/oidc/callback/apple' }, sharedCallback: '/auth/external/callback', ownCallback: true };

function setup() {
  let signedIn = false;
  const fake = fakeSend(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext(), { cookies: tasselliGrantCookies().slice(2) });
    if (pathname === '/auth/identity/login/browser/password') {
      signedIn = true;
      return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers: tasselliGrantCookies().map((line) => ['set-cookie', line] as [string, string]) });
    }
    if (pathname === '/auth/identity/state') return signedIn ? tasselliSuccessResponse(tasselliAuthenticationState()) : tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
    if (pathname === '/auth/oidc/apple/begin') return new Response(null, { status: 302, headers: { location: 'https://appleid.apple.com/auth/authorize?state=s1' } });
    if (pathname === '/auth/oidc/callback/apple') return new Response(null, { status: 302, headers: { location: (await request.text()) === 'code=c1&state=s1' ? '/login/oidc' : 'https://evil.example/' } });
    return new Response(null, { status: 404 });
  });
  const bff = createBff({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: [...notificationRoutes(), ...presenceRoutes(), ...searchRoutes(), ...usageRoutes(), ...webhookRoutes(), ...workflowRoutes()],
    providers: [apple(), google()],
    ceremonies: flows,
    oidc: { returnPath: '/login/oidc' },
  });
  return { bff, fake };
}

const paths = (routes: readonly { method: string; path: string }[]) => routes.map(({ method, path }) => `${method} ${path}`);

test('bffRoutes lists every operation of the table with its methods, the state, the cancel, the navigation and the callbacks', () => {
  const { bff } = setup();
  const routes = bffRoutes(bff, callbacks);
  const listed = paths(routes);
  assert.equal(new Set(listed).size, listed.length);
  for (const key of Object.keys(flows.entries)) assert.isTrue(listed.some((line) => line.endsWith(` /api${key}`)), key);
  assert.includeMembers(listed, ['GET /api/state', 'POST /api/cancel', 'POST /api/login/password', 'GET /api/sessions', 'GET /api/oidc/navigate', 'GET /auth/oidc/callback/apple', 'POST /auth/oidc/callback/apple', 'GET /auth/external/callback', 'POST /auth/external/return/{address}']);
  assert.deepEqual(
    routes.filter(({ formOrigins }) => formOrigins).map(({ method, path, formOrigins }) => [method, path, formOrigins]),
    [
      ['POST', '/auth/oidc/callback/apple', ['https://appleid.apple.com']],
      ['POST', '/auth/external/callback', ['https://accounts.google.com']],
      ['POST', '/auth/external/return/{address}', ['https://accounts.google.com']],
    ],
    'each callback takes a form of its own providers only',
  );
  assert.include(paths(bffRoutes(bff, { ...callbacks, apiBase: '/bff', ownCallback: { basePath: '/shop' } })), 'GET /shop/auth/external/return/{address}');
  assert.throws(() => bffRoutes(bff, { ...callbacks, callbacks: {} }), /apple has no path/);
  assert.throws(() => bffRoutes(bff, { ...callbacks, sharedCallback: undefined }), /needs sharedCallback/);
  assert.throws(() => bffRoutes(bff, { ...callbacks, callbacks: { ...callbacks.callbacks, other: '/x' } }), /other/);
  assert.throws(() => bffRoutes({ ...bff }, callbacks), /createBff returned/);
  const plain = createBff({ config, store: memoryContextStore() });
  assert.notInclude(paths(bffRoutes(plain)), 'GET /api/oidc/navigate');
});

const everyList = (bff: ReturnType<typeof setup>['bff']) => [
  ...bffRoutes(bff, callbacks),
  ...notificationWebRoutes(createNotifications(bff, { scope: () => 'user:1' })),
  ...presenceWebRoutes(createPresence(bff)),
  ...searchWebRoutes(createSearch(bff)),
  ...webhookWebRoutes(createWebhooks(bff, { scope: () => 'user:1' })),
  ...workflowWebRoutes(createWorkflows(bff, { scope: () => 'user:1' })),
];

test('the other lists name the paths the clients call', async () => {
  const { bff } = setup();
  const routes = everyList(bff);
  const listed = paths(routes);
  assert.includeMembers(listed, [
    'GET /api/notifications', 'POST /api/notifications/{id}/read', 'POST /api/notifications/{id}/remove', 'PUT /api/notifications/preferences/digest', 'PUT /api/notifications/preferences/{type}', 'GET /api/notifications/stream',
    'GET /api/presence/{type}/{id}', 'POST /api/presence/{type}/{id}/beat', 'POST /api/search', 'POST /api/usage/events', 'GET /api/usage/settings', 'POST /api/usage/settings',
    'PATCH /api/webhooks/subscriptions/{id}', 'POST /api/webhooks/subscriptions/{id}/recover-across-url-change', 'DELETE /api/webhooks/subscriptions/{id}/secrets/{secretId}',
    'GET /api/workflows/kinds', 'GET /api/workflows/{id}', 'DELETE /api/workflows/{id}/draft', 'GET /api/workflows/{id}/versions/{number}',
  ]);
  const handle = createWebHandler({ config, routes, clientAddress: () => '203.0.113.10' });
  for (const { method, path } of routes) {
    const response = await handle(new Request(origin + path.replace(/\{\w+\}/g, 'x'), { method, headers: { host: 'app.example', origin } }));
    assert.notInclude([500, 405], response!.status, `${method} ${path}: each handler takes the method it is listed with`);
    await response!.body?.cancel();
  }
});

test('a browser signs in through the handler, and a provider posts its form back', async () => {
  const { bff, fake } = setup();
  const handle = createWebHandler({ config, routes: bffRoutes(bff, callbacks), clientAddress: () => '203.0.113.10' });
  const jar = new Map<string, string>();
  const send = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string; only?: string } = {}) => {
    const cookie = [...jar].filter(([name]) => init.only === undefined || name === init.only).map(([name, value]) => `${name}=${value}`).join('; ');
    const response = (await handle(new Request(origin + path, { method: init.method ?? 'GET', headers: { host: 'app.example', ...(cookie ? { cookie } : {}), ...init.headers }, ...(init.body === undefined ? {} : { body: init.body }) })))!;
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0]!.split('=') as [string, string];
      assert.match(line, /Path=\/; HttpOnly; Secure; SameSite=/, name);
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return response;
  };
  const state = async () => (await (await send('/api/state')).json()) as { status: string; csrf: string; oidc?: { outcome: string } };
  let ids = 0;
  const write = async (path: string, body: object, csrf: string) =>
    send(path, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': `web-routes-${String(++ids).padStart(12, '0')}` }, body: JSON.stringify(body) });

  let { csrf } = await state();
  assert.equal((await write('/api/login/password', { login: 'ada@example.com', password: 'x' }, 'x'.repeat(43))).status, 403, 'the token of the BFF counts besides the origin');
  const begin = await write('/api/oidc/apple/begin', {}, csrf);
  assert.deepEqual(((await begin.json()) as { value: unknown }).value, { navigate: '/api/oidc/navigate' });
  assert.match((await send('/api/oidc/navigate')).headers.get('location')!, /^https:\/\/appleid\.apple\.com\//);
  const back = (from: string) => send('/auth/oidc/callback/apple', { method: 'POST', headers: { origin: from, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=c1&state=s1', only: '__Host-app-context-oidc' });
  const calls = fake.calls.length;
  assert.equal((await back('https://evil.example')).status, 403);
  assert.equal((await back('https://accounts.google.com')).status, 403, 'a provider of another callback');
  assert.equal(fake.calls.length, calls);
  const posted = await back('https://appleid.apple.com');
  assert.deepEqual([posted.status, posted.headers.get('location')], [303, '/login/oidc']);
  const returned = await state();
  assert.equal(returned.oidc?.outcome, 'completed');
  ({ csrf } = returned);

  const before = jar.get('__Host-app-context');
  const login = await write('/api/login/password', { login: 'ada@example.com', password: 'correct horse' }, csrf);
  assert.equal(login.status, 200, await login.clone().text());
  assert.notEqual(jar.get('__Host-app-context'), before, 'the sign-in moved the browser to another context');
  assert.equal((await state()).status, 'authenticated');
});

test('each path reaches its own route, in whatever order the lists are given', async () => {
  const own = ['/', '/about', '/{x}', '/api/orders', '/api/orders/{id}', '/api/orders/export', '/api/orders/{id}/lines', '/api/orders/export/{format}', '/api/{kind}/{id}/{part}/{number}'].map((path) => ({ method: 'GET' as const, path }));
  const routes = [...everyList(setup().bff), ...own].map(({ method, path }) => ({ method, path, handler: () => new Response(`${method} ${path}`) }));
  // The same shuffles at every run.
  let seed = 1;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  for (let round = 0; round < 60; round++) {
    for (let index = routes.length - 1; index > 0; index--) {
      const other = random(index + 1);
      [routes[index], routes[other]] = [routes[other]!, routes[index]!];
    }
    const handle = createWebHandler({ config, routes, clientAddress: () => undefined });
    for (const { method, path } of routes) {
      const response = await handle(new Request(origin + path.replace(/\{\w+\}/g, 'x'), { method, headers: { host: 'app.example', origin } }));
      assert.equal(await response!.text(), `${method} ${path}`, `round ${round}`);
    }
  }
});
