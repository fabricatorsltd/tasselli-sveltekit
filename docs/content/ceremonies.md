# Serve the login and security ceremonies

`@tasselli/sveltekit-bff/ceremonies` turns the Tasselli identity routes into BFF operations the
browser calls: password, second-factor, passkey, email-link and OIDC login, password reset and change, step-up,
factor enrollment and removal, recovery codes and the session functions. Each operation admits the browser write,
keeps a receipt of it, adds what only the BFF holds (backend request ids, the login continuation, challenge ids,
step-up proofs) and answers `{ state, value }`. Written for Tasselli 0.32.0 to 0.40.x ([the ranges](runtimes.md)).
Workers-safe, but it needs a context store, as [`/session`](session.md) does.

## Compose the BFF: `createBff`

The root entry composes the context layer, the session and its transport, step-up and the ceremonies from one
options object:

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
import { fileContextStore } from '@tasselli/sveltekit-bff/context/file-store';
import { google } from '@tasselli/sveltekit-bff/providers';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' }, sealedContext: true });

export const bff = createBff({
  config,
  store: fileContextStore({ directory: process.env.APP_STATE_DIRECTORY! }),
  routes: productRoutes, // the upstream routes the product calls
  product: productContext, // from defineProductContext
  providers: [google()],
  returnTarget: (view) => (knownViews.has(view) ? view : undefined),
  ceremonies: ceremonyTable({ enable: [...] }), // default: every Tasselli ceremony
  oidc: { returnPath: '/login/oidc' },
});
```

| Option | Goes to | Default |
| --- | --- | --- |
| `config`, `store`, `product`, `lifetimeMs`, `contextCookie: { sameSite }` | `createContextLayer` | `config` and `store` required; `sameSite` `lax` |
| `routes`, `send`, `idempotency`, `headers`, `responseHeaders`, `extraHeaders`, `presentation`, `timeoutMs` | the transport of `createSession` | no product routes |
| `session`, `csrf`, `onUnauthorized`, `stateProduct`, `stateCheck`, `stateView`, `preferredLocale` | `createSession` | `sealedContext()`, `tasselliSession()` |
| `stepUp: { strategy, proofLifetimeMs, replayElevation }`, `returnTarget` | `createElevation` | `elevation()`, 60 seconds, replay off |
| `providers` | a provider registry (an array or a `providerRegistry`) | none |
| `ceremonies`, `oidc`, `receipts` | `createCeremonies` (`ceremonies` is the table) | every Tasselli ceremony |
| `clientHeaders: { csrf, requestId, actionExpected }` | `admitWrite` and the operations | `X-App-CSRF`, `X-App-Request-ID`, `X-App-Action-Expected` |

It returns `config`, `layer`, `session`, `transport`, `elevation`, `ceremonies` and `providers`, plus the handlers
`operation`, `getState`, `navigate`, `oidcCallback`, `oidcOwnCallback` and `cancel`. The ceremony routes are added to the transport for
you. A missing `config` or `store`, or an OIDC ceremony without its provider or `oidc.returnPath`, throws `TypeError`
at construction; configuration without the store settings answers 503 `Bff.InvalidConfiguration` at request time.
The root entry imports neither the file store nor `/config/node`, so it loads on Workers.

## Mount the routes

Mount each operation at `<apiBase><operation path>`, which is where the presentation client sends it:

```ts
// src/routes/api/state/+server.ts
export const GET = bff.getState;
// src/routes/api/login/password/+server.ts
export const POST = bff.operation('/login/password');
// src/routes/api/factors/remove/+server.ts
export const POST = bff.operation('/factors/remove');
export const DELETE = bff.operation('/factors/remove');
// src/routes/api/factors/+server.ts (a read)
export const GET = bff.operation('/factors');
// src/routes/api/cancel/+server.ts
export const POST = bff.cancel;
// src/routes/api/oidc/navigate/+server.ts
export const GET = bff.navigate;
// src/routes/auth/oidc/callback/google/+server.ts
export const GET = bff.oidcCallback('google');
// src/routes/auth/oidc/callback/apple/+server.ts: Apple's form_post
export const POST = bff.oidcCallback('apple');
// src/routes/auth/external/callback/+server.ts: the fixed callback of runtime providers (oidcBegin callbackPath)
export const GET = bff.oidcCallback();
export const POST = bff.oidcCallback();
// src/routes/auth/external/return/[address]/+server.ts: the own return address of a runtime provider
export const GET = bff.oidcOwnCallback();
export const POST = bff.oidcOwnCallback();
// src/routes/api/reauthentication/external/[provider]/begin/+server.ts: Tasselli 0.33 provider reauthentication
const begins = new Map(['google', 'microsoft'].map((provider) => [provider, bff.operation(`/reauthentication/external/${provider}/begin`)]));
export const POST: RequestHandler = (event) => begins.get(event.params.provider!)?.(event) ?? error(404);
// src/routes/api/reauthentication/external/complete/+server.ts
export const POST = bff.operation('/reauthentication/external/complete');
```

`operation(path)` throws `TypeError` for a path the table does not hold. Call it once, when the route module loads, and
never with a value from the URL: a route with a parameter picks its handler from a `Map` of the names it serves and
answers 404 (`error` of `@sveltejs/kit`) to any other.

`cancel` (POST) answers `{ state }`. A signed-in page scopes it with
`{ "session": "<identity.session.id>", "binding": "<state binding>" }`, both from the state it held before its begin.
The BFF checks the current state before dropping pending login or OIDC state and its bridge cookies, enrollment,
step-up proof and login bookkeeping. If the session or binding differs, or the state is unavailable, the reply
carries the current state and the cancel drops nothing. `SecurityPanel` sends both members.

`AuthFlow` sends `{ "flow": "<state flow>" }` for the second-factor or OIDC login it is showing. A live pending
anonymous login under a session strategy with a binding exposes its opaque `flow` in ceremony state. The scope is
specific to the browser context, current binding and pending flow. A successful cancel clears that flow and only
its associated challenge, login step and OIDC bridge state. It answers anonymous state. A stale or foreign flow,
or a context holding session credentials, answers 200 with `{ "state": null }` without a backend request.

Bodyless and `{}` still work for legacy signed-in callers. In an anonymous context they return current state, and answer 409
`Bff.FlowRequired` while the state shows a `flow`: that sign-in, at a provider too, goes on until a cancel names it or it
expires. So a sign-in page of your own sends the `flow` of the state it shows. If the state has no flow (for example, an already
expired or pre-upgrade flow), `AuthFlow` returns to login locally. Preserve `flow` in a custom state projection.
An invalid scope (including a mixed scope, extra fields, or a `session` without `binding`) answers 400
`Bff.InvalidInput`. A nonempty body with another media type answers 415 `Bff.JsonRequired`.

## The state

`getState` answers the [session state](session.md#the-authentication-state) with these additional members:

- `csrf`: the synchronizer token, sent back as `X-App-CSRF` on every write. It is derived from the browser id and
  never stored ([the context store](session.md#the-context-store)): a new browser that reads the state gets the
  context cookie and a token, but no record until something real changes. A sign-in or sign-out changes the id and so
  the token; the answer of that operation carries the new one.
- `flowError`: the code of a flow that failed outside an operation (an OIDC callback), until the next login step,
  OIDC begin or `cancel`. `flowErrorReason: 'factorElsewhere'` comes with it when Tasselli 0.35 refused the login with
  an `MfaSetupRequired` whose one factor is a device key of another client, a native app, and goes with it.
- `flow` (pending anonymous login only): the opaque scope for the flow shown by this state.
- `binding` (signed in, or `unavailable` for a read with `renew=false`): an opaque value of the backend binding, an HMAC under the context's own key. Two reads
  give the same value while the binding stays, and another after a sign-in or a new client binding. It grants nothing;
  a page names it with its session to scope `cancel`.

A `?tenantId=<id>` in the URL of `getState` is sent on to the host's state read, so `identity.access.reason` names the
access policy's refusal of that tenant's entry (Tasselli 0.34). Only that member goes; a repeated, blank or malformed
one (not 1 to 128 characters, a control character, a lone surrogate) answers 400 `Bff.InvalidInput` with nothing sent.
`?renew=false` is a read that [never renews the session](session.md#read-the-state-without-renewing-the-session).

A state the Kit refuses (`unavailable` with `Bff.InvalidBackendResponse`: malformed, version 1, a subject or actor
that is not a lowercase Guid, a snapshot `stateProduct` or `stateCheck` refuses) answers HTTP 502 with
`Cache-Control: private, no-store` and only `{ status: 'unavailable', error: { code, status: 502 }, csrf, code,
source, traceId? }`: no identity, view, `flowError` or OIDC outcome, and `shapeState` never runs. The token stays so
the person can still sign out. Every other `unavailable` state (a 429 with `retryAt`, a backend 5xx, an unreachable
backend) answers 200 as before.

The presentation client types it as `AuthState`; see [the client](presentation.md#call-the-bff-from-the-browser-client).

## What every write goes through

1. `session.admitWrite`: `Origin` equal to the public origin, `Sec-Fetch-Site` not `cross-site`, the token in
   `X-App-CSRF`. Otherwise 403 `Bff.CsrfRejected`.
2. `Content-Type: application/json`, else 415 `Bff.JsonRequired`.
3. A request id in `X-App-Request-ID` (`clientHeaders.requestId`): 20 to 64 characters of `A-Z a-z 0-9 _ -`, else
   400 `Bff.InvalidRequestId`.
4. A body of at most 65536 bytes (413 `Bff.InputTooLarge`), a JSON object with only the fields the table allows, each
   of its type and size (400 `Bff.InvalidInput`).

Nothing reaches the backend before all four pass.

### Receipts

A receipt is keyed by the request id, the operation path and an HMAC-SHA-256 of the raw body under a random salt of
the context (renewed with every rotation, so a stored digest of a body with a password cannot be checked against
guesses), and lives 10 minutes (at most 32 per browser; `receipts: { lifetimeMs, max }`).

- The same id with another path or body answers 409 `Bff.RequestConflict`.
- The receipt is stored as unknown before the backend is called. A retry while it is unknown (the BFF stopped or the
  backend failed with a 5xx) of a login step that still holds its backend request id runs the step again with that
  id: Tasselli answers a repeated step id with the outcome of the first send, so nothing happens twice. Any other
  retry while it is unknown answers 409 `Bff.OutcomeUnknown`: the write may have happened, so the browser reads the
  state instead of repeating it. The presentation client keeps the request id after a 5xx, so a retried login runs
  its step again and another write answers `Bff.OutcomeUnknown` once; after that 409 the client starts a new call,
  which runs the write again only because the person asked for it.
- A product write whose upstream route is certified idempotent (`retry: 'idempotent'`) runs again instead: the BFF
  sends the same Kit-random key in the idempotency header (`Idempotency-Key`), stored with the unknown receipt before
  the first send, and only from the binding it was first sent from (else 409 `Bff.BindingChanged`). The key is never
  derived from the browser's request id. Tasselli 0.29 has no idempotency handling on its own identity routes, so only
  product routes that honour the key can be certified; the replay-safe Tasselli routes are the ones that take a
  `requestId` (login steps, refresh, session login), which the Kit already repeats with their held id. The transport
  sends the key only on a route marked `idempotent`, and takes the first matching route: `createBff` refuses a product
  route listed for the same path without `idempotent: true`, when [it finds it](#a-write-on-a-known-version); a product
  that builds the session itself keeps
  `table.routes` ahead of its own for those paths. At send time the transport refuses to drop the key: a retried write
  whose matched route is not idempotent answers 503 `Bff.InvalidConfiguration` and sends nothing. Two processes that
  repeat the same request id at once may both send the key; that is safe only because the route is certified to answer
  a repeated key with its first outcome, which is what `retry: 'idempotent'` declares.
- A write whose key the page chooses (`field.idempotencyKey()`) runs again too, under any request id, also with `stepUp`
  or `confirm`: see [a key the page chooses](#a-key-the-page-chooses).
- A refusal below 500 removes the receipt, so the same id can run again. A refused repeat of an idempotent write leaves it,
  with its key: a 429 says nothing of the first send, and a new key would run the write a second time. The presentation
  client keeps the request id of such a call too.
- A success keeps the answer and the digest of the backend binding. A retry replays it without calling the backend;
  for a signed-in operation only while the person is still signed in (else 401 `Bff.SignInRequired`) and on the same
  binding (else 409 `Bff.BindingChanged`). The binding is the strategy's stable id, so a refresh that reseals the
  client cookie does not count as a change.
- One-time answers (TOTP enrollment secrets, recovery codes, a product write with `oneTime`) are never stored; a
  retry answers 409 `Bff.OneTimeResponseAlreadyDelivered`. A signed-in one-time write with `stateless: true` answers
  `state: null`, so its committed value reaches the browser without a state read after the send; the checks before the
  send and the value-less receipt stay.
- Sign-in and every end of a session clear the receipts.

### Answers

`{ state, value? }`, with `Cache-Control: private, no-store`. `state` is the state after the operation, and `null`
after a ceremony start (a challenge, an enrollment begin, an OIDC begin). `value` carries only what the browser
needs: never a proof, a continuation, a challenge id, a backend CSRF token or a cookie. Errors are the Kit envelope
of [`errorResponse`](transport.md#errors).

A product adopts its own shape per operation with `shape`, and for `getState` with `createCeremonies({ shapeState })`
(`createBff` passes the ceremony options through). A shaper is a pure function of `{ state, value, replayed,
requestId }` that returns `{ status, body }`:

- it runs only on success, so an error always answers the Kit's error body and can never become a success;
- `status` must be 2xx (200 by default); 204 and 205 carry no body; anything else answers 500;
- it never sees an upstream header;
- `replayed` (a replay from a receipt) and `requestId` reach the browser only when the product puts them in `body`;
- `shapeState` never shapes an `unavailable` state, which keeps the Kit's shape (and, when the Kit refused the
  state, its 502 status).

The Kit's own components and presentation client read the default shape, so an operation they call keeps it.

## The Tasselli table

| Operation | Upstream | Browser fields | Notes |
| --- | --- | --- | --- |
| `/login/password` | POST `login/browser/password` | `login`, `password`, `persistent?`, `context?`, `loginInformation?` | login step; presents the device's remembered factor (Tasselli 0.34) |
| `/login/second-factor/totp`, `/recovery` | POST `login/browser/second-factor/{totp,recovery}` | `code`, `loginInformation?`; the TOTP step also `rememberFactor?` | adds the continuation; a ticked `rememberFactor` goes to the host only when the login offered it |
| `/login/second-factor/passkey` | POST `login/browser/second-factor/passkey` | none | start; value `{ publicKey, expiresAt }` |
| `/login/second-factor/passkey/complete` | POST `.../passkey/complete` | `credential`, `loginInformation?`, `rememberFactor?` | single-use challenge; a ticked `rememberFactor` goes to the host only when the login offered it |
| `/login/second-factor/device-key-approval` | POST `login/browser/second-factor/device-key-approval` (Tasselli 0.39) | none | start; value `{ approvalId, link, number, expiresAt, expiresInSeconds, retryAfterSeconds }`; see [approval with the device key](#approval-with-the-device-key) |
| `/login/second-factor/device-key-approval/complete` | POST `.../complete` | `approvalId`, `loginInformation?` | 202 `{ status, retryAfterSeconds }` while the person has not approved, else as any login step |
| `/login/passkey` | POST `passkey-login/browser/begin` | none | start; value `{ publicKey, expiresAt }` |
| `/login/passkey/complete` | POST `passkey-login/browser/complete` | `credential`, `loginInformation?` | never resent (Tasselli answers 400 `InvalidProof` to a repeat) |
| `/login/email-link` | POST `login/browser/email-link` | `login` | |
| `/login/email-link/complete` | POST `.../email-link/complete` | `token`, `persistent?`, `context?`, `loginInformation?` | login step; `token` must match `tasselliLinkToken` of `/links`, else 400 `Bff.InvalidInput` |
| `/login/oidc/complete` | POST `login/browser/oidc/complete` | `persistent?`, `context?`, `loginInformation?` | login step |
| `/password-reset/request`, `/complete` | POST `password-reset/browser/{request,complete}` | `login`; `token`, `newPassword` | `/complete` has `refusal: 'Authentication.InvalidProof'` and the `tasselliLinkToken` pattern; see [password links](password-links.md) |
| `/password-policy` | GET `password-policy` | | read |
| `/password/change` | POST `password` | `currentPassword`, `newPassword` | value `{ restrictionLifted, otherSessionsRevoked }`; an [account change](#fresh-factor-for-account-changes): sends only an account change proof |
| `/reauthentication/password` | POST `reauthentication/password` | `password`, `purpose?` | the proof is held |
| `/reauthentication/external/complete` | POST `reauthentication/external/complete` (Tasselli 0.33) | `purpose?` | the proof is held; needs the flow of a [provider reauthentication](#tasselli-provider-reauthentication) back from its provider, else 409 `Bff.FlowExpired` and nothing is sent |
| `/step-up/totp`, `/step-up/passkey` | POST `step-up/{totp,passkey}` | `purpose?` | start |
| `/step-up/totp/complete`, `/step-up/passkey/complete` | POST `.../complete` | `code`; `credential` | the proof is held |
| `/step-up/device-key-approval` | POST `step-up/device-key-approval` (Tasselli 0.39) | `purpose?` or `originalRequestId?` | start; value as at sign-in |
| `/step-up/device-key-approval/complete` | POST `.../complete` | `approvalId` | 202 while the person has not approved, then the proof is held |
| `/factors` | GET `factors` | | read |
| `/factors/totp/enrollment` | POST `factors/totp/enrollment` | `name` | proof at begin; one-time value `{ sharedSecret, provisioningUri, expiresAt }`; an account change |
| `/factors/totp/enrollment/complete` | POST `.../complete` | `code` | value `{ signInAgainForMfa }` |
| `/factors/passkeys/enrollment` | POST `factors/passkeys/enrollment` | none | proof at begin; an account change |
| `/factors/passkeys/enrollment/complete` | POST `.../complete` | `credential`, `name` | value `{ signInAgainForMfa }` |
| `/factors/rename` | PATCH `factors/{factorId}` (Tasselli 0.34) | `factorId`, `name` | no proof |
| `/factors/remove` | DELETE `factors/{factorId}` | `factorId` | proof per request; an account change |
| `/factors/recovery-codes` | POST `factors/recovery-codes` | none | proof per request; one-time value `{ codes }`; an account change |
| `/login-providers/remove` | DELETE `login-providers/{providerId}` | `providerId` | proof per request |
| `/remembered-factors/forget` | DELETE `remembered-factors` (Tasselli 0.34, `RememberedFactor`) | none | no proof; presents the factor this device holds, revokes only that grant, drops the Kit's cookie; value `{ revoked }` |
| `/remembered-factors/forget-all` | DELETE `remembered-factors/all` (Tasselli 0.34, `RememberedFactor`) | none | proof per request; revokes every grant of the person and drops the Kit's cookie; value `{ revoked }` |
| `/session/sign-out`, `/session/revoke-all`, `/session/revoke-others` | the session functions | none | revocation sends a held proof in the header |
| `/session/revoke` | `revokeSession` of `/elevation` | `sessionId` (a lowercase Guid) | another session: POST `/auth/session/browser/revoke/{sessionId}` with a held proof in the header; this session: signs out through `logout` |
| `/sessions` | GET `/auth/session/browser/sessions` (Tasselli 0.30) | | read; value `{ sessions }` checked by `parseSessionList`; a 0.29 host answers 404 `Backend.RequestFailed` |

### The remembered factor

With Tasselli 0.34 and `RememberedFactor` the host can skip the second factor on a device the person chose to remember:
inside the networks the host lists (`scope: 'zone'`) or on any network (`scope: 'anyNetwork'`). The Kit keeps the device's
secret in a cookie of its own, `<contextCookie>-rf` (`__Host-app-context-rf` by default): `HttpOnly`, `Secure`,
`SameSite=Strict`, sealed with AES-256-GCM under a subkey of `stateKey`, with the `Max-Age` the host gave. It is not in the
context, so a sign-out, an expiry or a context rotation leaves it, and it is never in a JSON answer, a receipt, the state
or a script of the page. Only the answer of a login step (`kind: 'login'`) can set it; the host's own `rf` cookie is never
kept in the jar and never sent back as a Cookie.

- A login step that asks a second factor answers `rememberFactorOffered: true` and `rememberFactorScope` when the host
  would remember the device; the pending login keeps them, so the state (`second-factor-required`) says it after a reload.
  The TOTP and passkey steps take `rememberFactor`, sent to the host only when it is `true` and the login offered it.
  Not a recovery code.
- The primary login steps (`/login/password`, `/login/email-link/complete`, `/login/oidc/complete`) and the state read send
  the held secret as `X-Tasselli-Remembered-Factor`. A passkey login is already multi-factor and sends none. When the host
  refused a request with 401 `Authentication.MfaLoginRequired` (a remembered session its tenant does not accept), the next
  primary login within 5 minutes sends `useRememberedFactor: false` and no header, so the person is asked for a second
  factor instead of being admitted the same way again; the first login the host answers ends that. A refused refresh or
  session login does not: a good grant meets the host's own rules, and the host ignores one that no longer holds.
- `/remembered-factors/forget` revokes only the grant this device presents and needs no proof. `/remembered-factors/forget-all`
  revokes every grant of the person and needs a proof per request. Both drop the cookie after the host's success.
- `identity.access.rememberedFactor` (`{ active, expiresAt, scope }`) and `identity.access.relaxations` (`['rememberedFactor']`
  when a login from this address would be relaxed, else `[]`) come from the state; a member of the wrong type is 502
  `Bff.InvalidBackendResponse`. `active` with no `expiresAt` and no `scope` is a session whose grant the host can no longer
  find.
- `SameSite=Strict` means a page reached by a link from another site reads its first state without the cookie; the next
  request from the page carries it.

Upstream paths are under `/auth/identity/`. `credential` is the WebAuthn response object; `context` and
`loginInformation` are JSON objects of at most 4 KB and reach the backend only when the browser sends them.

### Login steps

- Each login step sends a 43-character backend `requestId`, held in `context.loginStep` (5 minutes) apart from the
  legacy `loginRetry` of `completeSession`. It is kept, and checkpointed before the send, while the same step is
  repeated (same operation and body): after a 5xx, a lost answer or 409 `Authentication.Conflict` Tasselli then
  replays the same outcome. Any other 4xx ends it. A sign-in, a second-factor answer, `cancel` and every end of a
  session drop it. A held step does not stop `readState` or `call` from refreshing a lapsed session.
- A second-factor step (an entry with `continuation`) is the pending login, the operation and, for a passkey, its held
  challenge; the body is not part of it. An edited code sent after a lost answer, a 5xx or 409
  `Authentication.Conflict` goes out under the held id of the first send, as a new browser request with its own
  receipt. Tasselli answers a repeated id on a spent continuation with the grant of the first send, without checking
  the new code: that is its lost-answer contract, and the code it verified was the first one. On a continuation not
  yet spent it checks the new code as an attempt (one of its 5). A refusal frees the id, and a new pending login or a
  new passkey challenge starts another. Switching method (from TOTP to a recovery code, say) is a new attempt with a
  new backend id, not a retry: the held id of one method is never sent with another, so a replay never mixes the
  outcome of one method with the request of the next. So after a lost answer, switching method gives up the replay
  of the first method's outcome: if that send had signed the person in, the new method meets a spent continuation
  and the person signs in again once the pending login lapses. Only a resend of the same body under the held id counts
  as a repeat for the `InvalidProof` rule below, so a wrong edited code keeps the pending login.
- An entry's `factor` (`totp`, `recovery`, `passkey` or `deviceKeyApproval`, set on the Tasselli presets) is checked against the methods
  the pending login offers before any receipt, held id or upstream call: an unoffered method answers 400
  `Bff.MethodNotOffered`. A replay of a finished step still answers from its receipt. Every entry with
  `continuation` must name its `factor`: `ceremonyTable` refuses one without it, and a table built some other way
  answers 503 `Bff.InvalidConfiguration` for it and sends nothing, so no second-factor step skips the check. The code
  `Bff.MethodNotOffered` is stable; a product whose own dispatcher refused an unoffered method with another code maps
  this one to the same message (`errorMessage` of the UI provider, or its own client).
- A passkey login completion gets a new id each time and its challenge is spent before the send (Tasselli answers a
  repeat with 400 `InvalidProof`). A second-factor passkey completion keeps its challenge with its step id until a
  success or a refusal, because Tasselli replays continuation and request id before it checks the challenge.
- A second factor sends the continuation of the pending login (`context.pending`, `kind: 'second-factor'`); without
  one it answers 409 `Bff.FlowExpired` and sends nothing. 403 `Authentication.AccountBlocked` ends the pending login, and so does a 403
  `Authentication.AccessDenied` (Tasselli 0.34: the access policy denied the login after the factor was verified, which
  spent the continuation); a 503 `Authentication.AccessPolicyUnavailable` spent nothing and keeps it.
  So does 400 `Authentication.InvalidProof` on a repeated step (the same held step id): Tasselli replays a spent
  continuation only within its retry window (30 seconds by default), so a later repeat finds it spent; the state then
  reads `anonymous` with `flowError: 'Authentication.InvalidProof'` and the login starts over. A first wrong code
  keeps the pending login.
- Every answer goes through `session.establishSession`: signed in, or a second factor required.
- 403 `Authentication.AccountNotLinked` reaches the browser with `params: { registration, registrationExpiresAt, provider }`:
  the handle the product's sign-up route takes, and the provider of the sign-in that has no account. A host that offers no
  registration leaves `provider` alone; `provider` is missing when no sign-in with a provider is in progress.

### Challenges and proofs

A start keeps its challenge id in `context.enrollment` (at most 15 minutes) and its completion sends it; a held
challenge of another kind, or none, answers 409 `Bff.ChallengeExpired`. A signed-in completion checks its held
challenge before the state read and the receipt, so a refused challenge makes no upstream request; a request id with a
receipt still answers from it. Without a session credential the state is known locally, so a policy still answers its
401 `Bff.SignInRequired` first. A step-up completion under a strategy with `binding()` also needs its challenge held
under the current binding: one started under another binding of the same session, held without one, or with no
binding to match answers 409 `Bff.ChallengeExpired` and is never sent. Step-up completions, password
reauthentication and a provider reauthentication's completion hand the proof to `elevation.holdProof`: it never
reaches the browser. Writes marked with a proof go
through `elevation.stepUpWrite` with `fresh: true`, so a held proof travels once in the step-up header (Tasselli
accepts no elevation window for enrollment, removal, recovery codes or revocation). An enrollment sends it at begin
only; its completion sends none.

A refusal of the host's access policy ([a refused place](session.md#a-refused-place)) leaves an enrollment's challenge held,
and so does a signed-in completion with `consume: true` when the host's session scheme refused it before the endpoint. In any
other shape the endpoint may have read the challenge, so `consume` spends it, as every login completion does.

A product whose own factor writes answered a refused proof with the backend's 400 sets `keepInvalidProof: true` on
the entries it wants it for; the proof is dropped all the same, and a write with no held proof still answers 409
`Bff.StepUpRequired`, the fresh step-up path:

```ts
import { ceremonyTable, tasselliCeremonies } from '@tasselli/sveltekit-bff/ceremonies';

const strict = (path: string) => ({ ...tasselliCeremonies[path]!, keepInvalidProof: true });
const table = ceremonyTable({
  entries: Object.fromEntries(['/factors/totp/enrollment', '/factors/passkeys/enrollment', '/factors/remove', '/factors/recovery-codes'].map((path) => [path, strict(path)])),
});
```

A step has one challenge at a time, so completing it with the other method's completion (the passkey one while a TOTP
step-up is held) answers 409 `Bff.ChallengeExpired` by default. `alternatives` on a completion names the challenges of
its step's other methods: while one of them is live and was started under the current binding, the completion answers
400 `Bff.ChallengeMethodMismatch` before any receipt or upstream call and leaves the challenge for its own completion,
so the person can still finish with the right method. A missing or expired challenge, one started under another
binding or held without one (started before this release) and one of another kind still answer 409
`Bff.ChallengeExpired`. Every name must be held by a start of the table. The match needs a session strategy with
`binding()` (`sealedContext` has one): `createCeremonies` throws `TypeError` for a table with `alternatives` under a
strategy without it. A binding that reads as none at the completion (a browser signed out) leaves no challenge to
match: the completion answers 409 `Bff.ChallengeExpired` (or a policy's 401 `Bff.SignInRequired` when no session
credential is held) and sends nothing. A product that refused a wrong method with
its own 400 maps `Bff.ChallengeMethodMismatch` to it in its route wrapper or client:

```ts
const table = ceremonyTable({
  entries: {
    '/step-up/totp/complete': { ...tasselliCeremonies['/step-up/totp/complete']!, alternatives: ['step-up-passkey'] },
    '/step-up/passkey/complete': { ...tasselliCeremonies['/step-up/passkey/complete']!, alternatives: ['step-up-totp'] },
  },
});
```

### Fresh factor for account changes

A Tasselli 0.36 host with `AccountChange.Mode = FreshFactor` (RFC 0010) authorizes a password change, a factor
enrollment, a factor removal and new recovery codes only with a step-up proof begun for that change moments before.
The session's own sign-in, an elevation window and a remembered device never count. The state then carries
`identity.accountChange`, `{ mode: 'freshFactor', removalLevel, maximumAgeSeconds }`, and the BFF keeps it as it is;
a null member, another mode, an unknown removal level or an age outside 1 to 600 seconds is a malformed state (502).
In `Session` mode, the default, the host writes no such member, and nothing below happens: the browser sends no
`purpose` and every write goes as before.

- `purpose: 'accountChange'` on `/step-up/totp`, `/step-up/passkey`, `/step-up/device-key-approval`, `/reauthentication/password` or
  `/reauthentication/external/complete` goes to the host as it is, and the BFF holds the proof that comes of it with
  that purpose (the state's `stepUpProof` says `purpose: 'accountChange'`). Any other value answers 400
  `Bff.InvalidInput`.
- The account change entries (`accountChange: true`: `/password/change`, both enrollment begins, `/factors/remove`,
  `/factors/recovery-codes`) send such a proof in the step-up header, once. Every other write leaves it held, unsent
  and unspent, since Tasselli refuses it anywhere else. The entries with a step-up of their own still send a plain
  proof, as in `Session` mode; `/password/change` sends only an account change proof.
- A 401 `Authentication.AccountChangeProofRequired` from an account change entry answers 409 `Bff.StepUpRequired`
  with `params.purpose: 'accountChange'`, `params.level` (`primary`, `multiFactor` or `phishingResistant`) and
  `params.methods`, the step-up methods the Kit speaks that reach it in this browser joined by commas. An empty
  `methods` means none can reach it here: the person's factor may be a device key of a native app, their passkeys may
  not be user-verified, or the policy may allow neither TOTP nor passkey. A `primary` level with no method is a person
  without a factor whose session is too old: the password or a provider, begun with the purpose, proves it. A refusal
  that names no level carries `params.purpose` alone.
- An account change proof the host refuses with 400 `Authentication.InvalidProof` (spent, too old, or minted before
  the session version moved, as a session revocation moves it) answers 409 `Bff.StepUpRequired` with
  `params.purpose: 'accountChange'` too, so the next step-up is begun for the change. A plain proof refused on a
  change answers the plain 409.
- 409 `Authentication.RecentFactorCooldown` passes as it is, with `params.availableAt`, the instant the removal may be
  asked again. A 401 `AccountChangeProofRequired` on an enrollment's completion (the begin's proof grew older than
  `maximumAgeSeconds`) passes as it is: the enrollment starts again.

`StepUpDialog`, `SecurityPanel` and `ChangePassword` do this for the person (see
[ceremonies UI](ceremonies-ui.md#fresh-factor-for-account-changes)). A product's own password form, the forced
change of a `passwordChangeRequired` session included, asks the step-up first with `accountChangeRequest` of
`@tasselli/sveltekit-ui/stepup`, then sends the change. Tasselli lets a `passwordChangeRequired` session run a step-up
with this purpose only.

There is one challenge slot (`context.enrollment`) and one pending slot (`context.pending`, a second factor or an
OIDC flow): starting a step-up drops an enrollment challenge in progress, and an OIDC login begin drops a pending
second factor. A WebAuthn `credential` may be at most 16384 bytes of JSON, which holds a packed attestation with a
certificate chain and every transport (about 5 KB).

### Approval with the device key

A Tasselli 0.39 host with `AddTasselliDeviceKeyApprovals` (RFC 0011) lets a browser be approved in the app that holds the
person's device key. It names the method `deviceKeyApproval` in the login's `methods`, in the state's `stepUp.methods` and
in the `methods` of a refusal or a challenge, and only for a person who can use it. A host that does not enable it never
does, and the four operations are refused before any call at sign-in and answered by the host at step-up.

- The begin answers what the page shows. The BFF checks each member: an `approvalId` of 43 base64url characters, an
  `https:` link without credentials or a query whose fragment is that id, a number of two digits, an instant, and an
  interval of 1 to 60 seconds; anything else is 502 `Bff.InvalidBackendResponse` and holds nothing. `expiresInSeconds` is
  the BFF's own: the seconds left when it answered, so that a countdown needs no clock. A begin replayed from its
  receipt counts them again, and one whose code expired is asked for anew.
- The code is held like a challenge, under the browser's binding; a new one takes its place. Each poll names its
  `approvalId`, and one that is not the held code answers 409 `Bff.ChallengeExpired` without a call, so a tab never
  collects the approval of the code another tab shows.
- While the person has not approved, the answer is 202 `{ state: null, value: { status, retryAfterSeconds } }`, `status`
  being `pending` or `opened`. Such a poll writes no context and leaves no receipt. It reads no state either, except at
  step-up when the product sets `stateCheck` or `stateProduct`, or the entry `restrictions` or `allow`: each poll then reads
  it first, as any signed-in write does.
- At sign-in every poll of a code carries one backend `requestId`, so a poll after a lost answer gets the sign-in it
  missed. A 400 `Authentication.InvalidProof` is sent once more with the same id; a second one ends the code, never the
  pending login. A step-up has no request id, and its proof is held as the other methods' is.
- 409 `Authentication.ApprovalRefused` and `Authentication.ApprovalExpired` end the code and pass as they are. A 5xx, a
  429, a conflict or a lost answer keeps it, for up to 30 seconds after it expired. A begin the host answers with
  `Authentication.InvalidProof` at sign-in means the login is over: 409 `Bff.FlowExpired`.
- `originalRequestId` is the request id of a [challenged write](#confirm-a-product-write), from the challenge. The BFF
  sends the host the id of that challenge as `actionChallengeId`, and never the browser. The host takes an approval for an
  action only when it was begun this way; the BFF sends such a proof only with that action's verification, and
  `stepUpProof` of the state leaves it out. With `purpose` it is 400 `Bff.InvalidInput`.
- The id, the number and the link are in no log and no observation. A waiting poll is not counted as a `sign_in`.

Mount the four operations as the others. A BFF whose table leaves out the two sign-in operations drops the method from a
login's `methods`; a login that offers nothing else is 502 `Bff.InvalidBackendResponse`. A table entry of your own for these routes says `approval: 'begin'` or
`approval: 'poll'`.

## Restrict and extend the table

```ts
import { ceremonyTable, field, oidcBegin } from '@tasselli/sveltekit-bff/ceremonies';

const ceremonies = ceremonyTable({
  enable: ['/login/password', '/login/second-factor/totp', '/login/oidc/complete', '/session/sign-out'],
  entries: {
    '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
    '/account/register-external': {
      kind: 'write',
      access: 'anonymous',
      method: 'POST',
      path: '/account/register-external',
      fields: { handle: field.text(100), username: field.text(64) },
    },
  },
});
```

`enable` keeps a subset of `tasselliCeremonies`; `entries` adds product entries or replaces one of the same path.
Their upstream routes are derived from the entries (`table.routes`); `createBff` registers them, and a product that
calls `createSession` itself adds them to its transport routes. Every entry is checked at construction and a
malformed one throws `TypeError`.

| Member | Meaning |
| --- | --- |
| `kind` | `login`, `start`, `write`, `read`, `oidc-begin`, `sign-out`, `revoke-all`, `revoke-others`, `revoke-session`, `refresh`; a `revoke-session` entry has no path and one required `sessionId` text field with a pattern |
| `access` | `anonymous` (bound first, no session needed) or `session` (refreshes as `authenticatedUpstream` does) |
| `method`, `path` | the upstream route; a `{name}` segment takes the field `name`, which needs a `pattern`; a DELETE sends no body |
| `fields` | `field.text(max, { pattern, optional })`, `field.texts(max, { maxItems, minItems, pattern, optional })` (a list of up to `maxItems` texts, each of 1 to `max` characters and matching `pattern`; `minItems` is 1 by default and 0 accepts an empty list; a list of lists or of objects is not offered), `field.flag({ optional })`, `field.object(maxBytes, { optional })`, `field.ifMatch()` (the entity tag of [a write on a known version](#a-write-on-a-known-version)), `field.idempotencyKey()` ([a key the page chooses](#a-key-the-page-chooses)), `field.password(maxBytes = 4096)` (a new password: over its JSON-encoded UTF-8 size it answers 422 `Bff.PasswordTooLong`; used by `/password-reset/complete`, `/password/change` and `emailConfirmation({ password })`) |
| `requestId` | `step` or `once`, for login steps |
| `continuation`, `holds`, `uses`, `consume` | the pending continuation; keep, send or spend a challenge |
| `alternatives` | on a completion: the challenges of its step's other methods; a live one under the current binding answers 400 `Bff.ChallengeMethodMismatch` and stays held ([challenges and proofs](#challenges-and-proofs)) |
| `handoff` | Tasselli 0.33's provider reauthentication: on the begin `providerReauthentication` makes, and on the proof write `/reauthentication/external/complete` that redeems it ([provider reauthentication](#tasselli-provider-reauthentication)); refused on any other entry |
| `within`, `holdsContinuation`, `usesContinuation` | a start whose answer nests the challenge, keeps a product continuation with it, and the completion that sends it ([passkey sign-in for a named person](#passkey-sign-in-for-a-named-person)) |
| `factor` | the second-factor method of a step with `continuation`, required there: `totp`, `recovery` or `passkey`, checked against the pending login before anything is sent ([login steps](#login-steps)) |
| `stepUp` | `proof` or `begin` (an enrollment whose completion sends none) |
| `keepInvalidProof` | on a step-up write or start: the backend's 400 `Authentication.InvalidProof` for the proof it sent passes as it is instead of 409 `Bff.StepUpRequired`; the proof is dropped all the same |
| `proof`, `oneTime`, `answer`, `envelope` | the answer is a proof to hold; a one-time answer; the members passed as `value` (or `'value'`); a result envelope (default) |
| `stateless` | on a signed-in one-time write: answers `state: null`, with no state read after the send ([receipts](#receipts)) |
| `errorFields` | a `write` or `read` without `refusal`: the fields of the backend's validation error reach the browser as `fields`; see [errors](transport.md#validation-fields). Two operations on one backend route must agree on it: the table throws a `TypeError` that names both |
| `refusal` | a `write` whose refusals must read the same: every upstream 400, 409, 410 or 422, and a field that fails its pattern, answer this code with status 400 and no params; 401, 403, 404, 429 and 5xx pass unchanged, and so do `Authentication.Conflict`, `Authentication.PasswordWriteRefused` and `Authentication.PasswordPolicy` |
| `methods` | the browser methods of a write (`POST`, `PUT`, `PATCH`, `DELETE`); defaults to POST and the upstream method, which may be `PUT` or `PATCH` too |
| `input` | the product's input adapter: checked fields (path parameters, `field.ifMatch()` and `field.idempotencyKey()` excluded) to the upstream body, for example `({ response }) => ({ code: response })`. The Kit adds `requestId`, `continuation` and `challengeId` after it and refuses a body that names them; an `AppError` it throws answers as it is, any other throw 400 `Bff.InvalidInput` |
| `output` | the product's output adapter: what `answer` lets through (the whole answer without `answer`) to the browser `value`; not for login steps, proofs or OIDC begins; a throw answers 502. A one-time answer stays unstored |
| `retry` | `idempotent`: the upstream route answers a repeated idempotency key with its first outcome ([receipts](#receipts)); not with `oneTime`, `proof`, `stepUp`, `uses` or DELETE. For a page that chooses the key, see [below](#a-key-the-page-chooses) |
| `restrictions` | the restricted sessions a signed-in operation may run in: `setupRequired`, `enrollmentOnly`, `passwordChangeRequired`, `recovery` (signed in with a recovery code). Any other restriction answers 403 `Bff.SessionRestricted` with `params.restriction`; unset, the backend decides |
| `allow` | the product's policy, from the checked state; anything but `true`, or a throw, answers 403 `Bff.OperationRefused` |
| `endsSession` | `securityResetFinished`: after the backend's success, and only then, the session ends as `endSession(..., 'securityResetFinished')` does (credentials, CSRF token and flow state dropped, the product hook run, the context rotated) |
| `shape` | the product's [shape](#answers) of the success answer |

`restrictions`, `allow` and the `stateCheck` gate share one state read before the upstream call. The `refresh` kind
is the explicit renewal: `{ kind: 'refresh', access: 'session', method: 'POST', path: '', fields: {} }` refreshes with
its held request id, and a refusal ends the session with 401 `Bff.SessionExpired`.

`aliases` serves an entry under a product operation path: `ceremonyTable({ aliases: { '/account/password':
'/password/change' } })`. An alias is an operation of its own, with its own receipts.

`emailConfirmation({ path, token?, password?, answer? })` is the entry for a product route that redeems an emailed
link, under the operation `emailConfirmationOperation` (`/email-confirmation/complete`) or any other: an anonymous
`write` of `token` (with the strict pattern `token`, and a password field named by `password`) with
`refusal: 'Authentication.InvalidProof'`. A 204 answer passes no value. `/links` holds what such a link needs on every
side: `linkPageHeaders` for its page, `buildLink` for its mail, `tasselliLinkToken` and `base64UrlToken` for its shape.
See [confirm an email address](email-confirmation.md) and [password links](password-links.md).

`emailConfirmationCode({ prefix?, resendAfterSeconds?, restrictions?, allow? })` answers the signed-in entries of
Tasselli 0.30's `MapTasselliEmailConfirmation` (`/email-confirmation/request`, `/resend`, `/code`, `/link`). Their
`emailChallenge` member keeps a Code-mode challenge id in the context's `emailConfirmation`, bound to the backend
binding, and checks a code against the held format before it is sent; `emailConfirmationForm(bff)` runs them from
SvelteKit form actions without JavaScript. See [confirm an email address by code](email-confirmation-code.md).

### A write on a known version

Two people edit the same order, and the second save would undo the first. A backend that gives each version an entity
tag (`ETag`) refuses the write of an old one: the entry takes the tag the page read as a field, and the Kit sends it as
`If-Match`:

```ts
'/orders/save': {
  kind: 'write', access: 'session', method: 'PUT', path: '/orders/{id}',
  fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }), note: field.text(500), etag: field.ifMatch() },
},
```

```ts
// +page.server.ts: a GET route marked `conditional: true` reports the tag of its answer
const order = await session.call(event, context, `/orders/${id}`);
return { order: order.data, etag: order.etag };

// the page
await client.operation('/orders/save', { id, note, etag: data.etag });
```

- The field has the name you give it, and is always required: a page that lost the tag gets 400 `Bff.InvalidInput`, not a
  write without its precondition. It takes one strong tag ([write preconditions](transport.md#write-preconditions)). It
  never goes in the upstream body, or to `input`.
- The backend's 412 reaches the page with its own code: show the current version and ask again. The session, a held
  step-up proof the write did not send and the request id stay usable. A proof sent with the write (`stepUp`) stays spent.
- The tag is part of the request, so the same request id with another tag is 409 `Bff.RequestConflict`.
- With `confirm`, the held write keeps the tag it was first sent with, repeated or resumed. A 412 after the ticket went out
  ends the held write: the person confirmed a version that is gone, and confirms the new one.
- With `retry: 'idempotent'`, a repeat goes with the same key and the same tag. The route must look the key up before it
  compares the tag: the first send may have changed the version, and a route that compares first answers 412 to its own
  write. Nothing runs twice either way.
- It belongs to a signed-in `write` that answers no proof, completes no challenge, is no account change and does not end the
  session.
- The table marks the entry's route `conditional`; a product route listed first for the same path must be marked too.
  `createBff` throws when it finds one that is not, trying the path with `x` in place of each parameter. A route whose
  pattern refuses `x` (an id of 36 characters, say) is found only by the write: 503 `Bff.InvalidConfiguration`, with
  nothing sent.

### A key the page chooses

A lost answer leaves a write in doubt: a payment, an order, an export that costs. When the backend route answers a
repeated idempotency key with its first outcome, the page can choose the key and send the same write again until it has
an answer:

```ts
'/orders/add': {
  kind: 'write', access: 'session', method: 'POST', path: '/orders',
  fields: { item: field.text(80), key: field.idempotencyKey() },
},
```

```ts
const key = crypto.randomUUID(); // one per write the person means, kept with the form
await client.operation('/orders/add', { item, key }); // after a 503 or no answer: the same body and key again
```

- The key is a required field with a name you choose: 16 to 128 characters of `A-Z a-z 0-9 _ -`, anything else 400
  `Bff.InvalidInput`. It never goes in the upstream body, or to `input`.
- Pick it at random, one per write. A key built from an order number, a date or the content comes back for a later write,
  and that write is answered with the outcome of the first instead of running.
- The backend receives a key derived from the person, the operation and the page's key (SHA-256, 64 hexadecimal characters)
  in the idempotency header. The same key from another person, or on another operation, is another write, whatever the
  backend keys its answers by. A new sign-in, another tab or another browser of the same person derives the same one. A
  backend that needs the page's own value takes it as an ordinary field too.
- After a 5xx or a lost answer the same body and key go upstream again, under any request id, instead of 409
  `Bff.OutcomeUnknown`. After a success they are answered from the receipt, a 202 included, also when the backend frees the key.
- When the application runs in more than one process, a write that ran can answer 409 `Bff.ContextConflict`: another call
  of the browser stored the context first. Send it again with the same key.
- After a change of binding a repeat is 409 `Bff.BindingChanged` until the receipt lapses. Keep the key, and send it again
  after that or read the record: a new key would run the write a second time if the first one ran.
- The same key with another body is 409 `Bff.RequestConflict` while the BFF has the receipt (10 minutes, the same browser
  and sign-in). After that the BFF does not know the first body, and the write goes upstream.
- A first send the backend refused (below 500) frees the key, so a corrected body may use it. A refused repeat does not: a
  429 or a missing step-up says nothing of the first send.
- With `stepUp`, a proof goes out once. The repeat carries a new one, or none: 409 `Bff.StepUpRequired`, the person
  verifies, and the page sends the same key again.
- With `confirm`, a ticket goes out once. After a lost answer the repeat has no ticket, so the host asks for a new
  confirmation (403 `Bff.ActionConfirmationRequired`), and the new ticket goes with the same key. A resource the first send
  deleted may answer 404. `<operation>/resume` sends the page's key too, and its success settles the key. If its answer is
  lost, repeat the write, not the resume.
- It belongs to a signed-in `write` that answers no proof, completes no challenge, is no account change and does not end the
  session, and it excludes `retry`. It excludes `oneTime` too: the key outlives the receipt that says a secret was delivered,
  and after that the backend's first outcome would show the secret again. Only the backend can prevent that.
- The table marks the entry's route `idempotent`. A product route listed first for the same path must be marked too, and is
  checked as for [a tag](#a-write-on-a-known-version): by `createBff` when its pattern accepts `x` for each parameter, else
  at the write, which answers 503 `Bff.InvalidConfiguration` and sends nothing.

The BFF only sends the key again. That the write runs once is the work of the backend route, which must:

- **Claim the key in the transaction of the write.** The first send may still be running when the repeat arrives. Insert the
  key under a unique constraint and commit it with the effect; a route that looks for the key and records it afterwards
  runs both. While the first one runs, make the repeat wait or refuse it: the page sends it again.
- **Keep the key longer than any page may retry.** The receipt of the BFF lasts 10 minutes, and a page may keep its form for
  days. A key the backend forgot runs the write again.
- **Refuse a known key with another body, path or tenant.** The derived key holds no tenant and no resource, so the same key
  for two orders, or in two tenants, is one key there.
- Keep an outcome under the key only once the write ran. A missing step-up, a challenge or a limit stored as the outcome
  would come back forever.
- With `field.ifMatch()`, look the key up before comparing the tag.
- With `confirm`, consume the new ticket also when it returns the stored outcome, or the host reports an action that was
  not consumed.

### Passkey sign-in for a named person

Tasselli 0.29's `/passkey-login/browser/begin` makes discoverable options only (it begins with no subject), so a
passkey the browser cannot offer by itself (a non-resident credential from an older enrollment) cannot sign in there.
A product route that resolves the person and calls `StrongAuthenticationService.BeginPasskeyLoginAsync(subject)`
answers options whose `allowCredentials` list that person's credentials; no .NET change is needed.
`passkeyIdentifierLogin` makes the two entries for it, `/login/passkey/identifier` and
`/login/passkey/identifier/complete` (`passkeyIdentifierOperations`), beside the discoverable `/login/passkey`:

```ts
ceremonyTable({
  entries: {
    ...passkeyIdentifierLogin({
      begin: { path: '/identity/passkey/login/begin', input: ({ login }) => ({ username: login }), within: 'options', continuation: 'continuation', envelope: false },
      complete: { path: '/identity/passkey/login/complete', input: ({ credential }) => ({ response: JSON.stringify(credential) }), continuation: 'continuation', envelope: false },
      rule: field.text(64),
    }),
  },
});
```

- The begin takes one browser field (`login`, or `field`, under `rule`, 256 characters by default) and sends it,
  through `begin.input`, to the product route only. It holds the challenge under a kind of its own
  (`passkey-identifier-login`) and answers `{ publicKey, expiresAt }`: the options as the route made them,
  `allowCredentials` included.
- `begin.within` names the member that nests the challenge, for a route that answers `{ continuation, options: {
  challengeId, publicKey, expiresAt } }`. `begin.continuation` names a product continuation in the answer. The Kit keeps
  it with the challenge (entry fields `within`, `holdsContinuation`) and never hands it to the browser, a receipt or an
  `output`. `complete.continuation` sends it back under that body field (`usesContinuation`). A completion can be
  Tasselli's own `/auth/identity/passkey-login/browser/complete`, without a continuation: the challenge names the
  subject.
- Only this completion spends the identifier challenge, and only before its send (`requestId: 'once'`). The
  discoverable completion refuses it with 409 `Bff.ChallengeExpired`, and so does this one for a discoverable
  challenge. Nothing is sent in either case.
- A refusal of the product route passes as the route answers it, and the Kit keeps no copy of the identifier.
  Whether an unknown person reads differently from a known one is the route's choice, and the Kit adds no difference
  of its own as long as every answer is well formed. A route that answers decoy options for an unknown person must
  give the decoy a well-formed challenge (`challengeId` of at most 512 characters, `expiresAt`) and, with
  `begin.continuation`, a well-formed continuation (16 to 2048 characters): otherwise the Kit answers 502
  `Bff.InvalidBackendResponse` for the decoy and 200 for a real person, which tells them apart.

Tasselli 0.29 answers a one-time intent token whose unused base64url bits are set with a 500 instead of its uniform
400 (its parser throws). `tasselliLinkToken` accepts only the canonical spelling, so the reset completion, the email
login completion and any entry that uses it refuse such a token before the backend sees it.

## Confirm a product write

Tasselli 0.34's action confirmation (`RequireTasselliActionConfirmation`, RFC 0001) answers a product write that has no
usable ticket with a 403 challenge and no effect. The person confirms it (types the resource's name, proves a recent
authentication), the host issues a one-use ticket, and the same write sent again with the ticket takes effect. The Kit
runs the BFF half: it holds the challenge, verifies it, keeps the ticket and attaches it once. A table with a `confirm`
entry needs the verification entry too:

```ts
import { actionConfirmation, ceremonyTable, field } from '@tasselli/sveltekit-bff/ceremonies';

const ceremonies = ceremonyTable({
  entries: {
    ...actionConfirmation(),
    '/projects/delete': {
      kind: 'write', access: 'session', method: 'DELETE', path: '/projects/{id}',
      fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }) },
      confirm: true,
    },
  },
});
```

`confirm: true` marks a signed-in `write`. It excludes `stepUp`, `proof`, `retry`, `uses`, `endsSession` and
`refusal`, so no step-up header and no held proof is ever sent with a confirmable write, and the table refuses the
entry otherwise. The table sets `confirmable: true` on its [route](transport.md); a product route listed first for the
same path without it makes `createBff` throw, when [it finds it](#a-write-on-a-known-version). The table also serves `<operation>/resume` for it (`/projects/delete/resume`
here, mounted like any operation), and `actionConfirmation()` serves `/action-confirmations/verify`. A host before 0.34
answers 404 to the verification, and the capability gate below keeps a confirmable write from going out first.

| Step | What the BFF does |
| --- | --- |
| First call | The browser asks for it with `X-App-Action-Expected: 1` (`client.operation(path, body, { confirmable: true })`). The BFF reads the checked state: without `features.actionConfirmation` it answers 409 `Bff.ActionConfirmationUnavailable` and sends nothing. Otherwise it mints a random operation key (or takes [the page's](#a-key-the-page-chooses)), sends the write with `Idempotency-Key` and `X-Tasselli-Action-Expected: 1`, and no ticket. A call that does not ask for it (the write a page sends after its own classic confirmation) goes without the guard and proceeds as usual on a host that does not challenge. |
| The challenge | A validated 403 `Authentication.ActionConfirmationRequired` is held under the browser's binding: the request id, the method, the digest and the checked fields of the body (at most 8 KiB, else 413 `Bff.InputTooLarge`), the key and the challenge id. At most 4 are held per binding, the oldest dropped, and a held write lapses with its challenge (or its ticket). The BFF answers 403 `Bff.ActionConfirmationRequired` with `challenge`: every member of the host's challenge except its id, and `originalRequestId`. A malformed challenge is 502 `Bff.InvalidBackendResponse` and holds nothing. A method of `methods` the Kit does not speak (Tasselli 0.35's `deviceKey`, offered only to a native client) is left out; a list of nothing else is malformed. The answer leaves no receipt, so the repeat is sent upstream, not replayed. |
| `/action-confirmations/verify` | `{ originalRequestId, phrase? }`: the request id names the held challenge, and the BFF adds its id. `phrase` goes only when the challenge asks for one, and the BFF sends the member as `null` otherwise (Tasselli 0.34 reads it as required): a missing or an extra one is 400 `Bff.InvalidInput` before any call. A held step-up proof goes in the step-up header, and an unmet assurance is 409 `Bff.StepUpRequired`. A mismatch answers 400 `Authentication.ActionPhraseMismatch` with `params.attemptsLeft`; a mismatch, a cooldown (429 `Authentication.ActionConfirmationLimit`) or an expired challenge leave a held proof unspent. The ticket is held like a proof: never in an answer, a receipt or a log. An unknown, expired or other-binding request id is 409 `Bff.ChallengeExpired` or `Bff.BindingChanged`. |
| Resume | The browser repeats the write under the same request id and body. The BFF checks the operation, the method, the body digest and the binding (`Bff.RequestConflict` or `Bff.BindingChanged` otherwise, nothing sent), takes the ticket out of the context, stores that, and sends the write with the ticket and the key of the first send. The ticket goes at most once: it is never repeated after a refresh, a CSRF recovery or a binding change (then 409 `Bff.ChallengeExpired`, and the person confirms again), and the BFF never resends a write by itself. A ticket that lapsed locally is not sent: the write goes without one and the host challenges again. |
| After the send | Success ends the held write. A fresh challenge (`changed`, `stale`, `expired`) replaces it and is shown; the third in a row on a resume that carried a ticket is 409 `Bff.ConfirmationLoop`, and ends the held write. `Authentication.ActionAlreadyCompleted` counts as committed: 409 `Bff.ActionAlreadyCompleted`, with no member of the host's, and the held write ends. An access refusal (403 `Authentication.AccessDenied`, 503 `Authentication.AccessPolicyUnavailable`) keeps it, see below. Any other refusal after a ticket went out ends it. A lost answer stays 409 `Bff.OutcomeUnknown` for the same request id, unless the page chose the key: the write then goes again without a ticket, for a new confirmation. |
| `<operation>/resume` | `{ originalRequestId }`: sends the held write again from the held body, with its ticket when it has one, else without (the host answers a fresh challenge for the same request id and key). For a page that a provider verification took away and brought back with no state. Its success settles the write too: the original request id is answered from the receipt, with nothing sent. |

With `oneTime: true` the answer of the confirmed write carries a secret, such as a new API key, and the browser gets it
once:

```ts
'/keys/rotate': {
  kind: 'write', access: 'session', method: 'POST', path: '/keys/{id}/rotate',
  fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }) },
  confirm: true, oneTime: true, stateless: true, answer: ['secret'],
},
```

The BFF holds only the request of a confirmable write, never its answer, and the receipt says only that the answer went
out: the same request id again, on the write or on its `/resume`, answers 409 `Bff.OneTimeResponseAlreadyDelivered`. A
lost answer is 409 `Bff.OutcomeUnknown`, and the secret in it is lost with it: the person runs the write again and
confirms it again. After a lost answer of `/resume`, the original request id is challenged again instead: have the page
read the record before the person confirms, because the first send may have run. `stateless: true` answers without a state read after the commit.

A write that the host's access policy refuses ([a refused place](session.md#a-refused-place)) did not run, so it stays held
for as long as it would have been. When the host's session scheme refused it, before the endpoint (exactly the
flat `{ code, traceId }` body of a route with `RequireAuthorization`), or the refusal met a refresh before the send, nothing
read the ticket, and it stays held too: `<operation>/resume` finishes the write with no new confirmation. A host that sets
`WriteDenial` for its confirmations must not copy that flat body. In any other shape the host may have read the ticket, so it
is given up, and the resume is answered with a fresh challenge. Only the resume sends a ticket kept this way. The write sent
again by itself goes without it and is challenged, so a `ConfirmDialog` that is opened again asks for a new confirmation
instead of running a write the person may have cancelled.

The BFF checks the host's guard with the capability, not by trusting the page: `features.actionConfirmation` is true
only when the host registered action confirmation and its guard middleware is in the pipeline. A confirmable first call
that reaches an endpoint with no action is refused by the host (400 `Authentication.ActionConfirmationNotConfigured`),
before the handler runs.

The held write is personal data, in the context store (a Durable Object record holds 128 KiB, hence the 8 KiB body
limit). A sign-out, an expiry and a change of binding drop it; `cancel` does not touch it.

The contract test runs the whole round trip against a Tasselli 0.34 host: the challenge, a wrong and a right phrase, the
ticket and key of the first send, an acknowledgement with a body, a changed state and the loop, an expired ticket with a
stale authentication proven again, the guard on a write with no action, a resume from the held body, and the host's
`AlreadyCompleted` for a ticket put back by hand after a lost answer.

## OIDC

The begin route is the product's (`OidcLoginBridge.BeginAsync`), so the product adds one `oidcBegin` entry per provider.
Its answer, `200 { authorizationUrl }` or a 302 with `Location`, is checked against the provider's `authorizeHosts`
(HTTPS, no credentials, no port) and kept in `context.pending`; anything else answers 502 `Bff.InvalidBackendResponse`.
The provider must be in the configured `providers` (else 409 `Bff.ProviderUnavailable`) and in the registry. The browser
gets `value: { navigate }` and opens `oidc.navigatePath` (default `/api/oidc/navigate`), which answers 303 to the kept
URL once; without one it answers 303 to `oidc.returnPath`. A [test](#test-the-connection-of-a-provider) differs in two
points: the page gets the host's answer to a begin that fails, and the configured `providers` are not asked.

`oidcCallback(provider)` forwards the provider's answer to `/auth/oidc/callback/{provider}` (`oidcCallbackPath` of the
table, or the entry's `callbackPath`): a GET with its query, or a form_post, an `application/x-www-form-urlencoded`
POST of at most 32 KB. The backend cookies of the answer (continuation, intent and nonce deletions) go to the context.
The backend's redirect must name a local path, and the browser always goes to
`oidc.returnPath`, never to the backend's `Location`. Any failure (no flow for this provider, a refused answer, a
foreign location) is kept as `flowError` and the browser goes to `oidc.returnPath` all the same. A failed callback
leaves the pending flow until it expires (5 minutes), so a callback request anyone can
send cannot end a login in progress, and the real callback that follows clears `flowError`. The callback is sent
straight through the transport with the backend cookies: never through the session's rebind and retry, so the
provider's code is sent once.

That page finishes with `/login/oidc/complete`, as soon as it opens. The flow stays until then, with the cookie of the
host that the completion spends:

- The state keeps its `flow`, so a [`cancel`](#mount-the-routes) of that scope drops the flow and the cookie: nobody can
  complete the login after it. A new begin and any other sign-in do the same.
- The page has 5 minutes from the callback, as long as the host keeps its cookie. After them the flow
  and its cookie are gone, whoever opens the page again, and the person starts over. A page that asks something before
  the completion must do it within that time.
- A completion the host refuses ends the flow when the host takes its cookie back. With `Authentication.AccountNotLinked`
  the flow stays as long as the registration (`registrationExpiresAt`), so the product's route can register the person
  and the page complete again.

### Apple's form_post

Apple answers with a form_post: a cross-site POST from `https://appleid.apple.com`, which never carries the
`SameSite=Lax` context cookie. The begin therefore sets a flow cookie, `<contextCookie>-oidc` (`__Host-app-context-oidc`
by default): `Secure`, `HttpOnly`, `Path=/`, `SameSite=None`, `Max-Age=300`. Its value is opaque: the context id, a
random nonce of this flow and the flow's expiry, sealed with AES-256-GCM under a subkey of `STATE_KEY`, so the browser
never holds the context id outside the context cookie, and a copy of the flow cookie opens nothing but this flow's
callback. It lives only as long as the flow at its provider:

- Only `oidcCallback` and `oidcOwnCallback` read it, only on a POST without the context cookie, and only for a stored context whose OIDC
  flow is still at its provider and holds the same nonce (compared in constant time). Every other request, a stale,
  tampered, foreign or replayed cookie, or none at all, goes to `oidc.returnPath` without a backend call, and
  creates, stores or sets nothing. A cross-site GET never opens a context through it. Concurrent posts of one cookie
  run one after the other, and only the first finds its flow.
- A successful callback and a `cancel` of the flow delete it; a new begin replaces it. A failed callback leaves it with
  the flow, as for a GET callback, until the flow expires.
- It keeps the `__Host-` prefix, so its path is `/`: a cookie scoped to the callback path would need `__Secure-`, which
  another host of the same site can set with `Domain`, naming its own context, so that a person's Apple sign-in
  finished in the attacker's context. The scope is enforced by the server instead.
- Every OIDC flow sets it, whatever the provider's response mode: the Kit does not know whether a runtime provider is
  configured for form_post.

Every POST callback also needs an `Origin` of the provider it serves: `https://<host>` for each of its
`authorizeHosts`, or a `localProvider`'s origin. Any other origin, `Origin: null` or none goes to `oidc.returnPath`
without opening a context or calling the backend, whatever SvelteKit's `trustedOrigins` admit. On the fixed callback and
on an own return address the origin must belong to the provider of the flow in progress, or the flow records
`Bff.CsrfRejected` (403) as its `flowError` and stays. A GET callback is a top-level navigation and carries no meaningful
`Origin`, so the check is on POST only.

The product must:

- add `providers.origins` to SvelteKit's `csrf.trustedOrigins` (`sveltekit({ csrf: { trustedOrigins: [...providers.origins] } })`
  in `vite.config.ts`), so SvelteKit admits the form post from `https://appleid.apple.com`. SvelteKit refuses a form
  POST from any other origin, `Origin: null` or none with 403 before the Kit runs. The trusted origins apply to every
  form route of the app: the Kit's callback admits only the flow provider's origin and its other routes need the
  synchronizer token and the exact public `Origin`, but product form actions should check theirs, or list the
  callback in [`crossOriginWrites`](hooks.md#writes-from-another-origin), which refuses the provider's origin everywhere else;
- add the same origins to the CSP `form-action` directive when its pages set one;
- mount `POST` (and `GET` for a query callback) of `oidcCallback` at the callback path registered with the provider, or of
  `oidcOwnCallback` for [a return address of its own](#a-return-address-for-each-provider).

### Runtime providers and a fixed callback

Tasselli's runtime external login (`ExternalLoginBridge`) answers every provider on one fixed callback,
`/auth/external/callback`, unless its definition has
[a return address of its own](#a-return-address-for-each-provider), and finds the provider from the protocol state. An
`oidcBegin` entry names the fixed callback with `callbackPath`:

```ts
ceremonyTable({
  entries: {
    '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
    '/oidc/discord/begin': oidcBegin({ provider: 'discord', path: '/account/external/discord/begin', callbackPath: '/auth/external/callback' }),
  },
});
```

- `callbackPath` (entry) and `oidcCallbackPath` (table) are an absolute path with one `{provider}` segment or none.
  Every entry of a provider names the same callback, a table has at most one fixed callback, and two providers never
  share a `{provider}` callback; anything else throws `TypeError` at construction. `table.callbackPath(provider)` is
  the provider's callback and `table.sharedCallbackPath` the fixed one.
- `oidcCallback()`, without a provider, serves the fixed callback: it forwards the flow in progress when its provider
  returns there, by query or form_post, with the guarantees of a provider callback (one flow per browser, the
  allowlisted transport route, a local redirect only, the flow cookie for a cross-site POST, `flowError` and outcomes).
  A flow of a provider-path provider is not forwarded there, nor a fixed-callback flow by `oidcCallback(provider)`:
  either answers `Bff.FlowExpired`. `oidcCallback(provider)` throws `TypeError` for a provider on the fixed callback,
  and `oidcCallback()` for a table without one.
- Each runtime provider still needs a registry entry with its authorization hosts (`defineProvider`) and its id in
  the configured `providers`. To [test its connection](#test-the-connection-of-a-provider) the registry entry is enough.
- The host side is Tasselli 0.30's `AddTasselliIdentityExternalLogin` with `UseTasselliExternalLoginCallbacks`
  (`fabricators.tasselli.runtimeLogin`). The contract suite runs it against a 0.32 and a 0.30 host with two runtime
  providers, by query and by form_post: the begin cookies stay with the flow, both finish through
  `/login/oidc/complete`, a callback by the other method or over the host's form limits records the host's
  `Authentication.ExternalRejected` as `flowError` and keeps the flow, and a link and a reauthentication report their
  own outcome.

#### A return address for each provider

A definition of Tasselli's runtime external login with `UseOwnCallback` answers on a return address of its own,
`/auth/external/return/` and 64 lowercase hexadecimal characters, and the host refuses an answer that arrives on another
one. Mount one route for all of them, under the same public path base as the fixed callback:

```ts
// src/routes/auth/external/return/[address]/+server.ts
export const GET = bff.oidcOwnCallback();
export const POST = bff.oidcOwnCallback();
```

- **Mount it before the host turns the option on.** Without the route the person comes back from the provider to a 404 of the
  site, and nothing reaches the host. It needs Tasselli 0.40, whose definitions have `UseOwnCallback`; with an older one
  nothing uses the route.
- **The table does not change.** The entries keep `callbackPath: '/auth/external/callback'`, whether the definition uses its
  own address or the shared one, so a definition can change without a new release of the site. An own address as
  `callbackPath` or `oidcCallbackPath` throws `TypeError` at construction, and so does `oidcOwnCallback()` for a table without
  a fixed callback.
- **The address comes from the request.** The Kit forwards the last segment of the path the browser asked for, never one of
  the flow in progress, and does not compare it: the host decides. A segment of another form, an encoded one included, goes to
  `oidc.returnPath` without a backend call; no outcome or `flowError` is recorded, and a flow in progress stays as it is.
- All else is as in `oidcCallback()`: one flow per browser, query and form_post, outcomes, return pages, cookies and limits.
- The [request limit](session.md#limit-the-requests-of-a-client) and the rules of a proxy for `/auth/external/callback` do not
  cover `/auth/external/return/`: add it.
- With [`crossOriginWrites`](hooks.md#writes-from-another-origin), list the route once, as the site mounts it and with its
  base path: `/auth/external/return/[address]`. It covers the own address of every provider that answers by form_post.
- SvelteKit's `csrf.trustedOrigins` still has to name the origin of a provider that answers by form_post. Many tenants of one
  provider share its origin; an origin that is not listed yet needs a new release of the site.

One flow runs per browser, and its cookies are its own:

- The bridge cookies the begin answer set (`.AspNetCore.Correlation.*`, `.AspNetCore.OpenIdConnect.Nonce.*`,
  `__Host-tasselli.oidc.*`, `__Host-tasselli.external.*`, under their fixed Tasselli names) are kept with the flow,
  each Set-Cookie line applied on its own.
- A new begin ends the flow in progress and drops its cookies, so a Google flow and a Microsoft flow never share the
  jar: a callback of the superseded flow finds no flow (`Bff.FlowExpired`) and reaches no backend.
- A finished flow, a cancel (`/api/cancel`) and an expired flow take their cookies with them.
- A replayed callback of a finished flow finds no flow and reaches no backend.
- State, nonce and PKCE are the host's: Tasselli 0.29 sends `code_challenge` (S256), `nonce` and `state` for Google and
  Microsoft and checks them on the callback. A forged state answers `Authentication.ExternalRejected` and leaves the
  flow, so the genuine callback still completes. A provider refusal (`error=access_denied`) answers the same code and
  spends the state at the host, so the person starts again or cancels.

`oidcBegin({ provider, path, access, stepUp, returnPath, purpose })`: `returnPath` is the local page this flow returns to
instead of `oidc.returnPath`, for example the security settings for a link started there (`access: 'session'`, with
`stepUp: 'proof'` when the product route needs a verification); `returnTarget` must accept it. A callback without its
flow lands on `oidc.returnPath`.

### Sign in with a provider's native SDK

An app shell, a native app that shows the web app in a web view, can sign in with the provider's own sheet instead of a
redirect. The web view holds the cookie of the BFF, and the end is the same browser session. A native client with tokens of
its own does not use the BFF.

```ts
import { ceremonyTable, field, oidcNative } from '@tasselli/sveltekit-bff/ceremonies';

const ceremonies = ceremonyTable({
  entries: {
    // The backend maps /auth/oidc/acme/native/begin and /auth/oidc/acme/native/complete.
    ...oidcNative({ provider: 'acme', path: '/auth/oidc/acme/native', answer: ['clientId'], fields: { code: field.text(2048, { optional: true }) } }),
  },
});
```

| Operation | Upstream | Browser fields | Notes |
| --- | --- | --- | --- |
| `/oidc/<provider>/native/begin` | POST `<path>/begin` | none | start; one-time value `{ nonce, expiresAt }` and the members in `answer` |
| `/oidc/<provider>/native/complete` | POST `<path>/complete` | `nonce` (43 characters), `idToken` (up to 16,384), and `fields` | no value; spends the challenge before the send |

1. The page calls the begin. The BFF keeps the challenge id: it never reaches the page, and `answer` cannot name it.
2. The page asks the shell for the provider's sheet with that nonce and gets an ID token.
3. The page calls the completion. The BFF adds the challenge id.
4. The host has recorded the login in its continuation cookie, as a callback does. The page calls `/login/oidc/complete`,
   which signs in or asks for the second factor. The flow waits for it for 5 minutes, and a `cancel` of its scope ends it, as
   after a redirect. The state carries no `oidc` outcome: the page knows it from the completion's answer.

The begin and the completion end any other sign-in in progress in this browser. The host answers without an envelope: plain
JSON to the begin, and nothing more than a success, such as a 204, to the completion. The Kit does not look the provider up in the configured `providers`: the host decides.

| The completion sent again | Answer |
| --- | --- |
| The same request id, after a success | The first answer, from the receipt |
| The same request id, after a refusal | 409 `Bff.ChallengeExpired`: the challenge is spent, begin again |
| The same request id, after a lost answer | 409 `Bff.OutcomeUnknown` |
| A new request id | 409 `Bff.ChallengeExpired`, nothing sent |

A begin sent again under its request id answers 409 `Bff.OneTimeResponseAlreadyDelivered`: begin under a new one. A browser
holds one challenge at a time. A passkey begun after the native sign-in replaces it, also one that
[`passkeyAutofill`](ceremonies-ui.md) starts, so an app shell should leave that option off.

Tasselli maps no native route for a sign-in. The host maps the two over the bridge and binds them to the browser's client:

```csharp
OidcLoginContext context = TasselliOidcLogin.CreateContext(http, "/");
OidcNativeChallenge challenge = await bridge.BeginNativeAsync(
    http, acme, clientId: "ios", context, clientBinding: context.ContextId);
return Results.Ok(new { challengeId = challenge.Id, challenge.Nonce, challenge.ExpiresAt });
```

The provider has to list that client, with the audience of its ID tokens. It lists none by default, and the begin then throws:

```csharp
NativeClients = [new OidcNativeClient("ios", ["<client id of the app>"])] // on the OidcProvider `acme`
```

The completion makes the same context and calls `CompleteNativeAsync`, which throws an `InvalidOperationException` with the
message `Authentication.ExternalRejected` when it refuses. Catch it and answer a 4xx with that code. Left alone it becomes a
500, which the BFF reads as a lost answer: the page gets a 5xx for a refusal, and `Bff.OutcomeUnknown` when it sends the
request again.

### Purposes and outcomes

`oidcBegin({ purpose })` names what the flow is for, as the product's begin route sets it on the Tasselli 0.29
`OidcLoginContext`:

| Purpose | Begin route | Finished by | Then |
| --- | --- | --- | --- |
| `login` (default) | `TasselliOidcLogin.CreateContext` | the callback records the outcome in the continuation cookie | the page calls `/login/oidc/complete` |
| `link` (`access: 'session'`) | an `OidcLoginContext` with `OidcLoginPurpose.Link` | the product's `IOidcLoginCompletion`, during the callback | nothing more: the link is done |
| `reauthenticate` (`access: 'session'`) | an `OidcLoginContext` with `OidcLoginPurpose.Reauthenticate` and its `Reauthentication` binding, on a provider with `SupportsReauthentication` | the product's `IOidcReauthenticationAuthority.CompleteAsync`, during the callback, after Tasselli checked the fresh `auth_time` and the expected identity | the product's own route reads what its authority recorded |
| `test` (`access: 'session'`) | `ExternalLoginBridge.BeginTestAsync`, for a runtime provider (Tasselli 0.40) | Tasselli, during the callback; nobody is signed in | the page [reads the result](#test-the-connection-of-a-provider) |

The flow's outcome reaches its return page once, as `oidc` of the next `getState` answer:
`{ provider, purpose, outcome: 'completed' | 'rejected', code? }`. `completed` means the backend accepted
the callback and, for a link or a reauthentication, the product's completion ran without error. For a test it means that
there is a result to read, not that the test passed. `rejected` carries the
backend's code (a product completion that throws answers `Authentication.ExternalRejected`). A callback without its
flow sets no outcome: it is a request anyone can send cross-site, nothing reached the backend, and so nothing can be
forged into the next state. It still sets `flowError` to `Bff.FlowExpired`, as before; render that neutrally (start
again), never as a security event. A login failure is also kept as `flowError`, as before; a failed link,
reauthentication or test is not, so the login page never reads it. The outcome lives at most 5 minutes.

The reauthentication result path: the Kit never sees a proof or an elevation from the provider. The product's
authority records its completion (for example against the `ActionBinding` it put in the context), and the protected
action checks that record server-side. If the authority opens an elevation window instead, the next state read shows it
(`identity.session.elevation`), and `stepUpWrite` uses it.

The contract suite runs both flows against Tasselli 0.32, 0.30 and 0.29 hosts with a synthetic OpenID provider: a Google-profile
provider and a single-tenant Microsoft-profile provider (a tenant Guid, so Tasselli's multi-tenant issuer rules do not
apply). Real provider registrations are not part of the Kit's tests.

### Test the connection of a provider

An administrator can try a [runtime provider](#runtime-providers-and-a-fixed-callback) before people sign in with it. The
browser goes to the provider and comes back, and a page shows what the provider sent or the step that failed. Nobody is
signed in, and the administrator's session does not change. It requires Tasselli 0.40.0 and the two host routes of its
guide: a `POST` that begins the test and a `GET` that reads the result.

The product writes two entries. The first one, in the table, begins the test:

```ts
'/settings/sign-in/entra/test': oidcBegin({
  provider: 'entra', path: '/settings/sign-in/entra/test', access: 'session', purpose: 'test',
  returnPath: '/settings/sign-in/entra/result', callbackPath: '/auth/external/callback',
}),
```

The second one is the load of the result page. The `GET` it calls goes in the `routes` of `createBff`:
`{ method: 'GET', path: /^\/settings\/sign-in\/entra\/test$/ }`.

```ts
// src/routes/settings/sign-in/entra/result/+page.server.ts
import { AppError } from '@tasselli/sveltekit-bff/transport';
import { bff } from '#lib/server/bff.ts';

export const load = (event) =>
  bff.layer.withContext(event, async (context) => {
    try {
      const answer = await bff.session.authenticatedUpstream(event, context, '/settings/sign-in/entra/test');
      return { test: answer.data };
    } catch (error) {
      // The guide's route answers 404 when this browser has no result: no test yet, or one that is too old.
      if (error instanceof AppError && error.status === 404) return { test: null };
      throw error;
    }
  });
```

The page with the button begins the test, and shows the reason when the host could not begin it:

```ts
const { value } = await client.operation<{ navigate?: string }>('/settings/sign-in/entra/test');
if (value?.navigate) location.assign(value.navigate);
else failed = value; // the object the host answered
```

- **A begin that fails** has no address to open. The JSON object the host answered with status 2xx, or with the 422 of the
  guide, is then the `value` of the operation, as it is. No flow is kept. Any other status is an error of the operation, as
  for every begin. An object with a member `navigate` answers 502 `Bff.InvalidBackendResponse`: the page follows that member,
  and only the Kit names it.
- **The outcome** `completed` says that there is a result to read. The result says whether the test passed. After `rejected`
  there is none: offer the test again.
- **Both return paths name the same page:** the `ReturnPath` of the host's route and the `returnPath` of the entry. The
  browser goes to the one of the entry.
- **The provider needs its registry entry** (`defineProvider`), which decides the hosts the browser may go to. It does not
  need its id in the configured `providers`, so you can test it before you offer it. Until then a sign-in with it answers
  409 `Bff.ProviderUnavailable`. An address on another host answers 502 `Bff.InvalidBackendResponse`: with a new provider,
  check its `authorizeHosts` first.
- **A draft under a key of its own**, such as the `entra-draft` of Tasselli's guide, is one more provider for the Kit: it
  needs its own registry entry and its own two entries.
- **Some mistakes never come back.** With a wrong client id or callback address the provider shows its own error page and
  does not send the browser back, so there is no outcome and no result. Say so next to the button, with the callback
  address to register: the shared one, or [the provider's own](#a-return-address-for-each-provider), which a draft under
  another key does not share.
- **The result is per browser.** The Kit keeps it on the server for the five minutes the host gives it, and never sends its
  cookie to the browser. A reload shows it again. A new test drops it, also one that cannot begin, and so does a sign-out.
  Another flow does not.
- **The name, the email, the methods and the error code are text of the provider.** Show them as text, which Svelte escapes
  by default, and never with `{@html}`.
- `stepUp: 'proof'` works as for a link. With `prepare` or `handoff` the entry throws `TypeError` at construction.

The Kit's tests use a synthetic provider. Try yours once by hand.

### Tasselli provider reauthentication

Tasselli 0.33's `AddTasselliIdentityOidcReauthentication` serves the flow itself, so a person who signs in only through
a provider (no password) can prove the first factor again there and get the Primary step-up proof that
`/reauthentication/password` gives a password user: sent with a factor enrollment, it raises the session to
MultiFactor instead of answering `signInAgainForMfa`. It requires Tasselli 0.33.0. `providerReauthentication` makes the
begin of one provider, keyed by its operation path; the completion is in the default table:

```ts
import { ceremonyTable, providerReauthentication } from '@tasselli/sveltekit-bff/ceremonies';

ceremonyTable({
  entries: {
    ...providerReauthentication({ provider: 'google', returnPath: '/settings/security' }),
    ...providerReauthentication({ provider: 'microsoft', returnPath: '/settings/security' }),
  },
});
```

1. **Begin.** `/reauthentication/external/<id>/begin` is a signed-in `oidc-begin` entry (purpose `reauthenticate`) for
   Tasselli's `POST /auth/identity/reauthentication/external/<id>/begin`. It sends `{ returnPath }` with the session's
   CSRF token from the public origin; `returnPath` is required, a local path checked by `returnTarget`, and must be the
   page that carries on (the security settings, where `SecurityPanel` resumes an enrollment). From 0.4.3 the browser
   may name its own page in the begin body, `{ returnPath }`, so a step-up comes back to the page that asked for it,
   query included (`StepUpDialog` sends its page). The Kit checks it (`isReturnPath`: a local path of at most 512
   characters with an optional query of RFC 3986 query characters; no `//` anywhere, no `\`, no `#`, no control
   character, no percent-encoding of `/`, `\`, `%` or a control character), answers 400 `Bff.InvalidInput` and sends
   nothing otherwise; a page the product's `returnTarget` refuses falls back to the entry's `returnPath`. It keeps it in the server-held flow and sends it to
   Tasselli, which checks it again and binds it in its own context; the redirect after the callback goes to the page
   kept at the begin, never to one read from the callback. Tasselli 0.33.0 refuses a query (400
   `Authentication.InvalidInput`): the Kit then sends the begin once more with the path alone, which 0.33.0 checks, and
   the browser still comes back to the whole page. The entry's own `returnPath` may carry a query too. The answer
   `{ authorizationUrl }` is checked against the provider's hosts and kept, the browser gets `value: { navigate }`,
   and the bridge cookies go with the flow, as for any begin. A host before 0.33 answers 404, which reaches the
   browser as it is, and nothing is kept. The provider must be configured and registered, as for `oidcBegin`.
2. **Callback.** `oidcCallback(<id>)` forwards it as any flow's. Tasselli checks the expected issuer and subject and a
   fresh `auth_time`, and sets its handoff cookie (`<prefix>reauthentication`, kept by `sealedContext`, never sent to
   the browser). The flow then stays for 5 minutes, Tasselli's handoff lifetime, under the binding it began under,
   and the return page reads `oidc: { provider, purpose: 'reauthenticate', outcome: 'completed' }` once. A refusal
   (403 `Authentication.ReauthenticationRejected`, for example another person at the provider) reads `rejected` with
   that code and never sets `flowError`. A callback once the flow came back reaches no backend. Tasselli requires
   `auth_time` in the provider's ID token and never weakens it: without it every callback is refused (the Kit reads
   `rejected`, and Tasselli 0.33.1 logs a warning that names the provider and the missing claim). Microsoft Entra ID
   sends `auth_time` only as an optional claim: in the Microsoft Entra admin center open Entra ID, App registrations,
   the application, Token configuration, Add optional claim, token type ID, claim `auth_time`, Add (in the manifest,
   `"optionalClaims": { "idToken": [{ "name": "auth_time", "essential": false }] }`). Google signs with
   `https://accounts.google.com` or the bare `accounts.google.com`; Tasselli 0.33.1 takes both for the Google profile
   and for a link stored with either, and 0.33.0 refuses the bare one.
3. **Complete.** `/reauthentication/external/complete` (no body) spends the flow before the send and posts `{}` with
   the handoff cookie; Tasselli deletes the cookie and answers `{ proof, assurance, expiresAt }`, which the Kit holds
   (`elevation.holdProof`, for `proofLifetimeMs`, 60 seconds by default) and sends once in the step-up header with the
   next step-up write, an enrollment begin included. Without a flow back from its provider (never begun, refused,
   lapsed, spent) it answers 409 `Bff.FlowExpired`, under another binding 409 `Bff.BindingChanged`, and nothing is
   sent. A Tasselli refusal passes as it is (400 `Authentication.InvalidProof`, 401 `Authentication.StepUpRequired`).
   While the Kit holds such a proof, unused and under the binding it was held under, the state carries
   `stepUpProof: { expiresAt }` (0.4.3, any Tasselli version), so a page that asks for a step-up before its write
   knows it need not go back to the provider; `StepUpDialog` answers such a request at once.

The native completion (`/reauthentication/external/<id>/native/complete`) is not a BFF operation, unlike a
[sign-in with the native SDK](#sign-in-with-a-providers-native-sdk): the BFF holds browser sessions only, and Tasselli serves that route to native sessions alone. The state lists linked providers in
`reauthentication.providers` on older hosts too (for a product's own `reauthenticate` flow), so whether to offer the
flow is the product's choice, made with the list it gives the UI (`reauthenticationProviders` of `StepUpDialog` and
`SecurityPanel`), not read from the state alone.

The contract suite runs it against a Tasselli 0.33 host for a provider-only person: begin, the stub provider, callback,
completion, then an authenticator enrollment that raises the session; a provider answer for another person is
rejected; on 0.32, 0.30 and 0.29 the begin answers the host's 404.

### Product bridges: prepare, begin, resume, registration

A product whose OIDC routes take a server-issued continuation (a prepare route that answers `{ continuation }`, a
begin that takes it, a resume after the provider, and an external registration) declares the bridge in its table. The
Kit holds the continuation; the browser never sees or sends it.

```ts
ceremonyTable({
  entries: {
    '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/identity/oidc/google/begin', prepare: { path: '/identity/oidc/google/prepare' } }),
    '/oidc/microsoft/begin': oidcBegin({ provider: 'microsoft', path: '/identity/oidc/microsoft/begin', prepare: { path: '/identity/oidc/microsoft/prepare' } }),
    '/oidc/resume': oidcResume({ path: '/identity/oidc/resume' }),
    '/oidc/registration': { kind: 'write', access: 'anonymous', method: 'POST', path: '/identity/oidc/registration', fields: { username: field.text(100), email: field.text(254) }, flowContinuation: 'continuation', envelope: false },
    '/oidc/registration/complete': { kind: 'login', access: 'anonymous', method: 'POST', path: '/identity/oidc/registration/complete', fields: { token: field.text(12) }, requestId: 'step', flowContinuation: 'continuation', envelope: false },
  },
});
```

1. **Begin.** `oidcBegin({ prepare: { path, member?, field? } })` first POSTs `{}` to `prepare.path` (anonymous, or
   signed-in for `access: 'session'`; with `stepUp: 'proof'` the held step-up proof goes with this call, where the
   product checks the assurance of a link, and the begin sends none), takes `member` (default `continuation`) from a plain body or a Tasselli
   envelope (16 to 2048 characters of `A-Z a-z 0-9 . _ ~ + / = -`, else 502 `Bff.InvalidBackendResponse`), and
   sends `{ [field]: continuation }` (default `token`) to the begin route. The flow keeps the continuation and the
   digest of the browser binding it was issued under, and the bridge cookies the prepare and begin answers set. The navigation is checked as for any begin.
2. **Callback.** On success the begin's spent correlation, nonce and intent cookies leave; bridge cookies the
   callback itself set stay with the flow. The flow waits in phase `returned` for `oidc.continuationLifetimeMs`
   (15 minutes by default, at most an hour; the backend's own lifetime still applies), and the return page reads
   `oidc: { provider, purpose, outcome: 'completed', next: 'resume' }`. A failed callback behaves as for any flow. Once
   the flow came back, any further callback (forged or replayed) reaches no backend and changes neither the outcome
   nor `flowError`.
3. **Resume.** `oidcResume({ path, field?, fields?, envelope? })` sends `{ [field]: continuation, requestId }` (the
   request id is kept across a lost answer, as a login step's). A `signedIn` or `secondFactorRequired` answer goes
   through the session like a login step and ends the flow. Any other answer passes only `status` (a lower-case name)
   as `value`: `registration-required` keeps the flow for the registration entries, every other status (`linked`, a
   reauthentication result) ends it. A `proof` in the answer (a string or `{ token, expiresAt }`) is held as the
   step-up proof and never reaches the browser. A status listed in `proofStatuses` (default `reauthenticated`) must
   carry a valid proof. On every other status `proof: null` reads as absent (a product writes its nullable proof on
   every resume, `linked` included), and a present proof is checked strictly (502 `Bff.InvalidBackendResponse` when
   malformed). `registration-required` is not a verification: any proof it names other than absent or `null` is
   refused with that 502, never held. A refused resume (a 4xx) ends the flow.
4. **Registration.** An anonymous `write` or `login` entry with `flowContinuation: '<field>'` gets the continuation
   under that field. Its own browser fields cannot name it. A login entry (`requestId: 'step'`) signs the new person
   in and ends the flow; a refusal (a wrong code) keeps it.

The order is enforced: the resume runs only once the flow came back (`returned`), and the registration entries only
after a resume answered `registration-required`. Out of order, without a returned flow, after its lifetime, or before
the callback, an entry that needs the continuation answers 409 `Bff.FlowExpired` and sends nothing. Under another backend binding (a new client cookie since the prepare) it answers
409 `Bff.BindingChanged`, sends nothing and ends the flow. `cancel`, a new begin, a sign-in and a sign-out end it as
any OIDC flow. Product routing, domain admission (who may register, which domains are admitted) and the meaning of
each status stay in the product's routes and pages.

The contract suite runs the bridge against stand-in product routes on the Tasselli 0.32, 0.30 and 0.29 hosts, with the Google- and
Microsoft-profile synthetic providers: a linked person signs in through prepare, begin, callback and resume; an
unlinked one gets `registration-required`, registers and signs in with the mailed code; a browser-supplied
continuation is refused as an unknown field; another browser has no flow.

## Errors added by the ceremonies

| Code and status | When |
| --- | --- |
| `Bff.InvalidInput`, 400 | Not a JSON object, an unknown field, a field of the wrong type or size |
| `Bff.InvalidRequestId`, 400 | `X-App-Request-ID` missing or malformed |
| `Bff.SignInRequired`, 401 | A replay of a signed-in operation without a session; a restricted or policy-checked operation without one |
| `Bff.SessionRestricted`, 403 | A restricted session the entry's `restrictions` do not list |
| `Bff.OperationRefused`, 403 | The entry's `allow` refused |
| `Bff.MethodNotAllowed`, 405 | A method the operation does not take |
| `Bff.RequestConflict`, 409 | A request id, or a key the page chose, reused with another path or body |
| `Bff.OutcomeUnknown`, 409 | A retry of a write whose outcome is unknown, without `retry` or a key the page chose |
| `Bff.OneTimeResponseAlreadyDelivered`, 409 | A retry of a one-time answer |
| `Bff.BindingChanged`, 409 | A replay under another backend binding; a bridge continuation used under another binding; a provider reauthentication completed under another binding than its callback's |
| `Bff.FlowRequired`, 409 | A `cancel` without a session that does not name the sign-in under way |
| `Bff.FlowExpired`, 409 | A second factor or an OIDC callback without its flow; a bridge entry without a returned flow; a provider reauthentication completion without its flow back from the provider |
| `Bff.ChallengeExpired`, 409 | A completion without its held challenge, or a step-up completion whose challenge is held under another binding; a verification or a resume with no held write; a confirmable write whose ticket the session could not send again |
| `Bff.ActionConfirmationUnavailable`, 409 | A confirmable first call while the state does not say the host can challenge; nothing was sent |
| `Bff.ActionConfirmationRequired`, 403 | A confirmable write was challenged; `challenge` carries what the person confirms (never the challenge id) |
| `Bff.ActionAlreadyCompleted`, 409 | The host says this ticket and request already took effect: a success, with no value |
| `Bff.ConfirmationLoop`, 409 | A third fresh challenge in a row on a write sent again with its ticket |
| `Bff.ChallengeMethodMismatch`, 400 | A completion with `alternatives` while the challenge of another method of its step is live under the current binding |
| `Bff.MethodNotOffered`, 400 | A second-factor step whose `factor` the pending login does not offer (a stable code; map it where a product used its own) |
| `Bff.ProviderUnavailable`, 409 | An OIDC begin, other than a test, for a provider the configuration does not enable |
| `Bff.PasswordTooLong`, 422 | A `field.password()` over its size; `params.field` names it |
| `Bff.InputTooLarge`, 413 | A body over 65536 bytes (32 KB for a callback), also of a form without JavaScript, or a confirmable write whose checked body is over 8192 bytes |
| `Bff.JsonRequired`, 415 | A write that is not `application/json` |
| `Bff.OidcCallbackRejected`, 502 | The callback answer was not a redirect to a local path (kept as `flowError`) |
