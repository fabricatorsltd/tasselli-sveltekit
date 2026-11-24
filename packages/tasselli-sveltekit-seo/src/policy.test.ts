import { assert, test } from 'vitest';
import { defineRoutes, robotsHeaders, robotsMeta, routePolicy } from './policy.ts';

const visibility = (routes: ReturnType<typeof defineRoutes>, path: string) => routePolicy(routes, path).visibility;

test('everything is private by default, including the root and the API', () => {
  const routes = defineRoutes();
  for (const path of ['/', '/login', '/api/state', '/robots.txt', '/anything/else']) assert.strictEqual(visibility(routes, path), 'private', path);
  assert.deepEqual(routePolicy(routes, '/'), { visibility: 'private', route: null, locale: null });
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
  assert.strictEqual(routePolicy(routes, { url: new URL('https://app.example/pricing') }).route, '/pricing', 'a request event');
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
  assert.deepEqual(routePolicy(routes, '/de/pricing'), { visibility: 'public', route: '/pricing', locale: 'de' });
  assert.deepEqual(routePolicy(routes, '/en'), { visibility: 'public', route: '/', locale: 'en' });
  for (const path of ['/pricing', '/', '/fr/pricing', '/de/account']) assert.strictEqual(visibility(routes, path), 'private', path);
});

test('invalid declarations throw at definition', () => {
  for (const config of [
    { public: ['pricing'] },
    { public: ['/a', '/a'] },
    { public: ['/blog/[slug'] },
    { public: ['/x/pre[slug]'] },
    { default: 'public' as 'private' },
    { apiBase: 'api' },
    { apiBase: '/api/' },
    { localized: { locales: [] } },
    { localized: { locales: ['EN'] } },
  ]) {
    assert.throws(() => defineRoutes(config), TypeError, undefined, JSON.stringify(config));
  }
  assert.throws(() => routePolicy({ default: 'private', public: [], locales: undefined, apiBase: '/api' }, '/'), TypeError);
});

test('private routes get the robots header and meta tag; public routes get neither', () => {
  const routes = defineRoutes({ public: ['/'] });
  assert.deepEqual(robotsHeaders(routePolicy(routes, '/login')), { 'X-Robots-Tag': 'noindex, nofollow' });
  assert.strictEqual(robotsMeta(routePolicy(routes, '/login')), '<meta name="robots" content="noindex, nofollow">');
  assert.deepEqual(robotsHeaders(routePolicy(routes, '/')), {});
  assert.strictEqual(robotsMeta(routePolicy(routes, '/')), '');
});
