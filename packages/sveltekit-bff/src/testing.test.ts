import { assert, test } from 'vitest';
import {
  errorType,
  fakeSend,
  foundationContract,
  foundationErrorBody,
  foundationErrorResponse,
  foundationSuccessResponse,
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
