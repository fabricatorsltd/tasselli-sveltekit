# Keep the browser session and step up for sensitive writes

`@tasselli/sveltekit-bff/session` binds the browser to the backend, keeps its session, refreshes it,
signs people in and out and reads the authentication state. `/csrf` proves writes, `/elevation` handles step-up.
Each concern is a strategy; the Kit ships the Tasselli strategies, for Tasselli 0.32.0 to 0.40.x
([the ranges](runtimes.md)). All three subpaths are runtime-neutral; the Tasselli session strategy keeps cookies in
the sealed context, so it needs a context store.

## Create the session

```ts
// src/lib/server/session.ts
import { createContextLayer } from '@tasselli/sveltekit-bff/context';
import { fileContextStore } from '@tasselli/sveltekit-bff/context/file-store';
import { createSession } from '@tasselli/sveltekit-bff/session';
import { createElevation } from '@tasselli/sveltekit-bff/elevation';

export const layer = createContextLayer({ config, store: fileContextStore({ directory }), product: productContext });

export const session = createSession({
  layer,
  transport: { config, routes: productRoutes }, // the options of createTransport
  onUnauthorized: (event, context) => { /* the session ended; mark it for the UI */ },
  stateProduct: parseProductState, // checks the `product` member of the authentication state
  preferredLocale: (product) => product?.locale, // the saved language, if the product reports one
});

export const steps = createElevation({ session, returnTarget: (view) => (knownViews.has(view) ? view : undefined) });
```

`createSession` builds the transport itself and adds the routes the session strategy owns, so the product lists only
its own routes. The configuration needs the store settings (`sealedContext: true`).

| Option | Default | Purpose |
| --- | --- | --- |
| `layer` | required | The context layer from `/context` |
| `transport` | required | `createTransport` options; the strategy routes are added |
| `session` | `sealedContext()` | The session strategy |
| `csrf` | `tasselliSession()` | The CSRF strategy (from `/csrf`) |
| `onUnauthorized(event, context, end)` | none | Called when a refresh fails and the session ended, before the Kit answers 401. `end.code` is `Authentication.MfaLoginRequired` when Tasselli's access policy refused the refresh for a missing second factor, and absent otherwise. It can run for an end that is never stored (another process wrote the context first and the request fails with 409 `Bff.ContextConflict`), so keep it free of outside effects |
| `stateProduct(value)` | the value as it is | Checks the `product` member of the authentication state; `undefined` rejects the answer (502) |
| `stateCheck(identity)` | none | Checks the whole validated snapshot, the checked product included (for example `identity.product?.profileId === identity.userId`); anything but `true`, or a throw, rejects the answer (502) |
| `stateView(identity)` | none | The product's view of the checked snapshot (factors and providers to offer, whether a security reset is due), sent to the browser as `view` of the authenticated state; keep it to JSON values; a throw rejects the answer (502) |
| `preferredLocale(product, identity)` | none | The saved language from the checked product state (and the snapshot): a locale, `null` when unset, `undefined` when not reported. A locale outside the configured ones counts as `null` |
| `clientHeaders.csrf` | `X-App-CSRF` | The header `admitWrite` reads the context's CSRF token from; the same name as the presentation client's `headers.csrf` |
| `onBindingChange(event, context, { path, bound })` | none | Called when a backend answer replaced or removed the binding, once the strategy accepted its cookies and the Kit dropped the CSRF token and a held proof. A rejected answer (502) calls nothing; a refresh keeps the binding. Synchronous, before the body is read. A throw is logged (code or error name, trace id) and the call goes on, since the backend change already happened |
| `waitUntil(promise)` | none | On Workers, `waitUntil` from `cloudflare:workers`: keeps a refresh alive until its credentials are stored, also when its request ends first ([below](#a-refresh-whose-request-ends-first)). On Node, leave it out |

## The context store

A context is stored only when it changed, so a request that only looks (a crawler, a health check, a state read)
leaves no record. The synchronizer token the browser sends as `X-App-CSRF` is not stored at all:
`layer.csrfToken(event, context)` derives it as an HMAC of the browser id under a subkey of `STATE_KEY`, so it
changes whenever the id does (every sign-in and sign-out rotates it). For a new browser, handing out the token sets the
context cookie with a fresh id and still writes no record. That id is fixed once per request, before the first
`await`, and kept with the request's cookie jar: the server loads SvelteKit runs in parallel for one render (each
with its own copy of the event, all with the same `cookies`) open the same context one after the other and hand out
the same token. Pass SvelteKit's event, or a copy that keeps its `cookies`, to `withContext`. The id is kept per
`cookies` object, so never pass a `cookies` object shared between requests or kept beyond one (a stub reused by a job
or a script): every call on it would share one new browser's id and its record. `admitWrite` compares
the token against the one of the id the browser presented.

The browser id is the value of the context cookie, and no store sees it. The layer names a record by the SHA-256 of the
id, as 43 characters of base64url (the shape of an id): the name of a file, a Durable Object, a Redis key or a column. A
name from the store or from a backup of it is no cookie and opens nothing. A store of your own needs no crypto: it keeps
the bytes, sealed with AES-256-GCM under a subkey of `STATE_KEY` for records alone, under the name it gets.

On Workers, `durableObjectContextStore(namespace, { pruneAfterMs, maxRecordBytes })` (`/context/durable-object`)
keeps each browser's record in its own Durable Object, shared by every instance; see
[The context store on Workers](runtimes.md#the-context-store-on-workers). `namespace` is the binding or a function that
returns it. For `vite dev` in the Workers runtime there is
[`developmentContextStore`](runtimes.md#a-development-server-without-durable-objects).

The context cookie is `Secure`, `HttpOnly`, `Path=/` and `SameSite=Lax`: no cross-site subrequest, frame or form post
carries it, so a page embedded in another site's frame has no session (the default `X-Frame-Options: DENY` refuses
such a frame anyway). A frame on the same site, one registrable domain, still carries it. An app that must run in
another site's frame sets `contextCookie: { sameSite: 'none' }` (`createBff` or `createContextLayer`), which was the
behaviour before this option, and allows the frame in its security headers; any other value throws `TypeError`. The
cookie stays `Secure` and `HttpOnly`, and every write still needs the exact public `Origin` and the synchronizer
token, but any site can then make the browser send the session cookie, so keep `lax` unless the app is framed
cross-site. The OIDC flow cookie does not change with this option. The only cross-site POST the Kit takes, an
OIDC provider's `form_post`, reaches its flow through a separate short-lived flow cookie
([OIDC](ceremonies.md#apples-form_post)).

`fileContextStore({ directory, pruneAfterMs, replaceStale })` (`/context/file-store`, Node only) keeps one sealed file
per browser in a private directory (mode 0700, applied to an existing directory too) and deletes records not written
for `pruneAfterMs` (31 days), and those of browsers without a session [sooner](#how-long-a-record-is-kept). A record past
its time reads as absent at once. Its file goes with the next walk of the directory, which a request starts at most once
an hour and does not wait for.

It serves one process. `store.lock` in the directory holds the owner's process id and a random instance token:

- A live process with another id owns the store: the first call answers 503 `Bff.ContextUnavailable` and logs
  `ESTORELOCKED`.
- A lock with this process's own id but another token is this process before a crash (a container restarts as
  process 1 every time); it is taken over. A second container on the same volume looks the same, so stop the old one before
  the new one starts, also in a rolling update. The old one looks at the lock before a write, at most once a second:
  within a second of the takeover its writes answer 503 and log `ESTORELOCKED` until it stops, and its reads go on.
- A lock whose process is gone is reported as `ESTORESTALE`. Check that no other process uses the directory, then
  delete `store.lock` and restart; with `replaceStale: true` the store takes the lock over itself. An empty or
  unreadable lock is reported the same way; `replaceStale` takes it over only once it is older than 10 seconds, since
  a starting process creates the file before it writes its id.

A takeover moves the old lock aside and discards it only if it still holds what was read; a lock another process
wrote in the meantime is put back and reported as `ESTORELOCKED`. This narrows the window for processes starting at
the same moment without closing it for three or more. A crash during a takeover can leave a `store.lock.stale-*`
file, which is safe to delete.

Within one process a directory has one store, whatever path names it (symbolic links resolve to the same directory).
`store.close()` stops pruning, releases the directory and deletes the lock if it is still this store's; call it from
the host's shutdown path, or before opening the directory again in tests. A closed store refuses every call.

### How long a record is kept

Both stores of the Kit keep the record of a signed-in browser for `pruneAfterMs` (31 days) after its last write. They
delete the record of a browser without a session 4 hours after its last write: a visitor who asked for a password reset
or whose login was refused, a person who signed out or whose session expired. The person does not notice: the context
cookie still names the id, so the token of a page left open stays good, and the next call binds the browser again.

Such a record is kept longer when it holds something that lasts longer:

| The record holds | It is kept |
| --- | --- |
| The client binding of the backend, the last `subject`, a pending login or second factor, an OIDC flow, an email code, a receipt. They last minutes, or the next call gets them again; a sign-in link by email, which only the browser that asked for it can use, lasts an hour at most | 4 hours |
| A receipt, a held proof or a challenge that lasts longer than that (`receipts.lifetimeMs`), or another backend cookie | Until the last of them expires, at most `pruneAfterMs` |
| Product state that differs from `initial()`, held or not; a backend cookie without an expiry; a field the Kit does not know | `pruneAfterMs` |

- Product state is compared after `validate`, so return the same value from `initial()` for every new browser. A random
  id or a date in it, or what a `noSession` hook adds for each visitor, counts as state and keeps the record.
- Where the product keeps no state, the last `subject` goes with the record: a sign-in after that gets no
  `previousUserId`.
- The [remembered second factor](ceremonies.md#the-remembered-factor) is in a cookie of its own and does not depend on the
  record.
- A context layer without `createSession` or `createBff` cannot tell a session, and keeps every record for
  `pruneAfterMs`. With a session strategy of your own, the cookie that binds the browser counts as any other cookie.
- A store of your own gets the same calls as before and decides by itself how long it keeps a record. One that wraps a
  store of the Kit and passes on the sealed bytes it gets, as `namespacedStore` does, keeps these times.

### Limit the requests of a client

The Kit has no rate limit of its own. Limit the requests of each client address in front of the app: at the reverse
proxy on Node, with an edge rate limiting rule on Workers. The limits of the backend come after the work of the BFF and
do not replace it. The rule belongs on every route a browser reaches without signing in, under the paths where the
product [mounts them](ceremonies.md#mount-the-routes):

- every operation (`bff.operation(...)`), reads included and whatever its `access`; one rule on their common prefix, such
  as `/api`, covers them. Give `/login/*`, `/password-reset/*` and `/oidc/<provider>/begin` a lower limit;
- the OIDC callbacks (`/auth/oidc/callback/<provider>`, `/auth/external/callback` and, with
  [`oidcOwnCallback`](ceremonies.md#a-return-address-for-each-provider), `/auth/external/return/`, one limit for all the
  addresses below it), `GET` and `POST`;
- the product's own routes that use the session functions (`ensureBinding`, `call`, `authenticatedUpstream`) or change the
  product state of a visitor.

Leave room for several people behind one address, and for the poll of an
[approval with the device key](ceremonies.md#approval-with-the-device-key), which runs every few seconds.

### Parallel calls of one browser

Each process keeps a lock per browser (per isolate on Workers). A GET or HEAD request of a browser whose context
is stored opens it without the lock, so the parallel loads of a dashboard send their backend calls side by side: seven
reads of 150 ms take one round trip, not seven. The lock is taken only for what must not run twice at once:

| Taken by | Why |
| --- | --- |
| Binding (`ensureBinding`) and refresh | Single-flight per browser. A call that waited finds the binding or the renewed credentials the first one stored and uses them; it never sends a second refresh, which Tasselli would answer by revoking the session outside its retry window. A refresh token Tasselli refused is dropped before the lock is released, so a waiting call answers 401 `Bff.SessionExpired` without sending it; one whose answer was lost keeps its request id, which the waiting call sends again. A refresh cookie that lapsed while the call waited ends the session there as a refusal does (`sessionExpired`, `onUnauthorized`, 401), with nothing sent |
| Storing a context that changed | The record is merged with what other calls stored since it was read, then written under its version |
| A `checkpoint` | Stored before the upstream call it protects, as a claim (below) |
| Every ceremony (`operation`, `getState`, `cancel`, `navigate`, `oidcCallback`, `oidcOwnCallback`), every request that is not GET or HEAD (form actions, POST endpoints), a new browser (its first cookie and record) and an unreadable record | Held for the whole call, so these run one after the other as before: a flow, an OIDC outcome or a receipt is found by one request only, and a rotation is followed by the calls that come after it |

A call that waits for the lock gives up when the call that holds it keeps it for 3 minutes, or for longer when a route's
`timeoutMs` allows a longer call: it answers 503 `Bff.ContextUnavailable` and logs `Context lock failed: ELOCKWAIT`. The
other call keeps the lock until it ends, so its writes stay in order. Each call the lock passes to has its own time, so
a long queue of slow calls does not end this way. A call that comes when the time is up already waits one more second.
To keep the lock free, give every call of your own inside `withContext` a time limit, and never call a write route of
your own app from there: it would wait for the lock its caller holds.

On Workers a request ends once its answer is out, whatever its other loads are still doing, unless `waitUntil` keeps it
alive, and it may end when its client goes away. A layout load that redirects to the sign-in, or throws a 503, ends the
load of the page beside it. A call that ends this way leaves the lock, or its place in the queue, and the calls behind it
go on at once, in their order. What it changed and had not stored is lost; a refresh it had sent goes out again under the
same request id, which is [not always enough](#a-refresh-whose-request-ends-first). On Node such a load runs to its end.

Within one request the context layer reads a browser's record once in 5 seconds: the parallel loads of a render start
from the same read, and a load after a write of the request starts from the record it stored. A merge under the lock always
reads the store again, so a write of another request or process is never missed. A request without a context cookie
reads nothing: its new id has no record until the request stores one.

A call that ends a session the backend closed (a sign-out the backend answered, a revoke-all, a finished security
reset) is not refused by a write of another process. When another process stored the record meanwhile, the old record
is removed whatever it holds and the ended context is stored under its new id. What the other call stored is dropped:
merging it could bring back credentials it renewed. A logout the backend answered 401 or 403 ended no session, so
there the lost write still answers 409 `Bff.ContextConflict`: the other process may hold renewed credentials, and the
retry signs out with them. A cookieless open and a store failure answer as before.

The merge applies what the call changed since it opened to the stored record: a field only one side changed takes
that side, and plain objects (the product state, a flow) merge member by member. When both changed the same field:

- The backend cookies merge per cookie. A cookie only one side set, replaced or deleted is applied; a cookie both
  changed keeps the stored one. Every exchange that issues credentials (bind, refresh, login, logout) stores its
  outcome under the lock, while a parallel read sent the credentials of the record it opened, so a stored change it
  did not see answers a later exchange than the one its own answer came from. The order of the exchanges is known from
  the lock; expiry dates do not encode it, so they decide nothing. `bindingId` and the backend CSRF token follow the
  same rule. This holds for the cookies Tasselli issues, which only the binding, a grant, a sign-out, the context
  cookie and an OIDC flow set or clear. A product backend that slides a cookie on its GET answers (a new value on
  every read) breaks it: when two parallel reads both bring a new value, the one stored first is kept and the later
  is dropped. That is harmless while every value the backend issued stays valid until it expires; a backend that
  invalidates the previous value on each answer needs its reads in a request that is not GET (one after the other),
  or a cookie it does not rotate on reads.
- Any other field changed to the same value merges; changed to different values, the later write answers 409
  `Bff.ContextConflict`, as a write that loses to another process does. Keep product state a GET load writes to fields
  of its own, or write it from a form action.
- A `checkpoint` is stricter: a field both changed is a conflict even when both wrote the same value, so two calls
  never both claim one held proof or one refresh request id.

A record that went away meanwhile (rotated by another request, removed, expired or unreadable) is never written again
under its id: 409. A write that loses to another process is merged and retried up to three times. When another call
of the same request rotated the context and stored it, a call still open follows the cookie: its changes are stored
under the new id and its `csrfToken` names the new id. A call already past its `csrfToken` when the rotation is
stored handed out the token of the old id, which is refused from then on. The Kit itself rotates only inside
ceremonies and for an unreadable record, both under the lock; a product that rotates from a GET load should not hand
out a token from another load of the same render.

### A refresh whose request ends first

A refresh spends the refresh token at the host. When its request ends before the new credentials are stored, the next call
sends the old token again under the same request id. Tasselli gives the same answer again for 30 seconds by default
(`RetryWindow`, a minute at most); after that it takes the token for a stolen one and revokes the session, so a person who
opens the next page later has to sign in again. On Workers, give the Kit `waitUntil`:

```ts
import { env, waitUntil } from 'cloudflare:workers';

export const bff = createBff({ config, store, bindings: () => env, routes, waitUntil });
```

- Only a refresh keeps the request alive, from its send until its credentials are stored or it fails. After a refusal that
  ends the session it goes on until `sessionExpired` and `onUnauthorized` have run and what they left is stored. As on
  Node, only the calls that met the refusal answer `sessionError`: what a later page shows, keep in the product state. The
  rest of the page or of the call may end there. A call that holds the lock for its whole run, such as a POST, stores the
  outcome at once, with one more write.
- The lock stays with the refresh meanwhile. The next page of that browser in the same isolate waits for it and uses its
  credentials, as on Node; with a backend that does not answer, it waits until the refresh ends, at most the transport's
  `timeoutMs` for each call the refresh sends. In another isolate it sends the refresh again under the same request id, and
  of the two the one that stores last answers 409 `Bff.ContextConflict`, as with two processes.
- Workers cancel what is still running 30 seconds after the answer, or after the client went away. A refresh takes one
  call as a rule, 30 seconds at most by default, so keep `timeoutMs` at the default or below. One that is cut leaves the
  lock, and the next call sends it again under the same request id, as without the option.
- A sign-in and a sign-out are not kept alive: they move the browser to a new id, and the cookie that names it is lost with
  the answer. The person signs in again; after a sign-out that reached the host, the next call finds the session ended.

### Namespaces

`namespacedStore(store, namespace)` (`/context`) keeps the records of one product under `<namespace>:<name>`,
so several products, or the environments of one, can share a store without reading or replacing each other's records.
It separates storage only: give each product its own `STATE_KEY` as well.

Each module names the context fields it owns: `kitContextFields` (`/context`), `sessionContextFields` (`/session`),
`csrfContextFields` (`/csrf`), `elevationContextFields` (`/elevation`) and `ceremonyContextFields` (`/ceremonies`).
`identityContextFields` (`/context`) lists the values tied to the person of the current session: an enrollment
under way, `preferredLocale`, `stepUp`, `elevatedUntil`, `freshProof` and the last OIDC outcome (`oidcOutcome`). The session functions drop them on expiry,
sign-out, sign-in and a refused state; a sign-in of the same subject keeps `preferredLocale`.

### Product state across identities

`defineProductContext({ initial, validate, on })` declares the product's slot. `on` holds one reducer per identity
event (`signIn`, `signOut`, `revokeAll`, `sessionExpired`, `noSession`, `securityResetFinished`) that returns the
state to keep; a missing reducer resets the state to `initial()`. The context remembers the subject of the last
accepted state or grant (`subject`), across expiry and sign-out for as long as
[the record is kept](#how-long-a-record-is-kept), and `signIn` receives it as `previousUserId` next to the new
`userId`, so a reducer keeps state scoped to a person only when both match:

```ts
defineProductContext({
  initial: () => ({ drafts: [], theme: null }),
  validate,
  on: {
    signIn: (state, { userId, previousUserId }) => (userId !== undefined && userId === previousUserId ? state : { drafts: [], theme: state.theme }),
    sessionExpired: (state) => ({ drafts: [], theme: state.theme }),
  },
});
```

While the backend state is refused (malformed, or refused by `stateProduct` or `stateCheck`), pages never see the
product state: it moves to `heldProduct` and `product` reads `initial()`. A refusal for the subject last accepted
keeps it held and gives it back with the next accepted state. A refusal for another or an unknown subject runs the
`sessionExpired` reducer first and forgets the subject, so only what an expiry keeps comes back. An accepted state
that names another subject than the last one runs the `sessionExpired` reducer as well. The reducers never see a
refused snapshot as an identity.

A reducer that throws keeps nothing: the state goes back to `initial()`, the identity change stands, the browser's
[realtime](realtime.md) connections end as usual, and then the error reaches the caller.

### The read-only mode

`layer.withContext(event, action, { cookieless: true })` opens the context for an answer that never carries the
request's cookies, as the [realtime gate](realtime.md#what-the-gate-checks) does for an upgrade answered from a handle.
The context is still stored when it changed under the same id with the same cookie (a refresh), but anything that would
need the context cookie to change (a rotation, a discarded record, a change of the browser-session flag, a record not
stored before, a CSRF token for a browser without a cookie) answers 401 `Bff.SignInRequired` before anything is
sealed or written, at the end of the action and through `checkpoint` alike. Do not refresh in this mode: the backend
spends the refresh token before the refused write, so the new grant would be lost. The realtime gate never does.

## The realtime prepare request

`realtime.prepare` from [`createRealtime`](realtime.md) is the `POST` the client helper sends before every connect
and reconnect of a hub connection (mount it at `/api/realtime/prepare`, the path `client.prepareRealtime` uses). It
opens the context as an ordinary write: `admitWrite` (exact `Origin`, no cross-site `Sec-Fetch-Site`, the context's
CSRF token), then:

- without a session: 401 `Bff.SignInRequired`;
- with `{ verify: true }`: with `verify: 'state'` (the default of `createRealtime`) a state read through `call`, which
  refreshes once on a lapsed session, so a session revoked on the backend answers 401 `Bff.SessionExpired` even while
  its access cookie has time left; with `verify: 'refresh'`, for a backend without `MapTasselliIdentity`, a `renew`;
- a refresh when the access credential has less than `minAccessMs` (90 seconds) left;
- answers `{ expiresAt }`, the access expiry in milliseconds since the epoch, or null when the credential carries
  none (a login without "remember me").

A refused refresh ends the session as everywhere else (401 `Bff.SessionExpired`). A version race or a refresh
conflict with another tab answers 409 with `Retry-After: 1`, and the helper retries it.

## Call the backend for a signed-in person

Every session function takes the request event and the context opened by `withContext`. A BFF route that writes
admits the browser request first:

```ts
export const PUT: RequestHandler = (event) =>
  layer.withContext(event, async (context) => {
    try {
      session.admitWrite(event, context);
      const result = await session.authenticatedUpstream(event, context, '/orders/42', { method: 'PUT', body: input });
      return json(result.data);
    } catch (error) {
      return errorResponse(error, event);
    }
  });
```

| Function | Does |
| --- | --- |
| `admitWrite(event, context)` | Admits a browser write: `Origin` equal to the public origin, `Sec-Fetch-Site` not `cross-site`, and the context's CSRF token in `X-App-CSRF` (`clientHeaders.csrf`, compared in constant time). Otherwise 403 `Bff.CsrfRejected`. The context cookie is `SameSite=Lax`, which a top-level cross-site GET still carries, so every BFF route that changes anything must call it |
| `upstream(event, context, path, options)` | The transport call with the backend session (cookies) and, on writes, the CSRF token. A CSRF rejection or an unusable binding (403 `ClientRejected`) binds again and retries once, unless the call spends a proof |
| `ensureBinding(event, context)` | Binds the browser (`GET /auth/session/browser/context`) when it holds no binding or its token is older than 25 minutes |
| `refresh(event, context)` | Renews the access cookie. The request id is stored before the send, so a retry after a crash or a lost answer reuses it |
| `renew(event, context)` | `refresh`, and a refusal ends the session as an expiry does and answers 401 `Bff.SessionExpired` (with `params.reason` set to the access policy's code, below); without a refresh credential 401 `Bff.SignInRequired`. The `refresh` ceremony calls it |
| `authenticatedUpstream(event, context, path, options)` | Refreshes first when the access cookie is missing or expires within 30 seconds, and once after a lapsed session (401 `InvalidSession` or `Unauthorized`), then repeats the call unless it spends a proof |
| `call(event, context, path, { query })` | A bound GET that refreshes a lapsed session once, unless a second factor or a legacy login (`loginRetry`) is pending |
| `readState(event, context, { tenantId?, renew? })` | The authentication state (below); never throws for backend failures. `tenantId` sends `?tenantId=` to the state route, so `access.reason` names the access policy's refusal of that tenant's entry (Tasselli 0.34); an id that is not 1 to 128 characters, is blank, or holds a control character or a lone surrogate throws 400 `Bff.InvalidInput` before anything is sent. A tenant's read shares an answer only with reads of the same tenant. `renew: false` never refreshes the session ([below](#read-the-state-without-renewing-the-session)) |
| `currentAuth(event, context)` | The signed-in person, or an `AppError` |

A refresh that the backend refuses (400, 401, or 409 `RefreshSuperseded`) ends the session: the access, refresh and
context cookies are dropped, together with `refreshRetry` and the `identityContextFields`; the product's
`sessionExpired` hook runs, then `onUnauthorized`, and the call answers 401 `Bff.SessionExpired`. That includes a Tasselli
0.34 access policy that revokes the session at refresh (401 `Authentication.InvalidSession`, or 401
`Authentication.MfaLoginRequired` when a rule asks for a second factor the session lacks): the person signs in again. The
second one is told apart: the 401 carries `params: { reason: 'Authentication.MfaLoginRequired' }`, the state read that met
it answers `sessionErrorCode` with that code, and `onUnauthorized` gets it as `end.code`, so the page can say "sign in
again with your second factor" instead of a plain expiry. A Deny or a source block answers `InvalidSession`, which looks
like any expiry. A 503
`Authentication.AccessPolicyUnavailable` is not a refusal: nothing rotated, so the credentials stay and the same request id
is sent on the next try. A refresh holds the
browser's lock ([Parallel calls of one browser](#parallel-calls-of-one-browser)), so calls that both find an expired
access cookie refresh once: the others wait, find the renewed cookie and send their call with it. On Workers this holds
per isolate.

The refresh request id is stored with the context before the send and dropped only after a grant, so a lost answer, a
crash or a CSRF recovery sends the same id again, and Tasselli replays the same grant inside its retry window. Two
processes serving one browser at once read the stored id and send it too; the slower store write then fails with 409
`Bff.ContextConflict`.

### Calls that spend a proof

A call spends a proof when it carries `options.proof` (`{ value, header, binding }`, what `/elevation` passes), an
`options.actionTicket` (a confirmable write's ticket, with `proof: { value, binding }` and no header) or any `options.headers`. Such a call is sent once:

| Case | Answer |
| --- | --- |
| The binding at send time differs from `proof.binding` (a refresh or a rebind on the way replaced it) | Nothing is sent; 409 `Bff.StepUpRequired` |
| A lapsed session (401) after the send | The session is refreshed; the call is not repeated; 409 `Bff.StepUpRequired` |
| A CSRF or binding rejection (403) after the send | The browser binds again; the call is not repeated; 409 `Bff.StepUpRequired` |
| An answer that never arrived | It reaches the caller as it is; the proof stays spent |

A call without a proof is repeated after the refresh or the new binding, with headers built anew for that attempt.

Step-up refusals (`StepUpRequired`, `ReauthenticationRequired`, `MfaLoginRequired`) are 401 too, but they never cause
a refresh; they reach the caller or `/elevation`.

## Sign in and out

[The ceremonies](ceremonies.md) call these; a product that runs its own login routes can call them directly with
the value of a Tasselli login answer. Admit the browser request first, as every write: a login comes from a page of your
own app. Then bind: the anonymous login routes need the client binding and its CSRF
token, and `readState` no longer binds a visitor without session cookies, so a login without `ensureBinding` would
start with a 403 `ClientRejected` and a second round trip:

```ts
session.admitWrite(event, context);
await session.ensureBinding(event, context);
const answer = await session.upstream(event, context, '/auth/identity/login/browser/password', { method: 'POST', body });
const value = envelopeValue(answer.data);
const outcome = await session.establishSession(event, context, value);
// { status: 'signedIn', userId } or { status: 'secondFactorRequired', methods, expiresAt }
```

- `establishSession(event, context, value)` takes `{ status: 'signedIn', session, csrfToken }`, a grant without
  status (passkey login), `{ status: 'secondFactorRequired', continuation, methods, expiresAt }` (held as
  `context.pending` with `kind: 'second-factor'` for at most 5 minutes), or a `{ userId, proof }` to exchange. A method
  the Kit does not speak (Tasselli 0.35's `deviceKey`, which the host offers only to a native client) is left out of
  `methods`; an answer with no `totp`, `passkey`, `recovery` or `deviceKeyApproval` is 502 `Bff.InvalidBackendResponse`.
- An impersonation grant (`{ session: { ..., actor }, csrfToken }`, no status, with a new binding) is a sign-in as
  well: pass it to `establishSession`, so the context rotates and the `signIn` hook clears the product state of the
  staff member. Product code that applied the grant without it would keep that state under the old context id.
- `completeSession(event, context)` exchanges the held proof at `/auth/session/browser/login`; after a failure it
  repeats with the same request id for 60 seconds, then answers 409 `Bff.LoginExpired`.
  A Tasselli 0.34 access policy that judged the login after the proof was spent (403 `Authentication.AccessDenied`, 403
  `Authentication.MfaSetupRequired`, 401 `Authentication.MfaLoginRequired`) ends the repeat: the held proof is dropped and
  the person signs in again, with a second factor for `MfaLoginRequired`. A 503 `Authentication.AccessPolicyUnavailable` repeats like any 5xx.
  A Tasselli 0.35 `MfaSetupRequired` whose flat body carries `factorElsewhere: true` keeps `params.reason:
  'factorElsewhere'`, as every route does (see [transport](transport.md)).
- A sign-in drops the previous session's ceremony state (`loginRetry`, `loginStep`, `pending`, `receipts` and the
  `identityContextFields`), moves the context to a new id (and so a new synchronizer token and a new digest salt),
  then runs the product's `signIn` hook with `userId` and `previousUserId`. `authReturn` stays, and `preferredLocale`
  stays only when the grant names the subject last accepted. A signed-in answer that left no refresh cookie signs
  nobody in and answers 502 `Bff.InvalidBackendResponse`.
- A sign-in over a session of the same browser, of the same person or another, ends the replaced session at the host too:
  once the new one is stored the Kit sends the logout of the old one and waits for it 5 seconds at most. A logout that
  fails is logged (`Logout of the replaced session failed`) and changes nothing for the person; the old session then ends
  with its own time. An impersonation is left out, since the host ends the session it starts from.
- A grant's `session.userId`, and the `userId` of a `{ userId, proof }` answer, must be a lowercase Guid. Any other
  value answers 502 `Bff.InvalidBackendResponse`; the grant's cookies are dropped first, so no session stays under the
  pre-login context id.
- `signOut(event, context)` logs out upstream when there is a refresh cookie. A 401 or 403 answer means the backend
  holds no session for it any more and still signs out; any other failure is thrown and nothing is forgotten.
- `revokeAll(event, context)` ends every session of the person, this one included; `revokeOthers` keeps this
  session. When the backend asks for a step-up, call `revokeAll` or `revokeOthers` of `/elevation` instead: they send
  a held proof in the step-up header under the same rules as `stepUpWrite`.
- `listSessions(event, context)` reads the person's live sessions in this application (Tasselli 0.30 and later) as a
  bound GET that refreshes a lapsed session once, and checks them with `parseSessionList`: `{ sessions }`, this
  session first with `current: true`. Each entry carries `id` (a lowercase Guid), `profile`, `clientId`, `createdAt`,
  `lastRefreshedAt`, `absoluteExpiresAt`, `refreshExpiresAt`, `persistent`, `current`, `impersonation` (a staff
  session, never naming the staff member) and `loginInformation` (`userAgent`, `deviceName`, `clientVersion`, or
  null). More than 100 entries, more than one `current`, a repeated id or a member of the wrong type answers 502
  `Bff.InvalidBackendResponse`; a login information value that is blank, too long for Tasselli or unprintable reads
  as null instead. The login information is text the client supplied: show it as text, never as markup. The user
  agent Tasselli records (with `CaptureUserAgent`) is the browser's: login completions and refresh forward it
  (`forwardUserAgent` of the transport). A host without the route answers 404 `Backend.RequestFailed`, which passes
  as it is.
- Login completions (`completeSession` and the login steps of `/ceremonies`) and `refresh` send the browser's
  `User-Agent`, cleaned by `forwardedUserAgent` (printable ASCII, at most 512 characters), so the session records the
  person's device. No other call sends it.
- `revokeSession(event, context, sessionId)` ends one session by its id. The current session (the state's
  `session.id`) signs out as `signOut` does, through `logout`, since Tasselli's revoke route never clears this
  browser's credentials, and answers `{ signedOut: true }`; any other session is revoked upstream and answers
  `{ signedOut: false }`. An id that is not a lowercase Guid answers 400 `Bff.InvalidInput` before anything is read or
  sent. With a step-up, call `revokeSession` of `/elevation`.
- `endSession(event, context, reason)` forgets a session the backend ended elsewhere (`securityResetFinished`).

Ending a session (`signOut`, `revokeAll`, `securityResetFinished`) drops every backend cookie and the backend CSRF
token, the `identityContextFields`, `pending`, `loginRetry`, `loginStep`, `refreshRetry`, `receipts` and
`authReturn`, runs the product hook of the event and rotates the context. `subject` stays, for the next sign-in's
`previousUserId`.

## The authentication state

`readState` binds the browser and reads `GET /auth/identity/state` (version 2). A lapsed session is refreshed once
unless a second factor or a legacy login (`loginRetry`) is pending; a pending OIDC flow does not stop it. Without an access or refresh cookie it asks nothing: it answers `anonymous` (or
`second-factor-required` while a second factor is pending), so a visitor that only looks gets no record and no
cookie.

One request reads the state once per backend credentials: the reads of a hook and of the loads of one render (calls
with the same `event.cookies`) share one answer, and a read that starts while another is in flight waits for it. Each
caller gets its own copy and runs every check on it. Only a 200 answer that set no cookie is shared, for 5 seconds, so a
request that stays open (a stream of your own) can check again and again whether the person is still signed in: open the
context for each check (`withContext`, then `currentAuth`) and end the stream when it throws. Once the request
sends a backend write through the session functions (any method but GET), every later read asks the backend again,
since a write, even one whose answer was lost, may change the state. A refresh or a sign-in that succeeds is not such
a write: its grant replaces the credentials, so the reads after it share one answer for the new ones (a page that
refreshed a lapsed session in its hook reads the state once more, not once per load). One that fails counts as a
write.

| Status | Members | When |
| --- | --- | --- |
| `authenticated` | `identity`, `view` (with `stateView`) | The state read succeeded and every check passed |
| `anonymous` | `sessionError: 'expired-or-revoked'` when a refresh was refused, and `sessionErrorCode: 'Authentication.MfaLoginRequired'` when the access policy refused it for a missing second factor | No session |
| `second-factor-required` | `methods`, `expiresAt` | No session and a login waits for its second factor |
| `unavailable` | `error: { code, status, retryAt? }` | Any other failure; `retryAt` (ms) on a 429 with Retry-After |

`identity` carries `userId`, `authority`, `session` (`id`, `assurance`, `authenticatedAt`, `absoluteExpiresAt`,
`endsAt`, `restriction`, `elevation`), `serverTime`, `degradedRecovery`, `factors`, `mfa`, `password` (when reported), `loginMethods`,
`stepUp`, `reauthentication`, `actor` (in an impersonation), `access` (Tasselli 0.34, with `AddTasselliAccess`),
`features` (Tasselli 0.34, with `AddTasselliActionConfirmation`), `accountChange` (Tasselli 0.36, in `FreshFactor` mode)
and `product`. Enumerations are the camelCase names the
state uses; tenants are not part of the Kit state.

`session.endsAt` and `serverTime` (Tasselli 0.40) say when the session ends whatever the browser does, and what time it was
at the host when it read the state. An older host sends neither, and then both are absent; `null` or anything that is not
an instant is malformed. Take the time left from the two, `endsAt` minus `serverTime`, and count down from the moment the
state arrived. Never compare `endsAt` with the clock of the browser, which can be wrong by hours. The end can move: a
finished setup lifts a restriction, a new session policy changes the maximum age. An idle or a revoked session ends
earlier. [`SessionEndNotice`](ui.md#sessionendnotice) warns the person before that moment.

`access` is `{ zone, reason }`: `zone` is `{ id, displayName }` (at most 64 and 80 characters) for the host zone the request's
address is inside, or `null` outside every zone and for an address the policy does not trust; `reason` is `null` unless
the state was read for a tenant whose entry the policy refuses (`outsideZone`, `unknownAddress`, `rule` or `country`).
No network or rule detail is ever present, and the member is absent when the backend does not register the policy. A
`null` member, a zone without its id or name, or a reason that is not a name is malformed.

`mfa` is `{ required, setupRequired, enforceFrom, allowedFactors }`, plus `factorElsewhere: true` (Tasselli 0.35) in a
SetupRequired session whose one factor is a device key of another client, a native app: no factor can be enrolled from
the browser, and the person finishes in that app. The host writes the member only when true; a `false` one is dropped
and one that is not a boolean is malformed.

`features` is `{ actionConfirmation }`: true only when the host registered action confirmation and put its guard
middleware in the pipeline, so a [confirmable write](ceremonies.md#confirm-a-product-write) may be sent before the
person confirms. It must be a boolean, and an absent one reads as false. A host of the Tasselli release after 0.40.0
that keeps idempotency keys adds `idempotencyKey: true`, so a page can ask before it relies on [a key of its
own](ceremonies.md#a-key-the-page-chooses); it speaks of the host, and an endpoint the host does not mark still ignores
the key. `features` is absent on a host with neither, and any other member of it is dropped. A `features` that is not an
object is malformed.

`accountChange` is `{ mode, removalLevel, maximumAgeSeconds }`, written by a Tasselli 0.36 host only when the
subject's account change mode is `FreshFactor` (RFC 0010): `mode` is `freshFactor`, `removalLevel` is `matchRemoved` or
`multiFactor`, and `maximumAgeSeconds` (1 to 600) is how old the proof of a change may be. A `null` member, another
mode or level, or another age is malformed. In `Session` mode the member is absent (see
[fresh factor for account changes](ceremonies.md#fresh-factor-for-account-changes)).

The state is Tasselli 0.29's `AuthenticationStateV2`, with the `access` and `features` members of 0.34, the `accountChange` member of 0.36, and `session.endsAt` and `serverTime` of 0.40, and nothing else. `userId`, `session.id` and `actor.userId` must
be the lowercase "D" text of a Guid, as System.Text.Json writes them; `password` and `actor` are absent when Tasselli
has none (it never writes them as `null`), so a `null` actor or password is malformed. A version 1 answer (whose
`userId` was free text), any other spelling of a Guid, a malformed member, a product `stateProduct` refuses or a
snapshot `stateCheck` refuses is `unavailable` with `Bff.InvalidBackendResponse` (502): the answer names no detail and
carries no `identity`, so no screen paints a person from it. The public state route (`getState` of `/ceremonies`)
answers that state with HTTP status 502; every other `unavailable` state keeps 200. `parseAuthenticationState(value)` is the same validation
for a product that reads the state itself: it returns the typed snapshot (product unchecked) or throws that 502. Without a session the product's `noSession` hook runs and `preferredLocale`,
`elevatedUntil` and `freshProof` are dropped; with one, `elevatedUntil` follows `session.elevation`. A snapshot that
is malformed or refused also drops what the last good one left in the context: `elevatedUntil`, `preferredLocale`,
`freshProof`, a held step-up proof and a factor enrollment under way. Ceremony receipts stay, so a lost answer is
still replayed once the state is good again.

With `stateCheck` or `stateProduct`, the ceremonies fail closed: before every signed-in operation (`access: 'session'`, reads and
writes) they read the state, and while it is `unavailable` they answer its refusal, 502 `Bff.InvalidBackendResponse`
(or the 429 or 503 of the state read), without calling the operation's upstream route. That costs one state read per
signed-in operation. Sign-out is anonymous and still runs, so the person can always leave. Without either
nothing changes. The refusal carries no detail; to log why the product refused a snapshot, log inside your own
`stateCheck`, never the snapshot's secrets.

`currentAuth` answers the `identity`, or throws 401 `Bff.SignInRequired` (no session), 401 `Bff.SessionExpired`
(refresh refused), the 429 of the backend with `retryAfterSeconds`, the refusal of the host's access policy (below), or 503
`Bff.BackendUnavailable`. It applies no product policy: restrictions, recovery sessions and setup are the product's decision.

### Read the state without renewing the session

A state read refreshes a lapsed session. That is right for a page load, not for a page that reads on its own, on a timer or
when its tab is shown again: it would keep an idle session alive, and from a refused place it would end it. `renew: false`
(`?renew=false` on the state route, `client.state({ renew: false })` in the browser) reads without any of that:

- While the access credential lasts, the host is asked as usual. A refusal of the place is remembered (below).
- Once it lapsed, or the host refuses it, the answer is `unavailable` with `Bff.SessionNotRenewed` (401) and nothing is
  refreshed. This says nothing of the session: do not sign the person out for it.
- Every `unavailable` answer of such a read carries `serverTime`, the clock of the BFF, and on the state route `binding`. A
  page compares that clock with `endsAt`, which is the host's: keep the two servers on the same time (NTP). The
  same `binding` as before is the same sign-in; another one is a new sign-in.
- A credential that only lapsed is not taken out of the stored context, so by that alone such a read never makes the refresh
  of another process lose its write. A state the Kit refuses changes nothing either: the next ordinary read decides.
- The host has 10 seconds to answer, or less if the state route has a shorter `timeoutMs`: the other requests of the browser
  wait behind this one.
- Without a session the answer is `anonymous`, as always. The outcome of an OIDC flow (`oidc`) stays for the next ordinary
  read, so a second tab does not take it from the page the flow returned to.

Any other value of `renew` is 400 `Bff.InvalidInput`.

### A refused place

A Tasselli 0.39 host with `EvaluateEveryRequest` checks its access policy on every signed-in request. From a refused place it
answers 403 `Authentication.AccessDenied`, and 503 `Authentication.AccessPolicyUnavailable` when it cannot evaluate the
policy. Neither ends the session or clears a cookie: the person goes on working once back on an allowed network. An older host
(0.34 and later) sends them only at a sign-in, a step-up, a refresh or a tenant entry.

- `currentAuth` throws the code with its status and `source: 'backend'`, and so does `revokeSession`. A route that answers
  with `errorResponse` passes them to the browser. A page's `load` has to catch the error to say what happened, since
  SvelteKit shows its error page with status 500 for any error a `load` throws:

  ```ts
  // import { AppError } from '@tasselli/sveltekit-bff/transport';
  try {
    return { person: await session.currentAuth(event, context) };
  } catch (error) {
    if (error instanceof AppError && error.code === 'Authentication.AccessDenied') return { refusedPlace: true };
    throw error;
  }
  ```

- `AuthFlow` says why, without naming the rule. The [notification and presence streams](notifications.md#what-the-browser-receives),
  the [realtime helper](realtime.md#sign-out-expiry-and-revocation), the presence helper and the usage recorder wait and come back.
- A refresh from a refused place is another matter: with the host's `ReevaluateOnRefresh`, on by default, it ends the session
  (401 `Bff.SessionExpired`). So the requests a page makes on its own never refresh once one of them, the state read or a hub
  handshake got the 403 `Authentication.AccessDenied`: the presence helper's, the usage recorder's, the unread count, the
  first page of the inbox, the realtime prepare and the streams. Once the access credential is about to lapse, the BFF
  answers them the same 403 without calling the host. They resume only after a request of the person refreshed the session: a
  page load, an action. The state of a tenant (`tenantId`) does not count: the host answers the same code for a tenant the
  person is not in, wherever they are.
- A first request that already finds the access credential lapsed still refreshes it, and ends the session: nothing told the
  BFF of the refused place before. For the realtime prepare and the streams that is the last 90 seconds of the credential.
  That is the host's rule: see "A person who stays outside is still signed out by the refresh" in Tasselli's conditional
  access guide.

## Strategies

### `sealedContext({ cookiePrefix, cookies, paths })`

Keeps the Tasselli cookies in the sealed context; the browser never sees them, and no browser cookie reaches the
backend. Default `cookiePrefix` is `__Host-tasselli-`.

- Accepted: `access`, `refresh`, `client`, `context`, `continuation` and `reauthentication` (Tasselli 0.33's provider
  reauthentication handoff, set by the callback and deleted by the completion; 0.4.2) under the prefix, always; and the
  `cookies` set, exact names or patterns anchored with `^` and `$`. A product strategy of its own keeps the
  `reauthentication` cookie itself for that flow. The default set, `tasselliBridgeCookies`, holds
  `__Host-tasselli.oidc.*` and `__Host-tasselli.external.*` whatever the prefix, since Tasselli writes those bridge
  cookies under fixed names, and `.AspNetCore.Correlation.*` and `.AspNetCore.OpenIdConnect.Nonce.*`. A product
  without external sign-in passes `cookies: []`. Any other Set-Cookie is ignored, and so are `__proto__`,
  `constructor` and `prototype` whatever the pattern.
- Each Set-Cookie is applied on its own, deletions included, on success and error answers. A cookie without `Secure`
  or `HttpOnly`, with `Domain`, a `__Host-` cookie with a path other than `/`, an unreadable expiry or value, or more
  than 40 cookies answers 502 `Bff.InvalidBackendResponse` and leaves the held cookies unchanged.
- A cookie is sent only to paths under its `Path`, and the refresh cookie only to the `refresh` and `logout` paths: no
  other route of the backend, and no log on the way to it, holds what renews the session. A backend route of your own that
  calls `SessionHttpTransport.BrowserRefreshToken` works only as one of these two (`paths`).
- The remembered factor's cookie (`<cookiePrefix>rf`, Tasselli 0.34) is never accepted, whatever `cookies` says: a login
  answer's is read by `takeRememberedFactor` (43 URL-safe characters and a `Max-Age`, else 502) and the ceremonies move it
  into the Kit's own cookie; see [the remembered factor](ceremonies.md#the-remembered-factor).
- A changed client binding drops the CSRF token and a held step-up proof. Tasselli writes the client cookie anew
  with every grant; only a login rotates the binding in it, so the client cookie of a refresh answer changes nothing.
  The strategy tracks the binding as a random `bindingId`, renewed only on a real change, and `binding()` returns it.
- While a backend cookie has no expiry (a login with `persistent: false`), the context cookie is a browser-session
  cookie too, so the session ends with the browser.
- `paths` renames any of `context`, `login`, `refresh`, `logout`, `revokeAll`, `revokeOthers`, `elevate`, `state`,
  `sessions` and `revokeSession` (the prefix a session id is appended to); the defaults are the Tasselli routes
  (`tasselliSessionPaths`). The `/sessions` operation of `/ceremonies` names the default list path: a product that
  moves it replaces that entry with its own path.

### `tasselliSession({ header, maxAgeMs })` (`/csrf`)

The token of `/context` and of every grant, sent on writes in `X-Session-CSRF` (renamable) and re-minted after
`maxAgeMs` (25 minutes). A 403 `Authentication.CsrfRejected` rebinds and repeats the write once; a 401 on a
signed-in route is a lapsed session and goes through refresh instead.

### Ports

`SessionStrategy` (`paths`, `routes`, `requestHeaders`, `acceptResponse`, `inspect`, the optional `binding`,
`forget`, `identityEvent`) and `CsrfStrategy` (`writeHeaders`, `current`, `adopt`, `rejected`, `forget`,
`identityEvent`) are fixed in 0.1, so the strategies of later releases (`passthroughCookies`, `aspnetAntiforgery`)
add no breaking change. Each member is documented in the type declarations. `requestHeaders` must give the same
headers for the same session on every call: the Kit compares them to tell whether another call already refreshed, and
keys the shared state read of a request on them, so a per-call signature or proof (a DPoP proof, a signed nonce)
defeats both and makes every waiting call refresh again.

## Step-up: `/elevation`

```ts
steps.holdProof(context, envelopeValue(stepUpAnswer.data)); // { proof, expiresAt } of a step-up completion
const result = await steps.stepUpWrite(event, context, '/settings/security', input, {
  method: 'PUT',
  returnView: 'settings/security',
});
```

- `elevation({ header })` (default): a held proof first opens the session's elevation window
  (`/auth/session/browser/elevate`), and the write goes without a proof. The exchange sends the proof once by default.
  After an answer that never arrived or a backend 5xx the Kit reads the state: an open window lets the write go
  without a proof, no window answers 409 `Bff.StepUpRequired`, and an unreadable state passes the first failure on.
  An answer the Kit rejects (no `elevatedUntil`) is not retried. `ElevationUnavailable` and 429 send the proof in
  `header` (default `X-Tasselli-Step-Up`) instead: Tasselli refuses both before it reads the proof, so it is still
  unspent. A Tasselli 0.34 access policy that refuses (403 `Authentication.AccessDenied`) or cannot judge (503
  `Authentication.AccessPolicyUnavailable`) does so before it reads the proof, so those answers pass through as they are,
  the held proof stays unspent for the next attempt, and no state read settles them. `fresh` writes and writes after a route refused an open window use the header too. With `header: null`
  those cases answer 503 `Bff.InvalidConfiguration` and send nothing.
- `proofHeader({ header })`: the proof always goes in `header`; no window.

Set `createElevation({ session, replayElevation: 'same-proof' })` or
`createBff({ ..., stepUp: { replayElevation: 'same-proof' } })` to opt in to one additional `/elevate` exchange
for the held proof inside `stepUpWrite`. One of two outcomes can use this exchange:

- The initial attempt raises `Bff.BackendUnavailable` or a backend 5xx, and a state read finds an authenticated
  session with no live window. This includes failures during credential preparation or after two attested
  non-dispatches. A failed replay leads to one more state read. A live window under the same identity lets the
  write proceed. If both elevation deliveries have unknown outcomes and the authenticated recheck finds no
  live window, the Kit answers 503 `Bff.BackendUnavailable` with the proof still marked used. Credential
  preparation failures, attested non-dispatches and unreadable 4xx bodies do not count as unknown elevation
  outcomes for this 503. Other failed replays or rechecks answer 409 `Bff.StepUpRequired` when no usable window
  was confirmed. Replay `InvalidProof` never passes
  through `keepInvalidElevationProof`, and replay `ElevationUnavailable`, 429 and `SessionRestricted` grant no
  header fallback or proof reset.
- The backend rejects a lapsed access credential and the current exchange has yet to renew it. The Kit renews
  once, verifies that the sealed context holds a different access credential that authenticates the renewed
  session under the original subject and binding, and resends the proof. An ambiguous lapse resend with no live
  window answers 409 `Bff.StepUpRequired`. The state read after a failed resend may refresh the session, with
  zero subsequent proof sends. After a successful lapse resend the protected write is sent at most once.

Both paths check that the same used proof is still held under its original binding and expiry. They send the
same proof body with current credentials and CSRF. They share a budget of one additional elevation exchange.

Enable this only on a host with Tasselli .NET 0.29 same-proof semantics for `/elevate`. For the same subject,
session and binding, the host consumes the proof once and returns the same live window without extending it.
An expired or replaced window and a different binding cannot recover the original window. The guarantee covers
`/elevate` only. The replay does not repeat the protected write and does not apply to bare `elevate()`, header
proofs, `fresh` writes or ordinary upstream calls. The trusted pre-dispatch retry is a separate budget.

`stepUpWrite(event, context, path, input, { method, query, returnView, fresh, idempotencyKey, requireIdempotent, ifMatch, keepInvalidProof, keepInvalidElevationProof, rawBody, contentType })`:

- `query` is the write's query string with its leading `?`, as `UpstreamOptions.query`, for example
  `'?tenantId=' + encodeURIComponent(id)` for a write a tenant's access rules judge. It goes on the write and on its
  repeat after a lapsed session, never on the `/elevate` exchange. The product's route matcher must accept it
  (`query: /^\?tenantId=[A-Za-z0-9%._~-]{1,384}$/`), or the write answers 404 `Bff.RouteRejected`; a query that does
  not start with `?` or holds `#` or a space answers that before the held proof is touched.
- `idempotencyKey` goes on the write only, on a route marked `idempotent`. With `requireIdempotent: true` a route
  that is not marked refuses the write, as for `ifMatch` below, instead of leaving the key out. Repeat a write with the
  same key and a new proof: the used one never goes again.
- `ifMatch` is the entity tag of what the write changes ([write preconditions](transport.md#write-preconditions)): on
  the write and on its repeat after a lapsed session, never on the `/elevate` exchange. A malformed tag answers 400
  `Bff.InvalidInput` before the held proof is touched. A 412 passes with its code, and a proof that went out stays spent.
  On a route that does not declare it the write is not sent: 503 `Bff.InvalidConfiguration`, and a proof kept for the
  header (`fresh: true`) stays usable. Without `fresh` the `/elevate` exchange has already gone out and opened its window.
- A held proof is marked used and stored before anything is sent, and travels only under the
  binding it was held for ([calls that spend a proof](#calls-that-spend-a-proof)). By default a lapsed session
  renews and answers 409 `Bff.StepUpRequired`, as does a CSRF recovery. The person verifies again. A later
  `stepUpWrite` never sends the used proof again.
- `StepUpRequired`, `ReauthenticationRequired` or `InvalidProof` answer 409 `Bff.StepUpRequired`, with the first two as
  `params.reason` (`Authentication.StepUpRequired`: a second factor, or a fresh proof a rule of the host asks for;
  `Authentication.ReauthenticationRequired`: the first factor or a new sign-in). When `returnView`
  is given and `returnTarget` accepts it, it is kept as `authReturn` for 30 minutes. A refusal under a window that
  was open marks the next proof for the header for 5 minutes (`freshProof`).
- `keepInvalidProof: true` answers the backend's definitive refusal of the proof this write sent in the header (a 400
  `Authentication.InvalidProof` with a valid error body) as it is, for a product whose own response is that 400. The
  proof is dropped and `authReturn` kept as for any refusal; nothing is sent again. A refused `/elevate`, a write
  that sent no proof and every other refusal still answer 409 `Bff.StepUpRequired`. A page that follows 409 with
  the provider's step-up retry (the UI package's `SecurityPanel`) does not retry after the 400.
- `keepInvalidElevationProof: true` keeps a validated backend 400 `Authentication.InvalidProof` from the
  `/elevate` exchange attempted by this write. The BFF drops the used proof and its local elevation timestamp,
  keeps the return target, and checkpoints before returning the error. The protected write is never sent on this
  refusal. The option leaves header-proof handling and the backend's own session window policy unchanged.
- `SessionRestricted` on the first `/elevate` exchange keeps the proof unspent; another 400 drops it. `MfaLoginRequired` passes
  through: a step-up cannot raise the session's own assurance.
- `rawBody` with its `contentType` is the file of an upload, in place of `input`, which is then `undefined`
  ([a file that needs a step-up](transport.md#uploads-step-up)). It goes with an open window only: without one the answer is
  409 `Bff.StepUpRequired` with nothing sent, and a held proof is neither sent nor spent. Both an input and a file, one of
  the two without the other, or a file with `fresh`, `accountChange` or `action` throw `TypeError`.
- A write that succeeds clears `authReturn`.

`revokeAll(event, context, { returnView })` and `revokeOthers` send a held proof in the header (revocation never
accepts an elevation window); `revokeAll` then forgets this session as `endSession` does.
`revokeSession(event, context, sessionId, { returnView })` does the same for one other session and signs out the
current one without a step-up, as `revokeSession` of the session functions does. Tasselli's revocation policy
(`SessionRevocationPolicy`, by default a sign-in no older than ten minutes) reads the age of the session's own sign-in.
Past that age Tasselli 0.30 accepts one fresh step-up proof in the header per revocation, and never an elevation
window: the first revoke answers 409 `Bff.StepUpRequired`, the person verifies, and the revoke runs again with the
proof (a spent proof answers 400 `Authentication.InvalidProof`, which reaches the browser as 409 `Bff.StepUpRequired`).
Tasselli 0.29 redeems no proof on the session routes, so there a revocation past that age waits for a new sign-in.

`holdProof(context, { proof, expiresAt }, event)` keeps a proof for at most `proofLifetimeMs` (60 seconds), with the
binding it was issued under; pass `event` when a custom strategy's `binding` reads it. `elevate(event, context, proof)`
opens the window directly and records its end in `elevatedUntil`, under the same send-once rules.

## Errors added by the session

| Code and status | When |
| --- | --- |
| `Bff.SessionExpired`, 401 | A refresh was refused; the session ended |
| `Bff.SignInRequired`, 401 | `currentAuth` without a session |
| `Bff.CsrfRejected`, 403 | `admitWrite` refused the browser request |
| `Bff.LoginExpired`, 409 | `completeSession` without a held proof |
| `Bff.StepUpRequired`, 409 | The write needs a new verification; `params.reason` names the host's refusal when there was one |
| `Authentication.AccessDenied`, 403, and `Authentication.AccessPolicyUnavailable`, 503 | The host's access policy refused the state read of `currentAuth`; the session stays |
| `Bff.InvalidBackendResponse`, 502 | A cookie outside the contract, a binding answer without a token, a malformed login or state answer, an elevation answer without `elevatedUntil` |
| `Bff.InvalidConfiguration`, 503 | A proof must go in a header and the strategy has none; a file of `stepUpWrite` under `proofHeader()`, or one the backend wants a proof for although a window is open |

## Test it

`/testing` has the Tasselli session answers (`tasselliSessionResponse`, `tasselliSessionErrorResponse`,
`tasselliGrantCookies`, `tasselliAuthenticationState`, ...) and `assertSignInIsolation`; see
[Test product code](testing.md).
