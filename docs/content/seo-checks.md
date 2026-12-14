# Check SEO, crawler rules and Core Web Vitals

`@tasselli/sveltekit-tools/seo-checks` holds the checks that prove the policy of
[indexing](indexing.md) and the pages of [public pages](public-pages.md) on a built app. `/seo-checks/playwright`
adds Playwright fixtures that drive Lighthouse. Both are build-time only.

```sh
npm install --save-dev --save-exact @tasselli/sveltekit-tools @playwright/test lighthouse@12.8.2
npx playwright install chromium
```

`@playwright/test` is an optional peer of the tools package and Lighthouse is not declared at all: a product that does
not use these checks installs neither, and 12.8.2 is the version the Kit tests with. Lighthouse 12.8 runs on Node 18.16 or later; version 13 needs Node 22.19. Under Playwright, Node
22.17 cannot import Lighthouse (a module loader assertion fixed in Node 22.18.0), so run the Lighthouse tests on Node 22.18
or later. The module imports Lighthouse only when `runLighthouse` runs, so importing the checks needs nothing but Node.

## What is checked

| Check | Public routes | Private routes |
| --- | --- | --- |
| Lighthouse SEO category | 100 (`checkLighthousePublic`) | Every audit passes except `is-crawlable`, which must fail (`checkLighthousePrivate`) |
| `X-Robots-Tag` and meta robots | Absent (`checkPublicPage`) | Present on HTML, JSON, error pages and the 421 answer (`checkPrivateResponse`) |
| Cookie on an anonymous response | None (`checkNoCookie`) | Allowed |
| Leak test | The render for a signed-in visitor equals the anonymous render, after nonces and the CSP header are normalized, and shows no marker of the visitor (`checkNoLeak`) | Not applicable |
| LCP, CLS, TBT (lab, mobile profile) | at most 2.5 s, 0.1, 200 ms (`checkPerformanceBudgets`) | The same on the sign-in page |
| Sitemap | Only public URLs of the configured origin, `xmlns:xhtml` declared, expected URLs present (`checkSitemap`) | Not applicable |
| `hreflang` | Every set reciprocal, self-referencing, with `x-default`, in the head and in the sitemap (`checkHreflangReciprocity`) | Not applicable |
| `robots.txt` | Matches the configured `aiCrawlers` for every token in the dated table (`checkRobotsTxt`) | Only `/api/` disallowed, no private route listed |
| Build check | No page or layout module of a public route sets `ssr = false` (`findSsrDisabledPublicRoutes`) | Not applicable |
| Crawl | Every public route and sitemap URL is reachable through `<a href>` from `/`, without JavaScript (`crawl`, `checkReachable`) | Not applicable |
| Redirects | Previous slugs answer 308 and unprefixed paths 307 to the expected URL (`checkRedirects`, `status` per redirect, default 308) | Not applicable |

Each check returns a list of problems; an empty list passes. `expectNoProblems(problems)` throws one error with all
of them for a script that has no test framework. TBT is the lab proxy for INP, which only a field measurement has:
report the real values with the [web vitals reporter](public-pages.md).

## Write the spec

```ts
// tests/seo.spec.ts
import { createSiteClient, checkPublicPage, checkNoLeak, checkLighthousePublic } from '@tasselli/sveltekit-tools/seo-checks';
import { expect, test } from '@tasselli/sveltekit-tools/seo-checks/playwright';

const client = createSiteClient({ base: 'http://127.0.0.1:4173', host: 'app.example' });

test('a public page is readable and the same for a signed-in visitor', async () => {
  const anonymous = await client.get('/en/pricing');
  const visitor = await client.get('/en/pricing', { headers: { cookie: 'session=ada' } });
  expect([...checkPublicPage(anonymous, '/en/pricing'), ...checkNoLeak(anonymous, visitor, '/en/pricing', ['Ada'])]).toEqual([]);
});

test('lighthouse', async ({ audit }) => {
  expect(checkLighthousePublic(await audit('http://app.example/en/pricing'), '/en/pricing')).toEqual([]);
});
```

`createSiteClient({ base, host })` sends `host` as the Host header, which `fetch` cannot set, and does not follow
redirects. The Kit rejects every host but the public origin (421), so test a built app on `127.0.0.1` with
`host: 'app.example'`, and give Chromium the same mapping instead of loosening the check:

```ts
// playwright.config.ts
const mapHost = '--host-resolver-rules=MAP app.example 127.0.0.1:4173';
export default defineConfig<LighthouseFixtures, LighthouseWorkerFixtures>({
  webServer: { command: 'node build/index.js', port: 4173, env: { PORT: '4173', ORIGIN: 'https://app.example', /* the product's settings */ } },
  use: { baseURL: 'http://app.example', launchOptions: { args: [mapHost] }, lighthouseArgs: [mapHost] },
});
```

Run the adapter build (`vite build`, then `node build/index.js`), not a dev server: the dev server has different
caching, CSP and asset behavior. `test` from `/seo-checks/playwright` is Playwright's `test` plus `audit(url)`, which
runs Lighthouse (SEO and performance, mobile profile) in a Chromium it launches with a debugging port;
`lighthouseAvailable()` tells a spec to skip when the package is missing; in CI, fail instead of skipping (the fixture
throws when `process.env.CI` is set), so the budgets cannot go unchecked. Playwright needs its Chromium:
`npx playwright install chromium` once per machine.

Pages are checked at `http://app.example/...` while their canonical URLs say `https://app.example/...`: Lighthouse
compares the canonical with the page only for the common mistakes (cross-language and root canonicals), not the
scheme, so the pair passes.

Also assert, as the fixture does, what no helper can know: a JavaScript-free render of every public route
(`browser.newContext({ javaScriptEnabled: false })`, one `h1`, text in `main`), no CSP violation or console error with
JavaScript on, and that a misdeclared route fails the leak test (change the root layout to return the session
for public routes once and watch the check fail).

## The Kit's own run

```sh
npx playwright install chromium   # once
npm run fixture:public            # svelte-check and build of fixtures/public-site
npm install --no-save --ignore-scripts lighthouse@12.8.2   # for the Lighthouse specs, which skip without it
npm run test:seo                  # the specs of fixtures/public-site against the built app
```

Lighthouse is not in the Kit's lock file: its browser download chain pulls `extract-zip`, which has open advisories and
no fix, and the release gate scans that lock file. CI installs it with `--no-save` before the SEO checks.

CI runs this in its own job on Ubuntu with Node 24 (`npx playwright install --with-deps chromium`); the matrix job
that supports Node 22.17 runs the fixture build only, and the manual full verification runs the SEO checks on Node 24
only. `npm run verify` includes both and needs Chromium installed.
Lab budgets are a gate on a trivial page, not a measure of a product: tune a product's own limits through the
`limits` argument of `checkPerformanceBudgets`.
