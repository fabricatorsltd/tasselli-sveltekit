# Changelog

All Kit packages share one version. Before 1.0 a minor release may break and a patch release never does; every
breaking minor release carries a migration note.

## Unreleased

- `@tasselli/sveltekit-ui`: `ConfirmDialog` takes `triggerTone` for its default trigger button, which stays neutral without it.
- `SecurityPanel` now shows the buttons that remove a factor and end every session in the danger tone. They were neutral.
- `DataTable` takes `rowProps`, which marks a row with a class, `aria-current` and `data-` attributes.
- `Icon` is a component of its own, `@tasselli/sveltekit-ui/Icon.svelte`.
- `UiProvider` takes `errorCode="closed"`, which keeps the error code of `Notice` and of the ceremony screens in a closed row.
  Its name is the new catalog key `kit.notice.details`: add it to a catalog of your own in another language.
- New variables of the theme: `--kit-control-height-small`, for the small buttons and selects and the close buttons,
  `--kit-dialog-radius` and `--kit-notice-border-color`. Without them nothing looks different.

## 0.11.0 (2027-01-02)

Works with Tasselli 0.41, and still with every release from 0.32.0. The code that needs neither SvelteKit nor Svelte is now in
four packages of its own, and an application without SvelteKit can serve the BFF. New screens change a password and replace a
lost authenticator app, and a person can remove a notification. What needs Tasselli 0.41 says so in its entry; with an older
host nothing else changes.

**Migration:** from 0.10.0 there are three things to check, the second in TypeScript only. The host of `Toast` is now `role="region"` with the name "Messages", so a
test or a style that finds it by role `group` or by the name "Notifications" has to change. `NotificationChannel` gains
`push`, and `Notifications` and `NotificationFeed` gain `remove`: handle the channel where your code switches over that type,
and add the method to a stand-in of your own. A catalog of your own in another language needs the new keys, or those texts
stay in English: `kit.toast.region`, `kit.error.too_many_attempts_wait`, `kit.auth.reset_text_email`, and the new ones under
`kit.email_code.*`, `kit.security.*`, `kit.change_password.*` and `kit.notifications.*`. From 0.9 or earlier, never let an older instance run
beside this version: it cannot open a context this version wrote, takes the browser for a new visitor, and that person signs in
again. Stop every older instance first, or update all of them to 0.10.0 and then to this version.

### Changes

- Works with Tasselli 0.41: every range of `fabricators.tasselli` ends before 0.42.0. CI runs the contract test against 0.41.0
  too.
- `@tasselli/sveltekit-bff`: stored contexts are sealed under a subkey of `STATE_KEY` for records alone. A context sealed
  before still opens, and moves to the subkey with its next write. A rollback to 0.10.0 keeps the sessions; one to an earlier
  version does not.
- The code that needs neither SvelteKit nor Svelte is now in four packages of its own (RFC 0018):
  `@tasselli/presentation`, `@tasselli/seo`, `@tasselli/bff` and `@tasselli/ui-core`. The SvelteKit packages depend on them
  with the exact version and export the same names, so a product on SvelteKit changes nothing. They are for an
  application without SvelteKit and for authors of a kit for another framework, who have
  [a guide](docs/content/kit-authors.md) to what such a kit supplies.
- `@tasselli/bff`: an application without SvelteKit, such as one built to static files, serves the BFF with
  `createWebHandler` of `/web`, on Node and on Workers, with the checks of the SvelteKit adapter in the same order. `/node`
  adds `createNodeListener` and `unsubscribeRoute`. It relays no WebSocket. See [the guide](docs/content/web-handler.md).
- `@tasselli/sveltekit-bff`: a context layer, a session or an elevation made by another copy of the package is refused with
  a `TypeError` when something is made from it. Before, such a session ran without its lock per browser. An `AppError` or a
  `BffConfigurationError` of another copy is now recognized.
- `@tasselli/sveltekit-ui`: links and the unread mark take the new theme property `--kit-color-link`. While a theme does not set
  it they keep the accent, so nothing changes. Set it when the accent is too light to be read as text. See
  [the theme](docs/content/ui.md#theme).
- `@tasselli/sveltekit-ui`: `/Button.svelte` exports the button of the Kit's own dialogs and forms. See
  [the button](docs/content/ui.md#button).
- `@tasselli/sveltekit-ui`: `Field` takes `type="date"`, a native date input whose value is an ISO 8601 date. The new theme
  property `--kit-color-scheme` keeps its icon and calendar readable on a dark surface. See [the field](docs/content/ui.md#field).
- `@tasselli/sveltekit-ui`: `/ChangePassword.svelte`, the form of a signed-in person who changes the password, a forced change
  included. It asks for a second factor where the host wants one. See [the form](docs/content/ceremonies-ui.md#changepassword).
- `@tasselli/sveltekit-ui`: `SecurityPanel` lets a person who signed in with a recovery code replace a lost authenticator app, on a
  host with `AllowRecoveryFactorReplacement`. The state says so from Tasselli 0.41 (`mfa.recoveryReplacement`);
  for an older host set `recoveryReplacement`, and `false` never offers it. See
  [the panel](docs/content/ceremonies-ui.md#replace-a-lost-authenticator-app).
- `@tasselli/bff`: the checked state has `features.idempotencyKey: true` on a host that keeps idempotency keys, from
  Tasselli 0.41, so a page can ask before it relies on one. See [the state](docs/content/session.md).
- `@tasselli/sveltekit-ui`: a lockout longer than a minute says how long it lasts (`kit.error.too_many_attempts_wait`), in every
  screen. A product with its own `kit.error.too_many_attempts` keeps it.
- `@tasselli/bff`: `createNotifications` has `remove` (`POST /notifications/{id}/remove`), which takes one notification out of
  the person's inbox, and the preferences know the channel `push`. Both need Tasselli 0.41; with an
  older host nothing else changes. Mount the route to use it. A product that lists its own upstream routes instead of
  `notificationRoutes()` still starts, and `remove` answers 404 until the list has the new one. See
  [the routes](docs/content/notifications.md#routes).
- `@tasselli/sveltekit-ui`: `NotificationInbox` and `NotificationBell` take `removable`, which offers to remove each
  notification, and the feed has `remove(id)`. Off by default, since it needs Tasselli 0.41 and the new
  route. See [the button](docs/content/notifications-ui.md#remove-a-notification).
- `@tasselli/sveltekit-ui`: `NotificationPreferences` has a push column when a type of the scope allows push. The names,
  the button and the reason of a refused removal come from new keys `kit.notifications.*` of both catalogs; a product with a
  catalog in another language adds them.

### Fixes

- `@tasselli/bff`: a 409 `Idempotency.InProgress` of the backend keeps its `Retry-After`, so the page knows when to send the
  same request again. Before, the wait was dropped.
- `@tasselli/sveltekit-ui`: a `ConfirmDialog` with `confirmable` that the page closes while the person verifies sends nothing
  more, and what arrives late from a closed opening no longer changes the dialog opened again. Once it says that the action
  cannot be confirmed, Enter in the phrase field runs nothing.
- `@tasselli/sveltekit-ui`: with `loginIdentifier="email"` the password reset of `AuthFlow` no longer asks for a username
  (`kit.auth.reset_text_email`). A product with its own `kit.auth.reset_text` keeps it, also over `kitMessagesIt`.
- `@tasselli/sveltekit-ui`: after a 429 with a wait over five minutes `EmailConfirmationCode` counts to its real end (`retryAt`)
  instead of offering a new code after 300 seconds, and names a wait over a minute in minutes and hours. `@tasselli/bff` names that end for `Bff.ResendTooSoon` and in the answer of
  `emailConfirmationForm` too.
- `@tasselli/sveltekit-ui`: the host of `Toast` is a named landmark (`role="region"`, before `role="group"`), so its message is not
  outside every landmark of the page. Its default name is now "Messages", since the notification inbox is a region named
  "Notifications". A test that finds it by role and name needs both.
- `@tasselli/sveltekit-ui`: `DataTable` works under a `Content-Security-Policy` that refuses style attributes. Equal columns write
  none, and a `template` is set once the page has started. Without a `template` all cells of a row flow in one line, one column
  each. See [the table](docs/content/ui.md#datatable).
- `@tasselli/sveltekit-ui`: `StepUpDialog` starts on a second factor when the write or the host asks for one, instead of on the
  password. `@tasselli/bff` adds `params.reason` to 409 `Bff.StepUpRequired` with the refusal of the host, and `secondFactorFirst`
  of `/stepup` reads it for a dialog of your own.
- `@tasselli/sveltekit-ui`: the open inbox of `NotificationBell` counts its padding and border in its width, so it no longer
  passes the left edge of a narrow screen on a page without a `box-sizing` reset. There it is 34 pixels narrower,
  and its greatest height is 34 pixels less.

## 0.10.0 (2026-12-29)

The Kit side of Tasselli 0.40, and it still works with every release from 0.32.0: workflows that an administrator draws, the
test of a sign-in provider before people use it, a return address of its own for each provider, and when a session ends. On its
own, the Kit adds files in both directions, validation errors on their field, writes on a known version and a state key that
can change. A feature that needs Tasselli 0.40 says so in its entry; with an older host nothing else changes.

The QR approval with the device key of Tasselli 0.39 (RFC 0011): a person confirms a browser sign-in, a step-up, an account
change or a product action in the app that holds their device key. Against a host that does not register it, the same
requests are sent and the screens are unchanged.

The Kit also follows a Tasselli 0.39 host that checks its access policy on every request (`EvaluateEveryRequest`): from a
refused place the person sees why, the refusal does not end the session, and streams, connections and helpers wait and come
back. A refresh from there still ends it, by the host's default rule, so after a refusal nothing a page sends on its own
refreshes the session; a request of the person does. See [a refused place](docs/content/session.md#a-refused-place).

**Migration:** update the Kit, the BFF first and then the screens, before the host lists `deviceKeyApproval` in a person's
methods. An older Kit leaves the method out, so a person whose only factor is the app cannot finish a sign-in in the
browser. Mount the four new operations (`/login/second-factor/device-key-approval`, `/step-up/device-key-approval` and
`/complete` of each) as the others, and give `UiProvider` a `qr` renderer, without which the screens show a link and no
code.

### Breaking changes

- `@tasselli/sveltekit-bff` and `@tasselli/sveltekit-presentation`: `SecondFactorMethod` and the `methods` of an
  `ActionChallenge` gain `deviceKeyApproval`. `@tasselli/sveltekit-ui`: so do `StepUpMethod`, `StepUpRequest.methods` and
  its own `ActionChallenge`. **Migration:** handle it where code switches over these types.
- `@tasselli/sveltekit-bff` and `@tasselli/sveltekit-presentation`: `OidcPurpose` gains `test`. **Migration:** handle it
  where code switches over the type.
- `@tasselli/sveltekit-bff`: `BFF_SECRET`, `TRACE_SECRET` and `STATE_KEY` with fewer than 5 different characters, and a
  `STATE_KEY` equal to one of the other two, are an invalid configuration (503 `Bff.InvalidConfiguration`). A random value
  always passes. **Migration:** replace such a value of the first two before the update, in tests too. Change a refused
  `STATE_KEY` together with the update: everyone signs in again, unless every instance changes at once and has the old key as
  `STATE_KEY_PREVIOUS`. See [change the state key](docs/content/configuration.md#change-the-state-key).
- `@tasselli/sveltekit-presentation`: once another person signed in under a page (in another tab), the client refuses every
  write of that page with `Bff.StaleResponse` and sends nothing. Before, it refused the first one only, and the second went out
  for the new person. **Migration:** on that code load the page again. A page that stays and loads its data for the new person
  passes the new state to the new `client.setState(state)`; so does one that signs in as another person without the client,
  for example with a form action. An object of your own typed as `Client` needs `setState`. See
  [when another person signs in](docs/content/presentation.md#when-another-person-signs-in-under-the-page).
- `@tasselli/sveltekit-ui`: a product's own step-up handler that offers `deviceKeyApproval` for a confirmable write must
  begin it with the request's new `originalRequestId`. **Migration:** pass it to `beginApproval`; a handler that offers only
  the other methods needs no change.

### @tasselli/sveltekit-bff

- A route or a `write` or `read` ceremony entry marked `errorFields: true` passes the fields of a validation error to the
  browser, each with its code and `max` and never the text of the backend (RFC 0029). See
  [errors](docs/content/transport.md#validation-fields).
- `STATE_KEY_PREVIOUS` (`stateKeyPrevious`, `store.previousKey`): the state key can change without signing everybody out. The
  previous one still opens the stored contexts, a sign-in under way and a remembered device, and admits the pages opened
  before. See [change the state key](docs/content/configuration.md#change-the-state-key).
- Four ceremonies for the approval, at sign-in and at step-up. A poll the person has not answered yet is passed through as
  202 `{ status, retryAfterSeconds }`, with no state read, context write or receipt. Every poll of a sign-in code carries one
  backend request id, and a refused or expired code never ends the pending login. See
  [approval with the device key](docs/content/ceremonies.md#approval-with-the-device-key).
- `deviceKeyApproval` is read in the `methods` of a login, a refusal of an account change and an action challenge.
- `/step-up/device-key-approval` takes `originalRequestId`, the challenged write an approval is for. The BFF sends the host
  the id of its challenge, and sends the proof only with that action's verification.
- `CeremonyEntry` has the new optional member `approval`, for a product's own entry over these routes.
- A table without the two sign-in operations drops the method from a login that offers another one.
- `oidcBegin({ purpose: 'test' })` tests the connection of a runtime provider (Tasselli 0.40) before people sign in with it.
  The browser goes to the provider and comes back, nobody is signed in, and the session of the administrator does not change.
  When the host cannot begin the test, the page gets the object the host answered, with the reason. The provider needs its
  registry entry and not its id in the configured `providers`. See
  [test the connection of a provider](docs/content/ceremonies.md#test-the-connection-of-a-provider).
- A begin that answers 502 because the provider's registry entry does not allow its address no longer leaves the cookies of
  its flow in the stored context, where enough of them within five minutes made a good begin answer 502 too.
- `field.texts(max, { maxItems, minItems, pattern, optional })`: a table entry takes a list of texts, with bounds on the number
  of items and on each item. A list that does not fit answers 400 `Bff.InvalidInput`, as any other field.
- A `confirm` entry may be `oneTime`: the secret in the answer of a confirmed write reaches the browser once, from the
  repeated write or from its resume, and is in no receipt, context or log. See
  [confirm a product write](docs/content/ceremonies.md#confirm-a-product-write).
- A `confirm` write finished by its `/resume` is settled: sent again under its own request id it is answered from the
  receipt. Before, the host challenged it again and a second confirmation ran it twice.
- `If-Match` on writes: a write route marked `conditional: true` takes `ifMatch` in the options of `upstream`,
  `authenticatedUpstream` and `stepUpWrite`, and a table entry takes the tag from the page with `field.ifMatch()`. The
  backend's 412 reaches the caller with its code, and the session goes on. A route that does not declare it still refuses a
  tag. See [a write on a known version](docs/content/ceremonies.md#a-write-on-a-known-version).
- `field.idempotencyKey()`: the page chooses the idempotency key of a table entry and sends the same write again after a 503
  or a lost answer, also with `stepUp` or `confirm`. The backend sees a key bound to the person and the operation, and a
  proof or a ticket that went out is never sent again. `stepUpWrite` takes `requireIdempotent`, as `upstream` does. See
  [a key the page chooses](docs/content/ceremonies.md#a-key-the-page-chooses).
- An observation names `Authentication.ApprovalRefused` and `Authentication.ApprovalExpired`.
- `startNodeServer({ https: { certFile, keyFile } })`, or `{ cert, key }` as values, serves HTTPS on adapter-node's own
  address, TLS 1.2 or later, for a deployment without a proxy that ends TLS. `SIGHUP` reads renewed files again. Without
  the option the server speaks plain HTTP as before. See
  [HTTPS without a proxy](docs/content/runtimes.md#https-without-a-proxy).
- `bffConfigFromEnv({ secretFiles: true })` takes `BFF_SECRET`, `TRACE_SECRET`, `STATE_KEY` and `STATE_KEY_PREVIOUS` from a file
  named by the same variable with the suffix `_FILE`, such as `APP_BFF_SECRET_FILE=/run/secrets/bff_secret`. A file is read once, at the
  start. Without the option a `_FILE` variable is not read. See
  [secrets from files](docs/content/configuration.md#secrets-from-files).
- Works with Tasselli 0.40: every range of `fabricators.tasselli` ends before 0.41.0. New are `deviceKeyApproval`,
  `>=0.39.0 <0.41.0`, and `workflows`, `>=0.40.0 <0.41.0`. CI runs the contract test against 0.39.1 and 0.40.0 too, with the
  approval and the access policy on every request (`EvaluateEveryRequest`) each in a run of its own.
- `currentAuth`, and `revokeSession` with it, throws the access policy's refusal as it is, 403 `Authentication.AccessDenied`
  or 503 `Authentication.AccessPolicyUnavailable` with `source: 'backend'`. It was 503 `Bff.BackendUnavailable`: a page that
  matched that code for a refused place has to match these too.
- The notification and presence streams answer the same refusal with a `retry` of 30 to 60 seconds; a 403 was `denied`, which
  closed the stream. The realtime gate answers it with its code instead of `Bff.Forbidden` or
  `Bff.InvalidBackendResponse`. Every other refusal is answered as before, and no other backend code reaches the browser.
- Once a state read, a hub handshake or one of these got a 403 `Authentication.AccessDenied`, a presence beat, leave or read,
  a usage batch or setting, a read of the unread count or of the first page of the inbox, a realtime prepare and a stream
  that would have to refresh the session answer that 403 without calling the host. The state of a tenant the person is not in
  answers the same code and does not count.
- `HubConnectResult`, `RealtimeConnectResult` and `UpstreamSocketResult` gain the optional `code`, set for that refusal alone.
- Fixed: a confirmed write that the host's access policy refused (403 `Authentication.AccessDenied`, 503
  `Authentication.AccessPolicyUnavailable`) was dropped with its ticket. It stays held, and its `/resume` finishes it with no
  new confirmation when the refusal came before the endpoint. A product's `consume` completion keeps its challenge in the same
  case. See [confirm a product write](docs/content/ceremonies.md#confirm-a-product-write).
- `createHandle({ omittedPlaceholders: ['lang'] })` names the page placeholders that `app.html` leaves out on purpose, and the
  `[page]` warning does not come for them. See [what the handle does](docs/content/hooks.md#what-the-handle-does).
- Fixed: a body over adapter-node's `BODY_SIZE_LIMIT` answers 413 `Bff.InputTooLarge`, with no log line; it was 500 `Bff.Unexpected`.
- Fixed: on Node, a body without a declared length that is over the limit of a JSON route or a ceremony answers 413
  `Bff.InputTooLarge` to the client before the connection ends.
- Fixed: of two ceremony entries on one backend route, each follows its own `errorUserId`. An entry without the flag
  no longer gets `userId` in an error because of its neighbour.
- Fixed: the place under the realtime `limits` of a request that the runtime dropped before its connection opened is free again
  after the longest life of a connection.
- A context sealed under a subkey of `STATE_KEY` opens too. This version still seals as 0.9 does, so instances on both
  versions share the contexts during a release and after a rollback; the version after this one seals under the subkey.
- `createBff` and `createSession` take `waitUntil`, for Cloudflare Workers: with `waitUntil` from `cloudflare:workers` a
  refresh of the session goes on until its credentials are stored, also when its request ends first, for example because a
  layout load redirects or throws while the page load refreshes. Without it the credentials are lost with the request, and a
  person who opens the next page more than 30 seconds later (the host's `RetryWindow`) is signed out. On Workers, pass it;
  without the option nothing changes, and on Node, leave it out. See
  [a refresh whose request ends first](docs/content/session.md#a-refresh-whose-request-ends-first).
- `durableObjectContextStore` also takes a function that returns the namespace, `() => env.CONTEXT_STORE`, called at each use:
  a build that imports the module needs no binding. New subpath `/context/development`: `developmentContextStore()` keeps the
  contexts in memory for `vite dev` in the Workers runtime. A production build does not contain it, and it works only with
  a public origin on this machine (RFC 0029). See
  [a development server without Durable Objects](docs/content/runtimes.md#a-development-server-without-durable-objects).
- `forwardPublicOrigin` (`APP_FORWARD_PUBLIC_ORIGIN=true`), with a backend binding: every request to the backend carries
  `X-Forwarded-Proto: https` and `X-Forwarded-Host` with the host of the configured public origin, for a backend reached over
  private HTTP. Off by default (RFC 0029). See
  [tell the backend the public address](docs/content/transport.md#tell-the-backend-the-public-address).
- `createHandle({ crossOriginWrites: ['/auth/oidc/callback/apple'] })` refuses a write from another origin on every path that is
  not listed, with 403 `Bff.CsrfRejected`: a provider in SvelteKit's `trustedOrigins` reaches its callback alone. Without the
  option nothing changes (RFC 0029). See
  [writes from another origin](docs/content/hooks.md#writes-from-another-origin).
- `oidcNative({ provider, path })` adds the two operations of a sign-in with a provider's native SDK, for an app shell that
  shows the web app in a web view. The BFF keeps the challenge, spends it once, and the page finishes with
  `/login/oidc/complete` as after a redirect. `CeremonyEntry` has the new optional member `nativeProvider`, which it sets
  (RFC 0029). See
  [sign in with a provider's native SDK](docs/content/ceremonies.md#sign-in-with-a-providers-native-sdk).
- `Authentication.AccountNotLinked` names in `params.provider` the provider of the sign-in that has no account, and
  `onAccountNotLinked` of `AuthFlow` receives it. When the host offers no registration, `params` was missing and now holds
  `provider` alone: **Migration:** check `params?.registration`, not `params`, before you open a sign-up page.
- `bff.oidcOwnCallback()`, for `GET` and `POST` at `src/routes/auth/external/return/[address]/+server.ts`, serves the runtime
  providers that return on an address of their own (Tasselli's `UseOwnCallback`), and forwards the answer to the address it
  arrived on. Mount it before a host turns the option on; the table stays as it is, and without the route nothing
  changes. An entry of `crossOriginWrites` may be that route, `/auth/external/return/[address]` after the base path, and then
  takes a form post on every such address (RFC 0031). See
  [a return address for each provider](docs/content/ceremonies.md#a-return-address-for-each-provider).
- A route marked `download: true` gives a file: a success answer is streamed and never decoded, with `result.file`, and an
  error stays JSON (RFC 0028).
- New subpath `/files`: `fileResponse(result, { inline })` answers the browser with that file. The browser saves it, or may
  show an image or plain text; the type comes from a list of the Kit, never from the backend (RFC 0028). See
  [give the browser a file](docs/content/transport.md#files).
- `createHandle` keeps the headers of such an answer, its sandbox policy included, whatever `securityHeaders` says (RFC 0028).
- A route with `upload: { types, maxBytes }` takes a file of up to 10 MiB. `withUpload`, new in `/files`, reads it into memory
  without the lock of the browser and sends it with the session, also a second time after a refresh or a CSRF recovery. A
  session that ended or changed meanwhile is 409 `Bff.BindingChanged` with nothing sent. New codes: 400 `Bff.BodyIncomplete`,
  415 `Bff.UnsupportedMediaType` and 503 `Bff.UploadsBusy`. On Node set `BODY_SIZE_LIMIT` to the largest `maxBytes` (RFC 0028).
  See [take a file from the browser](docs/content/transport.md#uploads).
- `withUpload(..., { stepUp: true })` takes a file for a route that needs a step-up. It goes with an elevation window, never with a
  proof: a held proof opens the window before the file is read, and without either the answer is 409 `Bff.StepUpRequired`. The
  action sends it with `stepUpWrite`, which takes `rawBody` and `contentType` in place of the input. Other step-up writes work
  as before (RFC 0028). See [a file that needs a step-up](docs/content/transport.md#uploads-step-up).
- `forwardUpload` in `/files` passes on a body without a session, such as a signed webhook, with its bytes unchanged (RFC 0028).
- `createBff` and `createTransport` take `uploadBudgetBytes`, the memory all uploads may take together: 64 MiB on Workers and 256
  MiB on Node. One person gets a quarter, or one file of the largest `maxBytes`; a file too slow for the 5 minutes ends early (RFC 0028).
- `UpstreamOptions.rawBody` also takes the bytes of such a file, `UploadBytes`, on a route with `upload`; elsewhere they are 503
  `Bff.InvalidConfiguration` (RFC 0028). A string goes on as before.
- The authentication state carries `session.endsAt`, when the session ends whatever the browser does, and `serverTime`, the
  clock to compare it with. They need Tasselli 0.40; with an older host both are absent. `tasselliAuthenticationState` in
  `/testing` has them. See [the authentication state](docs/content/session.md#the-authentication-state).
- `readState` takes `renew: false`, and the state route `?renew=false`: a read that never refreshes the session, for a page
  that reads on its own. A lapsed access credential answers `unavailable` with `Bff.SessionNotRenewed`. See
  [read the state without renewing the session](docs/content/session.md#read-the-state-without-renewing-the-session).
- Fixed: the hourly walk of the file store could remove a record written at the very moment it looked at the date of the lapsed
  one it replaced, and that person was signed out.
- New entry `/workflows`: `createWorkflows` and `workflowRoutes` serve the management routes of the workflows an administrator
  draws (RFC 0023), which need a Tasselli host that maps them. A definition passes as it is, and a step-up or an action
  confirmation of the publication is served with `stepUp` or `confirm`. A kind says with `overrides` whether conditions can be
  passed with a reason. See [workflows](docs/content/workflows.md).
- `fileResponse` cuts a file name of more than 200 characters before its extension.
- While `STATE_KEY_PREVIOUS` is set, each start logs one `[config]` warning: unset it once the lifetime of a context has passed.
- `cancel` without a session and without the `flow` of a sign-in under way answers 409 `Bff.FlowRequired`; it was 200, with nothing
  cancelled. **Migration:** a sign-in page of your own sends `{ "flow": "<state flow>" }`, as `AuthFlow` does.

### @tasselli/sveltekit-presentation

- `createClient({ state })` starts from the state the page was rendered with: no state read before the first operation, which
  is refused with `Bff.StaleResponse` when another person signed in in another tab meanwhile. See
  [start from the state of the page](docs/content/presentation.md#start-from-the-state-of-the-page).
- `AuthIdentity` has the optional `session.endsAt` and `serverTime` of Tasselli 0.40.
- Fixed: a client that knows its person no longer takes the token of an `unavailable` state, which can be the one of another
  person. When its own was refused and the state cannot say who is signed in, the write ends with `Bff.StaleResponse`.
- `client.state({ renew: false })` reads the state without renewing the session.
- `AppRequestError` carries `fields`, the fields of a validation error on a BFF route that names them (RFC 0029).
- `requestError` reads 503 `Bff.UploadsBusy` as a call that was not sent: `outcomeUnknown` is false (RFC 0028).
- `createClient` reads an action challenge that names `deviceKeyApproval`; it dropped the whole challenge before.
- `operation` ends the request id of a `confirm` write once its `/resume` says the write is done, so the same write sent
  again on purpose is a new one. Update it with the BFF, whose new receipt of that write would answer it otherwise.
- A 403 `Authentication.AccessDenied` no longer stops `trackPresence` or `createUsageRecorder`. Presence backs off as after a
  503. The recorder drops the refused batch and pauses, up to 5 minutes, and does the same for a 503
  `Authentication.AccessPolicyUnavailable`. Any other 403 stops them as before.
- After that refusal of a beat or a read, `trackPresence` no longer reads after a stream event, until a beat passes.
- While the access policy refuses the prepare, the realtime helper waits 30 seconds, doubling up to 5 minutes, and does not
  call `onFailed`. An empty `restartDelaysMs` still gives up at once.

### @tasselli/sveltekit-ui

- `AuthFlow` takes `onBusyChange(activity)`, which tells the page that a sign-in is running and which one (RFC 0029).
- New component `/SessionEndNotice.svelte` (workers-safe): warns 10 and 2 minutes before the session ends, says when it is
  over, and offers to sign in again. Once it is over, a form that the browser would post stays on the page with what was
  typed (`holdForms`, on by default). It needs Tasselli 0.40, and shows nothing with an older host. New messages
  `kit.session_end.*`, in English and Italian. Update `@tasselli/sveltekit-bff` and `@tasselli/sveltekit-presentation` with
  it. See [SessionEndNotice](docs/content/ui.md#sessionendnotice).
- `SecurityPanel` takes `canRemoveFactor(factor)`, which leaves out "Remove" on a row. It hides the button only: the backend
  decides (RFC 0029).
- `errorMessage` has words for the refusals of a file: new keys `kit.error.upload_incomplete`, `kit.error.upload_type`,
  `kit.error.uploads_busy`, `kit.error.input_too_large`, `kit.error.session_changed` and `kit.error.rate_limited`, in English
  and Italian (RFC 0028). The last three also show for the same codes elsewhere, which had the general message.
- `Notice` takes `live` (default `true`): `false` leaves out the `alert` or `status` role, for a message that is in the page
  from the start. Without a message it now shows nothing and keeps its live region in the page, so a text that arrives later
  is announced. See [Notice](docs/content/ui.md#notice).
- Fixed: the live region of `Notice` holds the message only. The error code and the actions were read with it. The role is
  now on an element inside `[data-notice]`: a test or a style that looks for the role on the outer element has to change.
- Fixed: a `ConfirmDialog` with `confirmable` and `tone="danger"` no longer puts focus on Confirm when the challenge arrives,
  where an Enter confirmed it. The text of the challenge takes it, else Cancel.
- Fixed: a long text in a `Dialog` or a `ConfirmDialog` could not be read from the keyboard in a browser that does not focus
  a scroll area by itself. While the body overflows and nothing in it scrolls it from the keyboard, the body is a Tab stop
  with the name of the dialog and a focus ring. The first focus does not change. See [Dialog](docs/content/ui.md#dialog).
- Fixed: when the second step of `AuthFlow` expires, focus that was in the form moves to the heading. It fell to the page.
- Fixed: when `navigate` throws, `AuthFlow` shows the failure and unlocks its controls. They stayed locked until a reload.
- `AuthFlow` and `StepUpDialog` offer "App on your phone" when the state lists the method: the QR code through the
  product's `qr` renderer, the number to enter in the app, the status, the time left and "New code"; on a touch screen or in
  a narrow window, a link that opens the app, with "Show the QR code" under it. See
  [approval in the app](docs/content/ceremonies-ui.md#approval-in-the-app).
- `SecurityPanel` and the account change step-up count the app as a second factor when step-up lists it.
- `/stepup` exports `beginApproval`, `watchApproval` and `approvalOperations`, for a product that builds its own screen.
- `AuthFlow` shows `kit.error.access_denied` or `kit.error.access_unavailable` when the access policy refused the state,
  instead of the general `kit.auth.unavailable`. No new messages.
- A `qr` renderer that takes over three seconds counts as failed, in `SecurityPanel` too: the secret and the address show.
- New component `/CopyValue.svelte` (workers-safe): a value with a copy button, whose result is announced, and optionally a
  download as a text file. `SecurityPanel` and `WebhookSubscriptions` already used it; its `kit.copy.*` texts are the same. In
  them too, the advice to copy by hand now stays until the next press. See
  [CopyValue](docs/content/ui.md#copyvalue).
- `SecurityPanel` takes `recoveryCodes` (default `true`): `false` leaves out the recovery codes section and its row in the
  summary, for a product that does not offer them. It only hides them: codes a person already has stay valid. New message
  `kit.security.degraded_recovery_no_codes`, in English and Italian, read only then.
- `WebhookSubscriptions` takes `hiddenActions`, the actions to leave out of the screen by the name of their `createWebhooks`
  handler (type `WebhookAction`, also in `/webhooks`). It is not an authorization check: the BFF and the host answer the
  requests as before. See [hide actions](docs/content/webhooks.md#hide-actions). Eight new `kit.webhooks.*` messages, in
  English and Italian, are read only with an action hidden: `unverified_hint_no_verify`, `verify_failed_no_log`,
  `verify_waiting_no_log`, `disable_text_no_enable`, `confirm_unknown_no_rotate`, `test_started_no_log`, `recover_not_active`
  and `error_limit_no_remove`.
- `SecurityPanel` says why a method stays when it is the only way to sign in (`Authentication.LastLoginMethod`, which Tasselli
  0.40 also answers to the removal of a passkey). New message `kit.error.last_login_method`, in English and Italian.
- New messages `kit.auth.method_approval` and `kit.approval.*`, in English and Italian. A product with a catalog of its own in
  another language translates them.
- Fixed: in the delivery log of `WebhookSubscriptions`, keyboard focus stays in the dialog after "Send again", whose button goes
  away; it fell to the page behind.
- New `WorkflowEditor`: an administrator draws the states, the transitions, their conditions and what happens after, sees each
  problem at its place, publishes, and starts again from an earlier version. The lists work with the keyboard alone and a
  diagram beside them shows the drawing. A draft that somebody else saved is never overwritten. New `WorkflowActions`: the
  state and the buttons of one entity. New entry `/workflows`: `workflowApi`, `readWorkflowView` and the types. New messages
  `kit.workflows.*`, in English and Italian. See [workflows](docs/content/workflows.md).
- `AuthFlow` takes `loginIdentifier="email"` for a host that finds an account by its address only: the field is labelled
  "Email" on the sign-in, email link and password reset screens, and a value without `@` is marked instead of sent. Without
  it nothing changes. New messages `kit.auth.login_email` and `kit.auth.login_not_email`, in English and Italian.
- `ConfirmDialog` takes `item`, the id of what the action is about. When it, or without it the words, changed since the dialog opened,
  Confirm runs nothing and the dialog asks again. **Migration:** keep the dialog mounted until the step-up ends. See [ConfirmDialog](docs/content/ui.md#confirmdialog).
- `WorkflowActions` takes `item`, the id of the entity: after a step-up the move is sent only for the same entity in the same state.
- Conditions passed with a reason, with a Tasselli 0.40 host that has the audit trail: `WorkflowEditor` lets the administrator allow
  it for a transition and choose who may, and `WorkflowActions` asks those people for the reason in a dialog and gives it to `onMove`
  as a third argument. `WorkflowTransitionView` has `canOverride` and `WorkflowKind` has `overrides`, both false with an older host.
  New messages `kit.workflows.override*`, `problem_audit_required` and `error_reason_too_long`, in English and Italian. See [the buttons of an entity](docs/content/workflows.md#the-buttons-of-an-entity).
- The notification feed empties as soon as `SessionEndNotice`, or any read with `renew: false`, finds another person signed in. It was at the
  next read of the feed. Update the presentation package with it.
- `AuthFlow` empties the password, the code and the new password whenever its screen changes, also when the product changes `mode`.
- New message `kit.error.session_limit`, in English and Italian, for `Authentication.SessionLimit`: the account has all the sessions the host
  allows. It was the generic text.
- `phraseMatches`, and the phrase field of a confirmation with it, leaves out every character nobody sees and every
  noncharacter, as Tasselli 0.40 does, reads every kind of space as a plain one and compares accents in one form: the
  person types what the phrase shows.

### @tasselli/sveltekit-seo

- `sitemapHandler` keeps one sitemap for an address however its path is escaped: `/%73itemap.xml` is `/sitemap.xml`.

### @tasselli/sveltekit-tools

- The text scan and the SEO checks read a very long line, robots.txt or sitemap in one pass, and `parsePage` ends a script at `</script >` too.

## 0.9.4 (2026-12-25)

Corrections for Cloudflare Workers. No API, message or markup hook changes: update the packages of the Kit together.

### @tasselli/sveltekit-bff

- Fixed, on Cloudflare Workers: a request that ended while one of its loads held the lock of its browser never gave it back,
  for example when a layout load redirects to the sign-in while the page load beside it calls the backend. The next page of
  that browser failed, at once up to 0.9.2 and after 3 minutes without an answer in 0.9.3, and so did its later calls in that
  isolate. The lock now passes on when the request ends. On Node too, a call that comes when the lock has been kept for too
  long answers its 503 after a second, not at once. Nothing changes in the app; leave the compatibility flag
  `no_handle_cross_request_promise_resolution` out, which would bring this back. See
  [parallel calls of one browser](docs/content/session.md#parallel-calls-of-one-browser).

### @tasselli/sveltekit-seo

- Fixed, on Cloudflare Workers: after a request for the sitemap that ended before its calculation did, every later one in that
  isolate answered 500 (0.9.3). The next one now computes the sitemap. Nothing changes in the app.

## 0.9.3 (2026-12-24)

Security fixes in the server package and the screens. No type, message key or markup hook changes: update the packages of the
Kit together. Most products change nothing; read this list first.

**Before you update**

- **Durable Objects, or a context store of your own:** everybody signs in once more, and what your product keeps in the
  context (drafts, a basket) starts over, also for visitors. `fileContextStore` keeps its sessions, unless your own code
  wraps it. Going back to 0.9.2 does the same once more.
  - The sessions from before the update stay open at the host until they expire (14 days by default) and count in its
    `MaximumSessions`. With a low limit people could not sign in (`Authentication.SessionLimit`): end them at the host, or
    raise the limit for that time.
  - In a store of your own without an expiry, delete the old records: their names are cookie values, which 0.9.2 opens.
- **`fileContextStore` during a rolling update:** the old container stops writing once the new one takes the lock. Stop the old
  one first.
- **A backend route of your own that reads the refresh cookie:** the cookie goes only to the refresh and logout routes, so your
  route works only as one of the two, in `paths`.
- **A page of your own that asks something before `/login/oidc/complete`:** it has 5 minutes from the return.
- **`ConfirmDialog` with a step-up handler of your own:** a handler that closes the dialog before it answers `true` no longer
  gets the action run. Close it after the answer.
- **`app.html`:** keep the five `%kit.*%` placeholders where the guide puts them: `%kit.lang%`, `%kit.timezone%` and
  `%kit.attributes%` on `<html>` or `<body>`, `%kit.head%` and `%kit.robots%` in `<head>`. One anywhere else, a second copy, or one
  inside a value such as `attributes`, is no longer filled.
- **Route patterns** with a `|` outside parentheses, such as `/^\/orders|\/invoices$/`, now admit whole paths only; a longer
  path answers 404 `Bff.RouteRejected`. Write the longer paths in the pattern.
- **Pages of your own whose address holds a secret:** set `setHeaders(linkPageHeaders)`, since the default
  `Referrer-Policy` is now `same-origin`.
- **`ADDRESS_HEADER`:** if the log shows an `[address]` warning, correct the header or `XFF_DEPTH`.
- **IPv6:** people in one /64 network share the caps of `limits.perClientIp` (30 connections by default).
- **New refusals:** 503 `Bff.ContextUnavailable` for a call that waited over 3 minutes for another one of the same browser, and,
  on Workers, a close with 1013 `Bff.ReaderTooSlow` for a realtime connection whose reader stopped.
- **Theme values** with an image of another host are dropped, and so is an `image()`, `image-set()`, `src()` or `cross-fade()`
  that takes a `var()`. Serve theme images from the site, with their address in the value.
- **Sitemap entries** that depend on a cookie or a header of the request are no longer supported.
- **`pruneAfterMs: NaN`** in `fileContextStore` meant "never" and is now refused at the start: use `Infinity`.
- **Tests:** `memoryContextStore().records` is no longer found by the cookie; a double click confirms nothing in
  `ConfirmDialog`, so send a single one; the field of a typed phrase that is not plain ASCII has U+2068 and U+2069 around the
  phrase in its label.

### @tasselli/sveltekit-bff

- Security: a context store no longer sees the value of the context cookie. Every store gets a digest of it as the name of the
  record, so a name from a store, its log or a backup opens no session. After a suspected leak of an earlier store, changing
  `CONTEXT_COOKIE` gives every browser a new id.
- Security: the page placeholders are filled only at their place in `app.html`, never in the text of a page, where a name or a
  title written by a person could hold one. A missing placeholder the app has a value for leaves one `[page]` warning.
- Security: a route of the transport must match the whole path and the whole query.
- Security: a provider sign-in can be cancelled until it ends, and lapses 5 minutes after the return.
- Security: a hook of `defineProductContext` that throws leaves no state of the previous person, and the browser's realtime
  connections end.
- Security: the refresh cookie goes only to the refresh and logout routes.
- Security: a request that stays open sees a sign-out within 5 seconds when it calls `currentAuth` again.
- Security: a sign-in over a session logs the replaced one out at the host, with one more logout call.
- Security: an error about a header or a secret names it and never quotes its value. A `BFF_SECRET` or `TRACE_SECRET` that no
  request could carry is an invalid configuration (503) that names the variable.
- Security: `X-Bff-Client-IP` is one IP address or is not sent. A port, brackets or a zone are left out; a list or a name
  leaves one `[address]` warning, and the backend counts those visitors together, as it already did. The Kit's own
  caps (`limits.perClientIp`) count an IPv6 client by its /64 network. `startNodeServer` also warns about a missing
  `ADDRESS_HEADER` when the proxy runs on the same machine.
- Security: an answer the handle sends `private, no-store` loses the headers that tell a CDN to keep it. A public error page
  is no longer kept through them.
- Security: `realtime.prepare` reads its body after its checks and up to 1 KiB, and the email confirmation forms without
  JavaScript take 64 KiB at most (413 `Bff.InputTooLarge`).
- Security: on Workers a realtime connection ends with 1013 `Bff.ReaderTooSlow` when more than 4 MiB wait for a side that does
  not read, or more than `limits.bufferedBytes` when that is larger, where the runtime reports the waiting bytes.
- Security: the honeypot matches a path of any length in one pass, and its forward keeps the trace id of the visitor's answer.
- The record of a browser without a session is deleted 4 hours after its last write, in the file store and in the Durable
  Object store; `pruneAfterMs` (31 days) is for a signed-in one. A record that holds product state, or something that
  lasts longer, is kept for it. See [how long a record is kept](docs/content/session.md#how-long-a-record-is-kept).
  `fileContextStore` gives such a file an earlier date, so do not select its files by date in a cleanup or a backup.
- Every `fabricators.tasselli` range (BFF and presentation) now ends before 0.40.0, with 0.39.x the verified line; the lower
  bounds stay. Two options of a 0.39 host need the next minor version of the Kit, so leave them off until then:
  `AddTasselliDeviceKeyApprovals`, and the access policy on every request (`EvaluateEveryRequest`).
- Fixed: with `retry: 'idempotent'`, a repeat of a lost write that was refused (a 429 after a 503) dropped the key, so the
  next try went with a new one and could run the write twice. The key now stays until the write has an answer, for as long
  as the browser keeps the request id (5 minutes) and the BFF the receipt (10). Update the presentation package too: the
  browser must keep the request id. An anonymous write that was the browser's first call answered its repeat with 409
  `Bff.BindingChanged`; it now goes again with its key.
- Plain form posts work without JavaScript: the handle sends `Referrer-Policy: same-origin` instead of `no-referrer`, with which
  a browser sends `Origin: null` and SvelteKit refuses the post. A page that sets `no-referrer` itself, and a product
  that sets another policy in `securityHeaders`, keep it.
- An unexpected error answered by `errorResponse` leaves one line in the log: the trace id, the class of the error and
  where it was thrown, never its message. The realtime failures are logged the same way.
- A call that waits over 3 minutes for another call of the same browser answers 503 `Bff.ContextUnavailable`.
- `fileContextStore` stops writing once another process took its lock.
- `lifetimeMs` and `pruneAfterMs` that are no duration throw at the start.

### @tasselli/sveltekit-ui

- Security: the notification inbox belongs to one person. The list and the count go when a read or a mark answers 401, and
  when the presentation client sees that the person signed out or changed. Give the feed and the ceremony components one
  client; where a sign-out happens outside it, create the feed and the bell inside `{#key userId}`.
- Security: `ConfirmDialog` runs the action after a step-up only for the question the person confirmed; when the title, the
  description, the typed phrase or the `resumeKey` changed, it says so and waits for a new Confirm. It forgets the typed
  phrase and the failure when it closes, and ignores the second click of a double click on Confirm.
- Security: names inside a confirmation can no longer reorder its words.
- Security: `AuthFlow` clears the tick to remember the device whenever the second step starts or ends, and empties the password
  field before it leaves for a provider.
- Security: `SecurityPanel` shows nothing of the account after it signed this browser out.
- `StepUpDialog` ignores the answer of an earlier opening.
- `WebhookSubscriptions` and `NotificationPreferences` read again when their `scope` changes. Open dialogs and confirmations of
  the webhook screen close, late answers are dropped, and a write that waits for a verification is not sent.
- The text of the sign-out of another session says that a trusted device may need only the password. A product that
  overrides `kit.security.session_revoke_text` keeps its own words.

### @tasselli/sveltekit-seo

- `sitemapHandler` keeps the sitemap for one minute per address and computes one at a time, so a page added or removed shows
  within a minute. Of a sitemap above 8 MiB it keeps only some parts and computes the others when they are asked.

### @tasselli/sveltekit-presentation

- Fixed: `operation` and `post` keep the request id of a call whose outcome was lost (a network failure, a cut-off answer, a
  5xx, 409 `Bff.ContextConflict`) when a later try is refused. A 4xx ended it before, and the next try could run the write
  twice. A success, `Bff.OutcomeUnknown` and `Bff.OneTimeResponseAlreadyDelivered` end it.
- Security: a theme value that would fetch from another host is dropped.

### Documentation

- The guides say how to set CSP and HSTS, keep the visitor's cookies out of calls to other hosts, close the Node port to
  everybody but the proxy, serve the provider reauthentication from a fixed list, and
  [which routes to limit](docs/content/session.md#limit-the-requests-of-a-client) in front of the app.

## 0.9.2 (2026-12-24)

One security fix in the server package and the screens. No API, message or markup hook changes: update the packages of
the Kit together.

- Security: the check of a path took twice as long for each character in front of one that a path may not hold, such as a
  quote, a space or an accented letter. A single short address could keep a Node server busy for hours and stop it for
  everybody. The check now reads a path once and accepts the same paths as before.
  - `@tasselli/sveltekit-bff`: the path of every backend request, in every earlier version. An app is exposed where it
    puts a value from the address in that path, as the guide's example did. Until you update, encode it with
    `encodeURIComponent`.
  - `@tasselli/sveltekit-bff` and `@tasselli/sveltekit-ui`: the `returnPath` of a provider reauthentication, since 0.4.3.
    Until you update, turn `providerReauthentication` off.
- The transport guide encodes the id that its example takes from the address.

## 0.9.1 (2026-12-23)

One security fix in the screens. No API, message or markup hook changes: update `@tasselli/sveltekit-ui` with the other
packages of the Kit.

### @tasselli/sveltekit-ui

- Security: before the page's scripts were ready, submitting a form of `AuthFlow` made the browser send it as a GET, which
  put the login and the password, an emailed code or a new password in the page's address, and so in the history and in
  server logs. The submit buttons are now disabled until the component is mounted, and every form of the package is a
  POST. It affects every earlier version on pages rendered on the server. Look for these addresses in your logs, and
  have the passwords found there changed.

## 0.9.0 (2026-12-22)

Less memory held and less repeated work on the server; that work changes no API, limit or timeout.

Support for the outbound webhook controls of Tasselli 0.38.0 (RFC 0015): a "Verify" action and the
`unverified` state for a host that turns on `VerifyEndpoints`, and the new reasons of the delivery gate
(`IWebhookDeliveryGate`), `DisableOnStatus` and `CollapsePending()`. Against Tasselli 0.37, and against a host that uses
none of the four, the same requests are sent and the screen shows no "Verify" button.

**Migration:** update the Kit, the BFF first and then the screen, before the host uses any of these four controls. An older
Kit answers 502 for the whole list of endpoints as soon as one of them is `unverified` or was disabled with a new reason
(`host`, `rejected`), and for the delivery log as soon as one delivery ended with a new one (`refused`, `unconfirmed`,
`collapsed`). Mount `.../[id]/verify/+server.ts` with `webhooks.verify` before the host turns on `VerifyEndpoints`.

### Breaking changes

- `@tasselli/sveltekit-bff`: the exported `Webhooks` interface has the new required member `verify`. **Migration:** add it
  to a typed mock or wrapper.
- `@tasselli/sveltekit-bff` and `@tasselli/sveltekit-ui`: `WebhookSubscriptionState` gains `unverified` and `unknown`,
  `WebhookDisableReason` gains `host`, `rejected` and `unknown`, `WebhookDeliveryEndReason` gains `refused`, `unconfirmed`,
  `collapsed` and `unknown`. **Migration:** handle them where code switches over these types or maps every member.

### @tasselli/sveltekit-bff

- A finished backend call is released as soon as it ends: its answer, body and headers, the session cookies included, no
  longer stay in memory until the call's `timeoutMs` (30 seconds by default). The limit still covers the whole body. An
  answer refused before its body was read, such as a redirect the route does not allow, has its body cancelled at once.
- An open realtime relay, notification stream or presence stream no longer keeps the request that opened it alive, nor its
  cookies, its `locals` and the handshake headers. Connections end when and for the reasons they did, with one exception:
  on Node a stream now learns that the browser left from its cancelled response body, as SvelteKit's adapter does it. A
  host that only aborts `request.signal` keeps the stream until its lifetime, the hub's idle limit or an eviction ends it.
- A write of the sealed context serialises it once, and a request computes the CSRF token of a browser id once, for all
  the parallel loads of its page.
- The page placeholders are filled in one pass instead of five copies of the page, with the same output.
- New `verify` handler on `createWebhooks` (POST `{}`, 202 `{ deliveryId }`), and `webhookRoutes()` accepts
  `POST .../subscriptions/{id}/verify`. `createWebhooks` does not require it at creation, since the host maps it only with
  the option on: a BFF built without it answers 404 `Bff.RouteRejected` for `verify`. `WebhookSubscription` gains the
  optional `verifiedAt` (a time or `null`, absent when the host does not verify). A state or reason that is a
  short camelCase word and not known to this version is answered as `unknown` instead of 502, so a newer host never breaks
  the list; any other value is still refused. `Webhooks.NotVerified` passes through, and
  `Webhooks.TestPending` and `Webhooks.Conflict` also cover a challenge that is pending or less than a minute old,
  and an address that is already verified.
- Every `fabricators.tasselli` range (BFF and presentation) now ends before 0.39.0, with 0.38.x the verified line; the
  lower bounds stay. CI runs the contract test against 0.38.0 too, with the delivery controls on in a run of its own.

### @tasselli/sveltekit-presentation

- With a `timeZones` allowlist the zone cookie is looked up in it and builds no `Intl.DateTimeFormat`. `isTimeZoneId`,
  `formatInstant`, `formatTime`, `formatDay` and `formatWallClock` reuse their formatters, at most 32 at a time.

### @tasselli/sveltekit-ui

- `WebhookSubscriptions` shows "Not verified" with a hint for an unverified endpoint and a "Verify" button when
  `verifiedAt` is `null`. The button is disabled while the challenge is pending, the screen reads the challenge's delivery
  every 2 seconds for about a minute, and says when the endpoint was verified (focus moves to its "Disable" or "Enable"
  button when the "Verify" button had it), why it was not, or that the log has the result. An unverified endpoint has no
  "Send a test" and is not recovered; the challenge is never offered for sending again. An endpoint left unverified on a
  host that turned the option off has "Enable" instead of "Disable", since it needs no proof any more. The log and the status column say
  the new end and disable reasons, and a state or reason the screen does not know. With `verifiedAt` in the answers the edit
  dialog says that a new address has to be verified. `WebhookSubscription` gains `verifiedAt`.
- Fixed in `WebhookSubscriptions`: an "Enable" or "Disable" refused with `Webhooks.Conflict` shows its message, which the
  read of the list used to remove, and focus stays on the page when the button or its dialog is gone. A disable or a delete
  that succeeded clears an earlier error. A delivery that ended with no attempt says so instead of "Not sent yet".
- New catalog keys, in English and Italian: `kit.webhooks.state_unverified`, `state_unknown`, `reason_host`,
  `reason_rejected`, `reason_unknown`, `unverified_hint`, `verify`, `verify_label`, `verify_pending`, `verify_started`,
  `verify_done`, `verify_failed_unconfirmed`, `verify_failed_attempted`, `verify_failed_other`, `verify_waiting_long`,
  `enabled_unverified`, `end_refused`, `end_unconfirmed`, `end_collapsed`, `end_unknown`, `recover_unverified`,
  `url_change_unverified` and `error_not_verified`. The texts of `end_attempted`, `error_conflict` and
  `error_test_pending` now name the verification, and the last one the limit of one message a minute.

## 0.8.0 (2026-12-21)

The Kit for Tasselli .NET 0.37.0's outbound webhooks (RFC 0013): a tenant's endpoints, their signing secrets and their
delivery log through the BFF, and a screen to manage them. A product that does not import the new modules sees the same
requests as before.

The Kit for Tasselli .NET 0.37.0's search and usage memory (RFC 0007): the command palette's search through the BFF, the
person's frequent and recent items, a client that debounces and cancels, a recorder that batches uses, the palette and
the keyboard shortcuts that open it. A host without the routes answers 404 and the helpers stop; a product that imports
none of the new modules sees no change.

### @tasselli/sveltekit-bff

- New `/webhooks` (Workers-safe): `createWebhooks(bff, { upstream, scope })` gives one route handler per route of
  `MapTasselliWebhooks` (`types`, `list`, `get`, `create`, `update`, `enable`, `disable`, `remove`, `rotate`,
  `expireSecret`, `test`, `recover`, `recoverAcrossUrlChange`, `deliveries`, `delivery`, `redeliver`), and
  `webhookRoutes(upstream)` the upstream routes to pass in `createBff({ routes })`. `scope` is required, with no default;
  a scope the browser names is used only when it admits it. Ids, bodies and queries are checked before any backend call,
  answers are rebuilt from checked fields with `Cache-Control: private, no-store`, and `Webhooks.*` codes pass through. A
  signing secret reaches the browser once, in the answer of `create` or `rotate`; the BFF keeps no copy of it and logs
  nothing of a body.
- `fabricators.tasselli` adds `webhooks`, `>=0.37.0 <0.38.0`. Every range that ended before 0.37.0 (BFF, presentation),
  account change included, now ends before 0.38.0, with 0.37.x the verified line; the lower bounds stay. CI runs the
  contract test against 0.37.0 too.
- `stepUp: true` serves a host that puts a step-up (`RequireTasselliAssurance`) on the `Changes` group: `create`,
  `update`, `rotate` and `recoverAcrossUrlChange` go through `elevation.stepUpWrite`, a held proof goes once in the
  step-up header, and the host's refusal answers 409 `Bff.StepUpRequired`. Every other route stays a plain write and
  leaves a held proof unspent. `createWebhooks` throws `TypeError` for `stepUp` with a step-up strategy without a header.
- `confirm: true` serves a host that declares action confirmation (RFC 0001) on `Create`, `Update`, `RotateSecret` and
  `RecoverAcrossUrlChange`: the four writes run as the ceremony table's `confirm` writes do, verified by the table's
  `actionConfirmation()` entry, and the same request is sent once more with the ticket. The method, path, query (the
  scope) and body as sent are bound to the request id, and the body goes upstream byte for byte. The receipt keeps only
  the outcome: a repeat answers 409 `Bff.OneTimeResponseAlreadyDelivered` or `Bff.OutcomeUnknown`, a secret is never kept
  or sent twice, and a ticket is never sent twice. The confirmation filter's empty 404 reads as `Webhooks.NotFound`.
  `createWebhooks` throws `TypeError` for `confirm` with `stepUp`, without `actionConfirmation()` in the table, and when
  the first matching routes are not `confirmable`; `webhookRoutes` now marks the four as `confirmable`, which sends
  nothing more without `confirm`.
- New `/search`: `createSearch(bff, options)` with the handlers `search`, `events`, `frequent`, `recent`, `forget` and
  `settings`, and `searchRoutes()` and `usageRoutes()` for `createBff({ routes })`. Input is checked before any backend
  call, results are rebuilt from checked fields (a link that is not a relative path drops its result), `Search.*`,
  `Usage.*` and `Impersonation.ActorRefused` pass through. `fabricators.tasselli` adds `search` and `usage`, `>=0.37.0 <0.38.0`.
- A route matcher takes `abortWithRequest`: the upstream fetch aborts with the browser's request, and the observation says
  `aborted`, not `timeout`. `searchRoutes` sets it, with a `timeoutMs` of 3000; the events route has 5000.
- `requestEvent` of `/testing` takes `signal`.
- A webhook subscription in a backend answer whose `description` holds a control or format character (Unicode Cc or
  Cf) answers 502 `Bff.InvalidBackendResponse`, as the BFF already refused it on input. A description written through
  another client of the host can no longer carry a bidi control to the screen.
- Search results and usage items whose `title` or `subtitle` holds a bidi format character the host refuses are now
  dropped: the marks (ALM U+061C, LRM U+200E, RLM U+200F) join the embeddings, overrides and isolates (U+202A to
  U+202E, U+2066 to U+2069) already refused, as `SearchKeys.IsText` does on the host. Other format characters, such as a
  ZWNJ, an emoji ZWJ sequence or a soft hyphen, are kept.

### @tasselli/sveltekit-presentation

- New `/search-client`: `createSearchClient` (debounce 120 ms, abort of the stale request, checked results, the usage lists,
  forget and the setting) and `createUsageRecorder` (batches of at most 16 events, a queue of 64, a flush every 10 seconds
  and when hidden, one retry after 2 to 10 seconds, a `keepalive` send on `pagehide`). The recorder holds a person's uses
  for that person only: a change of `client.owner()`, or a `Bff.StaleResponse`, drops what it holds before anything is sent.
- `client.operation` takes `ephemeral: true` for a POST whose route reads no request id: a new request id each time, none
  kept. Searches and usage batches use it, so they never push a held write's request id out of the client.

### @tasselli/sveltekit-ui

- New `WebhookSubscriptions.svelte` and `/webhooks`: the list of endpoints, add and edit, enable, disable and delete, a
  test message, a new signing secret and the end of one, the delivery log with its attempts and a redelivery, and the
  recovery of missed events, on `DataTable`, `Dialog`, `CopyValue` and `ConfirmDialog`. A secret is shown once, in a
  dialog that forgets it when it closes.
- A 409 `Bff.StepUpRequired` on an add, an edit or a recovery across an address change goes to the provider's step-up
  handler (a mounted `StepUpDialog`), and the same write is sent once more after the person verified, as the
  `ConfirmDialog` of a new secret already did.
- `confirm` on `WebhookSubscriptions` opens a confirmable `ConfirmDialog` for an add, an edit, a new secret and a
  recovery across an address change: the host's challenge, its verification and the same write sent again. An outcome
  the screen cannot tell shows no secret and reads the list again (new key `kit.webhooks.confirm_unknown`).
  `WebhookClient.operation` takes `confirmable`.
- 152 new `kit.webhooks.*` catalog keys, with their Italian translation, and the `Webhooks.*` codes in the provider's error
  messages (`kit.webhooks.error_*`).
- New `CommandPalette` (combobox and listbox in `Dialog`) and `/shortcuts` (`createShortcuts`, Ctrl+K or Cmd+K, sequences,
  character shortcuts off by default; a binding with an unmodified step never fires from a text field, and a Ctrl+Alt
  binding never takes an AltGr character). `Dialog` takes `oncancel(event)`. The active option carries a ring in
  `--kit-color-focus`; a failed search is announced; a repeated item key shows once.
- New properties `--kit-palette-width`, `--kit-palette-max-height` and `--kit-color-option-active`; new keys
  `kit.palette.*`, in English and Italian.
- The isolate around a name or phrase from outside the page (`SecurityPanel`, `ConfirmDialog`, `WebhookSubscriptions`,
  `NotificationInbox`) removes the name's own bidi embeddings, overrides and isolates (U+202A to U+202E, U+2066 to
  U+2069) first, so an early POP DIRECTIONAL ISOLATE cannot close it and let an override reorder the rest of a dialog
  title or an accessible name. The text shown and the accessible name no longer carry those characters.
  `phraseMatches` removes the same characters from the phrase and from what was typed before comparing, so Confirm
  works for the phrase as `ConfirmDialog` shows it. The phrase goes to the host as typed. A host before 0.37.0 compares
  the phrase with those characters, so a phrase that holds them is refused there, as it could not be typed before; the
  `actionConfirmation` range keeps 0.34.0.
- `CommandPalette` renders each option's title and subtitle in its own `<bdi>`, inside the existing
  `kit-palette__title` and `kit-palette__subtitle` spans.

### Tests and documentation

- The contract host registers outbound webhooks from Tasselli 0.37 (`TasselliWebhooks`), and `npm run test:contract` runs
  `contract/webhooks.contract.test.ts` against it, also against the routes mapped again under `/webhooks-stepped` with a
  step-up on `Changes`, and, with action confirmation, under `/webhooks-confirmed` with RFC 0001 confirmation on each
  change route. [Let tenants manage their outbound webhooks](docs/content/webhooks.md).
- [Search and usage memory](docs/content/search.md), [the command palette](docs/content/search-ui.md) and the
  `request.signal` note in [runtimes](docs/content/runtimes.md#request-signal).

## 0.7.0 (2026-12-19)

The Kit for Tasselli .NET 0.36.0's fresh factor for account changes (RFC 0010): with `AccountChange.Mode = FreshFactor`
the security panel and the step-up dialog begin a step-up for each password or factor change, and a product's own
password form can do the same. A host in `Session` mode, the default, or before 0.36, sees the same requests as before.

### @tasselli/sveltekit-bff

- The authentication state keeps `accountChange: { mode, removalLevel, maximumAgeSeconds }`, which a Tasselli 0.36 host
  writes only in `FreshFactor` mode; a null or malformed member (another mode or removal level, an age outside 1 to 600
  seconds) is a malformed state (502).
- `/step-up/totp`, `/step-up/passkey`, `/reauthentication/password` and `/reauthentication/external/complete` take an
  optional `purpose`, `accountChange` only, sent to the host as it is. The proof that comes of it is held with that
  purpose, and the state's `stepUpProof` says `purpose: 'accountChange'`.
- A new entry member, `accountChange: true`, on `/password/change`, both enrollment begins, `/factors/remove` and
  `/factors/recovery-codes`. Only such an entry sends an account change proof, once, in the step-up header; any other
  write leaves it held, unsent and unspent, and it never opens an elevation window. `/password/change` sends no other
  proof. `StepUpWriteOptions.accountChange` does the same for a product's `stepUpWrite`.
- A 401 `Authentication.AccountChangeProofRequired` from an account change write answers 409 `Bff.StepUpRequired` with
  `params.purpose: 'accountChange'`, `params.level` and `params.methods` (`totp` and `passkey` joined by commas; empty
  when the host names neither). A held account change proof the host refuses with 400 `Authentication.InvalidProof`
  answers the same 409 with `params.purpose`. The transport keeps those two members of the error, and `params.availableAt` of a 409
  `Authentication.RecentFactorCooldown`, which passes as it is.
- `fabricators.tasselli` adds `accountChange`, `>=0.36.0 <0.37.0`. Every other range (BFF, presentation), presence
  included, now ends before 0.37.0, with 0.36.x the verified line; the lower bounds stay. CI runs the contract test
  against 0.36.0 too.

### @tasselli/sveltekit-presentation

- `AuthIdentity` has `accountChange?` (Tasselli 0.36, RFC 0010).

### @tasselli/sveltekit-ui

- `StepUpRequest` has `purpose?: 'accountChange'` and `accountChange?: { level?, methods? }`. `StepUpDialog` reads them
  from the request or from a refusal's `params`, begins its step-up with the purpose, offers the methods that reach the
  level (the password and the providers only at `primary`, the passkey alone at `phishingResistant`) and says
  `kit.stepup.account_change_description`. With no method left for the change it says why:
  `kit.stepup.account_change_elsewhere` with the state's device key hint, `kit.stepup.account_change_passkey` for a
  passkey in a browser without WebAuthn, `kit.stepup.account_change_unavailable` otherwise.
  A held account change proof serves only an account change request, and a plain proof never does.
- `SecurityPanel` asks the step-up before an enrollment begins, a removal (a passkey at `phishingResistant` under
  `matchRemoved`) and new recovery codes, when the state carries `accountChange` and the person has a factor. Closing
  the dialog sends nothing. With `primaryProof` the first-factor proof is begun with the purpose in that mode.
- `/stepup` exports `accountChangeRequest(state, level?)`, `accountChangeOf(error)`, the `StepUpPurpose` and
  `AccountChangeNeed` types; `beginTotp`, `verifyWithPassword`, `verifyWithPasskey`, `beginProviderVerification` and
  `completeProviderVerification` take the purpose, and the provider return marker keeps it.
- `kit.error.recent_factor_cooldown_at` names the time of `params.availableAt`; new keys `kit.error.account_change_proof`,
  `kit.error.recent_factor_cooldown`, `kit.stepup.account_change_description`, `kit.stepup.account_change_elsewhere`,
  `kit.stepup.account_change_passkey` and `kit.stepup.account_change_unavailable`, in English and Italian.
- A product's own step-up handler must honor the request's `purpose` and `accountChange`; the panel asks no handler
  while the BFF holds an unused account change proof.

### Documentation

- [Fresh factor for account changes](docs/content/ceremonies.md#fresh-factor-for-account-changes) on the ceremonies
  page and on the [ceremonies UI](docs/content/ceremonies-ui.md#fresh-factor-for-account-changes) page, with a
  product's own password form.

## 0.6.0 (2026-12-15)

The Kit for Tasselli .NET 0.35.0's document presence (RFC 0003): which people have a record open, and whether they have
unsaved changes; and an observer for every backend call. Presence and the observer change nothing for a product that
uses neither. The Kit also reads the hint of Tasselli .NET 0.35.0's device key factor for native apps (RFC 0006): a
person whose one factor is a device key in an app is sent to that app instead of being offered an enrollment the host
refuses.

### @tasselli/sveltekit-presentation

- `/presence-client` exports `trackPresence(client, { type, id, editing, onChange })`. It beats at the interval the host
  answers while the page is visible and, while hidden, only when `editing()` is true; beats when `editing()` changes and
  when the page is shown again, 6 seconds after its last answered beat (the host drops a write inside its 5 second window); leaves with `keepalive` on `pagehide` and when
  stopped; reads after each event of the BFF's stream (`stream: true`) at most once a second; stops on 400, 401, 403 and
  404 and backs off with jitter on 409, 429, 503 and a network failure. Its client id is minted in memory for each call.
  It renders nothing. See [presence](docs/content/presence.md).
- The client from `/client` has `keepalive(path, body)`: a synchronous POST with the CSRF token it holds and `fetch`'s
  `keepalive` flag, for a page that is going away. It is for idempotent writes that may be lost, sends nothing and answers false before the client holds a token or for a path that is not a plain path under `apiBase`. The stream of the helper closes on `pagehide`.
- `AuthIdentity.mfa` has `factorElsewhere?: true` (Tasselli 0.35, RFC 0006).

### @tasselli/sveltekit-bff

- The transport and `createBff` take `observe`, called once per backend call with its route name, method, status,
  outcome (`ok`, `error`, `timeout`, `aborted`, `not_dispatched`), duration, a known error code and the trace and
  span ids it sent, and nothing else: no URL, query, body, header, cookie, token, person or tenant. The Kit's session
  calls carry `operation` (`bind`, `sign_in`, `refresh`, `step_up`, `sign_out`). The product bridges it to
  OpenTelemetry itself; a throw or a rejection of the callback is ignored. See
  [observe backend calls](docs/content/observability.md).
- `RouteMatcher` takes `name`, the route's label in those reports; with `observe` set, an invalid name throws `TypeError`
  at creation.
- `/presence` exports `presenceRoutes(upstream = '/presence')` for `createBff` and `createPresence(bff, options)`, with the
  handlers `beat`, `leave`, `read` and `stream` for Tasselli 0.35's `MapTasselliPresence` and `MapTasselliPresenceHub`.
  Each handler checks the type, id, client id and state before any backend call (400 `Bff.InvalidInput`), sends the
  sealed session and answers a snapshot rebuilt from checked fields; `Presence.*` codes and the host's 429 pass through.
  There is no scope callback: the host resolves the scope. The stream (`stream: { enabled: true }`, off by default) sends
  `event: presence` with `data: {}` for each change, and ends with `event: denied` when the hub refuses the watch or its
  periodic check drops it.
- The notification stream's code moved to a module shared with the presence stream, which also shares its caps and eviction on one BFF, and the hub protocol client takes the
  method, arguments, pushed target and denied code of the hub it speaks to, and a pushed `denied` invocation that ends the
  watch. The notification stream behaves as before.
- `fabricators.tasselli` adds `presence`, `>=0.35.0 <0.36.0`. Every other range (BFF, presentation) now ends before
  0.36.0, with 0.35.x the verified line; the lower bounds stay. CI runs the contract test against 0.35.0 too.
- The authentication state keeps `mfa.factorElsewhere: true` of Tasselli 0.35 (RFC 0006), written by the host only in a
  SetupRequired session whose one factor is a device key of another client; a `false` one, or one in a state without
  `mfa.setupRequired`, is dropped and a non-boolean one is malformed (502). A 403 `Authentication.MfaSetupRequired` with `factorElsewhere: true`, on the envelope's error
  or in the session login's flat body, answers the browser with `params.reason: 'factorElsewhere'`.
- A second-factor login answer and an action confirmation challenge leave out a method the Kit does not speak, such as
  `deviceKey`, instead of answering 502; a list with nothing the Kit speaks is still malformed. A challenge may list up
  to 8 methods.

### @tasselli/sveltekit-ui

- `SecurityPanel` shows `kit.security.factor_elsewhere` and offers no authenticator or passkey when the state has
  `mfa.factorElsewhere` with `mfa.setupRequired`, and the error text of an `MfaSetupRequired` with `params.reason: 'factorElsewhere'` is
  `kit.error.mfa_factor_elsewhere`. Both keys are new, in English and Italian.
- `AuthFlow` shows `kit.error.mfa_factor_elsewhere` for a provider login the host refused that way: the state carries
  `flowErrorReason: 'factorElsewhere'` beside `flowError` (a new member of `AuthState` and `CeremonyState`), cleared
  with it.

### @tasselli/sveltekit-tools

- `lighthouse` is no longer an optional peer. `/seo-checks/playwright` still imports it only when an audit runs; install
  `lighthouse@12.8.2` yourself, as the SEO checks guide says. Its browser download chain pulls `extract-zip`, which has
  open advisories and no fix.

### Documentation

- The trace page no longer says the transport sends the trace headers in a later release: it sends them.
- A new page wires a Node BFF into the OpenTelemetry Collector, Prometheus, Tempo, Loki and Grafana setup of Tasselli
  .NET 0.35, and says how Workers export.

## 0.5.0 (2026-12-14)

The Kit for Tasselli .NET 0.34.0: the friction half of conditional access (network zones, blocks and country lists
that add a second factor, a step-up or a refusal), the 0.34 rename and last use of a sign-in method, and action
confirmation (RFC 0001): a product write the host guards is confirmed by the person before it takes effect.

### Breaking changes

- All packages: Tasselli before 0.32.0 is no longer supported. Every `fabricators.tasselli` range now starts at 0.32.0
  or later (the realtime and notifications ranges keep 0.32.0, the provider reauthentication range 0.33.0) and ends
  before 0.35.0, with 0.34.x the verified line. **Migration:** upgrade the backend to Tasselli 0.32.0 or later before
  the Kit; a product on Tasselli 0.29 to 0.31 stays on Kit 0.4.x, which keeps 0.29.1 and later.
- `@tasselli/sveltekit-ui`: `kit.stepup.different_method` is gone from the catalog, since `StepUpDialog` no longer has a
  separate code screen to leave. **Migration:** remove the key from the product's `kit` catalog or `messages` table.
- `@tasselli/sveltekit-bff`: `extraHeaders` cannot set `X-Original-For`: a Tasselli 0.34 access policy reads it as a
  forwarded address and refuses every request that carries one, so a hook that names it now fails with a `TypeError` at
  startup. **Migration:** remove the header from the hook.

### @tasselli/sveltekit-ui

- `AuthFlow` shows a checkbox on a second-factor screen the host offers to remember (Tasselli 0.34, `RememberedFactor`):
  "Trust this browser" or "Remember this device on this network", with "for N days" when the product passes `rememberDays`
  (the host's answer names the scope, not the lifetime). A ticked box sends `rememberFactor` with the TOTP or passkey step.
- `SecurityPanel` shows a remembered devices section from the state's `access.rememberedFactor`, with "Forget this device"
  and "Forget all devices" (a step-up), in English and Italian. `CeremonyIdentity` and `AuthIdentity` have the members.
- `SecurityPanel` takes `renameFactors` and shows when a method was last used, with Tasselli 0.34. A product that turns
  it on serves `/factors/rename` too.
- `SecurityPanel` isolates a method's name in its sentences, so bidirectional characters in it cannot reorder the text.
  The confirmation dialog isolates the host's resource name and phrase the same way, leaves out a blank name, and
  describes itself by the target and the fresh-challenge notice. `AuthFlow` puts the remember checkbox before the submit button.
- A failure with `Authentication.AccessDenied`, `Authentication.AccessPolicyUnavailable` (a 503 worth trying again),
  `Authentication.MfaSetupRequired` or `Authentication.MfaLoginRequired` (sign in again with a second factor) has Kit
  words in `kit.error.*`, in English and Italian, with Tasselli 0.34.
- `SecurityPanel` shows "Recognized network: <name>" or "Outside your organization's networks" from the state's
  `access` member, and nothing when it is absent, with Tasselli 0.34. `accessReasonMessage` of `/ceremony` words the
  reason a tenant's entry is refused (`kit.access.reason_*`, English and Italian). `CeremonyIdentity` has the member.
- `ConfirmDialog` takes `confirmable`, with Tasselli 0.34's action confirmation: opening the dialog runs `action`
  (called with `{ confirmable: true }`, which it passes to `client.operation`), the host's challenge decides what the
  dialog shows (the resource, the phrase to type) and Confirm verifies it, then runs `action` again. Without the host's
  capability (`identity.features.actionConfirmation`) the dialog keeps the classic flow, and `typed` applies there only.
  `resume`, `resumeKey` and `verify` carry a provider verification across the page leaving; see
  [the dialog](docs/content/ui.md#confirm-through-the-host). `Bff.ActionAlreadyCompleted` closes it as a success with
  no value.
- `ConfirmDialog` takes `client`, used before the provider's for the confirmable flow, as the ceremony components take
  it. With `confirmable` and no client at all the dialog shows a failure, calls `onError` with a `TypeError` and runs
  nothing, where it used to fall back to the classic flow without a word.
- A `StepUpRequest` can name the `methods` it accepts (`primary`, `totp`, `passkey`), and `StepUpDialog` offers only
  those, opening even when the BFF holds a proof. `takeProviderReturn` and `hasProviderReturn` take an `accepts` filter,
  so an asker takes back only its own return marker.
- `StepUpDialog` shows the authenticator code field together with its instruction: the challenge begins as soon as the
  authenticator is the method on screen, and the first Verify sends the code, where it used to take a Verify to begin and
  a second one to send. A failed begin is shown and the next Verify begins again, as it does after an expired challenge.
- `kit.confirm.action_*`, `kit.error.action_unavailable`, `kit.error.confirmation_loop` and
  `kit.error.phrase_mismatch*` have English and Italian words; a phrase mismatch shows the attempts left.
- The UI context's `errorMessage` (what `Notice` and every component that reads `ui.errorMessage` show) answers the
  Kit's words for the codes `ceremonyErrorMessage` knows, the access refusals included, before the step-up and generic
  texts: both read one table, which `kitErrorMessage` of `/context` exposes. `Bff.SessionExpired` and
  `Bff.SignInRequired` have words (`kit.error.session_expired`, `kit.error.sign_in_required`) in English and Italian.
- `AuthFlow` says why the last session ended when its first state reports a refused refresh: "A second factor is required
  here" when the access policy asked for one (`sessionErrorCode`), else "Your session ended", until the person acts.
  `sessionEndMessage` of `/ceremony` answers the text, and `ceremonyErrorMessage` words a `Bff.SessionExpired` with that
  `params.reason` the same way.

### @tasselli/sveltekit-bff

- The remembered factor (Tasselli 0.34, `RememberedFactor`): the secret a login answer issues moves into a sealed
  `HttpOnly`, `Secure`, `SameSite=Strict` cookie of the Kit, `<contextCookie>-rf`, that outlives the session and never
  reaches the page. The primary logins and the state present it as `X-Tasselli-Remembered-Factor`; the TOTP and passkey
  steps take `rememberFactor`; the state carries `rememberFactorOffered` and `rememberFactorScope` while a second factor is
  pending, and `access.rememberedFactor` and `access.relaxations` when the host has the option. A refusal that asked for a
  second factor makes the next logins send `useRememberedFactor: false`. New ceremonies `/remembered-factors/forget` and
  `/remembered-factors/forget-all`. `tasselliHeaders` has `rememberedFactor`, `UpstreamOptions` `rememberedFactor`, and
  `testing` has `tasselliRememberedFactorCookie` and `rememberFactorScope` on `tasselliLoginSecondFactor`.
- `/factors/rename` renames a sign-in method, with Tasselli 0.34.
- Signing out the other devices presents this device's remembered factor, so the host keeps its grant and revokes the
  others; signing out everywhere drops the Kit's remembered factor cookie, since the host revoked every grant.
- A second-factor step (TOTP, recovery code or passkey) refused with 403 `Authentication.AccessDenied` ends the pending login, as
  `Authentication.AccountBlocked` does: Tasselli 0.34 spent the continuation, so the next attempt starts at the primary step.
  A 503 `Authentication.AccessPolicyUnavailable` spent nothing and keeps the pending second factor.
- `fabricators.tasselli` adds `access`, `actionConfirmation`, `rememberedFactor` and `factorRename`, each
  `>=0.34.0 <0.35.0`.
- `startNodeServer` logs one warning when the first request from a peer that is not the machine itself arrives while
  `ADDRESS_HEADER` is unset: behind a reverse proxy every client then has the proxy's address, which the access
  policy, the rate limits and the honeypot read.
- The authentication state carries `access: { zone, reason }` with Tasselli 0.34's `AddTasselliAccess`: the host zone
  the request address is inside, or `null`, and the reason a tenant's entry is refused. It is validated like the other
  members, a malformed one answers 502 `Bff.InvalidBackendResponse`, and it is absent without the policy.
  `@tasselli/sveltekit-presentation`'s `AuthIdentity` has the member too.
- A login that Tasselli's access policy refuses after the proof was spent (403 `Authentication.AccessDenied`, 403
  `Authentication.MfaSetupRequired`, 401 `Authentication.MfaLoginRequired`) drops the held proof instead of repeating it
  for 60 seconds: the person signs in again.
- A step-up proof that the access policy did not read (403 `Authentication.AccessDenied` or 503
  `Authentication.AccessPolicyUnavailable` at the elevation or the write) stays held and unspent for the next attempt,
  and the answer reaches the caller as it is instead of settling through a state read.
- `confirm: true` on a signed-in `write` entry of the ceremony table marks a product write that Tasselli 0.34's action
  confirmation guards, and `actionConfirmation()` adds the verification at `/action-confirmations/verify` (a table with
  a `confirm` entry needs it). The BFF holds the host's challenge under the browser's binding, answers 403
  `Bff.ActionConfirmationRequired` with it (never the challenge's id), keeps the ticket the verification earns out of
  every answer and receipt, and sends it once with the operation key of the first send when the browser repeats the
  write under the same request id. It never sends a write again by itself. A digest, method or binding that differs
  refuses the repeat; a third fresh challenge in a row is 409 `Bff.ConfirmationLoop`; `Authentication.ActionAlreadyCompleted`
  is 409 `Bff.ActionAlreadyCompleted`. Each `confirm` entry also serves `<operation>/resume`. See
  [the ceremonies](docs/content/ceremonies.md#confirm-a-product-write).
- A confirmable first call (`X-App-Action-Expected: 1`, `clientHeaders.actionExpected`) is refused with 409
  `Bff.ActionConfirmationUnavailable` and nothing sent unless the checked state says the host can challenge: the state
  has `identity.features: { actionConfirmation }`, validated like the other members.
- Route matchers take `confirmable`, which lets the operation key travel without `idempotent`; the BFF sends
  `X-Tasselli-Action-Expected` and the ticket only to such a route, and `extraHeaders` cannot set them. `AppError` and
  `errorResponse` carry a `challenge` member for the one error that has it.
- A held step-up proof stays unspent when the verification refuses a phrase (`ActionPhraseMismatch`), a cooldown, a
  challenge that is gone or a bad input, which Tasselli answers before it reads the proof.
- `StepUpWriteOptions` takes `unspentOn` and `onError`; the context has `actionChallenges`, dropped with the person.
- `StepUpWriteOptions` takes `query`, the write's query string as `UpstreamOptions.query` has it: sent on the write
  and its repeat after a lapsed session, never on the elevation exchange, so a write a tenant's access rules judge can
  name the tenant. A malformed one answers 404 `Bff.RouteRejected` before the held proof is touched.
- The state route takes `?tenantId=` and sends it to the host's state read, so `access.reason` names the access policy's
  refusal of that tenant's entry: one member of 1 to 128 characters, not blank, with no control character or lone
  surrogate, percent-encoded again; a repeated or malformed one answers 400 `Bff.InvalidInput` and reaches no backend,
  and no other member of the query is sent. `session.readState` takes `{ tenantId }` (`StateReadOptions`), and a
  tenant's read shares its answer only with reads of the same tenant.
- A refresh that Tasselli's access policy refuses with 401 `Authentication.MfaLoginRequired` (a rule asks for a second
  factor the session lacks) says so instead of reading as a plain expiry: the state read that met it answers
  `sessionErrorCode: 'Authentication.MfaLoginRequired'` beside `sessionError: 'expired-or-revoked'`, the 401
  `Bff.SessionExpired` carries `params: { reason }`, and `onUnauthorized` gets a third argument, `{ code }` (`SessionEnd`).
  Every other refusal keeps the plain expiry.
- With the Paraglide middleware, `event.request.signal` in a route aborts again when the client disconnects: the copy
  of the request the middleware passes on followed the original signal through a weak reference only, and after a
  garbage collection it stopped aborting. The route now gets the original request's signal on that copy.
- A 401 `Authentication.MfaLoginRequired` leaves the remembered factor out of the next primary login for 5 minutes
  instead of 30, and only when it answers a request other than the refresh and the session login (a tenant's entry that
  does not accept the remembered factor): a refused refresh no longer asks the next login for a second factor.

### @tasselli/sveltekit-presentation

- `operation(path, body, { confirmable: true })` asks the BFF for the first send of a confirmable write
  (`headers.actionExpected`), and a 403 `Bff.ActionConfirmationRequired` keeps the request id, so the same call sent
  again after the verification is the resume. The `AppRequestError` it throws has the validated `challenge`.
  `AuthIdentity` has `features`. The request id of a challenged write lives until the challenge's `expiresAt` when that is
  later than `requestIdLifetimeMs`, so a verification that takes longer still resumes the held write.
- `state({ tenantId })` reads `<apiBase>/state?tenantId=` for `access.reason` (`StateOptions`); an id the host would
  not accept rejects with a `TypeError` before anything is sent.
- `AuthState`'s `anonymous` member has `sessionErrorCode`.

### Repository

- The contract test runs against Tasselli 0.32.0, 0.33.0 and 0.34.0 in CI (the 0.30.0 and 0.29.1 jobs left with the
  support for them), and its host registers conditional access (a zone over the test address, the address from the
  BFF) and action confirmation from 0.34, and the 0.34 run covers the action confirmation round trip against the
  host's confirmable project routes: the challenge, the verification, the ticket sent once, a changed state, an expired
  ticket with a stale authentication, the guard and a resume from the held body. `CONTRACT_ACCESS=off` runs a 0.34
  host without those features and the remembered factor, and CI does so too.

### Documentation

- The examples import a product's own modules as `#lib/...` with the file's extension, through the `imports` of its
  `package.json`, since SvelteKit 3 removed `$lib`, and the link token capture uses `resolve` of `$app/paths`, which no
  longer exports `base`.
- The sign-in screens page shows how a root load reads the state for `initialState` (SvelteKit's `fetch` of
  `<apiBase>/state`); the second-factor passkey completion lists `rememberFactor`; the known limits no longer deny the
  step-up by provider and the session list; the session, ceremonies and screens pages name the Tasselli range the Kit
  speaks instead of 0.29.0; the `/confirm` subpath lists every export; and a confirmable dialog stops at the third fresh
  challenge in a row, not the second.

## 0.4.5 (2026-12-11)

### @tasselli/sveltekit-ui

- `AuthFlow` takes `passkeyAutofill`, off by default: the browser offers the person's passkeys in the autofill of the
  login field. Each sign-in page that loads then begins a passkey login on the backend.
- `getPasskey` takes `conditional` for a product's own sign-in screen, and `supportsPasskeyAutofill()` says whether the
  browser can do it.

## 0.4.4 (2026-12-11)

### @tasselli/sveltekit-bff

- A route matcher takes `timeoutMs`, which replaces the transport's for that route: a slow call such as an import gets
  its own limit, up to 10 minutes, and every other route keeps 30 seconds.

## 0.4.3 (2026-12-04)

Fixes for the provider reauthentication of 0.4.2. Nothing changes for a product that does not use it, and every host
from 0.29.1 keeps working; a query in the return page and Google's bare issuer need Tasselli 0.33.1 at the backend,
and 0.33.0 is handled as described below.

### @tasselli/sveltekit-bff

- `providerReauthentication`'s begin takes an optional `{ returnPath }` in its body, so a step-up comes back to the page
  that asked for it, query included. The Kit checks it (`isReturnPath`, new) and answers 400 `Bff.InvalidInput` without
  a backend call otherwise: a local path of at most 512 characters, no `//`, no `\`, no `#`, no control character, only
  RFC 3986 query characters, and no percent-encoding of `/`, `\`, `%` or a control character. A page the product's
  `returnTarget` refuses falls back to the entry's page, as in 0.4.2. It is held in the server-side flow, sent to
  Tasselli, which checks it again, and used for the redirect after the callback. Tasselli 0.33.0 refuses a query: the
  Kit sends the begin once more with the path alone, and the browser still comes back to the whole page. The entry's own
  `returnPath` may carry a query.
- The state carries `stepUpProof: { expiresAt }` while the Kit holds an unused step-up proof under the current
  binding, on every Tasselli version.

### @tasselli/sveltekit-ui

- `StepUpDialog` begins a provider verification with this page as its return page (`currentReturnPath()`, new in
  `/stepup`), so "come back here" holds; a product `providerPath` keeps the entry's page. A request answers `true`
  without opening while the state says the BFF holds a proof that serves it (`holdsFreshProof`, new): a page that
  asks for a step-up before its write no longer goes back to the provider after it came back.
  `beginProviderVerification` takes `returnPath`.
- `SecurityPanel` shows its feedback line, a provider refusal included, inside the open enrollment beside its form,
  instead of at the end of the panel below the sessions.

### Documentation

- The provider reauthentication pages say that Tasselli requires `auth_time` and how to add it as an optional claim in
  Microsoft Entra ID, and how Google's two issuer spellings are handled.

## 0.4.2 (2026-12-04)

Additive: the provider reauthentication of Tasselli 0.33, which requires Tasselli 0.33.0. Nothing changes for a product
that does not add it, and the Kit keeps working against 0.32, 0.30 and 0.29 hosts, where the flow is not offered.

### @tasselli/sveltekit-bff

- `fabricators.tasselli` (BFF, presentation): every range ends before 0.34.0, with 0.33.x the verified line; the lower
  bounds stay. The new providerReauthentication `>=0.33.0 <0.34.0` names `AddTasselliIdentityOidcReauthentication`.
  CI runs the contract test against 0.33.0 too.
- `providerReauthentication({ provider, returnPath, callbackPath? })` of `/ceremonies` makes the begin of Tasselli
  0.33's `AddTasselliIdentityOidcReauthentication` for one provider, served as `/reauthentication/external/<id>/begin`:
  it sends `{ returnPath }` and hands the browser the navigate path. Its callback goes through `oidcCallback` as any
  flow's, reports `oidc: { purpose: 'reauthenticate', outcome }` once and never a `flowError`, and keeps the flow 5
  minutes under the binding it began under. The new default operation `/reauthentication/external/complete` spends
  that flow before the send and holds the Primary step-up proof with `elevation.holdProof`, so it never reaches the
  browser and the next step-up write, an enrollment begin included, sends it once; without the flow it answers 409
  `Bff.FlowExpired` (409 `Bff.BindingChanged` under another binding) and sends nothing. A provider-only person's
  factor enrollment then raises the session to MultiFactor instead of answering `signInAgainForMfa`. The native
  completion stays out of the BFF, which holds browser sessions only. The new entry member `handoff` marks both.
- `sealedContext` keeps Tasselli's `<prefix>reauthentication` handoff cookie with the session cookies, server-side.

### @tasselli/sveltekit-ui

- `StepUpDialog` takes `reauthenticationProviders` (with `providerLabel`, `providerPath` and `navigate`): a provider in
  that list and in the state's `reauthentication.providers` is offered, for a `primary` request too. Choosing it begins
  at the BFF, keeps a return marker in this tab's `sessionStorage` and leaves the page; back on the flow's return page
  the dialog has the BFF hold the proof and calls `onVerified`. Without the list nothing changes: the state lists linked
  providers on older hosts too, where the route answers 404.
- `SecurityPanel` with `primaryProof` and the same `reauthenticationProviders` asks a provider-only person for a
  provider verification before an enrollment and, back from the provider, begins the authenticator app or passkey the
  person asked for under its proof. A provider refusal the state reports once shows its own code and begins nothing.
  With the list on the panel but not on the dialog, the dialog answers the request `undefined` without opening and the
  enrollment begins as in 0.4.1, so a half-configured pair never blocks it.
- `/stepup` exports `stepUpProviders`, `providerVerificationPath`, `beginProviderVerification`, `hasProviderReturn`,
  `takeProviderReturn` and `completeProviderVerification`; `StepUpRequest` has an optional `resume`. New `kit` keys,
  English and Italian: `kit.stepup.primary_provider_description`, `kit.stepup.method_provider`,
  `kit.stepup.provider_hint`, `kit.error.reauthentication_rejected` (for `Authentication.ReauthenticationRejected`).

## 0.4.1 (2026-12-03)

### @tasselli/sveltekit-bff

- A sign-out the backend answered ends the context even when another process stored the browser's record while the
  logout was sent (a parallel load on another Worker isolate): the old record is removed and the signed-out context
  is stored under its new id, instead of answering 409 `Bff.ContextConflict`. What the other call stored is dropped,
  so no credential it renewed comes back. The same holds for revoke-all and a finished security reset. A logout
  answered 401 or 403 keeps the 409, so a retry signs out with credentials another process renewed. A sign-out stores
  nothing before its send. A sign-out without a refresh credential sends no logout and keeps the 409. A product that
  calls `session.endSession` itself gets the same: the ended context is stored over another process's write.
- A request without a context cookie makes no context store call: its new id has no record to read. The anonymous
  sign-in page went from three store reads to none.
- One request reads a browser's record once: the parallel loads of a render share the read, and a load after a write
  of the same request starts from the record it stored. A merge under the lock still reads the store.
- A ceremony stores its receipt and its request id in one write before the send, instead of two.
- A login step and a sign-out mint the id the context rotates to before the backend call and read it alongside, so on
  Workers the new id's Durable Object starts during the backend call instead of after it. The id stays in memory until
  the rotation is stored. A shared `ContextStore` may now be asked to read an id never written; the file store is not.

## 0.4.0 (2026-12-03)

The Kit for Tasselli .NET 0.32.0: realtime hubs through the BFF on Node and Workers, the notification inbox with its
stream, screens and one-click unsubscribe forwarders, parallel reads of one browser, the session raised at a factor
enrollment and the recovery codes download.

### Breaking changes

- `@tasselli/sveltekit-ui`: `UiIconName` has the new name `bell`, the glyph of `NotificationBell`. A product icon
  resolver typed as a map over every name (`Record<UiIconName, ...>`) no longer compiles. **Migration:** add a `bell`
  entry, or type the map as `Partial<Record<UiIconName, ...>>` and answer `undefined` for the names it does not draw.
- `@tasselli/sveltekit-bff`: calls of one browser no longer queue behind each other for their whole run. A GET or HEAD
  request of a browser with a stored context opens it without the per-browser lock, so the parallel loads of a page
  send their backend calls side by side (seven reads of 150 ms took 1.06 s, now one round trip). The lock is taken
  for binding and refresh, which stay single-flight (a call that waited uses the credentials the first stored, and a
  refused refresh token is dropped before any waiting call could send it again), for storing a changed context,
  merged with what other calls stored meanwhile (backend cookies per cookie, the stored one winning when both changed
  it), and for a checkpoint. Ceremonies, requests that are not GET or HEAD, a new browser and an unreadable record
  still hold it for the whole call. See
  [Parallel calls of one browser](docs/content/session.md#parallel-calls-of-one-browser). Two new 409
  `Bff.ContextConflict` answers follow, where the calls used to run in turn:
  - two parallel GET or HEAD calls of one browser that change the same context field (a member of the product state
    included) to different values: the later write is refused;
  - a GET or HEAD call that changed the context after its record expired, or was rotated or removed by another
    request (a sign-in or sign-out in another tab) while it ran: nothing is written under the old id.

  **Migration:** nothing to do for loads that only read, or that write fields no parallel load writes. Move product
  state that several loads of one page write to different values into a form action or a POST endpoint, which still
  run one after the other, or give each load a field of its own. A product that already handles 409
  `Bff.ContextConflict` from another process handles the new cases the same way (reload the page).

### @tasselli/sveltekit-bff

- One request reads the authentication state once per backend credentials: the hook and the loads of a render share
  the answer, also after a refresh or a sign-in renewed the credentials, until the request sends another backend
  write.
- `sealedContext` keeps the binding when a factor enrollment completion carries the grant of a session Tasselli 0.32
  raised (`/factors/totp/enrollment/complete`, `/factors/passkeys/enrollment/complete`): the new access and refresh
  cookies are kept, and the resealed client cookie no longer counts as a binding change, so the CSRF token and a held
  proof survive and `onBindingChange` is not called, as after a refresh.
- Realtime: a SignalR hub mapped with Tasselli's `MapTasselliRealtime` reaches the browser through
  `wss://<app>/realtime/<hub>`, WebSockets only. `createRealtime(bff, { hubs })` from the new `/realtime` subpath
  checks each upgrade (exact `Origin`, no query string, the context cookie, the caps of 6 connections per browser, 30
  per client address and 5000 per process), opens the hub handshake with the sealed session cookies and relays on
  Workers; `realtime.prepare`, which the client helper sends before every connect, refreshes a session that runs low.
  A sign-out, expiry or sign-in through the BFF ends the browser's connections. Tasselli 0.32.0 closes a
  revoked session's connections at once; an older backend keeps the access lifetime as the bound. See
  [Use a realtime hub through the BFF](docs/content/realtime.md).
- `/node-server` (Node only): `startNodeServer({ build, realtime: { tls } })`, the entry around adapter-node's build
  that serves the realtime upgrades (`node server.js` instead of `node build/index.js`). It exits with code 1 when no
  realtime handle answers its start-up probe, or when `createBff` got its own `send` port and `realtime.tls` is
  missing. Realtime is developed with `vite build` and `node server.js`; `vite dev` does not serve upgrades yet.
- On Workers a relaying Worker needs the `no_web_socket_compression` compatibility flag and an edge rate limiting rule
  on the realtime prefix.
- Notifications (Tasselli 0.32): `createNotifications(bff, { scope, links })` from the new `/notifications` subpath
  serves the inbox of `MapTasselliNotifications` (list, unread count, scopes, mark read, read-all, preferences, digest)
  through the sealed session. The product's `scope` callback names the scope of each request (null answers 404),
  writes need the CSRF token, bodies are rebuilt from checked fields, and a link that is not a local path or an
  allowlisted https origin reaches the browser as null. Pass `notificationRoutes()` in `createBff({ routes })`. See
  [Serve the notification inbox through the BFF](docs/content/notifications.md).
- One-click unsubscribe forwarders for notification mails, served outside SvelteKit, whose origin check refuses a
  mailbox provider's form POST: `startNodeServer({ unsubscribe: { config } })` on Node and
  `createUnsubscribeWorker({ config })` from the new `/unsubscribe-worker` subpath on Workers. They forward only the
  token, a form body of at most 8 KiB and its content type, with the BFF secret and the client address, and answer an
  empty 200 (or a 429). `startNodeServer({ realtime: false })` starts a build that serves no realtime hub.
- The notification stream, the server-sent event fallback of the notification hub for a product that cannot use the
  realtime relay: `createNotifications(bff, { stream: { enabled: true } })` adds `notifications.stream`, a GET that
  answers `text/event-stream` on Workers and on Node. The BFF opens the hub with the sealed session (an `Upgrade`
  fetch through the send port on Workers, `nodeHubConnector()` from `/node-server` on Node), watches the product's
  scope and passes each notice as `event: inbox` with `data: {}`; a refusal for good is `event: denied`, anything
  that may pass later only a `retry`, with a heartbeat every 25 seconds. The access credential is renewed before the
  first byte, a stream lives at most 5 minutes and ends before the credential expires, and a sign-out through the BFF
  or Tasselli 0.32's revocation ends it. See [The stream](docs/content/notifications.md#the-stream).
- New error codes: 429 `Bff.RateLimited` (a realtime cap), 403 `Bff.Forbidden` (the hub refused the handshake) and
  401 `Bff.RefreshRequired` (the gate never refreshes: run the prepare request first).
- `withContext(event, action, { cookieless: true })`: a read-only open mode that refuses, before anything is
  written, any change that would need a new context cookie.
- `fabricators.tasselli` (BFF, presentation): every range ends before 0.33.0, with 0.32.x the verified line; the lower
  bounds stay. The new realtime `>=0.32.0 <0.33.0` names `MapTasselliRealtime` with the immediate close of a revoked
  session's hub connections, beside notifications `>=0.32.0 <0.33.0`. Against an older backend the relay works with
  the access lifetime as the bound.

### @tasselli/sveltekit-presentation

- `/realtime-client`: `realtimeConnectionOptions(hub, { prepare, onSignedOut, onReconnected })`, the `withUrl`
  options for `@microsoft/signalr` (WebSockets, no negotiate, an empty token), with `attach(connection)`: it prepares
  one tab at a time, stops on a sign-out or a revocation close, verifies the session after a close it did not start,
  restarts shortly before the access credential expires, and after a final close starts again on a growing, jittered
  wait (`restartDelaysMs`, reset by `stableAfterMs`), calling `onFailed` after three rounds. `client.prepareRealtime(body)` sends the prepare request
  with the kept CSRF token.

### @tasselli/sveltekit-ui

- `SecurityPanel` downloads the new recovery codes as a text file next to Copy: a header (the product's `appName`, the
  `account` when given, when the codes were generated, that each works once), then one code per line. The file name
  is `recoveryCodesFilename` (default `recovery-codes.txt`). The file is built in the browser on the press and its
  object URL is revoked right after the download starts, or when the panel goes. The key and address of an
  authenticator enrollment keep only Copy.
- `SecurityPanel` shows a 32 character recovery code in groups of four split by a space, one code per line; a narrow
  screen or large text breaks a code only between groups. Copy and the download carry that form; Tasselli strips the
  spaces when the code is used. A code of another shape is shown as it came.
- `SecurityPanel` takes `primaryProof` (default false) for Tasselli 0.32, which raises a Primary session to
  MultiFactor when a factor enrollment carries a fresh password proof. With it, adding an authenticator app or a
  passkey on a Primary session of a person with password reauthentication first asks the provider's step-up handler
  for the password (`StepUpRequest.factor: 'primary'`); the BFF sends the held proof with the begin in
  `X-Tasselli-Step-Up`, and the session is MultiFactor once the enrollment completes, with no new sign-in. Closing the
  dialog begins nothing. Tasselli never asks for this proof, so the panel asks before the begin only when the product
  opts in; without it the enrollment runs as before and still answers `signInAgainForMfa`. Leave it off with Tasselli
  0.31: the panel would ask for the password, and 0.31 never raises the session.
- `StepUpDialog.run(request)` takes the request: one for the `primary` factor offers only the password, with the new
  catalog message `kit.stepup.primary_description` (en and it).
- Notifications (Tasselli 0.32, through `createNotifications` of the BFF): `NotificationBell`, `NotificationInbox` and
  `NotificationPreferences`, and `/notifications` with `createNotificationFeed(client, { live, scope, spreadMs })`,
  which reads the count on start, focus and reconnect, and the list only while one is shown, after a random wait of up
  to `spreadMs` that turns many notices into one read, and nothing while the page is hidden. Two live sources:
  `signalrLive(build)`, where `build` answers the connection and the stop of the realtime helper options, watches the
  scope on the notification hub through the realtime relay (`Watch` again on `Notifications.Unavailable`, stop on
  `Notifications.Denied`), and `eventSourceLive(url)` reads the notification
  stream (`denied` closes it until focus, a failed stream opens again after 2 s doubling up to 60 s). The inbox checks
  every link again in the browser and renders server text as text. The settings show the scope selector, each type by
  channel with mandatory types locked and explained, and the digest switch, hour and weekday with the time zone the
  product passes (`timeZone`, default `UTC`). New catalog keys `kit.notifications.*` (en and it) and the icon name
  `bell`. See [Show the notification inbox](docs/content/notifications-ui.md).

## 0.3.3 (2026-12-02)

- `@tasselli/sveltekit-bff`: the `Authentication.AccountNotLinked` answer of an OIDC login passes the registration
  handle to the browser again. The handle check refused the `<guid>.<secret>` format Tasselli issues, so the error
  reached `AuthFlow` without `registration` and the product could not open its registration screen.

## 0.3.2 (2026-12-02)

- `@tasselli/sveltekit-ui`: `AuthFlow`, `StepUpDialog` and `LinkPassword` take a `passwordSuffix` snippet, rendered
  after each password input they draw, with a `PasswordSuffixControl` (`{ name, visible, toggle(), setVisible(visible) }`).
  The component keeps the visibility per field and shows the input as text while it is visible. It hides it again as
  each attempt starts and after it, on a screen change (including a `mode` the product sets) and when the dialog
  opens or closes. Without the snippet nothing changes; the Kit adds no style for it.
- `@tasselli/sveltekit-ui`: a field's own error goes as soon as the person edits it, with its `aria-invalid`, instead of
  at the next submit: the required mark in `AuthFlow`, `StepUpDialog`, `LinkPassword` and `SecurityPanel`, and the
  code error of `EmailConfirmationCode`. A field the person edits after a failed step no longer points at the failure
  line (`aria-describedby`); the line stays until the next attempt.

## 0.3.1 (2026-12-01)

- `@tasselli/sveltekit-ui`: `serializeCredential` (and so `createPasskey` and `getPasskey`) adds
  `clientExtensionResults`, from `getClientExtensionResults()` or `{}`, when a credential's own `toJSON()` leaves it
  out, as the credential object returned by 1Password does. Tasselli refused that passkey with
  `Authentication.InvalidProof`.

## 0.3.0 (2026-12-01)

The Kit for Tasselli .NET 0.30.0: email confirmation by code, the session list, runtime providers on Tasselli's fixed
callback, Apple's form_post, a Workers context store and backend binding, the honeypot forward and an Italian catalog.

### Breaking changes

- `/context`: the context cookie is `SameSite=Lax` by default instead of `None`, so a cross-site request no
  longer carries the session: an app page in a frame of another site reads anonymous state and its writes are
  refused. The Kit's default headers already deny framing (`X-Frame-Options: DENY`), so this reaches only a product
  that relaxed them. `createBff({ contextCookie: { sameSite: 'none' } })` (or `createContextLayer`) keeps a
  cross-site framed app working; the cookie stays `Secure` and `HttpOnly`, but any site can then make the browser
  send it, so use it only for such an app. Any other value throws `TypeError`. **Migration:** nothing to do for an
  app that is not framed by another site. To restore the old behaviour, pass `contextCookie: { sameSite: 'none' }`.
  A frame on the same site (one registrable domain) works with the default, and so does opening the app in a
  top-level tab or window.
- `/ceremonies`: a POST (form_post) callback needs an `Origin` of the flow's provider: `https://<host>` for
  one of its `authorizeHosts`, or a `localProvider` origin. Any other origin, `null` or none reaches no backend and
  opens no context, whatever SvelteKit's `trustedOrigins` admit; on the fixed callback, an origin of another provider
  records `Bff.CsrfRejected` for the flow. 0.2.1 forwarded a form_post from any origin SvelteKit admitted.
  **Migration:** list the host a provider posts its form_post from in that provider's `authorizeHosts` (`apple()`
  already lists `appleid.apple.com`); otherwise its callback lands on `oidc.returnPath` with no sign-in. A host
  listed there is also accepted for that provider's authorization URL.
- `/config`, `/transport` (type break): `BffSettings.backendOrigin` is replaced by `backend`, and `BffStoreSettings` is
  a union on `kind`, for the private binding and the shared store below. **Migration:** `backend` is
  `{ kind: 'origin', origin }` or `{ kind: 'binding', binding, origin }`; read `settings.backend.origin` instead.
  `BffStoreSettings` is `'file'` (with `directory` and `singleNode`) or `'shared'` (without them); check
  `store.kind === 'file'` before reading `store.directory`. Configuration variables and existing values are unchanged.
- `/ceremonies`, `/elevation` (type break): `CeremonyKind` gains `revoke-session` and `Elevation` gains the required
  `revokeSession`, for the session list below. **Migration:** add a case for the kind to an exhaustive `switch`, and
  the method to an own `Elevation` implementation or mock (the new `Session` members are optional).
- `/ceremonies`: a table whose callbacks could not work now throws `TypeError` at construction: a provider with two
  callbacks, two fixed callbacks, or two providers on one `{provider}` callback. **Migration:** none for a table that
  worked in 0.2.1.
- `/ceremonies`: an OIDC callback with no context cookie and no live flow cookie opens, creates and stores nothing and
  answers a redirect to `oidc.returnPath`; 0.2.1 created a context that recorded `flowError`. **Migration:** none; a
  login page shows no error after such a stale or forged callback.
- `fabricators.tasselli` (BFF, presentation): every range ends before 0.31.0, with Tasselli .NET 0.30.x the verified
  line. session, stepUp, trace and detection are `>=0.29.0 <0.31.0`, presentation `>=0.22.0 <0.31.0`, emailConfirmation
  and sessionList `>=0.30.0 <0.31.0`, and the new runtimeLogin `>=0.30.0 <0.31.0` names Tasselli's runtime external
  login on the fixed callback `/auth/external/callback`. On 0.29 a revocation past the sign-in age cannot be met with a
  step-up proof, and the session list answers 404. **Migration:** run the Kit against Tasselli .NET 0.30.x (0.29.x keeps
  the session, step-up, trace and honeypot concerns); the email codes, the session list and the runtime login need 0.30.

### Behavior changes

- `/ceremonies`, `/session`: login completions (password, second factor, passkey, email link, OIDC complete, the bridge
  resume, the proof exchange) and refresh now send the browser's cleaned `User-Agent` to the backend; every other call
  keeps the BFF's own. Audit and detection rules should not key on it.
- `@tasselli/sveltekit-ui`: `SecurityPanel` with `sessions` (the default) reads `GET <apiBase>/sessions` once more on
  mount and after "Sign out other sessions"; a 0.29 host or a table without the entry answers 404 and the panel shows
  only its two buttons.

### @tasselli/sveltekit-bff

- `/ceremonies` (additive; `fabricators.tasselli.emailConfirmation` `>=0.30.0`): Tasselli 0.30 email confirmation by
  code. `emailConfirmationCode({ prefix?, resendAfterSeconds?, restrictions?, allow? })` answers the signed-in entries
  `/email-confirmation/request`, `/resend`, `/code` and `/link` (`emailConfirmationCodeOperations`). A Code-mode
  challenge id stays in the new context field `emailConfirmation` (listed in `identityContextFields` and
  `ceremonyContextFields`), bound to the backend binding, and is dropped on success, a terminal answer, expiry, a new
  request, an identity change and a binding change; the browser gets `{ mode, codeFormat, expiresAt, resendAt }`. A
  code is checked and normalized for the held format before it is sent (`normalizeEmailCode`); a request before
  `resendAt` answers 429 `Bff.ResendTooSoon`. `emailConfirmationForm(bff)` gives a page the `load` and the `request`
  and `code` form actions that run the same operations without JavaScript. New types `EmailCodeFormat`,
  `EmailConfirmationRequested`, `EmailConfirmationFormPage`, `EmailConfirmationFormResult`; `CeremonyEntry` gains the
  optional `emailChallenge` and `resendAfterSeconds`.
- `/ceremonies`: an OIDC flow sets a flow cookie, `<contextCookie>-oidc` (`__Host-`, `Path=/`, `Secure`, `HttpOnly`,
  `SameSite=None`, `Max-Age=300`), the same under both context cookie settings. `oidcCallback` honours it only on a
  form_post without the context cookie, for the live flow whose nonce it holds. Its value is sealed under a subkey of
  `STATE_KEY` and never shows the context id. A successful callback or a cancel deletes it. A callback without its flow
  reaches no backend. Without the context cookie and a live flow cookie it also opens, creates and stores nothing; under
  a context cookie, a stale or foreign one included, it still records `flowError` there, as before. Apple's form_post is
  covered against the Tasselli host and a real SvelteKit server with `csrf.trustedOrigins`. **Migration:** keep
  `providers.origins` in `csrf.trustedOrigins` and `form-action`.
- `/ceremonies`: `oidcBegin({ callbackPath })` and `ceremonyTable({ oidcCallbackPath })` accept a fixed backend
  callback without `{provider}`, such as Tasselli's runtime external-login `/auth/external/callback`.
  `oidcCallback()` without a provider serves it, by query or form_post, for the flow in progress. The table gains
  `sharedCallbackPath`. A provider has one callback, and a table has at most one fixed callback.
- `/session`, `/elevation`, `/ceremonies` (`fabricators.tasselli.sessionList`): the person's live sessions and revoke by
  id. `session.listSessions(event, context)` reads `GET /auth/session/browser/sessions` and checks it with the new
  `parseSessionList` and `sessionRevokePath` (types `SessionList`, `SessionListEntry`, `SessionLoginInformation`):
  `{ sessions }`, this session first with `current: true`, at most 100, with `impersonation` and the login information
  as display text. `session.revokeSession` and `elevation.revokeSession(event, context, sessionId)` end one session; the
  current one signs out through `logout` (`{ signedOut: true }`), any other is revoked with a held proof in the step-up
  header. A session id that is not a lowercase Guid answers 400 `Bff.InvalidInput`. The default table gains the read
  `/sessions` and `/session/revoke` (`{ sessionId }`, kind `revoke-session`); `SessionPaths` gains the optional
  `sessions` and `revokeSession`, which `sealedContext` owns. A 0.29 host answers the read with 404
  `Backend.RequestFailed`.
- `/transport`, `/session`, `/ceremonies` (additive): `forwardUserAgent: true` on an upstream call sends the browser's
  `User-Agent`, cleaned by the new `forwardedUserAgent` (printable ASCII, trimmed, at most `maxForwardedUserAgent`
  512 characters, never logged). Login completions and refresh set it, so Tasselli (with `CaptureUserAgent`) records
  the person's browser for the session instead of the BFF's runtime.
- `/context/durable-object` (new, Workers only): `durableObjectContextStore(namespace, { pruneAfterMs,
  maxRecordBytes })` and the `ContextStoreObject` Durable Object class, a context store every Worker instance shares.
  One object per browser id; writes and rotations compare the version under the object's input gate, a rotation
  withdraws its new record when the old one moved on, an alarm deletes a record not written for `pruneAfterMs`
  (31 days), and a record over `maxRecordBytes` (128 KiB) is refused. Host the class in its own Worker and bind it
  with `script_name`; the adapter-cloudflare Worker cannot export it. The class requires SQLite storage
  (`new_sqlite_classes`). A rotation whose removal of the old record has an unknown outcome fails with 503 and may
  sign the person out; there is no automatic recovery.
- `/config`: `contextStore: 'shared'` (with `sealedContext: true`) declares a shared store and stops reading
  `STATE_DIRECTORY` and `SINGLE_NODE`. The file store keeps both requirements. With a shared store the context
  layer refuses a single-node store (503 `Bff.InvalidConfiguration`); `ContextStore` gains the optional `singleNode`
  marker, set by `fileContextStore`.
- `/config`, `/transport`, `createBff`: `BACKEND_BINDING` names a platform binding (a Workers service or VPC
  binding) that reaches the backend, and `bindings(event)` on `createTransport` or `createBff` supplies it. No public
  `BACKEND_ORIGIN` is needed; one next to the binding names the scheme (HTTP allowed) and the `Host` the binding
  receives. The configuration fails closed without either. A missing binding, or one without `fetch`, answers 503
  `Bff.InvalidConfiguration` and never falls back to the global `fetch`.
- `/transport`: a backend `Location` is matched against the configured backend origin only when one is set, so an
  external `Location` is kept on a binding-only backend.
- `/honeypot` (new): `createHoneypotHandle({ config, send, paths, waitUntil })` matches requests on decoy paths
  (`defaultHoneypotPaths`, the Tasselli defaults) and forwards each hit to the host's `UseTasselliHoneypots` as a
  `GET` of the configured entry through the transport, with the BFF secret and the client address from
  `getClientAddress()`. Fire-and-forget: the decoy gets the app's own answer (or `answer`), never waits for the
  forward, and the forward is never retried. Forwards are limited per source (3 per 10 minutes), per minute (60) and
  in flight (4). The host needs `UseBffClientIp` and `UseTasselliHoneypots` with `TrustedClientAddress = true` and the
  same path list (Tasselli 0.29 or later). A client address that is not one plain IP literal is never
  forwarded (`onSkip('address')`), so the host never counts a hit under the binding peer.

### @tasselli/sveltekit-ui

- `@tasselli/sveltekit-ui`: `/EmailConfirmationCode.svelte` (workers-safe) lets a signed-in person confirm an address
  with a code mailed by Tasselli 0.30 (numeric or alphanumeric, from the BFF's answer): request, one code input, resend
  after a cooldown, errors that never say whether a mail went out, and forms that post to `emailConfirmationForm`'s
  actions without JavaScript. `/EmailCodeInput.svelte` (workers-safe) is one input with
  `autocomplete="one-time-code"`, the keyboard of the format, `123 456` grouping and paste cleaning. New message keys
  `kit.email_code.*`. See [confirm an email address by code](docs/content/email-confirmation-code.md).
- `@tasselli/sveltekit-ui`: `SecurityPanel` lists the live sessions (`GET <apiBase>/sessions`) in its sessions section,
  this device first and marked, a staff session marked as support access, with a sign out per row behind a
  confirmation (`/session/revoke`; another session through step-up, this device signs out and calls `onSignedOut`).
  The device name and user agent are shown as text only, shortened. A host without the list shows only the two
  existing buttons. New `formatInstant` on `UiProvider` and the panel (type `InstantFormatter`) formats the instants,
  for example with `formatInstant` of `@tasselli/sveltekit-presentation/time`; the default is the browser's `Intl`.
  New type `SecuritySession`; 16 new `kit.security.*` message keys (`sessions_*`, `session_*`).
- `/messages` (UI): an Italian translation of every `kit` key ships as `@tasselli/sveltekit-ui/messages/it.json` and as
  `kitMessagesIt` from `/messages/it`. Pass it as the `messages` source of `UiProvider`, or copy it into the product's
  catalog.

### Repository

- `npm run test:contract` runs against Tasselli .NET 0.30.0 by default and takes `TASSELLI_VERSION` (CI also runs
  0.29.1), and `TASSELLI_SOURCE` (with `TASSELLI_SOURCE_REV` and a folder in `TASSELLI_FEED`) to pack a local
  tasselli-dotnet commit first. From 0.30 the host maps the email confirmation routes and
  `contract/email-codes.contract.test.ts` runs per mode (numeric, alphanumeric, link, restricted), each on a fresh
  host; it also covers the session list, revoke by id, and revocation past the sign-in age with one step-up proof in
  the header (a spent proof and an elevation window alone are refused), and Tasselli's runtime external login on the
  fixed callback by query and by form_post, with its link and reauthentication. `fixtures/node-app` serves
  `/settings/email`, whose smoke test confirms a code without JavaScript through real SvelteKit form actions.

## 0.2.1 (2026-11-30)

- `/elevation`, `/ceremonies` (#117): opt in with `keepInvalidProof: true` on a step-up write or start to
  preserve a definitive backend 400 `Authentication.InvalidProof` for a proof sent in the step-up header.
  The Kit drops the refused proof. Use `keepInvalidElevationProof: true` on `stepUpWrite` to preserve the
  definitive refusal from its `/elevate` exchange and clear the held proof and local window timestamp.
- `/ceremonies`, `AuthFlow` (#117): anonymous cancel is scoped to the pending login and its browser binding.
  `AuthFlow` submits the scope for its own login. OIDC login error cleanup is limited to the error belonging
  to the cancelled flow. **Migration:** direct anonymous `/cancel` callers must send `{ flow: state.flow }`
  from the state shown by the page. Preserve `flow` in custom state projections. Anonymous bodyless and
  `{}` cancels leave the pending flow intact. A stale scope or a scope sent under session credentials
  returns 200 with `{ state: null }`. Signed-in session and binding scopes continue to work.
- `/transport`, `/elevation`: a trusted send target can implement the optional `Dispatch` port. It sends
  the supplied request unchanged and returns the supplied, attempt-specific `NotDispatched` token only
  if the request never reached a network, binding or queue and cannot do so later. After handoff, the
  port returns the response or surfaces the failure. The attestation allows one immediate retry of the
  same elevation request with a held proof and a revalidated string binding and proof.
- `/elevation`: opt in with `replayElevation: 'same-proof'` for one additional held-proof `/elevate`
  exchange after `Bff.BackendUnavailable` or a backend 5xx and an authenticated state read with no live
  window, or after verified renewal changed a lapsed access credential. Two ambiguous exchanges followed
  by an authenticated recheck with no live window return 503 `Bff.BackendUnavailable`. An ambiguous
  lapse resend with no live window returns 409 `Bff.StepUpRequired`. Requires Tasselli .NET 0.29
  same-proof semantics.
- Regression coverage exercises proof refusal, flow-owned cancellation and OIDC error cleanup,
  attested and ambiguous delivery, and same-proof replay, including the Tasselli .NET host and
  Workers gates and the `AuthFlow` browser fixture.

## 0.2.0 (unreleased)


### Tasselli 0.29 rename (breaking)

Tasselli 0.29.0 renames every brand-bearing wire name at once, with no period that accepts both, so the Kit speaks only
the new names and needs Tasselli 0.29.0 or later. The Kit's own exports follow: `foundation` becomes `tasselli` in
every exported name.

| Area | Before | Now |
| --- | --- | --- |
| Step-up header | `X-Fabricators-Step-Up` | `X-Tasselli-Step-Up` |
| Trace headers | `X-Fabricators-TraceId`, `X-Fabricators-Trace-Secret` | `X-Tasselli-TraceId`, `X-Tasselli-Trace-Secret` |
| Session cookie prefix (`sealedContext({ cookiePrefix })` default) | `__Host-foundation-` | `__Host-tasselli-` |
| OIDC and external login cookies kept in the context | `__Host-foundation.oidc.*`, `__Host-foundation.external.*` | `__Host-tasselli.oidc.*`, `__Host-tasselli.external.*` |
| `/elevation` | `foundationStepUpHeader` | `tasselliStepUpHeader` |
| `/csrf` | `foundationSession`, `FoundationSessionOptions` | `tasselliSession`, `TasselliSessionOptions` |
| `/session` | `foundationSessionPaths` | `tasselliSessionPaths` |
| `/transport` | `foundationHeaders` | `tasselliHeaders` |
| `/ceremonies` | `foundationCeremonies` | `tasselliCeremonies` |
| `/testing` | `foundationContract` (version `0.28.0`), `foundationErrorBody`, `foundationErrorResponse`, `foundationSuccessResponse`, `foundationSessionResponse`, `foundationSessionErrorResponse`, `foundationSessionErrorStatus`, `foundationCookie`, `foundationCookieDeletion`, `foundationGrantCookies`, `foundationSessionContext`, `foundationSessionGrant`, `foundationSessionInfo`, `foundationLoginSignedIn`, `foundationLoginSecondFactor`, `foundationAuthenticationState` and the types `FoundationErrorBody`, `FoundationErrorInit`, `FoundationSuccessInit`, `FoundationSessionResponseInit`, `FoundationCookieInit`, `FoundationGrantCookiesInit` | the same names with `tasselli` / `Tasselli` (`tasselliContract.version` is `0.29.0`); the fixtures write the new header and cookie names |
| Wire ranges in `package.json` | `fabricators.foundation`: trace `>=0.22.0`, session `>=0.26.0 <0.29.0`, stepUp `>=0.25.0 <0.29.0` | `fabricators.tasselli`: trace `>=0.29.0`, session `>=0.29.0 <0.30.0`, stepUp `>=0.29.0 <0.30.0`; presentation stays `>=0.22.0` (its headers carry no brand) |
| Contract test | `contract/foundation-host` on `Fabricators.*` 0.28.0, local feed `FOUNDATION_FEED` | `contract/tasselli-host` on `Tasselli.*` 0.29.0, local feed `TASSELLI_FEED` |
| Authentication state (`GET /auth/identity/state`) | version 1; `tasselliAuthenticationState` writes `version: 1` | version 2 only, a version 1 state answers 502 `Bff.InvalidBackendResponse`; `userId` and `actor.userId` are lowercase `"D"` Guid text; the fixture writes `version: 2` |

Migration note: upgrade the backend to Tasselli 0.29.0 and the Kit in the same deploy; a Kit on 0.2.0 against a 0.28
backend, or the reverse, loses the trace id, the step-up proof and the OIDC and external login cookies. Replace each
`foundation*` / `Foundation*` import from the Kit with its `tasselli*` / `Tasselli*` name. A backend that sets
`StepUpHeader` to the old value needs `elevation({ header: 'X-Fabricators-Step-Up' })` in the Kit. A backend that
sets `CookiePrefix` to `__Host-foundation-` keeps its browser cookies across the cutover with
`sealedContext({ cookiePrefix: '__Host-foundation-' })`. The OIDC and external login cookies are kept under their fixed
names `__Host-tasselli.oidc.*` and `__Host-tasselli.external.*` whatever the prefix, so those logins keep working with
the pin. Access tokens issued before the cutover still carry the old claim types and are rejected. Without a pin,
every browser user signs in again after the cutover.

### npm scope (breaking)

Every package moves to the `@tasselli` scope on the public npm registry (`https://registry.npmjs.org/`), published
from CI with npm trusted publishing ([releasing](docs/content/releasing.md)). Exports, subpaths, the license
(MPL-2.0), the `tasselli-sveltekit-tools` bin and its options file keep their names.
Each package README, its page on npm, now carries its own usage notes and links only to public pages, and
`homepage` names https://tassel.li/.

| Before (GitHub Packages) | Now (npm) |
| --- | --- |
| `@fabricatorsltd/tasselli-sveltekit-bff` | `@tasselli/sveltekit-bff` |
| `@fabricatorsltd/tasselli-sveltekit-presentation` | `@tasselli/sveltekit-presentation` |
| `@fabricatorsltd/tasselli-sveltekit-seo` | `@tasselli/sveltekit-seo` |
| `@fabricatorsltd/tasselli-sveltekit-tools` | `@tasselli/sveltekit-tools` |
| `@fabricatorsltd/tasselli-sveltekit-ui` | `@tasselli/sveltekit-ui` |

Migration note: replace each old name with the new one in `package.json` and in every import specifier (the subpath
after the name is unchanged), and drop the `@fabricatorsltd:registry=https://npm.pkg.github.com` mapping and its token
from `.npmrc` unless other packages still need them. Install all Kit packages at the same exact version.

### @tasselli/sveltekit-presentation

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/accessibility` | Workers-safe | the preference schema and its validation (`accessibilityOverrides`, `accessibilityRecord`, `deviceAccessibilityRecord`, `effectiveAccessibility`, `sameAccessibility`, `canonicalAccessibility`, `updateAccessibility`, `accessibilityDefaults`, `accessibilityPreferenceKeys`, the presets), the device store (`createAccessibilityStorage`, `resolveAccessibilityHydration`, `draftMatchesRecord`), the account port (`AccountPreferences`, `AccountPreferencesError`, `readAccountPreferences`, `writeAccountPreferences`), `AccessibilityController` and its plans, the browser `AccessibilityApplier`, and the server `accessibilityMarkup` with `AccessibilityTheme` |
| `/prefs` | Workers-safe | `definePref`, `readPref`, `writePref`, `clearUserPrefs`, `prefKey` |

The accessibility preferences are generic: `fontFamily` takes `default`, `high-legibility` or `dyslexia-oriented`, and the
fonts, colors and preloads are values the product passes in an `AccessibilityTheme`. Saving to the person's account goes
through an `AccountPreferences` port; without it the preferences stay on the device. `accessibilityMarkup` returns the
`data-*` attributes, the `--text-scale` and `--font-sans` variables, a font preload and a color `<style>` for the
`pageMarkup` option of the server handle, built by the same function the applier uses, so the first paint and the
hydrated page agree. Theme output is validated before it reaches a `style` attribute or a `<style>` element. Preferences
kept only on the device and `/prefs` values never reach the server; see [the guide](docs/content/accessibility.md).

Client lifecycle (`/client`): `operation(path, body, { signal })` cancels a superseded call without losing its request
id; `owner()` and `Bff.StaleResponse` discard an answer that arrives after the signed-in person changed;
`AppRequestError.retryAt` carries the absolute retry deadline; `operationOutcome(error)` and `OperationOutcome` type a
failure (`aborted`, `stale`, `unknown`, `rate-limited`, `password-write-refused`, `conflict`, `refused`);
`OperationOptions` is exported.

Owner-scoped client state (`/scope`, new, Workers-safe): `LifecycleLease`, `createScopedCache` (one owner and scope,
cleared on an owner change, invalidated per scope prefix; a read that outlived its owner rejects with
`OwnerChangedError` and never fills the cache) and
`reconcileLostSave` (`saved`, `not-applied` or `conflict` from a revisioned read).

### @tasselli/sveltekit-ui (new)

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/Dialog.svelte` | Workers-safe | `<Dialog>`: modal on the native `<dialog>`, labelled and described, first focus, Tab wrap, focus return, backdrop click, `dismissible` |
| `/ConfirmDialog.svelte` | Workers-safe | `<ConfirmDialog>`: confirm an action; `shiftSkip` (Shift+click, Shift+Enter, Shift+Space), `requiresStepUp`, typed confirmation, a step-up hook, failures never silent |
| `/Field.svelte`, `/Select.svelte` | Workers-safe | labelled input and native select with hint and live error |
| `/DataTable.svelte` | Workers-safe | generic grid with ARIA table roles, stacking rows, empty and loading states |
| `/Notice.svelte` | Workers-safe | inline message with `status` or `alert` role and a copyable error code |
| `/Toast.svelte`, `/toast` | Workers-safe | `<Toast>` host with polite and assertive live regions, `createToaster` (per application, never a module singleton) |
| `/UiProvider.svelte`, `/context` | Workers-safe | one provider for copy overrides, the icon resolver, the error-message callback, the step-up handler and the toaster |
| `/messages`, `/messages/en.json` | Workers-safe | the English `kit` catalog (278 keys: 22 for the primitives, 256 for the ceremony screens) and its helpers |
| `/confirm`, `/focus` | Workers-safe | `activation`, `isSkipKey`, `phraseMatches`, `runAction`, `isStepUpRequired`; `tabbables`, `wrapTab`, `restoreFocus` |
| `/theme.css` | file | neutral defaults of every `--kit-*` custom property: light, dark, more contrast, reduced motion |
| `/StepUpDialog.svelte`, `/stepup` | Workers-safe | `<StepUpDialog>`: the verification a write asks for (password, passkey or authenticator code, as the authentication state allows), registered as the provider's step-up handler so a `ConfirmDialog` gets it automatically; `stepUpMethods` and the operations as plain functions |
| `/AuthFlow.svelte` | Workers-safe | `<AuthFlow>`: password, passkey, email link and provider login, the second step (authenticator code, recovery code, passkey), password reset, the return from a provider; snippets for the header, each provider row and the footer |
| `/SecurityPanel.svelte` | Workers-safe | `<SecurityPanel>`: the factors of the state and the BFF's list, adding an authenticator app (QR through an injected renderer, text otherwise) or a passkey, removing a factor, replacing the recovery codes, ending sessions; a write the BFF refuses for a step-up runs again once the person verified; snippets for the empty list, each method row and the add actions |
| `/AccessibilityPanel.svelte`, `/preferences` | Workers-safe | `<AccessibilityPanel>`: presets and every preference of `/accessibility`, applied live, kept on the device or saved to the account; `AccessibilityEditor` is the logic (debounced, serialized saves, conflicts, device and account disagreement) |
| `/ceremony`, `/passkeys` | Workers-safe | `CeremonyClient` (the structural client type), `ceremonyErrorMessage`; WebAuthn codecs and `supportsPasskeys`, `getPasskey`, `createPasskey` |
| `/EmailConfirmation.svelte`, `/link` | Workers-safe | `<EmailConfirmation>`: the page an emailed confirmation link opens; it takes the token from the fragment, removes it from the address, sends it only when the person presses the button, reads every refusal the same, stops on an unknown outcome and shows a `<noscript>` line instead of a button without JavaScript; `captureLinkToken` (for `init` in `hooks.client.ts`, before the router reads the address) and `takeLinkToken`. See [confirm an email address](docs/content/email-confirmation.md) |
| `/LinkPassword.svelte` | Workers-safe | `<LinkPassword>`: the page an emailed password link opens, for Tasselli's reset or a registration wire with a password; the same link handling, a policy refusal that keeps the link, and a refused write, a refused link or an unknown outcome that end the form. See [password links](docs/content/password-links.md) |

Peer dependencies: `svelte` ^5.57.3 and, optionally, `@tasselli/sveltekit-presentation` (only `/AccessibilityPanel.svelte` and
`/preferences` import it). No runtime dependency is added: the ceremony screens call the presentation client through a
structural type, and the Kit ships no QR encoder. `UiProvider` gains `client`, `apiBase` and `qr`; a mounted
`<StepUpDialog>` registers as the provider's step-up handler. The components follow the accessibility preferences (`data-contrast`, `data-motion`,
`--font-sans`, rem sizes), the system settings (`prefers-color-scheme`, `prefers-contrast`, `prefers-reduced-motion`,
`forced-colors`) and ship no product token, font, icon or key. A step-up refusal is the BFF's 409 `Bff.StepUpRequired`.
`ConfirmDialog` calls an injected step-up handler for it, which `<StepUpDialog>` fills. See [the ceremony screens](docs/content/ceremonies-ui.md).
The repository gains a jsdom and Testing Library setup (dev dependencies `jsdom`, `@testing-library/svelte`,
`@testing-library/dom`, `@testing-library/user-event`), a server-rendering test project, and a Chromium fixture
(`fixtures/ui-site`, `npm run test:ui`) for the behavior jsdom cannot simulate. See [the guide](docs/content/ui.md).

Passkey ceremonies (`/passkeys`, `/stepup`): `getPasskey` and `createPasskey` take `{ signal, timeoutMs }` and settle
on a stalled browser (`TimeoutError`, `AbortError`; both read `kit.passkey.cancelled`), with `runPasskeyCeremony`,
`passkeyTimeoutMs` and `isActivationFailure`; `createPasskeyEnrollment` keeps options across a missing gesture,
resumes once after a step-up and drops them on reset or expiry; `verifyWithPasskey(client, { signal })`. Behavior
change: a ceremony that never settles now ends after the options' timeout plus 5 seconds. `SecurityPanel` adds a
passkey through `createPasskeyEnrollment`: after a step-up it attempts the browser ceremony once by itself and asks for
a press only when the browser refuses it for lack of one (that press reuses the options, no second begin); held options
are dropped on expiry or when the state names another session or none, and nothing they began completes; only an
expiry under the same session sends `/cancel`, so a session change never cancels the new session's work. Cancel,
unmount and expiry send `/cancel` scoped to the session and the binding that began the enrollment, so a tab that has
not yet noticed a sign-out, another sign-in or a new binding ends nothing of the work held now; without a `binding` in
the state it sends none. Nothing is sent after the panel's teardown cancel (an expiry check or a step-up that ends
later). `AuthFlow` takes `passkeyByLogin`: with a login typed, the passkey button asks `/login/passkey/identifier` for
that person's passkeys; with the field empty it stays discoverable.

### @tasselli/sveltekit-seo

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/policy` | Workers-safe | `defineRoutes` accepts `{ id, path, slug, aliases }` entries, `localized.baseLocale` and `assets`; `routePolicy` returns `id`, `alias` and `rest` and matches translated slugs per locale; new `matchPublicPath`, `slugMapCheck`, `localizedPath`, `alternates`, `negotiateLocale`, `publicRedirect`, `reroute` |
| `/head` | Workers-safe | `seo` (canonical and `hreflang` data), `headTags`, `alternates`, `localizedPath`, `slugMapCheck` |
| `/Seo.svelte` | Workers-safe | `<Seo>` component: title, description, canonical, `hreflang`, Open Graph, Twitter, Markdown alternate, JSON-LD |
| `/schema` | Workers-safe | `jsonLd`, `serializeJsonLd`, `organization`, `website`, `breadcrumbList`, `article`, `product`, `faqPage`, `softwareApplication` |
| `/sitemap` | Workers-safe | `sitemapHandler` (static and dynamic entries, `xhtml:link` alternates, sitemap index above 50,000 URLs or 50 MB), `sitemapLimits` |
| `/llms` | Workers-safe | `llmsHandler`, `llmsTxt`, `llmsPaths`, `markdownAlternate`, `markdownResponse` |
| `/vitals` | Workers-safe (runs in the browser) | `reportWebVitals` (loads the optional `web-vitals` peer on demand) |
| `/robots` | Workers-safe | `sitemap` may be a function of the request event; handlers are typed over the product's event |

Optional peers: `@sveltejs/kit` and `svelte` (for `<Seo>`), `web-vitals` (for `/vitals`). The package imports no
Paraglide runtime: message functions are typed structurally.

Public routes are matched with the locale prefix and the translated slug of that locale; `/de/pricing` is private when
German calls the page `preise`. Slugs are validated at definition (lowercase URL-safe segments, present in every locale,
no collision per locale, aliases never shadow a route).

A request is public only when SvelteKit serves it with the matched public pattern: `routePolicy(routes, event)` compares
`event.route.id` (route groups ignored) and treats an unknown route as private, `seo()` takes the load event, and
`publicRedirect` takes `route`. `reroute` maps aliases too. Dot segments are never public, and the sitemap and
`llms.txt` check every URL they emit. `slugMapCheck` reports a public pattern that covers a reserved private path
through a dynamic segment. Overlapping public patterns are matched to the route that served the request, and in
SvelteKit's route order without one; a matcher pattern ranking before an overlapping public pattern is refused.
`reroute` and `localizedPath` handle routes without a literal first segment (`/[page]`). `sitemapHandler` takes
`reserved`. `reportWebVitals` takes an `include(path)` filter. `llmsHandler` answers 404 outside `llmsPaths`.

### @tasselli/sveltekit-bff

- `createHandle` renders a public route from its URL alone: the locale is the URL prefix, the zone the configured
  default, no cookie or `Accept-Language` is read, and `Vary` carries neither. A public response without its own
  `Cache-Control` gets `publicCacheControl` (default `private, max-age=60`) instead of `private, no-store`; a public
  response that sets a cookie, and every public 4xx and 5xx, stays `private, no-store`.
- In a localized table the handle answers the public redirects: an unprefixed public path (307, `Cache-Control:
  private, no-cache`, `Vary: Accept-Language, Cookie`) and a previous slug (308, cacheable), each only when the route
  serving the request is the public pattern.
- `pageMarkup(event, { visibility })`: on a public route the event is a view of the URL alone (no cookies, request
  headers or platform). With Paraglide, a public route's middleware gets the request without `Cookie` and
  `Accept-Language`, and an answer of the middleware itself is `private, no-store` and varies on both.
- A public response with a CSP nonce and a shared-cacheable `Cache-Control` is sent `private, no-store` and logged.
- The 421, 503 and 500 answers the handle produces itself are `noindex` on every path, public ones included.
- `/ceremonies`: `emailConfirmation({ path, token?, password?, answer? })` and `emailConfirmationOperation` serve the
  confirmation of an emailed link through a product route on Tasselli's one-time intents, with a strict token pattern
  and an optional password field; `linkPageHeaders` for the page the link opens. A ceremony entry gains `refusal`: a
  `write` whose upstream 400, 409, 410 and 422, and a field that fails its pattern, all answer that one code with
  status 400 and no params, so the browser cannot tell an unknown, tampered, expired or used token apart;
  `Authentication.Conflict`, `Authentication.PasswordWriteRefused` and `Authentication.PasswordPolicy` keep their
  meaning. A `write` answered with 204 passes no value whatever its `answer` lists (it answered 502 before).
- `/ceremonies`: `field.password(maxBytes = 4096)`, a new password measured in JSON-encoded UTF-8 bytes; over it the BFF
  answers 422 `Bff.PasswordTooLong` with `params.field`, so a body never reaches Tasselli's 8 KB limit. Used by
  `/password-reset/complete`, `/password/change` (`newPassword`) and `emailConfirmation({ password })`; a longer new
  password there answered 400 `Bff.InvalidInput` before (over 4096 characters).
- `/session`: the authentication state takes only Tasselli 0.29's `AuthenticationStateV2`: `userId`, `session.id` and
  `actor.userId` must be lowercase "D" Guids, and a `null` actor or password is malformed (Tasselli omits them); any
  of these answers `unavailable` 502 `Bff.InvalidBackendResponse` like a version 1 state. `parseAuthenticationState`
  exposes the validation. New session (and `createBff`) options `stateCheck(identity)` (a check of the whole snapshot,
  for example the product profile against the subject) and `stateView(identity)` (a product view sent as `view` of
  the authenticated state; `AuthState<P, View>` in the presentation client); `preferredLocale` also receives the
  snapshot. With `stateCheck` or `stateProduct`, signed-in ceremonies read the state first and, while it is refused or malformed,
  answer the same 502 without any upstream call (sign-out still runs); a refused snapshot clears `elevatedUntil`,
  `preferredLocale`, `freshProof`, the held step-up proof and a factor enrollment under way. `SecurityPanel` lists no factor and offers no action
  without a person in the state.
- `/session`, `/elevation` (behavior change): a call that spends a step-up proof (`proof`, or any `headers`) is sent
  once. After a lapsed session the Kit refreshes and answers 409 `Bff.StepUpRequired` instead of repeating it with the
  same proof; a CSRF recovery does the same; a proof held under another binding is never sent. A lost `/elevate`
  answer is settled by reading the state (an open window lets the write go) instead of a second exchange with the same
  proof. Held proofs record their binding (`stepUp.binding`; `holdProof` takes the event as an optional third
  argument). New `SessionRequestOptions` and `OneTimeProof` types.
- `/session`: a grant's `session.userId` and a legacy `{ userId, proof }` must be lowercase Guids, else 502 with the
  grant's cookies dropped. An expiry also drops a held proof and an enrollment under way, through the new
  `identityContextFields`; a sign-in keeps `preferredLocale` only for the subject last accepted. The context keeps
  that subject (`subject`) and `signIn` hooks receive it as `previousUserId`. While the state is refused the product
  state is withheld (`heldProduct`, pages read `initial()`); a refusal or an accepted state for another subject runs
  the `sessionExpired` hook first. New `onBindingChange` option (also on `createBff`) and `sealedContext({ cookies })`
  with `tasselliBridgeCookies` as the default set.
- `/context`: `namespacedStore(store, namespace)`, and per-module field lists `kitContextFields`,
  `sessionContextFields`, `csrfContextFields`, `elevationContextFields`, `ceremonyContextFields`.
- `/session`: the ceremony gate also runs when only `stateProduct` checks the state. A throwing `onBindingChange` is
  logged and the call goes on. `__proto__`, `constructor` and `prototype` are never kept as backend cookies. New
  optional `Session.renew`.
- `/ceremonies`: entries take `retry: 'idempotent'` (a lost answer runs again with the same Kit-random idempotency
  key, from the same binding only), `input` and `output` product adapters, `restrictions` and an `allow` policy
  (403 `Bff.SessionRestricted`, `Bff.OperationRefused`), `methods` and PUT or PATCH upstream methods,
  `endsSession: 'securityResetFinished'` and `shape`; the `refresh` kind; `ceremonyTable({ aliases })`;
  `createCeremonies` and `createBff` take `shapeState`. New types `CeremonyRestriction`, `CeremonyReply`,
  `CeremonyShaped`. The default table and answers are unchanged.
- `/ceremonies` (consumer-facing type change): `CeremonyKind` gains `refresh` and `CeremonyEntry.method` gains `PUT`
  and `PATCH`. Code that writes entries is unaffected; code that reads entries with an exhaustive `switch` (a `never`
  check) meets the new cases at compile time. The runtime and the default table are unchanged.
- `/ceremonies` (OIDC): each flow keeps the bridge cookies its begin set and drops them when a new begin supersedes it,
  when it finishes, on cancel and on expiry, so two flows never share the jar; `oidcBegin({ returnPath })` returns a
  flow to its own local page. The contract suite covers Google- and Microsoft-profile flows with a synthetic provider:
  mixing, replay, forged state, denial and cancel.
- `/ceremonies` (OIDC purposes): `oidcBegin({ purpose: 'login' | 'link' | 'reauthenticate' })`, and the flow's
  outcome reaches the return page once as `oidc` of `getState` (`OidcOutcome`, `OidcPurpose`; a callback without its
  flow sets none); the presentation `AuthState` types it, and `operation()` sends PUT and PATCH; link and
  reauthentication failures no longer set `flowError`. Ending a flow by a sign-in drops its bridge cookies, and flow
  cookies follow the strategy's new optional `isBridgeCookie` (the configured `sealedContext` cookie set).
  `identityContextFields` and `ceremonyContextFields` gain `oidcOutcome`.
- `/transport`: `requireIdempotent` makes a call with an `idempotencyKey` fail with 503 `Bff.InvalidConfiguration`,
  sending nothing, when the matched route is not idempotent; retried ceremonies set it.
- `/testing`: `tasselliTestUserId`; `tasselliAuthenticationState` and `tasselliSessionInfo` write it as `userId`
  instead of `'u1'`.
- `/links` (new, Workers-safe, no imports): `buildLink` (an absolute fragment link on the configured origin),
  `tasselliLinkToken` (the canonical one-time intent token), `base64UrlToken(length)` and `linkPageHeaders`, which
  `/ceremonies` re-exports.
- Behavior change: `/password-reset/complete` and `/login/email-link/complete` take only a token that matches
  `tasselliLinkToken`. Tasselli 0.29 answers a token with set unused base64url bits with a 500; the Kit now refuses it
  first: the reset with its new uniform refusal, 400 `Authentication.InvalidProof`, the email login with 400
  `Bff.InvalidInput`. Any other upstream refusal of the reset completion in 400, 409, 410 or 422 that is not one of
  the three codes above now reads `Authentication.InvalidProof`; Tasselli sends none.
- Breaking (`/ceremonies`): `getState` answers HTTP 502 for a state the Kit refuses (`Bff.InvalidBackendResponse`: a
  malformed or version 1 state, a subject or actor that is not a lowercase Guid, a snapshot `stateProduct` or
  `stateCheck` refuses). The body is the redacted `unavailable` state with `csrf`, plus the error envelope's `code`
  and `source`; it never carries an identity, a view or the OIDC outcome, and `shapeState` never sees it. Every other
  unavailable state (429, 5xx, an unreachable backend) keeps its 200 answer. The presentation `client.state()`
  resolves that 502 as the `unavailable` state and keeps its token, so sign-out still runs; any other 502 throws.
  Operation answers and `cancel` keep their embedded state as before.
- `/ceremonies` (product OIDC bridges): `oidcBegin({ prepare })` asks a product prepare route for a continuation,
  keeps it server-side with the binding digest and sends it to the begin route; the callback keeps such a flow for
  `oidc.continuationLifetimeMs` (15 minutes) and reports `next: 'resume'` in its outcome; the new `oidc-resume` kind
  (`oidcResume`) and `flowContinuation` on anonymous login steps and writes carry the held continuation, refused with
  409 `Bff.FlowExpired` without a returned flow (or out of order: the resume first, the registration entries only after
  `registration-required`) and `Bff.BindingChanged` under another binding. A callback for a flow that already came
  back reaches no backend; bridge cookies of the prepare and begin answers leave with the flow. A resume answers a
  sign-in through the session, or only its `status`, holding any valid proof; a `null` proof reads as absent outside
  `oidcResume({ proofStatuses })` (default `reauthenticated`, the statuses that need one), and `registration-required`
  refuses any proof it names. The presentation `OidcOutcome` gains `next`.
  `CeremonyKind` gains `oidc-resume`.
- `/providers`: `localProvider({ id, origin, allowLoopback: true })` for a synthetic provider on the loopback address;
  only that origin is accepted, `providerRegistry` refuses any other `localOrigin`, and the policy of every other
  provider is unchanged.
- `/hooks`: `createHandle({ presentation: { account: true } })` and `adoptAccountPresentation(event, { locale,
  timeZone })` let the account language found during loads decide the same SSR render (`lang`, zone placeholder,
  `Content-Language`, `x-resolved-*`); the session's state read adopts `preferredLocale` by itself. Private routes
  only; off by default. `HandleLocals` gains `adoptPresentation`.
- `/transport`: route-scoped conditional reads. `RouteMatcher.conditional`, `UpstreamOptions.ifNoneMatch` (one
  validated entity tag) and `session.call(..., { ifNoneMatch })` send `If-None-Match`; a bodyless 304 to that call
  answers `status: 304` with no data, and `UpstreamResult.etag` reports a well-formed ETag. A validator elsewhere
  answers 503 `Bff.InvalidConfiguration` and sends nothing; a malformed one 400 `Bff.InvalidInput`; any other 304
  stays 502. Conditional request headers are now Kit-owned, so `extraHeaders` cannot set them.
- `/transport` (breaking): an answer with only one of `x-resolved-locale` and `x-resolved-timezone` now answers 502
  `Bff.InvalidBackendResponse`; neither or both, each valid, pass. `UpstreamOptions.parse` (and `session.call(...,
  { parse })`) is a typed projection of a success body, refused as a redacted 502. `AppError.retryAt` and the error
  body's `retryAt` carry the exact Retry-After deadline (at most a day) beside the capped `retryAfterSeconds`; the
  state read, `currentAuth` and the ceremonies keep it.
- `/transport`, `/ceremonies`, presentation `/client`: `RouteMatcher.errorUserId` and `CeremonyEntry.errorUserId`
  keep the top-level `userId` of a bulk refusal as a canonical lowercase Guid (`AppError.userId`, the error body's
  `userId`, `AppRequestError.userId`); other spellings, routes and members are dropped.
- `/ceremonies`: `cancel` takes an optional JSON body `{ "session": "<session id>" }` that scopes it to that session:
  it drops the flow, the enrollment and the step-up proof only while the state names that session, and otherwise
  answers 200 with the current state and drops nothing. An empty body or `{}` cancels as before; any other body
  answers 400 `Bff.InvalidInput` (415 `Bff.JsonRequired` when it is not JSON) and drops nothing.
- `/ceremonies`: `passkeyIdentifierLogin` serves a passkey sign-in for a person named first
  (`/login/passkey/identifier` and its completion): a product begin answers Tasselli's options for that subject, with
  `allowCredentials`, so a non-resident passkey signs in. Its challenge has a kind of its own; a product continuation
  stays server-side (entry fields `within`, `holdsContinuation`, `usesContinuation`). The discoverable `/login/passkey`
  is unchanged.
- `/ceremonies` (breaking for direct callers): a signed-in state names its backend binding (`binding`, opaque,
  renewed with the binding), and a scoped `cancel` needs `{ "session", "binding" }`: it drops anything only while both
  are current, so a new binding under the same session keeps its work. A `{ "session" }` body without `binding` now
  answers 400 `Bff.InvalidInput` and drops nothing. An empty body or `{}` keeps its meaning.
- `/ceremonies`: `CeremonyEntry.factor` names the second-factor method of a step with the continuation (set on the
  Tasselli TOTP, recovery and passkey presets). A pending login that does not offer it answers 400
  `Bff.MethodNotOffered` before any receipt, held step id or upstream call. A second-factor step keeps one backend
  `requestId` per pending login, operation and (for a passkey) held challenge, across edited bodies: an edited code
  after a lost answer, a 5xx or 409 `Authentication.Conflict` goes out under the id of the first send, so Tasselli
  replays that send's outcome instead of refusing a continuation it already spent. A refusal, a new pending login
  or a new challenge starts a new id, and so does a switch of method, which is a new attempt rather than a retry; a
  refused edited code keeps the pending login. Breaking for product entries: an entry with `continuation` must name
  its `factor` (`ceremonyTable` refuses it otherwise; a table built some other way answers 503
  `Bff.InvalidConfiguration` for it and sends nothing).
- `/elevation`, `/ceremonies`: `stepUpWrite(..., { keepInvalidProof: true })` and `CeremonyEntry.keepInvalidProof`
  (a step-up write or start) answer the backend's definitive refusal of the proof sent in the step-up header, 400
  `Authentication.InvalidProof`, as it is instead of 409 `Bff.StepUpRequired`. The proof is dropped and never sent
  again; a write without a held proof, a refused elevate and every other refusal still answer 409. Off by default.
- `/ceremonies`: `CeremonyEntry.alternatives` names the challenges the other methods of a completion's step hold
  (`['step-up-passkey']` on `/step-up/totp/complete`). While one of them is live under the binding that started it,
  the completion answers 400 `Bff.ChallengeMethodMismatch` before any receipt or upstream call and the challenge stays
  for its own completion; anything else answers 409 `Bff.ChallengeExpired` as before. A start now keeps a keyed digest
  of its binding with the held challenge. It needs a session strategy with `binding()`: `createCeremonies` refuses a
  table with `alternatives` without one, and a binding that reads as none (a signed-out browser) answers 409
  `Bff.ChallengeExpired` before any upstream call. Unset by default.
- `/ceremonies`: a step-up completion (`proof`, or one with `alternatives`) under a strategy with `binding()` checks
  its own held challenge's binding: a challenge started under another binding of the same session, held without one,
  or with no current binding to match answers 409 `Bff.ChallengeExpired` and sends nothing, where the completion was
  sent and the backend refused it (400 `Authentication.InvalidProof`). A strategy without `binding()` is unchanged.
- `/ceremonies`: a signed-in completion checks its held challenge (another method's, missing, expired, or under another
  binding) before the state read and the receipt, so such a refusal makes no upstream request even with a state check
  or a policy. A browser without a session credential answers as before, with no upstream request: a policy's 401
  `Bff.SignInRequired`, otherwise 409 `Bff.ChallengeExpired`. A request id with a receipt still answers from it, and
  an admitted completion still passes the state and policy checks before it is sent.
- `/ceremonies`: `CeremonyEntry.stateless` on a signed-in one-time write (recovery codes) answers `state: null`: the
  committed answer reaches the browser with no state read after it. The checks before the send and the value-less
  receipt are unchanged. Off by default.
- `/transport`: a 401 `Authentication.AttemptsExceeded` from the backend (an authentication lockout) keeps its
  `Retry-After` as a 429 or 503 does: `retryAfterSeconds` (capped at 300) and `retryAt` on the `AppError`, and
  `Retry-After` and both members on the `errorResponse` answer, with the same delta-seconds check. Any other 401 still
  drops it, a 429 or 503 keeps it as before, and every other status never carries it, whatever the code. The status
  and the rest of the body are unchanged.
- `/context`: the parallel server loads of one request from a new browser share one context id. The layer mints it
  once per request (per SvelteKit cookie jar, which every load's copy of the event shares) before its first `await`,
  so the loads queue behind each other and `csrfToken` hands out one token, for the id the cookie names; the first
  write of a new browser was refused with 403 `Bff.CsrfRejected` when the page's token belonged to an id whose cookie
  another load overwrote. A call that waited behind a rotation of the same request opens the rotated id, and a
  token for the id before the rotation is refused there. Requests that carry the cookie keep its id unless a call of
  the same request rotates it; separate requests are unchanged; the cookie is still set only by `csrfToken` or a
  write. The id is kept per `cookies` object: a caller outside SvelteKit must not reuse one `cookies` object across
  requests.
  `fixtures/node-app` gains a sign-in page with three server loads and `tests/sign-in.spec.ts`, served over https
  through a test-only TLS front (`tls-front.mjs`, which needs `openssl`).

Migration note: a product that calls `/cancel` itself with `{ "session" }` adds the `binding` of the state it read
before its begin (`{ session, binding }`); a session-only body is now refused with 400 `Bff.InvalidInput` and drops
nothing. A product that shapes the state keeps `binding` in it. A product second-factor entry with `continuation`
adds `factor: 'totp' | 'recovery' | 'passkey'`, and a product that refused an unoffered method with its own code maps
`Bff.MethodNotOffered`. A product that reads `/api/state` with its own fetch treats a 502 whose body has `status:
'unavailable'` as the refused state (keep its `csrf`), or uses `client.state()`. A backend that sends `x-resolved-locale`
without `x-resolved-timezone`, or the reverse, now gets 502 `Bff.InvalidBackendResponse` on every call: send both
(Tasselli 0.29 does) or neither. An `extraHeaders` hook that set `If-None-Match`, `If-Match`, `If-Modified-Since`,
`If-Unmodified-Since` or `If-Range` now throws `TypeError` at send time: declare the route `conditional: true` and pass
`ifNoneMatch` instead; write preconditions have no replacement yet. A route declared public no longer sees the locale cookie, the zone cookie or `Accept-Language`; give such
a page its locale in the URL (`defineRoutes({ localized })`) or leave it private. Declare each public pattern as the id
of the route that serves it, matcher included (`/items/[id=int]`), and pass the request or load event to `routePolicy`,
not `event.url`. Unit tests that build events with `requestEvent` set `routeId` for a public page.

### @tasselli/sveltekit-tools

- `/seo-checks`: `createSiteClient`, `parsePage`, `checkPublicPage`, `checkPrivateResponse`, `checkNoCookie`,
  `checkNoLeak`, `checkRobotsTxt`, `parseSitemap`, `checkSitemap`, `checkHreflangReciprocity`, `crawl`,
  `checkReachable`, `checkRedirects` (with a `status` per redirect, default 308), `findSsrDisabledPublicRoutes`, `checkPerformanceBudgets`, `checkLighthousePublic`, `checkLighthousePrivate`,
  `runLighthouse`, `expectNoProblems`.
- `/seo-checks/playwright`: `test` with the `audit` fixture and the `lighthouseArgs` option, `lighthouseAvailable`.
- Optional peers: `@playwright/test`, `lighthouse`.

### Repository

- `fixtures/public-site`: an adapter-node public site (translated slugs, alias redirect, JSON-LD, sitemap, robots.txt,
  llms.txt, CSP `script-src 'self'`, field metrics) with the Playwright specs behind `npm run test:seo`: the leak and
  cookie tests, the private-by-default checks, a JavaScript-free crawl and render, and Lighthouse budgets.
- CI runs the fixture build in the matrix job and the SEO checks in a separate Ubuntu job on Node 24.
- Dev dependencies: `lighthouse` 12.8.2, `@playwright/test` 1.65.1, `web-vitals` 6.2.3.
- `fixtures/ui-site`: a Vite and Svelte page built against the UI package's `dist`, with the Playwright specs behind
  `npm run test:ui` (Chromium): modal behavior, the shift skip with real key events, touch, reduced motion and forced
  colors. CI builds it in the matrix job and runs the specs in a separate Ubuntu job on Node 24.
- Vitest runs three projects: `unit` (Node; the Workers-safe files also run in workerd), `ssr` (the components rendered
  on the server, `*.ssr.test.ts`) and `components` (jsdom, `*.component.test.ts`). `check-dist` accepts a stylesheet or a
  JSON file as a package export.
- Dev dependencies: `jsdom` 29.1.1, `@testing-library/svelte` 5.4.2, `@testing-library/dom` 10.4.2,
  `@testing-library/user-event` 14.6.13.
- `@tasselli/sveltekit-ui`: `captureLinkToken` paths ignore a trailing slash and accept a function
  (`LinkPath`), for `paths.base`, `trailingSlash` and locale prefixes; `LinkPassword` keeps the link after
  `Bff.PasswordTooLong` (`kit.error.password_too_long`).
- `npm run test:browser`: the emailed-link pages of the built node fixture in Chromium, with JavaScript off and on;
  CI runs it in the `ui` job. The contract host maps Tasselli's email login link, and the contract test runs it.
- `@tasselli/sveltekit-ui`, behavior change: `AuthFlow`'s `reset-complete` screen ends after 409
  `Authentication.PasswordWriteRefused` (code and password cleared, no form, new instructions offered, key
  `kit.auth.reset_refused`) instead of keeping the form; `ceremonyErrorMessage` gains words for
  `Authentication.PasswordPolicy` and `Authentication.PasswordWriteRefused`.
- `fixtures/node-app` serves the email confirmation page, its operation and `captureLinkToken` from a real SvelteKit
  build, and its smoke test checks what a script-free visit gets; the fixture depends on the UI workspace package.
- The contract host restores `Tasselli.*` from nuget.org, so `npm run test:contract` and the CI job need no package
  credential; `TASSELLI_FEED` names a feed URL (a prerelease on GitHub Packages, with `TASSELLI_FEED_TOKEN`) or a
  local folder instead; the feed token reaches no child environment and its generated config is removed on an
  interrupt too. The host gains a product sign-up on one-time intents with a synthetic outbox (confirmation, resend,
  a 204 registration with a password) and Tasselli's password reset for a second seeded person with a product write
  participant that can refuse; the contract test covers them.

## 0.1.0 (unreleased)

Written against Foundation 0.28.0; session routes need 0.26.0, the step-up header 0.25.0.

### @fabricatorsltd/tasselli-sveltekit-bff

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/session` | Workers-safe | `createSession` (`upstream`, `ensureBinding`, `refresh`, `authenticatedUpstream`, `call`, `establishSession`, `completeSession`, `readState`, `currentAuth`, `signOut`, `revokeAll`, `revokeOthers`, `admitWrite`, `endSession`), `sealedContext`, `foundationSessionPaths`, `envelopeValue`, `sessionLapsed`, the `SessionStrategy` port |
| `/csrf` | Workers-safe | `foundationSession`, the `CsrfStrategy` port |
| `/elevation` | Workers-safe | `createElevation` (`elevate`, `stepUpWrite`, `holdProof`, `revokeAll`, `revokeOthers`), `elevation`, `proofHeader`, `foundationStepUpHeader` |
| `/testing` | Workers-safe | Foundation session fixtures (`foundationSessionResponse`, `foundationSessionErrorResponse`, `foundationCookie`, `foundationCookieDeletion`, `foundationGrantCookies`, `foundationSessionContext`, `foundationSessionGrant`, `foundationSessionInfo`, `foundationLoginSignedIn`, `foundationLoginSecondFactor`, `foundationAuthenticationState`, `foundationSessionErrorStatus`), `assertSignInIsolation` |
| `/ceremonies` | Workers-safe (needs a context store) | `createCeremonies` (`operation`, `getState`, `navigate`, `oidcCallback`, `cancel`), `ceremonyTable`, `foundationCeremonies`, `oidcBegin`, `field` |
| `.` (root) | Workers-safe | `createBff` |

The session functions are built by `createSession` around the context layer, the transport options and the strategies,
instead of being exported from `/transport`; `createSession` registers the strategy's routes. The CSRF strategies live
in `/csrf`. The step-up header defaults to Foundation's `X-Fabricators-Step-Up`
(renamable, or `null` to fail closed). `UpstreamOptions.onResponse` lets strategies read the headers of every answer,
error answers included. `KitContext` gains `authReturnExpiresAt` (30 minutes). New codes: `Bff.SessionExpired` and
`Bff.SignInRequired` (401), `Bff.CsrfRejected` (403), `Bff.LoginExpired` and `Bff.StepUpRequired` (409).
`foundationContract.version` is `0.28.0`. `admitWrite` checks browser writes to BFF routes (exact Origin,
`Sec-Fetch-Site`, the CSRF header named by `clientHeaders.csrf`, default `X-App-CSRF`). A held proof reaches
revocation only through `revokeAll` and `revokeOthers` of `/elevation`. `createTransport` refuses `set-cookie` in
`responseHeaders`.

The context layer stores a context only when it changed and sets the cookie of a new browser only then, or when its
CSRF token is handed out. The synchronizer token is no longer stored: `KitContext.csrf` is gone and
`ContextLayer.csrfToken(event, context)` derives it as an HMAC of the browser id under a subkey of the state key, so
a state read stores nothing and every rotation changes the token. `KitContext` gains `loginStep`, `requestSalt` and `bindingId` (the binding a receipt is checked against, kept when a
refresh reseals the client cookie).
The layer renews the lifetime on rotation and makes the context cookie a browser-session cookie while a
backend cookie has no expiry; `ContextLayer.matchesCsrf` is new. The file store walks its whole directory when it
prunes, keeps an instance token in its lock, takes over the lock of its own process id after a crash, replaces a
stale lock with `replaceStale` (an unreadable one once it is 10 seconds old), makes an existing directory private,
allows one store per real directory in a process and adds `close()`. `readState` leaves tenants out of the Kit
state, asks the backend nothing without a session cookie and reads the product's saved language only through the
`preferredLocale` hook.

The ceremonies serve the Foundation 0.28 identity routes as BFF operations from a table that products restrict and
extend; every Foundation ceremony is on by default. Writes are admitted (Origin, `Sec-Fetch-Site`, `X-App-CSRF`,
JSON, 64 KB, allowlisted fields, `X-App-Request-ID`) and leave receipts (`Bff.RequestConflict`,
`Bff.OutcomeUnknown`, `Bff.OneTimeResponseAlreadyDelivered`, `Bff.BindingChanged`). Answers are
`{ state, value }`; the state adds the synchronizer token `csrf` and `flowError`. A login step keeps its backend
request id in `loginStep` and runs again with it when its outcome is unknown; receipt and step digests are HMACs under
a per-context salt. New codes: `Bff.InvalidInput`,
`Bff.InvalidRequestId` (400), `Bff.MethodNotAllowed` (405), `Bff.FlowExpired`, `Bff.ChallengeExpired`,
`Bff.ProviderUnavailable` (409), `Bff.InputTooLarge` (413), `Bff.JsonRequired` (415), `Bff.OidcCallbackRejected`
(502). `createBff` composes the context layer, the session, step-up and the ceremonies and registers the ceremony
routes. `SessionStrategy` gains the optional `binding`, implemented by `sealedContext`.

Breaking: a backend redirect (3xx) now fails with 502 `Bff.InvalidBackendResponse` unless its route matcher sets
`redirect: true`, before any strategy reads its cookies; then `UpstreamResult.location` carries the raw `Location`. `UpstreamOptions.onError` lets strategies
read the body of a failure answer.

### @fabricatorsltd/tasselli-sveltekit-presentation

`/client` adds `AuthState`, `AuthIdentity`, `OperationAnswer`, `SecondFactorMethod`, and `state()` and `operation()`
on the client; `operation` keeps its request id across a network failure, a cut-off answer or a 5xx and ends it on a
4xx or a success.
`outcomeUnknown` is also true for 409 `Bff.OutcomeUnknown`.

### Known limits

- No shared or Workers-compatible context store; the session, ceremonies and step-up need the Node sealed-file store
  on one process.
- No per-browser rate limit in the BFF; context records created by deliberate CSRF token reads are bounded by pruning.
- Apple's OIDC `form_post` callback is untested against SvelteKit's `csrf.trustedOrigins`.

## 0.1.0-pre.4 (unreleased)

### @fabricatorsltd/tasselli-sveltekit-bff

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/transport` | Workers-safe | `createTransport`, `errorResponse`, `AppError`, `foundationHeaders`, `defaultResponseHeaders` |
| `/providers` | Workers-safe | `google`, `microsoft`, `apple`, `defineProvider`, `providerRegistry` |
| `/input` | Workers-safe | `fromRequestInput`, `requestState`, `quietEvent` |
| `/hooks` | Workers-safe | `createHandle`, `createHandleError`, `securityHeaders` |

`BffConfigurationError` now extends `AppError`. The transport takes a send port and route matchers; the session-bound
parts of the `/transport` API (`ensureBinding`, `refresh`, `authenticatedUpstream`, `call`, `currentAuth`)
arrive with the session strategies. `createHandle` adds `hostCheck: 'url'` for Cloudflare Workers, page placeholders
`%kit.lang%`, `%kit.timezone%`, `%kit.robots%`, `%kit.attributes%`, `%kit.head%`, and does no response
compression. `fromRequestInput` takes the not-found message as an option; `requestState` wraps any per-request read.
`createHandleError` puts the trace id in `traceId`, leaving `App.Error` fields such as `id` to the product.
`createBff` is not built yet. `/providers` does not feed upstream OIDC routes yet; that arrives with the ceremonies.
`hostCheck` defaults to `'header'`; sub-requests from `event.fetch` skip the check. The runtime lint accepts the
global `fetch` only on lines marked `kit-allow-global-fetch` (the default send port and the browser client). Depends
on `@fabricatorsltd/tasselli-sveltekit-seo` for the policy.

### @fabricatorsltd/tasselli-sveltekit-presentation

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/client` | Workers-safe (browser) | `createClient`, `AppRequestError`, `requestError`, `traceCode`, `errorReference` |

`AuthState` describes the session state.

### @fabricatorsltd/tasselli-sveltekit-tools

Adds `hardenDevServer`, `redactQuery`, `acquireInstance` and `InstanceLockError`.

## 0.1.0-pre.3 (unreleased)

Breaking: every package is renamed from `@fabricatorsltd/sveltekit-*` to `@fabricatorsltd/tasselli-sveltekit-*`, and
the tools CLI from `sveltekit-tools` to `tasselli-sveltekit-tools` (options file
`tasselli-sveltekit-tools.config.js`). No earlier version was published.

### @fabricatorsltd/tasselli-sveltekit-seo

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/policy` | Workers-safe | `defineRoutes`, `routePolicy`, `robotsHeaders`, `robotsMeta`, `robotsDirective` |
| `/robots` | Workers-safe | `robotsHandler`, `robotsTxt`, `aiAgents` (checked 2026-11-20), `defaultAiCrawlers` |

Every route is private unless declared public; the API base (`/api`, option `apiBase`) is always private, and paths
are decoded as SvelteKit decodes them before matching. `routePolicy` takes the route
table as its first argument; `localized` takes `{ locales }` instead of `true`; `robotsMeta`, `robotsDirective`,
`robotsTxt` and `defaultAiCrawlers` are additions.
General search crawlers (Googlebot, Applebot) are not in `aiAgents`: they follow the `*` group, so the `search`
category cannot remove a site from web search.

## 0.1.0-pre.2 (unreleased)

### @fabricatorsltd/tasselli-sveltekit-tools

Build time only (Node, dev dependency). Peer dependencies: `svelte`, `vite`.

| Export | Surface |
| --- | --- |
| `.` | `requireMessages`, `checkCatalogs`, `checkCatalogDirectory`, `placeholders`, `findUncataloguedText`, `findUncataloguedTextInSource`, `textGuardDefaults`, `wordLists` |
| bin | `tasselli-sveltekit-tools text`, `tasselli-sveltekit-tools catalogs`, options from `tasselli-sveltekit-tools.config.js` |

`checkCatalogs` requires the same keys in every locale (no partial locales). Compared with the catalog rules it was
extracted from, keys may contain upper-case letters and there are no size limits (file size, key count, message
length, variants). `findUncataloguedText` reports text in
any language; word lists (`it` built in) only add a heuristic for other script strings.

## 0.1.0-pre.1 (unreleased)

First prerelease. Every export condition (`types`, `svelte`, `default`) points at the built
`dist`; the TypeScript source ships alongside for source maps.

### @fabricatorsltd/tasselli-sveltekit-presentation

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/time` | Workers-safe | `parseInstant`, `isInstant`, `compareInstants`, `formatInstant`, `formatTime`, `formatDay`, `formatWallClock`, `formatUtc`, `isTimeZoneId`, `browserTimeZone`, `usePresentation`, `defaultPresentation`, `dateTimeStyle`, `timeStyle` |
| `/locale` | Workers-safe | `chosenLocale`, `syncLocaleCookie`, `localeToApply`, `localeSwitchKey`, `localeCookieDefaults` |
| `/presentation` | Workers-safe | `presentationFor`, `presentationSettingsIssues`, `assertPresentationSettings`, `InvalidPresentationSettings` |

Foundation wire range: presentation `>=0.22.0` (`x-locale`, `x-timezone`).

### @fabricatorsltd/tasselli-sveltekit-bff

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/config` | Workers-safe | `defineBffConfig`, `bffConfigFromBindings`, `BffConfigurationError` |
| `/config/node` | Node-only | `bffConfigFromEnv` |
| `/trace` | Workers-safe | `traceFromRequest`, `childTraceparent`, `visibleTraceId`, `quietly`, `isTraceId` |
| `/testing` | Workers-safe | `requestEvent`, `fakeSend`, `foundationContract`, `foundationErrorBody`, `foundationErrorResponse`, `foundationSuccessResponse`, `errorType` |

`bffConfigFromBindings` takes a required `bindings` reader: SvelteKit 3 on Cloudflare no longer sets `event.platform`,
so hosts pass `bindings: () => env` with `env` from `cloudflare:workers`.
`traceFromRequest` is async because it hashes `cf-ray` with Web Crypto.

Foundation wire ranges: trace `>=0.22.0` (`traceparent`, `X-Fabricators-TraceId`), presentation `>=0.22.0`. The
`/testing` contract fixtures describe Foundation 0.27.0 and were written from its documentation and serializer
types, not captured from a running host.

### @fabricatorsltd/tasselli-sveltekit-tools, @fabricatorsltd/tasselli-sveltekit-seo

Placeholder packages are private until they expose a public API.
