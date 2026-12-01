# Run on Node or on Cloudflare Workers

Every Kit subpath runs on both runtimes unless it is marked Node-only. Runtime modules import no `node:*` module,
never call the global `fetch` and read configuration per request. Each `package.json` lists the marking under
`fabricators.runtime`.

| Subpath | Runtime |
| --- | --- |
| `@tasselli/sveltekit-presentation/time`, `/locale`, `/presentation`, `/accessibility`, `/prefs`, `/client`, `/scope` | Workers-safe |
| `@tasselli/sveltekit-bff` (root, `createBff`), `/config`, `/trace`, `/transport`, `/providers`, `/input`, `/hooks`, `/context`, `/session`, `/csrf`, `/elevation`, `/ceremonies`, `/testing` | Workers-safe |
| `@tasselli/sveltekit-seo/policy`, `/head`, `/schema`, `/sitemap`, `/robots`, `/llms`, `/vitals`, `/Seo.svelte` | Workers-safe (`/vitals` runs in the browser) |
| `@tasselli/sveltekit-bff/config/node` | Node only (`process.env`) |
| `@tasselli/sveltekit-bff/context/file-store` | Node only (sealed files) |
| `@tasselli/sveltekit-ui` (every subpath) | Workers-safe: components render on the server and behave in the browser |
| `@tasselli/sveltekit-tools`, `/seo-checks`, `/seo-checks/playwright` | Build time only (Node, dev dependency); never part of the deployed app |

## Node

Use `bffConfigFromEnv` from `/config/node`. Any SvelteKit Node adapter works; the Kit is tested with
`@sveltejs/adapter-node` 6.

## Cloudflare Workers

Use `bffConfigFromBindings` with the `env` from `cloudflare:workers`. With SvelteKit 3 and
`@sveltejs/adapter-cloudflare` 8 or later there is no `event.platform`; bindings, secrets and `waitUntil` come from
that module.

The Kit itself needs no Node.js compatibility. Since compatibility date 2026-09-01 workerd enables it by default; to
keep Node built-ins out of a Worker, set both opt-out flags in the Wrangler configuration:

```jsonc
{
  "compatibility_date": "2026-11-01",
  "compatibility_flags": ["no_nodejs_compat", "no_nodejs_compat_v2"]
}
```

`@sveltejs/adapter-cloudflare` adds `nodejs_als` for SvelteKit's own request context; that flag does not enable
other Node modules.

## Versions of Tasselli

Each package declares the Tasselli range each concern speaks under `fabricators.tasselli`. In this release:
presentation `>=0.22.0` (`x-locale`, `x-timezone`, `x-resolved-*`), trace `>=0.29.0` (`traceparent`,
`X-Tasselli-TraceId`, `X-Tasselli-Trace-Secret`), session `>=0.29.0 <0.30.0` (`/auth/session/browser/*`, the
authentication state, login values, the `__Host-tasselli-` context and continuation cookies) and stepUp
`>=0.29.0 <0.30.0` (`X-Tasselli-Step-Up` and the elevation window); the BFF's `emailConfirmation` `>=0.30.0` is the
email confirmation by code, whose routes Tasselli maps from 0.30. The session and stepUp contract tests also pass
against a local Tasselli 0.30 commit; their ranges stay as they are until 0.30 is released. Releases before 0.29.0 use the old header and
cookie names, which the Kit no longer speaks. The fixtures and tests describe Tasselli 0.29.0.

`sealedContext()`, `/context`, `elevation()`, `/ceremonies` and `createBff` run on Workers too, but need a context
store; 0.1 ships only the Node file store, so on Workers they wait for a shared store. `createBff` loads and
composes there; without store settings its routes answer 503 `Bff.InvalidConfiguration`.
