import { join } from 'node:path';
import { aiAgents, defaultAiCrawlers } from '@fabricatorsltd/tasselli-sveltekit-seo/robots';
import { llmsPaths } from '@fabricatorsltd/tasselli-sveltekit-seo/llms';
import { localizedPath, routePolicy, slugMapCheck } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import {
  budgets,
  checkHreflangReciprocity,
  checkLighthousePrivate,
  checkLighthousePublic,
  checkNoLeak,
  checkPerformanceBudgets,
  checkPrivateResponse,
  checkPublicPage,
  checkReachable,
  checkRedirects,
  checkRobotsTxt,
  checkSitemap,
  crawl,
  createSiteClient,
  findSsrDisabledPublicRoutes,
  header,
  parsePage,
  parseSitemap,
  type SiteResponse,
} from '@fabricatorsltd/tasselli-sveltekit-tools/seo-checks';
import { expect, lighthouseAvailable, test } from '@fabricatorsltd/tasselli-sveltekit-tools/seo-checks/playwright';
import { aiCrawlers, locales, privatePaths, routes } from '../src/lib/routes';

const port = Number(process.env.FIXTURE_PORT ?? 41731);
const origin = 'https://app.example';
const client = createSiteClient({ base: `http://127.0.0.1:${port}`, host: 'app.example' });
const signedIn = { cookie: 'fixture-session=Ada Lovelace; tz=Asia/Tokyo; PARAGLIDE_LOCALE=de', 'accept-language': 'de' };
const isPublic = (pathname: string) => routePolicy(routes, pathname).visibility === 'public';

async function sitemapPaths(): Promise<{ paths: string[]; urls: ReturnType<typeof parseSitemap> }> {
  const sitemap = parseSitemap((await client.get('/sitemap.xml')).body);
  if (sitemap.kind !== 'urlset') throw new Error('The fixture sitemap fits one file.');
  return { paths: sitemap.urls.map((url) => new URL(url.loc).pathname), urls: sitemap };
}

test.describe('policy', () => {
  test('an undeclared route stays private, in every variant, and the 421 answer too', async () => {
    const paths = ['/login', '/account', '/health', '/api/state', '/%61pi/state', '/en/unknown/page', '/de/pricing', '/xx/pricing', '/en/rechtliches/datenschutz', '/en/robots.txt', '/xx/llms.txt', '/en/login', '/de/account', '/en/health'];
    const problems: string[] = [];
    for (const path of paths) {
      const response = await client.get(path);
      expect(response.status >= 300 && response.status < 400, `${path} answered ${response.status}`).toBe(false);
      problems.push(...checkPrivateResponse(response, path));
    }
    const wrongHost = await client.get('/en', { headers: { host: 'evil.example' } });
    expect(wrongHost.status).toBe(421);
    problems.push(...checkPrivateResponse(wrongHost, 'wrong Host'));
    expect(problems).toEqual([]);
  });

  test('a private page is allowed a cookie and a signed-in view; the private page proves the leak test can see a difference', async () => {
    const anonymous = await client.get('/account');
    const visitor = await client.get('/account', { headers: signedIn });
    expect(anonymous.body).not.toContain('Ada Lovelace');
    expect(visitor.body).toContain('Ada Lovelace');
    expect(checkNoLeak(anonymous, visitor, '/account', ['Ada Lovelace']).length).toBeGreaterThan(0);
  });

  test('no public route turns server rendering off', async () => {
    expect(await findSsrDisabledPublicRoutes({ routesDirectory: join(process.cwd(), 'src/routes'), publicPatterns: routes.public })).toEqual([]);
  });

  test('the slug map names every private path a public pattern covers', () => {
    // /[page] covers the one-segment private paths; the route that serves them keeps them private (tested below).
    expect(slugMapCheck(routes, { reserved: privatePaths })).toEqual(privatePaths.map((path) => `Route "/[page]" (/[page]) covers the private path ${path}.`));
    // The editor at /blog/new is in the shape of a post: the check names it, and the requests below prove it stays private.
    expect(slugMapCheck(routes, { reserved: ['/blog/new'] })).toEqual(['Route "blog" (/blog/[slug]) covers the private path /blog/new.']);
  });

  test('the content-managed /[page] route is public through real routing, and the private routes beside it are not', async () => {
    for (const path of ['/en/about', '/de/about']) {
      const response = await client.get(path);
      expect(response.status, path).toBe(200);
      expect(checkPublicPage(response, path), path).toEqual([]);
      expect(parsePage(response.body).canonical, path).toBe(`${origin}${path}`);
    }
    expect(await checkRedirects(client, [{ from: '/about', to: '/en/about', status: 307 }])).toEqual([]);
    const problems: string[] = [];
    for (const path of ['/login', '/account', '/health', '/en/login', '/de/account']) {
      const response = await client.get(path);
      expect(response.status, path).toBe(200);
      problems.push(...checkPrivateResponse(response, path));
    }
    expect(problems).toEqual([]);
    for (const path of ['/en/unknown-page', '/de/blog', '/en/preise']) {
      const response = await client.get(path);
      expect(response.status, path).toBe(404);
      expect(header(response, 'cache-control'), path).toBe('private, no-store');
    }
  });

  test('a private route more specific than a public pattern stays private under every URL that reaches it', async () => {
    const problems: string[] = [];
    for (const path of ['/en/blog/new', '/de/beitraege/new', '/blog/new']) {
      const anonymous = await client.get(path);
      expect(anonymous.status, path).toBe(200);
      expect(anonymous.body, path).toContain('<h1>New post</h1>');
      problems.push(...checkPrivateResponse(anonymous, path));
      expect(header(anonymous, 'vary') ?? '', path).toMatch(/cookie/i);
    }
    expect(problems).toEqual([]);
    expect((await client.get('/en/blog/first-post')).body).not.toContain('noindex');
  });

  test('a previous slug answers 308; an unprefixed path answers 307, privately, since it depends on the visitor', async () => {
    expect(
      await checkRedirects(client, [
        { from: '/de/preisliste', to: '/de/preise' },
        { from: '/de/tarife', to: '/de/preise' },
        { from: '/pricing', to: '/en/pricing', status: 307 },
        { from: '/pricing', to: '/de/preise', headers: { 'accept-language': 'de-AT,de;q=0.9' }, status: 307 },
        { from: '/', to: '/de', headers: { cookie: 'PARAGLIDE_LOCALE=de', 'accept-language': 'en' }, status: 307 },
        { from: '/blog/first-post?x=1', to: '/en/blog/first-post?x=1', status: 307 },
      ]),
    ).toEqual([]);
    const negotiated = await client.get('/pricing', { headers: { 'accept-language': 'de' } });
    expect(header(negotiated, 'cache-control')).toBe('private, no-cache');
    expect(header(negotiated, 'vary')).toBe('Accept-Language, Cookie');
    expect(header(negotiated, 'x-robots-tag')).toBeUndefined();
    const alias = await client.get('/de/preisliste');
    expect(header(alias, 'cache-control')).toBe('public, max-age=3600');
  });
});

test.describe('public pages', () => {
  test('every public page is readable, restriction-free, cookie-free and identical for a signed-in visitor', async () => {
    const { paths } = await sitemapPaths();
    expect(paths.length).toBeGreaterThanOrEqual(12);
    const problems: string[] = [];
    for (const path of paths) {
      const anonymous = await client.get(path);
      problems.push(...checkPublicPage(anonymous, path));
      problems.push(...checkNoLeak(anonymous, await client.get(path, { headers: signedIn }), path, ['Ada Lovelace', 'Asia/Tokyo']));
      expect(header(anonymous, 'vary') ?? '', path).not.toMatch(/cookie|accept-language/i);
      expect(header(anonymous, 'content-language'), path).toBe(routePolicy(routes, path).locale);
    }
    expect(problems).toEqual([]);
  });

  test('the data request of a client-side navigation is as cookie-free and visitor-independent as the document', async () => {
    const problems: string[] = [];
    for (const path of ['/en/__data.json', '/de/preise/__data.json', '/en/blog/first-post/__data.json']) {
      const anonymous = await client.get(path);
      const visitor = await client.get(path, { headers: signedIn });
      expect(anonymous.status, path).toBe(200);
      expect(header(anonymous, 'x-robots-tag'), path).toBeUndefined();
      expect(header(anonymous, 'vary') ?? '', path).not.toMatch(/cookie|accept-language/i);
      expect(anonymous.body, path).toContain('"type":"data"');
      problems.push(...checkNoLeak(anonymous, visitor, path, ['Ada Lovelace', 'Asia/Tokyo']));
    }
    expect(problems).toEqual([]);
  });

  test('unknown or malformed input on a public route answers 404, never 500', async () => {
    for (const path of ['/en/blog/nope', '/de/beitraege/%E0%A4%A', '/en/docs/nope', '/en/blog/a%2Fb']) {
      const status = (await client.get(path)).status;
      expect([404, 400], `${path} answered ${status}`).toContain(status);
    }
  });

  test('canonical points to the page itself, and the hreflang sets are reciprocal across translated slugs', async () => {
    const { paths } = await sitemapPaths();
    const pages = new Map<string, SiteResponse>();
    for (const path of paths) pages.set(`${origin}${path}`, await client.get(path));
    const set = [...pages].map(([url, response]) => ({ url, info: parsePage(response.body) }));
    for (const { url, info } of set) expect(info.canonical, url).toBe(url);
    expect(checkHreflangReciprocity(set.map(({ url, info }) => ({ url, alternates: info.alternates })))).toEqual([]);
    const german = set.find(({ url }) => url === `${origin}/de/preise`)!.info;
    expect(german.alternates).toEqual([
      { hreflang: 'en', href: `${origin}/en/pricing` },
      { hreflang: 'de', href: `${origin}/de/preise` },
      { hreflang: 'x-default', href: `${origin}/en/pricing` },
    ]);
    // The head and the sitemap describe the same sets.
    const { urls } = await sitemapPaths();
    if (urls.kind !== 'urlset') throw new Error('unreachable');
    for (const entry of urls.urls) expect(entry.alternates, entry.loc).toEqual(set.find(({ url }) => url === entry.loc)!.info.alternates);
  });

  test('Open Graph, Twitter and JSON-LD are present, and JSON-LD parses as schema.org', async () => {
    const body = (await client.get('/en/pricing')).body;
    for (const needle of ['property="og:title"', 'property="og:image"', 'property="og:locale:alternate" content="de"', 'name="twitter:card" content="summary_large_image"']) expect(body).toContain(needle);
    const page = parsePage(body);
    // Several nodes become one @graph block.
    expect(page.jsonLd).toHaveLength(1);
    const graph = JSON.parse(page.jsonLd[0]!) as { '@context': string; '@graph': { '@type': string }[] };
    expect(graph['@context']).toBe('https://schema.org');
    expect(graph['@graph'].map((node) => node['@type'])).toEqual(['BreadcrumbList', 'FAQPage']);
    expect(page.jsonLd[0]).not.toMatch(/[<>&]/);
    const post = JSON.parse(parsePage((await client.get('/de/beitraege/first-post')).body).jsonLd[0]!) as { '@graph': { '@type': string }[] };
    expect(post['@graph'].map((node) => node['@type'])).toEqual(['BreadcrumbList', 'Article']);
  });

  test('a crawler without JavaScript reaches every public route and every sitemap URL through <a href> from /', async () => {
    const { paths } = await sitemapPaths();
    const expected = [...new Set([...paths, ...routes.routes.filter((route) => route.tail === '').flatMap((route) => locales.map((locale) => localizedPath(routes, route.id, locale)))])];
    const reached = await crawl(client, { origin, start: '/' });
    expect(checkReachable(reached, expected)).toEqual([]);
  });

  test('with JavaScript off every public page shows its h1 and its text', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const { paths } = await sitemapPaths();
    for (const path of paths) {
      await page.goto(path);
      await expect(page.locator('h1'), path).toHaveCount(1);
      await expect(page.locator('h1'), path).not.toHaveText('');
      expect((await page.locator('main').innerText()).trim().length, path).toBeGreaterThan(20);
      await expect(page.locator('html'), path).toHaveAttribute('lang', /^(en|de)$/);
    }
    await context.close();
  });

  test('the content security policy blocks nothing on public pages, JSON-LD included, and the pages hydrate without errors', async ({ page }) => {
    const violations: string[] = [];
    const errors: string[] = [];
    await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (event) => ((window as unknown as { __csp: string[] }).__csp ??= []).push(`${event.violatedDirective} ${event.blockedURI}`)));
    page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
    page.on('pageerror', (error) => errors.push(error.message));
    for (const path of ['/en', '/de/preise', '/en/pricing', '/en/blog/first-post']) {
      const response = await page.goto(path);
      expect(header({ status: 200, body: '', headers: await response!.allHeaders() }, 'content-security-policy'), path).toMatch(/script-src 'self' 'nonce-/);
      await page.waitForLoadState('networkidle');
      violations.push(...((await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp)) ?? []));
    }
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('the web vitals reporter posts field metrics to the product endpoint', async ({ page }) => {
    await page.goto('/en');
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect
      .poll(async () => (JSON.parse((await client.get('/api/vitals')).body) as { name: string; path: string }[]).map((report) => `${report.name}:${report.path}`), { timeout: 15_000 })
      .toEqual(expect.arrayContaining([expect.stringMatching(/^(LCP|CLS|FCP|TTFB):\/en$/)]));
  });
});

test.describe('sitemap, robots.txt and llms.txt', () => {
  test('the sitemap lists only public URLs of the configured origin, with xhtml alternates', async () => {
    const response = await client.get('/sitemap.xml');
    expect(response.status).toBe(200);
    expect(header(response, 'x-robots-tag')).toBeUndefined();
    const { urls } = await sitemapPaths();
    const expected = [`${origin}/en`, `${origin}/de/preise`, `${origin}/en/blog/second-post`, `${origin}/de/beitraege/first-post`, `${origin}/en/docs/setup/install`, `${origin}/de/rechtliches/datenschutz`];
    expect(checkSitemap(urls, { origin, isPublic, expected })).toEqual([]);
    for (const private_ of ['/login', '/account', '/api', '/preise', '/de/preisliste']) expect(response.body).not.toContain(`${origin}${private_}`);
  });

  test('robots.txt matches the configured crawler policy for every token in the dated table', async () => {
    const response = await client.get('/robots.txt');
    expect(header(response, 'content-type')).toMatch(/^text\/plain/);
    expect(header(response, 'x-robots-tag')).toBeUndefined();
    const configured = { ...defaultAiCrawlers, ...aiCrawlers };
    expect(checkRobotsTxt(response.body, { agents: aiAgents.agents, aiCrawlers: configured, sitemap: `${origin}/sitemap.xml`, publicPages: true })).toEqual([]);
    // The defaults, written out: search and answer crawlers and user fetches allowed, training denied; two overrides.
    const allowed = ['OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'meta-webindexer', 'meta-externalfetcher', 'Google-Extended'];
    const denied = ['GPTBot', 'ClaudeBot', 'CCBot', 'Applebot-Extended', 'meta-externalagent', 'Bytespider'];
    const expectation = { agents: [...aiAgents.agents, { token: 'Bytespider', category: 'training' as const }], aiCrawlers: { training: 'deny' as const, search: 'allow' as const, userFetch: 'allow' as const, overrides: aiCrawlers.overrides }, sitemap: `${origin}/sitemap.xml`, publicPages: true };
    expect(checkRobotsTxt(response.body, expectation)).toEqual([]);
    for (const token of allowed) expect(response.body).toContain(`User-agent: ${token}`);
    for (const token of denied) expect(response.body).toContain(`User-agent: ${token}`);
    expect(checkRobotsTxt(response.body, { ...expectation, aiCrawlers: { ...expectation.aiCrawlers, training: 'allow', overrides: undefined } }).length).toBeGreaterThan(0);
  });

  test('llms.txt is served per locale, from the base locale at the root, with public URLs only', async () => {
    const root = await client.get('/llms.txt');
    const german = await client.get('/de/llms.txt');
    expect(root.status).toBe(200);
    expect(header(root, 'x-robots-tag')).toBeUndefined();
    expect(root.body).toContain(`](${origin}/en/pricing)`);
    expect(german.body).toContain(`](${origin}/de/preise)`);
    expect(llmsPaths(routes)).toEqual(['/llms.txt', '/en/llms.txt', '/de/llms.txt']);
    const unknown = await client.get('/xx/llms.txt');
    expect(unknown.status).toBe(404);
    expect(header(unknown, 'x-robots-tag')).toBe('noindex, nofollow');
    for (const path of llmsPaths(routes)) expect(isPublic(path)).toBe(true);
    expect(`${root.body}${german.body}`).not.toMatch(/\/(login|account|api)\b/);
  });
});

test.describe('lighthouse', () => {
  let available = false;
  test.beforeAll(async () => {
    available = await lighthouseAvailable();
    // Locally a missing Lighthouse skips these tests; in CI it is a failure, so the budgets cannot silently go unchecked.
    if (!available && process.env.CI) throw new Error('lighthouse could not be imported in CI');
  });
  const needLighthouse = () => test.skip(!available, 'lighthouse is not installed');

  for (const path of ['/en', '/de/preise', '/en/blog/first-post', '/en/docs/setup']) {
    test(`public ${path}: SEO 100 and the performance budgets (LCP ${budgets.lcpMs} ms, CLS ${budgets.cls}, TBT ${budgets.tbtMs} ms)`, async ({ audit }) => {
      needLighthouse();
      const result = await audit(`http://app.example${path}`);
      expect([...checkLighthousePublic(result, path), ...checkPerformanceBudgets(result, path)]).toEqual([]);
    });
  }

  test('private /login: every SEO audit passes except is-crawlable, which fails, and the budgets hold', async ({ audit }) => {
    needLighthouse();
    const result = await audit('http://app.example/login');
    expect([...checkLighthousePrivate(result, '/login'), ...checkPerformanceBudgets(result, '/login')]).toEqual([]);
  });
});
