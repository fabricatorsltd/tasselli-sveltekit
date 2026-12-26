import { assert, test } from 'vitest';
import { parseAuthenticationState } from './session.ts';
import { defineProductContext } from './context.ts';
import {
  assertSignInIsolation,
  errorType,
  fakeSend,
  tasselliContract,
  tasselliErrorBody,
  tasselliErrorResponse,
  tasselliSuccessResponse,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliCookieDeletion,
  tasselliGrantCookies,
  tasselliLoginSecondFactor,
  tasselliLoginSignedIn,
  tasselliSessionErrorResponse,
  tasselliSessionResponse,
  requestEvent,
} from './testing.ts';

test('requestEvent builds a SvelteKit event with an in-memory cookie jar that records writes', async () => {
  const event = requestEvent({
    url: 'https://app.example/orders?page=2',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1 }),
    cookies: { tz: 'Europe/Berlin' },
    locals: { flag: true },
    routeId: '/orders',
    clientAddress: '198.51.100.7',
  });
  assert.strictEqual(event.url.searchParams.get('page'), '2');
  assert.strictEqual(event.request.method, 'POST');
  assert.strictEqual(event.request.headers.get('host'), 'app.example');
  assert.strictEqual(event.request.headers.get('cookie'), 'tz=Europe%2FBerlin');
  assert.deepEqual(await event.request.json(), { id: 1 });
  assert.strictEqual(event.cookies.get('tz'), 'Europe/Berlin');
  event.cookies.set('a', '1', { path: '/', httpOnly: true, maxAge: 60 });
  event.cookies.delete('tz', { path: '/' });
  assert.strictEqual(event.cookies.get('tz'), undefined);
  assert.deepEqual(event.cookieWrites.map(({ name, value }) => [name, value]), [['a', '1'], ['tz', undefined]]);
  assert.strictEqual(event.cookies.serialize('a', '1 2', { path: '/', httpOnly: true, maxAge: 60 }), 'a=1%202; Path=/; HttpOnly; Max-Age=60');
  assert.strictEqual(event.route.id, '/orders');
  assert.strictEqual(event.getClientAddress(), '198.51.100.7');
  assert.deepEqual(event.locals as unknown, { flag: true });
  event.setHeaders({ 'cache-control': 'no-store' });
  assert.strictEqual(event.responseHeaders.get('cache-control'), 'no-store');
  assert.throws(() => event.setHeaders({ 'Cache-Control': 'x' }), /already set/);
  try {
    await event.fetch('/x');
    assert.fail('event.fetch must not be reachable by default');
  } catch (error) {
    assert.match(String(error), /send port/);
  }
});

test('fakeSend answers from a queue, records every request and refuses unexpected ones', async () => {
  const { send, calls } = fakeSend([new Response('one'), new Response('two')]);
  const upstream = send(requestEvent());
  assert.strictEqual(upstream.origin, 'https://backend.test');
  assert.strictEqual(await (await upstream.fetch(`${upstream.origin}/a`)).text(), 'one');
  await upstream.fetch(new Request(`${upstream.origin}/b`, { method: 'POST', body: 'x' }));
  try {
    await upstream.fetch(`${upstream.origin}/c`);
    assert.fail('a third call must fail');
  } catch (error) {
    assert.match(String(error), /unexpected GET https:\/\/backend\.test\/c/);
  }
  assert.deepEqual(calls.map((request) => `${request.method} ${new URL(request.url).pathname}`), ['GET /a', 'POST /b', 'GET /c']);
  assert.strictEqual(await calls[1]!.text(), 'x', 'bodies stay readable');
});

test('fakeSend answers from a function and keeps its origin', async () => {
  const { send } = fakeSend((request) => Response.json({ path: new URL(request.url).pathname }), { origin: 'https://binding.internal' });
  const upstream = send(requestEvent());
  assert.deepEqual(await (await upstream.fetch(`${upstream.origin}/x`)).json(), { path: '/x' });
});

test('Tasselli error fixtures follow the ResultEnvelope wire shape', async () => {
  const body = tasselliErrorBody('Billing.LimitReached', { traceId: '0af7651916cd43dd8448eb211c80319c', type: errorType.Conflict });
  assert.deepEqual(body as unknown, {
    isSuccess: false,
    value: null,
    error: { code: 'Billing.LimitReached', description: '', type: 4 },
    traceId: '0af7651916cd43dd8448eb211c80319c',
  });
  const response = tasselliErrorResponse('Integrations.RateLimited', { status: 429, retryAfterSeconds: 7 });
  const json = await response.json();
  assert.strictEqual(response.status, 429);
  assert.strictEqual(response.headers.get('retry-after'), '7');
  assert.strictEqual(json.error.retryAfterSeconds, 7);
  assert.strictEqual(response.headers.get(tasselliContract.headers.traceId), json.traceId);
  assert.match(json.traceId, /^[0-9a-f]{32}$/);
  const bare = await tasselliErrorResponse('General.Unexpected', { status: 500, traceId: null }).json();
  assert.notProperty(bare, 'traceId');
});

test('product extensions of the envelope are a parameter', () => {
  const body = tasselliErrorBody('Orders.Locked', {
    extension: { code: 'Orders.Locked', params: { limit: 3 } },
    error: { field: 'quantity' },
    traceId: null,
  });
  assert.strictEqual(body.code, 'Orders.Locked');
  assert.deepEqual(body.params, { limit: 3 });
  assert.strictEqual(body.error.field, 'quantity');
  assert.strictEqual(body.isSuccess, false, 'an extension cannot overwrite the envelope');
});

test('Tasselli success fixtures carry the envelope and the resolved presentation headers', async () => {
  const response = tasselliSuccessResponse({ id: 1 }, { presentation: { locale: 'de-DE', timeZone: 'Europe/Berlin' } });
  assert.deepEqual(await response.json(), { isSuccess: true, value: { id: 1 }, error: null });
  assert.strictEqual(response.headers.get('x-resolved-locale'), 'de-DE');
  assert.strictEqual(response.headers.get('x-resolved-timezone'), 'Europe/Berlin');
  assert.strictEqual(response.headers.get('content-language'), 'de-DE');
});

test('session fixtures write Tasselli 0.29.0 wire shapes', async () => {
  assert.strictEqual(tasselliContract.version, '0.29.0');
  assert.strictEqual(tasselliCookie('__Host-tasselli-access', 'a', { maxAge: 300 }), '__Host-tasselli-access=a; max-age=300; path=/; secure; samesite=lax; httponly');
  assert.match(tasselliCookieDeletion('__Host-tasselli-client'), /^__Host-tasselli-client=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=\//);
  assert.deepEqual(tasselliGrantCookies({ access: 'a', refresh: 'r', client: 'b' }).map((line) => line.split(';')[0]), ['__Host-tasselli-access=a', '__Host-tasselli-refresh=r', '__Host-tasselli-client=b']);
  assert.strictEqual(tasselliGrantCookies({ client: null }).length, 2);
  assert.match(tasselliGrantCookies({ access: 'a' })[0]!, /^__Host-tasselli-access=a; expires=[^;]+ GMT; path=\/; secure; samesite=lax; httponly$/);
  const response = tasselliSessionResponse({ ok: true }, { cookies: tasselliGrantCookies() });
  assert.strictEqual(response.headers.getSetCookie().length, 3, 'each Set-Cookie stays its own header');
  const empty = tasselliSessionResponse(null);
  assert.strictEqual(empty.status, 204);
  const rejected = tasselliSessionErrorResponse('Authentication.CsrfRejected', { traceId: null });
  assert.strictEqual(rejected.status, 403);
  assert.deepEqual(await rejected.json(), { code: 'Authentication.CsrfRejected' });
  assert.strictEqual(tasselliSessionErrorResponse('Authentication.StepUpRequired').status, 401, 'every other code is 401');
  assert.strictEqual(tasselliLoginSignedIn().status, 'signedIn');
  assert.strictEqual(tasselliLoginSecondFactor().status, 'secondFactorRequired');
  const state = tasselliAuthenticationState({ session: { assurance: 'multiFactor' } }) as { version: number; session: { assurance: string; id: string } };
  assert.strictEqual(state.version, 2);
  assert.strictEqual(state.session.assurance, 'multiFactor');
  assert.isString(state.session.id, 'overriding one session member keeps the others');
  const absoluteExpiresAt = '2026-12-31T10:00:00.000Z';
  const ends = parseAuthenticationState(tasselliAuthenticationState({ session: { absoluteExpiresAt } }));
  assert.strictEqual(ends.session.endsAt, absoluteExpiresAt, 'the end follows a given absolute expiry');
  assert.isTrue(Math.abs(Date.parse(ends.serverTime!) - Date.now()) < 5_000);
  const older = parseAuthenticationState(tasselliAuthenticationState({ serverTime: undefined, session: { endsAt: undefined } }));
  assert.notProperty(older, 'serverTime');
  assert.notProperty(older.session, 'endsAt');
});

type Notes = { mine: { userId: string; text: string }[]; theme: string | null };
const notesView = (state: Notes, userId: string) => ({ mine: state.mine.filter((note) => note.userId === userId), theme: state.theme });
const used: Notes = { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'first' }], theme: 'dark' };

test('assertSignInIsolation accepts a product that drops unscoped state on sign-in', () => {
  const product = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => ({ mine: state.mine, theme: null }), signOut: (state) => ({ mine: state.mine, theme: null }) },
  });
  assertSignInIsolation(product, { state: used, firstUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', secondUserId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', view: notesView });
});

test('assertSignInIsolation catches unscoped state that survives a sign-in', () => {
  const leaky = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => state, signOut: (state) => state },
  });
  assert.throws(() => assertSignInIsolation(leaky, { state: used, firstUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', secondUserId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', view: notesView }), /5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b sees state of 0f8fad5b-d9cb-469f-a165-70867728950e/);
  const unfiltered = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => ({ mine: state.mine, theme: null }) },
  });
  assert.throws(() => assertSignInIsolation(unfiltered, { state: used, firstUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', secondUserId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', view: (state) => state }), /sees state of 0f8fad5b-d9cb-469f-a165-70867728950e/);
});

test('assertSignInIsolation also signs in without a user id, as a thin grant does', () => {
  const trusting = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state, info) => (info.userId ? { mine: state.mine, theme: null } : state) },
  });
  assert.throws(() => assertSignInIsolation(trusting, { state: used, firstUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', secondUserId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', view: notesView }), /signIn without a user id/);
});
