# Serve public pages that search and answer engines can read

A product with public pages (marketing, documentation, a public catalog) declares them in the route table. The
Kit then gives them a locale prefix, translated slugs, canonical and `hreflang` tags, structured data, a sitemap,
crawler rules and `llms.txt`, and keeps them free of cookies and private data. Everything undeclared stays
private. Package: `@tasselli/sveltekit-seo`; the policy itself is in [indexing](indexing.md), the
tests in [SEO checks](seo-checks.md).

```sh
npm install --save-exact @tasselli/sveltekit-seo@0.11.0 @tasselli/sveltekit-bff@0.11.0
npm install --save-exact web-vitals   # only with the field metrics reporter
```

`src/` of the repository's `fixtures/public-site` is a complete example of every step below.

## Declare the routes, once

```ts
// src/lib/routes.ts
import { defineRoutes } from '@tasselli/sveltekit-seo/policy';
import * as m from './paraglide/messages.js';

export const routes = defineRoutes({
  public: [
    '/',
    { id: 'pricing', path: '/pricing', slug: m.site_route_pricing, aliases: m.site_route_pricing_aliases },
    { id: 'post', path: '/blog/[slug]', slug: m.site_route_blog },
    '/docs/[...rest]',
  ],
  localized: { locales: ['en', 'de'], baseLocale: 'en' },
  assets: ['/robots.txt', '/sitemap.xml', '/llms.txt', '/en/llms.txt', '/de/llms.txt'],
});
```

- `localized` puts the locale first in every public URL: `/en/pricing`, `/de/preise`, `/de` for the home page.
  `baseLocale` (default: the first locale) is the `x-default` of every `hreflang` set and the fallback of the
  locale redirect.
- `slug` is a message function (`(inputs, { locale }) => string`, the shape Paraglide generates) or a record
  `{ en: 'pricing', de: 'preise' }`. It translates the route's leading literal segments: `preise` for `/pricing`,
  `rechtliches/datenschutz` for `/legal/privacy`; for `/blog/[slug]` the value replaces `blog` and the rest stays.
  The package imports no Paraglide runtime, so the catalog keys are ordinary messages: `"site_route_pricing":
  "preise"`.
- A route without `slug` keeps its segments under every prefix (`/de/docs/setup`).
- `aliases` lists previous slugs, comma separated (`"preisliste, tarife"`), so a renamed slug keeps its old URLs
  alive.
- `assets` names exact paths served to everyone that are not pages: `robots.txt`, the sitemap, `llms.txt` (use
  `llmsPaths(routes)` to list them). They are public, so they carry no `X-Robots-Tag`, and they never appear in the
  sitemap. Forgetting one only leaves it `noindex`. An asset request is public only when the route that serves it is
  the asset's own route: every segment of the route id is the asset's literal segment, except a first segment that
  holds a locale, which may be a parameter (`/[locale]/llms.txt` serves `/de/llms.txt`; `/[username]` or `/[...rest]`
  never serves `/robots.txt` publicly).
- Each pattern is the id of the route that serves the page (route groups ignored on both sides): a request is public
  only when SvelteKit serves it with that route. A more specific private route keeps its URLs private
  (`src/routes/blog/new` next to `(public)/blog/[slug]`: `/en/blog/new` is rerouted to `/blog/new` and served by the
  private page), and so does a matcher that refuses the segment (`/en/items/abc` for `/items/[id=int]` reaches no
  route). Write the matcher in the pattern as it is in the route id: `/items/[id]` is another route.
- Public patterns may overlap (`/[page]` next to `/about` or a translated `/pricing`, `/docs/[...rest]` next to
  `/docs/api`). A request is matched to the pattern of the route that served it; `reroute`, the sitemap and
  `llms.txt` take the first in SvelteKit's route order, so the literal wins. `defineRoutes` refuses a pattern with a
  matcher that ranks before another public pattern it overlaps (`/[id=int]` next to `/[page]`): only SvelteKit can run
  the matcher, so which route serves such a URL cannot be known in advance.

The slug rules are checked when `defineRoutes` runs, so a mistake fails at startup: lowercase letters, digits and
single hyphens; no slug missing in a locale (a catalog that lacks the key returns the key, which is not a slug); no
two routes with the same slug and the same rest of the path in one locale; no alias that equals a current slug.
`slugMapCheck(routes, { reserved: ['/login', '/account', '/blog/new'] })` runs the check again and adds the product's
private paths, which no public pattern may cover: not a slug, and not a dynamic segment either (`/[page]` covers
`/login`, `/blog/[slug]` covers `/blog/new`); call it from a unit test. A matcher is not run there, so
`/items/[id=int]` is reported for `/items/new`. A reported private path still stays private at runtime, because the
route that serves it decides; the check tells you the URL spaces overlap.

`routePolicy(routes, event)` matches the path after the locale against that locale's slugs only. `/de/pricing` is
private (and answers 404) when `pricing` is `preise` in German, and an unprefixed `/pricing` is private too: it is
redirected, not rendered. Pass the event, not `event.url`: with the URL alone it describes the URL's shape and does
not know which route serves the request.

## Serve one untranslated route tree

Keep `src/routes/(public)/pricing/+page.svelte` untranslated and map the localized URL to it in the `reroute` hook:

```ts
// src/hooks.ts
import { reroute as rerouteLocalized } from '@tasselli/sveltekit-seo/policy';
import { routes } from './lib/routes';

export const reroute = rerouteLocalized(routes); // /de/preise and the alias /de/preisliste to /pricing, /de to /
```

Paraglide compiles one runtime with one strategy list, so list `url` first, with `urlPatterns` for the public
paths, then the product's strategies for private routes (cookie, `preferredLanguage`, base locale). On a public route
`createHandle` gives the Paraglide middleware a copy of the request without `Cookie` and `Accept-Language`, so the
locale Paraglide sets for the render comes from the URL; with another strategy first it falls back to the base locale
on public pages, while the page itself (`lang`, `Content-Language`, `seo()`) follows the URL prefix. If the product
runs Paraglide, `reroute` can also be `deLocalizeUrl`; the Kit's function needs no Paraglide and covers translated
slugs. Hand-writing the `urlPatterns` entries from the route table (`localizedPath(routes, id, locale)` per
locale) keeps them in step with the table. `event.url` stays the localized URL in `handle` and in loads, which is
what `seo()` reads.

## Render a public page from its URL alone

`createHandle` (`/hooks`) does this for every route the table declares public:

- The locale is the URL prefix; the zone is the configured default. Neither the locale cookie nor the zone cookie
  nor `Accept-Language` is read, and `Cookie` and `Accept-Language` are not added to `Vary`, so a shared cache never
  serves one visitor's language to another. The `presentation.sources` option does not apply.
- With `paraglide`, the middleware gets the request without `Cookie` and `Accept-Language`, and the render gets that
  request too. An answer the middleware gives itself (a locale redirect) is `private, no-store` and varies on
  `Cookie` and `Accept-Language`, on a public path as on a private one.
- `pageMarkup` gets a view of the URL alone: `url`, `params`, `route` and `locals.presentation`. `cookies` is empty,
  `request` carries no header, `platform` is undefined (on Workers it holds the visitor's `cf` data), and
  `getClientAddress`, `fetch`, `setHeaders` and cookie writes throw. Its second argument says `{ visibility }`.
- A response without its own `Cache-Control` gets `publicCacheControl` (default `private, max-age=60`): a dynamic
  page carries a fresh CSP nonce, which a shared cache must not reuse. Prerendered pages are served by the adapter
  before the handle, so give them `public, max-age=..., stale-while-revalidate=...` at the adapter or the proxy.
  Prerendered pages reached through `reroute` skip the handle too: a previous slug of a prerendered page is served as
  the page itself, without its 308 and without the handle's headers. Do not prerender a page that has previous slugs,
  or do not expect the alias redirect for it.
- The handle keeps visitor data out of the presentation and `pageMarkup` only. Loads and `+server` endpoints of public
  routes still receive the full event: never read cookies, the session or other per-visitor input there, above all
  when `publicCacheControl` (or the route's own `Cache-Control`) lets a shared cache store the answer.
- A public response that sets a cookie, and every 4xx and 5xx, is `private, no-store` and logged. The handle does not
  remove the cookie: the leak and cookie tests exist to find the code that set it.
- A public response whose `Content-Security-Policy` carries a nonce and whose `Cache-Control` would let a shared
  cache store it (neither `private` nor `no-store`) is sent `private, no-store`, and the downgrade is logged: a stored
  page would hand every visitor the same nonce.
- An unprefixed public path (`/pricing`) answers 307 to its localized URL, in the locale from the locale cookie or
  `Accept-Language`, with `Cache-Control: private, no-cache` and `Vary: Accept-Language, Cookie`. It is temporary
  because the target depends on the visitor; this is the only public response that depends on them. A previous slug
  (`/de/preisliste`) answers 308 to the current URL, keeping the rest of the path and the query, and may be cached.
  Both are `publicRedirect(routes, { url, route, cookie, acceptLanguage })`, which a product without `createHandle`
  can call itself with `route: event.route`. Neither is answered unless the route that serves the request is the
  public pattern, so `/login` next to a public `/[page]` is never redirected; without `route` nothing is.
- 421, 503 and a 500 the handle produces stay `noindex` even on a public path.

A route group does not skip the root layout. A root `+layout.server.ts` that opens the session must return early for
public routes, or the document carries private data and the cookie is set on every crawler request:

```ts
// src/routes/+layout.server.ts
export const load: LayoutServerLoad = (event) => {
  if (routePolicy(routes, event).visibility === 'public') return {};
  return { user: event.locals.user ?? null };
};
```

A public page with a signed-in fragment (an account menu) reads the session on the client after hydration, from the
state endpoint. The document is the same for every visitor and sets no cookie.

Public pages render their text, headings and links on the server: do not set `ssr = false` on them, and navigate
with `<a href>`, not click handlers. Headings in order, one `h1`, `lang` on `<html>`, and 404 (never 500) for
malformed input.

## Head: canonical, hreflang, meta, Open Graph, Twitter

The URL part is computed on the server from the route table and the configured origin (never the request `Host`);
the text part comes from message functions called with the page's locale.

```ts
// src/routes/(public)/+layout.server.ts
import { seo } from '@tasselli/sveltekit-seo/head';

export const load = (event) => ({ seo: seo(routes, event, { origin: config(event).publicOrigin }) });
```

```svelte
<script>
  import Seo from '@tasselli/sveltekit-seo/Seo.svelte';
  import * as m from '#lib/paraglide/messages.js';
</script>

<Seo
  title={m.site_pricing_title}
  description={m.site_pricing_description}
  image={{ src: '/og/pricing.png', alt: m.site_pricing_image_alt, width: 1200, height: 630 }}
  siteName={m.site_name}
  type="website"
/>
```

`seo()` returns `{ origin, locale, canonical, alternates }`. `canonical` is the page's own localized URL, normalized,
without query or fragment. `alternates` lists one URL per available locale, the page itself and `x-default`, all
built from the same function, so every set is reciprocal. `options.locales` restricts the set to the locales the page
exists in (a post that has no German version lists none); a request in a locale outside it answers 404 (SvelteKit's
`error(404)`, so `/head` needs `@sveltejs/kit`). A private URL, an alias, a path no public route covers or a request
served by another route throws: those pages have no canonical. A public page's route reached through a URL that is not
its public URL (`/de/pricing` rerouted by `/[page]` to the pricing route, whose German URL is `/de/preise`) answers
404. `seo()` takes the load event, which carries the route.
A Markdown alternate must be a path on the site: `//host/x` or `/\host/x` throws.

`<Seo>` reads `page.data.seo` (or its `data` prop) and renders, in order: `<title>`, `meta description`, canonical,
one `link rel="alternate" hreflang` per locale and `x-default`, Open Graph (`og:type`, `og:title`,
`og:description`, `og:url`, `og:site_name`, `og:locale`, `og:locale:alternate`, `og:image` with alt, width and
height) and Twitter tags (`summary_large_image` with an image, `summary` without), an optional Markdown alternate
and optional JSON-LD. It takes message functions only: literal text is a type error and throws at runtime, and a
message that produces nothing throws. `headTags(data, input)` returns the same tags as data for a product that does
not use Svelte. `<Seo>` needs `@sveltejs/kit` and `svelte` (optional peers) because it reads the page store.

## Structured data

```ts
import { organization, website, breadcrumbList, article, product, faqPage, softwareApplication } from '@tasselli/sveltekit-seo/schema';

const graph = [organization({ name: 'Acme', url: 'https://acme.example' }), breadcrumbList([{ name: 'Home', url: 'https://acme.example/en' }, { name: 'Pricing' }])];
```

```svelte
<Seo title={m.t} description={m.d} jsonLd={graph} />
<!-- or, without Seo: -->
<svelte:head>{@html jsonLd(graph)}</svelte:head>
```

Builders take typed plain-text input and refuse what is not an absolute http(s) URL, an ISO 8601 date, a decimal
price or an ISO 4217 currency. One node renders as itself, several as one `@graph`. `jsonLd()` writes `<`, `>`, `&`,
U+2028 and U+2029 as Unicode escapes, so no value can close the script element. A JSON-LD block is data, so a
`script-src 'self'` policy does not block it; the fixture test proves it with the CSP on.

## sitemap.xml

```ts
// src/routes/sitemap.xml/+server.ts
export const GET = sitemapHandler<RequestEvent>({
  routes,
  origin: (event) => config(event).publicOrigin,
  entries: () => posts.map((post) => ({ path: `/blog/${post.slug}`, lastmod: post.updatedAt })), // sync or async iterable
});
```

Every route without parameters is listed for every locale; `entries` adds the dynamic ones. An entry `path` is in
route space (no locale prefix, untranslated), must match a public route (anything else throws, so a private path
cannot be listed) and may restrict its `locales`. A `.` or `..` segment, raw or percent-encoded, throws, and every URL
is checked again after it is built, so no URL parser can resolve an entry into another page. The first entry for a
page wins: a static route, then the first dynamic entry with the same route and path (`/blog/a`, `/blog/a/` and
`/blog/%61` are one). Pass `reserved`, the list `slugMapCheck` gets, and entries at or under a private path
(`/blog/new` under `/blog/[slug]`) are dropped: a more specific private route serves them. `lastmod` is a W3C date or a `Date`. Each `<url>` lists its whole
`hreflang` set as `xhtml:link` elements (`xmlns:xhtml` is declared). Above 50,000 URLs or 50 MB uncompressed
(`maxUrls`, `maxBytes` lower the limits) the same URL serves a `sitemapindex` and the parts at `?part=1`, `?part=2`;
a part out of range answers 404. Parts are cut by counting entries, so the callback must return the same list while
one sitemap is read.

The handler keeps what it computed in memory for one minute per address (the request's origin, the configured origin and
the path) and computes one sitemap at a time, so a page added or removed shows within a minute. Query parameters other
than `part` change nothing. The entries must therefore depend on nothing else of the request, such as a cookie or a
header. It keeps at most four addresses. For each it keeps the part asked for and, up to 8 MiB of text, the others: a part
that is not kept is computed again when it is asked for, so a very large sitemap is still computed often. Cache the response at the edge as well.

## robots.txt and the AI crawler policy

See [indexing](indexing.md). With `routes` declared, `robotsHandler({ routes, aiCrawlers, sitemap: (event) => ... })`
takes the sitemap URL from the configuration per request (needed on Workers, where bindings exist only per request).

## llms.txt and Markdown alternates

```ts
const llms = llmsHandler<RequestEvent>({
  routes,
  origin: (event) => config(event).publicOrigin,
  outline: {
    title: m.site_name,
    summary: m.site_summary,
    sections: [{ title: m.site_pages, links: [{ route: 'pricing', title: m.site_pricing_title, description: m.site_pricing_description }] }],
  },
});
```

Mount it at `/llms.txt` (base locale) and at `/<locale>/llms.txt` (that locale), for example `src/routes/llms.txt` and
`src/routes/[locale]/llms.txt`. Any other path, such as `/xx/llms.txt` for a locale the table does not have, answers
404. Links name public route ids with `params`, so a private page cannot be listed; a parameter that is a `.` or `..`
segment throws, and every link is checked again after it is built. Every text is a message function. The answer never
depends on a cookie or `Accept-Language`. `llms.txt` is a
community proposal, not a standard; treat it as optional output with no ranking promise. `markdownAlternate(path,
origin)` returns the `link rel="alternate" type="text/markdown"` attributes of a page's `.md` rendition and
`markdownResponse(markdown)` serves it; render both from the same source as the HTML so they cannot drift. Wiring the
`.md` route is the product's.

## Field metrics

```ts
// src/routes/(public)/+layout.svelte
import { onMount } from 'svelte';
import { page } from '$app/state';
import { routePolicy } from '@tasselli/sveltekit-seo/policy';
import { reportWebVitals } from '@tasselli/sveltekit-seo/vitals';

const isPublic = () => routePolicy(routes, { url: page.url, route: page.route }).visibility === 'public';
onMount(() => void reportWebVitals({ endpoint: '/api/vitals', sampleRate: 0.25, include: isPublic }));
```

The reporter loads the optional `web-vitals` peer on demand and posts one JSON document per metric (`name`, `value`,
`rating`, `delta`, `id`, `navigationType`, `path`) with `sendBeacon`, falling back to a keepalive `fetch` without
credentials. The path has no query string or fragment. `sendBeacon` cannot omit credentials: with a same-origin
endpoint it sends the visitor's cookies, so the endpoint must not tie a report to a session. INP and CLS are sent when
the page is hidden, which can be after a client-side navigation to a private page, and the path is read then: pass
`include` so a private path, which can hold an id, is never reported. Decide it from the current page's route, as
above, not from the path alone: `/en/blog/new` has the shape of a public post and is served by a private page. Report field LCP, INP and CLS at p75 (targets 2.5 s, 200 ms,
0.1). The Kit does not choose an analytics vendor: the endpoint is the product's, and it must be private and rate
limited like any write. Failures are passed to `onError` and never thrown into the page.
