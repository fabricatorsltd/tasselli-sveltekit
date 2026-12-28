import { aiAgents, defaultAiCrawlers, robotsTxt } from '@tasselli/sveltekit-seo/robots';
import { alternates, defineRoutes, localizedPath, matchPublicPath, publicRedirect, reroute, routePolicy } from '@tasselli/sveltekit-seo/policy';
import { sitemapHandler } from '@tasselli/sveltekit-seo/sitemap';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test, vi } from 'vitest';
import {
  budgets,
  checkHreflangReciprocity,
  checkLighthousePrivate,
  checkLighthousePublic,
  checkNoCookie,
  checkNoLeak,
  checkPerformanceBudgets,
  checkPrivateResponse,
  checkPublicPage,
  checkReachable,
  checkRedirects,
  checkRobotsTxt,
  checkSitemap,
  crawl,
  expectNoProblems,
  findSsrDisabledPublicRoutes,
  parsePage,
  parseSitemap,
  type LighthouseResult,
  type SiteClient,
  type SiteResponse,
} from './seo-checks.ts';

const origin = 'https://app.example';
const routes = defineRoutes({
  public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' }, aliases: { de: 'preisliste' } }],
  localized: { locales: ['en', 'de'] },
  assets: ['/robots.txt', '/sitemap.xml'],
});

const html = (body: string, head = '') => ({
  status: 200,
  headers: { 'content-type': 'text/html' } as SiteResponse['headers'],
  body: `<!doctype html><html lang="en"><head><title>T</title><meta name="description" content="D"><link rel="canonical" href="${origin}/en">${head}</head><body><main>${body}</main></body></html>`,
});

test('a public page is read without JavaScript and carries no restriction or cookie', () => {
  assert.deepEqual(checkPublicPage(html('<h1>Hello</h1><p>Text</p>'), '/en'), []);
  const bad = html('<p>no heading</p>');
  bad.headers['x-robots-tag'] = 'noindex';
  bad.headers['set-cookie'] = ['sid=1; Path=/'];
  const problems = checkPublicPage(bad, '/en');
  assert.sameMembers(
    problems.map((problem) => problem.replace('/en: ', '')),
    ['X-Robots-Tag is "noindex", expected none', 'sets the cookie "sid"', '0 h1 elements, expected 1'],
  );
  assert.include(checkPublicPage({ ...html('<h1>x</h1>'), body: '<html><head><meta name="robots" content="noindex"></head><body><h1>x</h1><h1>y</h1></body></html>' }, '/x').join(), 'meta robots');
  assert.include(checkPublicPage({ ...html(''), status: 500 }, '/x').join(), 'status 500');
});

test('a private response must be noindex in the header and the meta tag', () => {
  const page = { status: 200, headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex, nofollow' }, body: '<head><meta name="robots" content="noindex, nofollow"></head>' };
  assert.deepEqual(checkPrivateResponse(page, '/login'), []);
  assert.lengthOf(checkPrivateResponse({ ...page, headers: { 'content-type': 'text/html' } }, '/login'), 1);
  assert.lengthOf(checkPrivateResponse({ ...page, body: '<head></head>' }, '/login'), 1);
  assert.deepEqual(checkPrivateResponse({ status: 421, headers: { 'x-robots-tag': 'noindex, nofollow' }, body: '' }, '/'), [], 'JSON and error answers need only the header');
});

test('the leak check passes an identical render and fails a render that differs, sets a cookie or shows the visitor', () => {
  const anonymous = html('<h1>Docs</h1>', '<script nonce="AAA">x</script>');
  anonymous.headers['content-security-policy'] = "script-src 'nonce-AAA'";
  const same = { ...html('<h1>Docs</h1>', '<script nonce="BBB">x</script>'), headers: { ...anonymous.headers, 'content-security-policy': "script-src 'nonce-BBB'" } };
  assert.deepEqual(checkNoLeak(anonymous, same, '/en/docs', ['Ada Lovelace']), [], 'nonces and the CSP nonce are normalized');
  const leaky = { ...html('<h1>Docs</h1><p>Signed in as Ada Lovelace</p>'), headers: { ...anonymous.headers, 'set-cookie': ['session=1'], 'content-security-policy': "script-src 'self' https://evil.example" } };
  const problems = checkNoLeak(anonymous, leaky, '/en/docs', ['Ada Lovelace']);
  assert.isTrue(problems.some((problem) => problem.includes('differs from the anonymous HTML')));
  assert.isTrue(problems.some((problem) => problem.includes('sets the cookie "session"')));
  assert.isTrue(problems.some((problem) => problem.includes('contains "Ada Lovelace"')));
  assert.isTrue(problems.some((problem) => problem.includes('header content-security-policy differs')), 'a CSP that differs beyond the nonce is a difference');
  assert.deepEqual(checkNoCookie(html('x'), 'x'), []);
});

test('parsePage reads what a crawler reads', () => {
  const page = parsePage(
    `<html lang="de"><head><title>A &amp; B</title><meta name="Description" content="D &quot;q&quot;"><meta name="robots" content="noindex"><link rel="canonical" href="https://x.example/de"><link rel="alternate" hreflang="en" href="https://x.example/en"><script type="application/ld+json">{"a":1}</script></head><body><main><h1>Hi <b>there</b></h1><a href="/de/preise">Preise</a><a name="x">anchor</a><script>run()</script><p>Text</p></main></body></html>`,
  );
  assert.deepEqual([page.lang, page.title, page.description, page.robots, page.canonical], ['de', 'A & B', 'D "q"', 'noindex', 'https://x.example/de']);
  assert.deepEqual([page.h1, page.links, page.jsonLd, page.scripts], [['Hi there'], ['/de/preise'], ['{"a":1}'], ['run()']]);
  assert.strictEqual(page.mainText, 'Hi there Preise anchor Text');
  assert.deepEqual(page.alternates, [{ hreflang: 'en', href: 'https://x.example/en' }]);
});

test('parsePage ends a script at an end tag with white space', () => {
  assert.deepEqual(parsePage('<script>one()</script ><script>two()</script\n>').scripts, ['one()', 'two()']);
});

test('a long robots.txt or sitemap is read in one pass', () => {
  const long = 200_000;
  assert.deepEqual(parseSitemap(`${'<url>a'.repeat(long)}`), { kind: 'urlset', urls: [], xhtmlNamespace: false });
  const robots = `User-agent: *\nDisallow: /api/ ${'#'.repeat(long)}\rend\n`;
  assert.deepEqual(checkRobotsTxt(robots, { agents: [], aiCrawlers: { ...defaultAiCrawlers }, publicPages: false }), []);
});

test('robots.txt: the served text must match the configured policy for every token of the table', () => {
  const expectation = { agents: aiAgents.agents, aiCrawlers: { ...defaultAiCrawlers }, sitemap: `${origin}/sitemap.xml`, publicPages: true };
  assert.deepEqual(checkRobotsTxt(robotsTxt({ routes, sitemap: `${origin}/sitemap.xml` }), expectation), []);
  const override = { ...defaultAiCrawlers, overrides: { 'Google-Extended': 'allow', Bytespider: 'deny' } } as const;
  assert.deepEqual(checkRobotsTxt(robotsTxt({ routes, aiCrawlers: override, sitemap: `${origin}/sitemap.xml` }), { ...expectation, aiCrawlers: override }), []);
  // The default text against a product that expects training allowed: every training token is reported.
  const problems = checkRobotsTxt(robotsTxt({ routes, sitemap: `${origin}/sitemap.xml` }), { ...expectation, aiCrawlers: { ...defaultAiCrawlers, training: 'allow' } });
  assert.lengthOf(problems, aiAgents.agents.filter((agent) => agent.category === 'training').length);
  assert.include(problems.join('\n'), 'GPTBot is deny, expected allow');
  // A private-only product and a Disallow of a private route.
  assert.deepEqual(checkRobotsTxt('User-agent: *\nDisallow: /api/\n', { agents: [], aiCrawlers: { ...defaultAiCrawlers }, publicPages: false }), []);
  assert.include(checkRobotsTxt('User-agent: *\nDisallow: /api/\nDisallow: /account\n', { agents: [], aiCrawlers: { ...defaultAiCrawlers }, publicPages: false }).join(), 'disallows /account');
  assert.include(checkRobotsTxt('User-agent: *\nDisallow: /\n', { agents: [], aiCrawlers: { ...defaultAiCrawlers }, publicPages: false }).join(), 'the * group disallows');
  assert.include(checkRobotsTxt('User-agent: *\nDisallow: /api/\nSitemap: https://evil.example/s.xml\n', { agents: [], aiCrawlers: { ...defaultAiCrawlers }, publicPages: false }).join(), 'Sitemap is');
});

test('sitemap: parsed, restricted to public URLs, and every hreflang pair reciprocal across translated slugs', async () => {
  const xml = await (await sitemapHandler({ routes, origin })({ url: new URL(`${origin}/sitemap.xml`) })).text();
  const sitemap = parseSitemap(xml);
  assert.strictEqual(sitemap.kind, 'urlset');
  const isPublic = (path: string) => routePolicy(routes, path).visibility === 'public';
  assert.deepEqual(checkSitemap(sitemap, { origin, isPublic, expected: [`${origin}/de/preise`, `${origin}/en`] }), []);
  assert.deepEqual(
    checkHreflangReciprocity((sitemap as Extract<typeof sitemap, { kind: 'urlset' }>).urls.map((url) => ({ url: url.loc, alternates: url.alternates }))),
    [],
  );
  // Negative controls.
  const broken = xml.replace('<xhtml:link rel="alternate" hreflang="de" href="https://app.example/de/preise"/>', '').replace('xmlns:xhtml="http://www.w3.org/1999/xhtml"', '').replace('https://app.example/en/pricing', 'https://app.example/account');
  const problems = checkSitemap(parseSitemap(broken), { origin, isPublic });
  assert.isTrue(problems.some((problem) => problem.includes('xmlns:xhtml')));
  assert.isTrue(problems.some((problem) => problem.includes('/account is not a public route')));
  assert.isTrue(checkSitemap(sitemap, { origin: 'https://other.example', isPublic }).length > 0);
  assert.include(checkSitemap(parseSitemap('<sitemapindex></sitemapindex>'), { origin, isPublic }).join(), 'index');
  const half = [
    { url: 'https://x/en', alternates: [{ hreflang: 'en', href: 'https://x/en' }, { hreflang: 'de', href: 'https://x/de' }, { hreflang: 'x-default', href: 'https://x/en' }] },
    { url: 'https://x/de', alternates: [{ hreflang: 'de', href: 'https://x/de' }, { hreflang: 'x-default', href: 'https://x/en' }] },
  ];
  assert.include(checkHreflangReciprocity(half).join('\n'), 'https://x/de does not list https://x/en back');
});

// A site made of the real policy, redirect and head code, served from memory.
function site(overrides: Record<string, SiteResponse> = {}): SiteClient {
  const page = (path: string): SiteResponse => {
    const policy = routePolicy(routes, path);
    // The site has the public routes only: SvelteKit would serve a path with the pattern its rerouted path matches.
    const url = new URL(path, origin);
    const route = { id: matchPublicPath(routes, reroute(routes)({ url }) ?? url.pathname)?.route.pattern ?? null };
    const redirect = publicRedirect(routes, { url, route });
    if (redirect) return { status: redirect.status, headers: { location: redirect.headers.get('location')! }, body: '' };
    if (policy.visibility !== 'public' || !policy.id) return { status: 404, headers: {}, body: '' };
    const links = routes.routes.map((route) => `<a href="${localizedPath(routes, route.id, policy.locale)}">${route.id}</a>`).join('');
    const set = alternates(routes, policy.id, { origin });
    const head = set.map((entry) => `<link rel="alternate" hreflang="${entry.hreflang}" href="${entry.href}">`).join('');
    return html(`<h1>${policy.id}</h1>${links}`, head);
  };
  return { get: async (path) => overrides[path] ?? page(path) };
}

test('the crawler follows redirects and <a href> links, and reports routes it cannot reach', async () => {
  const client = site();
  const reached = await crawl(client, { origin });
  assert.includeMembers([...reached], ['/', '/en', '/en/pricing']);
  assert.deepEqual(checkReachable(reached, ['/en', '/en/pricing']), []);
  assert.deepEqual(checkReachable(reached, ['/de/preise']), ['crawl: /de/preise is not reachable through <a href> from the start page'], 'the German pages are not linked from the English ones');
  const linked = await crawl(site({ '/en': html('<h1>Home</h1><a href="/de/preise">x</a><a href="https://elsewhere.example/de">y</a><a href="javascript:void(0)">z</a>') }), { origin });
  assert.isTrue(linked.has('/de/preise'));
  assert.isFalse([...linked].some((path) => path.includes('elsewhere')));
  assert.lengthOf([...(await crawl(site(), { origin, limit: 1 }))], 2, 'the limit stops the crawl; the redirect target of the start page is counted');
});

test('redirects are checked for status and target', async () => {
  const client = site();
  assert.deepEqual(await checkRedirects(client, [{ from: '/pricing', to: '/en/pricing', headers: {}, status: 307 }, { from: '/de/preisliste', to: '/de/preise' }]), []);
  const problems = await checkRedirects(client, [{ from: '/de/preisliste', to: '/de/tarife' }, { from: '/en/pricing', to: '/en/pricing' }, { from: '/pricing', to: '/en/pricing' }]);
  assert.lengthOf(problems, 3);
  assert.include(problems[2], 'answered 307 to /en/pricing, expected 308');
});

const lighthouse = (overrides: Partial<Record<string, { score: number | null; scoreDisplayMode?: string; numericValue?: number }>> = {}, seo = 1): LighthouseResult => ({
  categories: { seo: { score: seo, auditRefs: [{ id: 'is-crawlable', weight: 4.043 }, { id: 'document-title', weight: 1 }, { id: 'meta-description', weight: 1 }, { id: 'structured-data', weight: 0 }] } },
  audits: {
    'is-crawlable': { score: 1 },
    'document-title': { score: 1 },
    'meta-description': { score: 1 },
    'structured-data': { score: null, scoreDisplayMode: 'manual' },
    'largest-contentful-paint': { score: 1, numericValue: 1200 },
    'cumulative-layout-shift': { score: 1, numericValue: 0 },
    'total-blocking-time': { score: 1, numericValue: 20 },
    ...overrides,
  },
});

test('Lighthouse results: 100 for a public page, only is-crawlable failing for a private one, and the budgets', () => {
  assert.deepEqual(checkLighthousePublic(lighthouse(), '/en'), []);
  assert.include(checkLighthousePublic(lighthouse({ 'meta-description': { score: 0 } }, 0.9), '/en').join(), 'failing: meta-description');
  assert.deepEqual(checkLighthousePrivate(lighthouse({ 'is-crawlable': { score: 0 } }, 0.8), '/login'), []);
  assert.include(checkLighthousePrivate(lighthouse(), '/login').join(), 'is-crawlable should fail');
  assert.include(checkLighthousePrivate(lighthouse({ 'is-crawlable': { score: 0 }, 'document-title': { score: 0 } }), '/login').join(), 'document-title fails');
  assert.deepEqual(checkPerformanceBudgets(lighthouse(), '/en'), []);
  const slow = checkPerformanceBudgets(lighthouse({ 'largest-contentful-paint': { score: 0, numericValue: budgets.lcpMs + 1 }, 'cumulative-layout-shift': { score: 0, numericValue: 0.2 }, 'total-blocking-time': { score: 0, numericValue: 300 } }), '/en');
  assert.lengthOf(slow, 3);
  assert.include(checkPerformanceBudgets({ categories: {}, audits: {} }, '/en').join(), 'did not report LCP');
});

test('expectNoProblems lists every problem in one error', () => {
  expectNoProblems([]);
  assert.throws(() => expectNoProblems(['a', 'b'], 'x'), /x failed:\n- a\n- b/);
});

test('ssr = false is refused on a public route, through its page or any layout above it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seo-routes-'));
  try {
    const write = async (path: string, source: string) => {
      await mkdir(join(directory, path, '..'), { recursive: true });
      await writeFile(join(directory, path), source);
    };
    await write('(public)/pricing/+page.ts', 'export const ssr = false;\n');
    await write('(public)/blog/+layout.server.ts', 'export const ssr = false;\n');
    await write('(public)/docs/[...rest]/+page.ts', 'export const prerender = true;\n');
    await write('account/+page.ts', 'export const ssr = false;\n');
    await write('(public)/about/+page.svelte', '<script module>export const ssr = false;</script>');
    const publicPatterns = ['/', '/pricing', '/blog/[slug]', '/docs/[...rest]', '/about'];
    const problems = await findSsrDisabledPublicRoutes({ routesDirectory: directory, publicPatterns });
    assert.deepEqual(problems.map((problem) => problem.split(':')[0]).sort(), ['(public)/blog/+layout.server.ts', '(public)/pricing/+page.ts']);
    assert.match(problems.join('\n'), /public route \/blog\/\[slug\]/);
    await write('+layout.ts', 'export const ssr = false;');
    assert.lengthOf(await findSsrDisabledPublicRoutes({ routesDirectory: directory, publicPatterns }), 2 + publicPatterns.length, 'the root layout covers every public route');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// A backslash is a valid name character on POSIX, so the diagnostic keeps it; Windows cannot create such a directory.
test.skipIf(process.platform === 'win32')('a POSIX directory name with a backslash keeps it in the problem', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seo-routes-'));
  try {
    await mkdir(join(directory, 'literal\\backslash'), { recursive: true });
    await writeFile(join(directory, 'literal\\backslash', '+layout.server.ts'), 'export const ssr = false;\n');
    const problems = await findSsrDisabledPublicRoutes({ routesDirectory: directory, publicPatterns: ['/literal/backslash'] });
    assert.deepEqual(problems.map((problem) => problem.split(': ')[0]), ['literal\\backslash/+layout.server.ts']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('on Windows the problem names the module with / separators', async () => {
  vi.resetModules();
  vi.doMock('node:path', async (original) => ({ ...(await original<typeof import('node:path')>()), sep: '\\' }));
  vi.doMock('node:fs/promises', async (original) => ({
    ...(await original<typeof import('node:fs/promises')>()),
    readdir: async () => ['(public)\\blog\\+layout.server.ts'],
    readFile: async () => 'export const ssr = false;\n',
  }));
  try {
    const windows = await import('./seo-checks.ts');
    const problems = await windows.findSsrDisabledPublicRoutes({ routesDirectory: 'C:\\routes', publicPatterns: ['/blog/[slug]'] });
    assert.deepEqual(problems.map((problem) => problem.split(': ')[0]), ['(public)/blog/+layout.server.ts']);
  } finally {
    vi.doUnmock('node:path');
    vi.doUnmock('node:fs/promises');
    vi.resetModules();
  }
});
