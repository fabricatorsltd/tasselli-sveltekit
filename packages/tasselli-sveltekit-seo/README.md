# @fabricatorsltd/tasselli-sveltekit-seo

Route indexing policy and crawler rules for SvelteKit products. Isomorphic and Workers-safe; depends on no other Kit
package.

Full usage guide: https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/indexing.md

- `/policy`: `defineRoutes` declares the public routes (everything else is private, the API base always);
  `routePolicy(routes, event)` evaluates a request; `robotsHeaders` and `robotsMeta` give the `X-Robots-Tag` header
  and the robots meta tag for private routes.
- `/robots`: `robotsHandler({ routes, aiCrawlers, sitemap })` serves robots.txt: only the API disallowed for every
  agent, plus, for products with public routes, AI crawler rules from the dated `aiAgents` table (training denied,
  search and user fetches allowed by default).

Head metadata, structured data, the sitemap and llms.txt arrive in a later release.
