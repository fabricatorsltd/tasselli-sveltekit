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

async function withWorker(bindings, run) {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules,
      modulesRoot: workerDirectory,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags,
      bindings: { ...wrangler.vars, ...bindings },
      serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }) },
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
  assert.match(html, /<html lang="de" data-timezone="Europe\/Berlin">/);
  assert.match(html, /data-testid="released">01\.07\.2026, 14:00</, 'formatted in the request zone and locale');
  assert.equal(page.headers.get('x-robots-tag'), null, 'the public page may be indexed');
  assert.doesNotMatch(html, /name="robots"/);

  const health = await request('/health', { headers: { 'cf-ray': '8e4c2a7b9f1d3e5a-MXP', cookie: 'tz=Mars/Olympus' } });
  assert.equal(health.headers.get('x-robots-tag'), 'noindex, nofollow', 'an unlisted route is private');
  const body = await health.json();
  assert.equal(body.traceId, '7f4d481d0449352d75dab8efbda06c2e', 'the trusted cf-ray hashed with Web Crypto');
  assert.deepEqual(body.presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'fallback', timeZone: 'fallback' } });

  const robots = await (await request('/robots.txt')).text();
  assert.match(robots, /^User-agent: \*\nDisallow: \/api\/\n/);
  assert.match(robots, /User-agent: GPTBot\n(?:User-agent: .+\n)*Disallow: \/\n/, 'training crawlers are denied');
  assert.match(robots, /\nSitemap: https:\/\/app\.example\/sitemap\.xml\n$/);
});

await withWorker({}, async (request) => {
  const response = await request('/health');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', 'the 503 answer is private');
  const body = await response.json();
  assert.equal(body.code, 'Bff.InvalidConfiguration');
  assert.doesNotMatch(JSON.stringify(body), /FIXTURE_/, 'no configuration detail reaches the client');
});

console.log('workers fixture: smoke checks passed in workerd');
