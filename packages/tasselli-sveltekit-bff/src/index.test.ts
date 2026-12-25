import { assert, test } from 'vitest';
import { actionConfirmation, ceremonyTable, field, oidcBegin } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createBff } from './index.ts';
import { google } from './providers.ts';
import { fakeSend, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse, memoryContextStore, requestEvent } from './testing.ts';

const settings = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
  providers: ['google'],
  stateDirectory: '/var/lib/app',
  stateKey: 'q'.padEnd(43, '01234'),
  singleNode: 'true',
};
const config = defineBffConfig(() => settings, { sealedContext: true });

test('createBff composes the context, the session, step-up and the ceremonies from one object', async () => {
  const fake = fakeSend(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/orders') return tasselliSuccessResponse([]);
    if (path === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }));
    if (path === '/auth/identity/login/browser/email-link') return tasselliSuccessResponse({}, { status: 202 });
    throw new Error(`unexpected ${path}`);
  });
  const bff = createBff({
    config,
    store: memoryContextStore(),
    send: fake.send,
    routes: [{ method: 'GET', path: /^\/orders$/ }],
    providers: [google()],
    ceremonies: ceremonyTable({ enable: ['/login/email-link'], entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } }),
    oidc: { returnPath: '/login/oidc' },
    clientHeaders: { csrf: 'X-Shop-CSRF', requestId: 'X-Shop-Request' },
  });
  assert.deepEqual(bff.providers.ids, ['google']);
  assert.strictEqual(bff.transport, bff.session.transport);
  assert.strictEqual((await bff.transport.upstream(requestEvent(), '/orders')).status, 200, 'the product routes are registered');

  const event = requestEvent({ url: 'https://app.example/api/state' });
  const state = (await (await bff.getState(event)).json()) as { csrf: string; status: string };
  assert.strictEqual(state.status, 'anonymous');
  const token = state.csrf;
  const id = event.cookieWrites.find((item) => item.name === '__Host-app-context')?.value;
  const write = requestEvent({
    url: 'https://app.example/api/login/email-link',
    method: 'POST',
    cookies: { '__Host-app-context': id! },
    headers: { origin: 'https://app.example', 'content-type': 'application/json', 'X-Shop-CSRF': token, 'X-Shop-Request': 'r'.repeat(24) },
    body: JSON.stringify({ login: 'a@b.c' }),
  });
  const answer = await bff.operation('/login/email-link')(write);
  assert.strictEqual(answer.status, 200, await answer.clone().text());
  assert.deepEqual(fake.calls.map((request) => new URL(request.url).pathname), ['/orders', '/auth/session/browser/context', '/auth/identity/login/browser/email-link']);
  assert.throws(() => bff.operation('/login/password'), TypeError, undefined, 'only the enabled ceremonies exist');
  assert.isFunction(bff.oidcCallback('google'));
  assert.throws(() => bff.oidcOwnCallback(), TypeError, /fixed OIDC callback/);
});

test('createBff fails closed: programmer errors throw, missing store settings answer 503 at request time', async () => {
  assert.throws(() => createBff({ config: undefined as never, store: memoryContextStore() }), TypeError);
  assert.throws(() => createBff({ config, store: undefined as never }), TypeError);
  assert.throws(() => createBff({ config, store: memoryContextStore(), providers: { ids: ['google'] } as never }), /providerRegistry/);
  assert.throws(() => createBff({ config, store: memoryContextStore(), providers: null as never }), /providerRegistry/);
  assert.throws(() => createBff({ config, store: memoryContextStore(), ceremonies: ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/x' }) } }) }), TypeError);
  const withoutStore = defineBffConfig(() => settings);
  const bff = createBff({ config: withoutStore, store: memoryContextStore() });
  const answer = await bff.getState(requestEvent());
  assert.strictEqual(answer.status, 503);
  assert.strictEqual(((await answer.json()) as { code: string }).code, 'Bff.InvalidConfiguration');
});

test('createBff refuses an idempotent ceremony whose path a product route claims first without idempotent, and passes shapeState', async () => {
  const ceremonies = ceremonyTable({
    enable: [],
    entries: { '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/notes/{list}', fields: { list: field.text(10, { pattern: /^[a-z]+$/ }) }, retry: 'idempotent' } },
  });
  assert.throws(() => createBff({ config, store: memoryContextStore(), routes: [{ method: 'POST', path: /^\/notes\/[a-z]+$/ }], ceremonies }), /idempotent: true/);
  createBff({ config, store: memoryContextStore(), routes: [{ method: 'POST', path: /^\/notes\/[a-z]+$/, idempotent: true }], ceremonies });
  const bff = createBff({ config, store: memoryContextStore(), ceremonies, shapeState: ({ state }) => ({ body: { shaped: state?.status } }) });
  assert.deepEqual(await (await bff.getState(requestEvent())).json(), { shaped: 'anonymous' });
});

test('createBff refuses a ceremony with the page\'s own key whose path a product route claims first without idempotent', () => {
  const ceremonies = ceremonyTable({
    enable: [],
    entries: { '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/notes/{list}', fields: { list: field.text(10, { pattern: /^[a-z]+$/ }), key: field.idempotencyKey() } } },
  });
  assert.throws(() => createBff({ config, store: memoryContextStore(), routes: [{ method: 'POST', path: /^\/notes\/[a-z]+$/ }], ceremonies }), /idempotent: true/);
  createBff({ config, store: memoryContextStore(), routes: [{ method: 'POST', path: /^\/notes\/[a-z]+$/, idempotent: true }], ceremonies });
  createBff({ config, store: memoryContextStore(), ceremonies });
});

test('createBff refuses a ceremony with a precondition whose path a product route claims first without conditional', () => {
  const ceremonies = ceremonyTable({
    enable: [],
    entries: { '/notes/save': { kind: 'write', access: 'session', method: 'PUT', path: '/notes/{list}', fields: { list: field.text(10, { pattern: /^[a-z]+$/ }), etag: field.ifMatch() } } },
  });
  assert.throws(() => createBff({ config, store: memoryContextStore(), routes: [{ method: 'PUT', path: /^\/notes\/[a-z]+$/ }], ceremonies }), /conditional: true/);
  createBff({ config, store: memoryContextStore(), routes: [{ method: 'PUT', path: /^\/notes\/[a-z]+$/, conditional: true }], ceremonies });
  createBff({ config, store: memoryContextStore(), ceremonies });
});

test('createBff hands its bindings to the transport, so a backend binding needs no backend origin', async () => {
  const { backendOrigin: _origin, ...rest } = settings;
  const fake = fakeSend([tasselliSuccessResponse([])]);
  const bff = createBff({
    config: defineBffConfig(() => ({ ...rest, backendBinding: 'BACKEND' }), { sealedContext: true }),
    store: memoryContextStore(),
    bindings: () => ({ BACKEND: { fetch: fake.send(requestEvent()).fetch } }),
    routes: [{ method: 'GET', path: /^\/orders$/ }],
  });
  assert.strictEqual((await bff.transport.upstream(requestEvent(), '/orders')).status, 200);
  assert.strictEqual(fake.calls[0]!.url, 'https://backend.invalid/orders');
});

test('createBff passes contextCookie to the context layer: Lax by default, None when asked, anything else throws', async () => {
  const sameSiteOf = async (options: Partial<Parameters<typeof createBff>[0]>) => {
    const bff = createBff({ config, store: memoryContextStore(), ...options });
    const event = requestEvent({ url: 'https://app.example/api/state' });
    await bff.getState(event);
    return event.cookieWrites.find((item) => item.name === '__Host-app-context')?.options?.sameSite;
  };
  assert.strictEqual(await sameSiteOf({}), 'lax');
  assert.strictEqual(await sameSiteOf({ contextCookie: { sameSite: 'none' } }), 'none');
  assert.throws(() => createBff({ config, store: memoryContextStore(), contextCookie: { sameSite: 'strict' as never } }), TypeError);
});

test('createBff refuses a confirm ceremony whose path a product route claims first without confirmable, and takes the header name of a confirmable call', () => {
  const ceremonies = ceremonyTable({
    enable: [],
    entries: { ...actionConfirmation(), '/notes/drop': { kind: 'write', access: 'session', method: 'DELETE', path: '/notes/{id}', fields: { id: field.text(10, { pattern: /^[a-z]+$/ }) }, confirm: true } },
  });
  assert.throws(() => createBff({ config, store: memoryContextStore(), routes: [{ method: 'DELETE', path: /^\/notes\/[a-z]+$/ }], ceremonies }), /confirmable: true/);
  createBff({ config, store: memoryContextStore(), routes: [{ method: 'DELETE', path: /^\/notes\/[a-z]+$/, confirmable: true }], ceremonies });
  createBff({ config, store: memoryContextStore(), ceremonies, clientHeaders: { actionExpected: 'X-Shop-Confirmable' } });
  assert.throws(() => createBff({ config, store: memoryContextStore(), ceremonies, clientHeaders: { actionExpected: 'bad header' } }), TypeError);
});
