import { syncLocaleCookie } from '@tasselli/presentation/locale';
import { defineRoutes } from '@tasselli/seo/policy';
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import type { BffCookies, BffEvent } from './event.ts';
import { createHoneypot } from './honeypot.ts';
import { adoptAccountPresentation, createRequestSteps, localeRequest, presentationInForce, routeEvent, type HandleLocals, type RequestState } from './hooks.ts';
import { createBff } from './index.ts';
import { createRealtimeGate } from './realtime.ts';

// The core as a runner without SvelteKit uses it: a plain object is the event, and nothing here comes from the framework.

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en', 'de'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

function plainEvent(path: string, init: { method?: string; headers?: Record<string, string>; cookies?: Record<string, string>; routeId?: string; signal?: AbortSignal } = {}): BffEvent {
  const url = new URL(path, 'https://app.example');
  const jar = new Map(Object.entries(init.cookies ?? {}));
  const cookies: BffCookies = {
    get: (name) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name, value) => void jar.set(name, value),
    delete: (name) => void jar.delete(name),
    serialize: (name, value) => `${name}=${value}`,
  };
  return {
    request: new Request(url, { method: init.method ?? 'GET', headers: { host: url.host, ...init.headers }, ...(init.signal ? { signal: init.signal } : {}) }),
    url,
    params: {},
    route: { id: init.routeId ?? url.pathname },
    cookies,
    locals: {},
    isSubRequest: false,
    getClientAddress: () => '203.0.113.10',
    setHeaders: () => undefined,
  };
}

async function opened(steps: ReturnType<typeof createRequestSteps>, event: BffEvent): Promise<RequestState> {
  const state = await steps.openRequest(event);
  if (state instanceof Response) throw new Error(`refused with ${state.status}`);
  return state;
}

test('the three steps answer a plain event, with the presentation the account adopts while the route runs', async () => {
  const steps = createRequestSteps({ config, presentation: { account: true } });
  const event = plainEvent('/orders', { cookies: { PARAGLIDE_LOCALE: 'de', tz: 'Europe/Berlin' } });
  const state = await opened(steps, event);
  assert.isUndefined(presentationInForce(state), 'none before the second step');
  assert.isUndefined(steps.resolvePresentation(state, steps.storedLocale(state)));
  assert.strictEqual(presentationInForce(state)!.locale, 'de');
  adoptAccountPresentation(event, { locale: 'en' });
  assert.strictEqual(presentationInForce(state)!.locale, 'en');
  const answer = await steps.finishResponse(state, new Response('x'));
  const headers = ['content-language', 'x-resolved-timezone', 'cache-control', 'vary', 'x-robots-tag', 'x-frame-options'].map((name) => answer.headers.get(name));
  assert.deepEqual(headers, ['en', 'Europe/Berlin', 'private, no-store', 'Cookie, Accept-Language', 'noindex, nofollow', 'DENY']);
  const locals = event.locals as HandleLocals;
  assert.strictEqual(answer.headers.get('x-trace-id'), locals.trace!.traceId);
  assert.isUndefined(locals.adoptPresentation);
});

test('the first step finishes a refusal and a redirect by itself, each with its own policy', async () => {
  const steps = createRequestSteps({ config, routes: defineRoutes({ public: ['/', '/pricing'], localized: { locales: ['en', 'de'] } }), crossOriginWrites: [] });
  const ask = async (event: BffEvent) => {
    const answer = await steps.openRequest(event);
    assert.instanceOf(answer, Response);
    return [(answer as Response).status, (answer as Response).headers.get('x-robots-tag'), (answer as Response).headers.get('cache-control')];
  };
  assert.deepEqual(await ask(plainEvent('/pricing', { headers: { host: 'evil.example' } })), [421, 'noindex, nofollow', 'private, no-store']);
  assert.deepEqual(await ask(plainEvent('/pricing', { method: 'POST', headers: { origin: 'https://evil.example' } })), [403, 'noindex, nofollow', 'private, no-store']);
  assert.deepEqual(await ask(plainEvent('/pricing')), [307, null, 'private, no-cache']);
});

test('an answer finished before the presentation is never stored and varies on the visitor, on a public route too', async () => {
  const steps = createRequestSteps({ config, routes: defineRoutes({ public: ['/'] }) });
  const state = await opened(steps, plainEvent('/'));
  const answer = await steps.finishResponse(state, new Response(null, { status: 307, headers: { location: '/de', 'cache-control': 'public, max-age=60' } }));
  assert.deepEqual([answer.headers.get('cache-control'), answer.headers.get('vary'), answer.headers.get('content-language')], ['private, no-store', 'Cookie, Accept-Language', null]);
});

test('on a public route the locale middleware sees no visitor, and the route keeps the signal of the request', async () => {
  const steps = createRequestSteps({ config, routes: defineRoutes({ public: ['/'] }) });
  const controller = new AbortController();
  const event = plainEvent('/', { headers: { cookie: 'PARAGLIDE_LOCALE=de', 'accept-language': 'de', 'x-kept': '1' }, cookies: { PARAGLIDE_LOCALE: 'de' }, signal: controller.signal });
  const state = await opened(steps, event);
  const request = localeRequest(state);
  assert.deepEqual(['cookie', 'accept-language', 'x-kept'].map((name) => request.headers.get(name)), [null, null, '1']);
  assert.isUndefined(steps.storedLocale(state));
  const routed = routeEvent(state, request);
  assert.strictEqual(routed.request.signal, event.request.signal);
  assert.strictEqual(routed.cookies, event.cookies, 'one cookies object for the whole request');
  assert.strictEqual(routeEvent(state, event.request), event);
  const own = await opened(steps, plainEvent('/account'));
  assert.strictEqual(localeRequest(own), own.event.request, 'a private route hands on the request itself');
});

test('a presentation or a locale middleware that fails is a finished 500 that says nothing of the failure', async () => {
  const original = console.error;
  const logged: string[] = [];
  console.error = (message: string) => void logged.push(message.replace(/[0-9a-f]{32}/, 'id'));
  try {
    const steps = createRequestSteps({ config, presentation: { sources: () => { throw new Error('boom'); } } });
    const state = await opened(steps, plainEvent('/account'));
    for (const answer of [await steps.localeFailed(state, new Error('boom')), await steps.resolvePresentation(state, 'de')]) {
      assert.deepEqual([answer!.status, answer!.headers.get('cache-control'), answer!.headers.get('content-language')], [500, 'private, no-store', null]);
      assert.notInclude(await answer!.text(), 'boom');
    }
    assert.deepEqual(logged, ['[trace id] Locale middleware failed', '[trace id] Presentation failed']);
  } finally {
    console.error = original;
  }
});

test('the honeypot names the entry a plain event hit and forwards it', async () => {
  const sent: string[] = [];
  const hit = createHoneypot({ config, send: () => ({ origin: 'https://backend.internal', fetch: async (input) => (sent.push(String(input)), new Response(null, { status: 404 })) }) });
  assert.isUndefined(hit(plainEvent('/orders')));
  assert.isUndefined(hit({ ...plainEvent('/.env'), isSubRequest: true }));
  assert.strictEqual(hit(plainEvent('/wp-admin/setup.php')), '/wp-admin*');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent, ['https://backend.internal/wp-admin']);
});

test('the realtime gate leaves a plain event outside its prefix alone and refuses one that is no upgrade under it', async () => {
  const store = { read: async () => { throw new Error('no context is read'); }, write: async () => false, rotate: async () => false, remove: async () => undefined };
  const gate = createRealtimeGate(createBff({ config, store: store as never, send: () => ({ origin: 'https://api.example', fetch: async () => { throw new Error('nothing is sent'); } }) }), { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  assert.isUndefined(await gate.connect(plainEvent('/realtimes')));
  const answer = await gate.connect(plainEvent('/realtime/notices'));
  assert.strictEqual(answer!.status, 404);
  assert.match(answer!.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  assert.strictEqual((await gate.prepare(plainEvent('/api/realtime/prepare'))).status, 404, 'prepare takes a POST only');
});

test('the saved language is written to the cookies of a plain event', () => {
  const event = plainEvent('/orders');
  syncLocaleCookie(event.cookies, 'de', { locales: ['en', 'de'] });
  assert.deepEqual([event.cookies.get('PARAGLIDE_LOCALE'), event.cookies.get('app-locale-source')], ['de', 'de']);
});
