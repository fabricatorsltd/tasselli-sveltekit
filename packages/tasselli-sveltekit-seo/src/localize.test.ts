import { assert, test } from 'vitest';
import { alternates, defineRoutes, localizedPath, matchPublicPath, negotiateLocale, publicRedirect, reroute, routePolicy, slugMapCheck } from './policy.ts';

// A message function shaped like a Paraglide one: (inputs, { locale }) => text.
const message = (table: Record<string, string>) => (_inputs?: unknown, options?: { locale?: string }) => table[options?.locale ?? 'en'] ?? 'site.missing_key';

const routes = defineRoutes({
  public: [
    '/',
    { id: 'pricing', path: '/pricing', slug: message({ en: 'pricing', de: 'preise', fr: 'tarifs' }), aliases: message({ en: '', de: 'preisliste, tarife', fr: '' }) },
    { id: 'post', path: '/blog/[slug]', slug: { en: 'blog', de: 'beitraege', fr: 'blog' } },
    { id: 'legal', path: '/(public)/legal/privacy', slug: { en: 'legal/privacy', de: 'rechtliches/datenschutz', fr: 'legal/confidentialite' } },
    '/docs/[...rest]',
  ],
  localized: { locales: ['en', 'de', 'fr'] },
  assets: ['/robots.txt', '/sitemap.xml'],
});

test('localized paths translate the leading segments and keep the rest', () => {
  assert.strictEqual(localizedPath(routes, '/', 'de'), '/de');
  assert.strictEqual(localizedPath(routes, 'pricing', 'en'), '/en/pricing');
  assert.strictEqual(localizedPath(routes, 'pricing', 'de'), '/de/preise');
  assert.strictEqual(localizedPath(routes, 'post', 'de', { params: { slug: 'erster beitrag' } }), '/de/beitraege/erster%20beitrag');
  assert.strictEqual(localizedPath(routes, 'legal', 'de'), '/de/rechtliches/datenschutz');
  assert.strictEqual(localizedPath(routes, '/docs/[...rest]', 'de', { params: { rest: 'setup/install' } }), '/de/docs/setup/install');
  assert.strictEqual(localizedPath(routes, '/docs/[...rest]', 'fr'), '/fr/docs');
  assert.throws(() => localizedPath(routes, 'post', 'de'), /needs the parameter "slug"/);
  assert.throws(() => localizedPath(routes, 'nope', 'de'), /No public route/);
  assert.throws(() => localizedPath(routes, 'pricing', 'it'), /not one of the locales/);
  const plain = defineRoutes({ public: ['/', { id: 'a', path: '/a/[x]' }] });
  assert.strictEqual(localizedPath(plain, '/'), '/');
  assert.strictEqual(localizedPath(plain, 'a', undefined, { params: { x: '1' } }), '/a/1');
  assert.throws(() => localizedPath(plain, 'a', 'en', { params: { x: '1' } }), /not localized/);
});

test('every member of an hreflang set lists all the others and itself, plus x-default', () => {
  const sets = new Map<string, string>();
  const id = 'post';
  const options = { origin: 'https://app.example', params: { slug: 'hello' } };
  const list = alternates(routes, id, options);
  assert.deepEqual(list, [
    { hreflang: 'en', href: 'https://app.example/en/blog/hello' },
    { hreflang: 'de', href: 'https://app.example/de/beitraege/hello' },
    { hreflang: 'fr', href: 'https://app.example/fr/blog/hello' },
    { hreflang: 'x-default', href: 'https://app.example/en/blog/hello' },
  ]);
  // Reciprocity: the policy of each member's URL maps back to the same route, and the set computed from its rest is the same.
  for (const { hreflang, href } of list.filter((entry) => entry.hreflang !== 'x-default')) {
    const policy = routePolicy(routes, new URL(href));
    assert.strictEqual(policy.id, id);
    assert.strictEqual(policy.locale, hreflang);
    sets.set(hreflang, JSON.stringify(alternates(routes, id, { origin: 'https://app.example', rest: policy.rest })));
  }
  assert.strictEqual(new Set(sets.values()).size, 1);
  assert.deepEqual(alternates(routes, 'pricing', { locales: ['de', 'fr'] }).map((entry) => entry.hreflang), ['de', 'fr', 'x-default']);
  assert.strictEqual(alternates(routes, 'pricing', { locales: ['de', 'fr'] }).at(-1)!.href, '/de/preise', 'x-default falls back to the first available');
  assert.deepEqual(alternates(defineRoutes({ public: ['/'] }), '/'), []);
  assert.throws(() => alternates(routes, 'pricing', { locales: ['it'] }), /not one of the locales/);
  assert.throws(() => alternates(routes, 'pricing', { locales: [] }), /at least one locale/);
  assert.throws(() => alternates(routes, 'pricing', { origin: 'https://app.example/path' }), /origin/);
});

test('policy matches the translated slug of the locale and nothing else', () => {
  const cases: [string, string | null, string | null, boolean][] = [
    ['/de/preise', 'pricing', 'de', false],
    ['/en/pricing', 'pricing', 'en', false],
    ['/de/pricing', null, null, false],
    ['/en/preise', null, null, false],
    ['/de/preisliste', 'pricing', 'de', true],
    ['/de/tarife/', 'pricing', 'de', true],
    ['/en/preisliste', null, null, false],
    ['/de/beitraege/erster-beitrag', 'post', 'de', false],
    ['/de/blog/erster-beitrag', null, null, false],
    ['/de/rechtliches/datenschutz', 'legal', 'de', false],
    ['/de/rechtliches', null, null, false],
    ['/preise', null, null, false],
    ['/pricing', null, null, false],
    ['/de/docs/a/b', '/docs/[...rest]', 'de', false],
    ['/robots.txt', '/robots.txt', null, false],
    ['/de/robots.txt', null, null, false],
  ];
  for (const [path, id, locale, alias] of cases) {
    const policy = routePolicy(routes, path);
    assert.deepEqual([policy.id, policy.locale, policy.alias], [id, locale, alias], path);
    assert.strictEqual(policy.visibility, id ? 'public' : 'private', path);
  }
  assert.strictEqual(routePolicy(routes, '/de/beitraege/a%2Fb').rest, '/a%2Fb', 'the rest keeps the encoding as sent');
  assert.deepEqual(matchPublicPath(routes, '/blog/x')?.route.id, 'post');
  assert.strictEqual(matchPublicPath(routes, '/de/preise'), null);
  assert.strictEqual(matchPublicPath(routes, '/api/x'), null);
});

test('reroute maps a localized path to the route that serves it', () => {
  const map = reroute(routes);
  const to = (path: string) => map({ url: new URL(`https://app.example${path}?x=1`) });
  assert.strictEqual(to('/de/preise'), '/pricing');
  assert.strictEqual(to('/de'), '/');
  assert.strictEqual(to('/en/blog/x'), '/blog/x');
  assert.strictEqual(to('/de/beitraege/x'), '/blog/x');
  assert.strictEqual(to('/de/rechtliches/datenschutz'), '/legal/privacy');
  assert.strictEqual(to('/de/docs/a/b'), '/docs/a/b');
  assert.strictEqual(to('/de/preisliste'), undefined, 'an alias is answered by the redirect, not routed');
  assert.strictEqual(to('/de/account'), undefined);
  assert.strictEqual(to('/api/state'), undefined);
});

test('the locale is negotiated from the cookie, then Accept-Language, then the base locale', () => {
  assert.strictEqual(negotiateLocale(routes, { cookie: 'de' }), 'de');
  assert.strictEqual(negotiateLocale(routes, { cookie: 'xx', acceptLanguage: 'fr' }), 'fr');
  assert.strictEqual(negotiateLocale(routes, { acceptLanguage: 'de-AT,de;q=0.9,en;q=0.8' }), 'de');
  assert.strictEqual(negotiateLocale(routes, { acceptLanguage: 'it;q=1, fr;q=0.5, en;q=0.4' }), 'fr');
  assert.strictEqual(negotiateLocale(routes, { acceptLanguage: 'en;q=0, de;q=0.1' }), 'de', 'q=0 is refused');
  assert.strictEqual(negotiateLocale(routes, { acceptLanguage: '*, it' }), 'en');
  assert.strictEqual(negotiateLocale(routes, {}), 'en');
  assert.strictEqual(negotiateLocale(routes, { acceptLanguage: 'DE-ch' }), 'de');
  const regional = defineRoutes({ public: ['/'], localized: { locales: ['pt-BR', 'en'], baseLocale: 'en' } });
  assert.strictEqual(negotiateLocale(regional, { acceptLanguage: 'pt-PT' }), 'pt-BR');
  assert.strictEqual(negotiateLocale(regional, { acceptLanguage: 'pt-br' }), 'pt-BR');
  assert.throws(() => negotiateLocale(defineRoutes(), {}), /not localized/);
});

test('an unprefixed public path is redirected, privately, to the negotiated locale', () => {
  const answer = (path: string, choice = {}) => publicRedirect(routes, { url: new URL(`https://app.example${path}`), ...choice });
  const pricing = answer('/pricing?ref=a', { acceptLanguage: 'de' })!;
  assert.deepEqual([pricing.status, pricing.headers.get('location')], [308, '/de/preise?ref=a']);
  assert.strictEqual(pricing.headers.get('cache-control'), 'private');
  assert.strictEqual(pricing.headers.get('vary'), 'Accept-Language, Cookie');
  assert.strictEqual(answer('/', { cookie: 'fr' })!.headers.get('location'), '/fr');
  assert.strictEqual(answer('/blog/x%20y', {})!.headers.get('location'), '/en/blog/x%20y');
  assert.strictEqual(answer('/docs/a/b', { acceptLanguage: 'de' })!.headers.get('location'), '/de/docs/a/b');
  for (const path of ['/login', '/api/state', '/preise', '/de/preise', '/de/unknown', '//pricing', '/robots.txt', '/de/pricing']) assert.strictEqual(answer(path), null, path);
  assert.strictEqual(publicRedirect(defineRoutes({ public: ['/'] }), { url: new URL('https://app.example/') }), null, 'not localized');
});

test('a previous slug answers 308 to the current URL, cacheable and independent of the visitor', () => {
  const answer = publicRedirect(routes, { url: new URL('https://app.example/de/preisliste/?a=1'), cookie: 'fr', acceptLanguage: 'en' })!;
  assert.deepEqual([answer.status, answer.headers.get('location')], [308, '/de/preise?a=1']);
  assert.strictEqual(answer.headers.get('cache-control'), 'public, max-age=3600');
  assert.strictEqual(answer.headers.get('vary'), null);
  assert.strictEqual(publicRedirect(routes, { url: new URL('https://app.example/de/preise') }), null, 'the current URL is not redirected');
});

test('the slug map is validated at definition', () => {
  const bad = (entry: object, localized = { locales: ['en', 'de'] }) => () => defineRoutes({ public: [entry as never], localized });
  assert.throws(bad({ path: '/a', slug: { en: 'a', de: 'Preise' } }), /lowercase/);
  assert.throws(bad({ path: '/a', slug: { en: 'a', de: 'a b' } }), /lowercase/);
  assert.throws(bad({ path: '/a', slug: { en: 'a', de: 'a--b' } }), /lowercase/);
  assert.throws(bad({ path: '/a', slug: { en: 'a', de: '/x' } }), /lowercase/);
  assert.throws(bad({ path: '/a', slug: { en: 'a' } }), /has no value/);
  assert.throws(bad({ path: '/a', slug: message({ en: 'a', de: '' }) }), /lowercase/);
  assert.throws(bad({ path: '/a', slug: message({ en: 'a' }) }), /lowercase/, 'a missing catalog key is not a slug');
  assert.throws(bad({ path: '/[x]', slug: { en: 'a', de: 'b' } }), /no leading literal segment/);
  assert.throws(bad({ path: '/a', aliases: { en: 'b' } }), /aliases without a slug/);
  assert.throws(() => defineRoutes({ public: [{ path: '/a', slug: { en: 'a' } }] }), /not localized/);
  assert.throws(() => defineRoutes({ public: ['/a', { id: 'a', path: '/b' }, { id: 'a', path: '/c' }] }), /ids contain duplicates/);
  assert.throws(() => defineRoutes({ public: [{ id: 'x y', path: '/a' }] }), /without whitespace/);
  assert.throws(() => defineRoutes({ public: ['/a'], localized: { locales: ['en'], baseLocale: 'de' } }), /baseLocale/);
  assert.throws(() => defineRoutes({ assets: ['/api/x'] }), /API base/);
  assert.throws(() => defineRoutes({ assets: ['sitemap.xml'] }), /exact path/);
});

test('two routes cannot share a slug in a locale, and an alias cannot shadow a route', () => {
  const localized = { locales: ['en', 'de'] };
  assert.throws(
    () => defineRoutes({ public: [{ id: 'a', path: '/a', slug: { en: 'a', de: 'info' } }, { id: 'b', path: '/b', slug: { en: 'b', de: 'info' } }], localized }),
    /"de".*collides/,
  );
  assert.throws(
    () => defineRoutes({ public: [{ id: 'a', path: '/a', slug: { en: 'a', de: 'info' } }, { id: 'b', path: '/info' }], localized }),
    /collides/,
    'a translated slug against another route\'s literal path',
  );
  assert.throws(
    () => defineRoutes({ public: [{ id: 'a', path: '/a', slug: { en: 'a', de: 'x' }, aliases: { de: 'b' } }, '/b'], localized }),
    /An alias.*collides/,
  );
  assert.throws(() => defineRoutes({ public: [{ id: 'a', path: '/a', slug: { en: 'a', de: 'x' }, aliases: { de: 'x' } }], localized }), /collides/);
  // Different tails under one slug are fine: they are different URLs.
  assert.doesNotThrow(() =>
    defineRoutes({ public: [{ id: 'a', path: '/docs', slug: { en: 'docs', de: 'doku' } }, { id: 'b', path: '/docs/[x]', slug: { en: 'docs', de: 'doku' } }], localized }),
  );
});

test('slugMapCheck also rejects a slug that starts with a private path', () => {
  assert.deepEqual(slugMapCheck(routes), []);
  assert.deepEqual(slugMapCheck(routes, { reserved: ['/account', '/login'] }), []);
  const problems = slugMapCheck(routes, { reserved: ['/preise', '/rechtliches/datenschutz'] });
  assert.lengthOf(problems, 2);
  assert.match(problems[0]!, /"de".*\/preise.*private path/);
});
