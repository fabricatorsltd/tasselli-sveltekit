# @fabricatorsltd/sveltekit-tools

Build-time tools for SvelteKit products on the Fabricators Foundation. Install as a dev dependency; it never ships
in the deployed app.

Full usage guide: https://github.com/fabricatorsltd/sveltekit-foundation/blob/main/docs/content/catalogs.md

- `requireMessages()`: a Vite plugin that fails the build when code references a message the compiled catalogs do
  not export.
- `checkCatalogs(files, options)` and `checkCatalogDirectory(directory, options)`: the same keys in every locale,
  valid placeholders that agree across locales, no empty values, plain text.
- `findUncataloguedText(options)`: user-visible text outside the catalogs, in any language: markup text,
  user-visible attributes and strings passed to UI sinks, with an allowlist, escape comments and optional word lists.
- `sveltekit-tools text` and `sveltekit-tools catalogs`: the same checks from the command line, configured by
  `sveltekit-tools.config.js`.
