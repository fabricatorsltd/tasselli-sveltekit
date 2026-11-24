# Serve the login and security ceremonies

`@fabricatorsltd/tasselli-sveltekit-bff/ceremonies` turns the Foundation identity routes into BFF operations the
browser calls: password, second-factor, passkey, email-link and OIDC login, password reset and change, step-up,
factor enrollment and removal, recovery codes and the session functions. Each operation admits the browser write,
keeps a receipt of it, adds what only the BFF holds (backend request ids, the login continuation, challenge ids,
step-up proofs) and answers `{ state, value }`. Written against Foundation 0.28.0. Workers-safe, but it needs a
context store, as [`/session`](session.md) does.

## Compose the BFF: `createBff`

The root entry composes the context layer, the session and its transport, step-up and the ceremonies from one
options object:

```ts
// src/lib/server/bff.ts
import { createBff } from '@fabricatorsltd/tasselli-sveltekit-bff';
import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';
import { fileContextStore } from '@fabricatorsltd/tasselli-sveltekit-bff/context/file-store';
import { google } from '@fabricatorsltd/tasselli-sveltekit-bff/providers';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' }, sealedContext: true });

export const bff = createBff({
  config,
  store: fileContextStore({ directory: process.env.APP_STATE_DIRECTORY! }),
  routes: productRoutes, // the upstream routes the product calls
  product: productContext, // from defineProductContext
  providers: [google()],
  returnTarget: (view) => (knownViews.has(view) ? view : undefined),
  ceremonies: ceremonyTable({ enable: [...] }), // default: every Foundation ceremony
  oidc: { returnPath: '/login/oidc' },
});
```

| Option | Goes to | Default |
| --- | --- | --- |
| `config`, `store`, `product`, `lifetimeMs` | `createContextLayer` | `config` and `store` required |
| `routes`, `send`, `idempotency`, `headers`, `responseHeaders`, `extraHeaders`, `presentation`, `timeoutMs` | the transport of `createSession` | no product routes |
| `session`, `csrf`, `onUnauthorized`, `stateProduct`, `preferredLocale` | `createSession` | `sealedContext()`, `foundationSession()` |
| `stepUp: { strategy, proofLifetimeMs }`, `returnTarget` | `createElevation` | `elevation()`, 60 seconds |
| `providers` | a provider registry (an array or a `providerRegistry`) | none |
| `ceremonies`, `oidc`, `receipts` | `createCeremonies` (`ceremonies` is the table) | every Foundation ceremony |
| `clientHeaders: { csrf, requestId }` | `admitWrite` and the operations | `X-App-CSRF`, `X-App-Request-ID` |

It returns `config`, `layer`, `session`, `transport`, `elevation`, `ceremonies` and `providers`, plus the handlers
`operation`, `getState`, `navigate`, `oidcCallback` and `cancel`. The ceremony routes are added to the transport for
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
export const POST = bff.oidcCallback('google'); // Apple's form_post
```

`operation(path)` throws `TypeError` for a path the table does not hold.

## The state

`getState` answers the [session state](session.md#the-authentication-state) with two members:

- `csrf`: the context's synchronizer token, sent back as `X-App-CSRF` on every write. Reading the state stores the
  context and sets its cookie, so the browser can write.
- `flowError`: the code of a flow that failed outside an operation (an OIDC callback), until the next login step,
  OIDC begin or `cancel`.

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

A receipt is keyed by the request id, the operation path and the SHA-256 of the raw body, and lives 10 minutes (at
most 32 per browser; `receipts: { lifetimeMs, max }`).

- The same id with another path or body answers 409 `Bff.RequestConflict`.
- The receipt is stored as unknown before the backend is called. A retry while it is unknown (the BFF stopped or the
  backend failed with a 5xx) answers 409 `Bff.OutcomeUnknown`: the write may have happened, so the browser reads the
  state instead of repeating it.
- A refusal below 500 removes the receipt, so the same id can run again.
- A success keeps the answer and the digest of the backend binding. A retry replays it without calling the backend;
  for a signed-in operation only while the person is still signed in (else 401 `Bff.SignInRequired`) and on the same
  binding (else 409 `Bff.BindingChanged`).
- One-time answers (TOTP enrollment secrets, recovery codes) are never stored; a retry answers 409
  `Bff.OneTimeResponseAlreadyDelivered`.
- Sign-in and every end of a session clear the receipts.

### Answers

`{ state, value? }`, with `Cache-Control: private, no-store`. `state` is the state after the operation, and `null`
after a ceremony start (a challenge, an enrollment begin, an OIDC begin). `value` carries only what the browser
needs: never a proof, a continuation, a challenge id, a backend CSRF token or a cookie. Errors are the Kit envelope
of [`errorResponse`](transport.md#errors).

## The Foundation table

| Operation | Upstream | Browser fields | Notes |
| --- | --- | --- | --- |
| `/login/password` | POST `login/browser/password` | `login`, `password`, `persistent?`, `context?`, `loginInformation?` | login step |
| `/login/second-factor/totp`, `/recovery` | POST `login/browser/second-factor/{totp,recovery}` | `code`, `loginInformation?` | adds the continuation |
| `/login/second-factor/passkey` | POST `login/browser/second-factor/passkey` | none | start; value `{ publicKey, expiresAt }` |
| `/login/second-factor/passkey/complete` | POST `.../passkey/complete` | `credential`, `loginInformation?` | single-use challenge |
| `/login/passkey` | POST `passkey-login/browser/begin` | none | start; value `{ publicKey, expiresAt }` |
| `/login/passkey/complete` | POST `passkey-login/browser/complete` | `credential`, `loginInformation?` | never resent (Foundation answers 400 `InvalidProof` to a repeat) |
| `/login/email-link` | POST `login/browser/email-link` | `login` | |
| `/login/email-link/complete` | POST `.../email-link/complete` | `token`, `persistent?`, `context?`, `loginInformation?` | login step |
| `/login/oidc/complete` | POST `login/browser/oidc/complete` | `persistent?`, `context?`, `loginInformation?` | login step |
| `/password-reset/request`, `/complete` | POST `password-reset/browser/{request,complete}` | `login`; `token`, `newPassword` | |
| `/password-policy` | GET `password-policy` | | read |
| `/password/change` | POST `password` | `currentPassword`, `newPassword` | value `{ restrictionLifted, otherSessionsRevoked }` |
| `/reauthentication/password` | POST `reauthentication/password` | `password` | the proof is held |
| `/step-up/totp`, `/step-up/passkey` | POST `step-up/{totp,passkey}` | none | start |
| `/step-up/totp/complete`, `/step-up/passkey/complete` | POST `.../complete` | `code`; `credential` | the proof is held |
| `/factors` | GET `factors` | | read |
| `/factors/totp/enrollment` | POST `factors/totp/enrollment` | `name` | proof at begin; one-time value `{ sharedSecret, provisioningUri, expiresAt }` |
| `/factors/totp/enrollment/complete` | POST `.../complete` | `code` | value `{ signInAgainForMfa }` |
| `/factors/passkeys/enrollment` | POST `factors/passkeys/enrollment` | none | proof at begin |
| `/factors/passkeys/enrollment/complete` | POST `.../complete` | `credential`, `name` | value `{ signInAgainForMfa }` |
| `/factors/remove` | DELETE `factors/{factorId}` | `factorId` | proof per request |
| `/factors/recovery-codes` | POST `factors/recovery-codes` | none | proof per request; one-time value `{ codes }` |
| `/login-providers/remove` | DELETE `login-providers/{providerId}` | `providerId` | proof per request |
| `/session/sign-out`, `/session/revoke-all`, `/session/revoke-others` | the session functions | none | revocation sends a held proof in the header |

Upstream paths are under `/auth/identity/`. `credential` is the WebAuthn response object; `context` and
`loginInformation` are JSON objects of at most 4 KB and reach the backend only when the browser sends them.

### Login steps

- Each login step sends a 43-character backend `requestId`. It is kept, and checkpointed before the send, while the
  same step is repeated (same operation and body): after a 5xx, a lost answer or 409 `Authentication.Conflict`
  Foundation then replays the same outcome. Any other 4xx ends it. A passkey login completion gets a new id each
  time and its challenge is spent before the send.
- A second factor sends the continuation of the pending login (`context.pending`, `kind: 'second-factor'`); without
  one it answers 409 `Bff.FlowExpired` and sends nothing. 403 `Authentication.AccountBlocked` ends the pending login.
- Every answer goes through `session.establishSession`: signed in, or a second factor required.
- 403 `Authentication.AccountNotLinked` reaches the browser with `params: { registration, registrationExpiresAt }`,
  the handle the product's sign-up route takes.

### Challenges and proofs

A start keeps its challenge id in `context.enrollment` (at most 15 minutes) and its completion sends it; a held
challenge of another kind, or none, answers 409 `Bff.ChallengeExpired`. Step-up completions and password
reauthentication hand the proof to `elevation.holdProof`: it never reaches the browser. Writes marked with a proof go
through `elevation.stepUpWrite` with `fresh: true`, so a held proof travels once in the step-up header (Foundation
accepts no elevation window for enrollment, removal, recovery codes or revocation). An enrollment sends it at begin
only; its completion sends none.

## Restrict and extend the table

```ts
import { ceremonyTable, field, oidcBegin } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';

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

`enable` keeps a subset of `foundationCeremonies`; `entries` adds product entries or replaces one of the same path.
Their upstream routes are derived from the entries (`table.routes`); `createBff` registers them, and a product that
calls `createSession` itself adds them to its transport routes. Every entry is checked at construction and a
malformed one throws `TypeError`.

| Member | Meaning |
| --- | --- |
| `kind` | `login`, `start`, `write`, `read`, `oidc-begin`, `sign-out`, `revoke-all`, `revoke-others` |
| `access` | `anonymous` (bound first, no session needed) or `session` (refreshes as `authenticatedUpstream` does) |
| `method`, `path` | the upstream route; a `{name}` segment takes the field `name`, which needs a `pattern`; a DELETE sends no body |
| `fields` | `field.text(max, { pattern, optional })`, `field.flag({ optional })`, `field.object(maxBytes, { optional })` |
| `requestId` | `step` or `once`, for login steps |
| `continuation`, `holds`, `uses`, `consume` | the pending continuation; keep, send or spend a challenge |
| `stepUp` | `proof` or `begin` (an enrollment whose completion sends none) |
| `proof`, `oneTime`, `answer`, `envelope` | the answer is a proof to hold; a one-time answer; the members passed as `value` (or `'value'`); a result envelope (default) |

## OIDC

The begin route is the product's (`OidcLoginBridge.BeginAsync`), so the product adds one `oidcBegin` entry per
provider. Its answer, `200 { authorizationUrl }` or a 302 with `Location`, is checked against the provider's
`authorizeHosts` (HTTPS, no credentials, no port) and kept in `context.pending`; anything else answers 502
`Bff.InvalidBackendResponse`. The provider must be in the configured `providers` (else 409 `Bff.ProviderUnavailable`)
and in the registry. The browser gets `value: { navigate }` and opens `oidc.navigatePath` (default
`/api/oidc/navigate`), which answers 303 to the kept URL once; without one it answers 303 to `oidc.returnPath`.

`oidcCallback(provider)` forwards the provider's answer to `/auth/oidc/callback/{provider}` (`oidcCallbackPath` of the
table): a GET with its query, or Apple's `application/x-www-form-urlencoded` POST of at most 32 KB. The backend
cookies of the answer (continuation, intent and nonce deletions) go to the context, whose cookie is `SameSite=None`,
so the cross-site POST finds it. The backend's redirect must name a local path, and the browser always goes to
`oidc.returnPath`, never to the backend's `Location`. Any failure (no flow for this provider, a refused answer, a
foreign location) is kept as `flowError` and the browser goes to `oidc.returnPath` all the same. That page finishes
with `/login/oidc/complete`. Add `providers.origins` to SvelteKit's `csrf.trustedOrigins` for the form_post.

## Errors added by the ceremonies

| Code and status | When |
| --- | --- |
| `Bff.InvalidInput`, 400 | Not a JSON object, an unknown field, a field of the wrong type or size |
| `Bff.InvalidRequestId`, 400 | `X-App-Request-ID` missing or malformed |
| `Bff.SignInRequired`, 401 | A replay of a signed-in operation without a session |
| `Bff.MethodNotAllowed`, 405 | A method the operation does not take |
| `Bff.RequestConflict`, 409 | A request id reused with another path or body |
| `Bff.OutcomeUnknown`, 409 | A retry of a write whose outcome is unknown |
| `Bff.OneTimeResponseAlreadyDelivered`, 409 | A retry of a one-time answer |
| `Bff.BindingChanged`, 409 | A replay under another backend binding |
| `Bff.FlowExpired`, 409 | A second factor or an OIDC callback without its flow |
| `Bff.ChallengeExpired`, 409 | A completion without its held challenge |
| `Bff.ProviderUnavailable`, 409 | An OIDC begin for a provider the configuration does not enable |
| `Bff.InputTooLarge`, 413 | A body over 65536 bytes (32 KB for a callback) |
| `Bff.JsonRequired`, 415 | A write that is not `application/json` |
| `Bff.OidcCallbackRejected`, 502 | The callback answer was not a redirect to a local path (kept as `flowError`) |
