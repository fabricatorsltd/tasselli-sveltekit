# Keep user-visible text in the message catalogs

`@fabricatorsltd/tasselli-sveltekit-tools` checks the message catalogs and guards the rule "no user-visible text outside the
catalogs", in any language. It is a build-time package: install it as a dev dependency. It needs Node and the host's
`svelte` and `vite`.

```sh
npm install --save-dev --save-exact @fabricatorsltd/tasselli-sveltekit-tools@0.1.0-pre.3
```

## Fail the build on a missing message

Paraglide compiles each message to an export of its messages module. A reference to a message that does not exist
only produces a bundler warning, and the call throws at runtime. `requireMessages()` turns that warning into a build
error:

```ts
// vite.config.ts
import { requireMessages } from '@fabricatorsltd/tasselli-sveltekit-tools';

export default defineConfig({
  plugins: [paraglideVitePlugin(paraglideOptions), requireMessages(), sveltekit({ adapter: adapter() })],
});
```

Pass `requireMessages({ messages: /my-runtime\/messages/ })` when the compiled messages live elsewhere.

## Check the catalogs

`checkCatalogs` validates the inlang message-format files of one directory (`{locale}.json`, a flat object of key to
message) and returns every issue it finds:

| Rule | Issue code |
| --- | --- |
| File names are locale tags; every locale in `locales` has a file | `CatalogLocale`, `CatalogMissingLocale` |
| Valid JSON object, no duplicate keys | `CatalogJson`, `CatalogDuplicateKey` |
| Keys are dot-separated segments of letters, digits, `_` and `-`, under `namespace` when given | `CatalogKey` |
| A message is a string or an inlang complex message (declarations, selectors, match with a catch-all variant) | `CatalogValue`, `CatalogVariant` |
| No empty values; NFC text without control characters; plain text, not HTML | `CatalogText`, `CatalogHtml` |
| Placeholders are `{name}`, braces balanced (`\{` and `\}` are literal braces) | `CatalogPlaceholder` |
| Every locale has the same keys | `CatalogMissingKey` |
| Placeholders and selector inputs agree with the base locale | `CatalogPlaceholderMismatch` |

```ts
import { checkCatalogDirectory } from '@fabricatorsltd/tasselli-sveltekit-tools';

const issues = await checkCatalogDirectory('messages', { namespace: 'app', locales: ['en', 'de'], baseLocale: 'en' });
// [{ code: 'CatalogMissingKey', locale: 'de', key: 'app.title', message: 'Message is missing in this locale.' }]
```

`checkCatalogs(files, options)` takes `{ locale: file text }` when the files come from elsewhere.

## Find text outside the catalogs

`findUncataloguedText(options)` parses `.svelte`, `.html`, `.ts` and `.js` files with the Svelte compiler and reports:

| Kind | What |
| --- | --- |
| `text` | Markup text, including string literals rendered in `{...}` or `{@html ...}` (also both branches of `a ? 'x' : 'y'` and `a ?? 'x'`) |
| `attribute` | Literal values of user-visible attributes and props: `title`, `placeholder`, `alt`, `label`, `aria-label`, `aria-description`, `aria-placeholder`, `aria-roledescription`, `aria-valuetext` |
| `sink` | String literals passed to UI sinks, in scripts and in template expressions (event handlers, `{@const}`, `{@render}`, `{@attach}`): `alert`, `confirm`, `prompt` and SvelteKit's `error(status, message)` by default, plus the product's own (`toast`, `notify`, ...). A `window.`, `globalThis.` or `this.` prefix is ignored when matching |
| `heuristic` | Other script strings that look like a listed language, only when `languages` is set |

Text that contains no letter (symbols, numbers, punctuation) is never copy. Text inside `code`, `kbd`, `pre` and
`samp`, catalog calls such as `{m['app.title']()}`, object keys, import paths and SvelteKit placeholders such as
`%sveltekit.body%` are not reported. Generated and installed code (`node_modules`, `.svelte-kit`, `build`, `dist`,
`paraglide`, `generated`), directories whose name starts with a dot, declaration files and test files are skipped.
Only `.svelte`, `.html` and JavaScript or TypeScript files can be scanned; another extension in `extensions` is an
error.

Not covered: the `value` attribute (it mostly carries data, so `<input type="submit" value="...">` and `<textarea>`
content are not reported), `<meta content>` and text built at runtime from variables. Keep those in the catalogs by
review.

Options:

| Option | Default | Purpose |
| --- | --- | --- |
| `root`, `paths` | working directory, `['src']` | What to scan |
| `allow` | SvelteKit placeholders | Non-copy tokens: a string matches the whole text, a RegExp is removed from it (brand names, units, codes) |
| `sinks` | none added | UI sinks: `'toast'` checks argument 0, `{ callee: 'toast.show', arguments: [1] }` names others |
| `attributes` | the list above | User-visible attributes, replacing the defaults |
| `skipElements` | `code`, `kbd`, `pre`, `samp`, `script`, `style` | Elements whose text is not copy |
| `languages` | none | Word lists for the heuristic; `it` is built in |
| `words` | none | Extra word lists by language, for example `{ de: ['speichern', 'abbrechen'] }` with `languages: ['de']` |
| `extensions`, `ignoreDirectories` | see above | File selection |

Silence one line with a comment (`//`, `/*` or `<!--`) that contains `kit-text-ignore` on the same line, or
`kit-text-ignore-next-line` on the line before. The marker outside a comment has no effect:

```svelte
<span class="brand">Fabricators</span> <!-- kit-text-ignore -->
```

## Run from the command line

```sh
npx tasselli-sveltekit-tools text [paths...]            # exit 1 when text is found
npx tasselli-sveltekit-tools catalogs [directories...]  # exit 1 when a catalog has issues
```

Both commands read `tasselli-sveltekit-tools.config.js` or `tasselli-sveltekit-tools.config.mjs` from the working directory when
present, or the file given with `--config <file>` (or `--config=<file>`). The file is an ES module: use `.mjs` in a
package without `"type": "module"`. A relative `text.root` and the paths on the command line resolve against the
working directory.

```js
// tasselli-sveltekit-tools.config.js
export default {
  text: { allow: ['Fabricators'], sinks: ['toast.success', 'toast.error'], languages: ['it'] },
  catalogs: { directories: ['messages'], namespace: 'app', locales: ['en', 'de'], baseLocale: 'en' },
};
```

A typical `package.json` script runs both before `svelte-check`:

```json
{ "scripts": { "check": "tasselli-sveltekit-tools catalogs && tasselli-sveltekit-tools text && svelte-kit sync && svelte-check" } }
```

Exit codes: 0 clean, 1 findings, 2 usage or configuration error.
