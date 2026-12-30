import { assert, test } from 'vitest';
import { defineRoutes, matchPublicPath, robotsHeaders, robotsMeta, routePolicy } from './policy.ts';
import { tailPath } from './table.ts';

const visibility = (routes: ReturnType<typeof defineRoutes>, path: string) => routePolicy(routes, path).visibility;

test('everything is private by default, including the root and the API', () => {
  const routes = defineRoutes();
  for (const path of ['/', '/login', '/api/state', '/robots.txt', '/anything/else']) assert.strictEqual(visibility(routes, path), 'private', path);
  assert.deepEqual(routePolicy(routes, '/'), { visibility: 'private', route: null, id: null, locale: null, alias: false, rest: '' });
});

test('public patterns follow SvelteKit route syntax', () => {
  const routes = defineRoutes({ public: ['/', '/pricing', '/blog/[slug]', '/docs/[...rest]', '/(marketing)/about', '/help/[[topic]]'] });
  const cases: [string, string | null][] = [
    ['/', '/'],
    ['/pricing', '/pricing'],
    ['/pricing/', '/pricing'],
    ['/blog/first-post', '/blog/[slug]'],
    ['/blog', null],
    ['/blog/a/b', null],
    ['/docs', '/docs/[...rest]'],
    ['/docs/setup/install', '/docs/[...rest]'],
    ['/about', '/(marketing)/about'],
    ['/help', '/help/[[topic]]'],
    ['/help/billing', '/help/[[topic]]'],
    ['/help/billing/more', null],
    ['/Pricing', null],
    ['//pricing', null],
    ['/pricing//', null],
    ['/account', null],
  ];
  for (const [path, route] of cases) {
    const policy = routePolicy(routes, path);
    assert.strictEqual(policy.route, route, path);
    assert.strictEqual(policy.visibility, route ? 'public' : 'private', path);
  }
  assert.strictEqual(routePolicy(routes, new URL('https://app.example/pricing?x=1')).route, '/pricing', 'a URL');
  assert.strictEqual(routePolicy(routes, { url: new URL('https://app.example/pricing'), route: { id: '/pricing' } }).route, '/pricing', 'a request event');
  assert.strictEqual(routePolicy(routes, { url: new URL('https://app.example/pricing') } as never).visibility, 'private', 'an event without a route is an unknown route');
});

test('route ids with matchers, inline parameters, escapes and non-ASCII literals', () => {
  // /[[lang=locale]]/home and /files/[...path=file] overlap (/files/home), so they go in separate tables.
  const routes = defineRoutes({ public: ['/items/[id=int]', '/files/[...path=file]', '/x-[a]-[b]', '/a[x+3a]b', '/café'] });
  const home = defineRoutes({ public: ['/[[lang=locale]]/home'] });
  const cases: [string, string | null][] = [
    ['/items/42', '/items/[id=int]'],
    ['/items/abc', '/items/[id=int]'],
    ['/files/a/b.txt', '/files/[...path=file]'],
    ['/x-one-two', '/x-[a]-[b]'],
    ['/x-one', null],
    ['/a:b', '/a[x+3a]b'],
    ['/caf%C3%A9', '/café'],
    ['/café', '/café'],
  ];
  for (const [path, route] of cases) assert.strictEqual(routePolicy(routes, path).route, route, path);
  for (const path of ['/de/home', '/home']) assert.strictEqual(routePolicy(home, path).route, '/[[lang=locale]]/home', path);
});

test('paths are decoded as SvelteKit decodes them; a path that does not decode is private', () => {
  const routes = defineRoutes({ public: ['/[...rest]', '/[first]/state'] });
  for (const path of ['/%61pi/state', '/%61%70%69', '/%61pi', new URL('http://x/%61pi/state').pathname]) {
    assert.strictEqual(visibility(routes, path), 'private', path);
  }
  assert.strictEqual(visibility(routes, '/%E0%A4%A'), 'private', 'malformed escape');
  assert.strictEqual(visibility(routes, '/%2561pi/state'), 'public', '%25 stays an escaped percent, as in SvelteKit');
});

test('no path under the API base and no unlisted path is ever public', () => {
  const routes = defineRoutes({ public: ['/', '/pricing', '/[[lang]]/docs/[...rest]', '/x-[a]', '/[slug]/state'] });
  const prefixes = ['/api', '/%61pi', '/%61%70%69', '/api/', '/api//', '/api/%2F', '/API'];
  const tails = ['', '/', '/state', '/a/b', '/../x', '?x=1'];
  for (const prefix of prefixes) {
    for (const tail of tails) {
      const path = new URL(`https://app.example${prefix}${tail}`).pathname;
      const decoded = path.split('%25').map(decodeURI).join('%25');
      if (decoded === '/api' || decoded.startsWith('/api/')) assert.strictEqual(visibility(routes, path), 'private', path);
    }
  }
  for (const path of ['/account', '/pricing/x', '/x', '/x-', '//pricing', '/de/doc', '/state']) assert.strictEqual(visibility(routes, path), 'private', path);
});

test('the API base is always private, even under a catch-all public route', () => {
  const routes = defineRoutes({ public: ['/[...rest]'] });
  assert.strictEqual(visibility(routes, '/anything'), 'public');
  for (const path of ['/api', '/api/', '/api/state']) assert.strictEqual(visibility(routes, path), 'private', path);
  assert.strictEqual(visibility(routes, '/apiary'), 'public', 'a prefix match is not the API');
  const custom = defineRoutes({ public: ['/[...rest]'], apiBase: '/bff' });
  assert.strictEqual(visibility(custom, '/bff/state'), 'private');
  assert.strictEqual(visibility(custom, '/api/state'), 'public');
});

test('localized public URLs need a locale prefix', () => {
  const routes = defineRoutes({ public: ['/', '/pricing'], localized: { locales: ['en', 'de'] } });
  assert.deepEqual(routePolicy(routes, '/de/pricing'), { visibility: 'public', route: '/pricing', id: '/pricing', locale: 'de', alias: false, rest: '' });
  assert.deepEqual(routePolicy(routes, '/en'), { visibility: 'public', route: '/', id: '/', locale: 'en', alias: false, rest: '' });
  for (const path of ['/pricing', '/', '/fr/pricing', '/de/account']) assert.strictEqual(visibility(routes, path), 'private', path);
});

test('invalid declarations throw at definition', () => {
  for (const config of [
    { public: ['pricing'] },
    { public: ['/a', '/a'] },
    { public: ['/blog/[slug'] },
    { public: ['/x/[a b]'] },
    { public: ['/x/(group)x'] },
    { default: 'public' as 'private' },
    { apiBase: 'api' },
    { apiBase: '/api/' },
    { localized: { locales: [] } },
    { localized: { locales: ['EN'] } },
  ]) {
    assert.throws(() => defineRoutes(config), TypeError, undefined, JSON.stringify(config));
  }
  assert.throws(() => routePolicy({ default: 'private', public: [], routes: [], locales: undefined, baseLocale: undefined, assets: [], apiBase: '/api' }, '/'), TypeError);
});

test('private routes get the robots header and meta tag; public routes get neither', () => {
  const routes = defineRoutes({ public: ['/'] });
  assert.deepEqual(robotsHeaders(routePolicy(routes, '/login')), { 'X-Robots-Tag': 'noindex, nofollow' });
  assert.strictEqual(robotsMeta(routePolicy(routes, '/login')), '<meta name="robots" content="noindex, nofollow">');
  assert.deepEqual(robotsHeaders(routePolicy(routes, '/')), {});
  assert.strictEqual(robotsMeta(routePolicy(routes, '/')), '');
});

test('a dot segment, raw or percent-encoded in any case, is never public and matches no public path', () => {
  const routes = defineRoutes({ public: ['/docs/[...rest]', '/blog/[slug]'] });
  for (const path of ['/docs/../account', '/docs/./x', '/docs/.', '/docs/%2e%2e/login', '/docs/%2E%2E/login', '/docs/.%2e/x', '/docs/%2e/x', '/blog/..', '/blog/%2e%2E']) {
    assert.strictEqual(visibility(routes, path), 'private', path);
    assert.isNull(matchPublicPath(routes, path), path);
  }
  assert.strictEqual(visibility(routes, '/docs/..x'), 'public', 'two dots inside a segment are a name');
  const blog = routes.routes.find((route) => route.id === '/blog/[slug]')!;
  const docs = routes.routes.find((route) => route.id === '/docs/[...rest]')!;
  for (const value of ['.', '..']) assert.throws(() => tailPath(blog, { slug: value }), /dot segment/, value);
  assert.throws(() => tailPath(docs, { rest: 'a/../../account' }), /dot segment/);
  assert.throws(() => tailPath(docs, { rest: ['a', '.'] }), /dot segment/);
  assert.strictEqual(tailPath(docs, { rest: 'a/..b' }), '/a/..b');
});

test('overlapping public patterns match in SvelteKit order, and by the route that served the request', () => {
  const docs = defineRoutes({ public: ['/docs/[...rest]', '/docs/api'] });
  assert.strictEqual(routePolicy(docs, '/docs/api').route, '/docs/api', 'shape only: the more specific pattern, whatever the order');
  assert.strictEqual(routePolicy(docs, '/docs/x').route, '/docs/[...rest]');
  assert.strictEqual(matchPublicPath(docs, '/docs/api')?.route.id, '/docs/api');
  const served = (table: ReturnType<typeof defineRoutes>, path: string, id: string | null) => routePolicy(table, { url: new URL(`https://app.example${path}`), route: { id } });
  assert.strictEqual(served(docs, '/docs/api', '/(site)/docs/[...rest]').route, '/docs/[...rest]', 'the served route decides among the candidates');
  assert.strictEqual(served(docs, '/docs/api', '/docs/api').route, '/docs/api');
  const cms = defineRoutes({ public: ['/[page]', '/about'] });
  assert.strictEqual(routePolicy(cms, '/about').route, '/about');
  assert.strictEqual(routePolicy(cms, '/contact').route, '/[page]');
  assert.strictEqual(served(cms, '/about', '/(public)/about').visibility, 'public');
  assert.strictEqual(served(cms, '/about', '/(public)/[page]').route, '/[page]');
  assert.strictEqual(served(cms, '/login', '/login').visibility, 'private');
});

test('a matcher before an overlapping public pattern is refused, since only SvelteKit can run it', () => {
  assert.throws(() => defineRoutes({ public: ['/items/[slug]', '/items/[id=int]'] }), /overlap and the first has a matcher/);
  assert.throws(() => defineRoutes({ public: ['/[page]', '/[id=int]'] }), /overlap/);
  assert.doesNotThrow(() => defineRoutes({ public: ['/items/[id=int]', '/items/new', '/blog/[slug]', '/[page]/x'] }), 'a literal ranks before the matcher, and disjoint patterns are fine');
});
