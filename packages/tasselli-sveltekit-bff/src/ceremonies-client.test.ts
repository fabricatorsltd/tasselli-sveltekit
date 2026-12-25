import { createClient } from '@tasselli/sveltekit-presentation/client';
import type { RequestHandler } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies, field } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliGrantCookies,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  memoryContextStore,
  requestEvent,
} from './testing.ts';

// The presentation client against the BFF ceremonies, through an in-memory browser with its cookie jar.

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

function harness(backend: (path: string, request: Request) => Promise<Response | undefined>) {
  const fake = fakeSend(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/auth/session/browser/context') {
      return tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [tasselliCookie('__Host-tasselli-client', 'binding-1')] });
    }
    if (path === '/auth/identity/state') return tasselliSuccessResponse(tasselliAuthenticationState());
    const answer = await backend(path, request);
    if (!answer) throw new Error(`unexpected ${path}`);
    return answer;
  });
  const table = ceremonyTable({
    enable: ['/login/password'],
    entries: {
      '/orders/create': { kind: 'write', access: 'anonymous', method: 'POST', path: '/orders', fields: { item: field.text(64) }, answer: 'value' },
      '/orders/add': { kind: 'write', access: 'anonymous', method: 'POST', path: '/orders/add', fields: { item: field.text(64) }, answer: 'value', retry: 'idempotent' },
    },
  });
  const layer = createContextLayer({ config, store: memoryContextStore() });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: table.routes } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table });
  const routes: Record<string, RequestHandler> = {
    '/api/state': ceremonies.getState,
    '/api/login/password': ceremonies.operation('/login/password'),
    '/api/orders/create': ceremonies.operation('/orders/create'),
    '/api/orders/add': ceremonies.operation('/orders/add'),
  };
  const jar = new Map<string, string>();
  const browserIds: (string | null)[] = [];
  const browserFetch = (async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const headers = { ...(init.headers as Record<string, string>), ...(method === 'GET' ? {} : { origin: 'https://app.example' }) };
    if (method !== 'GET') browserIds.push(new Headers(headers).get('x-app-request-id'));
    const event = requestEvent({ url: `https://app.example${input}`, method, headers, body: init.body as string | undefined, cookies: Object.fromEntries(jar) });
    const response = await routes[input]!(event);
    for (const write of event.cookieWrites) {
      if (write.value === undefined) jar.delete(write.name);
      else jar.set(write.name, write.value);
    }
    return response;
  }) as unknown as typeof fetch;
  return { client: createClient({ fetch: browserFetch }), browserIds };
}

const failure = (promise: Promise<unknown>) => promise.then(() => assert.fail('expected a rejection'), (error: { code: string; status: number }) => [error.code, error.status]);

test('a password login that met a backend 5xx succeeds on retry with the outcome Tasselli replays', async () => {
  const sentIds: string[] = [];
  const { client, browserIds } = harness(async (path, request) => {
    if (path !== '/auth/identity/login/browser/password') return undefined;
    sentIds.push(((await request.json()) as { requestId: string }).requestId);
    if (sentIds.length === 1) return new Response(null, { status: 502 });
    // The first send reached the backend but its answer failed; Tasselli answers the same step id with the grant.
    const headers = new Headers();
    for (const line of tasselliGrantCookies({ client: 'binding-2' })) headers.append('set-cookie', line);
    return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers });
  });
  const body = { login: 'ada@example.com', password: 'correct horse' };
  assert.deepEqual(await failure(client.operation('/login/password', body)), ['Backend.RequestFailed', 502]);
  const answer = await client.operation<{ status: string }>('/login/password', body);
  assert.strictEqual(answer.value?.status, 'signedIn');
  assert.strictEqual(answer.state?.status, 'authenticated');
  assert.strictEqual(browserIds[1], browserIds[0], 'the client retried the same call');
  assert.deepEqual([sentIds.length, sentIds[1]], [2, sentIds[0]], 'the backend saw the same step id, so it replayed instead of signing in twice');
});

test('a product write that met a 5xx is never sent again by a retry: one OutcomeUnknown, then a new call', async () => {
  let sends = 0;
  const { client, browserIds } = harness(async (path) => {
    if (path !== '/orders') return undefined;
    sends++;
    return sends === 1 ? new Response(null, { status: 503 }) : tasselliSuccessResponse({ id: 'o-2' });
  });
  assert.deepEqual(await failure(client.operation('/orders/create', { item: 'book' })), ['Backend.RequestFailed', 503]);
  assert.deepEqual(await failure(client.operation('/orders/create', { item: 'book' })), ['Bff.OutcomeUnknown', 409]);
  assert.strictEqual(sends, 1, 'the retry did not run the write again');
  assert.strictEqual(browserIds[1], browserIds[0]);
  assert.deepEqual((await client.operation('/orders/create', { item: 'book' })).value, { id: 'o-2' });
  assert.notStrictEqual(browserIds[2], browserIds[0], 'after OutcomeUnknown the next click is a new call');
  assert.strictEqual(sends, 2);
});

test('an idempotent write, a browser\'s first call, that met a 5xx and then a 429 keeps one key until it has an answer', async () => {
  const keys: (string | null)[] = [];
  const { client, browserIds } = harness(async (path, request) => {
    if (path !== '/orders/add') return undefined;
    keys.push(request.headers.get('idempotency-key'));
    return [new Response(null, { status: 503 }), new Response(null, { status: 429 })][keys.length - 1] ?? tasselliSuccessResponse({ id: 'o-1' });
  });
  const add = () => client.operation('/orders/add', { item: 'book' });
  assert.deepEqual(await failure(add()), ['Backend.RequestFailed', 503]);
  assert.deepEqual(await failure(add()), ['Backend.RateLimited', 429]);
  assert.deepEqual((await add()).value, { id: 'o-1' });
  assert.deepEqual([keys.length, new Set(keys).size, new Set(browserIds).size], [3, 1, 1], 'the backend can tell the repeats from a second order');
  await add();
  assert.strictEqual(new Set(keys).size, 2, 'after the answer the next click is a new order');
});
