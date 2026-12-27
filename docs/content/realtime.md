# Use a realtime hub through the BFF

A product's ASP.NET Core SignalR hub, mapped with Tasselli's `MapTasselliRealtime`, reaches the browser through a
same-origin path of the BFF: `wss://app.example/realtime/<hub>`. The browser keeps the official `@microsoft/signalr`
client and never learns the backend origin or holds a backend credential. The prepare request refreshes the session
when it runs low; the BFF then checks the upgrade, opens the hub handshake itself with the sealed Tasselli session cookies (as every other
backend call does), and relays the connection until either side closes, the session expires or the person signs out.

WebSockets only, without negotiate (`skipNegotiation`): one request per connection, so no sticky routing is needed for
the connection itself. Server-sent events, long polling and the Azure SignalR Service are not served. The one
exception is Tasselli's notification hub, whose notices a product may also read as server-sent events that the BFF
republishes ([the notification stream](notifications.md#the-stream)), when it cannot use the relay.

Three subpaths take part:

| Subpath | Runtime | What |
| --- | --- | --- |
| `@tasselli/sveltekit-bff/realtime` | Workers-safe | `createRealtime(bff, options)`: the handle (the gate, and the relay on Workers) and the prepare request |
| `@tasselli/sveltekit-bff/node-server` | Node only | `startNodeServer(options)`: the Node entry around adapter-node's build, with the upgrade listener and the byte relay; `openUpstreamSocket`; `nodeHubConnector`, the upstream of the [notification stream](notifications.md#the-stream) |
| `@tasselli/sveltekit-presentation/realtime-client` | Browser | `realtimeConnectionOptions(hub, { prepare })`: the `withUrl` options and the stop and restart rules |

The backend needs Tasselli 0.32.0 (`fabricators.tasselli.realtime` `>=0.32.0 <0.33.0`, see
[versions of Tasselli](runtimes.md#versions-of-tasselli)), which closes a revoked session's hub connections at once.
Against an older backend the relay works, but a revoked session's connection lives until its access credential expires
(at most one access lifetime, 5 minutes by default); the Kit cannot tell the backend version at runtime.

## Set it up

```ts
// src/lib/server/realtime.ts
import { createRealtime } from '@tasselli/sveltekit-bff/realtime';
import { bff } from './bff';

export const realtime = createRealtime(bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
```

```ts
// src/hooks.server.ts: the realtime handle first, so a 101 gets no presentation, cache or context work
import { sequence } from '@sveltejs/kit/hooks';
export const handle = sequence(realtime.handle, createHandle({ config, routes }), productHandle);
```

```ts
// src/routes/api/realtime/prepare/+server.ts
export const POST = realtime.prepare;
```

In the browser, with `@microsoft/signalr` (a dependency of the product, not of the Kit):

```ts
import { HubConnectionBuilder } from '@microsoft/signalr';
import { createClient } from '@tasselli/sveltekit-presentation/client';
import { realtimeConnectionOptions } from '@tasselli/sveltekit-presentation/realtime-client';

const client = createClient({ state: data.auth }); // the state the page was rendered with
const options = realtimeConnectionOptions('notices', {
  prepare: (body) => client.prepareRealtime(body),
  onSignedOut: () => showSignedOut(),
  onReconnected: () => refetchState(),
});
const connection = new HubConnectionBuilder().withUrl(options.url, options).withAutomaticReconnect([2_000, 10_000, 30_000]).build();
options.attach(connection);
await connection.start();
```

Pass `withAutomaticReconnect` a policy without SignalR's default first retry at 0 ms: every reconnect runs a prepare,
so after a server restart or a deploy every open tab would hit the BFF and the backend at the same moment. Delays of
2, 10 and 30 seconds match the helper's own `restartDelaysMs`; a custom `IRetryPolicy` can add a random jitter.

`createRealtime` validates its options when it is called and throws `TypeError` for a hub name that is not 1 to 32
lowercase letters, digits or hyphens, an unsafe hub path, a repeated hub, a prefix that is not plain lowercase
segments, a limit that is not a positive whole number, an idle timeout of 30 seconds or less, or a `customSend` that
contradicts `createBff` (below). Keep the prefix out of the API base.

### Node

adapter-node's server listens only to requests; a WebSocket upgrade needs an `upgrade` listener. Start the product
with the Kit's wrapper instead of `build/index.js`:

```js
// server.js; package.json: "start": "node server.js"
import { startNodeServer } from '@tasselli/sveltekit-bff/node-server';

await startNodeServer({
  build: new URL('./build/', import.meta.url),
  // Only when createBff got its own send port (customSend): how the relay reaches the backend over TLS.
  realtime: { tls: { ca: readFileSync('/etc/app/backend-ca.pem') } },
});
```

The wrapper imports adapter-node's `build/index.js`, so `PORT`, `HOST`, `SOCKET_PATH`, `ORIGIN`, the forwarded
header settings (`PROTOCOL_HEADER`, `HOST_HEADER`, `PORT_HEADER`, `ADDRESS_HEADER`, `XFF_DEPTH`), the static files and
the graceful shutdown all stay adapter-node's. An upgrade under the prefix goes through adapter-node's own
`build/handler.js` with a sink on the request (`platform.req`), so the gate runs on the real SvelteKit request with
the same origin and client address rules as every other request. Upgrades outside the prefix are refused with 404.

At start the wrapper sends one probe request through the handler; until it answers, every upgrade is refused. It
logs the reason and exits with code 1 when:

- no realtime handle answers the probe (the handle is not first in `sequence`, or adapter-node cannot derive the
  request origin: set `ORIGIN`);
- the bundled handle speaks another sink version (install one `@tasselli/sveltekit-bff` version);
- `createBff` got a `send` port and `realtime.tls` is missing: the relay opens its own TLS connection with
  `node:https` and cannot use a custom send port, so it needs the matching CA, client certificate or agent;
- `IDLE_TIMEOUT` is set with systemd socket activation, whose idle shutdown does not count relayed connections.

The relay moves bytes: it does not read frames, so on Node the BFF caps buffered bytes, not message sizes (the hub
caps a message at 65536 bytes). It ends a connection by destroying both sockets, which the browser sees as close code
1006, at the access expiry plus `closeGraceMs`, on a sign-out of that browser, after `idleTimeoutMs` without a byte
either way, and on SIGTERM or SIGINT, when it stops accepting upgrades and ends the open connections spread over
`shutdownSpreadMs` (5 seconds by default, inside adapter-node's `SHUTDOWN_TIMEOUT`). A close the hub sends passes
through as bytes.

Run as plain `node build/index.js`, the realtime handle answers its prefix with 404 `Bff.RouteRejected`: Node's
global `fetch` cannot open an upgrade, so there is nothing to relay.

The same wrapper serves the [one-click unsubscribe forwarder](notifications.md#node) (`unsubscribe`). A build without
a realtime hub passes `realtime: false`: no upgrade listener, no probe, and upgrades are served as plain adapter-node
serves them. With `https` it serves the app and the hub over [HTTPS without a proxy](runtimes.md#https-without-a-proxy).

**Local development (limitation of 0.4.0):** `vite dev` has no adapter build, so the wrapper is not in the path and
upgrades under `vite dev` are not served. Develop realtime with `vite build` and `node server.js`. A Vite plugin for
upgrades under `vite dev` is planned for a later release.

### Cloudflare Workers

adapter-cloudflare has no custom entry, so the handle relays: it fetches the hub with `Upgrade: websocket` through the
BFF's send port (the backend origin, or the service binding of `backendBinding`), accepts the upstream socket, pairs
it with a new socket for the browser and answers its own 101 with an allowlist of headers. The relay works on
messages: a message above `limits.messageBytes` closes both sides with 1009, a binary frame from the browser with 1003
(the hub speaks SignalR's JSON protocol), an expiry with 1001, a sign-out with 1008 and the reason `Bff.SignedOut`, and
a sign-in on the same browser with 1008 and `Bff.SessionChanged`. The handshake never follows a redirect: it carries
the BFF secret and the session cookies, so a 3xx answers 502.

Required in the Worker's Wrangler configuration and on the zone:

- the compatibility flag `no_web_socket_compression`, so the edge negotiates no `permessage-deflate` with the browser
  and the relay's message cap applies before the runtime inflates anything (the flag applies to the whole Worker);
- an edge rate limiting rule (and a WAF rule where the plan has one) on the realtime prefix, counting handshakes per
  client address: every cap of the gate lives in one isolate's memory, and one browser's connections land on many
  isolates.

A backend that is itself a Worker on the same account must be reached through a service binding: a Worker cannot
fetch another `workers.dev` Worker of the same account by its public URL. A backend outside Cloudflare is reached by
its origin, as for every other call.

<a id="a-reader-slower-than-the-sender"></a>A reader slower than the sender is handled otherwise than on Node. There the relay
stops reading from the faster side, so little waits in memory. A Worker cannot slow a WebSocket down: what the reader has
not taken yet waits in the isolate, whose memory every connection shares. The relay adds up those bytes in each direction
(`bufferedAmount`) and closes both sides with 1013 and `Bff.ReaderTooSlow` when a message would bring them above 4 MiB, or
above `limits.bufferedBytes` when that is larger; the log cause is `limit`, and SignalR's automatic reconnect starts again.
A message for a reader with nothing waiting always passes. There is no limit on messages per second: put one in the hub
(for example with a hub filter) when a person's messages cost work. A runtime without `bufferedAmount` on its sockets has no such bound.

Workers allow I/O on a socket only from the request that opened it (closing it from another request fails with
"Cannot perform I/O on behalf of a different request"). A sign-out, which arrives in another request, therefore marks
the connection, and the relay closes it at its next message or its next check, which runs every second in the
relay's own context. A hub 101 that names a subprotocol the gate did not ask for is refused with 502.

Not verified for 0.4.0: a custom domain or route in front of the relay Worker (only `workers.dev` was exercised),
upgrades through a VPC binding, the bytes `bufferedAmount` counts on Cloudflare's network (tested in workerd), and whether Cloudflare bills a relaying Worker's duration for the connection's life.

## Options

| Option | Default | What |
| --- | --- | --- |
| `hubs` | required | `{ name, path }`: `<prefix>/<name>` relays to the backend hub path, exact match |
| `prefix` | `/realtime` | The public path prefix |
| `minAccessMs` | 90 000 | Prepare refreshes when the access credential has less than this left; the gate never refreshes |
| `maxLifetimeMs` | 15 minutes | The longest a connection lives when the access expiry is unknown (a login without "remember me") |
| `closeGraceMs` | 5 000 | The BFF ends the connection this long after the access credential expires; the hub's own expiry close comes first |
| `handshakeTimeoutMs` | 10 000 | The upstream handshake must answer within this |
| `idleTimeoutMs` | 45 000 | Node: no byte either way for this long ends the connection (three missed SignalR pings); above 30 000 |
| `limits.perContext` | 6 | Open connections per browser |
| `limits.perClientIp` | 30 | Open connections per client address: one IPv4 address, or the /64 network of an IPv6 address |
| `limits.perProcess` | 5 000 | Open connections per process (per isolate on Workers) |
| `limits.bufferedBytes` | 1 MiB | Node: bytes buffered per direction before the connection ends. On Workers the bound is 4 MiB, or this value when it is larger ([why](#a-reader-slower-than-the-sender)) |
| `limits.messageBytes` | 65 536 | Workers: the largest message relayed either way |
| `customSend` | what `createBff` got | Optional statement that `createBff` got a `send` port; a contradiction throws |
| `verify` | `'state'` | How a verified prepare proves the session is alive: `'state'` reads `/auth/identity/state` (needs `MapTasselliIdentity`), `'refresh'` renews the session |
| `protocols` | none | Subprotocols the gate accepts and forwards; SignalR offers none |
| `trace`, `hostCheck` | as `createHandle` | The handle runs before `createHandle`, so it repeats its trace trust and host check |

A request that the runtime drops before its connection opens keeps its place under `limits` for `maxLifetimeMs`, twice
`handshakeTimeoutMs` and one minute: about 16 minutes with the defaults.

## What the gate checks

In this order; each refusal is a JSON error answer with the request's trace id and nothing of the backend:

| Check | Refusal |
| --- | --- |
| Configuration | 503 `Bff.InvalidConfiguration` |
| `Host` equals the public origin's host | 421 |
| A `GET` with `Upgrade: websocket`, `Sec-WebSocket-Version: 13`, a well-formed key, an allowlisted hub, and no query string at all | 404 `Bff.RouteRejected` |
| `Origin` equals the public origin, `Sec-Fetch-Site` is not `cross-site` | 403 `Bff.CsrfRejected` |
| A context cookie (before any context is read) | 401 `Bff.SignInRequired` |
| The caps per browser, client address and process | 429 `Bff.RateLimited` with `Retry-After: 10` |
| A signed-in session | 401 `Bff.SignInRequired` |
| An access credential that has not lapsed (the gate never refreshes: its answer cannot carry the context cookie, and a grant it could not store would be lost after the backend spent the refresh token) | 401 `Bff.RefreshRequired`: run prepare, then connect again (the helper's reconnect does) |
| A version race with another tab | 409 `Bff.ContextConflict` with `Retry-After: 1`: retryable, the session stays (a refresh conflict can only come from prepare) |
| The hub's handshake answer | 401 `Bff.SessionExpired`, 403 `Bff.Forbidden`, 404 `Bff.RouteRejected`, 502 `Bff.InvalidBackendResponse`, 503 `Bff.BackendUnavailable` (no answer). A refusal of the host's access policy keeps its code: 403 `Authentication.AccessDenied`, 503 `Authentication.AccessPolicyUnavailable`; no other backend code passes |

The context opens in the read-only mode (`withContext(event, action, { cookieless: true })`): an upgrade answer never
carries cookies, so anything that would change the context cookie (a rotation, a browser-session flag change, a
record not stored before) answers 401 `Bff.SignInRequired` and nothing is written. The context is released before any socket work, so the browser's other requests never wait behind an open
connection.

The upstream handshake is built from scratch: `Upgrade`, the session cookies for the hub path, `Origin` set to the
public origin, `X-Bff-Client-IP` ([when it is one IP address](transport.md#client-address)), `X-Bff-Secret`, a child `traceparent`, the trace secret when set and the browser's
`User-Agent`; on Node also the browser's `Sec-WebSocket-Key` and version (the bytes are relayed as they are). Never
the browser's cookies, `Authorization`, `Sec-WebSocket-Extensions`, forwarding headers, method overrides or a query
string. The browser's 101 carries only `Upgrade`, `Connection`, `Sec-WebSocket-Accept`, an accepted subprotocol and
`X-Trace-Id`. On Node the hub's 101 must carry the accept for the forwarded key, the asked subprotocol and no
extension, else 502.

## Sign-out, expiry and revocation

- A sign-out, revoke-all, expiry or finished security reset through this BFF ends that browser's connections in this
  process or isolate (log cause `signOut`; on Workers close 1008 `Bff.SignedOut`, which stops the helper). A sign-in on
  the same browser ends them too (cause `signIn`; on Workers 1008 `Bff.SessionChanged`), and the helper reconnects
  under the new session. On Node both are a dropped socket (1006): the helper's verified prepare decides.
- Tasselli 0.32.0 closes a revoked session's hub connections from its own revocation paths (another device, staff,
  a password or factor change), on every backend instance through the product's session-end channel. That close
  reaches the browser through either relay.
- The access lifetime stays the outer bound for anything both miss.

SignalR's automatic reconnect runs after any close, so the client helper decides when to stop:

- it runs prepare before every connect and reconnect, one tab at a time (`navigator.locks`), and retries a 409 at
  most twice after a short random wait;
- a 401 from prepare, a 1008 close with `Bff.SignedOut` (not `Bff.SessionChanged`), or a close that names `Authentication.SessionRevoked` stops
  the connection (without waiting for `stop()`, which waits for a pending retry) and calls `onSignedOut`;
- after a final close (Tasselli ends a revoked session's live connection with a plain Close, after which
  `@microsoft/signalr` 10 calls `onclose` and never reconnects by itself; or SignalR's own reconnect gave up), the
  helper starts the connection again after a wait (see the last rule), so the verified prepare below decides whether
  the person is still signed in. A
  close at registration that names `Authentication.SessionRevoked` (matched as a substring) stops without a prepare;
- after any other close it did not start, the next prepare sends `{ verify: true }`, which proves the session on the
  backend: a session revoked there answers 401 even while its access cookie has time left, instead of every
  reconnect failing until the retry policy runs out;
- it restarts the connection shortly before the access credential expires, with a random jitter so tabs do not
  restart together, and calls `onReconnected` after every reconnect: pushes sent while the connection was down are
  lost, so refetch the current state.
- every start after a final close, or after a restart that could not start the connection (SignalR retries only a
  connection that dropped, not a failed start), waits the next entry of `restartDelaysMs` (2, 10 and 30 seconds, each
  times a random factor between 0.5 and 1.5) and sends a verified prepare. Consecutive closes climb that ladder; a
  connection that stayed open `stableAfterMs` (30 seconds) resets it to the first entry. When a start fails or closes
  again after the last entry (three rounds by default: one per entry), the helper stops the connection, stops itself
  and calls `onFailed`; build a new connection and helper to try again. So a server that closes every connection at
  once costs three starts per tab, not a tight loop.
- while the host's access policy refuses the verified prepare (403 `Authentication.AccessDenied` or 503
  `Authentication.AccessPolicyUnavailable`, see [a refused place](session.md#a-refused-place)) the helper does not give up:
  it waits 30 seconds, doubling up to 5 minutes, with the same random factor, uses no entry of the ladder and reconnects
  once the policy allows it. An empty `restartDelaysMs` still gives up at once. The browser cannot read why an upgrade
  failed, so a refusal that only the handshake meets (with `verify: 'refresh'`, or a policy on the hub alone) counts as any
  failed start.

`realtimeConnectionOptions` returns the `withUrl` options plus `url`, `attach(connection)` and `stop()`: the helper
needs the built connection to stop and restart it.

## The prepare request

`realtime.prepare` is an ordinary SvelteKit `POST` route, so cookie writes, rotation and the security headers apply.
It needs the client's CSRF token (`X-App-CSRF`) and an `Origin` equal to the public origin, refreshes the session when
its access credential has less than `minAccessMs` left, and answers `{ expiresAt }` (milliseconds since the epoch, or
null for a login without "remember me"). Its body is empty or `{ verify }`, at most 1 KiB (413 `Bff.InputTooLarge`), and is
read only after the token and the origin passed. With `{ verify: true }` it proves the session first (see `verify` above). See
[the prepare request](session.md#the-realtime-prepare-request).

## The backend

- Map the hub with `MapTasselliRealtime<THub>(route, policy)`, not plain `MapHub`, so connections close at access
  expiry and on revocation. Keep `EnableDetailedErrors = false` and never put internal detail into a
  `HubException` message: hub frames reach the browser unchanged.
- The public origin is in `SessionHttpOptions.BrowserOrigins`, `UseBffClientIp` runs before authentication, and the
  backend serves HTTPS, as for every other BFF call.
- Never add a query-string token reader (for example a JwtBearer `OnMessageReceived` that reads `access_token`) to a
  hub served through a BFF.
- When revocations run outside the hub's process, register a distributed session-end channel (see the Tasselli
  realtime guide).

## Logs

One line when a connection opens and one when it closes, with the trace id, the hub, the duration, the bytes each way
and the end cause (`expiry`, `signOut`, `signIn`, `idle`, `limit`, `upstream`, `browser`, `shutdown`). Never the context id,
cookies, client address or user agent. `shutdown` is also the cause of a connection that the end of `SHUTDOWN_TIMEOUT` closed,
[over HTTPS](runtimes.md#https-without-a-proxy).

An unexpected failure of the gate, the relay or a prepare is one line with the trace id, the class of the error and where
it was thrown, never its message.

## Test it

See [Realtime](testing.md#realtime) in the testing guide.
