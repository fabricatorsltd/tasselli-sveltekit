# Let tenants manage their outbound webhooks

Tasselli 0.37 sends signed webhooks to a tenant's endpoints (RFC 0013) and maps the routes through which a tenant
administrator manages them (`MapTasselliWebhooks`, from the packages `Tasselli.Webhooks.*`; a host before 0.37 answers 404 and the screen reports
it). The browser reaches them only through the BFF:
`createWebhooks` from `@tasselli/sveltekit-bff/webhooks` gives one route handler per route, each of which opens the
browser's context, asks the product which scope the request manages, calls the backend with the sealed session and
answers a body rebuilt from checked fields. `WebhookSubscriptions` from `@tasselli/sveltekit-ui/WebhookSubscriptions.svelte`
draws the list, the forms, the delivery log and the recovery on top of them.

A product that does not use webhooks changes nothing: the modules are imported only where they are used, and the BFF
accepts no webhook route until `webhookRoutes()` is in its routes. What the host decides (the types, who may manage a
scope, the limits, the destinations an endpoint may name, retention) is described in the backend's webhook guide.

## Set it up

The transport accepts only the upstream routes `createBff` was given. Add the webhook routes there, then create the
handlers. `scope` is required and has no default: it names the tenant from the product's server-side context.

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { createWebhooks, webhookRoutes } from '@tasselli/sveltekit-bff/webhooks';

export const bff = createBff({ config, store, product, routes: [...productRoutes, ...webhookRoutes()] });

export const webhooks = createWebhooks(bff, {
  // The tenant of the signed-in person. A scope the browser names (?scope=) is used only when this admits it.
  scope: (event, context) => context.product.tenantScope,
});
```

```ts
// src/routes/api/webhooks/types/+server.ts
export const GET = webhooks.types;
// src/routes/api/webhooks/subscriptions/+server.ts: GET list, POST create
export const GET = webhooks.list;
export const POST = webhooks.create;
// src/routes/api/webhooks/subscriptions/[id]/+server.ts: GET, PATCH, DELETE
export const GET = webhooks.get;
export const PATCH = webhooks.update;
export const DELETE = webhooks.remove;
// src/routes/api/webhooks/subscriptions/[id]/enable/+server.ts
export const POST = webhooks.enable;
// .../[id]/disable, .../[id]/secrets, .../[id]/test, .../[id]/verify, .../[id]/recover, .../[id]/recover-across-url-change
export const POST = webhooks.disable; // rotate, test, verify, recover and recoverAcrossUrlChange likewise
// src/routes/api/webhooks/subscriptions/[id]/secrets/[secretId]/+server.ts
export const DELETE = webhooks.expireSecret;
// src/routes/api/webhooks/subscriptions/[id]/deliveries/+server.ts
export const GET = webhooks.deliveries;
// src/routes/api/webhooks/deliveries/[id]/+server.ts
export const GET = webhooks.delivery;
// src/routes/api/webhooks/deliveries/[id]/redeliver/+server.ts
export const POST = webhooks.redeliver;
```

`createWebhooks` throws `TypeError` without a `scope` callback, for an `upstream` that is not a safe backend path, and for
a BFF whose routes do not include `webhookRoutes(upstream)`. `upstream` (default `/webhooks`) is the prefix the backend
passed to `MapTasselliWebhooks`; give the same value to `webhookRoutes`.

## Routes

Route parameters are `id` (a lowercase Guid; the delivery's for `delivery` and `redeliver`) and `secretId`. A scope the
callback refuses (null, malformed or under `tasselli:`) answers 404 `Bff.RouteRejected` before any backend call; the
host's `IWebhookAccess` then decides again, and a refusal there is 404 `Webhooks.NotFound`, the same as an unknown id.

| Handler | Method | Browser sends | Answer |
| --- | --- | --- | --- |
| `types` | GET | | 200 `{ types: [{ key, description, example, deprecated, replacedBy }] }` |
| `list` | GET | | 200 `{ subscriptions }` |
| `get` | GET | | 200 the subscription |
| `create` | POST | `{ url, types, allTypes, description? }` | 201 `{ subscription, secret: { id, value } }` |
| `update` | PATCH | `{ url, types, allTypes, description?, version }` | 200 the subscription |
| `enable`, `disable` | POST | `{ version }` | 200 the subscription |
| `remove` | DELETE | | 204 |
| `rotate` | POST | `{}` | 201 `{ secret: { id, value } }` |
| `expireSecret` | DELETE | | 204 |
| `test` | POST | `{}` | 202 `{ deliveryId }` |
| `verify` | POST | `{}` | 202 `{ deliveryId }`, the delivery of the challenge (see [Verify endpoints](#verify-endpoints)) |
| `recover`, `recoverAcrossUrlChange` | POST | `{ since }` (ISO 8601 with an offset) | 200 `{ inserted, reset, skipped, hasMore }` |
| `deliveries` | GET | `?state=&type=&after=&limit=` | 200 `{ items, nextAfter }` |
| `delivery` | GET | | 200 `{ delivery, attempts }` |
| `redeliver` | POST | `{}` | 202 `{}` |

A subscription is `{ id, url, types, allTypes, description, state, disabledReason, createdAt, urlChangedAt, failingSince,
pausedUntil, secrets: [{ id, createdAt, expiresAt }], version }`, with `state` `enabled` or `disabled` (and `unverified`, below), `disabledReason`
`person`, `failing` or `gone` (and `host` or `rejected`), and `description` `null` or at most 200 characters without a control or format character
(Unicode Cc or Cf). A delivery is `{ id, messageId, type, state, endReason, attempts, createdAt, nextDue,
lastClass, lastStatusCode, completedAt }` with `state` `pending`, `leased`, `delivered` or `failed`, `endReason`
`expired`, `disabled`, `urlChanged`, `attempted` or `unreadable` (and `refused`, `unconfirmed` or `collapsed`), and `lastClass` `delivered`, `gone`, `status`, `timeout`
or `unreachable`; an attempt is `{ number, at, class, statusCode, durationMilliseconds, excerpt }`. Every answer carries
`Cache-Control: private, no-store`, and each handler answers 404 `Bff.RouteRejected` for another method (a read also takes
a HEAD).

A host that verifies endpoints adds `verifiedAt` to the subscription: the time of the proof, or `null`. A host that does
not, and every Tasselli before 0.38.0, sends no `verifiedAt`, and the BFF leaves it out too:
the member being present is how the screen knows that verification is on. A `state`, `disabledReason` or `endReason` that
this Kit does not know, a short camelCase word from a newer Tasselli, reaches the browser as `unknown` instead of
answering 502; any other value is still refused.

An edit always sends the address: Tasselli answers `Webhooks.InvalidUrl` for a body without one, so a change of the
types alone sends the current address with them. `allTypes: true` needs `types: []`.

## What the BFF checks

Before any backend call:

- writes need the `Origin` of the public origin, no cross-site `Sec-Fetch-Site` and the context's CSRF token in the client
  CSRF header (403 `Bff.CsrfRejected`), and a browser without a backend session gets 401 `Bff.SignInRequired`;
- `id` and `secretId` are lowercase Guids; the delivery filters are `state` (`pending`, `leased`, `delivered`, `failed`),
  `type` (a type key), `after` (the cursor of the last page, `<digits>:<32 hex digits>`) and `limit` (1 to 100), each at
  most once; anything else answers 400 `Bff.InvalidInput`;
- bodies are JSON (415 `Bff.JsonRequired`), at most 8 KiB (413 `Bff.InputTooLarge`), and hold exactly the members of the
  route (400 `Bff.InvalidInput`); the address is a string of 1 to 2048 characters with no space or control character, the
  types are at most 100 type keys, the description at most 200 characters and `version` a whole number. Whether the
  address and the types are acceptable is Tasselli's decision: it answers `Webhooks.InvalidUrl` and
  `Webhooks.UnknownType` for what it refuses, and the BFF passes them on.

`Webhooks.*` codes pass to the browser with their status: `NotFound` 404, `InvalidUrl`, `UnknownType` and `Invalid` 400,
`LimitReached`, `Conflict` (a stale version, a recovery on a subscription that is not enabled, or a challenge for an
address that is already verified), `TestPending` (a test or a challenge is pending, or was created less than a minute ago),
`NotVerified` (a test for an address without a proof), `NotRedeliverable` and `LastSecret` 409. A backend answer outside the
shapes above answers 502 `Bff.InvalidBackendResponse` with nothing of the body.

## Verify endpoints

Needs Tasselli 0.38.0 (RFC 0015). With `VerifyEndpoints` on, a host sends events only to an address that
answered a challenge, and a new subscription is `unverified` until it does. The tenant installs the signing secret at the
endpoint, then presses "Verify": Tasselli queues a signed `tasselli.webhook.challenge` message, the endpoint answers 200
with the same value in a top-level `challenge` member, and the subscription becomes active. The guide of the backend has
the rules; the Kit adds this:

- `webhooks.verify` posts `{}` to the host's `verify` route and answers 202 `{ deliveryId }`. The result is not in that
  answer: it is the state of the challenge's delivery, which `webhooks.delivery` reads (`delivered` is a confirmation,
  `failed` with the end reason `unconfirmed` an answer without the echo, `attempted` any other answer).
- It is a plain write, as `test` is: the host maps it in the `Group`, not in `Changes`, so `stepUp` and `confirm` do not
  apply to it. The BFF checks the origin, the CSRF token, the session, the identifier and the empty body as for every
  other write, and answers 404 from the host while the option is off. `createWebhooks` does not check that the BFF accepts the route at
  creation, so a BFF whose `routes` predate this version still starts and answers 404 `Bff.RouteRejected` for it. Add `.../[id]/verify/+server.ts` before the host
  turns the option on.
- Update the Kit, the BFF first and then the screen, before the host uses any of the four controls of RFC 0015: the
  delivery gate (`IWebhookDeliveryGate`), `DisableOnStatus`, `CollapsePending()` or `VerifyEndpoints`. A BFF of Kit 0.8.0
  answers 502 for the whole list as soon as one subscription is `unverified` or was disabled with `host` or `rejected`, and
  for a page of the log that holds a delivery ended with `refused`, `unconfirmed` or `collapsed`. An older screen behind an
  updated BFF shows `unverified` as disabled.
- `verifiedAt` tells the screen: without it in the answer it never shows the button. Tasselli writes its answers with nulls
  in place, so a missing `verifiedAt` means the option is off; a proxy that drops null members from the answers would hide
  the button.

## Secrets

A signing secret reaches the browser once, in the answer of the write that made it (`create` and `rotate`), and is never
read again: a list or a read of a subscription holds the secrets' ids and times only. The BFF keeps no copy of it: the
handlers do not use the context, the receipts or the idempotency layer, they log the name of a failure and the trace id
and never a body, and the answer is `no-store`. The page keeps it only in the state of the dialog that shows it, which
forgets it when the dialog closes. An answer that was lost cannot be read again: rotate and show a new one.

## The screen

```svelte
<script lang="ts">
  import { untrack } from 'svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import WebhookSubscriptions from '@tasselli/sveltekit-ui/WebhookSubscriptions.svelte';
  import { createClient } from '@tasselli/sveltekit-presentation/client';

  let { data } = $props();
  // `data.auth` is the state the page was rendered with: the client writes for its person and for nobody else.
  const client = createClient({ state: untrack(() => data.auth) });
</script>

<UiProvider {client}>
  <WebhookSubscriptions />
</UiProvider>
```

The client [starts from the state of the page](presentation.md#start-from-the-state-of-the-page).

It reads `GET /api/webhooks/subscriptions` and `/api/webhooks/types` (`apiBase` is the provider's, default `/api`) and
writes through the client's `operation`, which sends the CSRF token and the methods `POST`, `PATCH` and `DELETE`.

- The list is a `DataTable` of the endpoints: name (the description, else the address without its query, which may carry a
  token), event count, state with why it is disabled and since when it fails or until when it is paused, and the
  actions. A row reads as one line on a narrow screen.
- "Add an endpoint" and "Edit" open a `Dialog` with the address, the description and the events (checkboxes from the
  catalog of types, a deprecated type says so and names its replacement, or "every event"). A refused address or type is
  explained in the dialog. An edit shows the secrets with their times and, when there is more than one, an "End now" for
  each, after a confirmation.
- The secret of an added endpoint and of a rotation is shown in a blocking `Dialog` with a `CopyValue`, and forgotten when
  it closes.
- "Disable", "New secret" and "Delete" ask first through a `ConfirmDialog` (delete as a danger action, with focus back on
  the heading); "Enable" runs at once. A stale version reads the list again. When a
  read after a refusal or a verification takes away the button or dialog of the row that had focus, focus goes to the row's
  "Disable" or "Enable", or to the heading when the row is gone.
- An address the host has not verified shows "Not verified" with what to do, and a "Verify" button; it has no "Send a
  test", which the host refuses, and it is not recovered. The button shows when the subscription has a `verifiedAt` that is
  `null` (also for an enabled one that predates the option, and a disabled one), never when the answer has none.
  Pressing it queues the challenge, says so in the status line, keeps the button disabled while the challenge is pending
  and reads the delivery every 2 seconds for about a minute. A confirmation reads the list again and says
  "Endpoint verified.". A refusal by the endpoint stays in the row, in words
  (the endpoint answered without the challenge, or did not accept the message), and the person can verify again, a minute
  after the last message at the earliest: a refused press keeps the text. After a minute with no result the row points to
  the log. An edit that leaves the address does not stop the wait; a new address does, and the dialog says that it must be
  verified. The challenge appears in the log as `tasselli.webhook.challenge` and is never offered for sending again.
- "Send a test" queues a ping and opens the log, where its result appears; "Log" opens the delivery log: a state filter,
  "Load more", the attempts of one delivery ("Details") and "Send again" for a delivered or failed delivery (never a ping,
  and not on a disabled endpoint). A delivery that ended `collapsed` is `delivered` because another delivery of the
  same event type, which the host marks as a signal, was answered with 2xx; it keeps the attempts and the last status it
  had, often none. The delivery that was answered does not carry the end reason.
- "Recover" picks a period (an hour, 24 hours, 7 days or 14 days) and queues what the endpoint missed and sends the failed
  ones again; "Include events that failed when the address changed" uses `recoverAcrossUrlChange`. The result is said in a
  status line, with a note when more events remain. A disabled endpoint is not recovered.

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's `client` | The presentation client. |
| `scope` | none | Sent as `?scope=`; the product's `scope` callback admits it or answers 404. Without it the callback picks. A change of it reads the new scope and closes what was open; an answer still awaited for the old one is dropped, and a write waiting on a verification is not sent. |
| `typeLabel(type)` | the type key | The name of an event type for the person, from the product's catalog. |
| `formatInstant` | the provider's, else `Intl` | Formats the times. |
| `headingLevel` | `2` | Level of the heading (2 to 5); the dialogs' sections are one below. |
| `onChange()` | none | Called after a write succeeded: an endpoint added, saved, switched, deleted or recovered, a test, a verification sent or confirmed, a secret made or ended. |
| `confirm` | `false` | The BFF confirms the changes (`confirm: true`, see [Action confirmation on the changes](#action-confirmation-on-the-changes)): add, edit, a new secret and a recovery across an address change go through a confirmable `ConfirmDialog`. |
| `hiddenActions` | none | The actions the screen leaves out, by the name of their handler: see [Hide actions](#hide-actions). |

## Hide actions

A host may not offer every action, or a product may offer some of them only to some people. `hiddenActions` names the ones
the screen leaves out:

```svelte
<WebhookSubscriptions hiddenActions={['recoverAcrossUrlChange', 'rotate', 'expireSecret']} />
<!-- A list to read, with its log. -->
<WebhookSubscriptions
  hiddenActions={['create', 'update', 'enable', 'disable', 'remove', 'rotate', 'test', 'verify', 'recover', 'redeliver']}
/>
```

The list names what to hide, not what to show: an action that a later version of the Kit adds is shown until you list it
too, so read the changelog when you update a screen that should stay a list to read.

**Hiding a button is not an authorization check.** It changes what the page draws, nothing else: whoever may use the
webhook routes can still send the request without the button. Who may do what is the host's decision (`IWebhookAccess`, and the
policies on the route groups). To withdraw an action from everybody, also leave its handler out of the product's
`+server.ts` files; `webhookRoutes()` stays whole, since `createWebhooks` requires it. Two things to watch there:

- an action that goes with another one has a route of its own: without "Edit" there is no "End now" either, but
  `expireSecret` still answers until its handler is left out too (`recoverAcrossUrlChange` with `recover`, and `redeliver`
  with `deliveries`, likewise);
- "Verify" reads its result through the `delivery` handler. Keep that one while `verify` is offered, also with the log
  hidden, or the screen waits a minute and never says that the endpoint was verified.

An action has the name of the `createWebhooks` handler that serves it (the type `WebhookAction`):

| Name | What is left out |
| --- | --- |
| `create` | "Add an endpoint" |
| `update` | "Edit", with its dialog, and so the list of secrets and "End now" |
| `enable`, `disable` | "Enable", "Disable" |
| `remove` | "Delete" |
| `rotate` | "New secret" |
| `expireSecret` | "End now" of each secret in the edit dialog |
| `test` | "Send a test" |
| `verify` | "Verify", which a host that does not verify endpoints never shows anyway |
| `recover` | "Recover", with its dialog, across an address change too |
| `recoverAcrossUrlChange` | "Include events that failed when the address changed" in that dialog |
| `deliveries` | "Log", with its dialog, and so the details and "Send again" |
| `redeliver` | "Send again" in the log |

Any other name is a type error, and hides nothing at run time. A hidden action is absent from the markup, not disabled, and so
is a dialog that nothing opens any more; the other buttons keep their order. With no button left in any row the table has no
actions column.

When an action becomes hidden while its dialog is open, the dialog of "Add" and "Edit", of a signing secret, of the log and
of the recovery stays until it closes, so a secret on screen is not lost. The confirmation of "Disable", "New secret",
"Delete" or "End now" goes away with its button (with `confirm`, the one of "New secret" stays, and so does the one of a
recovery with the address change). Focus then goes to the heading, or for "End now" to the heading of the secrets. When "Send
again", or the option of the address change, goes from its open dialog, focus goes to the dialog.

The texts follow what is left. With the log hidden, "Send a test" says that the message is queued and opens nothing, and a
verification that did not finish does not point to the log; with "Enable" hidden, the confirmation of "Disable" says that the
endpoint cannot be enabled again on this page; with "Verify" or "New secret" hidden, nothing asks for them. When the button
that takes focus after "Enable" or "Disable" is hidden, focus goes to the heading. The words for a refusal of the host
(`kit.webhooks.error_*`) stay the same, except `error_limit`: without both "Delete" and "End now" on the page
`error_limit_no_remove` takes its place, which gives no advice. A text of your own for `error_limit` stays, but
`kitMessagesIt` has both keys: over that catalog, replace both. Two more ask for an action: `error_last_secret` (a new
secret) and `error_not_verified` (the verification). Give your own through `errorMessage` if they do not fit.

## A step-up on the changes group

`MapTasselliWebhooks` returns two groups, and the routes that can send data to a new place (create, change the address
or the types, rotate, recover across an address change) are in `Changes`. A PATCH is in `Changes` even when it changes
the description only. A host that wants a recent verification for them puts a step-up on that group:

```csharp
WebhookRoutes routes = app.MapTasselliWebhooks("/webhooks", "tenant-admin", "webhooks");
routes.Changes.RequireTasselliAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2));
```

Tell the BFF with `stepUp: true`, and mount a [`StepUpDialog`](ceremonies-ui.md#stepupdialog) in the page with the
ceremonies that hold a proof (`/reauthentication/password`, `/step-up/totp`, `/step-up/passkey`):

```ts
export const webhooks = createWebhooks(bff, {
  scope: (event, context) => context.product.tenantScope,
  stepUp: true,
});
```

- `create`, `update`, `rotate` and `recoverAcrossUrlChange` go through the BFF's `elevation.stepUpWrite`. A held proof
  travels once, in the step-up header, so a route without an elevation window takes it too; a host that allows the
  window (`allowElevation: true`) also takes an open one, but a held proof is still sent and spent there. The host's
  refusal answers 409 `Bff.StepUpRequired`. A refusal before the step-up check (the group's rate limit or
  authorization policy) also spends the held proof, and the person verifies again. `createWebhooks` throws `TypeError`
  when the BFF's step-up strategy has no header (`elevation({ header: null })`).
- The scope is asked of the `scope` callback on every send, the step-up one included, and the body, the id and the
  query are checked as for any write before the held proof is touched. A refused scope or input leaves the proof unspent.
- The answer passes through as it does without a step-up: the secret of a create or a rotation is in that answer only,
  never in the sealed context, a receipt or a log.
- Every other route is a plain write, and leaves a held proof unsent and unspent.
- Without `stepUp` (the default) the four writes go as every other one, and a host refusal passes with its own code.
  Leave it off for a host without a step-up on `Changes`: a held proof would be spent for nothing.

The screen sends the same write once more after the step-up dialog answers: add and edit from their dialog, the
recovery across an address change from its dialog, a new secret from its confirmation. If the person does not verify, or
no step-up dialog is mounted, the dialog stays open and says that a verification is needed.

## Action confirmation on the changes

Tasselli 0.37 can also confirm each change with [action confirmation](ceremonies.md) (RFC 0001): the person sees what
the host says the write will touch, types a phrase when the host asks for one, meets the assurance the host names, and
the same request is sent again with a one-time ticket. The host declares it per route, each with its own action name
(never on `Changes`, where one name would land on four routes):

```csharp
WebhookRoutes routes = app.MapTasselliWebhooks("/webhooks", "tenant-admin", "webhooks");
routes.Create.RequireTasselliActionConfirmation("webhooks.create", ConfirmWebhookChange);
routes.Update.RequireTasselliActionConfirmation("webhooks.update", ConfirmWebhookChange);
routes.RotateSecret.RequireTasselliActionConfirmation("webhooks.rotate-secret", ConfirmWebhookChange);
routes.RecoverAcrossUrlChange.RequireTasselliActionConfirmation("webhooks.recover-across-url-change", ConfirmWebhookChange);
```

`ConfirmWebhookChange` is the policy of the Tasselli guide: it binds the scope and the body as sent to the ticket, and
resolves the target as the routes check it. Tell the BFF with `confirm: true`, put `actionConfirmation()` in the
ceremony table, and pass `confirm` to the screen:

```ts
export const bff = createBff({
  // ...
  routes: [...webhookRoutes()],
  ceremonies: ceremonyTable({ entries: { ...actionConfirmation() } }),
});
export const webhooks = createWebhooks(bff, {
  scope: (event, context) => context.product.tenantScope,
  confirm: true,
});
```

```svelte
<WebhookSubscriptions confirm />
```

- `create`, `update`, `rotate` and `recoverAcrossUrlChange` run as the ceremony table's `confirm` writes do, with the
  same machinery and under the same lock. The browser sends them with its request id. The first send asks the host for
  its guard (`X-Tasselli-Action-Expected`) when the browser asks with `confirmable`; a host whose state says it cannot
  challenge answers 409 `Bff.ActionConfirmationUnavailable`, and nothing is sent. The host's challenge is held in the
  sealed context and answered as 403 `Bff.ActionConfirmationRequired`, with what the host said but never its id. The
  action name is the host's: the screen reads it from the challenge.
- The verification is the table's `actionConfirmation()` entry: the ticket stays in the BFF. The challenge's assurance
  is met there, with a held step-up proof in the step-up header; the write itself carries only the ticket.
- The same request (the same request id, query and body) then goes once more with the ticket. The scope is asked of the
  `scope` callback on every send, and the method, the path with the subscription id, the query with the scope and the
  body as sent are bound to the request id: a repeat that changes any of them, or a callback that now names another
  scope, is 409 `Bff.RequestConflict` and reaches nothing upstream. The body goes upstream byte for byte as first sent.
- The ticket leaves the context before it is sent and is never sent twice. Any refusal after it went out ends the held
  write: the host spends the ticket before the service runs, so after `Webhooks.InvalidUrl`, `Webhooks.Conflict` or
  `Webhooks.LimitReached` the same request starts a new challenge.
- Nothing of the answer is kept. The receipt holds only the outcome: the same request after its answer went out is 409
  `Bff.OneTimeResponseAlreadyDelivered`, and after an answer lost on the way from the host 409 `Bff.OutcomeUnknown`; it
  is never sent again. A ticket the host finds already spent answers 409 `Bff.ActionAlreadyCompleted`. The secret of a
  create or a rotation is in its one answer, never in the sealed context, a receipt, a log or a cache.
- The host answers a scope the person may not manage, or an unknown id, with the empty 404 of its confirmation filter;
  the BFF reads it as 404 `Webhooks.NotFound`. The host challenges before it checks the body, so the BFF checks the
  body, the id and `since` before the first send, as it always does.
- `createWebhooks` throws `TypeError` for `confirm` with `stepUp` (on these routes the host's confirmation takes the
  step-up over), without `actionConfirmation()` in the table, and when the routes the BFF matches first for the four
  writes are not `confirmable` (`webhookRoutes` marks them so).
- Without `confirm` (the default) nothing changes: no request id is needed, and no guard, ticket or key is sent.

With `confirm` the screen opens a confirmable `ConfirmDialog` for add and edit (after the form checks the input), for a
new secret and for a recovery across an address change. The dialog shows the host's challenge, verifies it (with the
provider's step-up dialog when the assurance asks for one) and sends the write again; the body and the scope are fixed
when the person asks. A host that cannot challenge keeps the classic confirmation. When the screen cannot tell the
outcome (`Bff.ActionAlreadyCompleted`, `Bff.OneTimeResponseAlreadyDelivered`, `Bff.OutcomeUnknown` or a lost answer),
it shows no secret, reads the list again and says so: a secret it did not receive is replaced by a rotation. A stale
version (`Webhooks.Conflict`) reads the list again, as without `confirm`. A `client` given to the screen must also serve
the dialog (`state`, and `operation` for the verification), as the presentation client does.

## Known limits

- Proven in jsdom (`npm test`) and, for the BFF, against Tasselli 0.37, 0.38 and 0.39 hosts (`npm run test:contract`). The screen has not
  been run in a browser or with a screen reader.
- Verification (the `verify` route, `verifiedAt` and the states and reasons of RFC 0015) is proven against a Tasselli 0.38
  host by the contract test; the screen's part is proven in jsdom only.
- When a rejected subscription is enabled again, recovery starts from a period the person picks. Tasselli suggests
  `FailingSince - MaximumAge` as the start for what a final answer cost; the screen does not know `MaximumAge` and does
  not compute it.
- With `confirm` a verification at a provider that takes the page away holds the proof only: the person confirms again.
- The delivery log shows what Tasselli stores: the first 256 bytes of the receiver's answer appear only when the host set
  `StoreResponseExcerpt`.
- Recovery periods are fixed (an hour to 14 days, Tasselli's default retention); a host with another retention still
  bounds what is found.

## Catalog keys

| Key | English default | Read by |
| --- | --- | --- |
| `kit.webhooks.title` | Webhooks | `WebhookSubscriptions` |
| `kit.webhooks.intro` | Send events from this account to the web addresses you list here. Each message is signed with the endpoint's secret, so the receiver can check it came from us. | `WebhookSubscriptions` |
| `kit.webhooks.add` | Add an endpoint | `WebhookSubscriptions` |
| `kit.webhooks.empty` | No endpoints yet. | `WebhookSubscriptions` |
| `kit.webhooks.failed` | The endpoints could not be loaded. | `WebhookSubscriptions` |
| `kit.webhooks.retry` | Try again | `WebhookSubscriptions` |
| `kit.webhooks.not_found` | These webhooks are not available. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.column_endpoint` | Endpoint | `WebhookSubscriptions` |
| `kit.webhooks.column_types` | Events | `WebhookSubscriptions` |
| `kit.webhooks.column_status` | Status | `WebhookSubscriptions` |
| `kit.webhooks.column_actions` | Actions | `WebhookSubscriptions` |
| `kit.webhooks.column_event` | Event | `WebhookSubscriptions` |
| `kit.webhooks.column_state` | State | `WebhookSubscriptions` |
| `kit.webhooks.column_result` | Result | `WebhookSubscriptions` |
| `kit.webhooks.column_time` | Time | `WebhookSubscriptions` |
| `kit.webhooks.column_attempt` | Attempt | `WebhookSubscriptions` |
| `kit.webhooks.column_duration` | Duration | `WebhookSubscriptions` |
| `kit.webhooks.all_types` | Every event | `WebhookSubscriptions` |
| `kit.webhooks.types_one` | {count} event | `WebhookSubscriptions` |
| `kit.webhooks.types_other` | {count} events | `WebhookSubscriptions` |
| `kit.webhooks.state_enabled` | Active | `WebhookSubscriptions` |
| `kit.webhooks.state_disabled` | Disabled | `WebhookSubscriptions` |
| `kit.webhooks.state_unverified` | Not verified | `WebhookSubscriptions` |
| `kit.webhooks.state_unknown` | Unknown | `WebhookSubscriptions` |
| `kit.webhooks.reason_person` | Disabled by a person. | `WebhookSubscriptions` |
| `kit.webhooks.reason_failing` | Disabled after it kept failing. | `WebhookSubscriptions` |
| `kit.webhooks.reason_gone` | Disabled: the endpoint answered that it is gone. | `WebhookSubscriptions` |
| `kit.webhooks.reason_host` | Disabled by this service. | `WebhookSubscriptions` |
| `kit.webhooks.reason_rejected` | Disabled: the endpoint answered with a refusal that does not change. | `WebhookSubscriptions` |
| `kit.webhooks.reason_unknown` | Disabled for a reason this page does not show. | `WebhookSubscriptions` |
| `kit.webhooks.unverified_hint` | Receives no events until it is verified. Add the signing secret at the endpoint, then press Verify. | `WebhookSubscriptions` |
| `kit.webhooks.unverified_hint_no_verify` | Receives no events until it is verified. | `WebhookSubscriptions` with `verify` hidden |
| `kit.webhooks.failing_since` | Failing since {date}. | `WebhookSubscriptions` |
| `kit.webhooks.paused_until` | Paused until {date}. | `WebhookSubscriptions` |
| `kit.webhooks.edit` | Edit | `WebhookSubscriptions` |
| `kit.webhooks.edit_label` | Edit {name} | `WebhookSubscriptions` |
| `kit.webhooks.enable` | Enable | `WebhookSubscriptions` |
| `kit.webhooks.enable_label` | Enable {name} | `WebhookSubscriptions` |
| `kit.webhooks.disable` | Disable | `WebhookSubscriptions` |
| `kit.webhooks.disable_label` | Disable {name} | `WebhookSubscriptions` |
| `kit.webhooks.test` | Send a test | `WebhookSubscriptions` |
| `kit.webhooks.test_label` | Send a test message to {name} | `WebhookSubscriptions` |
| `kit.webhooks.verify` | Verify | `WebhookSubscriptions` |
| `kit.webhooks.verify_label` | Verify {name} | `WebhookSubscriptions` |
| `kit.webhooks.verify_pending` | Waiting for the endpoint to answer. | `WebhookSubscriptions` |
| `kit.webhooks.verify_started` | Verification message sent. Waiting for the endpoint to answer. | `WebhookSubscriptions` |
| `kit.webhooks.verify_done` | Endpoint verified. | `WebhookSubscriptions` |
| `kit.webhooks.verify_failed_unconfirmed` | Verification failed: the endpoint answered, but did not send the challenge back. It must answer 200 with the same value in a "challenge" member. Then verify again. | `WebhookSubscriptions` |
| `kit.webhooks.verify_failed_attempted` | Verification failed: the endpoint did not accept the message. Check the address and the signing secret, then verify again. | `WebhookSubscriptions` |
| `kit.webhooks.verify_failed_other` | Verification did not finish. The log shows why. Then verify again. | `WebhookSubscriptions` |
| `kit.webhooks.verify_failed_no_log` | Verification did not finish. Verify again. | `WebhookSubscriptions` with `deliveries` hidden |
| `kit.webhooks.verify_waiting_long` | No answer yet. The log shows the result when it arrives. | `WebhookSubscriptions` |
| `kit.webhooks.verify_waiting_no_log` | No answer yet. Reload the page later to see whether the endpoint was verified. | `WebhookSubscriptions` with `deliveries` hidden |
| `kit.webhooks.log` | Log | `WebhookSubscriptions` |
| `kit.webhooks.log_label` | Open the delivery log of {name} | `WebhookSubscriptions` |
| `kit.webhooks.recover` | Recover | `WebhookSubscriptions` |
| `kit.webhooks.recover_label` | Recover missed events for {name} | `WebhookSubscriptions` |
| `kit.webhooks.rotate` | New secret | `WebhookSubscriptions` |
| `kit.webhooks.rotate_label` | Create a new signing secret for {name} | `WebhookSubscriptions` |
| `kit.webhooks.delete` | Delete | `WebhookSubscriptions` |
| `kit.webhooks.delete_label` | Delete {name} | `WebhookSubscriptions` |
| `kit.webhooks.add_title` | Add an endpoint | `WebhookSubscriptions` |
| `kit.webhooks.add_text` | Messages are sent to this address as they happen. You will see the signing secret once, after you add it. | `WebhookSubscriptions` |
| `kit.webhooks.edit_title` | Edit the endpoint | `WebhookSubscriptions` |
| `kit.webhooks.edit_text` | Changing the address ends the messages still waiting for the old one. | `WebhookSubscriptions` |
| `kit.webhooks.url` | Address | `WebhookSubscriptions` |
| `kit.webhooks.url_hint` | A web address that accepts POST requests. | `WebhookSubscriptions` |
| `kit.webhooks.url_change_text` | The address changed: messages waiting for the old address will not be sent, and the failures counted so far start over. | `WebhookSubscriptions` |
| `kit.webhooks.url_change_unverified` | The endpoint receives no events until the new address is verified. | `WebhookSubscriptions`: with `verifiedAt` in the answers |
| `kit.webhooks.description` | Description | `WebhookSubscriptions` |
| `kit.webhooks.description_hint` | Optional. Shown in the list instead of the address. | `WebhookSubscriptions` |
| `kit.webhooks.types_legend` | Events to send | `WebhookSubscriptions` |
| `kit.webhooks.all_types_option` | Send every event, including the ones added later | `WebhookSubscriptions` |
| `kit.webhooks.types_required` | Choose at least one event, or send every event. | `WebhookSubscriptions` |
| `kit.webhooks.types_failed` | The list of events could not be loaded. You can still send every event. | `WebhookSubscriptions` |
| `kit.webhooks.type_deprecated` | Deprecated. | `WebhookSubscriptions` |
| `kit.webhooks.type_replaced` | Deprecated, use {name}. | `WebhookSubscriptions` |
| `kit.webhooks.create` | Add | `WebhookSubscriptions` |
| `kit.webhooks.save` | Save | `WebhookSubscriptions` |
| `kit.webhooks.cancel` | Cancel | `WebhookSubscriptions` |
| `kit.webhooks.close` | Close | `WebhookSubscriptions` |
| `kit.webhooks.created` | Endpoint added. | `WebhookSubscriptions` |
| `kit.webhooks.saved` | Endpoint saved. | `WebhookSubscriptions` |
| `kit.webhooks.enabled_done` | Endpoint enabled. | `WebhookSubscriptions` |
| `kit.webhooks.enabled_unverified` | Endpoint enabled. It receives nothing until it is verified. | `WebhookSubscriptions` |
| `kit.webhooks.disabled_done` | Endpoint disabled. | `WebhookSubscriptions` |
| `kit.webhooks.deleted` | Endpoint deleted. | `WebhookSubscriptions` |
| `kit.webhooks.disable_title` | Disable {name}? | `WebhookSubscriptions` |
| `kit.webhooks.disable_text` | No events are sent to it until you enable it again. Messages waiting for it are not sent. | `WebhookSubscriptions` |
| `kit.webhooks.disable_text_no_enable` | No events are sent to it any more, and it cannot be enabled again on this page. Messages waiting for it are not sent. | `WebhookSubscriptions` with `enable` hidden |
| `kit.webhooks.delete_title` | Delete {name}? | `WebhookSubscriptions` |
| `kit.webhooks.delete_text` | The endpoint is removed with its secrets and its delivery log. This cannot be undone. | `WebhookSubscriptions` |
| `kit.webhooks.rotate_title` | Create a new signing secret for {name}? | `WebhookSubscriptions` |
| `kit.webhooks.rotate_text` | You will see the new secret once. The older secrets keep signing for a while, so the receiver can switch without missing a message. | `WebhookSubscriptions` |
| `kit.webhooks.rotated` | New signing secret created. | `WebhookSubscriptions` |
| `kit.webhooks.confirm_unknown` | The screen could not tell whether the change was made, so the list was read again. If you need the signing secret, make a new one. | `WebhookSubscriptions` |
| `kit.webhooks.confirm_unknown_no_rotate` | The screen could not tell whether the change was made, so the list was read again. If you were adding an endpoint, its signing secret can no longer be shown. | `WebhookSubscriptions` with `rotate` hidden |
| `kit.webhooks.secret_title` | Your signing secret | `WebhookSubscriptions` |
| `kit.webhooks.secret_new_title` | Your new signing secret | `WebhookSubscriptions` |
| `kit.webhooks.secret_text` | Copy it now. It is shown once and cannot be read again. | `WebhookSubscriptions` |
| `kit.webhooks.secret_value` | signing secret | `WebhookSubscriptions` |
| `kit.webhooks.secret_use` | The receiver uses it to check the signature of each message. | `WebhookSubscriptions` |
| `kit.webhooks.secret_use_rotated` | Give it to the receiver. The older secrets keep signing until they expire. | `WebhookSubscriptions` |
| `kit.webhooks.secret_done` | I have copied it | `WebhookSubscriptions` |
| `kit.webhooks.secrets_title` | Signing secrets | `WebhookSubscriptions` |
| `kit.webhooks.secrets_text` | Every message is signed with each secret that has not expired. | `WebhookSubscriptions` |
| `kit.webhooks.secret_name` | Secret {number} | `WebhookSubscriptions` |
| `kit.webhooks.secret_created` | Created {date}. | `WebhookSubscriptions` |
| `kit.webhooks.secret_expires` | Ends {date}. | `WebhookSubscriptions` |
| `kit.webhooks.secret_end` | End now | `WebhookSubscriptions` |
| `kit.webhooks.secret_end_label` | End {name} now | `WebhookSubscriptions` |
| `kit.webhooks.secret_end_title` | End {name} now? | `WebhookSubscriptions` |
| `kit.webhooks.secret_end_text` | Messages stop being signed with it at once. Do this when a secret leaked. | `WebhookSubscriptions` |
| `kit.webhooks.secret_ended` | Secret ended. | `WebhookSubscriptions` |
| `kit.webhooks.test_started` | Test message queued. Its result is in the log. | `WebhookSubscriptions` |
| `kit.webhooks.test_started_no_log` | Test message queued. | `WebhookSubscriptions` with `deliveries` hidden |
| `kit.webhooks.log_title` | Delivery log of {name} | `WebhookSubscriptions` |
| `kit.webhooks.log_text` | The latest messages sent to this endpoint, newest first, and what the receiver answered. | `WebhookSubscriptions` |
| `kit.webhooks.log_table` | Deliveries | `WebhookSubscriptions` |
| `kit.webhooks.log_empty` | Nothing was sent yet. | `WebhookSubscriptions` |
| `kit.webhooks.filter` | Show | `WebhookSubscriptions` |
| `kit.webhooks.filter_all` | All deliveries | `WebhookSubscriptions` |
| `kit.webhooks.refresh` | Refresh | `WebhookSubscriptions` |
| `kit.webhooks.load_more` | Load more | `WebhookSubscriptions` |
| `kit.webhooks.delivery_pending` | Waiting | `WebhookSubscriptions` |
| `kit.webhooks.delivery_leased` | Sending | `WebhookSubscriptions` |
| `kit.webhooks.delivery_delivered` | Delivered | `WebhookSubscriptions` |
| `kit.webhooks.delivery_failed` | Failed | `WebhookSubscriptions` |
| `kit.webhooks.end_expired` | Gave up after the maximum age. | `WebhookSubscriptions` |
| `kit.webhooks.end_disabled` | The endpoint was disabled. | `WebhookSubscriptions` |
| `kit.webhooks.end_url_changed` | The address changed. | `WebhookSubscriptions` |
| `kit.webhooks.end_attempted` | The test or verification message was not delivered. | `WebhookSubscriptions` |
| `kit.webhooks.end_unreadable` | The message could not be read. | `WebhookSubscriptions` |
| `kit.webhooks.end_refused` | Stopped by this service. | `WebhookSubscriptions` |
| `kit.webhooks.end_unconfirmed` | The endpoint answered, but did not send the challenge back. | `WebhookSubscriptions` |
| `kit.webhooks.end_collapsed` | Ended because another message of the same kind reached the endpoint. | `WebhookSubscriptions` |
| `kit.webhooks.end_unknown` | Ended for a reason this page does not show. | `WebhookSubscriptions` |
| `kit.webhooks.result_none` | Not sent yet | `WebhookSubscriptions` |
| `kit.webhooks.result_delivered` | Accepted ({code}) | `WebhookSubscriptions` |
| `kit.webhooks.result_gone` | Answered that the endpoint is gone (410) | `WebhookSubscriptions` |
| `kit.webhooks.result_status` | Refused with status {code} | `WebhookSubscriptions` |
| `kit.webhooks.result_timeout` | No answer in time | `WebhookSubscriptions` |
| `kit.webhooks.result_unreachable` | Could not be reached | `WebhookSubscriptions` |
| `kit.webhooks.attempts_one` | {count} attempt | `WebhookSubscriptions` |
| `kit.webhooks.attempts_other` | {count} attempts | `WebhookSubscriptions` |
| `kit.webhooks.next_attempt` | Next attempt {date}. | `WebhookSubscriptions` |
| `kit.webhooks.details` | Details | `WebhookSubscriptions` |
| `kit.webhooks.details_label` | Details of the delivery of {date} | `WebhookSubscriptions` |
| `kit.webhooks.details_loading` | Loading the attempts | `WebhookSubscriptions` |
| `kit.webhooks.details_failed` | The attempts could not be loaded. | `WebhookSubscriptions` |
| `kit.webhooks.attempts_title` | Attempts | `WebhookSubscriptions` |
| `kit.webhooks.attempts_none` | No attempt was made. | `WebhookSubscriptions` |
| `kit.webhooks.message_id` | Message {id} | `WebhookSubscriptions` |
| `kit.webhooks.duration` | {ms} ms | `WebhookSubscriptions` |
| `kit.webhooks.duration_none` | Not recorded | `WebhookSubscriptions` |
| `kit.webhooks.redeliver` | Send again | `WebhookSubscriptions` |
| `kit.webhooks.redeliver_label` | Send the delivery of {date} again | `WebhookSubscriptions` |
| `kit.webhooks.redelivered` | Queued to be sent again. | `WebhookSubscriptions` |
| `kit.webhooks.recover_title` | Recover missed events for {name} | `WebhookSubscriptions` |
| `kit.webhooks.recover_text` | Queues the events of the period this endpoint never got, and sends the failed ones again. What was already delivered is not sent twice. | `WebhookSubscriptions` |
| `kit.webhooks.recover_since` | Events from the last | `WebhookSubscriptions` |
| `kit.webhooks.period_hour` | Hour | `WebhookSubscriptions` |
| `kit.webhooks.period_day` | 24 hours | `WebhookSubscriptions` |
| `kit.webhooks.period_week` | 7 days | `WebhookSubscriptions` |
| `kit.webhooks.period_fortnight` | 14 days | `WebhookSubscriptions` |
| `kit.webhooks.recover_across` | Include events that failed when the address changed | `WebhookSubscriptions` |
| `kit.webhooks.recover_across_hint` | Use it after you fixed a broken endpoint by moving to a new address. They are sent to the current address. | `WebhookSubscriptions` |
| `kit.webhooks.recover_disabled` | Enable the endpoint to recover events. | `WebhookSubscriptions` |
| `kit.webhooks.recover_unverified` | Verify the endpoint to recover events. | `WebhookSubscriptions` |
| `kit.webhooks.recover_not_active` | Events are recovered only for an active endpoint. | `WebhookSubscriptions` with `enable` or `verify` hidden |
| `kit.webhooks.recover_run` | Recover | `WebhookSubscriptions` |
| `kit.webhooks.recover_result` | {inserted} queued, {reset} sent again, {skipped} left as they were. | `WebhookSubscriptions` |
| `kit.webhooks.recover_more` | More events are left. Run it again. | `WebhookSubscriptions` |
| `kit.webhooks.error_invalid_url` | This address was refused. Use a public https address that accepts POST requests. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_unknown_type` | One of the events is not available. Reload the page and choose again. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_limit` | You have reached the limit. Remove an endpoint, or a secret, first. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_limit_no_remove` | You have reached the limit. | `WebhookSubscriptions` with `remove`, `update` or `expireSecret` hidden |
| `kit.webhooks.error_invalid` | The request was not valid. Check what you entered. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_conflict` | This endpoint was changed meanwhile, is disabled, or is already verified. Reload the page and try again. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_test_pending` | A test or verification message is still waiting, or was sent less than a minute ago. Try again in a minute. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_not_redeliverable` | This delivery cannot be sent again right now. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_last_secret` | The last secret cannot be ended. Create a new one first. | `WebhookSubscriptions`, every `ui.errorMessage` |
| `kit.webhooks.error_not_verified` | Verify this endpoint first. It receives nothing until it has answered a verification message. | `WebhookSubscriptions`, every `ui.errorMessage` |
