# @fabricatorsltd/tasselli-sveltekit-tools

Build-time tools for SvelteKit products on the Fabricators Foundation. Install as a dev dependency; it never ships
in the deployed app.

Full usage guide: https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/catalogs.md

- `requireMessages()`: a Vite plugin that fails the build when code references a message the compiled catalogs do
  not export.
- `checkCatalogs(files, options)` and `checkCatalogDirectory(directory, options)`: the same keys in every locale,
  valid placeholders that agree across locales, no empty values, plain text.
- `findUncataloguedText(options)`: user-visible text outside the catalogs, in any language: markup text,
  user-visible attributes and strings passed to UI sinks, with an allowlist, escape comments and optional word lists.
- `hardenDevServer()`: in `vite dev`, 400 for malformed URIs and query strings cut from logs. `acquireInstance(dir)`:
  one process per directory. Guide: docs/content/development.md.
- `/seo-checks` and `/seo-checks/playwright`: checks for a built product with public pages (leak and cookie tests,
  sitemap, `hreflang`, robots.txt, a JavaScript-free crawl, Lighthouse and Core Web Vitals budgets) and the Playwright
  fixtures that run Lighthouse. Optional peers: `@playwright/test`, `lighthouse`. Guide: docs/content/seo-checks.md.
- `tasselli-sveltekit-tools text` and `tasselli-sveltekit-tools catalogs`: the same checks from the command line, configured by
  `tasselli-sveltekit-tools.config.js`.
