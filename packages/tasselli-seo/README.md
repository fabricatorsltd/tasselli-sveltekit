# @tasselli/seo

Route indexing policy, public-page SEO and crawler rules for products on Tasselli. Isomorphic and Workers-safe; depends on
no other Kit package, and no framework is a dependency, a peer or a type of it.

A product on SvelteKit installs `@tasselli/sveltekit-seo`, which brings this package, exports the same names under the same
subpaths and adds the `Seo` component. This one is for an application without SvelteKit and for authors of
[a kit for another framework](../../docs/content/kit-authors.md).

Requirements: Node 22.17 or later. ESM only; import by subpath. All Kit packages share one version; pin it exactly. The
only peer is `web-vitals`, optional, for `/vitals`.

- `/policy`: `defineRoutes`, `routePolicy`, the robots headers and meta tag, and the localized URLs of the public routes.
- `/head`: `seo(routes, event, { origin })` and `headTags`. A page that does not exist throws `PageNotFoundError`: answer it
  with 404 (the SvelteKit package does so with `error(404)`).
- `/schema`, `/sitemap`, `/robots`, `/llms`: structured data, `sitemap.xml`, `robots.txt` and `llms.txt`.
- `/vitals`: `reportWebVitals`, which loads `web-vitals` when it is called.

The [README of the SvelteKit package](../tasselli-sveltekit-seo/README.md) says more of each subpath.
