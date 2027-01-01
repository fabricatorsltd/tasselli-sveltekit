# Serve the notification inbox through the BFF

Tasselli 0.32 keeps an inbox per person and product scope (`MapTasselliNotifications`; `fabricators.tasselli.notifications`
`>=0.32.0 <0.33.0`, see [versions of Tasselli](runtimes.md#versions-of-tasselli)). The browser reaches it only
through the BFF: `createNotifications` from `@tasselli/sveltekit-bff/notifications` gives one route handler per inbox
route, each of which opens the browser's context, asks the product which scope the request reads, calls the backend
with the sealed session and answers a body rebuilt from checked fields. The browser never sees the backend origin,
a backend cookie or token, or Tasselli's result envelope.

One-click unsubscribe links in notification mails are not SvelteKit routes: see
[One-click unsubscribe](#one-click-unsubscribe).

The bell, the inbox and the settings that read these routes: see [Show the notification inbox](notifications-ui.md).

## Set it up

The transport accepts only the upstream routes `createBff` was given. Add the inbox routes there, then create the
handlers:

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { createNotifications, notificationRoutes } from '@tasselli/sveltekit-bff/notifications';

export const bff = createBff({ config, store, product, routes: [...productRoutes, ...notificationRoutes()] });

export const notifications = createNotifications(bff, {
  // Required: the scope this request reads, from the product's server-side context. Null answers 404.
  scope: (event, context) => context.product.companyScope,
  // Origins (bare https) a notification link may name besides the public origin. Default none.
  links: { allowedOrigins: ['https://help.example.com'] },
});
```

```ts
// src/routes/api/notifications/+server.ts
export const GET = notifications.list;
// src/routes/api/notifications/unread/+server.ts
export const GET = notifications.unread;
// src/routes/api/notifications/scopes/+server.ts
export const GET = notifications.scopes;
// src/routes/api/notifications/read-all/+server.ts
export const POST = notifications.readAll;
// src/routes/api/notifications/[id]/read/+server.ts
export const POST = notifications.read;
// src/routes/api/notifications/[id]/remove/+server.ts
export const POST = notifications.remove;
// src/routes/api/notifications/preferences/+server.ts
export const GET = notifications.preferences;
// src/routes/api/notifications/preferences/digest/+server.ts
export const PUT = notifications.setDigest;
// src/routes/api/notifications/preferences/[type]/+server.ts
export const PUT = notifications.setPreference;
```

SvelteKit matches the static `preferences/digest` before `preferences/[type]`; a type key always holds a dot, so
`digest` is never a type.

`createNotifications` throws `TypeError` when it is called without a `scope` callback, with an `upstream` that is not
a safe backend path, with an allowlisted origin that is not a bare `https` origin, or with a BFF whose routes do not
include `notificationRoutes(upstream)`. Only the removal may be missing: a product that passes a list of its own, written
before `remove` existed, starts as before, and `remove` answers 404 `Bff.RouteRejected` with no backend call until the
list has `POST /notifications/{id}/remove`. `upstream` (default `/notifications`) is the prefix the backend passed to
`MapTasselliNotifications`; give the same value to `notificationRoutes`.

## Routes

| Handler | Method | Browser sends | Answer |
| --- | --- | --- | --- |
| `list` | GET | `?after=&limit=` (limit 1 to 50, default 20 at the backend) | 200 `{ items, unread, unreadCapped, nextAfter }` |
| `unread` | GET | | 200 `{ unread, capped }`, at most 999 |
| `scopes` | GET | | 200 `{ scopes: [{ scope, label }] }`, the scopes the person may select |
| `preferences` | GET | | 200 `{ digest: { enabled, hour, weekday }, types: [{ type, category, mandatory, channels: { inApp, mail, push? } }] }` |
| `read` | POST | route parameter `id` (a lowercase Guid), body `{}` or none | 204 |
| `remove` | POST | route parameter `id` (a lowercase Guid), body `{}` or none | 204, also when it was removed before. Needs the Tasselli release after 0.40.0 |
| `readAll` | POST | body `{}` or none | 204 |
| `setPreference` | PUT | route parameter `type`, body `{ channel, setting }` | 204 |
| `setDigest` | PUT | body `{ enabled, hour, weekday }` | 204 |

An item is `{ id, type, tone, title, text, link, locale, createdAt, read }`: `tone` is `info`, `success`, `warning`
or `error`, `createdAt` is the ISO 8601 text the backend wrote, and `link` is checked (below). `channel` is `inApp`,
`mail` or `push`; `setting` is `on` or `off` for in-app and push, and `immediate`, `daily`, `weekly` or `off` for mail; `hour` is 0 to 23
and `weekday` 1 (Monday) to 7 (Sunday). `nextAfter` is the opaque `after` of the next page, null on the last.

`remove` takes one notification out of the inbox of the person for good, and counts as reading it. A mandatory one that
was not read yet answers 409 `Notifications.Mandatory`. `channels.push` is there only for a type that allows push. Both need
the Tasselli release after 0.40.0: an older host answers 404 to the removal and never sends `push`, and every other route
works as before.

Every answer carries `Cache-Control: private, no-store`. Each handler checks its method and answers 404
`Bff.RouteRejected` for another one; the read handlers also take a HEAD, which SvelteKit hands to the GET export.

## What the BFF checks

Before any backend call:

- a browser without a backend session gets 401 `Bff.SignInRequired`;
- writes (POST, PUT) need the `Origin` of the public origin, no cross-site `Sec-Fetch-Site` and the context's CSRF
  token in the client CSRF header (`X-App-CSRF` by default), as every BFF write: 403 `Bff.CsrfRejected` otherwise.
  The backend's own CSRF header (`X-Session-CSRF`) is added by the session, never by the browser;
- the scope callback's answer must be a Tasselli scope (1 to 200 ASCII letters, digits, `.`, `_`, `:`, `/` or `-`)
  outside `tasselli:` in any letter case; null, undefined or anything else answers 404 `Bff.RouteRejected`;
- an `id` that is not a lowercase Guid and a `type` that is not a Tasselli type key answer 404 `Bff.RouteRejected`;
- bodies are JSON (415 `Bff.JsonRequired`), at most 8 KiB (413 `Bff.InputTooLarge`), and hold exactly the members of
  the route with the values above (400 `Bff.InvalidInput`); the backend receives a body rebuilt from them. The BFF
  checks `channel` and `setting` each against its list; whether the pair fits (`daily` for in-app, say) is the
  backend's check;
- a repeated `after` or `limit`, a cursor that is not base64url, or a limit outside 1 to 50 answers 400
  `Bff.InvalidInput`.

The scope is never taken from the browser by the Kit. A product that lets the person pick one (the scope list feeds
a selector) reads the browser's value in its callback and admits it only when the person may use it:

```ts
scope: (event, context) => {
  const asked = event.url.searchParams.get('scope');
  return asked !== null && context.product.scopes.includes(asked) ? asked : context.product.defaultScope;
},
```

The backend checks every read again through the product's `IInboxAccess`: a scope without a reader answers 404
`Notifications.NotFound`, a write on a mandatory type, or the removal of a mandatory notification that was not read, 409 `Notifications.Mandatory`, and a setting the channel does not
accept 400 `Notifications.InvalidSetting`. These pass to the browser with their code and `source: "backend"`.

Answers are checked field by field: an id, type, tone, locale, instant, count or setting outside its shape, a title
above 160 or a text above 1000 characters, more than 50 items, a scope label above 1000 characters, or more than 1000
scopes or preference types answer 502 `Bff.InvalidBackendResponse` with no detail. Members the backend adds are
dropped.

## Links

A notification link reaches the browser only as:

- a path starting with a single `/`, with no `//` at its start; or
- an `https` URL without user name or password whose origin is the public origin or one of `links.allowedOrigins`.

A link with a control, format or white space character or a backslash, a `javascript:` or any other scheme (an `http`
URL of the public host included: links are `https` only, as Tasselli requires), a relative path without the leading
slash, another port of the public host and a look-alike host all reach the browser as `link: null`; the notification
itself stays. Tasselli checks links at publish against its own `AllowedLinkOrigins`; the BFF checks again with the
public origin from the configuration, never a request header, so an origin the backend allows but the product did not
list here is dropped. The UI checks once more against `location.origin` before it renders a link.

## Live notices: the relay or the stream

A browser learns of a new notification from Tasselli's notification hub (`MapTasselliNotificationHub`), which sends
`inbox` with no information when the inbox of a watched scope changes; the browser then reads the count or the list
again. Two ways reach the hub:

- the realtime relay (default): `{ name: 'notifications', path: '/hubs/notifications' }` in `createRealtime`, the
  realtime client helper and `@microsoft/signalr`, with `Watch(scope)` after every connect. See
  [Use a realtime hub through the BFF](realtime.md);
- the stream (fallback), for a product that cannot use the relay or chooses not to: `notifications.stream`, a GET
  that answers `text/event-stream` for `EventSource`, on Workers and on Node.

### The stream

```ts
// src/lib/server/notifications.ts (Workers)
export const notifications = createNotifications(bff, {
  scope: (event, context) => context.product.companyScope,
  stream: { enabled: true },
});

// src/lib/server/notifications.ts (Node)
import { nodeHubConnector } from '@tasselli/sveltekit-bff/node-server';

export const notifications = createNotifications(bff, {
  scope: (event, context) => context.product.companyScope,
  // tls as for realtime.tls; required when createBff got its own send port, which the stream cannot use.
  stream: { enabled: true, connect: nodeHubConnector({ tls: { ca } }) },
});
```

```ts
// src/routes/api/notifications/stream/+server.ts
export const GET = notifications.stream;
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Off, `stream` answers 404 `Bff.RouteRejected` |
| `hub` | `/hubs/notifications` | The backend path of `MapTasselliNotificationHub` |
| `connect` | the send port | Opens the upstream hub WebSocket. On Workers the default is an `Upgrade` fetch through the send port (the backend origin or the service binding). Node's `fetch` cannot upgrade: pass `nodeHubConnector()` from `/node-server`, which reaches the configured backend origin; without it the stream answers 503 `Bff.InvalidConfiguration` |
| `limits` | 6, 30, 5000 | Open streams per browser context (`perContext`), per client address (`perClientIp`, for IPv6 its /64 network) and per process or isolate (`perProcess`). At the per-context cap a new stream that passed every check and watches takes the place of the browser's oldest, which ends (`retry` only), at most once per browser per minute; otherwise, and at the other two caps, the new stream gets a `retry` |

The stream is an ordinary streaming answer: on Node it runs under plain `node build/index.js` as well as under
`startNodeServer`, and needs no upgrade listener. On Workers the isolate stays alive for as long as a stream is open
(not verified for 0.4.0: whether Cloudflare bills the Worker's duration for the stream's life).
Rate-limit the stream path in front of the app on both runtimes: an edge rate limiting rule on Workers, as for the
realtime prefix, and the reverse proxy on Node. On Node behind a reverse proxy, set adapter-node's `ADDRESS_HEADER`
(and `XFF_DEPTH`): without them every stream comes from the proxy's address, and `perClientIp` (30) caps the whole
site.

A cap slot is released when the stream ends, including when the browser leaves and the runtime cancels the body. A
slot whose release never runs (a request the runtime dropped without telling the stream) frees itself after
admission time, the longest stream life and a minute; at the per-browser cap the browser's oldest stream gives way to
a new one that watches, once a minute, so such a slot cannot lock a browser out. A refused request ends no stream.
On Workers the edge notices a browser that left (a dropped HTTP/1.1 connection, an HTTP/2 stream reset) only at the
stream's next write, so the slot is released within about 40 seconds (the heartbeat runs every 25), not at once;
checked on `workers.dev` for 0.4.0. Local workerd never reports the drop, so a local run frees such a slot only by its
expiry or by the oldest stream giving way.

Each stream opens its own hub connection: the BFF runs SignalR's JSON hub protocol (handshake, `Watch(scope)` with an
invocation id and its completion, pings every 15 seconds so the hub keeps the connection past its 30-second client
timeout) and republishes each `inbox` invocation. A backend that lowers the hub's `ClientTimeoutInterval` keeps it
above 15 seconds.

#### What the browser receives

Every answer after the admission checks below is 200 `text/event-stream` with `Cache-Control: private, no-store`,
since `EventSource` gives up for good on any other status or content type. The body holds only:

| Line | Meaning |
| --- | --- |
| `retry: <3000 to 10000>` | The first line of an open stream, and the whole body of a refusal that may pass later: `EventSource` reconnects after that many milliseconds and the route checks everything again. 30000 to 60000 when the host's access policy refused the person's place |
| `event: inbox` with `data: {}` | The inbox of the scope changed: read the count (and the list, when shown) again. The notice's value never reaches the browser; a reader that falls behind gets one event for all the notices it missed |
| `event: denied` with `data: {}` | Stop: the person has no session, the session ended, or the scope is not theirs. Close the `EventSource` and open it again only after a new sign-in or a page focus |
| `:` (a comment) | Heartbeat, every 25 seconds |

Headers arrive only after the hub completed `Watch`: an `open` event means the stream watches the scope, so a read
on `open` misses no notice. A stream that ends without `event: denied` is reconnected by `EventSource` after its
`retry`.

| Situation | Answer |
| --- | --- |
| Not a GET | 404 `Bff.RouteRejected` (JSON) |
| `Origin` present and not the public origin, `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode` present and not `cors`, or `Sec-Fetch-Dest` present and not `empty` (an `EventSource` sends `cors` and `empty`) | 403 `Bff.CsrfRejected` (JSON) |
| No context cookie, no session, a refused renewal, a scope the callback refuses | `event: denied`, no hub connection |
| The host's access policy refusing the state read or the handshake: 403 `Authentication.AccessDenied` or 503 `Authentication.AccessPolicyUnavailable` ([a refused place](session.md#a-refused-place)) | `retry` only, 30 to 60 seconds; the log line names the code. After the 403, a reconnect that would have to refresh the session answers the same without a call |
| Hub handshake answering 401, any other 403 or 404, or `Watch` failing with `Notifications.Denied` | `event: denied` |
| A cap, a version race (409), the hub answering 429 or 5xx or not at all, `Watch` failing with `Notifications.Unavailable` or anything else | `retry` only |
| The hub closing or sending a close message, 45 seconds without a message from the hub, a message above 64 KiB, a newer stream of the browser at its cap | the open stream ends, `retry` only |
| A close message from the hub naming `Notifications.Denied` | the open stream ends with `event: denied` |
| A sign-out, revocation or expiry through the BFF | the open stream ends with `event: denied` (within two seconds) |
| A sign-in on the same browser | the open stream ends, `retry` only |

#### Renewal, lifetime and revocation

The context is opened only for the checks: an access credential with less than 90 seconds left is renewed there,
before the first byte, and no refresh ever happens inside a stream. A stream ends 30 seconds before the access
credential expires, less 0 to 30 seconds of jitter, and lives between 30 seconds and 5 minutes, never past the access
credential's expiry plus 5 seconds (a session that cannot renew); the reconnect renews.

With Tasselli 0.32 a session revoked on the backend (a sign-out elsewhere, a password reset, a staff invalidation)
has its hub connections closed at once; the stream then ends with `retry` only, and the reconnect gets a refused
renewal or a 401 handshake, which answers `event: denied`.

Each stream writes `Notification stream opened` and `Notification stream closed cause=<cause> durationMs=<ms>`
(causes `expiry`, `idle`, `upstream`, `signOut`, `limit`, `browser`) with the trace id, and never the scope, the context id or a
cookie.

## One-click unsubscribe

Mailbox providers send a one-click unsubscribe (RFC 8058) as a form POST without the app's `Origin`. SvelteKit
refuses such a POST before any hook runs, and turning off its origin check is not acceptable, so the unsubscribe URL
is served outside SvelteKit and forwarded to Tasselli's unsubscribe route. The forwarders pass only the method, the
token path segment (format-checked: `u1.`, 35 and 43 base64url characters), a `Content-Type` of
`application/x-www-form-urlencoded` or `multipart/form-data`, and at most 8 KiB of body, with `X-Bff-Secret` and
`X-Bff-Client-IP`; never a cookie, a query string or another header. Every POST answers an empty 200, except a 429
with `Retry-After` when the backend limits the client; a malformed token, another content type, a larger body or an
unreachable backend get the same 200 and reach nothing. A GET changes nothing: the backend's 303 to the preferences
page passes when its `Location` is a local path or an `https` URL that does not name the backend, and anything else
answers 404 (a HEAD is forwarded as a GET). Every answer on the prefix, a refusal or a failure included, carries
`Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`, and nothing the forwarder logs
holds the path.

The backend route is Tasselli's `MapTasselliNotificationUnsubscribe` (0.32): the contract test posts the link of a
mail Tasselli's dispatcher sent through both forwarders and checks the mail setting it switched off.

### Node

`startNodeServer` takes the requests under the prefix before adapter-node's handler:

```js
// server.js
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
import { startNodeServer } from '@tasselli/sveltekit-bff/node-server';

await startNodeServer({
  build: new URL('./build/', import.meta.url),
  unsubscribe: { config: bffConfigFromEnv({ envPrefix: 'APP_' }) },
  // A build without a realtime hub: no upgrade listener and no start-up probe.
  realtime: false,
});
```

| Option | Default | Purpose |
| --- | --- | --- |
| `config` | required | The BFF configuration: the backend origin and the BFF secret are read from it. A backend binding cannot be used on Node; the wrapper exits with code 1 at start, as for an invalid configuration |
| `prefix` | `/notifications/unsubscribe/` | The public path prefix the mail's URL names |
| `upstream` | `prefix` | The backend prefix of `MapTasselliNotificationUnsubscribe` |
| `tls` | `realtime.tls` | TLS or agent options to reach the backend; required (here or in `realtime.tls`) when `createBff` got its own send port |
| `customSend` | `false` | Set it when `createBff` got a `send` port: the forwarder cannot use that port, so the wrapper exits with code 1 without `tls`. With realtime on, the start-up probe reports a send port as well; with `realtime: false` only this option says it |
| `headers` | `X-Bff-Secret`, `X-Bff-Client-IP` | The names of `createBff({ headers })`, when the product renamed them |

The client address follows adapter-node's rules: the socket address, or `ADDRESS_HEADER` with `XFF_DEPTH` for
`X-Forwarded-For`. When the header is missing, or holds fewer addresses than `XFF_DEPTH`, the request is not forwarded
and gets the uniform answer. A value that is not [one IP address](transport.md#client-address) is not sent: the request is
forwarded without it, and logged. Behind a reverse proxy set `ADDRESS_HEADER`: without it every client has the proxy's
address, and one sender can spend the backend's per-client unsubscribe limit for everybody. `realtime: false` turns
the realtime part of the wrapper off; without it the wrapper still requires a realtime handle to answer its start-up
probe, and `startNodeServer` is typed with a defined `realtime` answer.

### Cloudflare Workers

adapter-cloudflare generates the app's Worker with no custom entry, so the product deploys the unsubscribe forwarder
as a Worker of its own, on a route for the prefix of its custom domain:

```ts
// unsubscribe/src/index.ts
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { createUnsubscribeWorker } from '@tasselli/sveltekit-bff/unsubscribe-worker';

export default createUnsubscribeWorker({
  config: bffConfigFromBindings({ envPrefix: 'APP_', bindings: (event) => event.platform?.env }),
});
```

```jsonc
// unsubscribe/wrangler.jsonc
{
  "name": "product-unsubscribe",
  "main": "src/index.ts",
  "compatibility_flags": ["no_nodejs_compat", "no_nodejs_compat_v2"],
  "routes": [{ "pattern": "app.example.com/notifications/unsubscribe/*", "zone_name": "example.com" }],
  "services": [{ "binding": "BACKEND", "service": "product-backend" }]
}
```

The configuration is called with `{ platform: { env } }` for each request and needs the same variables as the app
(`PUBLIC_ORIGIN`, the backend origin or `BACKEND_BINDING`, `BFF_SECRET`, the locales). The backend is reached through
the service binding `BACKEND_BINDING` names, or at the backend origin. The client address is `CF-Connecting-IP`
(`clientAddress` replaces it); a request without one is not forwarded. The options `prefix`, `upstream` and `headers`
are those of the Node wrapper, and `bindings(env)` returns where the binding is found (the Worker's `env` by default).

A `*.workers.dev` host carries no routes: an app served only on `workers.dev` gives the unsubscribe Worker its own
host, and Tasselli's `PublicUnsubscribeOrigin` names it. The Worker was checked for 0.4.0 on its own `workers.dev`
host. Not verified for 0.4.0: the route on a custom domain.

### Behind a proxy

A reverse proxy or an edge rule may send only the unsubscribe prefix to the backend instead. The mail's URL names
the public origin, never the backend's own host. The proxy sets `X-Bff-Secret` and `X-Bff-Client-IP` (from the
connecting address) as the forwarders do, so the backend's per-client rate limit sees each client; a proxy that
cannot add headers needs an edge per-client rate limiting rule on the prefix instead, and the backend limit then sees
one client.

### Logs

The path holds the token. Redact it in proxy and access logs in front of the app, and on Workers in Workers Logs and
Logpush, which record the request URL of the unsubscribe Worker; the forwarders never log it.
