import type { RequestEvent } from '@sveltejs/kit';
import { defineRoutes } from '@tasselli/sveltekit-seo/policy';
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { fileResponse } from './files.ts';
import { adoptAccountPresentation, createHandle, createHandleError, securityHeaders, type HandleLocals, type HandleOptions } from './hooks.ts';
import { pageFiller } from './internal/page-placeholders.ts';
import { linkPageHeaders } from './links.ts';
import { requestEvent, type TestRequestEventInit } from './testing.ts';
import type { Trace } from './trace.ts';

let settings: Record<string, unknown> = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en', 'de'],
  baseLocale: 'en',
};
const config = defineBffConfig(() => settings);
const page = '<html lang="%kit.lang%" data-timezone="%kit.timezone%" %kit.attributes%><head>%kit.robots%%kit.head%</head></html>';

function run(options: Partial<HandleOptions>, init: TestRequestEventInit, resolve?: (event: RequestEvent, transform: (html: string, done?: boolean) => string) => Response | Promise<Response>) {
  const handle = createHandle({ config, ...options });
  const event = requestEvent({ url: 'https://app.example/', ...init });
  let seen: RequestEvent | undefined;
  const response = handle({
    event,
    resolve: async (inner, opts) => {
      seen = inner;
      const transform = (html: string, done = true) => opts?.transformPageChunk?.({ html, done }) as string;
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

// The pages below are built as SvelteKit builds them from app.html: a template with the placeholders, or with the text
// that belongs there, around what the app wrote, where a person's text is in a title, in attributes, in data and in the
// body. Svelte escapes &, < and, in an attribute, the double quote: nothing else.
const placeholderNames = ['lang', 'timezone', 'robots', 'attributes', 'head'] as const;
type Slots = Record<(typeof placeholderNames)[number], string>;
const slots = (value: (name: keyof Slots) => string) => Object.fromEntries(placeholderNames.map((name) => [name, value(name)])) as unknown as Slots;
const appHead = (text: string) =>
  `<link href="/a.css" rel="stylesheet"><!--1uha8ag--><title>${text}</title><meta name="description" content="${text}"/><script type="application/ld+json">{"name":"${text}"}</script><!----><style>.a>b{content:'${text}'}</style>`;
const appBody = (text: string) => `<!--[--><p title="${text}">${text}</p><textarea>${text}</textarea><!--]--><script>const data = ["${text}"];</script>`;
const templates: Array<(slot: Slots, text: string) => string> = [
  (slot, text) => `<!doctype html>\n<html lang="${slot.lang}" data-timezone="${slot.timezone}" ${slot.attributes}>\n  <head>\n    <meta charset="utf-8" />\n    ${slot.robots}\n    ${slot.head}\n    ${appHead(text)}\n  </head>\n  <body data-sveltekit-preload-data="hover">\n    <div style="display: contents">${appBody(text)}</div>\n  </body>\n</html>\n`,
  // After the app's head, with other quotes, comments and upper case.
  (slot, text) => `<!DOCTYPE html><!-- it's > "one" --><HTML ${slot.attributes} data-a = 'x > "y' lang=${slot.lang} data-timezone='${slot.timezone}'><HEAD><!--> <title>App</title><script>if (a > b && c < d) e = "</p>";</script>${appHead(text)} ${slot.head}${slot.robots}</HEAD><BODY>${appBody(text)}</BODY></HTML>`,
  // On the body, and in the template's own part of the head.
  (slot, text) => `<html><head><meta name="zone" content="${slot.timezone}"><script>document.documentElement.lang = '${slot.lang}'</script>${slot.robots}${appHead(text)}${slot.head}</head>\n<body class="a" ${slot.attributes}>${appBody(text)}</body></html>`,
];
const markups = [
  { attributes: '', head: '' },
  { attributes: 'data-a="1"', head: '<style>:root{--a:"$&"}</style>' },
  { attributes: `x="&lt;&amp;'\u00e8\u{1f600}" y="$& $1 $$ $\` $' $<name>"`, head: '<link rel="preload" href="/a"><meta name="b" content="%kit.lang% %kit.head%">' },
];
const texts = ['Ada', '%kit.lang% %kit.timezone% %kit.robots% %kit.attributes% %kit.head% data-mark=1', "> %kit.head% = ' %kit.robots% %kit.attributes%", '%kit.head%', '--> %kit.head%%kit.robots%'];
const robotsTag = '<meta name="robots" content="noindex, nofollow">';

test('each placeholder is filled at its place in the template, whole or in chunks, and never in what a person wrote', async () => {
  // A fixed sequence, so a failure repeats.
  let state = 7;
  const next = (bound: number) => (state = (state * 48_271) % 2_147_483_647) % bound;
  const original = console.warn;
  console.warn = () => undefined;
  try {
    for (const template of templates) for (const markup of markups) for (const text of texts) for (const without of [undefined, ...placeholderNames]) {
      const value: Slots = { lang: 'de', timezone: 'Europe/Berlin', robots: robotsTag, ...markup };
      const html = template(slots((name) => (name === without ? '' : `%kit.${name}%`)), text);
      const expected = template(slots((name) => (name === without ? '' : value[name])), text);
      const chunks: string[] = [];
      for (let from = 0; from < html.length; ) {
        const cut = html.indexOf('>', from + next(400));
        chunks.push(html.slice(from, cut < 0 ? undefined : cut + 1));
        from += chunks.at(-1)!.length;
      }
      const { response } = run({ pageMarkup: () => markup }, { cookies: { tz: 'Europe/Berlin', PARAGLIDE_LOCALE: 'de' } }, (_event, transform) =>
        Response.json([transform(html), chunks.map((chunk, index) => transform(chunk, index === chunks.length - 1)).join('')]));
      assert.deepEqual(await (await response).json(), [expected, expected], JSON.stringify({ without, markup, text, chunks }));
    }
  } finally {
    console.warn = original;
  }
});

test('a placeholder app.html lacks is named once in the log, when a page has a value for it', async () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  const send = (template: string) => (_event: RequestEvent, transform: (html: string) => string) => new Response(transform(template));
  try {
    const handle = createHandle({ config, pageMarkup: (event) => (event.url.pathname === '/plain' ? undefined : { attributes: 'data-a', head: '<style></style>' }) });
    const visit = (path: string, template: string) =>
      handle({ event: requestEvent({ url: `https://app.example${path}` }), resolve: async (event, opts) => send(template)(event, (html) => opts?.transformPageChunk?.({ html, done: true }) as string) });
    await visit('/', page);
    assert.deepEqual(logged, [], 'all five are there');
    const partial = '<html lang="%kit.lang%" data-timezone="%kit.timezone%"><head>%kit.robots%</head><body title="x"></body></html>';
    await visit('/plain', partial);
    assert.deepEqual(logged, [], 'nothing to put there');
    for (const path of ['/a', '/b', '/plain']) await visit(path, partial);
    assert.deepEqual(logged, ['[page] app.html lacks %kit.attributes% on <html>, %kit.head% in <head>: pages are sent without it. Add it to src/app.html.']);
    for (const path of ['/a', '/b']) await visit(path, partial.replace('%kit.robots%', ''));
    assert.match(logged.slice(1).join('\n'), /^\[page\] app\.html lacks %kit\.robots% in <head>:.*$/);
  } finally {
    console.warn = original;
  }
});

test('omittedPlaceholders keeps the ones left out on purpose out of the log, and only those', async () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  try {
    const visit = async (omittedPlaceholders: HandleOptions['omittedPlaceholders'], template: string) => {
      const handle = createHandle({ config, omittedPlaceholders });
      const response = await handle({ event: requestEvent({ url: 'https://app.example/' }), resolve: async (_event, opts) => new Response(await opts?.transformPageChunk?.({ html: template, done: true })) });
      return response.text();
    };
    const bare = '<html><head>%kit.robots%</head><body></body></html>';
    await visit(['lang', 'timezone'], bare);
    assert.deepEqual(logged, []);
    await visit(['lang'], bare);
    assert.lengthOf(logged, 1);
    assert.include(logged[0], '%kit.timezone%');
    assert.notInclude(logged[0], '%kit.lang%');
    assert.include(await visit(['lang'], '<html lang="%kit.lang%" data-timezone="%kit.timezone%"><head>%kit.robots%</head><body></body></html>'), '<html lang="en"', 'one that is there is filled');
  } finally {
    console.warn = original;
  }
  for (const wrong of [['language'], 'lang', ['%kit.lang%']]) assert.throws(() => createHandle({ config, omittedPlaceholders: wrong as never }), TypeError, /omittedPlaceholders/);
});

test('the head of a page is read once and its content not at all, whatever placeholders it has', () => {
  const original = RegExp.prototype.exec;
  let read = 0;
  const top = '<html lang="%kit.lang%" data-timezone="%kit.timezone%" %kit.attributes%><head>%kit.robots%%kit.head%</head><body>';
  const html = `${top.replace('</head>', () => `<title>${'%kit.head% <!-- = '.repeat(500)}</title></head>`)}${'<p>%kit.lang%</p>'.repeat(1_000)}`;
  const fill = pageFiller(() => ({ lang: 'en', timezone: 'UTC', robots: '', attributes: '', head: '' }), () => undefined);
  RegExp.prototype.exec = function (this: RegExp, text: string) {
    const from = this.lastIndex;
    const found = original.call(this, text);
    read += (found ? found.index + found[0].length : text.length) - from;
    return found;
  };
  let filled: string;
  try {
    filled = fill(html, true);
  } finally {
    RegExp.prototype.exec = original;
  }
  assert.include(filled, '<html lang="en" data-timezone="UTC" ><head>');
  assert.strictEqual(read, html.indexOf('<body>') + '<body>'.length);
});

test('a page names its address to its own origin alone, and a page that asks for no referrer keeps that', async () => {
  const policy = async (options: Partial<HandleOptions>, own?: string) =>
    (await run(options, {}, () => new Response('', { headers: own ? { 'Referrer-Policy': own } : {} })).response).headers.get('Referrer-Policy');
  assert.strictEqual(await policy({}), 'same-origin');
  assert.strictEqual(await policy({}, linkPageHeaders['referrer-policy']), 'no-referrer');
  assert.strictEqual(await policy({}, 'unsafe-url'), 'same-origin', 'nothing looser');
  assert.strictEqual(await policy({ securityHeaders: { 'Referrer-Policy': 'no-referrer' } }), 'no-referrer');
  assert.strictEqual(await policy({ securityHeaders: { 'Referrer-Policy': 'strict-origin' } }, 'no-referrer'), 'no-referrer');
  assert.isNull(await policy({ securityHeaders: { 'Referrer-Policy': null } }, 'no-referrer'), 'null removes it');
});

test('public routes carry no robots restriction and keep their own caching', async () => {
  const routes = defineRoutes({ public: ['/', '/cached'] });
  const plain = await run({ routes }, { routeId: '/' }).response;
  assert.isNull(plain.headers.get('x-robots-tag'));
  assert.strictEqual(plain.headers.get('cache-control'), 'private, max-age=60', 'a short private cache unless the route sets its own');
  assert.notInclude(await plain.text(), 'name="robots"');
  const cached = await run({ routes }, { url: 'https://app.example/cached', routeId: '/(public)/cached' }, () => new Response('x', { headers: { 'cache-control': 'public, max-age=60' } })).response;
  assert.strictEqual(cached.headers.get('cache-control'), 'public, max-age=60');
  const forced = await run({ routes }, { url: 'https://app.example/account', routeId: '/account' }, () => new Response('x', { headers: { 'cache-control': 'public, max-age=60' } })).response;
  assert.strictEqual(forced.headers.get('cache-control'), 'private, no-store', 'a private route is never stored');
});

test('a public page depends on its URL alone: no cookie is read, nothing varies on a cookie, the locale is the prefix', async () => {
  const routes = defineRoutes({ public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  const visitor = { cookies: { tz: 'Europe/Berlin', PARAGLIDE_LOCALE: 'de' }, headers: { 'accept-language': 'de' } };
  const { response, event } = run({ routes }, { url: 'https://app.example/en/pricing', routeId: '/pricing', ...visitor });
  const answer = await response;
  assert.strictEqual(await answer.text(), '<html lang="en" data-timezone="UTC" ><head></head></html>');
  assert.deepEqual((event.locals as { presentation: unknown }).presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'ui', timeZone: 'fallback' } });
  assert.strictEqual(answer.headers.get('content-language'), 'en');
  assert.isNull(answer.headers.get('vary'), 'no Cookie or Accept-Language key');
  assert.isNull(answer.headers.get('x-robots-tag'));
  assert.strictEqual(answer.headers.get('cache-control'), 'private, max-age=60');
  const custom = await run({ routes, publicCacheControl: 'private, max-age=300' }, { url: 'https://app.example/de/preise', routeId: '/pricing' }).response;
  assert.strictEqual(custom.headers.get('cache-control'), 'private, max-age=300');
  assert.strictEqual(custom.headers.get('content-language'), 'de');
  // A private page of the same product still varies on both.
  const login = await run({ routes }, { url: 'https://app.example/login', routeId: '/login', ...visitor }).response;
  assert.strictEqual(login.headers.get('vary'), 'Cookie, Accept-Language');
  assert.strictEqual(login.headers.get('content-language'), 'de');
});

test('no cookie is read for a public page, even without Paraglide; a private page reads both', async () => {
  const cookiesRead = async (routes: ReturnType<typeof defineRoutes>) => {
    const event = requestEvent({ url: 'https://app.example/', routeId: '/', cookies: { PARAGLIDE_LOCALE: 'de', tz: 'Asia/Tokyo' } });
    const reads: string[] = [];
    const get = event.cookies.get.bind(event.cookies);
    event.cookies.get = (name: string, opts?: Parameters<typeof get>[1]) => (reads.push(name), get(name, opts));
    await createHandle({ config, routes })({ event, resolve: async () => new Response('x') });
    return reads.sort();
  };
  assert.deepEqual(await cookiesRead(defineRoutes({ public: ['/'] })), []);
  assert.deepEqual(await cookiesRead(defineRoutes()), ['PARAGLIDE_LOCALE', 'tz']);
});

test('an unprefixed public path is redirected, temporarily and privately, by the cookie or Accept-Language; a previous slug by the current one', async () => {
  const routes = defineRoutes({
    public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' }, aliases: { de: 'preisliste' } }],
    localized: { locales: ['en', 'de'] },
  });
  let resolved = false;
  const ask = (path: string, init: TestRequestEventInit = {}) =>
    run({ routes }, { url: `https://app.example${path}`, ...init }, () => ((resolved = true), new Response('x'))).response;
  const unprefixed = await ask('/pricing?a=1', { routeId: '/pricing', headers: { 'accept-language': 'de' } });
  assert.deepEqual([unprefixed.status, unprefixed.headers.get('location')], [307, '/de/preise?a=1']);
  assert.strictEqual(unprefixed.headers.get('cache-control'), 'private, no-cache');
  assert.strictEqual(unprefixed.headers.get('vary'), 'Accept-Language, Cookie');
  assert.isNull(unprefixed.headers.get('x-robots-tag'), 'a redirect between public URLs is not noindex');
  assert.match(unprefixed.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  assert.strictEqual((await ask('/', { routeId: '/', cookies: { PARAGLIDE_LOCALE: 'de' }, headers: { 'accept-language': 'en' } })).headers.get('location'), '/de');
  const alias = await ask('/de/preisliste', { routeId: '/pricing' });
  assert.deepEqual([alias.status, alias.headers.get('location'), alias.headers.get('cache-control')], [308, '/de/preise', 'public, max-age=3600']);
  assert.isFalse(resolved, 'the page was never rendered');
  // Not a public path: rendered, private.
  const login = await ask('/login', { routeId: '/login' });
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
    const leaky = await run({ routes }, { routeId: '/' }, () => new Response('x', { headers: { 'set-cookie': 'a=b', 'cache-control': 'public, max-age=60' } })).response;
    assert.strictEqual(leaky.headers.get('cache-control'), 'private, no-store');
    assert.include(leaky.headers.get('vary') ?? '', 'Cookie');
    assert.match(logged.join('\n'), /A public route set a cookie: \//);
  } finally {
    console.error = original;
  }
  const missing = await run({ routes }, { routeId: '/' }, () => new Response('x', { status: 404, headers: { 'cache-control': 'public, max-age=60' } })).response;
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

test('a public URL served by another route is private: no public presentation, noindex, no-store, Vary', async () => {
  const routes = defineRoutes({ public: ['/', { id: 'post', path: '/blog/[slug]' }, '/items/[id=int]'], localized: { locales: ['en', 'de'] } });
  const visitor = { cookies: { tz: 'Europe/Berlin', PARAGLIDE_LOCALE: 'de' }, headers: { 'accept-language': 'de' } };
  let markupVisibility: string | undefined;
  const options = { routes, pageMarkup: (_event: RequestEvent, context: { visibility: string }) => ((markupVisibility = context.visibility), undefined) };
  // reroute maps /en/blog/new to /blog/new, which SvelteKit serves with the private route.
  const draft = await run(options, { url: 'https://app.example/en/blog/new', routeId: '/blog/new', ...visitor }).response;
  assert.strictEqual(draft.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.strictEqual(draft.headers.get('cache-control'), 'private, no-store');
  assert.strictEqual(draft.headers.get('vary'), 'Cookie, Accept-Language');
  assert.strictEqual(draft.headers.get('x-resolved-timezone'), 'Europe/Berlin', 'the visitor presentation of a private page');
  assert.include(await draft.text(), 'name="robots"');
  assert.strictEqual(markupVisibility, 'private');
  const post = await run(options, { url: 'https://app.example/en/blog/first', routeId: '/(public)/blog/[slug]', ...visitor }).response;
  assert.isNull(post.headers.get('x-robots-tag'));
  assert.strictEqual(markupVisibility, 'public');
  // The int matcher refused abc: no route, a 404 that is private.
  const item = await run({ routes }, { url: 'https://app.example/en/items/abc', routeId: null }, () => new Response('x', { status: 404 })).response;
  assert.strictEqual(item.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('an unprefixed path served by a private route is rendered, not redirected', async () => {
  const blog = defineRoutes({ public: ['/', { id: 'post', path: '/blog/[slug]' }], localized: { locales: ['en', 'de'] } });
  const cms = defineRoutes({ public: ['/', '/[page]'], localized: { locales: ['en', 'de'] } });
  const cases: [ReturnType<typeof defineRoutes>, string, string | null][] = [
    [blog, '/blog/new', '/blog/new'],
    [cms, '/login', '/login'],
    [cms, '/account', '/(app)/account'],
    [cms, '/health', '/health'],
    [cms, '/unknown/deep', null],
  ];
  for (const [routes, path, routeId] of cases) {
    const answer = await run({ routes }, { url: `https://app.example${path}`, routeId }, () => new Response('x')).response;
    assert.strictEqual(answer.status, 200, path);
    assert.isNull(answer.headers.get('location'), path);
    assert.strictEqual(answer.headers.get('x-robots-tag'), 'noindex, nofollow', path);
  }
  const page = await run({ routes: cms }, { url: 'https://app.example/about', routeId: '/(site)/[page]' }).response;
  assert.deepEqual([page.status, page.headers.get('location')], [307, '/en/about']);
});

test('pageMarkup on a public route sees the URL and the presentation, nothing from the visitor', async () => {
  const routes = defineRoutes({ public: ['/'] });
  let seen: RequestEvent | undefined;
  const failures: string[] = [];
  const pageMarkup = (event: RequestEvent) => {
    seen = event;
    for (const use of [() => event.getClientAddress(), () => event.fetch('/x'), () => event.setHeaders({ a: 'b' }), () => event.cookies.set('a', 'b', { path: '/' })]) {
      try {
        use();
      } catch (error) {
        failures.push((error as Error).message);
      }
    }
    return { attributes: `data-a11y="${event.cookies.get('a11y') ?? 'default'}"` };
  };
  const answer = await run({ routes, pageMarkup }, { routeId: '/', cookies: { a11y: 'large' }, headers: { 'accept-language': 'de', 'user-agent': 'Visitor' }, locals: { user: 'Ada' } }).response;
  assert.include(await answer.text(), 'data-a11y="default"');
  assert.deepEqual(seen!.cookies.getAll(), []);
  assert.deepEqual([...seen!.request.headers], []);
  assert.deepEqual(Object.keys(seen!.locals), ['presentation']);
  assert.isUndefined(seen!.platform);
  assert.strictEqual(seen!.route.id, '/');
  assert.lengthOf(failures, 4);
  for (const failure of failures) assert.match(failure, /public route/);
  // A private page gets the event itself.
  const own = await run({ routes, pageMarkup: (event) => ({ attributes: `data-a11y="${event.cookies.get('a11y')}"` }) }, { url: 'https://app.example/account', routeId: '/account', cookies: { a11y: 'large' } }).response;
  assert.include(await own.text(), 'data-a11y="large"');
});

test('with Paraglide, a public route hands the middleware no cookie or language, and its own answer is never stored', async () => {
  const routes = defineRoutes({ public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  const visitor = { cookies: { PARAGLIDE_LOCALE: 'de', tz: 'Asia/Tokyo' }, headers: { 'accept-language': 'de' } };
  const seenHeaders: [string | null, string | null][] = [];
  const rendering = async (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) => {
    seenHeaders.push([request.headers.get('cookie'), request.headers.get('accept-language')]);
    return resolve({ request, locale: request.headers.get('cookie') ? 'de' : 'en' });
  };
  const { response, seen } = run({ routes, paraglide: { middleware: rendering } }, { url: 'https://app.example/en/pricing', routeId: '/pricing', ...visitor });
  const page = await response;
  assert.deepEqual(seenHeaders, [[null, null]]);
  assert.isNull(seen()!.request.headers.get('cookie'), 'the render gets the request without the visitor headers');
  assert.strictEqual(page.headers.get('content-language'), 'en');
  assert.strictEqual(page.headers.get('cache-control'), 'private, max-age=60');
  assert.isNull(page.headers.get('vary'));
  // A private route still gets the visitor's request.
  await run({ routes, paraglide: { middleware: rendering } }, { url: 'https://app.example/account', routeId: '/account', ...visitor }).response;
  assert.deepEqual(seenHeaders[1], ['PARAGLIDE_LOCALE=de; tz=Asia%2FTokyo', 'de']);
  // An answer of the middleware itself on a public path.
  const redirecting = async () => new Response(null, { status: 307, headers: { location: '/de/preise', 'cache-control': 'public, max-age=600' } });
  const answer = await run({ routes, paraglide: { middleware: redirecting } }, { url: 'https://app.example/en/pricing', routeId: '/pricing', ...visitor }).response;
  assert.strictEqual(answer.status, 307);
  assert.strictEqual(answer.headers.get('cache-control'), 'private, no-store');
  assert.strictEqual(answer.headers.get('vary'), 'Cookie, Accept-Language');
});

test('with Paraglide, the route gets the signal of the original request, whether the copy keeps or changes the URL', async () => {
  const routes = defineRoutes({ public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  // Paraglide copies the request with `new Request(request.clone())`, a signal that follows the original only weakly.
  const copying = (url?: string) => async (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) =>
    resolve({ request: url ? new Request(new URL(url, request.url), request.clone()) : new Request(request.clone()), locale: 'en' });
  const cases: [string, string, string | undefined][] = [
    ['https://app.example/account', '/account', undefined],
    ['https://app.example/de/account', '/account', '/account'],
    ['https://app.example/en/pricing', '/pricing', undefined],
    ['https://app.example/en/pricing', '/pricing', '/pricing'],
  ];
  for (const [url, routeId, rewrite] of cases) {
    const controller = new AbortController();
    const base = requestEvent({ url, routeId, cookies: { PARAGLIDE_LOCALE: 'de' } });
    const event = { ...base, request: new Request(base.request, { signal: controller.signal }) };
    let seen: Request | undefined;
    await createHandle({ config, routes, paraglide: { middleware: copying(rewrite) } })({ event, resolve: async (inner) => ((seen = inner.request), new Response('x')) });
    assert.notStrictEqual(seen, event.request, `${url}: the route gets the copy`);
    assert.strictEqual(seen!.signal, event.request.signal, `${url}: the signal is the original's`);
    if (rewrite) assert.strictEqual(new URL(seen!.url).pathname, rewrite);
    if (routeId === '/pricing') assert.isNull(seen!.headers.get('cookie'), `${url}: a public route still sees no cookie`);
    controller.abort();
    assert.isTrue(seen!.signal.aborted, `${url}: a disconnect aborts the route's signal`);
  }
});

test('a public response with a CSP nonce is never shared-cacheable, and the downgrade is logged', async () => {
  const routes = defineRoutes({ public: ['/'] });
  const original = console.error;
  const logged: string[] = [];
  console.error = (message: string) => void logged.push(String(message));
  const nonce = { 'content-security-policy': "script-src 'self' 'nonce-abc'" };
  try {
    const shared = await run({ routes, publicCacheControl: 'public, max-age=300' }, { routeId: '/' }, () => new Response('x', { headers: nonce })).response;
    assert.strictEqual(shared.headers.get('cache-control'), 'private, no-store');
    assert.match(logged.join('\n'), /CSP nonce was shared-cacheable \(public, max-age=300\)/);
    const own = await run({ routes }, { routeId: '/' }, () => new Response('x', { headers: { ...nonce, 'cache-control': 's-maxage=60' } })).response;
    assert.strictEqual(own.headers.get('cache-control'), 'private, no-store');
    logged.length = 0;
    const fine = await run({ routes }, { routeId: '/' }, () => new Response('x', { headers: nonce })).response;
    assert.strictEqual(fine.headers.get('cache-control'), 'private, max-age=60');
    const hashed = await run({ routes, publicCacheControl: 'public, max-age=300' }, { routeId: '/' }, () => new Response('x', { headers: { 'content-security-policy': "script-src 'self' 'sha256-x'" } })).response;
    assert.strictEqual(hashed.headers.get('cache-control'), 'public, max-age=300', 'a hash is the same for every visitor');
    assert.deepEqual(logged, []);
  } finally {
    console.error = original;
  }
});

test('an answer that must not be stored carries no header a CDN or an old cache reads instead of Cache-Control', async () => {
  const routes = defineRoutes({ public: ['/'] });
  const targeted = { 'CDN-Cache-Control': 'max-age=600', 'Cloudflare-CDN-Cache-Control': 'max-age=600', 'Surrogate-Control': 'max-age=600', 'X-Accel-Expires': '600', 'Edge-Control': 'max-age=600', 'X-LiteSpeed-Cache-Control': 'public,max-age=600', Expires: 'Wed, 21 Oct 2099 07:28:00 GMT' };
  const names = Object.keys(targeted);
  const original = console.error;
  const logged: string[] = [];
  console.error = (message: string) => void logged.push(String(message));
  const left = async (routeId: string, headers: Record<string, string>, status = 200) => {
    const answer = await run({ routes }, { routeId, url: `https://app.example${routeId}` }, () => new Response('x', { status, headers })).response;
    return { cache: answer.headers.get('cache-control'), kept: names.filter((name) => answer.headers.has(name)) };
  };
  try {
    const never = { cache: 'private, no-store', kept: [] };
    assert.deepEqual(await left('/orders', targeted), never, 'a private page');
    assert.deepEqual(await left('/', targeted, 404), never, 'an error');
    assert.deepEqual(await left('/', { ...targeted, 'set-cookie': 'a=1' }), never, 'an answer that sets a cookie');
    assert.deepEqual(await left('/', { ...targeted, 'cache-control': 'public, max-age=60' }), { cache: 'public, max-age=60', kept: names }, 'a public page keeps its own');

    logged.length = 0;
    const nonce = { 'content-security-policy': "script-src 'nonce-abc'" };
    for (const name of names.filter((candidate) => candidate !== 'Expires')) {
      assert.deepEqual(await left('/', { ...nonce, [name]: targeted[name as keyof typeof targeted] }), never, name);
      assert.include(logged.pop()!, `shared-cacheable (${name.toLowerCase()}: ${targeted[name as keyof typeof targeted]})`);
    }
    for (const [name, value] of [['CDN-Cache-Control', 'no-store'], ['X-Accel-Expires', '0'], ['Surrogate-Control', 'private']] as const) {
      assert.deepEqual(await left('/', { ...nonce, [name]: value }), { cache: 'private, max-age=60', kept: [name] });
    }
    assert.deepEqual(logged, []);
  } finally {
    console.error = original;
  }
});

test('the account language found while the page loads decides the same render, and a parallel render keeps its own', async () => {
  const browserGerman = { cookies: { PARAGLIDE_LOCALE: 'de', tz: 'Europe/Berlin' }, headers: { 'accept-language': 'de' } };
  const message = (event: RequestEvent) => ((event.locals as HandleLocals).presentation!.locale === 'en' ? 'Orders' : 'Bestellungen');
  // The anonymous render reads its presentation only after the signed-in one adopted English: a shared (module-level)
  // adoption would reach it.
  let adopted!: () => void;
  const afterAdoption = new Promise<void>((resolve) => (adopted = resolve));
  const signedIn = run({ presentation: { account: true } }, { url: 'https://app.example/orders', routeId: '/orders', ...browserGerman }, async (event, transform) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    adoptAccountPresentation(event, { locale: 'en', timeZone: 'America/New_York' });
    adopted();
    return new Response(transform(page.replace('<head>', `<head><p>${message(event)}</p>`)), { headers: { 'content-type': 'text/html' } });
  });
  const anonymous = run({ presentation: { account: true } }, { url: 'https://app.example/login', routeId: '/login', ...browserGerman }, async (event, transform) => {
    await afterAdoption;
    return new Response(transform(page.replace('<head>', `<head><p>${message(event)}</p>`)), { headers: { 'content-type': 'text/html' } });
  });
  const [mine, theirs] = await Promise.all([signedIn.response, anonymous.response]);
  assert.strictEqual(await mine.text(), '<html lang="en" data-timezone="America/New_York" ><head><p>Orders</p><meta name="robots" content="noindex, nofollow"></head></html>');
  assert.deepEqual([mine.headers.get('content-language'), mine.headers.get('x-resolved-locale'), mine.headers.get('x-resolved-timezone')], ['en', 'en', 'America/New_York']);
  assert.strictEqual(await theirs.text(), '<html lang="de" data-timezone="Europe/Berlin" ><head><p>Bestellungen</p><meta name="robots" content="noindex, nofollow"></head></html>');
  assert.deepEqual([theirs.headers.get('content-language'), theirs.headers.get('x-resolved-timezone')], ['de', 'Europe/Berlin']);
  assert.isUndefined((signedIn.event.locals as HandleLocals).adoptPresentation, 'the hook ends with the render');
});

test('account adoption is off by default, never on a public page, and ignores a language or zone outside the configuration', async () => {
  const visitor = { cookies: { PARAGLIDE_LOCALE: 'de' } };
  const adopt = (preferred: { locale?: string; timeZone?: string }) => async (event: RequestEvent, transform: (html: string) => string) => {
    adoptAccountPresentation(event, preferred);
    return new Response(transform(page), { headers: { 'content-type': 'text/html' } });
  };
  const off = await run({}, { url: 'https://app.example/orders', routeId: '/orders', ...visitor }, adopt({ locale: 'en' })).response;
  assert.strictEqual(off.headers.get('content-language'), 'de');
  const routes = defineRoutes({ public: ['/'] });
  const open = await run({ routes, presentation: { account: true } }, { routeId: '/', ...visitor }, adopt({ locale: 'de' })).response;
  assert.strictEqual(open.headers.get('content-language'), 'en', 'a public page renders from its URL alone');
  const foreign = await run({ presentation: { account: true } }, { url: 'https://app.example/orders', routeId: '/orders', ...visitor }, adopt({ locale: 'fr', timeZone: 'Not/AZone' })).response;
  assert.deepEqual([foreign.headers.get('content-language'), foreign.headers.get('x-resolved-timezone')], ['de', 'UTC']);
});

test('with crossOriginWrites a write from another origin reaches a listed path alone', async () => {
  const listed = '/auth/oidc/callback/apple';
  const send = async (crossOriginWrites: readonly string[] | undefined, init: TestRequestEventInit) => {
    const { response, seen } = run({ crossOriginWrites }, init, () => new Response('done'));
    const answer = await response;
    if (seen()) return answer.status;
    assert.strictEqual(answer.headers.get('cache-control'), 'private, no-store');
    const body = (await answer.json()) as { code: string; traceId: string };
    assert.strictEqual(body.traceId, answer.headers.get('x-trace-id'));
    return `${answer.status} ${body.code}`;
  };
  const refused = '403 Bff.CsrfRejected';
  const request = (method: string, origin: string | undefined, url = 'https://app.example/orders', contentType?: string): TestRequestEventInit => ({
    url,
    method,
    headers: { ...(origin === undefined ? {} : { origin }), ...(contentType ? { 'content-type': contentType } : {}) },
  });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND']) {
    for (const origin of ['https://elsewhere.example', 'https://appleid.apple.com', 'null', '', 'http://app.example', 'https://app.example:8443', 'https://app.example, https://app.example']) {
      for (const type of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=b', 'text/plain', 'application/json', undefined]) {
        assert.strictEqual(await send([listed], request(method, origin, undefined, type)), refused, `${method} ${origin} ${type}`);
        assert.strictEqual(await send(undefined, request(method, origin, undefined, type)), 200, 'without the option the handle checks no write');
      }
      assert.strictEqual(await send([], request(method, origin, `https://app.example${listed}`)), refused, 'an empty list takes none');
      assert.strictEqual(await send([listed], request(method, origin, `https://app.example${listed}?x=1`)), 200);
    }
    for (const origin of [undefined, 'https://app.example']) assert.strictEqual(await send([listed], request(method, origin)), 200);
  }
  for (const path of [`${listed}/`, `${listed}/x`, '/auth/oidc/callback', listed.toUpperCase(), `/x${listed}`]) assert.strictEqual(await send([listed], request('POST', 'https://appleid.apple.com', `https://app.example${path}`)), refused, path);
  const post = (entry: string, path: string) => send([entry], request('POST', 'https://appleid.apple.com', `https://app.example${path}`));
  // An encoded spelling is another path, and dot segments count as the path they resolve to.
  for (const path of ['/auth/oidc/callback/%61pple', '/auth/oidc%2fcallback/apple', '/auth%2Foidc/callback/apple', `${listed}/../google`, `${listed}/%2e%2e/google`, `${listed}/%2E%2E%2Fgoogle`, `${listed}%2f..`]) assert.strictEqual(await post(listed, path), refused, path);
  for (const path of ['/x/../auth/oidc/callback/apple', '/auth/oidc/callback/google/../apple', '/auth/oidc/callback/%2e%2e/callback/apple', '/auth/./oidc/callback/apple']) assert.strictEqual(await post(listed, path), 200, path);
  assert.strictEqual(await post('/r%C3%A9ponse', '/r\u00e9ponse'), 200, 'an entry is written as the browser sends it');
  // With a base path only the full path of the request counts.
  assert.strictEqual(await post(`/shop${listed}`, `/shop${listed}`), 200);
  assert.strictEqual(await post(`/shop${listed}`, listed), refused);
  assert.strictEqual(await post(listed, `/shop${listed}`), refused);
  for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.strictEqual(await send([], request(method, 'https://elsewhere.example')), 200);

  const handle = createHandle({ config, crossOriginWrites: [listed] });
  const passes = async (change: object) => (await handle({ event: Object.assign(requestEvent(request('POST', 'https://elsewhere.example')), change), resolve: async () => new Response('done') })).status;
  assert.strictEqual(await passes({ isSubRequest: true }), 200, 'the app calls itself with event.fetch');
  assert.strictEqual(await passes({ isRemoteRequest: true, url: new URL(`https://app.example${listed}`) }), 403, 'the path of a remote call comes from a header, so it opens nothing');

  for (const wrong of ['/x', ['x'], [''], ['/a?b'], ['/a#b'], ['//elsewhere.example/a'], ['/a/../b'], ['https://app.example/a'], [1], null]) {
    assert.throws(() => createHandle({ config, crossOriginWrites: wrong as never }), TypeError, /crossOriginWrites/);
  }
});

test('with crossOriginWrites the route of the own return addresses takes each of them and nothing else', async () => {
  const address = '0a1b2c3d'.repeat(8);
  const route = '/auth/external/return/[address]';
  const post = async (entries: readonly string[], path: string) =>
    (await run({ crossOriginWrites: entries }, { url: `https://app.example${path}`, method: 'POST', headers: { origin: 'https://login.example' } }, () => new Response('done')).response).status;
  for (const base of ['', '/api', '/shop/api']) {
    const entries = ['/auth/oidc/callback/apple', `${base}${route}`];
    const own = `${base}/auth/external/return/`;
    for (const path of [`${own}${address}`, `${own}${'f'.repeat(64)}`, `${own}${address}?x=1`, '/auth/oidc/callback/apple']) assert.strictEqual(await post(entries, path), 200, path);
    const refused = {
      '63 characters': own + address.slice(1),
      '65 characters': `${own}${address}0`,
      'no segment': own,
      'upper case': own + address.toUpperCase(),
      'not hexadecimal': `${own}g${address.slice(1)}`,
      'a further segment': `${own}${address}/x`,
      'a trailing slash': `${own}${address}/`,
      'an encoded character': own + address.replace('a', '%61'),
      'an encoded slash': `${base}/auth/external/return%2F${address}`,
      'an encoded line feed': `${own}${address}%0A`,
      'the route as it is written': `${base}${route}`,
      'the shared callback': `${base}/auth/external/callback`,
      'below the shared callback': `${base}/auth/external/callback/${address}`,
      'another prefix': `/x${own}${address}`,
      'the prefix in upper case': `${own.toUpperCase()}${address}`,
      'a segment before the route': `${base}/x/auth/external/return/${address}`,
    };
    for (const [label, path] of Object.entries(refused)) assert.strictEqual(await post(entries, path), 403, `${label}: ${path}`);
  }
  assert.strictEqual(await post([`/api${route}`], `/auth/external/return/${address}`), 403, 'without the base path of the entry');
  assert.strictEqual(await post([`/auth/external/return/${address}`], `/auth/external/return/${address}`), 200, 'one address is an exact path');
  assert.strictEqual(await post([`/auth/external/return/${address}`], `/auth/external/return/${'f'.repeat(64)}`), 403);
  // No other bracket is a pattern: such an entry is an exact path, as before.
  for (const entry of ['/auth/oidc/callback/[provider]', '/auth/external/return/[id]', `${route}/x`, '/auth/external/return/[...address]']) {
    assert.strictEqual(await post([entry], entry.replace(/\[.*\]/, address)), 403, entry);
    assert.strictEqual(await post([entry], entry), 200, entry);
  }
  for (const wrong of [`api${route}`, `https://app.example${route}`, `/a/..${route}`, `${route}?x`]) assert.throws(() => createHandle({ config, crossOriginWrites: [wrong] }), TypeError, /crossOriginWrites/);
});

// The security headers of an application, which must not reach a file.
const fileHeaders = {
  'accept-ranges': 'none',
  'cache-control': 'private, no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};
const own = {
  'Content-Security-Policy': "default-src 'self'",
  'content-type': 'text/html',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': null,
  'Cache-Control': 'public, max-age=60',
  'CDN-Cache-Control': 'max-age=60',
  'Strict-Transport-Security': 'max-age=86400',
};
const pngFile = () => {
  const headers = new Headers();
  return fileResponse({ status: 200, data: null, headers, upstreamHeaders: headers, location: null, etag: null, file: { body: new Response('abc').body!, contentType: 'image/png', contentDisposition: 'attachment; filename="a.png"', contentLength: 3 } }, { inline: true });
};
const throughHandle = (answer: Response, options: Partial<HandleOptions> = {}) => run({ securityHeaders: own, ...options }, { url: 'https://app.example/pictures/1', routeId: '/pictures/1' }, () => answer).response;

test('the headers of a file win over the policy of the handle, which adds its others', async () => {
  for (const routes of [undefined, defineRoutes({ public: ['/pictures/1'] })]) {
    const response = await throughHandle(pngFile(), { routes });
    const headers = Object.fromEntries(response.headers);
    for (const [name, value] of Object.entries({ ...fileHeaders, 'content-type': 'image/png', 'content-disposition': 'inline; filename="a.png"', 'content-length': '3' })) assert.strictEqual(headers[name], value, name);
    assert.deepEqual([headers['strict-transport-security'], headers['x-frame-options'], headers['referrer-policy']], ['max-age=86400', 'DENY', 'same-origin']);
    assert.match(headers['x-trace-id']!, /^[0-9a-f]{32}$/);
    assert.notProperty(headers, 'cdn-cache-control');
    assert.strictEqual(await response.text(), 'abc');
  }
});

test('an answer that only resembles a file gets the policy of the handle', async () => {
  const reference = Object.fromEntries((await throughHandle(new Response('abc'))).headers);
  for (const name of Object.keys(fileHeaders)) {
    for (const change of ['delete', 'other']) {
      const almost = pngFile();
      if (change === 'delete') almost.headers.delete(name);
      else almost.headers.set(name, `${almost.headers.get(name)} `.repeat(2).trim());
      const headers = Object.fromEntries((await throughHandle(almost)).headers);
      assert.strictEqual(headers['content-security-policy'], "default-src 'self'", `${change} ${name}`);
      assert.strictEqual(headers['cross-origin-resource-policy'], 'cross-origin');
      assert.notProperty(headers, 'x-content-type-options');
      assert.strictEqual(headers['cache-control'], reference['cache-control']);
    }
  }
});
