# Tasselli SvelteKit (the Kit)

Tasselli ([tassel.li](https://tassel.li)), a product by Fabricators: SvelteKit packages for browser products whose
backend runs on the Tasselli .NET packages. The Kit models a
browser, a session, a signed-in person and the Tasselli wire contracts; product concepts (tenants, workspaces,
roles, branding, navigation) stay in the product and reach the Kit through options and callbacks.

Status: `0.2.0` in progress. Not published yet.
Releases go to the public npm registry under `@tasselli` ([releasing](docs/content/releasing.md)).

## Documentation

Usage guides live in [docs/content](docs/content/overview.md): getting started, configuration, presentation and
time, accessibility preferences, server hooks, transport, session, ceremonies, trace, message catalogs, indexing,
public pages, SEO checks, the UI primitives, the sign-in and security screens, testing, development and runtimes.

## Packages

All packages share one version (lockstep). Consumers pin exact versions.

| Package | Kind | In this release |
| --- | --- | --- |
| `@tasselli/sveltekit-presentation` | runtime, isomorphic | `/time`, `/locale`, `/presentation`, `/accessibility`, `/prefs`, `/client`, `/scope` |
| `@tasselli/sveltekit-bff` | runtime, server only | `.` (`createBff`), `/config`, `/config/node`, `/trace`, `/transport`, `/providers`, `/input`, `/hooks`, `/context`, `/context/file-store`, `/session`, `/csrf`, `/elevation`, `/ceremonies`, `/testing` |
| `@tasselli/sveltekit-tools` | dev dependency | catalog checks, catalog text guard, dev server hardening, instance lock, `tasselli-sveltekit-tools` CLI; 0.2.0: `/seo-checks`, `/seo-checks/playwright` |
| `@tasselli/sveltekit-seo` | runtime, isomorphic | `/policy`, `/robots`; 0.2.0: `/head`, `/schema`, `/sitemap`, `/llms`, `/vitals`, `/Seo.svelte` |
| `@tasselli/sveltekit-ui` | runtime, isomorphic (Svelte 5) | 0.2.0: `/Dialog.svelte`, `/ConfirmDialog.svelte`, `/Field.svelte`, `/DataTable.svelte`, `/Toast.svelte`, `/Select.svelte`, `/Notice.svelte`, `/StepUpDialog.svelte`, `/AuthFlow.svelte`, `/SecurityPanel.svelte`, `/AccessibilityPanel.svelte`, `/UiProvider.svelte`, `/context`, `/messages`, `/messages/en.json`, `/toast`, `/confirm`, `/focus`, `/ceremony`, `/passkeys`, `/stepup`, `/preferences`, `/theme.css` |

Each subpath is Workers-safe unless marked Node-only; the marking lives in each `package.json` under
`fabricators.runtime`, next to the Tasselli wire range each concern speaks (`fabricators.tasselli`). In this
release only `@tasselli/sveltekit-bff/config/node` and `/context/file-store` are Node-only; `@tasselli/sveltekit-tools` runs at build
time only.

## Known limits in 0.1.0

- No shared or Workers-compatible context store: the session, ceremonies and step-up run on one Node process with
  the sealed-file store (`/context/file-store`). On Workers, only the parts that need no store work.
- No per-browser rate limit in the BFF: a client that reads the CSRF token on purpose can create context records,
  which hourly pruning removes. Rate limiting belongs to the host or the edge.
- Apple's OIDC `form_post` callback is untested against SvelteKit's `csrf.trustedOrigins`.

## Rules the code follows

- Runtime packages import no `node:*` module and never call the global `fetch`; Node-only code lives in named
  subpaths.
- Configuration is read per request through `config(event)`; invalid configuration throws
  `BffConfigurationError` (`Bff.InvalidConfiguration`, 503) on every request.
- Security-relevant defaults fail closed.

## Commands

Node 22.17 or later.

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
npm run fixture:public   # public site fixture: svelte-check and build
npm run fixture:ui       # UI fixture page built from the packages' dist: svelte-check and build
npm run test:seo         # SEO checks and Lighthouse budgets against the built public site (needs Chromium)
npm run test:ui          # modal dialog, shift skip, step-up over a confirmation and sign-in behavior of the UI package in Chromium
npm run test:browser     # the emailed-link pages and a new browser's first sign-in on the built node fixture in Chromium (run fixture:node first)
npm run verify           # all of the above (CI runs test:seo, test:ui and test:browser in their own jobs)
npm run test:contract    # the BFF against a real Tasselli 0.29.0 host (.NET 10 SDK; see docs/content/testing.md)
npm run release:preflight -- --tag v<version>  # pack and dry-run publish each package (after build; docs/content/releasing.md)
```

`npm run test:seo`, `npm run test:ui` and `npm run test:browser` drive Chromium through Playwright: run `npx playwright install chromium` once per
machine before them or `npm run verify`. Locally a missing Lighthouse skips its tests; in CI it fails them. Lighthouse
is pinned to 12.8.2 because version 13 needs Node 22.19 and the Kit supports 22.17.
`npm run test:browser` also needs `openssl` on the path: its sign-in test reaches the fixture over https through a
TLS front with a certificate made for the run.

The consumer fixtures compile the built packages (run `npm run build` first) with a Vite plugin (`scripts/runtime-guard.mjs`) that fails the build when a Kit runtime
module imports a Node built-in.

## Packaging

ESM only. Each subpath export carries `types`, `svelte` and `default`, all pointing at the built `dist`, so every host
runs the artifact the Kit tests. The TypeScript source ships next to it for source maps. The Kit's own tests resolve
the packages to their source (`scripts/source-aliases.mjs`), so they never run against a stale build.

## License

[Mozilla Public License 2.0](LICENSE).
