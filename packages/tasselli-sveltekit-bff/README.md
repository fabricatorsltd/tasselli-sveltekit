# @tasselli/sveltekit-bff

Runtime-neutral server core for SvelteKit BFF products on Tasselli: configuration, trace, transport, identity
providers, request input, server hooks, the sealed context, sessions, CSRF, step-up, the login and security
ceremonies, emailed links, honeypot reporting, realtime hubs, the notification inbox and test helpers. Every subpath is
Workers-safe except `/config/node`, `/context/file-store` and `/node-server`, which are Node-only, and
`/context/durable-object` and `/unsubscribe-worker`, which are Workers-only.

Requirements: Node 22.17 or later, `svelte` 5.57.3 or later, `@sveltejs/kit` 3.2.0 or later. ESM only; import by
subpath. All Kit packages share one version; pin it exactly. The code is in `@tasselli/bff`, a dependency without
SvelteKit; this package exports its names, with the types bound to `RequestEvent`. The backend side of these flows is
described in the Tasselli guides: [BFF authentication](https://docs.fabricators.dev/tasselli/0.29.1/guides/bff-authentication/),
[strong authentication](https://docs.fabricators.dev/tasselli/0.29.1/guides/strong-authentication/) and
[one-time intents](https://docs.fabricators.dev/tasselli/0.29.1/guides/one-time-intents/).

## `.` (`createBff`)

`createBff(options)` composes the context layer, the session and its transport, step-up and the ceremonies from one
options object (`config`, `store`, `routes`, `product`, `providers`, `returnTarget`, `ceremonies`, `oidc`, ...). It
returns `config`, `layer`, `session`, `transport`, `elevation`, `ceremonies` and `providers`, plus the route handlers
`operation`, `getState`, `navigate`, `oidcCallback`, `oidcOwnCallback` and `cancel`:

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
import { fileContextStore } from '@tasselli/sveltekit-bff/context/file-store';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en'], baseLocale: 'en' }, sealedContext: true });
export const bff = createBff({ config, store: fileContextStore({ directory: process.env.APP_STATE_DIRECTORY! }), routes: productRoutes });

// src/routes/api/state/+server.ts
export const GET = bff.getState;
// src/routes/api/login/password/+server.ts
export const POST = bff.operation('/login/password');
```

A missing `config` or `store`, or an OIDC ceremony without its provider or `oidc.returnPath`, throws `TypeError` at
construction. The root entry imports neither the file store nor `/config/node`, so it loads on Workers.

## `/config` (Workers-safe) and `/config/node` (Node-only)

`config(event)` returns validated, frozen settings for a request. Each distinct set of values is validated once and
cached. Invalid configuration throws `BffConfigurationError` (`code: 'Bff.InvalidConfiguration'`, `status: 503`)
on every request; its `issues` name the variables and never echo values, for the host's log only.

```ts
// Node
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' } });

// Cloudflare Workers (SvelteKit 3 has no event.platform there; bindings come from cloudflare:workers)
import { env } from 'cloudflare:workers';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env });
```

Variables (after the prefix, `APP_` by default): `PUBLIC_ORIGIN`, `BACKEND_ORIGIN` or `BACKEND_BINDING` (at least
one), `BFF_SECRET`, `TRACE_SECRET`, `SUPPORTED_LOCALES`, `DEFAULT_LOCALE`, `SUPPORTED_TIMEZONES`, `DEFAULT_TIMEZONE`,
`PROVIDERS`; with `sealedContext: true` also `STATE_KEY`, `STATE_KEY_PREVIOUS` (optional), `CONTEXT_COOKIE` (default `__Host-app-context`) and, unless
`contextStore: 'shared'`, `STATE_DIRECTORY` and `SINGLE_NODE`. On Node, with `secretFiles: true`,
`BFF_SECRET`, `TRACE_SECRET`, `STATE_KEY` and `STATE_KEY_PREVIOUS` can come from a file named by the same variable with the suffix `_FILE`.

Checks: HTTPS origins without path or credentials (a backend origin next to a binding may be HTTP), a backend
origin or binding name, public and backend origins distinct, secrets of 32 to 4096
characters (surrounding spaces not counted) with at least 5 different ones, BFF secret, trace secret and state key all distinct, locale and zone allowlists, provider ids (and, with
`knownProviders`, only registered ones), and for the store an absolute directory, a 32-byte base64url key, a valid
`__Host-` cookie name and the single-node flag. A list with no entries counts as absent. `defineBffConfig(read,
options)` accepts any other source; a source that throws or returns nothing is a configuration error too.

## `/hooks`, `/transport`, `/providers`, `/input` (Workers-safe)

- `createHandle({ config, routes, paraglide, presentation, pageMarkup, errorPage, hostCheck })` and
  `createHandleError()`: trace, 503 on invalid configuration, 421 on a wrong host, presentation, robots policy,
  security headers and the trace id on every response.
- `createTransport({ config, send, bindings, routes, ... }).upstream(event, path, options)`: requests built from scratch,
  anchored route allowlist, header allowlists both ways, Tasselli error envelope, `AppError` and `errorResponse`.
  With `BACKEND_BINDING`, the default send port uses that binding in `bindings(event)` and never the network.
  A route marked `download: true` gives a file as a stream instead, and one with `upload` takes a file (`/files`, below).
- `providerRegistry([google(), microsoft()])`: ids for configuration, origins for `csrf.trustedOrigins` and CSP,
  redirect validation.
- `fromRequestInput`, `requestState`, `quietEvent`: malformed input answers 404, one read per request.

## `/files` (Workers-safe)

`fileResponse(result, { inline })`: the answer that gives the browser the file of a `download` route. The browser saves it,
or with `inline: true` may show an image or plain text; the type comes from a list of the Kit, never from the backend, and
`createHandle` keeps its headers.

`withUpload(bff, event, path, action)`: takes a file of a signed-in person, up to 10 MiB, on a route with `upload`. It is read
without the browser's lock, kept in memory within `uploadBudgetBytes`, and sent again as it is after a refresh. With `{ stepUp: true }` it goes with an
elevation window, through `stepUpWrite`.
`forwardUpload(transport, event, path, action)` does so for a body without a session, such as a signed webhook.

## `/honeypot` (Workers-safe)

`createHoneypotHandle({ config, send, paths, waitUntil })`: composed after `createHandle`, it forwards hits on decoy
paths to the host's `UseTasselliHoneypots` as a `GET` of the configured entry, with the BFF secret and the client
address from `getClientAddress()`. Fire-and-forget, limited per source, per minute and in flight; the decoy gets the
app's own answer. `defaultHoneypotPaths` is the Tasselli default list. The host needs `UseBffClientIp` and
`TrustedClientAddress = true`.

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
- Tasselli contract fixtures: `tasselliErrorBody`, `tasselliErrorResponse`, `tasselliSuccessResponse`,
  `errorType`, `tasselliContract`. Product extensions of the error envelope are a parameter (`extension` at the top
  level, `error` inside the error object).

## `/context` (Workers-safe) and `/context/file-store` (Node-only)

- `createContextLayer({ config, store, product })`: the sealed per-browser context behind the session, CSRF and
  step-up. A context is stored only when it changed; the CSRF token is derived, not stored.
- `defineProductContext({ initial, validate, on })`: the product's slot, with one reducer per identity event
  (`signIn`, `signOut`, `revokeAll`, `sessionExpired`, `noSession`, `securityResetFinished`).
- `namespacedStore(store, namespace)`: several products or environments share one store without reading each other's
  records (give each its own `STATE_KEY` too).
- `fileContextStore({ directory, pruneAfterMs, replaceStale })`: one sealed file per browser in a private directory,
  for one Node process (a lock file refuses a second one). Call `store.close()` on shutdown.
- `durableObjectContextStore(namespace, { pruneAfterMs, maxRecordBytes })` and `ContextStoreObject`
  (`/context/durable-object`, Workers only): one Durable Object per browser, shared by every instance, with
  compare-and-swap writes and rotations and alarm-based pruning. Use it with `contextStore: 'shared'`.
- Both stores keep the record of a signed-in browser for `pruneAfterMs` (31 days) and that of a browser without a session
  for 4 hours after its last write.

`/transport` exports `Dispatch` and `NotDispatched`. The optional, reserved send-target field `dispatch` handles
every request to a target that sets it. A trusted adapter must send the request unchanged or return the exact
token supplied for that attempt, only if no network, binding or queue received it and it cannot be sent later.
Never catch a fetch, binding or queue error and return the token. The retry is immediate, with no backoff.
It only helps when the local admission decision can change within the same request. Rate limiters, circuit breakers
and maintenance flags with a fixed decision gain nothing.

An elevation exchange with a held proof and a string binding can make one additional attempt with the original
request after rechecking the proof and binding in the opened context. The backend validates the frozen binding
when another process changes the session.

## `/session`, `/csrf`, `/elevation`

- `createSession({ layer, transport, onUnauthorized, stateProduct, stateCheck, stateView, preferredLocale })`: binds
  the browser to the backend, keeps and refreshes its session, signs people in and out and reads the authentication
  state. The strategies default to `sealedContext()` (session) and `tasselliSession()` (CSRF, from `/csrf`).
- `createElevation({ session, returnTarget, replayElevation })`: step-up for sensitive writes. `stepUpWrite` sends
  a held proof in the Tasselli step-up header or opens the session's elevation window.
  `replayElevation: 'same-proof'` is off by default. It allows one held-proof `/elevate` replay after loss or a
  backend 5xx and an authenticated state read with no live window. With `createBff`, set it under `stepUp`.
  Use it with Tasselli .NET 0.29 same-proof semantics: the same subject, session and binding consume the proof once
  and recover the original window without extending it. Expiry, replacement or rebinding ends recovery. This applies
  only to `/elevate`. The protected write is sent once per elevation recovery.
- Each module names the context fields it owns (`sessionContextFields`, `csrfContextFields`,
  `elevationContextFields`); `identityContextFields` (`/context`) lists the values dropped when the person changes.

## `/ceremonies` and `/links`

- `createCeremonies(options)` and `ceremonyTable({ enable })`: password, second-factor, passkey, email-link and OIDC
  login, password reset and change, step-up, factor enrollment and removal, recovery codes and the session functions as
  BFF operations that answer `{ state, value }`. Each operation admits the browser write, keeps a receipt of it and adds
  what only the BFF holds (backend request ids, the login continuation, challenge ids, step-up proofs), which never
  reaches the browser. From 0.4.2, `providerReauthentication({ provider, returnPath })` and the
  `/reauthentication/external/complete` operation serve Tasselli 0.33's provider reauthentication, its proof held the
  same way.
- `/links` (no imports, safe in a universal load): `linkPageHeaders` for the page an emailed link opens
  (`Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`), `buildLink(settings,
  path, token)` for the absolute link a mail carries (token in the fragment), and `tasselliLinkToken` for the token's
  shape.

## `/realtime` (Workers-safe) and `/node-server` (Node-only)

- `createRealtime(bff, { hubs })`: a SignalR hub mapped with Tasselli 0.32's `MapTasselliRealtime` reaches the browser
  at `wss://<app>/realtime/<hub>`, WebSockets only. `realtime.handle` goes first in `sequence(...)`, before
  `createHandle`: it checks each upgrade (exact `Origin`, the context cookie, the per-browser, per-address and
  per-process caps), opens the hub handshake with the sealed session and relays on Workers. `realtime.prepare` is the
  POST the client helper sends before every connect. A sign-out, expiry or sign-in through the BFF ends the browser's
  connections. A Worker that relays needs the `no_web_socket_compression` compatibility flag.
- `startNodeServer({ build, realtime: { tls } })`: the Node entry around adapter-node's build (`node server.js`
  instead of `node build/index.js`) that serves the upgrades; `realtime: false` starts a build without a hub.
  `nodeHubConnector({ tls })` is the upstream of the notification stream on Node. `unsubscribe: { config }` adds the
  one-click unsubscribe forwarder. `https: { certFile, keyFile }` serves HTTPS without a proxy in front; see
  [HTTPS without a proxy](../../docs/content/runtimes.md#https-without-a-proxy).

## `/presence` (Workers-safe)

- `createPresence(bff, { upstream, stream })`: the route handlers of Tasselli 0.35's `MapTasselliPresence` (`beat`,
  `leave`, `read`) and `stream`, through the sealed session. The browser names only a type and an id; the host
  resolves the scope. Each handler checks the type, id, client id and state before any backend call (400
  `Bff.InvalidInput`), writes need the CSRF token, and the answer is rebuilt from checked fields; `Presence.*` codes
  pass through. Pass `presenceRoutes()` in `createBff({ routes })`. `stream: { enabled: true }` adds the server-sent event
  stream of the presence hub (`event: presence`), with the notification stream's caps, lifetime and rules. See
  [presence](../../docs/content/presence.md).

## `/webhooks` (Workers-safe)

- `createWebhooks(bff, { scope, upstream })`: one route handler per route of Tasselli 0.37's `MapTasselliWebhooks`
  (`types`, `list`, `get`, `create`, `update`, `enable`, `disable`, `remove`, `rotate`, `expireSecret`, `test`,
  `verify` (from Tasselli 0.38.0), `recover`, `recoverAcrossUrlChange`, `deliveries`, `delivery`, `redeliver`), through the sealed session.
  `scope(event, context)` names the tenant of each request and has no default (null answers 404). Each handler checks
  its ids, body and query before any backend call (400 `Bff.InvalidInput`), writes need the CSRF token, and the answer
  is rebuilt from checked fields. A signing secret reaches the browser once, in the answer of the write that made it;
  the BFF keeps and logs nothing of it. `Webhooks.*` codes pass through. Pass `webhookRoutes()` in
  `createBff({ routes })`. `stepUp: true` serves a step-up on the `Changes` group; `confirm: true` serves action
  confirmation on its four routes, verified by the table's `actionConfirmation()` entry. See
  [webhooks](../../docs/content/webhooks.md).

## `/workflows` (Workers-safe)

- `createWorkflows(bff, { scope, upstream })`: one route handler per management route of Tasselli's workflows (`kinds`,
  `list`, `create`, `get`, `saveDraft`, `discardDraft`, `publish`, `versions`, `version`), through the sealed session.
  `scope(event, context)` names the scope of each request and has no default. A definition passes as it is; everything
  else of an answer is rebuilt from checked fields. `Workflows.*` codes pass through. Pass `workflowRoutes()` in
  `createBff({ routes })`. `stepUp: true` or `confirm: true` serve a step-up or an action confirmation on `publish`. See
  [workflows](../../docs/content/workflows.md).

## `/search` (Workers-safe)

- `createSearch(bff, { upstream, usageUpstream, usage, minimumQueryLength, maximumQueryLength, maximumResults, maximumReadLimit })`:
  the route handlers of Tasselli 0.37's `MapTasselliSearch` (`search`) and `MapTasselliUsage` (`events`, `frequent`, `recent`,
  `forget`, `settings`), through the sealed session. The browser names a query or a kind and an id; the scope and the
  permissions are the host's. Each handler checks its input before any backend call (400 `Bff.InvalidInput`), writes need
  the CSRF token, and the answer is rebuilt from checked fields, dropping a result whose link is not a relative path;
  `Search.*`, `Usage.*` and `Impersonation.ActorRefused` pass through. Pass `searchRoutes()` and `usageRoutes()` in
  `createBff({ routes })`: the search call is aborted when the browser abandons its request. See
  [search and usage memory](../../docs/content/search.md).

## `/notifications` (Workers-safe) and `/unsubscribe-worker` (Workers-only)

- `createNotifications(bff, { scope, links, stream })`: one route handler per inbox route of Tasselli 0.32's
  `MapTasselliNotifications` (`list`, `unread`, `scopes`, `read`, `remove`, `readAll`, `preferences`, `setPreference`,
  `setDigest`), through the sealed session. `scope(event, context)` names the scope of each request (null answers
  404), writes need the CSRF token and a link that is neither a local path nor on an allowlisted https origin reaches
  the browser as null. `remove` and the preference channel `push` need the Tasselli release after 0.40.0. Pass
  `notificationRoutes()` in `createBff({ routes })`. `stream: { enabled: true }` adds
  `stream`, a server-sent event fallback of the notification hub.
- `createUnsubscribeWorker({ config })`: the one-click unsubscribe forwarder for notification mails as a Worker
  module, outside SvelteKit, whose origin check refuses a mailbox provider's form POST. It forwards only the token and
  the form body, with the BFF secret and the client address.
