# Test product code that uses the Kit

`@tasselli/sveltekit-bff/testing` provides request events, a fake send port and Tasselli response fixtures.
It runs under Vitest, `node:test` and workerd. Install the Kit as usual; import `/testing` from test files only.

## Request events

```ts
import { requestEvent } from '@tasselli/sveltekit-bff/testing';

const event = requestEvent({
  url: 'https://app.example/orders?page=2',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: 1 }),
  cookies: { tz: 'Europe/Berlin' },
  locals: { trace },
  platform: undefined,
});

event.cookies.set('a', '1', { path: '/' });
event.cookieWrites;    // [{ name: 'a', value: '1', options: { path: '/' } }]; a deletion has value: undefined
event.responseHeaders; // headers passed to setHeaders
```

`event.fetch` throws unless you pass `fetch`, because backend calls go through the send port. The default client
address is `203.0.113.10`. `event.route.id` is `null` unless you pass `routeId`; the route policy treats an unknown route
as private, so give a public page's event the id of its route (`routeId: '/(public)/pricing'`).

## The send port

The Kit reaches the backend only through a send port, `(event) => ({ origin, fetch })`. `fakeSend` answers from the
test instead of a backend and records every request:

```ts
import { fakeSend, tasselliSuccessResponse } from '@tasselli/sveltekit-bff/testing';

const { send, calls } = fakeSend([tasselliSuccessResponse({ id: 1 })]); // a queue, consumed in order
const { send: echo } = fakeSend((request) => Response.json({ path: new URL(request.url).pathname }));

// after the code under test ran:
calls[0].method;          // 'GET'
await calls[0].text();    // request bodies stay readable
```

A request beyond the queue fails with `fakeSend: unexpected <method> <url>`, so an unexpected upstream call is
visible. The default origin is `https://backend.test`; pass `{ origin }` to change it.

## Tasselli responses

| Fixture | Produces |
| --- | --- |
| `tasselliSuccessResponse(value, { status, traceId, presentation })` | `{ isSuccess: true, value, error: null }`, `X-Tasselli-TraceId`, and with `presentation` the `Content-Language`, `x-resolved-locale` and `x-resolved-timezone` headers |
| `tasselliErrorResponse(code, init)` | `{ isSuccess: false, value: null, error: { code, description, type }, traceId }` with `X-Tasselli-TraceId` |
| `tasselliErrorBody(code, init)` | the error body alone |

Error options: `status` (default 400), `description`, `type` (a value of `errorType`, default `Failure`),
`traceId` (default a fresh id; `null` omits it), `retryAfterSeconds` (writes `error.retryAfterSeconds` and
`Retry-After`, as Tasselli does for a rate limit), `error` (members of a product error subtype, inside `error`)
and `extension` (product members at the top level of the envelope, for example a top-level `code` or `params`):

```ts
tasselliErrorResponse('Orders.Locked', {
  status: 409,
  type: errorType.Conflict,
  extension: { code: 'Orders.Locked', params: { limit: 3 } },
});
```

`tasselliContract` lists the Tasselli header names and the Tasselli version the fixtures describe (0.29.0).
The fixtures are written from the Tasselli documentation and serializer types, and the Kit's
[contract test](#the-kits-contract-test) checks the same flows against a running Tasselli host, 0.32.0, 0.33.0, 0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0, 0.39.1, 0.40.0 and 0.41.0.

## Tasselli session answers

`/auth/session/browser/*` answers flat bodies and flat errors `{ code, traceId }`; `/auth/identity/*` answers result
envelopes (the fixtures above).

| Fixture | Produces |
| --- | --- |
| `tasselliSessionResponse(body, { status, cookies, traceId })` | a JSON answer (200), or no body (204) when `body` is `null`; each Set-Cookie line stays its own header |
| `tasselliSessionErrorResponse(code, init)` | `{ code, traceId }` with the status Tasselli maps the code to (`tasselliSessionErrorStatus`; any other code is 401) |
| `tasselliCookie(name, value, init)`, `tasselliCookieDeletion(name)` | a Set-Cookie line as the ASP.NET Core host writes it, `path=/; secure; samesite=lax; httponly` unless told otherwise; `secure: false`, `httpOnly: false` or `domain` write one that breaks the contract |
| `tasselliGrantCookies({ access, refresh, client })` | the cookies of a grant: access (5 minutes), refresh (14 days) and the client binding, which Tasselli writes with every grant (`client: null` leaves it out), each with `expires` as the host writes them |
| `tasselliSessionContext()`, `tasselliSessionGrant()`, `tasselliSessionInfo()` | `{ csrfToken, requestId }`, `{ session, csrfToken }`, the session Info (numeric enums) |
| `tasselliLoginSignedIn()`, `tasselliLoginSecondFactor()` | the two login values; the second takes `rememberFactorScope` for a host that offers to remember the device (Tasselli 0.34) |
| `tasselliRememberedFactorCookie()` | the Set-Cookie line a 0.34 login answer writes when it issued a remembered factor |
| `tasselliAuthenticationState(overrides)` | the authentication state, version 2; `session` overrides merge into the default session; `session.endsAt` and `serverTime` are there as from Tasselli 0.40, `undefined` leaves them out; `userId` is `tasselliTestUserId` |
| `tasselliTestUserId` | `'0f8fad5b-d9cb-469f-a165-70867728950e'`, the subject of the fixtures (state and session info), a lowercase "D" Guid as Tasselli 0.29 writes it |

```ts
const { send } = fakeSend([
  tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 't' }), { cookies: tasselliGrantCookies() }),
  tasselliSuccessResponse(tasselliAuthenticationState({ product: { locale: 'de' } })),
]);
```

## The context store

`memoryContextStore()` keeps the contexts in memory with the version rules of the real stores, and `records` shows what is
stored. It takes both settings of `contextStore`, so a test runs on the configuration of production, `'shared'` included. For
the same reason nothing refuses it in a deployment, where every process or isolate would have records of its own and people
would be signed out: never import it outside tests. For `vite dev` see
[choose the store](runtimes.md#a-development-server-without-durable-objects).

## Product state isolation

`assertSignInIsolation(productContext, { state, firstUserId, secondUserId, view })` throws unless a second person
signing in on the same browser sees exactly what they would see on a new browser. `state` is the product state after
the first person used the browser; `view(state, userId)` is what a person sees of it, as the product reads it. It
checks a direct sign-in and sign-ins after each way a session ends, each with and without a user id (a thin grant
may not name the person), with the state passed through `validate` as a stored context is:

```ts
assertSignInIsolation(drafts, {
  state: { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'draft' }], theme: 'dark' },
  firstUserId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  secondUserId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b',
  view: (state, userId) => ({ mine: state.mine.filter((draft) => draft.userId === userId), theme: state.theme }),
});
```

## Realtime

The Kit tests the realtime relay at three levels, which a product can mirror:

- the gate in unit tests: `createRealtime(bff, ...).handle({ event, resolve })` with a `requestEvent` that carries the
  upgrade headers, the context cookie, and on `platform.req` under `realtimeSinkKey` a stand-in sink
  (`{ version: realtimeSinkVersion, kind: 'upgrade', connect(admission) }`) that records the admission (the upstream
  URL and headers, `closeAt`) and answers the upstream status. `fakeSend` and `memoryContextStore` serve the session
  as for any other call, and `realtimeDefaults` names the decided caps;
- the Workers relay in workerd: the handle with real `WebSocketPair` sockets, against a
  send port whose `fetch` answers a 101 with a `webSocket` (`realtime.workers.test.ts` in the Kit);
- the Node wrapper as a product runs it: the built app started with `node server.js` in a child process, raw sockets
  on both sides, a stand-in hub over TLS (`fixtures/node-app/realtime-smoke.mjs`), and the Workers build in Miniflare
  with a hub Worker behind a service binding (`fixtures/workers-app/realtime-smoke.mjs`).

`websocketAccept(key)` from `/node-server` computes the `Sec-WebSocket-Accept` a stand-in hub answers.

## Notifications

The inbox handlers of `createNotifications` take a `requestEvent` like any BFF route: give the BFF
`routes: notificationRoutes()` and a `fakeSend` that answers `tasselliSuccessResponse({ items, unread, ... })` for
`GET /notifications?scope=...` (the scope is percent-encoded), sign the context in as for any signed-in call, and pass
the route parameters (`params: { id }`, `params: { type }`). The Kit's own cases are in `notifications.test.ts`.

The one-click unsubscribe forwarders run outside SvelteKit, so their tests are built servers: the Node fixture starts
`node server.js` with a stand-in backend over TLS and posts a form without `Origin`
(`fixtures/node-app/unsubscribe-smoke.mjs`), and the Workers fixture bundles a product's unsubscribe Worker and runs
it in Miniflare beside the app Worker, which refuses the same post (`fixtures/workers-app/unsubscribe-smoke.mjs`). A
product's own Worker can be tested by calling `createUnsubscribeWorker(...).fetch(request, env)` with a stand-in
binding in `env`.

## The Kit's contract test

In the Kit repository, `npm run test:contract` runs the BFF, composed with `createBff` as a product composes it,
against a real Tasselli 0.32.0 host (`contract/tasselli-host`, ASP.NET Core with SQLite and an in-process stub
OIDC provider). It covers a password login and the state, a refresh ahead of expiry and after a lapse (with the
binding and a receipt kept), a step-up write through the elevation window and through the step-up header, sign-out,
an OIDC login through the begin route, `navigate`, the callback and `/login/oidc/complete`, and an email confirmation
link through a product route on one-time intents, with a synthetic in-memory outbox: a scanner GET consumes nothing,
the link confirms once, a lost answer is replayed, a resent link is void after the confirmation, and an expired, a
replayed, a tampered, a malformed and a non-canonical link get the same refusal. It also covers a registration on a
204 wire and Tasselli's password reset for a second seeded person: a policy refusal that keeps the link, one reset, a
write refused by a product participant (409 `Authentication.PasswordWriteRefused`, old password kept, link spent) and
the refused links. The host stands in for a TLS-terminating proxy, so it listens on plain HTTP on the loopback
address.

On every version the host also maps the two routes of
[a sign-in with a native SDK](ceremonies.md#sign-in-with-a-providers-native-sdk), and the synthetic provider signs the ID
token the app's sheet would return: a sign-in to its end, another nonce in the token or from the page, each replay of the
guide's table, and another browser. A form that the host refuses with Tasselli's `ValidationError` reaches the
browser with its [fields](transport.md#validation-fields), and without them where the route does not ask. The session
routes answer again under two prefixes over plain HTTP, with
[the forwarded headers](transport.md#tell-the-backend-the-public-address) trusted from the test's address under one and from
another address under the other: only the first sees the public scheme and host and gives a session.

Files need nothing of Tasselli but its session and its step-up, so every version runs `contract/files.contract.test.ts` as
well, against routes of the host's own (`contract/tasselli-host/Files.cs`). An [upload](transport.md#uploads) arrives as a
form, which ASP.NET Core's form reader reads, and as raw bytes; the host answers the SHA-256 of what it got. A
[download](transport.md#files) keeps its bytes, its length and a name beyond ASCII, and a refusal of the host stays an
error. The host refuses an upload for a lapsed access token: the same bytes and the same `Idempotency-Key` go again after the
refresh, and the route runs once. A sign-out in another tab while the file is read answers 409 `Bff.BindingChanged`, with no
call to the host. A route that wants a second factor younger than two minutes refuses the file without one; with
`stepUp: true` the BFF answers 409 before it reads the file, and a held TOTP proof opens the window the file goes with. The
other rows of the [step-up table](transport.md#uploads-step-up) run in the Kit's unit tests only. A signed body reaches a
route that checks an HMAC over the raw bytes.

It needs the .NET 10 SDK and the packages built (`npm run build`). Every package, `Tasselli.*` included, comes from
nuget.org (`contract/tasselli-host/nuget.config`), so no credential is needed. To restore `Tasselli.*` from another
source, set `TASSELLI_FEED` to a feed URL or to a local folder of Tasselli `.nupkg` files. A prerelease on GitHub
Packages is the opt-in case; its feed needs a token with `read:packages` in `TASSELLI_FEED_TOKEN`:

```sh
TASSELLI_FEED=/path/to/tasselli/feed npm run test:contract
TASSELLI_FEED=https://nuget.pkg.github.com/fabricatorsltd/index.json TASSELLI_FEED_TOKEN=... npm run test:contract
```

Packages from `TASSELLI_FEED` are restored into the host's `obj/` folder, never into the global NuGet cache, and the
generated config with the token is deleted after the restore.

`TASSELLI_VERSION` picks the Tasselli release the host references: 0.32.0 by default, the oldest line the Kit supports.
0.33.0 runs the provider reauthentication cases as well (below), 0.34.0 builds the host with conditional access and
action confirmation registered (below), 0.35.0 with document presence as well (below), 0.36.0 runs the account change
cases on a host of their own as well (below), 0.37.0 the webhook and search cases as well (below), 0.38.0 the webhook control cases on a host of their own (below), 0.39.1 the device key approval cases and the cases of the access policy on every request, each on a host of their own (below), 0.40.0 the test of a runtime provider, the return addresses of their own and the workflow cases (below), and 0.41.0 the removal of a notification and the push channel (below). CI runs all ten. `TASSELLI_SOURCE` names a
local tasselli-dotnet checkout instead: the script exports `TASSELLI_SOURCE_REV` (`HEAD` by default) with
`git archive`, packs it with `dotnet pack` as `0.32.0-local.<commit>` (`TASSELLI_SOURCE_VERSION` changes the
`0.32.0`) into the folder `TASSELLI_FEED`, and restores the host from there. The checkout itself is never built in.
`TASSELLI_VERSION` alone reuses a folder packed before:

```sh
TASSELLI_VERSION=0.33.0 npm run test:contract
TASSELLI_VERSION=0.34.0 npm run test:contract
TASSELLI_VERSION=0.35.0 npm run test:contract
TASSELLI_VERSION=0.36.0 npm run test:contract
TASSELLI_VERSION=0.37.0 npm run test:contract
TASSELLI_VERSION=0.38.0 npm run test:contract
TASSELLI_VERSION=0.39.1 npm run test:contract
TASSELLI_VERSION=0.40.0 npm run test:contract
TASSELLI_VERSION=0.41.0 npm run test:contract
TASSELLI_SOURCE=../tasselli-dotnet TASSELLI_SOURCE_VERSION=0.34.0 TASSELLI_SOURCE_REV=<commit> TASSELLI_FEED=/tmp/tasselli-feed npm run test:contract
TASSELLI_FEED=/tmp/tasselli-feed TASSELLI_VERSION=0.34.0-local.<commit> npm run test:contract
```

From 0.30 the host also maps `MapTasselliEmailConfirmation` with a synthetic outbox and target
(`contract/tasselli-host/EmailCodes.cs`, compiled only then). The other contract tests run first on their own host;
then `contract/email-codes.contract.test.ts` runs once per `CONTRACT_EMAIL_MODE`, each on a fresh host: `numeric` and
`alphanumeric` (a code confirms once typed with and without its separator, a wrong code, five wrong codes, a malformed
code that spends nothing, a resend that voids the old challenge, an expired code, a replay, a missing or another
session's CSRF token, the Kit's cooldown, a request without an address), `link` (an explicit POST of the link, a
replay, an expired link) and `restricted` (a password-change-required session refused on every route). A run on 0.29
leaves them out. `npm run verify` does not run it; CI runs it as the `contract` job.

From 0.30 the host also serves Tasselli's runtime external login (`contract/tasselli-host/RuntimeLogin.cs`): two
runtime providers on the fixed callback `/auth/external/callback`, one answered by query and one by form_post, both
through the synthetic provider. Only the provider's network leg is stubbed, through the internal constructor of
Tasselli's runtime transport, as Tasselli's own runtime fixture does. The tests begin through a product route and keep
the intent, correlation and nonce cookies with the flow; finish by query and by form_post (the flow cookie under both
context cookie settings, with an Apple-style `user` field); answer a callback by the other method, or over the host's
16 form values, with the host's `Authentication.ExternalRejected` as `flowError` while the flow stays; and report a
link and a reauthentication on the fixed callback as their own outcome.

From 0.40 the script builds the host with `TasselliOwnCallback=true`, which registers two runtime providers with
[a return address of their own](ceremonies.md#a-return-address-for-each-provider) (`CONTRACT_OWN_CALLBACK=1`), one by query
and one by form_post. The tests check the address the host sends to the provider, sign in on it, and have the same answer
refused on the shared address and on that of the other provider while the flow stays.

From 0.41 the host also has a notification type that allows push (`CONTRACT_NOTIFICATION_PUSH=1`): a case of the inbox removes
notifications and sets that channel.

From 0.40 the script also builds the host with `TasselliWorkflows=true`, which maps `MapTasselliWorkflows` twice, the second
time with a step-up on the publication (`CONTRACT_WORKFLOWS=1`), and `contract/workflows.contract.test.ts` draws through
`createWorkflows`: the kinds and the limits, a workflow for a variant, a draft with a member the Kit does not know, a draft with
a problem that cannot be published, an old revision, a publication with and without a proof, the versions, a draft thrown
away, and a scope the person may not draw in.

From 0.40 the script builds the host with `TasselliProviderTest=true`, which adds the test of a runtime provider
(`CONTRACT_PROVIDER_TEST=1`): the two routes of Tasselli's guide, a definition that is not enabled and one whose discovery
document is missing. The tests read the name, the email and the methods the synthetic provider signed, by query and by
form_post, also for the definition that is not enabled, whose sign-in the host still refuses. They read the reason of a
begin that fails and of a code the provider refuses. The administrator's credentials and session, the list of their sessions
and the recorded links and reauthentications are the same before and after.

From 0.32 the host maps `MapTasselliNotifications`
with a product access port, two types (one mandatory), an in-memory catalog and 25 seeded notifications for a person
of their own (`contract/tasselli-host/Notifications.cs`), and `contract/notifications.contract.test.ts` runs the
inbox through `createNotifications`: two pages through `nextAfter`, a link the host allows and the Kit does not,
a scope the product admits from the browser and one the host has no reader for, mark read, read-all per scope, a
write without the CSRF token, the preferences with a mandatory type and a setting the channel refuses, and a browser
without a session. The host also maps `MapTasselliNotificationUnsubscribe` with a key for the run: the dispatcher mails
a person of its own into an in-memory outbox, and the test posts the `List-Unsubscribe` URL of that mail, as a mailbox
provider does (a form without `Origin` or cookie), through `startNodeServer`'s pre-handler on a stand-in build behind a
TLS front and through the unsubscribe Worker, checks that the mail setting of the type is off, that a GET answers the
303 to the preferences page and changes nothing, that the old link replayed after mail was turned back on changes
nothing, and that mandatory mail carries no link. A local feed
without `Tasselli.Notifications.AspNetCore` at the tested version fails the run; `CONTRACT_SKIP_NOTIFICATIONS=1` leaves
the notification cases out on purpose (a 0.32 build from before the notification routes) and says so.

The host also maps `MapTasselliNotificationHub` and runs the notification dispatcher, and `contract/notification-stream.contract.test.ts` runs `notifications.stream` with
`nodeHubConnector` against it, as a person of its own: a notification published through a test route reaches the
open stream as `event: inbox` (only when the host's hub registers a realtime channel; the host reports it at
`/contract/test/notifications/realtime`), an open stream sends its heartbeat and stays open until its own end (whether its pings keep the hub past its client timeout is INFERRED: a run with the pings off passed as well),
`Watch` of a scope without a reader answers `event: denied`, the UI feed with `eventSourceLive` (over a minimal EventSource
that reads the stream handler's answer, since Node has none) reads the count again after a dispatched notice, a
sign-out through the BFF ends the stream as denied, and
a staff invalidation on the host ends it at once with a retry, after which the reconnect is denied. The same stream
runs once more on Workers: `contract/stream-worker.mjs`, bundled from the Kit's sources and run in workerd
(Miniflare), opens the host's hub with an `Upgrade` fetch through the send port.

From 0.36 the script builds the host with `TasselliAccountChange=true` and, after the other runs, starts one more host
with `AccountChange.Mode = FreshFactor` (`CONTRACT_ACCOUNT_CHANGE=1`) for `contract/account-change.contract.test.ts`
alone: the state's `accountChange`, a first factor enrolled on the fresh sign-in, a change refused as 409
`Bff.StepUpRequired` with the purpose, the level and the method, a step-up begun with `purpose: 'accountChange'` that
serves one change, a plain proof that serves none, and an account change proof that an unlink leaves held for the
password change after it. Every other run keeps the default `Session` mode.

From 0.39 the script builds the host with `TasselliDeviceKeyApproval=true` and starts one more host with the QR
approval registered (`CONTRACT_DEVICE_KEY_APPROVAL=1`, `contract/tasselli-host/DeviceKeyApproval.cs`) for
`contract/device-key-approval.contract.test.ts` alone. The test is the phone too, a native session with a P-256 key of its
own: a sign-in and an account change approved, a step-up refused, one request id for every poll of a sign-in code. The
approval of an action is proven against the fake backend only.

From 0.39 the script also builds the host with `TasselliEveryRequest=true` and, last, starts one more host with
`EvaluateEveryRequest` and a rule that refuses a session outside the host's zone (`CONTRACT_EVERY_REQUEST=1`) for
`contract/every-request.contract.test.ts` alone. The browser changes network between two requests: the state, two reads and a
write answer 403 `Authentication.AccessDenied` outside the zone, and 503 `Authentication.AccessPolicyUnavailable` when the
host cannot judge the request, without a refresh; back inside, the same session works. The notification stream answers a
retry, and the realtime gate and prepare the code, under the same two conditions. After a refusal a prepare that would
refresh the session answers it without a call, and a confirmed write refused outside is finished by its resume inside. A
person outside the zone can still sign out. `CONTRACT_ACCESS=off` leaves this run out.

From 0.37 the host also registers outbound webhooks (`AddTasselliWebhooks`, `AddTasselliWebhookStore` over its SQLite
database, `MapTasselliWebhooks`; `contract/tasselli-host/Webhooks.cs`, compiled only then): two declared types, two scopes a
signed-in person may manage and a third the host refuses, and one private endpoint that the host's destination callback
admits while a switch is on. With the switch off every send is refused at connect, so a delivery ends `unreachable` and
nothing leaves the machine; test routes publish an event and flip the switch, and the host clock moves (the clock control)
to run a delivery out of its age. `contract/webhooks.contract.test.ts` runs `createWebhooks` against it: the type catalog,
a create whose secret is answered once with `no-store` at the host and at the BFF and never listed, the host's own refusals
(address, endpoint, unknown type), a stale version, an edit that moves the address change time only when the address
changes, disable and enable, a rotation and the last secret that cannot end, a ping that fails as one unreachable attempt,
the log with its filter and cursor, a redelivery, a recovery with its counts and the recovery across an address change,
two scopes, the BFF's own 404 and 400 answers and a write without the CSRF token. With action confirmation the routes are
mapped again under `/webhooks-confirmed` with RFC 0001 confirmation on each change route (the policy of the Tasselli
guide, with a primary assurance): the challenge with its action and resource, the verification, a changed body or scope
refused under the confirmed request id, the same request sent once with the ticket, the secret once and never in the
sealed context, a repeat refused by the BFF and the spent ticket refused by the host, a refusal after the ticket that
starts a new challenge, the filter's empty 404 and the guard on a route that declares no action. A local feed without
`Tasselli.Webhooks.AspNetCore` at the tested version fails the run.

From 0.38 the script builds the host with `TasselliWebhookControl=true` and, last of all, starts one more host with
Tasselli's webhook delivery control on for `contract/webhook-control.contract.test.ts` alone: `VerifyEndpoints`, a delivery
gate, `DisableOnStatus` for a 404 and a type with `CollapsePending()`. Tasselli never sends to loopback, so the endpoint is
a server of the test on this machine's own network address (`CONTRACT_WEBHOOK_CONTROL`), the only one the host admits; a
machine with no address besides loopback fails the run. The cases: an unverified subscription with `verifiedAt` null that
takes no test and no recovery, a challenge that ends `unconfirmed`, the minute between two challenges, the echo that
enables the subscription, waiting deliveries that end `collapsed` with no attempt, a disable by the gate (`host`, `refused`)
and one by a final answer (`rejected`). Every other run keeps the options off.

From 0.35 the host also registers document presence (`AddTasselliPresence` over the memory store, `MapTasselliPresence`
and `MapTasselliPresenceHub`; `contract/tasselli-host/Presence.cs`, compiled only then) for two people of their own, with
short intervals so no case waits long: a beat every 5 seconds, entries that live 15 seconds, one write per entry per
5 seconds, three resources per session, a host rate limit of 30 requests per 10 seconds for each session, and the hub's check
of its watches every 10 seconds (`TasselliRealtimeOptions.ReauthenticationInterval`, which the realtime cases of a 0.35
host share). A resource id that starts with `denied-` is refused, one that starts with `broken-` makes the authorizer
throw, and a test route revokes one id. `contract/presence.contract.test.ts` runs `createPresence` and `trackPresence`
against it: a beat that the other person sees (never the caller's own client), a state change shown as `editing`, another
tab listed as `self`, a leave, the host's `Presence.NotFound`, `Presence.Unavailable`, `Presence.TooManyResources` and
429, the BFF's own 400s, the stream with `nodeHubConnector` (an empty `event: presence` for a join, a change and a leave;
`event: denied` for a refused resource, for a resource revoked while the stream is open and for a sign-out) and the
helper with two people over real timers. A local feed without `Tasselli.Presence.AspNetCore` at the tested version fails
the run. The stream on Workers is not part of the presence cases: it shares the notification stream's code, which
`contract/stream-worker.mjs` runs.

From 0.37 the host also registers search and usage memory (`AddTasselliSearch`, `AddTasselliUsage` over the memory store,
`MapTasselliSearch` and `MapTasselliUsage`; `contract/tasselli-host/Search.cs`, compiled only then) with four providers: one
that answers a query naming an order, one that outlasts its own timeout (the answer says `incomplete`), one that waits until
Tasselli cancels it and counts the cancellation, and one the authorizer refuses. `contract/search.contract.test.ts` runs
`createSearch`, `createSearchClient` and `createUsageRecorder` against it: the rebuilt answer, `incomplete`, the BFF's and the
host's refusals, a browser abort that reaches the provider as a cancellation, the recorder's batch, the frequent and recent
lists (an item the resolver leaves out or forgets), forgetting, and the opt-out; against a host before 0.37 the routes answer
404 and both helpers stop. A local feed without `Tasselli.Search.AspNetCore` at the tested version fails the run.

From 0.33 (`TASSELLI_VERSION=0.33.0`) the script builds the host with `TasselliProviderReauthentication=true`, which
registers `AddTasselliIdentityOidcReauthentication` for the stub provider (`contract/tasselli-host/ProviderReauthentication.cs`,
compiled only then) beside the product's own reauthentication stand-in, and links a provider-only person (no password)
to the stub provider. That person signs in through the provider, begins with `providerReauthentication`, signs in at
the provider again, comes back through the callback, completes (the Kit holds the proof, a replay sends nothing) and
enrolls an authenticator app, which raises the session to MultiFactor without a new sign-in; a provider answer for
another person is rejected at the callback with no `flowError`. Before 0.33 the begin answers the host's 404 while the
state still lists the linked provider.

From 0.34 (`TASSELLI_VERSION=0.34.0`) the script builds the host with `TasselliAccess=true` and
`TasselliActionConfirmation=true`. The first registers `AddTasselliAccess` with the address taken from the BFF with the
shared secret (`ClientAddressSource.BffAuthenticated`), the loopback peers the test connects from (`AllowPrivateRanges`)
and one host zone over 203.0.113.0/24, the address the Kit's test events carry (`contract/tasselli-host/Access.cs`,
compiled only then), with no rule, block or country list, so every point allows. A zone cannot overlap the BFF peers,
so the loopback addresses are no zone. The second registers `AddTasselliActionConfirmation` (a 30 second ticket, the
shortest the options allow) and its store, and maps three confirmable project routes over an in-memory list the tests
seed (`contract/tasselli-host/ActionConfirmation.cs`): a delete behind a typed name and a 30 second authentication, a
rename behind an acknowledgement and a body, and an archive that declares no action. `contract/action-confirmation.contract.test.ts`
runs the Kit's confirmable table against them: the challenge and its members, a wrong and a right phrase, the ticket and
the key of the first send, a repeat under the same request id, a rename's receipt, a state that changed under the ticket
and the loop it ends in, an expired ticket with an authentication gone stale and proven again (the host's clock moves 35
seconds, inside the minute an access credential lasts), the guard's refusal of a write with no action, a resume from the
held body, and a ticket put back by hand after a lost answer, which the host answers as already completed. Against a
host before 0.34 the file runs one case instead: a confirmable write on the notes stand-in is refused with 409
`Bff.ActionConfirmationUnavailable` before anything reaches the host, and the same write after a classic confirmation goes through.

With `TasselliRememberedFactor=true` (also set from 0.34) the access registration adds `RememberedFactor`: a zone-bound grant
inside the 203.0.113.0/24 zone, and, with `AnyNetwork` and its acknowledgement, a grant honored on any address; the person
`remember@contract.test` is the cases' own. `contract/remembered-factor.contract.test.ts` runs the Kit's default table
against it: a login inside the zone offers `zone`, the grant moves from the host's `__Host-tasselli-rf` cookie into the
Kit's sealed `__Host-app-context-rf` cookie (and appears in no answer, state, context or cookie value the page can read), a
later password login presents it and skips the second factor, also after a sign-out, a zone grant is refused outside the
zone, where the host offers `anyNetwork` and its grant signs in from any address, "forget this device" revokes only its own
grant, and "forget all" needs a step-up and ends every grant. Against a host before 0.34 one case checks that nothing is
offered.

`CONTRACT_ACCESS=off` runs a 0.34 host without conditional access, action confirmation and the remembered factor (the host's MSBuild
flags stay unset), and the same contract tests then run as for a host before 0.34: the Kit behaves as it did against 0.33.

The tests read the version as `CONTRACT_TASSELLI_VERSION`. From 0.30 they list the sessions of two browsers of one
person, revoke the other browser's session by id (and, past the revocation age, ask for a step-up, succeed with one
proof in the header, refuse that proof spent and refuse an elevation window alone; the same for signing out the
other sessions), and revoke this
browser's own session, which signs out through `logout`; on 0.29 they check that the list read answers 404
`Backend.RequestFailed` and the session stays.
