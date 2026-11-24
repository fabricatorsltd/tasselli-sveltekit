# @fabricatorsltd/tasselli-sveltekit-bff

Runtime-neutral server core for SvelteKit BFF products on the Fabricators Foundation. This prerelease ships the
configuration, trace, transport, providers, request input, hooks and testing subpaths; the sealed context, session,
CSRF and step-up strategies follow in a later prerelease.

Full usage guide: https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/getting-started.md

## `/config` (Workers-safe) and `/config/node` (Node-only)

`config(event)` returns validated, frozen settings for a request. Each distinct set of values is validated once and
cached. Invalid configuration throws `BffConfigurationError` (`code: 'Bff.InvalidConfiguration'`, `status: 503`)
on every request; its `issues` name the variables and never echo values, for the host's log only.

```ts
// Node
import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';
export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' } });

// Cloudflare Workers (SvelteKit 3 has no event.platform there; bindings come from cloudflare:workers)
import { env } from 'cloudflare:workers';
import { bffConfigFromBindings } from '@fabricatorsltd/tasselli-sveltekit-bff/config';
export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env });
```

Variables (after the prefix, `APP_` by default): `PUBLIC_ORIGIN`, `BACKEND_ORIGIN`, `BFF_SECRET`, `TRACE_SECRET`,
`SUPPORTED_LOCALES`, `DEFAULT_LOCALE`, `SUPPORTED_TIMEZONES`, `DEFAULT_TIMEZONE`, `PROVIDERS`; with
`sealedContext: true` also `STATE_DIRECTORY`, `STATE_KEY`, `CONTEXT_COOKIE` (default `__Host-app-context`) and
`SINGLE_NODE`.

Checks: HTTPS origins without path or credentials, public and backend origins distinct, secrets of 32 to 4096
characters (surrounding spaces not counted), trace secret distinct from the BFF secret, locale and zone allowlists, provider ids (and, with
`knownProviders`, only registered ones), and for the store an absolute directory, a 32-byte base64url key, a valid
`__Host-` cookie name and the single-node flag. A list with no entries counts as absent. `defineBffConfig(read,
options)` accepts any other source; a source that throws or returns nothing is a configuration error too.

## `/hooks`, `/transport`, `/providers`, `/input` (Workers-safe)

- `createHandle({ config, routes, paraglide, presentation, pageMarkup, errorPage, hostCheck })` and
  `createHandleError()`: trace, 503 on invalid configuration, 421 on a wrong host, presentation, robots policy,
  security headers and the trace id on every response. Guide: docs/content/hooks.md.
- `createTransport({ config, send, routes, ... }).upstream(event, path, options)`: requests built from scratch,
  anchored route allowlist, header allowlists both ways, Foundation error envelope, `AppError` and `errorResponse`.
- `providerRegistry([google(), microsoft()])`: ids for configuration, origins for `csrf.trustedOrigins` and CSP,
  redirect validation.
- `fromRequestInput`, `requestState`, `quietEvent`: malformed input answers 404, one read per request.

Guide for the last three: docs/content/transport.md.

## `/trace` (Workers-safe)

W3C trace context per request, using Web Crypto only.

- `await traceFromRequest(headers, { trust })`: a new trace; a browser `traceparent` is ignored unless `trust` is
  `'traceparent'` (behind a proxy that overwrites it) or `'cf-ray'` (hashed into a stable trace id).
- `childTraceparent(trace)`: a new span for one backend call.
- `visibleTraceId(trace)`: the backend's id once an answer carried one, else the BFF's.
- `quietly(event, read)`: runs an optional read whose failure is swallowed without changing the visible id.

Hosts add `TraceLocals` to `App.Locals`.

## `/testing` (Workers-safe)

- `requestEvent(init)`: a SvelteKit request event with an in-memory cookie jar that records writes; `event.fetch`
  throws unless stubbed, because backend calls go through the send port.
- `fakeSend(respond, { origin })`: a send port answering from a function or a queue; unexpected calls fail.
- Foundation contract fixtures: `foundationErrorBody`, `foundationErrorResponse`, `foundationSuccessResponse`,
  `errorType`, `foundationContract`. Product extensions of the error envelope are a parameter (`extension` at the top
  level, `error` inside the error object).
