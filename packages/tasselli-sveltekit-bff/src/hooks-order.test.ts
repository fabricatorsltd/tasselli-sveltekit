import { defineRoutes } from '@tasselli/sveltekit-seo/policy';
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { fileResponse } from './files.ts';
import { createHandle, type HandleLocals, type HandleOptions } from './hooks.ts';
import { requestEvent, type TestRequestEventInit } from './testing.ts';

const settings = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en', 'de'],
  baseLocale: 'en',
};
const config = defineBffConfig(() => settings);
const broken = defineBffConfig(() => ({ ...settings, bffSecret: 'short' }));

async function quiet<T>(run: (logged: string[]) => Promise<T>): Promise<T> {
  const original = console.error;
  const logged: string[] = [];
  console.error = (message: string) => void logged.push(String(message));
  try {
    return await run(logged);
  } finally {
    console.error = original;
  }
}

test('the handle checks the configuration, the host, the origin of a write and the locale redirect in this order, before the presentation', async () => {
  const seen: string[] = [];
  const options: HandleOptions = {
    config,
    routes: defineRoutes({ public: ['/', '/pricing'], localized: { locales: ['en', 'de'] } }),
    crossOriginWrites: [],
    presentation: { sources: () => (seen.push('presentation'), [{ source: 'ui', locale: 'de' }]) },
    paraglide: { middleware: (request, resolve) => (seen.push('middleware'), resolve({ request, locale: 'de' })) },
  };
  // A request every check refuses; each line then lifts the first one left.
  const init: TestRequestEventInit = { url: 'https://app.example/pricing', routeId: '/pricing', method: 'POST', headers: { host: 'evil.example', origin: 'https://evil.example' } };
  const ask = async (change: Partial<HandleOptions>, event: TestRequestEventInit) => {
    const current = requestEvent(event);
    const answer = await createHandle({ ...options, ...change })({ event: current, resolve: async () => (seen.push('route'), new Response('x')) });
    assert.strictEqual(answer.headers.get('x-trace-id'), (current.locals as HandleLocals).trace!.traceId, 'the trace comes before every check');
    return answer;
  };
  await quiet(async () => {
    assert.strictEqual((await ask({ config: broken }, init)).status, 503);
  });
  assert.strictEqual((await ask({}, init)).status, 421);
  const refused = await ask({}, { ...init, headers: { origin: 'https://evil.example' } });
  assert.deepEqual([refused.status, refused.headers.get('x-robots-tag'), refused.headers.get('cache-control')], [403, 'noindex, nofollow', 'private, no-store']);
  const redirected = await ask({}, { ...init, headers: {} });
  assert.deepEqual([redirected.status, redirected.headers.get('location'), redirected.headers.get('x-robots-tag'), redirected.headers.get('content-language')], [307, '/en/pricing', null, null]);
  assert.deepEqual(seen, [], 'nothing refused or redirected reaches the middleware, the presentation or the route');
  assert.strictEqual((await ask({}, { ...init, url: 'https://app.example/account', routeId: '/account', headers: {} })).status, 200);
  assert.deepEqual(seen, ['middleware', 'presentation', 'route']);
});

test('a locale middleware that fails after the route ran throws its failure again; before, the handle answers 500', async () => {
  const failure = new Error('late');
  const event = () => requestEvent({ url: 'https://app.example/account' });
  const late = createHandle({ config, paraglide: { middleware: async (request, resolve) => { await resolve({ request, locale: 'de' }); throw failure; } } });
  await quiet(async (logged) => {
    let thrown: unknown;
    await Promise.resolve(late({ event: event(), resolve: async () => new Response('x') })).catch((error: unknown) => (thrown = error));
    assert.strictEqual(thrown, failure);
    // The failure of the route itself comes out as it is too.
    const passing = createHandle({ config, paraglide: { middleware: (request, resolve) => resolve({ request, locale: 'de' }) } });
    thrown = undefined;
    await Promise.resolve(passing({ event: event(), resolve: async () => { throw failure; } })).catch((error: unknown) => (thrown = error));
    assert.strictEqual(thrown, failure);
    assert.deepEqual(logged, []);

    // A presentation that fails has been answered: what the middleware throws after it is still its own.
    const sources = () => { throw new Error('sources'); };
    const answered = createHandle({ config, presentation: { sources }, paraglide: { middleware: async (request, resolve) => { assert.strictEqual((await resolve({ request, locale: 'de' })).status, 500); throw failure; } } });
    thrown = undefined;
    await Promise.resolve(answered({ event: event(), resolve: async () => new Response('x') })).catch((error: unknown) => (thrown = error));
    assert.strictEqual(thrown, failure);

    logged.length = 0;
    const early = createHandle({ config, paraglide: { middleware: async () => { throw failure; } } });
    const answer = await early({ event: event(), resolve: async () => new Response('x') });
    assert.deepEqual([answer.status, answer.headers.get('cache-control'), answer.headers.get('content-language')], [500, 'private, no-store', null]);
    assert.match(logged.join('\n'), /^\[trace [0-9a-f]{32}\] Locale middleware failed$/);
  });
});

test('a middleware that names no locale leaves the choice to the configuration, not to the cookie', async () => {
  const middleware = (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) => resolve({ request, locale: undefined as unknown as string });
  const answer = await createHandle({ config, paraglide: { middleware } })({ event: requestEvent({ url: 'https://app.example/account', cookies: { PARAGLIDE_LOCALE: 'de' } }), resolve: async () => new Response('x') });
  assert.strictEqual(answer.headers.get('content-language'), 'en');
});

test('a write on a public route keeps its body, with a locale middleware and without', async () => {
  const routes = defineRoutes({ public: ['/contact'] });
  for (const paraglide of [undefined, { middleware: (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) => resolve({ request, locale: 'en' }) }]) {
    const answer = await createHandle({ config, routes, ...(paraglide ? { paraglide } : {}) })({
      event: requestEvent({ url: 'https://app.example/contact', routeId: '/contact', method: 'POST', body: 'hello' }),
      resolve: async (event) => new Response(await event.request.text()),
    });
    assert.strictEqual(await answer.text(), 'hello');
  }
});

test('HEAD on a file keeps the headers of the file and cancels its body', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) });
  const headers = new Headers();
  const file = fileResponse({ status: 200, data: null, headers, upstreamHeaders: headers, location: null, etag: null, file: { body, contentType: 'image/png', contentDisposition: 'attachment; filename="a.png"', contentLength: 3 } });
  const answer = await createHandle({ config })({ event: requestEvent({ url: 'https://app.example/pictures/1', method: 'HEAD' }), resolve: async () => file });
  assert.isNull(answer.body);
  assert.deepEqual([answer.status, answer.headers.get('content-type'), answer.headers.get('content-length'), answer.headers.get('x-frame-options')], [200, 'image/png', '3', 'DENY']);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.isTrue(cancelled);
});
