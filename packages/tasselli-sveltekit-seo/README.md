# @fabricatorsltd/tasselli-sveltekit-seo

Route indexing policy, public-page SEO and crawler rules for SvelteKit products. Isomorphic and Workers-safe; depends
on no other Kit package.

Guides: https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/indexing.md and
https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/public-pages.md

- `/policy`: `defineRoutes` declares the public routes (everything else is private, the API base always);
  `routePolicy(routes, event)` evaluates a request, public only when `event.route.id` is the matched pattern; `robotsHeaders` and `robotsMeta` give the `X-Robots-Tag` header
  and the robots meta tag for private routes. Public routes may be `{ id, path, slug, aliases }` entries with
  translated slugs, `localized` adds the locale prefix, `assets` names machine-readable files.
  `localizedPath`, `alternates`, `negotiateLocale`, `publicRedirect` and `reroute` build and serve the localized URLs.
- `/robots`: `robotsHandler({ routes, aiCrawlers, sitemap })` serves robots.txt: only the API disallowed for every
  agent, plus, for products with public routes, AI crawler rules from the dated `aiAgents` table (training denied,
  search and user fetches allowed by default).

- `/head` and `Seo.svelte`: `seo(routes, event, { origin })` (canonical and `hreflang` from the route table),
  `<Seo>` and `headTags` (title, description, Open Graph, Twitter), `slugMapCheck`.
- `/schema`: `jsonLd` and typed schema.org builders. `/sitemap`: `sitemapHandler`. `/llms`: `llmsHandler`,
  `markdownAlternate`, `markdownResponse`. `/vitals`: `reportWebVitals`, which loads the optional `web-vitals` peer.
