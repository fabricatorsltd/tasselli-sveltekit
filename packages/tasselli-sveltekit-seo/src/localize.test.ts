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

// What SvelteKit does for a site whose only routes are the public ones: reroute, then match a route (or none).
const servedRoute = (table: typeof routes, path: string) => {
  const url = new URL(`https://app.example${path}`);
  return { id: matchPublicPath(table, reroute(table)({ url }) ?? url.pathname)?.route.pattern ?? null };
};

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
  assert.strictEqual(to('/de/preisliste'), '/pricing', 'an alias is routed too, so its route proves the redirect');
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

test('an unprefixed public path is redirected temporarily and privately to the negotiated locale', () => {
  const answer = (path: string, choice = {}) => publicRedirect(routes, { url: new URL(`https://app.example${path}`), route: servedRoute(routes, path.split('?')[0]!), ...choice });
  const pricing = answer('/pricing?ref=a', { acceptLanguage: 'de' })!;
  assert.deepEqual([pricing.status, pricing.headers.get('location')], [307, '/de/preise?ref=a']);
  assert.strictEqual(pricing.headers.get('cache-control'), 'private, no-cache');
  assert.strictEqual(pricing.headers.get('vary'), 'Accept-Language, Cookie');
  assert.strictEqual(answer('/', { cookie: 'fr' })!.headers.get('location'), '/fr');
  assert.strictEqual(answer('/blog/x%20y', {})!.headers.get('location'), '/en/blog/x%20y');
  assert.strictEqual(answer('/docs/a/b', { acceptLanguage: 'de' })!.headers.get('location'), '/de/docs/a/b');
  for (const path of ['/login', '/api/state', '/preise', '/de/preise', '/de/unknown', '//pricing', '/robots.txt', '/de/pricing']) assert.strictEqual(answer(path), null, path);
  assert.strictEqual(publicRedirect(defineRoutes({ public: ['/'] }), { url: new URL('https://app.example/'), route: { id: '/' } }), null, 'not localized');
});

test('a redirect needs the route SvelteKit chose to be the public pattern', () => {
  const at = (table: typeof routes, path: string, id: string | null | undefined) =>
    publicRedirect(table, { url: new URL(`https://app.example${path}`), route: id === undefined ? undefined : { id }, acceptLanguage: 'de' });
  // A private route more specific than the public pattern.
  assert.strictEqual(at(routes, '/blog/new', '/blog/new'), null);
  assert.strictEqual(at(routes, '/blog/first', '/(public)/blog/[slug]')?.headers.get('location'), '/de/beitraege/first', 'route groups are ignored');
  // Unknown: no route, or no route given at all.
  assert.strictEqual(at(routes, '/pricing', null), null);
  assert.strictEqual(at(routes, '/pricing', undefined), null);
  // A content-managed catch-all page next to private routes.
  const cms = defineRoutes({ public: ['/', '/[page]'], localized: { locales: ['en', 'de'] } });
  for (const [path, id] of [['/login', '/login'], ['/account', '/(app)/account'], ['/health', '/health']] as const) assert.strictEqual(at(cms, path, id), null, path);
  const about = at(cms, '/about', '/(site)/[page]')!;
  assert.deepEqual([about.status, about.headers.get('location')], [307, '/de/about']);
  // A previous slug: proven by the route reroute maps it to.
  assert.strictEqual(at(routes, '/de/preisliste', '/pricing')?.status, 308);
  assert.strictEqual(at(routes, '/de/preisliste', '/[locale]/[...rest]'), null);
  assert.strictEqual(at(routes, '/de/preisliste', null), null);
});

test('a request is public only when SvelteKit serves it with the matched public pattern', () => {
  const policy = (path: string, id: string | null) => routePolicy(routes, { url: new URL(`https://app.example${path}`), route: { id } });
  assert.strictEqual(policy('/en/blog/first', '/(public)/blog/[slug]').visibility, 'public');
  assert.strictEqual(policy('/en/blog/new', '/blog/new').visibility, 'private', 'reroute sends /en/blog/new to a private route');
  assert.strictEqual(policy('/en/blog/new', null).visibility, 'private');
  assert.strictEqual(policy('/de/rechtliches/datenschutz', '/(public)/legal/privacy').visibility, 'public');
  assert.strictEqual(routePolicy(routes, new URL('https://app.example/en/blog/new')).visibility, 'public', 'a URL alone gives the shape only');
  const items = defineRoutes({ public: ['/items/[id=int]'], localized: { locales: ['en'] } });
  assert.strictEqual(reroute(items)({ url: new URL('https://app.example/en/items/abc') }), '/items/abc');
  assert.strictEqual(routePolicy(items, { url: new URL('https://app.example/en/items/abc'), route: { id: null } }).visibility, 'private', 'the int matcher refused the segment');
  assert.strictEqual(routePolicy(items, { url: new URL('https://app.example/en/items/42'), route: { id: '/items/[id=int]' } }).visibility, 'public');
  assert.strictEqual(routePolicy(items, { url: new URL('https://app.example/en/items/42'), route: { id: '/items/[id]' } }).visibility, 'private', 'another route, even if it looks alike');
});

test('a localized table with a content-managed /[page] and a translated route', () => {
  const cms = defineRoutes({ public: ['/[page]', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  const map = reroute(cms);
  const to = (path: string) => map({ url: new URL(`https://app.example${path}`) });
  assert.strictEqual(to('/en/about'), '/about', 'no //about for a route without a literal first segment');
  assert.strictEqual(to('/de/preise'), '/pricing', 'the translated slug ranks before /[page]');
  assert.strictEqual(to('/en/pricing'), '/pricing');
  assert.strictEqual(localizedPath(cms, '/[page]', 'de', { params: { page: 'kontakt' } }), '/de/kontakt');
  assert.strictEqual(localizedPath(defineRoutes({ public: ['/[page]'] }), '/[page]', null, { params: { page: 'about' } }), '/about');
  const policy = (path: string, id: string | null) => routePolicy(cms, { url: new URL(`https://app.example${path}`), route: { id } });
  assert.deepEqual([policy('/de/preise', '/(public)/pricing').id, policy('/de/preise', '/(public)/pricing').visibility], ['pricing', 'public']);
  assert.strictEqual(policy('/en/about', '/(public)/[page]').id, '/[page]');
  assert.strictEqual(policy('/de/pricing', '/(public)/pricing').visibility, 'private', '/de/pricing is /[page] in shape, served by the pricing route');
  assert.strictEqual(policy('/en/login', '/login').visibility, 'private');
  const aliased = defineRoutes({ public: ['/[page]', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' }, aliases: { de: 'preisliste' } }], localized: { locales: ['en', 'de'] } });
  assert.strictEqual(reroute(aliased)({ url: new URL('https://app.example/de/preisliste') }), '/pricing', 'a previous slug outranks /[page]');
  const redirect = publicRedirect(aliased, { url: new URL('https://app.example/de/preisliste'), route: { id: '/(public)/pricing' } });
  assert.deepEqual([redirect?.status, redirect?.headers.get('location')], [308, '/de/preise']);
});

test('an asset is public only when its route serves that exact path and is not a catch-all', () => {
  const assets = defineRoutes({ public: ['/'], localized: { locales: ['en', 'de'] }, assets: ['/robots.txt', '/en/llms.txt'] });
  const policy = (path: string, id: string | null) => routePolicy(assets, { url: new URL(`https://app.example${path}`), route: { id } }).visibility;
  assert.strictEqual(policy('/robots.txt', '/robots.txt'), 'public');
  assert.strictEqual(policy('/en/llms.txt', '/[locale]/llms.txt'), 'public');
  assert.strictEqual(policy('/en/llms.txt', '/[...rest]'), 'private');
  assert.strictEqual(policy('/en/llms.txt', '/[[locale]]/llms.txt'), 'private');
  assert.strictEqual(policy('/robots.txt', null), 'private');
  assert.strictEqual(policy('/robots.txt', '/sitemap.xml'), 'private');
  assert.strictEqual(policy('/robots.txt', '/(app)/[username]'), 'private', 'a private dynamic route');
  assert.strictEqual(policy('/en/llms.txt', '/[locale]/[file]'), 'private', 'the last segment must be the literal');
  assert.strictEqual(policy('/en/llms.txt', '/en/[file]'), 'private');
  assert.strictEqual(policy('/en/llms.txt', '/[locale=lang]/llms.txt'), 'public', 'a locale parameter may carry a matcher');
  const plain = defineRoutes({ public: ['/'], assets: ['/feeds/rss.xml'] });
  assert.strictEqual(routePolicy(plain, { url: new URL('https://app.example/feeds/rss.xml'), route: { id: '/[section]/rss.xml' } }).visibility, 'private', 'no locale slot without locales');
});

test('a previous slug answers 308 to the current URL, cacheable and independent of the visitor', () => {
  const answer = publicRedirect(routes, { url: new URL('https://app.example/de/preisliste/?a=1'), route: { id: '/pricing' }, cookie: 'fr', acceptLanguage: 'en' })!;
  assert.deepEqual([answer.status, answer.headers.get('location')], [308, '/de/preise?a=1']);
  assert.strictEqual(answer.headers.get('cache-control'), 'public, max-age=3600');
  assert.strictEqual(answer.headers.get('vary'), null);
  assert.strictEqual(publicRedirect(routes, { url: new URL('https://app.example/de/preise'), route: { id: '/pricing' } }), null, 'the current URL is not redirected');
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

test('slugMapCheck rejects a dynamic segment that covers a private path', () => {
  const blog = slugMapCheck(routes, { reserved: ['/blog/new', '/docs/internal'] });
  assert.deepEqual(blog, ['Route "post" (/blog/[slug]) covers the private path /blog/new.', 'Route "/docs/[...rest]" (/docs/[...rest]) covers the private path /docs/internal.']);
  const cms = defineRoutes({ public: ['/', '/[page]'], localized: { locales: ['en', 'de'] } });
  assert.deepEqual(slugMapCheck(cms, { reserved: ['/login', '/account', '/health'] }), [
    'Route "/[page]" (/[page]) covers the private path /login.',
    'Route "/[page]" (/[page]) covers the private path /account.',
    'Route "/[page]" (/[page]) covers the private path /health.',
  ]);
  assert.lengthOf(slugMapCheck(cms, { reserved: ['/account/settings'] }), 0, '/[page] has one segment');
  assert.lengthOf(slugMapCheck(defineRoutes({ public: ['/[[lang]]/x'] }), { reserved: ['/login'] }), 1, 'an optional segment covers too');
  assert.lengthOf(slugMapCheck(defineRoutes({ public: ['/items/[id=int]'] }), { reserved: ['/items/new'] }), 1, 'a matcher is not run, so it is counted as covering');
});
