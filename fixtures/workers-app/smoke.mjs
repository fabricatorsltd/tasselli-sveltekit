// Loads the adapter-cloudflare build in workerd (Miniflare) with the flags of the generated wrangler.json, where
// Node.js compatibility is off, and checks that the Kit modules work there.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
assert.ok(wrangler.compatibility_flags.includes('no_nodejs_compat') && wrangler.compatibility_flags.includes('no_nodejs_compat_v2'));
assert.ok(!wrangler.compatibility_flags.some((flag) => /^nodejs_compat/.test(flag)), 'Node.js compatibility must stay off');

// The adapter output is unbundled: every file is a module, with the entry first.
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({
  type: 'ESModule',
  path: join(workerDirectory, file),
}));

async function withWorker(bindings, run, serviceBindings = {}) {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules,
      modulesRoot: workerDirectory,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags,
      // An undefined value removes a variable of wrangler.json.
      bindings: Object.fromEntries(Object.entries({ ...wrangler.vars, ...bindings }).filter(([, value]) => value !== undefined)),
      serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), ...serviceBindings },
    }),
  );
  try {
    await run((path, init) => miniflare.dispatchFetch(`https://app.example${path}`, init));
  } finally {
    await miniflare.dispose();
  }
}

await withWorker({ FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x') }, async (request) => {
  const page = await request('/', { headers: { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de' } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.match(html, /<html lang="de" data-timezone="Europe\/Berlin" data-saturation="default"/);
  assert.match(html, /data-testid="released">01\.07\.2026, 14:00</, 'formatted in the request zone and locale');
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow', 'the home page is not declared public');
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);

  // A public page renders from its URL alone: the cookies are ignored, nothing varies on them and none is set.
  const aboutPreferences = encodeURIComponent(JSON.stringify({ textScale: 150, underlineLinks: true }));
  const about = await request('/about', { headers: { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; a11y=' + aboutPreferences, 'accept-language': 'de' } });
  const aboutHtml = await about.text();
  assert.equal(about.status, 200, aboutHtml);
  assert.match(aboutHtml, /<html lang="en" data-timezone="UTC" data-saturation="default"/);
  assert.match(aboutHtml, /data-underline-links="false"/, 'the accessibility cookie is not read on a public page');
  assert.match(aboutHtml, /style="--text-scale: 1; --font-sans: Fixture Sans, system-ui, sans-serif"/);
  assert.equal(about.headers.get('x-robots-tag'), null, 'the public page may be indexed');
  assert.doesNotMatch(aboutHtml, /name="robots"/);
  assert.equal(about.headers.get('vary'), null);
  assert.equal(about.headers.get('set-cookie'), null);
  assert.equal(about.headers.get('cache-control'), 'private, max-age=60');

  // Accessibility: the preferences of the request are in the first HTML, before any script runs.
  const preferences = encodeURIComponent(JSON.stringify({ textScale: 150, underlineLinks: true, colorScheme: 'dark', contrast: 'standard' }));
  const styled = await request('/', { headers: { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; a11y=' + preferences } });
  const first = await styled.text();
  assert.match(first, /<html lang="de" data-timezone="Europe\/Berlin" data-saturation="default"/);
  assert.match(first, /data-underline-links="true"/);
  assert.match(first, /data-color-scheme="dark" data-contrast="standard" data-theme="dark"/);
  assert.match(first, /style="--text-scale: 1\.5; --font-sans: Fixture Sans, system-ui, sans-serif"/);
  assert.match(first, /<link rel="preload" href="\/fonts\/fixture\.woff2" as="font" type="font\/woff2"/);
  const colors = first.indexOf('<style id="kit-accessibility-colors">');
  assert.ok(colors > 0 && colors < first.indexOf('</head>'), 'the colors are in the head, in the first HTML');
  assert.match(first, /:root:root\{--surface:dark-standard\}/);
  assert.doesNotMatch(first, /data-timezone="Europe\/Berlin" >/);
  const broken = await request('/', { headers: { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de; a11y=' + encodeURIComponent('{"textScale":130}') } });
  assert.doesNotMatch(await broken.text(), /data-saturation|kit-accessibility-colors/, 'invalid preferences leave the markup out; the browser applies them');

  // The UI primitives render in workerd through SvelteKit: labels, roles, the shift hint and the live regions are in the HTML.
  const ui = await request('/ui');
  const uiHtml = await ui.text();
  assert.equal(ui.status, 200, uiHtml);
  assert.match(uiHtml, /aria-haspopup="dialog"/);
  assert.match(uiHtml, /Hold Shift to skip this confirmation\./);
  assert.match(uiHtml, /<dialog[^>]*aria-labelledby/);
  assert.match(uiHtml, /role="table"/);
  assert.match(uiHtml, /role="alert"/);
  assert.match(uiHtml, /aria-live="polite"/);

  const health = await request('/health', { headers: { 'cf-ray': '8e4c2a7b9f1d3e5a-MXP', cookie: 'tz=Mars/Olympus' } });
  assert.equal(health.headers.get('x-robots-tag'), 'noindex, nofollow', 'an unlisted route is private');
  const body = await health.json();
  assert.equal(body.traceId, '7f4d481d0449352d75dab8efbda06c2e', 'the trusted cf-ray hashed with Web Crypto');
  assert.deepEqual(body.presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'fallback', timeZone: 'fallback' } });
  assert.equal(body.ceremonies, 32, 'createBff composes in workerd with the Tasselli ceremony table');
  const state = await request('/api/state');
  assert.equal(state.status, 503, 'no context store settings, no session');
  assert.equal((await state.json()).code, 'Bff.InvalidConfiguration');

  const order = await request('/api/orders/7', { headers: { cookie: 'tz=Europe/Berlin; session=browser', authorization: 'Bearer browser' } });
  assert.equal(order.status, 200);
  const sent = await order.json();
  assert.equal(sent.bffSecret, true, 'the BFF secret reached the backend through the send port');
  assert.equal(sent.timeZone, 'Europe/Berlin');
  assert.equal(sent.cookie, null, 'browser cookies never reach the backend');
  assert.equal(sent.authorization, null);
  assert.equal(order.headers.get('set-cookie'), null, 'upstream cookies are not forwarded');
  const missing = await request('/api/orders/404');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).traceId, '0af7651916cd43dd8448eb211c80319c', 'the backend trace id wins');
  assert.equal((await request('/api/orders/abc')).status, 404);

  const robots = await (await request('/robots.txt')).text();
  assert.match(robots, /^User-agent: \*\nDisallow: \/api\/\n/);
  assert.match(robots, /User-agent: GPTBot\n(?:User-agent: .+\n)*Disallow: \/\n/, 'training crawlers are denied');
  assert.match(robots, /\nSitemap: https:\/\/app\.example\/sitemap\.xml\n$/);
});

await withWorker({}, async (request) => {
  const response = await request('/api/orders/7');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', 'the 503 answer is private');
  const body = await response.json();
  assert.equal(body.code, 'Bff.InvalidConfiguration');
  assert.doesNotMatch(JSON.stringify(body), /FIXTURE_/, 'no configuration detail reaches the client');
  const page = await request('/');
  assert.equal(page.status, 503);
  assert.match(await page.text(), /<code>[0-9a-f]{32}<\/code>/, 'the error page shows the trace id');
});

// The backend reachable only through a service binding: no FIXTURE_BACKEND_ORIGIN at all.
const seen = [];
const backend = (request) => {
  seen.push({ url: request.url, origin: request.headers.get('origin'), secret: request.headers.get('x-bff-secret'), traceparent: request.headers.get('traceparent'), cookie: request.headers.get('cookie') });
  return Response.json({ isSuccess: true, value: { through: 'binding' }, error: null }, { headers: { location: 'https://backend.invalid/internal' } });
};
const bindingVars = { FIXTURE_BACKEND_ORIGIN: undefined, FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x') };
await withWorker(
  bindingVars,
  async (request) => {
    const order = await request('/api/private/7', { headers: { cookie: 'session=browser', origin: 'https://evil.example' } });
    assert.equal(order.status, 200, await order.clone().text());
    assert.deepEqual(await order.json(), { through: 'binding' });
    assert.equal(order.headers.get('location'), null, 'the binding origin never reaches the browser');
    assert.equal(seen.length, 1);
    assert.equal(new URL(seen[0].url).href, 'https://backend.invalid/orders/7', 'a reserved origin that never resolves');
    assert.equal(seen[0].origin, 'https://app.example', 'the public origin, never the browser one');
    assert.equal(seen[0].secret, 'fixture-secret-'.padEnd(40, 'x'));
    assert.match(seen[0].traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(seen[0].cookie, null);
    assert.equal((await request('/api/private/abc')).status, 404, 'the route allowlist still applies');
    assert.equal(seen.length, 1);
  },
  { BACKEND: backend },
);
await withWorker(bindingVars, async (request) => {
  const missing = await request('/api/private/7');
  assert.equal(missing.status, 503, 'a named binding that is not bound never falls back to the network');
  assert.equal((await missing.json()).code, 'Bff.InvalidConfiguration');
});
await withWorker({ ...bindingVars, FIXTURE_BACKEND_BINDING: undefined }, async (request) => {
  const neither = await request('/api/private/7');
  assert.equal(neither.status, 503, 'neither an origin nor a binding fails closed');
  assert.equal((await neither.json()).code, 'Bff.InvalidConfiguration');
});

console.log('workers fixture: smoke checks passed in workerd');
