# Test product code that uses the Kit

`@fabricatorsltd/tasselli-sveltekit-bff/testing` provides request events, a fake send port and Foundation response fixtures.
It runs under Vitest, `node:test` and workerd. Install the Kit as usual; import `/testing` from test files only.

## Request events

```ts
import { requestEvent } from '@fabricatorsltd/tasselli-sveltekit-bff/testing';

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
import { fakeSend, foundationSuccessResponse } from '@fabricatorsltd/tasselli-sveltekit-bff/testing';

const { send, calls } = fakeSend([foundationSuccessResponse({ id: 1 })]); // a queue, consumed in order
const { send: echo } = fakeSend((request) => Response.json({ path: new URL(request.url).pathname }));

// after the code under test ran:
calls[0].method;          // 'GET'
await calls[0].text();    // request bodies stay readable
```

A request beyond the queue fails with `fakeSend: unexpected <method> <url>`, so an unexpected upstream call is
visible. The default origin is `https://backend.test`; pass `{ origin }` to change it.

## Foundation responses

| Fixture | Produces |
| --- | --- |
| `foundationSuccessResponse(value, { status, traceId, presentation })` | `{ isSuccess: true, value, error: null }`, `X-Fabricators-TraceId`, and with `presentation` the `Content-Language`, `x-resolved-locale` and `x-resolved-timezone` headers |
| `foundationErrorResponse(code, init)` | `{ isSuccess: false, value: null, error: { code, description, type }, traceId }` with `X-Fabricators-TraceId` |
| `foundationErrorBody(code, init)` | the error body alone |

Error options: `status` (default 400), `description`, `type` (a value of `errorType`, default `Failure`),
`traceId` (default a fresh id; `null` omits it), `retryAfterSeconds` (writes `error.retryAfterSeconds` and
`Retry-After`, as Foundation does for a rate limit), `error` (members of a product error subtype, inside `error`)
and `extension` (product members at the top level of the envelope, for example a top-level `code` or `params`):

```ts
foundationErrorResponse('Orders.Locked', {
  status: 409,
  type: errorType.Conflict,
  extension: { code: 'Orders.Locked', params: { limit: 3 } },
});
```

`foundationContract` lists the Foundation header names and the Foundation version the fixtures describe (0.28.0).
The fixtures are written from the Foundation documentation and serializer types, and the Kit's
[contract test](#the-kits-contract-test) checks the same flows against a running Foundation 0.28.0 host.

## Foundation session answers

`/auth/session/browser/*` answers flat bodies and flat errors `{ code, traceId }`; `/auth/identity/*` answers result
envelopes (the fixtures above).

| Fixture | Produces |
| --- | --- |
| `foundationSessionResponse(body, { status, cookies, traceId })` | a JSON answer (200), or no body (204) when `body` is `null`; each Set-Cookie line stays its own header |
| `foundationSessionErrorResponse(code, init)` | `{ code, traceId }` with the status Foundation maps the code to (`foundationSessionErrorStatus`; any other code is 401) |
| `foundationCookie(name, value, init)`, `foundationCookieDeletion(name)` | a Set-Cookie line as the ASP.NET Core host writes it, `path=/; secure; samesite=lax; httponly` unless told otherwise; `secure: false`, `httpOnly: false` or `domain` write one that breaks the contract |
| `foundationGrantCookies({ access, refresh, client })` | the cookies of a grant: access (5 minutes), refresh (14 days) and the client binding, which Foundation writes with every grant (`client: null` leaves it out), each with `expires` as the host writes them |
| `foundationSessionContext()`, `foundationSessionGrant()`, `foundationSessionInfo()` | `{ csrfToken, requestId }`, `{ session, csrfToken }`, the session Info (numeric enums) |
| `foundationLoginSignedIn()`, `foundationLoginSecondFactor()` | the two login values |
| `foundationAuthenticationState(overrides)` | the authentication state, version 1; `session` overrides merge into the default session |

```ts
const { send } = fakeSend([
  foundationSessionResponse(foundationSessionGrant({ csrfToken: 't' }), { cookies: foundationGrantCookies() }),
  foundationSuccessResponse(foundationAuthenticationState({ product: { locale: 'de' } })),
]);
```

## Product state isolation

`assertSignInIsolation(productContext, { state, firstUserId, secondUserId, view })` throws unless a second person
signing in on the same browser sees exactly what they would see on a new browser. `state` is the product state after
the first person used the browser; `view(state, userId)` is what a person sees of it, as the product reads it. It
checks a direct sign-in and sign-ins after each way a session ends, each with and without a user id (a thin grant
may not name the person), with the state passed through `validate` as a stored context is:

```ts
assertSignInIsolation(drafts, {
  state: { mine: [{ userId: 'u1', text: 'draft' }], theme: 'dark' },
  firstUserId: 'u1',
  secondUserId: 'u2',
  view: (state, userId) => ({ mine: state.mine.filter((draft) => draft.userId === userId), theme: state.theme }),
});
```

## The Kit's contract test

In the Kit repository, `npm run test:contract` runs the BFF, composed with `createBff` as a product composes it,
against a real Foundation 0.28.0 host (`contract/foundation-host`, ASP.NET Core with SQLite and an in-process stub
OIDC provider). It covers a password login and the state, a refresh ahead of expiry and after a lapse (with the
binding and a receipt kept), a step-up write through the elevation window and through the step-up header, sign-out,
and an OIDC login through the begin route, `navigate`, the callback and `/login/oidc/complete`. The host stands in for
a TLS-terminating proxy, so it listens on plain HTTP on the loopback address.

It needs the .NET 10 SDK and the packages built (`npm run build`). The Foundation packages come from GitHub Packages
(`contract/foundation-host/nuget.config`), which needs a credential with `read:packages`; to use a local folder of
Foundation `.nupkg` files instead, set `FOUNDATION_FEED`:

```sh
FOUNDATION_FEED=/path/to/foundation/feed npm run test:contract
```

The local packages are restored into the host's `obj/` folder, never into the global NuGet cache. `npm run verify`
does not run it; CI runs it as the `contract` job.
