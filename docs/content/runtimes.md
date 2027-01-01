# Run on Node or on Cloudflare Workers

Every Kit subpath runs on both runtimes unless it is marked Node-only. Runtime modules import no `node:*` module,
never call the global `fetch` and read configuration per request. Each `package.json` lists the marking under
`fabricators.runtime`.

| Subpath | Runtime |
| --- | --- |
| `@tasselli/sveltekit-presentation/time`, `/locale`, `/presentation`, `/accessibility`, `/prefs`, `/client`, `/scope` | Workers-safe |
| `@tasselli/sveltekit-presentation/realtime-client` | Workers-safe; runs in the browser with the product's `@microsoft/signalr` |
| `@tasselli/sveltekit-presentation/presence-client` | Workers-safe; runs in the browser |
| `@tasselli/sveltekit-presentation/search-client` | Workers-safe; runs in the browser |
| `@tasselli/sveltekit-bff` (root, `createBff`), `/config`, `/trace`, `/transport`, `/providers`, `/input`, `/hooks`, `/context`, `/session`, `/csrf`, `/elevation`, `/ceremonies`, `/testing`, `/realtime`, `/notifications`, `/presence`, `/webhooks`, `/workflows`, `/search` | Workers-safe (`/realtime` relays on Workers; on Node it needs `/node-server`) |
| `@tasselli/sveltekit-seo/policy`, `/head`, `/schema`, `/sitemap`, `/robots`, `/llms`, `/vitals`, `/Seo.svelte` | Workers-safe (`/vitals` runs in the browser) |
| `@tasselli/sveltekit-bff/config/node` | Node only (`process.env`) |
| `@tasselli/sveltekit-bff/context/file-store` | Node only (sealed files) |
| `@tasselli/sveltekit-bff/node-server` | Node only: `startNodeServer`, the entry around adapter-node's build with the realtime upgrade listener and byte relay, the [one-click unsubscribe forwarder](notifications.md#node) and an optional [HTTPS listener](#https-without-a-proxy), `openUpstreamSocket` ([realtime](realtime.md#node)) and `nodeHubConnector`, the upstream of the [notification stream](notifications.md#the-stream) |
| `@tasselli/sveltekit-bff/unsubscribe-worker` | Workers only: `createUnsubscribeWorker`, the [one-click unsubscribe forwarder](notifications.md#cloudflare-workers) as a Worker module of its own |
| `@tasselli/sveltekit-bff/context/durable-object` | Workers only (Durable Objects); imports nothing from Node or `cloudflare:workers` |
| `@tasselli/sveltekit-bff/context/development` | Workers-safe, in `vite dev` only: [the store of a development server](#a-development-server-without-durable-objects) |
| `@tasselli/bff/web` | Workers-safe: the [handler for an application without SvelteKit](web-handler.md) |
| `@tasselli/bff/node` | Node only: `createNodeListener` and `unsubscribeRoute` for [that handler](web-handler.md#node), and what `/node-server` is made of |
| `@tasselli/sveltekit-ui` (every subpath) | Workers-safe: components render on the server and behave in the browser |
| `@tasselli/sveltekit-tools`, `/seo-checks`, `/seo-checks/playwright` | Build time only (Node, dev dependency); never part of the deployed app |

## Node

Use `bffConfigFromEnv` from `/config/node`. Any SvelteKit Node adapter works; the Kit is tested with
`@sveltejs/adapter-node` 6. A product that serves a [realtime hub](realtime.md) starts adapter-node's build with
`startNodeServer` from `/node-server` (`node server.js`) instead of `node build/index.js`, and develops it with
`vite build` plus `node server.js`: `vite dev` does not serve upgrades in 0.4.0.

`fileContextStore` deletes the record of a signed-in browser 31 days after its last write (`pruneAfterMs`) and that of a
browser without a session after 4 hours, unless [it holds more](session.md#how-long-a-record-is-kept). It looks for them
once an hour. Limit the requests of each client address at the reverse proxy, on
[the routes a browser reaches without signing in](session.md#limit-the-requests-of-a-client).

Behind a reverse proxy set `ADDRESS_HEADER` (and `XFF_DEPTH` for `X-Forwarded-For`) and let nobody reach the Node port but
the proxy: listen on `127.0.0.1` when the proxy is on the same machine (`HOST=127.0.0.1`), or close the port in the
firewall. Whoever reaches it directly writes the header, and so their address, themselves. The header must hold one IP
address: the Kit leaves out a port, brackets and a zone, and does not send a list or a name to the backend
([the client address](transport.md#client-address)). The Kit's own caps count an IPv6 client by its /64 network.

adapter-node refuses a request body over 512 KB, for the whole application. One that [takes files](transport.md#uploads) sets
`BODY_SIZE_LIMIT` to its largest `maxBytes`, and the reverse proxy in front needs the same limit at least.

### HTTPS without a proxy

By default the server speaks plain HTTP, for a reverse proxy that ends TLS. Where no proxy does, or where the proxy
encrypts again toward the app, `startNodeServer` serves HTTPS with a certificate and its key:

```js
// server.js
import { startNodeServer } from '@tasselli/sveltekit-bff/node-server';

await startNodeServer({
  build: new URL('./build/', import.meta.url),
  https: { certFile: '/etc/app/tls/fullchain.pem', keyFile: '/etc/app/tls/privkey.pem' },
});
```

- Both files are PEM: the server's certificate followed by its intermediates, and its private key without a
  passphrase. `https: { cert, key }` takes the same content as strings or buffers instead.
- TLS 1.2 is the oldest version served (`node --tls-min-v1.3` raises that, and no flag lowers it), over HTTP/1.1. The
  address answers HTTPS only: a plain HTTP request gets no HTTP answer and no redirect.
- adapter-node's server still does the listening, so `HOST`, `PORT`, `SOCKET_PATH`, socket activation, the timeouts,
  `BODY_SIZE_LIMIT`, `SHUTDOWN_TIMEOUT` and the realtime upgrades work as over HTTP. The line it logs at the start still
  says `http://`; the wrapper logs one of its own. A TLS handshake that takes over 10 seconds ends the connection. The
  end of `SHUTDOWN_TIMEOUT` closes the realtime connections too, so keep `shutdownSpreadMs` below it.
- No header has to say `https`: without `PROTOCOL_HEADER` adapter-node takes the request origin as https, which the
  origin checks and the `Secure` cookies need. When browsers connect directly, set `ORIGIN` to the public origin, or
  adapter-node takes the host from each request, and leave `PROTOCOL_HEADER`, `HOST_HEADER`, `PORT_HEADER` and
  `ADDRESS_HEADER` unset, since a browser could send those headers itself. The warning about `ADDRESS_HEADER` is still
  logged once, and does not apply without a proxy.
- A file that is missing or cannot be read, or a key that does not belong to the certificate, ends the process with code
  1 before anything listens. The message names the option and an error code, never the path or the content.

**A renewed certificate:** on `SIGHUP` the server reads both files again (`kill -HUP <pid>`, for example from the hook of
the tool that renews them). Open connections keep the certificate they started with. When the new files cannot be used,
the server logs why and keeps the certificate it has. Closing the terminal sends `SIGHUP` as well, so with files it no
longer ends the server. With `cert` and `key` nothing is read again: `SIGHUP` ends the process, as it does by default, and
a new certificate needs a restart. On Windows every new certificate needs one.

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
other Node modules. A Worker that relays a [realtime hub](realtime.md#cloudflare-workers) also sets
`no_web_socket_compression` and needs an edge rate limiting rule on the realtime prefix.

The Kit needs compatibility date 2024-11-11 or later: before it `fetch` refuses the `cache: 'no-store'` of every backend
call, and before 2024-10-14 a request is never told that the one it waits for has ended, so it would wait for
[the lock of its browser](session.md#parallel-calls-of-one-browser) until the time limit. The flag
`no_handle_cross_request_promise_resolution` brings that wait back: leave it out, also when a warning of the runtime
suggests it.

Give `createBff` (or `createSession`) `waitUntil` from `cloudflare:workers`. Without it a refresh of the session ends with
the page that sent it, and the person may have to sign in again: see
[a refresh whose request ends first](session.md#a-refresh-whose-request-ends-first).

## Versions of Tasselli

Each package declares the Tasselli range each concern speaks under `fabricators.tasselli`. Every range ends
before 0.41.0, the first minor release the Kit has not been checked against: 0.40.x is the verified line. Presence needs
0.35.0, the release that added it. The account change support needs 0.36.0, the release that added it. Webhooks, search
and usage need 0.37.0, the release that added them. The approval with the device key needs 0.39.0, the release that added
it, and the workflows need 0.40.0. The lower bound is the oldest release the [contract test](testing.md#the-kits-contract-test) passes for that
concern, run against 0.32.0, 0.33.0, 0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0, 0.39.1 and 0.40.0 in CI. The Kit no longer supports Tasselli before 0.32.0 (0.4.x keeps 0.29.1 and later).

| Concern | Range | What it speaks |
| --- | --- | --- |
| presentation | `>=0.32.0 <0.41.0` | `x-locale`, `x-timezone`, `x-resolved-*` |
| trace | `>=0.32.0 <0.41.0` | `traceparent`, `X-Tasselli-TraceId`, `X-Tasselli-Trace-Secret` |
| session | `>=0.32.0 <0.41.0` | `/auth/session/browser/*` with revoke by id, the authentication state, login values, the `__Host-tasselli-` context and continuation cookies |
| stepUp | `>=0.32.0 <0.41.0` | `X-Tasselli-Step-Up` and the elevation window; a revocation past the sign-in age takes one proof |
| detection | `>=0.32.0 <0.41.0` | `UseTasselliHoneypots` behind `UseBffClientIp`, for `/honeypot` |
| emailConfirmation | `>=0.32.0 <0.41.0` | `MapTasselliEmailConfirmation`, for the email confirmation by code |
| sessionList | `>=0.32.0 <0.41.0` | `GET /auth/session/browser/sessions` |
| runtimeLogin | `>=0.32.0 <0.41.0` | Tasselli's runtime external login on the fixed callback `/auth/external/callback`, served by `oidcCallback()`; `oidcOwnCallback()` serves [the own return addresses](ceremonies.md#a-return-address-for-each-provider), which need 0.40.0 |
| realtime | `>=0.32.0 <0.41.0` | `MapTasselliRealtime` hubs through `/realtime` and `/node-server`, with the immediate close of a revoked session's connections |
| notifications | `>=0.32.0 <0.41.0` | `MapTasselliNotifications` for `/notifications`; and `MapTasselliNotificationUnsubscribe` for the one-click unsubscribe forwarders; the removal of a notification and the push channel need the release after 0.40.0 |
| providerReauthentication | `>=0.33.0 <0.41.0` | `AddTasselliIdentityOidcReauthentication`, for `providerReauthentication()` and `/reauthentication/external/complete`; an older backend answers 404 and the flow is not offered |
| factorRename | `>=0.34.0 <0.41.0` | `PATCH factors/{factorId}`, for `/factors/rename`, and the last use of a method in the factor list |
| access | `>=0.34.0 <0.41.0` | `AddTasselliAccess`: the `access` member of the authentication state, and the codes `Authentication.AccessDenied`, `Authentication.AccessPolicyUnavailable`, `Authentication.MfaSetupRequired` and `Authentication.MfaLoginRequired`; with `EvaluateEveryRequest` (0.39.0) the first two can answer any signed-in request, which does not end the session |
| actionConfirmation | `>=0.34.0 <0.41.0` | `AddTasselliActionConfirmation` and `POST /action-confirmations/verify`; a host before 0.37.0 compares the phrase with its bidi embeddings, overrides and isolates, so a phrase that holds them cannot be confirmed there, as before 0.8.0 |
| rememberedFactor | `>=0.34.0 <0.41.0` | The remembered second factor of the conditional access policy |
| presence | `>=0.35.0 <0.41.0` | `MapTasselliPresence` and `MapTasselliPresenceHub`, for `/presence` ([presence](presence.md)); a host before 0.35.0 answers 404 and the browser helper stops |
| search | `>=0.37.0 <0.41.0` | `MapTasselliSearch`, for `/search` ([search](search.md)); a host before 0.37.0 answers 404 and the search client stops |
| usage | `>=0.37.0 <0.41.0` | `MapTasselliUsage`, for `/usage`; a host before 0.37.0 answers 404 and the recorder stops |
| accountChange | `>=0.36.0 <0.41.0` | `AccountChange.Mode = FreshFactor`: the `accountChange` member of the state, the `purpose` of a step-up or reauthentication, the codes `Authentication.AccountChangeProofRequired` and `Authentication.RecentFactorCooldown` ([fresh factor for account changes](ceremonies.md#fresh-factor-for-account-changes)); a host in `Session` mode, or older, writes none of them and the Kit sends no purpose |
| webhooks | `>=0.37.0 <0.41.0` | `MapTasselliWebhooks` for `/webhooks` ([webhooks](webhooks.md)); a host before 0.37.0 answers 404 |
| deviceKeyApproval | `>=0.39.0 <0.41.0` | `AddTasselliDeviceKeyApprovals`: the method `deviceKeyApproval`, its two routes at sign-in and two at step-up, and the codes `Authentication.ApprovalRefused` and `Authentication.ApprovalExpired` ([approval with the device key](ceremonies.md#approval-with-the-device-key)); a host that does not register it, or older, never lists the method |
| workflows | `>=0.40.0 <0.41.0` | `MapTasselliWorkflows` for `/workflows` ([workflows](workflows.md)); a host before 0.40.0 answers 404 |

Releases before 0.29.0 use the old header and cookie names, which the Kit no longer speaks. The `/testing` fixtures
describe the Tasselli 0.29.0 wire, which 0.30 keeps.

### Request signal

A search aborted by the browser reaches the host only on a runtime that aborts `request.signal` when the client disconnects
(`abortWithRequest`, see [search](search.md#cancellation)). On Cloudflare Workers `request.signal` aborts on a disconnect
with the compatibility flag `enable_request_signal`, which the Cloudflare compatibility flags page lists as the default for
compatibility dates from 2026-11-17 on; an older date opts in with the flag. Read from that page, not run on a Worker:
UNVERIFIED in the Kit's own Workers tests. Without the signal the search is not cancelled early and ends at the host's
`Deadline`. On Node, SvelteKit's `getRequest` (`@sveltejs/kit/node`, 3.2.0) aborts the request signal when the response closes before it ended, which is
a client disconnect (read in its source, not run against a disconnect); the Kit's own Node server (`/node-server`) builds no
browser request, so it is not involved.

A Node host must cancel the response body when the browser leaves, as SvelteKit's own adapter does: an open notification or
presence stream ends on that cancel, and an aborted `request.signal` alone may not reach it.

### The context store on Workers

`sealedContext()`, `/context`, `elevation()`, `/ceremonies` and `createBff` need a context store. On Workers use
`durableObjectContextStore` from `/context/durable-object`: one Durable Object per browser, named by
[a digest of its id](session.md#the-context-store) and shared by every Worker instance, with the version checks of the port (a stale write loses with `false`, a rotation moves the record
only from the version it read) and an alarm that deletes a record not written for `pruneAfterMs`. KV cannot serve:
it has no compare-and-swap. Declare the shared store in the configuration, so `STATE_DIRECTORY` and `SINGLE_NODE`
are not needed:

```ts
import { env, waitUntil } from 'cloudflare:workers';
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { durableObjectContextStore } from '@tasselli/sveltekit-bff/context/durable-object';

export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env, sealedContext: true, contextStore: 'shared' });
export const bff = createBff({ config, store: durableObjectContextStore(() => env.CONTEXT_STORE), bindings: () => env, routes, waitUntil });
```

The first argument is the binding, or a function that returns it. A build that imports this module has no binding, and
`durableObjectContextStore(env.CONTEXT_STORE)` throws there. The function is called at each use of the store and never at
creation, so the module loads; without a binding the request answers 503 `Bff.ContextUnavailable` and the log says
`Context read failed: ESTOREBINDING`. The name in `env` is then not the one in the Wrangler configuration.

| Option | Default | Purpose |
| --- | --- | --- |
| `pruneAfterMs` | 31 days | A record not written for this long reads as absent and its alarm deletes it; keep it at least the context lifetime (30 days by default); at most 400 days. The record of a browser without a session goes after 4 hours, unless [it holds more](session.md#how-long-a-record-is-kept) |
| `maxRecordBytes` | 131072 | The largest sealed record; a larger one fails with `ESTORETOOLARGE` (503 `Bff.ContextUnavailable`) and changes nothing; at most 1048576 |

The Worker that `@sveltejs/adapter-cloudflare` generates exports only its fetch handler, so host the
`ContextStoreObject` class in a small Worker of its own and bind it from the SvelteKit Worker with `script_name`:

```ts
// context-store/src/index.ts, deployed as product-context-store
export { ContextStoreObject } from '@tasselli/sveltekit-bff/context/durable-object';
export default { fetch: () => new Response(null, { status: 404 }) };
```

```jsonc
// context-store/wrangler.jsonc
{
  "name": "product-context-store",
  "main": "src/index.ts",
  "durable_objects": { "bindings": [{ "name": "CONTEXT_STORE", "class_name": "ContextStoreObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ContextStoreObject"] }]
}

// the SvelteKit app's wrangler.jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "CONTEXT_STORE", "class_name": "ContextStoreObject", "script_name": "product-context-store" }]
  }
}
```

The object keeps the name it was created for and refuses any request naming another one. A rotation creates the new
record, then removes the old one only if it still holds the version read; if that loses, the new record is removed
again. A rotation interrupted between the two steps leaves a record under an id no browser holds, which its alarm
deletes.

When the removal of the old record has an unknown outcome (the call throws after the object may have applied it),
the rotation fails with 503 `Bff.ContextUnavailable` and the browser keeps the old id. If the removal did apply, the
next request finds no record and starts a new context: the person is signed out, and the backend session cookies
stay sealed under the new id until its alarm. The store does not try to recover, since an absent old record cannot
tell a finished rotation from a concurrent sign-out. Two rotations of a context that was never stored both succeed,
as with the file store; the browser keeps the last cookie and the other record waits for its alarm.

The class requires SQLite storage (`new_sqlite_classes` in the migration). The key-value storage backend limits a
stored value to 128 KiB, which a record at the default `maxRecordBytes` exceeds, and new key-value classes can no
longer be created on most accounts.

Each browser that writes a record is a Durable Object that lives until its alarm: `pruneAfterMs` after the last write
of a signed-in browser, 4 hours after that of a browser without a session. The store sends the time with each write, so
the Worker that hosts `ContextStoreObject` needs no new deployment for it. Limit the requests of each client address with
an edge rate limiting rule, on
[the routes a browser reaches without signing in](session.md#limit-the-requests-of-a-client).

### A development server without Durable Objects

A development server that runs in the Workers runtime has no files for `fileContextStore`, and the Durable Object needs a
second Worker beside it. `developmentContextStore()` keeps the records in the memory of the server instead:

```ts
// src/lib/server/bff.ts
import { env, waitUntil } from 'cloudflare:workers';
import { dev } from '$app/env';
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { developmentContextStore } from '@tasselli/sveltekit-bff/context/development';
import { durableObjectContextStore } from '@tasselli/sveltekit-bff/context/durable-object';
import { routes } from './routes';

export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env, sealedContext: true, contextStore: 'shared' });
const store = dev ? developmentContextStore() : durableObjectContextStore(() => env.CONTEXT_STORE);
export const bff = createBff({ config, store, bindings: () => env, routes, waitUntil });
```

| Command | `dev` | The store |
| --- | --- | --- |
| `vite dev` | `true` | `developmentContextStore()`, in memory |
| `vite build`, which imports the module and has no binding | `false` | `durableObjectContextStore`, whose function is not called |
| The deployed Worker | `false` | `durableObjectContextStore`, which reads the binding at each use |

The records survive the reload of a module and not a restart, which signs everyone out. The configuration stays the one of
production, `contextStore: 'shared'` included. On Node, use `fileContextStore` in `vite dev` too.

Two barriers keep it out of production:

- **It is not in a production build.** Vite sets the export condition `development` for its development server. Under any other
  condition the module holds a function that throws, so a production build that calls it stops when the module loads.
  A build made with that condition, such as one run with `NODE_ENV=development`, does contain the store: there the second
  barrier refuses it.
- **It works only on this machine.** Unless `PUBLIC_ORIGIN` is `localhost`, a name under it (`app.localhost`) or a loopback
  address, every request that opens the context answers 503 `Bff.InvalidConfiguration`, and the log says why. So a phone on
  the local network cannot use this store. `namespacedStore` keeps the rule; a store of your own that wraps this one
  carries its `development` member over.

### A backend behind a binding

When the backend is reachable only through a Workers service binding or a VPC binding, set `BACKEND_BINDING` to the
binding name instead of `BACKEND_ORIGIN` and pass `bindings: () => env` to `createBff` or `createTransport`; see
[Reach the backend through a binding](transport.md#reach-the-backend-through-a-binding).
