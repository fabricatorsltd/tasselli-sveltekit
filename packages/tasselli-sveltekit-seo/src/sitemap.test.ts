import { assert, test } from 'vitest';
import { defineRoutes } from './policy.ts';
import { sitemapHandler, type SitemapEntry } from './sitemap.ts';

const routes = defineRoutes({
  public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }, { id: 'post', path: '/blog/[slug]', slug: { en: 'blog', de: 'beitraege' } }],
  localized: { locales: ['en', 'de'] },
});
const event = (path = '/sitemap.xml') => ({ url: new URL(`https://app.example${path}`) });
const origin = 'https://app.example';
const locs = (xml: string) => [...xml.matchAll(/<url><loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);

test('static routes and dynamic entries list every locale with reciprocal xhtml alternates', async () => {
  async function* entries(): AsyncGenerator<SitemapEntry> {
    yield { path: '/blog/first', lastmod: new Date('2026-11-02T00:00:00Z') };
    yield { path: '/blog/zweite', lastmod: '2026-11-03', locales: ['de'] };
  }
  const response = await sitemapHandler({ routes, origin, entries })(event());
  assert.strictEqual(response.headers.get('content-type'), 'application/xml; charset=utf-8');
  const xml = await response.text();
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9" xmlns:xhtml="http:\/\/www.w3.org\/1999\/xhtml">/);
  assert.deepEqual(locs(xml), [
    'https://app.example/en',
    'https://app.example/de',
    'https://app.example/en/pricing',
    'https://app.example/de/preise',
    'https://app.example/en/blog/first',
    'https://app.example/de/beitraege/first',
    'https://app.example/de/beitraege/zweite',
  ]);
  assert.include(xml, '<lastmod>2026-11-02T00:00:00.000Z</lastmod>');
  assert.include(xml, '<lastmod>2026-11-03</lastmod>');
  // Every <url> lists every locale variant of its own set and itself.
  const blocks = xml.split('<url>').slice(1);
  const sets = new Map<string, Set<string>>();
  for (const block of blocks) {
    const loc = /<loc>([^<]+)<\/loc>/.exec(block)![1]!;
    const links = [...block.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)].map((m) => `${m[1]}=${m[2]}`);
    assert.include(links.map((l) => l.split('=')[1]), loc, 'a page lists itself');
    sets.set(loc, new Set(links));
  }
  const first = sets.get('https://app.example/en/blog/first')!;
  assert.deepEqual(sets.get('https://app.example/de/beitraege/first'), first, 'both members list the same set');
  assert.deepEqual([...sets.get('https://app.example/de/beitraege/zweite')!], ['de=https://app.example/de/beitraege/zweite', 'x-default=https://app.example/de/beitraege/zweite']);
});

test('a private path, a path under no public route and bad entries cannot be listed', async () => {
  const bad: unknown[] = [{ path: '/account' }, { path: '/api/state' }, { path: '/de/preise' }, { path: '/blog' }, { path: 'blog/x' }, { path: '/blog/x?y=1' }, { path: '/blog/x', lastmod: 'yesterday' }, { path: '/blog/x', lastmod: new Date(NaN) }, null];
  for (const entry of bad) {
    const handler = sitemapHandler({ routes, origin, entries: () => [entry as SitemapEntry] });
    let failed = false;
    await handler(event()).catch(() => (failed = true));
    assert.isTrue(failed, JSON.stringify(entry));
  }
  assert.throws(() => sitemapHandler({ routes: defineRoutes(), origin }), /public routes/);
});

test('entries are escaped and a static route repeated by the callback is listed once', async () => {
  const plain = defineRoutes({ public: ['/', '/docs/[...rest]'] });
  const xml = await (await sitemapHandler({ routes: plain, origin, entries: () => [{ path: '/' }, { path: "/docs/a&b'c" }] })(event())).text();
  assert.deepEqual(locs(xml), ['https://app.example/', "https://app.example/docs/a&amp;b&apos;c"]);
  assert.notInclude(xml, 'xhtml:link', 'no alternates without locales');
});

test('a dynamic entry repeated by the callback, in any spelling, is listed once', async () => {
  const entries = () => [{ path: '/blog/first' }, { path: '/blog/first/' }, { path: '/blog/fir%73t' }, { path: '/blog/second' }, { path: '/blog/first', locales: ['de'] }];
  const xml = await (await sitemapHandler({ routes, origin, entries })(event())).text();
  assert.deepEqual(locs(xml).filter((loc) => loc.includes('/blog/') || loc.includes('/beitraege/')), [
    'https://app.example/en/blog/first',
    'https://app.example/de/beitraege/first',
    'https://app.example/en/blog/second',
    'https://app.example/de/beitraege/second',
  ]);
});

test('a dot segment cannot turn an entry into a private URL', async () => {
  const docs = defineRoutes({ public: ['/', '/docs/[...rest]'], localized: { locales: ['en', 'de'] } });
  for (const path of ['/docs/../../account', '/docs/%2e%2e/%2e%2e/login', '/docs/%2E%2E/login', '/docs/./x', '/docs/.%2e/x']) {
    const handler = sitemapHandler({ routes: docs, origin, entries: () => [{ path }] });
    let failure: unknown;
    await handler(event()).catch((error: unknown) => (failure = error));
    assert.instanceOf(failure, TypeError, path);
  }
  const xml = await (await sitemapHandler({ routes: docs, origin, entries: () => [{ path: '/docs/a/..b' }] })(event())).text();
  assert.include(locs(xml), 'https://app.example/en/docs/a/..b');
});

test('above the limits the sitemap is an index and each part holds its share', async () => {
  const entries = () => Array.from({ length: 5 }, (_value, index) => ({ path: `/blog/p${index}` }));
  const handler = sitemapHandler({ routes: defineRoutes({ public: ['/', '/blog/[slug]'] }), origin, entries, maxUrls: 2 });
  const index = await (await handler(event())).text();
  assert.match(index, /<sitemapindex xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
  const parts = [...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(parts, [1, 2, 3].map((n) => `https://app.example/sitemap.xml?part=${n}`));
  const all: string[] = [];
  for (const [i, part] of parts.entries()) {
    const url = new URL(part!);
    const xml = await (await handler({ url })).text();
    assert.isAtMost(locs(xml).length, 2, `part ${i + 1}`);
    all.push(...locs(xml));
  }
  assert.deepEqual(all, ['https://app.example/', ...Array.from({ length: 5 }, (_v, i) => `https://app.example/blog/p${i}`)]);
  for (const part of ['0', '4', 'x', '01', '-1']) assert.strictEqual((await handler(event(`/sitemap.xml?part=${part}`))).status, 404, part);
});

test('the byte limit splits too, and one entry larger than the limit is an error', async () => {
  const entries = () => Array.from({ length: 4 }, (_value, index) => ({ path: `/blog/p${index}` }));
  const small = defineRoutes({ public: ['/blog/[slug]'] });
  const handler = sitemapHandler({ routes: small, origin, entries, maxBytes: 230 });
  const index = await (await handler(event())).text();
  assert.match(index, /sitemapindex/);
  for (const n of [1, 2, 3, 4]) {
    const xml = await (await handler(event(`/sitemap.xml?part=${n}`))).text();
    assert.isAtMost(new TextEncoder().encode(xml).length, 230);
  }
  await handler(event('/sitemap.xml?part=1'));
  let failed = false;
  await sitemapHandler({ routes: small, origin, entries, maxBytes: 150 })(event()).catch(() => (failed = true));
  assert.isTrue(failed);
  assert.throws(() => sitemapHandler({ routes: small, origin, entries, maxUrls: 50_001 })(event()), TypeError);
});

test('the origin may be read from the request, and must be an origin', async () => {
  const handler = sitemapHandler({ routes: defineRoutes({ public: ['/'] }), origin: () => 'https://other.example' });
  assert.deepEqual(locs(await (await handler(event())).text()), ['https://other.example/']);
  let failed = false;
  await sitemapHandler({ routes: defineRoutes({ public: ['/'] }), origin: 'https://app.example/x' })(event()).catch(() => (failed = true));
  assert.isTrue(failed);
});

test('an entry a more specific private route serves is dropped with the reserved list', async () => {
  const entries = () => [{ path: '/blog/first' }, { path: '/blog/new' }, { path: '/blog/n%65w' }];
  const xml = await (await sitemapHandler({ routes, origin, entries, reserved: ['/blog/new', '/login'] })(event())).text();
  assert.isFalse(locs(xml).some((loc) => loc.endsWith('/new')));
  assert.include(locs(xml), 'https://app.example/en/blog/first');
  const without = await (await sitemapHandler({ routes, origin, entries })(event())).text();
  assert.include(locs(without), 'https://app.example/en/blog/new', 'without the list the pattern alone decides');
});

test('many requests read the entries once, whatever the other parameters and the part asked', async () => {
  let reads = 0;
  async function* entries(): AsyncGenerator<SitemapEntry> {
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield { path: '/blog/first' };
  }
  const handler = sitemapHandler({ routes, origin, entries });
  const paths = ['/sitemap.xml', '/sitemap.xml?x=1', '/sitemap.xml?x=2', '/sitemap.xml?part=1', '/sitemap.xml?part=9999999'];
  const answers = await Promise.all(paths.map((path) => handler(event(path))));
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200, 404]);
  assert.strictEqual((await handler(event('/sitemap.xml?part=2'))).status, 404);
  assert.strictEqual(reads, 1);
});

test('a failed read is not kept, and does not fail the request that waited for it', async () => {
  let reads = 0;
  async function* entries(): AsyncGenerator<SitemapEntry> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (++reads === 1) throw new Error('database down');
    yield { path: '/blog/first' };
  }
  const handler = sitemapHandler({ routes, origin, entries });
  const first = handler(event());
  const second = handler(event());
  await first.then(
    () => assert.fail('the first read fails'),
    (error) => assert.strictEqual((error as Error).message, 'database down'),
  );
  assert.strictEqual((await second).status, 200);
  assert.strictEqual(reads, 2);
});
