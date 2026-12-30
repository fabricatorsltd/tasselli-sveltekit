# Tasselli SvelteKit

SvelteKit packages for browser products built on a Tasselli .NET backend (tassel.li).

[Italiano](README.it.md)

The Kit is the frontend companion of [Tasselli .NET](https://github.com/fabricatorsltd/tasselli-dotnet). It gives the
SvelteKit server what every such product needs: per-request configuration, trace propagation, locale and time zone,
the BFF transport, sessions, step-up and the sign-in ceremonies, plus public-page SEO and accessible UI primitives.
Your product owns its domain: tenants, roles, navigation, branding and routes reach the Kit through options and
callbacks.

## Packages

| Package | Purpose |
| --- | --- |
| `@tasselli/sveltekit-bff` | Server-only BFF: configuration, hooks, transport, sealed context, session, CSRF, step-up and ceremonies |
| `@tasselli/sveltekit-presentation` | Locale, time zone and date formatting, accessibility preferences and the browser client |
| `@tasselli/sveltekit-seo` | Indexing policy, robots, head metadata, structured data, sitemap, llms.txt and field metrics |
| `@tasselli/sveltekit-tools` | Development dependency: catalog checks, dev server hardening, SEO checks and a CLI |
| `@tasselli/sveltekit-ui` | Svelte 5 primitives and sign-in and security screens, themed with CSS custom properties |

The code that needs neither SvelteKit nor Svelte is in four packages that the ones above bring along:
`@tasselli/bff`, `@tasselli/presentation`, `@tasselli/seo` and `@tasselli/ui-core`. Install them directly only to
[serve the BFF without SvelteKit](docs/content/web-handler.md) or to
[write a kit for another framework](docs/content/kit-authors.md).

All packages share one version. Pin it exactly. Each package README lists its subpaths.

## Quickstart

Releases go to the public npm registry under the `@tasselli` scope. Once a release is on npm, add the server
packages to a SvelteKit app, with `<version>` taken from the [changelog](CHANGELOG.md):

```sh
npm install --save-exact @tasselli/sveltekit-bff@<version> @tasselli/sveltekit-presentation@<version>
```

Create the configuration and the server hook:

```ts
// src/lib/server/bff.ts
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en'], baseLocale: 'en' } });
```

```ts
// src/hooks.server.ts
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { config } from './lib/server/bff';

export const handle = createHandle({ config });
export const handleError = createHandleError();
```

Set the `APP_*` variables listed in the [configuration reference](docs/content/configuration.md); until they are
valid, every request answers 503. [Getting started](docs/content/getting-started.md) covers the locals types, date
formatting and Cloudflare Workers.

## Compatibility

The Kit runs on Node and on Cloudflare Workers. Every subpath is Workers-safe unless its `package.json` marks it
Node-only under `fabricators.runtime`, next to the Tasselli wire range it speaks under `fabricators.tasselli`. The
Svelte and SvelteKit minimums are each package's `peerDependencies`, and
[getting started](docs/content/getting-started.md) lists the Node minimum. The packages are ESM only and import by
subpath. See [runtimes](docs/content/runtimes.md) before choosing a deployment target.

Current limits:

- The BFF has no rate limit of its own: limit the requests of each client address at the reverse proxy or the edge, on
  Node and on Workers, for
  [the routes a browser reaches without signing in](docs/content/session.md#limit-the-requests-of-a-client).
  The record of a browser without a session is deleted 4 hours after its last write, a signed-in one after
  `pruneAfterMs` (31 days by default); on Workers each record is a billed Durable Object.

## Documentation

- [Overview of the guides](docs/content/overview.md)
- [Install the Kit and wire the hooks](docs/content/getting-started.md)
- [Configuration reference](docs/content/configuration.md)
- [Run on Node or on Cloudflare Workers](docs/content/runtimes.md)
- [Release notes and migration notes](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to propose a change and verify it.

### Commands

Use the Node version in the `engines` field of [package.json](package.json).

```sh
npm ci
npm run build            # tsc build of the runtime packages into dist/
npm run check            # svelte-check of every runtime package
npm run lint:runtime     # no node:*, process, Buffer or global fetch in runtime modules (source and dist)
npm run lint:text        # characters the repository does not allow in written files
npm run test:dist        # import every public subpath from dist in plain Node
npm test                 # unit tests (Vitest: Node, server rendering of the components, jsdom component tests)
npm run test:tz          # unit tests under five process time zones
npm run test:workers     # Workers-safe unit tests inside workerd (Miniflare), Node.js compatibility off
npm run fixture:node     # adapter-node consumer: svelte-check, build, start and smoke requests
npm run fixture:workers  # adapter-cloudflare consumer: svelte-check, build, smoke requests in workerd
npm run fixture:web      # web handler on Node and in workerd, compared with the two builds above (run them first)
npm run fixture:public   # public site fixture: svelte-check and build
npm run fixture:ui       # UI fixture page built from the packages' dist: svelte-check and build
npm run test:seo         # SEO checks and Lighthouse budgets against the built public site (needs Chromium)
npm run test:ui          # UI package behavior in Chromium
npm run test:browser     # emailed-link pages and a first sign-in on the built node fixture in Chromium (run fixture:node first)
npm run verify           # all of the above
npm run test:contract    # the BFF against a real Tasselli .NET host (.NET SDK; see docs/content/testing.md)
```

The browser suites need Chromium: run `npx playwright install chromium` once per machine. `npm run test:browser`
also needs `openssl` on the path. The consumer fixtures compile the built packages, so run `npm run build` first.

## Security

Report vulnerabilities privately to [support@tassel.li](mailto:support@tassel.li). Do not open a public issue for them.

## License

[Mozilla Public License 2.0 (MPL-2.0)](LICENSE).
