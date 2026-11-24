import type { RequestEvent } from '@sveltejs/kit';
import { defineRoutes } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createHandle, createHandleError, securityHeaders, type HandleOptions } from './hooks.ts';
import { requestEvent, type TestRequestEventInit } from './testing.ts';
import type { Trace } from './trace.ts';

let settings: Record<string, unknown> = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.repeat(40),
  locales: ['en', 'de'],
  baseLocale: 'en',
};
const config = defineBffConfig(() => settings);
const page = '<html lang="%kit.lang%" data-timezone="%kit.timezone%" %kit.attributes%><head>%kit.robots%%kit.head%</head></html>';

function run(options: Partial<HandleOptions>, init: TestRequestEventInit, resolve?: (event: RequestEvent, transform: (html: string) => string) => Response | Promise<Response>) {
  const handle = createHandle({ config, ...options });
  const event = requestEvent({ url: 'https://app.example/', ...init });
  let seen: RequestEvent | undefined;
  const response = handle({
    event,
    resolve: async (inner, opts) => {
      seen = inner;
      const transform = (html: string) => opts?.transformPageChunk?.({ html, done: true }) as string;
      return resolve ? resolve(inner, transform) : new Response(transform(page), { headers: { 'content-type': 'text/html' } });
    },
  });
  return { event, response: Promise.resolve(response), seen: () => seen };
}

test('pages get presentation, robots, security and trace headers, and the page placeholders', async () => {
  const { response, event } = run({ pageMarkup: () => ({ attributes: 'data-theme="dark"', head: '<style>x</style>' }) }, { cookies: { tz: 'Europe/Berlin' } });
  const answer = await response;
  const html = await answer.text();
  assert.strictEqual(html, '<html lang="en" data-timezone="Europe/Berlin" data-theme="dark"><head><meta name="robots" content="noindex, nofollow"><style>x</style></head></html>');
  const headers = answer.headers;
  assert.strictEqual(headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.strictEqual(headers.get('cache-control'), 'private, no-store');
  assert.strictEqual(headers.get('content-language'), 'en');
  assert.strictEqual(headers.get('x-resolved-locale'), 'en');
  assert.strictEqual(headers.get('x-resolved-timezone'), 'Europe/Berlin');
  assert.strictEqual(headers.get('vary'), 'Cookie, Accept-Language');
  for (const [name, value] of Object.entries(securityHeaders)) assert.strictEqual(headers.get(name), value, name);
  const trace = (event.locals as { trace: Trace }).trace;
  assert.strictEqual(headers.get('x-trace-id'), trace.traceId);
  assert.deepEqual((event.locals as { presentation: unknown }).presentation, { locale: 'en', timeZone: 'Europe/Berlin', origin: { locale: 'fallback', timeZone: 'browser' } });
});

test('public routes carry no robots restriction and keep their own caching', async () => {
  const routes = defineRoutes({ public: ['/', '/cached'] });
  const plain = await run({ routes }, {}).response;
  assert.isNull(plain.headers.get('x-robots-tag'));
  assert.strictEqual(plain.headers.get('cache-control'), 'private, max-age=60', 'a short private cache unless the route sets its own');
  assert.notInclude(await plain.text(), 'name="robots"');
  const cached = await run({ routes }, { url: 'https://app.example/cached' }, () => new Response('x', { headers: { 'cache-control': 'public, max-age=60' } })).response;
  assert.strictEqual(cached.headers.get('cache-control'), 'public, max-age=60');
  const forced = await run({ routes }, { url: 'https://app.example/account' }, () => new Response('x', { headers: { 'cache-control': 'public, max-age=60' } })).response;
  assert.strictEqual(forced.headers.get('cache-control'), 'private, no-store', 'a private route is never stored');
});

test('a public page depends on its URL alone: no cookie is read, nothing varies on a cookie, the locale is the prefix', async () => {
  const routes = defineRoutes({ public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  const visitor = { cookies: { tz: 'Europe/Berlin', PARAGLIDE_LOCALE: 'de' }, headers: { 'accept-language': 'de' } };
  const { response, event } = run({ routes }, { url: 'https://app.example/en/pricing', ...visitor });
  const answer = await response;
  assert.strictEqual(await answer.text(), '<html lang="en" data-timezone="UTC" ><head></head></html>');
  assert.deepEqual((event.locals as { presentation: unknown }).presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'ui', timeZone: 'fallback' } });
  assert.strictEqual(answer.headers.get('content-language'), 'en');
  assert.isNull(answer.headers.get('vary'), 'no Cookie or Accept-Language key');
  assert.isNull(answer.headers.get('x-robots-tag'));
  assert.strictEqual(answer.headers.get('cache-control'), 'private, max-age=60');
  const custom = await run({ routes, publicCacheControl: 'private, max-age=300' }, { url: 'https://app.example/de/preise' }).response;
  assert.strictEqual(custom.headers.get('cache-control'), 'private, max-age=300');
  assert.strictEqual(custom.headers.get('content-language'), 'de');
  // A private page of the same product still varies on both.
  const login = await run({ routes }, { url: 'https://app.example/login', ...visitor }).response;
  assert.strictEqual(login.headers.get('vary'), 'Cookie, Accept-Language');
  assert.strictEqual(login.headers.get('content-language'), 'de');
});

test('no cookie is read for a public page, even without Paraglide; a private page reads both', async () => {
  const cookiesRead = async (routes: ReturnType<typeof defineRoutes>) => {
    const event = requestEvent({ url: 'https://app.example/', cookies: { PARAGLIDE_LOCALE: 'de', tz: 'Asia/Tokyo' } });
    const reads: string[] = [];
    const get = event.cookies.get.bind(event.cookies);
    event.cookies.get = (name: string, opts?: Parameters<typeof get>[1]) => (reads.push(name), get(name, opts));
    await createHandle({ config, routes })({ event, resolve: async () => new Response('x') });
    return reads.sort();
  };
  assert.deepEqual(await cookiesRead(defineRoutes({ public: ['/'] })), []);
  assert.deepEqual(await cookiesRead(defineRoutes()), ['PARAGLIDE_LOCALE', 'tz']);
});

test('an unprefixed public path is redirected, privately, by the cookie or Accept-Language; a previous slug by the current one', async () => {
  const routes = defineRoutes({
    public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' }, aliases: { de: 'preisliste' } }],
    localized: { locales: ['en', 'de'] },
  });
  let resolved = false;
  const ask = (path: string, init: TestRequestEventInit = {}) =>
    run({ routes }, { url: `https://app.example${path}`, ...init }, () => ((resolved = true), new Response('x'))).response;
  const unprefixed = await ask('/pricing?a=1', { headers: { 'accept-language': 'de' } });
  assert.deepEqual([unprefixed.status, unprefixed.headers.get('location')], [308, '/de/preise?a=1']);
  assert.strictEqual(unprefixed.headers.get('cache-control'), 'private');
  assert.strictEqual(unprefixed.headers.get('vary'), 'Accept-Language, Cookie');
  assert.isNull(unprefixed.headers.get('x-robots-tag'), 'a redirect between public URLs is not noindex');
  assert.match(unprefixed.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  assert.strictEqual((await ask('/', { cookies: { PARAGLIDE_LOCALE: 'de' }, headers: { 'accept-language': 'en' } })).headers.get('location'), '/de');
  const alias = await ask('/de/preisliste');
  assert.deepEqual([alias.status, alias.headers.get('location'), alias.headers.get('cache-control')], [308, '/de/preise', 'public, max-age=3600']);
  assert.isFalse(resolved, 'the page was never rendered');
  // Not a public path: rendered, private.
  const login = await ask('/login');
  assert.isTrue(resolved);
  assert.strictEqual(login.status, 200);
  assert.strictEqual(login.headers.get('x-robots-tag'), 'noindex, nofollow');
  const wrongHost = await run({ routes }, { url: 'https://app.example/pricing', headers: { host: 'evil.example' } }).response;
  assert.strictEqual(wrongHost.status, 421, 'the host check comes first');
});

test('a refusal the handle produces is noindex even on a public path: 421 for another host, 503 for a bad configuration', async () => {
  const routes = defineRoutes({ public: ['/', '/pricing'] });
  const wrongHost = await run({ routes }, { url: 'https://app.example/pricing', headers: { host: 'evil.example' } }).response;
  assert.strictEqual(wrongHost.status, 421);
  assert.strictEqual(wrongHost.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.strictEqual(wrongHost.headers.get('cache-control'), 'private, no-store');
  const before = settings;
  settings = { ...settings, bffSecret: 'short' };
  const original = console.error;
  console.error = () => undefined;
  try {
    const broken = await run({ routes }, { url: 'https://app.example/pricing' }).response;
    assert.strictEqual(broken.status, 503);
    assert.strictEqual(broken.headers.get('x-robots-tag'), 'noindex, nofollow');
  } finally {
    settings = before;
    console.error = original;
  }
});

test('a public response that sets a cookie, and a public error, are never shared', async () => {
  const routes = defineRoutes({ public: ['/'] });
  const original = console.error;
  const logged: string[] = [];
  console.error = (message: string) => void logged.push(String(message));
  try {
    const leaky = await run({ routes }, {}, () => new Response('x', { headers: { 'set-cookie': 'a=b', 'cache-control': 'public, max-age=60' } })).response;
    assert.strictEqual(leaky.headers.get('cache-control'), 'private, no-store');
    assert.include(leaky.headers.get('vary') ?? '', 'Cookie');
    assert.match(logged.join('\n'), /A public route set a cookie: \//);
  } finally {
    console.error = original;
  }
  const missing = await run({ routes }, {}, () => new Response('x', { status: 404, headers: { 'cache-control': 'public, max-age=60' } })).response;
  assert.strictEqual(missing.headers.get('cache-control'), 'private, no-store');
});

test('a wrong Host answers 421 with the same headers and nothing resolved', async () => {
  let resolved = false;
  const answer = await run({}, { headers: { host: 'evil.example' } }, () => {
    resolved = true;
    return new Response('x');
  }).response;
  assert.strictEqual(answer.status, 421);
  assert.isFalse(resolved);
  assert.strictEqual(answer.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(answer.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
});

test('the host can be taken from the request URL instead of the Host header', async () => {
  const fromUrl = await run({ hostCheck: 'url' }, { headers: { host: '127.0.0.1:8787' } }).response;
  assert.strictEqual(fromUrl.status, 200);
  const wrongUrl = await run({ hostCheck: 'url' }, { url: 'https://evil.example/', headers: { host: 'app.example' } }).response;
  assert.strictEqual(wrongUrl.status, 421);
});

test('an invalid configuration answers 503: JSON for the API, the error page otherwise, issues only in the log', async () => {
  const saved = settings;
  settings = { ...settings, bffSecret: 'short-secret-value' };
  const original = console.error;
  const logs: string[] = [];
  console.error = (message: string) => logs.push(message);
  try {
    const api = await run({}, { url: 'https://app.example/api/state' }).response;
    assert.strictEqual(api.status, 503);
    const body = await api.json();
    assert.strictEqual(body.code, 'Bff.InvalidConfiguration');
    assert.match(body.traceId, /^[0-9a-f]{32}$/);
    assert.notInclude(JSON.stringify(body), 'bffSecret');
    assert.strictEqual(api.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await run({ errorPage: (status, traceId) => `<p>${status} ${traceId}</p>` }, { url: 'https://app.example/' }).response;
    assert.strictEqual(html.status, 503);
    assert.match(await html.text(), /^<p>503 [0-9a-f]{32}<\/p>$/);
    assert.isTrue(logs.some((line) => line.includes('bffSecret must be')), 'issues are logged');
    assert.notInclude(logs.join(), 'short-secret-value');
  } finally {
    settings = saved;
    console.error = original;
  }
});

test('API JSON errors get the trace id; other bodies are left alone', async () => {
  const api = await run({}, { url: 'https://app.example/api/orders' }, () => Response.json({ code: 'Orders.Locked' }, { status: 409 })).response;
  const body = await api.json();
  assert.strictEqual(body.code, 'Orders.Locked');
  assert.match(body.traceId, /^[0-9a-f]{32}$/);
  const kept = await run({}, { url: 'https://app.example/api/orders' }, () => Response.json({ code: 'X.Y', traceId: 'own' }, { status: 409 })).response;
  assert.strictEqual((await kept.json()).traceId, 'own');
  const ok = await run({}, { url: 'https://app.example/api/orders' }, () => Response.json({ fine: true })).response;
  assert.deepEqual(await ok.json(), { fine: true });
});

test('Paraglide decides the UI locale and may rewrite the request; sources can put a saved preference first', async () => {
  const middleware = async (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) =>
    resolve({ request: new Request(new URL('/pricing', request.url), request), locale: 'de' });
  const { response, seen } = run({ paraglide: { middleware } }, { url: 'https://app.example/de/pricing' });
  const answer = await response;
  assert.strictEqual(answer.headers.get('content-language'), 'de');
  assert.strictEqual(new URL(seen()!.request.url).pathname, '/pricing');
  const saved = await run(
    { presentation: { sources: (_event, { uiLocale }) => [{ source: 'account', locale: 'en', timeZone: 'Asia/Tokyo' }, { source: 'ui', locale: uiLocale }] }, paraglide: { middleware } },
    {},
  ).response;
  assert.strictEqual(saved.headers.get('content-language'), 'en');
  assert.strictEqual(saved.headers.get('x-resolved-timezone'), 'Asia/Tokyo');
});

test('a response the Paraglide middleware answers itself gets the same headers', async () => {
  const middleware = async () => new Response(null, { status: 307, headers: { location: '/de/' } });
  const answer = await run({ paraglide: { middleware } }, {}).response;
  assert.strictEqual(answer.status, 307);
  assert.strictEqual(answer.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.strictEqual(answer.headers.get('cache-control'), 'private, no-store');
  assert.strictEqual(answer.headers.get('x-frame-options'), 'DENY');
  assert.match(answer.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
});

test('a failing Paraglide middleware answers 500 with the Kit headers', async () => {
  const original = console.error;
  console.error = () => undefined;
  try {
    const answer = await run({ paraglide: { middleware: async () => { throw new Error('boom'); } } }, {}).response;
    assert.strictEqual(answer.status, 500);
    assert.strictEqual(answer.headers.get('x-robots-tag'), 'noindex, nofollow');
  } finally {
    console.error = original;
  }
});

test('sub-requests from event.fetch skip the host check', async () => {
  const handle = createHandle({ config });
  const event = Object.assign(requestEvent({ url: 'https://app.example/api/x' }), { isSubRequest: true });
  event.request.headers.delete('host');
  const answer = await handle({ event, resolve: async () => new Response('ok') });
  assert.strictEqual(answer.status, 200);
});

test('a failing presentation source answers 500 with the Kit headers', async () => {
  const original = console.error;
  console.error = () => undefined;
  try {
    const answer = await run({ presentation: { sources: () => { throw new Error('boom'); } } }, {}).response;
    assert.strictEqual(answer.status, 500);
    assert.strictEqual(answer.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.notInclude(await answer.text(), 'boom');
  } finally {
    console.error = original;
  }
});

test('immutable responses and redirects still get the headers; security headers can be changed', async () => {
  const redirect = await run({ securityHeaders: { 'X-Frame-Options': null, 'Content-Security-Policy-Report-Only': "default-src 'self'" } }, {}, () => Response.redirect('https://app.example/login', 303)).response;
  assert.strictEqual(redirect.status, 303);
  assert.strictEqual(redirect.headers.get('location'), 'https://app.example/login');
  assert.strictEqual(redirect.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.isNull(redirect.headers.get('x-frame-options'));
  assert.strictEqual(redirect.headers.get('content-security-policy-report-only'), "default-src 'self'");
});

test('handleError: every error carries the trace id; unexpected ones are logged and never show their message', () => {
  const handleError = createHandleError({ extend: () => ({ at: 'now' }) });
  const event = requestEvent({ url: 'https://app.example/x', locals: { trace: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' } } });
  const original = console.error;
  const logs: unknown[] = [];
  console.error = (...args: unknown[]) => logs.push(args[0]);
  try {
    const unknown = handleError({ kind: 'unknown', error: new Error('database password is hunter2'), event } as never);
    assert.deepEqual(unknown as unknown, { message: '4bf92f3577b34da6a3ce929d0e0e4736', traceId: '4bf92f3577b34da6a3ce929d0e0e4736', at: 'now' });
    assert.deepEqual(logs, ['[trace 4bf92f3577b34da6a3ce929d0e0e4736] GET /x']);
    const framework = handleError({ kind: 'framework', error: { status: 404, message: 'Not Found' }, event } as never);
    assert.strictEqual((framework as { message: string }).message, 'Not Found');
    const app = handleError({ kind: 'app', error: { status: 409, message: 'Locked', id: 'order-7' }, event } as never) as unknown as Record<string, unknown>;
    assert.deepEqual([app.id, app.traceId, app.message], ['order-7', '4bf92f3577b34da6a3ce929d0e0e4736', 'Locked'], 'a product id is kept');
    assert.strictEqual(logs.length, 1, 'expected errors are not logged');
  } finally {
    console.error = original;
  }
});
