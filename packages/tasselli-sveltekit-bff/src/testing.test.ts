import { assert, test } from 'vitest';
import { defineProductContext } from './context.ts';
import {
  assertSignInIsolation,
  errorType,
  fakeSend,
  foundationContract,
  foundationErrorBody,
  foundationErrorResponse,
  foundationSuccessResponse,
  foundationAuthenticationState,
  foundationCookie,
  foundationCookieDeletion,
  foundationGrantCookies,
  foundationLoginSecondFactor,
  foundationLoginSignedIn,
  foundationSessionErrorResponse,
  foundationSessionResponse,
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

test('Foundation error fixtures follow the ResultEnvelope wire shape', async () => {
  const body = foundationErrorBody('Billing.LimitReached', { traceId: '0af7651916cd43dd8448eb211c80319c', type: errorType.Conflict });
  assert.deepEqual(body as unknown, {
    isSuccess: false,
    value: null,
    error: { code: 'Billing.LimitReached', description: '', type: 4 },
    traceId: '0af7651916cd43dd8448eb211c80319c',
  });
  const response = foundationErrorResponse('Integrations.RateLimited', { status: 429, retryAfterSeconds: 7 });
  const json = await response.json();
  assert.strictEqual(response.status, 429);
  assert.strictEqual(response.headers.get('retry-after'), '7');
  assert.strictEqual(json.error.retryAfterSeconds, 7);
  assert.strictEqual(response.headers.get(foundationContract.headers.traceId), json.traceId);
  assert.match(json.traceId, /^[0-9a-f]{32}$/);
  const bare = await foundationErrorResponse('General.Unexpected', { status: 500, traceId: null }).json();
  assert.notProperty(bare, 'traceId');
});

test('product extensions of the envelope are a parameter', () => {
  const body = foundationErrorBody('Orders.Locked', {
    extension: { code: 'Orders.Locked', params: { limit: 3 } },
    error: { field: 'quantity' },
    traceId: null,
  });
  assert.strictEqual(body.code, 'Orders.Locked');
  assert.deepEqual(body.params, { limit: 3 });
  assert.strictEqual(body.error.field, 'quantity');
  assert.strictEqual(body.isSuccess, false, 'an extension cannot overwrite the envelope');
});

test('Foundation success fixtures carry the envelope and the resolved presentation headers', async () => {
  const response = foundationSuccessResponse({ id: 1 }, { presentation: { locale: 'de-DE', timeZone: 'Europe/Berlin' } });
  assert.deepEqual(await response.json(), { isSuccess: true, value: { id: 1 }, error: null });
  assert.strictEqual(response.headers.get('x-resolved-locale'), 'de-DE');
  assert.strictEqual(response.headers.get('x-resolved-timezone'), 'Europe/Berlin');
  assert.strictEqual(response.headers.get('content-language'), 'de-DE');
});

test('session fixtures write Foundation 0.28.0 wire shapes', async () => {
  assert.strictEqual(foundationContract.version, '0.28.0');
  assert.strictEqual(foundationCookie('__Host-foundation-access', 'a', { maxAge: 300 }), '__Host-foundation-access=a; max-age=300; path=/; secure; samesite=lax; httponly');
  assert.match(foundationCookieDeletion('__Host-foundation-client'), /^__Host-foundation-client=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=\//);
  assert.deepEqual(foundationGrantCookies({ access: 'a', refresh: 'r', client: 'b' }).map((line) => line.split(';')[0]), ['__Host-foundation-access=a', '__Host-foundation-refresh=r', '__Host-foundation-client=b']);
  assert.strictEqual(foundationGrantCookies({ client: null }).length, 2);
  assert.match(foundationGrantCookies({ access: 'a' })[0]!, /^__Host-foundation-access=a; expires=[^;]+ GMT; path=\/; secure; samesite=lax; httponly$/);
  const response = foundationSessionResponse({ ok: true }, { cookies: foundationGrantCookies() });
  assert.strictEqual(response.headers.getSetCookie().length, 3, 'each Set-Cookie stays its own header');
  const empty = foundationSessionResponse(null);
  assert.strictEqual(empty.status, 204);
  const rejected = foundationSessionErrorResponse('Authentication.CsrfRejected', { traceId: null });
  assert.strictEqual(rejected.status, 403);
  assert.deepEqual(await rejected.json(), { code: 'Authentication.CsrfRejected' });
  assert.strictEqual(foundationSessionErrorResponse('Authentication.StepUpRequired').status, 401, 'every other code is 401');
  assert.strictEqual(foundationLoginSignedIn().status, 'signedIn');
  assert.strictEqual(foundationLoginSecondFactor().status, 'secondFactorRequired');
  const state = foundationAuthenticationState({ session: { assurance: 'multiFactor' } }) as { version: number; session: { assurance: string; id: string } };
  assert.strictEqual(state.version, 1);
  assert.strictEqual(state.session.assurance, 'multiFactor');
  assert.isString(state.session.id, 'overriding one session member keeps the others');
});

type Notes = { mine: { userId: string; text: string }[]; theme: string | null };
const notesView = (state: Notes, userId: string) => ({ mine: state.mine.filter((note) => note.userId === userId), theme: state.theme });
const used: Notes = { mine: [{ userId: 'u1', text: 'first' }], theme: 'dark' };

test('assertSignInIsolation accepts a product that drops unscoped state on sign-in', () => {
  const product = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => ({ mine: state.mine, theme: null }), signOut: (state) => ({ mine: state.mine, theme: null }) },
  });
  assertSignInIsolation(product, { state: used, firstUserId: 'u1', secondUserId: 'u2', view: notesView });
});

test('assertSignInIsolation catches unscoped state that survives a sign-in', () => {
  const leaky = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => state, signOut: (state) => state },
  });
  assert.throws(() => assertSignInIsolation(leaky, { state: used, firstUserId: 'u1', secondUserId: 'u2', view: notesView }), /u2 sees state of u1/);
  const unfiltered = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state) => ({ mine: state.mine, theme: null }) },
  });
  assert.throws(() => assertSignInIsolation(unfiltered, { state: used, firstUserId: 'u1', secondUserId: 'u2', view: (state) => state }), /sees state of u1/);
});

test('assertSignInIsolation also signs in without a user id, as a thin grant does', () => {
  const trusting = defineProductContext<Notes>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => value as Notes,
    on: { signIn: (state, info) => (info.userId ? { mine: state.mine, theme: null } : state) },
  });
  assert.throws(() => assertSignInIsolation(trusting, { state: used, firstUserId: 'u1', secondUserId: 'u2', view: notesView }), /signIn without a user id/);
});
