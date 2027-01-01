# Resolve the request presentation and format dates

`@tasselli/sveltekit-presentation` decides which locale and time zone a request uses, formats dates with them
on the server and in the browser, and keeps the UI locale cookie aligned with the person's saved language. Every
subpath is isomorphic and Workers-safe. `/client` is for the browser. Accessibility preferences and the theme
they set on `<html>` have [their own guide](accessibility.md).

## Resolve locale and zone: `/presentation`

```ts
import { presentationFor } from '@tasselli/sveltekit-presentation/presentation';

const presentation = presentationFor(settings, [
  { source: 'account', locale: saved?.locale, timeZone: saved?.timeZone },
  { source: 'browser', locale: paraglideLocale, timeZone: event.cookies.get('tz') },
]);
// { locale: 'de', timeZone: 'Europe/Berlin', origin: { locale: 'account', timeZone: 'browser' } }
```

- Sources are read in the order you list them; the first allowed value wins, separately for locale and zone. The
  order is the product's policy, for example the saved preference before the cookie.
- Absent, malformed and disallowed values are skipped. When no source offers an allowed value, `baseLocale` and
  `defaultTimeZone` apply and `origin` says `fallback`.
- The result is always an allowed locale and zone, so it can be forwarded to Tasselli as `x-locale` and
  `x-timezone` and written to `<html lang>`.

`settings` is `{ locales, baseLocale, timeZones?, defaultTimeZone? }`; with the Kit configuration use
`config(event).presentation`. Locales match exactly as written (no case folding, no language fallback). Zones must
be IANA ids in canonical spelling: offsets such as `+01` and case variants such as `europe/rome` are refused, so one
zone never reaches the backend under two names. Without `timeZones` every zone the runtime knows is allowed.

Settings are validated once per settings object; reuse the same object across requests. Invalid settings throw
`InvalidPresentationSettings` with `issues`. `presentationSettingsIssues(settings)` returns the issues without
throwing.

## Format dates and times: `/time`

| Function | Purpose |
| --- | --- |
| `parseInstant(value)` | Epoch ms of a wire instant (ISO 8601 with `Z` or `+hh:mm`), or undefined. Offset-less values and impossible dates are refused. |
| `isInstant(value)`, `compareInstants(a, b)` | Validation, and ordering by time rather than as strings. |
| `formatInstant(value, style?, presentation?)` | An instant (string, epoch ms or `Date`) in the presentation zone and locale. Invalid input gives `''`. |
| `formatTime(value, presentation?)` | Hours and minutes. |
| `formatDay(day, style?, presentation?)` | A calendar day (`YYYY-MM-DD`), never shifted by the zone. |
| `formatWallClock(day, time, zone, presentation?)` | A wall-clock time of a given zone, shown as is with the zone label. |
| `formatUtc(value)` | `YYYY-MM-DD HH:mm:ss` in UTC, for references people copy into a report. |
| `isTimeZoneId(value)`, `browserTimeZone()` | Zone validation, and the zone the browser reports (never `UTC` or `Etc/*`). |

When `presentation` is omitted, the functions read the source registered with `usePresentation`: on the server a
reader of the current request, in the browser the page data (see [getting started](getting-started.md)). The source
is a function, so concurrent server requests never share a zone. Without a source the Tasselli defaults apply
(`en-US`, `UTC`); change them with `usePresentation(read, { fallback })`.

A zone unknown to the runtime formats in UTC with a ` UTC` suffix and logs one warning per zone.

To send the browser zone to the server, have the client write it into a cookie (for example `tz`) from
`browserTimeZone()`, and list that cookie as a source in `presentationFor`.

## Keep the UI language in sync: `/locale`

A person's saved language drives the UI language on every device. The UI locale lives in a cookie (Paraglide's
`PARAGLIDE_LOCALE` by default); a source cookie (`app-locale-source`) marks values the server wrote from the saved
preference, so they are not mistaken for a choice made on the device.

- `chosenLocale(cookies, { locales, preferred })`: the language to forward as `x-locale`. The saved preference when
  allowed, else the cookie when it is a device choice, else undefined so the backend applies its own default.
- `syncLocaleCookie(cookies, preferred, { locales, apply })`: call it after reading the saved preference during a
  request. An allowed preference overwrites a stale cookie and calls `apply(locale)` so the current render can switch
  too. `null` (no preference) removes a cookie the server wrote earlier and keeps a device choice. `undefined`
  (unknown) changes nothing.
- `localeToApply(preferred, rendered, locales, tried)` with `localeSwitchKey(sessionId, locale)`: in the browser,
  switch an already rendered page to the saved language once per session, without a reload loop:

```ts
const key = localeSwitchKey(sessionId, preferred);
const next = localeToApply(preferred, getLocale(), locales, sessionStorage.getItem(key) === '1');
if (next) {
  sessionStorage.setItem(key, '1');
  setLocale(next);
}
```

Options for every cookie helper: `localeCookie`, `localeSourceCookie`, `maxAge` (default 400 days) and `secure`
(default `true`; turn it off only on a plain-HTTP development host).

## Call the BFF from the browser: `/client`

```ts
import { createClient, AppRequestError, errorReference } from '@tasselli/sveltekit-presentation/client';

// apiBase '/api', headers X-App-CSRF and X-App-Request-ID; a page with the state in its data passes it, as below.
const client = createClient();

const state = await client.readState<SessionState>(); // GET /api/state, once, as the page starts
const orders = await client.get<Order[]>('/api/orders');
const saved = await client.post<Order>('/api/orders', state.csrf, { item: 1 });
```

- `post(path, csrf, body)` sends the CSRF token in `X-App-CSRF` and a request id in `X-App-Request-ID`. Retrying the
  same path and body within five minutes reuses the id until the BFF gives a definitive answer, so the BFF can tell a
  retry from a second write. A success ends the id, and so does a refusal (4xx) of a call that was not lost: a call is
  lost after a network failure, a cut-off answer, a 5xx or 409 `Bff.ContextConflict`. A lost call keeps its id across later
  refusals, which say nothing of the first send, until a success, 409 `Bff.OutcomeUnknown` or 409
  `Bff.OneTimeResponseAlreadyDelivered`.
- An empty answer (204 or an empty body) resolves to `undefined`.
- `post` uses Web Crypto (`crypto.subtle`, `crypto.randomUUID`), which browsers expose only in secure contexts:
  HTTPS or `localhost`.
- Failures throw `AppRequestError` with `code`, `source`, `status` (0 when no answer arrived), `retryAfterSeconds`
  (capped at 300), `traceId`, `params`, `fields` (of a validation error, on a BFF route that
  [names them](transport.md#validation-fields)) and `outcomeUnknown`. `outcomeUnknown` is true when the write may have
  happened anyway: a network failure (`Bff.NetworkFailure`), a cut-off answer (`Bff.ResponseInterrupted`), a 5xx or
  409 `Bff.OutcomeUnknown`. A 503 `Bff.UploadsBusy` is no such 5xx: the file was not sent.

### The authentication state and the ceremonies

```ts
import { createClient, type AuthState } from '@tasselli/sveltekit-presentation/client';

const client = createClient(); // or with the state of the page, `createClient({ state: data.auth })`: then no read is needed
const state: AuthState<ProductState> = await client.state(); // GET /api/state, keeps state.csrf
const login = await client.operation<{ status: string }>('/login/password', { login, password }); // POST /api/login/password
if (login.state?.status === 'second-factor-required') await client.operation('/login/second-factor/totp', { code });
await client.operation('/factors/remove', { factorId }, { method: 'DELETE' });
```

- `AuthState<P>` is the state the BFF's [`/ceremonies`](ceremonies.md#the-state) answer: `status` (`authenticated`
  with `identity`, `anonymous` with `sessionError?` and `sessionErrorCode?`, `second-factor-required` with `methods` and `expiresAt`,
  `unavailable` with `error`), `csrf`, `flowError?` and `flowErrorReason?`. `P` types `identity.product`. `OperationAnswer<V, P>` is
  `{ state: AuthState<P> | null, value?: V }`. The package does not import the BFF; a type test there keeps the two
  in step.
- `state()` reads `<apiBase>/state` and keeps its `csrf` token. The BFF's 502 for a refused state resolves as the
  `unavailable` state rebuilt from its checked members (`error.code`, `error.status` 502, `csrf`), so sign-out still
  has a token. An `unavailable` state names nobody, so a client that knows its person keeps the token it has: a write without one
  ends with `Bff.StaleResponse` until a read says who is signed in. Any other non-2xx answer throws `AppRequestError`. `state({ tenantId })` reads
  `<apiBase>/state?tenantId=<id>`, so `identity.access.reason` names the access policy's refusal of that tenant's entry
  (Tasselli 0.34); an id that is not 1 to 128 characters, is blank, holds a control character or a lone surrogate
  rejects with a `TypeError` before anything is sent. `state({ renew: false })` is for a read the page makes on its own: it
  [never renews the session](session.md#read-the-state-without-renewing-the-session). Once the client knows its person, such
  a read changes neither the person nor the token it keeps; when it finds another person, the
  [page can write nothing more](#when-another-person-signs-in-under-the-page).
- `createClient({ state })` takes the state the page was rendered with, as its server `load` returned it. The client then has
  the token and the person from the start: the first operation reads no state, and when somebody else signed in in another
  tab meanwhile it ends with `Bff.StaleResponse` and is not sent for them. Without the option the client learns the person
  from its first state read, which can already be the other one. An `unavailable` state has the token and names no person, so
  that check starts with the next state. A value without a `csrf` token is ignored. See
  [start from the state of the page](#start-from-the-state-of-the-page).
- `operation(path, body, { method })` sends to `<apiBase><path>` with the kept token (reading the state first when
  none is kept) and keeps the token of the answer's state, which changes on every sign-in and sign-out. The request
  id stays the same while the same call (method, path and body) is retried after a network failure, a cut-off answer
  or a 5xx, so the BFF answers the retry from its receipt: a login step runs again with its held backend id and
  Tasselli replays the first outcome, an idempotent write goes with its key, and any other write answers 409
  `Bff.OutcomeUnknown` once. The id ends as for `post`, and the next try is then a new call. A 403 `Bff.CsrfRejected` (another tab signed in)
  reads the state again and sends the same call once more.
- `operation(path, body, { signal })` takes an `AbortSignal` for a superseded call (a closed dialog, a newer
  request). A cancelled call rejects with `AbortError` and keeps its request id, so the logical receipt is not lost:
  sending the same call again is answered from the BFF's receipt (or `Bff.OutcomeUnknown` for a write the backend
  cannot replay). A signal already aborted sends nothing.
- `operation(path, body, { confirmable: true })` is the first send of a [confirmable write](ceremonies.md#confirm-a-product-write)
  (Tasselli 0.34 action confirmation): it adds `X-App-Action-Expected: 1` (`headers.actionExpected`), which the BFF
  refuses with 409 `Bff.ActionConfirmationUnavailable` unless the state's `identity.features.actionConfirmation` is true.
  A 403 `Bff.ActionConfirmationRequired` keeps the request id (the BFF holds the write under it), so the same call sent
  again after the verification is the resume; it throws an `AppRequestError` whose `challenge` is the validated
  `ActionChallenge` (`originalRequestId`, `action`, `reason`, `resource`, `count`, `phrase`, `assurance`, `methods`,
  `attemptsLeft`, `expiresAt`; never the host's challenge id), or undefined when the member is not the BFF's shape.
  The verification itself is an ordinary operation: `operation('/action-confirmations/verify', { originalRequestId, phrase })`.
  A `<operation>/resume` that answers the write is done ends that id too: the same write sent again is a new one, unless its
  body carries the [idempotency key the page chose](ceremonies.md#receipts), which the BFF answers from its receipt.
- `operation(path, body, { ephemeral: true })` is for a POST whose route reads no request id, such as a search or a usage batch: each call sends a new
  request id and the client keeps none, so an aborted or failed call holds no receipt. The client keeps at most 32 ids
  and drops the oldest, so a stream of searches that kept theirs could push out the id of a challenged or
  outcome-unknown write. The search client and the usage recorder set it.
- Ownership: the client remembers the person of the last state it saw (`owner()`, the `identity.userId`, or null). When
  another call sees a different person while an operation runs (an account switch in this tab), that operation's
  answer is discarded with `AppRequestError` `Bff.StaleResponse` and its request id ends; the stale answer changes
  neither the token nor the owner. From then on the page
  [can write nothing more](#when-another-person-signs-in-under-the-page).
- `AppRequestError.retryAt` is the absolute deadline of a refusal: the BFF's `retryAt` when it sends one within a
  day, else now plus `retryAfterSeconds` (capped at 300). A pending session after a 429 on the state read is the
  `unavailable` state with `error.retryAt`. Count a wait down to `retryAt`, as the Kit's screens do: `retryAfterSeconds` stops at
  300 and says only how long to hold the next request.
- `operationOutcome(error)` types a failure: `aborted`, `stale`, `unknown` (may have run: send the same call again),
  `rate-limited` (wait for `retryAt`), `password-write-refused` (409 `Authentication.PasswordWriteRefused`, nothing
  written), `conflict` (any other 409, its code unchanged) or `refused`.

Options: `apiBase`, `headers: { csrf, requestId, actionExpected }`, `requestIdLifetimeMs`, `fetch` and
`state`. Turning codes into messages is product copy: map `error.code` to catalog messages.

### Start from the state of the page

A root layout whose server `load` returns the state as `data.auth` ([how it reads it](ceremonies-ui.md#authflow)) can hand it to
the client of the components:

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';

  let { data, children } = $props();
  // Where the client starts; from then on it follows the answers of its own calls.
  const client = createClient({ state: untrack(() => data.auth) });
</script>

<UiProvider {client}>
  {@render children()}
</UiProvider>
```

A public page has no state in its data, and the client then starts without one. Never put the state in a page a cache may
keep: it names the person and carries the token of one browser.

### When another person signs in under the page

The page shows the data of one person: the one of the state it was given, of a sign-in made with its own client, or else the
first one the client saw. When a read of the client finds another one, because they signed in in another tab, the client
refuses every write of the page with `Bff.StaleResponse` and sends nothing: `operation`, `post` and `prepareRealtime` reject,
`keepalive` returns false. The sign-in and the sign-out of the page are writes too. Reads go on, and what was typed stays on
the page.

The page writes again:

- after it was loaded again (`location.reload()`), which makes a new client. It is the simplest way, and nothing of the
  person before is left;
- after `client.setState(data.auth)`, with the state its own `load` just returned for the person who is signed in now. Call it
  only when the page shows nothing of the person before, what they typed included: from then on it is sent for the new one;
- when the client reads that the first person is signed in again. A refused write reads nothing: `SessionEndNotice` does that
  read, when the tab is shown again or another tab tells it; without it call `client.state()` yourself.

A state the client read by itself never does it for the new person. A new session of the same person, a step-up, another
tenant, and a sign-in or a sign-out made with the page's own client block nothing. A sign-in that is only begun, or given up,
leaves the page to its person. A sign-in as another person that does not go
through the client, such as a form action, needs `setState` with the new data, or a page load. A form that posts without the
client is not covered: its own token is refused by the BFF.

`post` sends the token you give it. It is refused only after `state()`, an operation or the state of the page named another
person: `readState()` tells the client nothing. Take the token from the state the page started with, never from a later
read, whose token can be the one of another person.

A realtime connection does not come back by itself: while the page is blocked its prepare is refused too, and the helper stops
after its rounds. Build a new connection once the page writes again.
