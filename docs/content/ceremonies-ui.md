# Build the sign-in and security screens

`@tasselli/sveltekit-ui` also holds the screens that talk to the BFF ceremonies of
[`/ceremonies`](ceremonies.md): `StepUpDialog`, `AuthFlow`, `EmailConfirmation`, `SecurityPanel` and
`AccessibilityPanel`. They carry no product concept, no brand and no copy of their own, as the [primitives](ui.md)
do: the theme is the same `--kit-*` table, the text is the reserved `kit` catalog namespace, and icons and error
messages come from the product's `UiProvider`. They are written against the presentation client of
`@tasselli/sveltekit-presentation/client` and Tasselli 0.32.0 to 0.41.x ([the ranges](runtimes.md)).

## Give the components a client

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import StepUpDialog from '@tasselli/sveltekit-ui/StepUpDialog.svelte';

  let { data, children } = $props();
  // `data.auth` is the state the page was rendered with: the client writes for its person and for nobody else.
  const client = createClient({ state: untrack(() => data.auth) });
</script>

<UiProvider {client}>
  {@render children()}
  <StepUpDialog />
</UiProvider>
```

The client [starts from the state of the page](presentation.md#start-from-the-state-of-the-page), which the
server `load` of the layout returns as `data.auth` ([how it reads it](#authflow)). Its writes need a secure context: HTTPS or
`localhost`.

`client` and `apiBase` are `UiProvider` props. The ceremony components take their own `client` prop too, which wins. The
type is `CeremonyClient` (from `/ceremony`): the three members the components call (`state()`, `operation()`, `get()`),
declared structurally, so the UI package imports no other Kit package for it and the presentation client satisfies it
as is. Reads (`/factors`) are GETs, which the client sends with `get(path)` and a full path, so the components take
`apiBase` (default `/api`) from the provider.

## StepUpDialog

The verification a write asks for. It reads the authentication state and offers what the person can do now:

| Method | Offered when | BFF operations |
| --- | --- | --- |
| Password | `reauthentication.password` is true | `/reauthentication/password` |
| Passkey | `stepUp.methods` has `passkey`, the person has a passkey, and the browser supports WebAuthn | `/step-up/passkey`, `/step-up/passkey/complete` |
| Authenticator code | `stepUp.methods` has `totp` and the person has an authenticator | `/step-up/totp` as soon as the method is on screen (the dialog opens on it or the person picks it), so the code field shows with its instruction; the first Verify sends `/step-up/totp/complete`. A challenge that expired is begun again by the next Verify. |
| App on your phone (Tasselli 0.39) | `stepUp.methods` has `deviceKeyApproval` | `/step-up/device-key-approval` as soon as the method is on screen, then `/step-up/device-key-approval/complete` until the person approved; see [approval in the app](#approval-in-the-app) |
| Provider (Tasselli 0.33, 0.4.2) | the provider is in `reauthenticationProviders` and in `reauthentication.providers` | `/reauthentication/external/<id>/begin`, the provider, `/reauthentication/external/complete` |

A recovery code is not offered: the Kit's BFF has no step-up route for it. Nor is a method this table does not list, such as Tasselli 0.35's `deviceKey`, which a host names only for a native client. A provider is offered only when the product
names it in `reauthenticationProviders`: the state lists linked providers on hosts before 0.33 too (for a product's own
`oidcBegin` reauthentication), where Tasselli has no such route, so the state alone would offer a button that answers
404. The BFF holds the proof server-side: the dialog never sees it and only learns that the
verification worked. With no usable method it says so and offers Cancel; a state that cannot be read shows the
failure, never an empty dialog.

Mounted inside a `UiProvider`, the dialog registers as the provider's step-up handler. A `ConfirmDialog` whose action
the BFF refuses with 409 `Bff.StepUpRequired` then opens it, waits, and runs the action again once when the person
verified. An explicit `stepUp` prop of the provider wins over the dialog, and an enclosing provider's handler is the
fallback. The dialog starts on what serves the write: when the refusal carries `params.reason`
`Authentication.StepUpRequired`, or the state's `stepUp.assurance` is above `primary`, the second factors come before the
password and the providers, which stay in the choice because a rule of the host can ask for any fresh proof in the same words.
After `Authentication.ReauthenticationRequired` the first factor comes first. With two dialogs mounted the newer one answers, and unmounting it gives the handler back to the older one.
Requests take turns: each proof is used once, so two refused actions never share a verification. A dialog that unmounts
while requests wait answers each of them `false`, so the confirmation behind it stops working and shows the step-up
message.

```svelte
<StepUpDialog bind:open onVerified={retry} onCancel={leaveAsItWas} />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `open` | `false` | Bindable. Opening reads the state again. |
| `title`, `description` | catalog | Replace `kit.stepup.title` and `kit.stepup.description`. |
| `register` | `true` | Register as the provider's step-up handler. |
| `onVerified()`, `onCancel()` | none | After a verification (before it closes); when it closed without one. `onVerified` also runs on the page a provider verification came back to, once the BFF holds its proof: a product whose `onVerified` runs an action again runs it there. |
| `reauthenticationProviders` | none | Tasselli 0.33: the providers whose reauthentication the BFF serves (`providerReauthentication` of `/ceremonies`). Give `SecurityPanel` the same list. 0.4.2. |
| `providerLabel(id)`, `providerPath(id)`, `navigate(url)` | the id; `/reauthentication/external/<id>/begin`; `location.assign` | The visible name of a provider, the operation that begins its reauthentication, and how the browser leaves for it. 0.4.2. |
| `passwordSuffix(control)` | none | Snippet after the password input, for example a show/hide button. `control` is a `PasswordSuffixControl`: `{ name, visible, toggle(), setVisible(visible) }`, `name` being `password`. The input is `type="text"` while `visible`, and hidden again as each attempt starts (so it is a password field when the request leaves, and stays hidden while the answer is awaited) and each time the dialog opens or closes. Without it the field is unchanged. 0.3.2. |
| `class` | none | On the dialog. |

Methods: `run(request?)` opens the dialog and answers `true` after a verification, `false` after it closed without one;
`show()` and `close()`. A request with `factor: 'primary'` (the provider handler passes the `StepUpRequest` on, so a
`SecurityPanel` with `primaryProof` sends one) offers only the password, described by `kit.stepup.primary_description`
instead of the `description`, and the providers, a provider proof being of the first factor too (with a provider
offered the description is `kit.stepup.primary_provider_description`); the next request offers every method again
(0.4.0). A request with `methods` (Kit 0.5; a `ConfirmDialog` with `confirmable` sends the methods that meet the host's assurance for this account: `primary` for the password and the providers, `totp`, `passkey`, `deviceKeyApproval`) offers only those, and opens even when the BFF holds a proof, since the host judges the proof against the assurance it asks for. The plain-TypeScript parts are `stepUpMethods(state, { passkeys })`, `secondFactorFirst(state, error)`, `verifyWithPassword`,
`beginTotp`, `completeTotp`, `verifyWithPasskey`, `beginApproval` and `watchApproval` from `/stepup`, for a product that builds its own screen, and for
a provider `stepUpProviders(state, offered)`, `providerVerificationPath(id)`, `beginProviderVerification(client, id,
{ session, path?, resume? })`, `hasProviderReturn(kind)`, `takeProviderReturn(session, kind)` and
`completeProviderVerification(client)` (0.4.2).

**A provider verification (Tasselli 0.33, 0.4.2).** Choosing a provider (`kit.stepup.method_provider`, with the hint
`kit.stepup.provider_hint` and the button `kit.auth.provider_button`) sends the BFF begin, keeps a return marker in this
tab's `sessionStorage` (`kit.reauthentication`: the provider, the session, the request's `resume` and an expiry 5
minutes out; it grants nothing, the BFF holds the flow) and opens the BFF's navigate path; a path off this site is not
followed. The page leaves, so a pending `run()` ends with it, and the controls stay locked until it does (a page the
back/forward cache restores unlocks them). From 0.4.3 the begin names this page (`currentReturnPath()`: path and
query, when the BFF would take it) and the provider returns the browser here; with a `providerPath` of the product's
own, or a page the BFF would refuse, it returns to the entry's `returnPath` as before. There a
dialog with `reauthenticationProviders` that finds a live marker without `resume` for the signed-in session reads the
state, removes the marker, calls `/reauthentication/external/complete` and then `onVerified`: the BFF holds the proof
for `proofLifetimeMs` (60 seconds by default), so the person runs the action again within it. A refusal opens the
dialog on the failure; so does a provider refusal the state reports once (`oidc` with purpose `reauthenticate` and
outcome `rejected`), with its own code and no completion. A request (`run()`, or a `ConfirmDialog` refused for a
step-up) answers `true` at once without opening while the state's `stepUpProof` says the BFF holds a proof with more
than 5 seconds left that serves it: any proof for a `primary` request, and for any other only when the state's
`stepUp.assurance` is `primary` (`holdsFreshProof`, 0.4.3). The page that came back from a provider and asks again
before its write therefore does not go back to the provider. A state from an older BFF has no `stepUpProof`, and the
dialog opens as before. Without such a marker the dialog reads nothing on mount. A
`navigate` that throws unlocks the controls, takes the marker back and shows the failure. A marker with `resume` belongs to the
asker that named it (`SecurityPanel`), one of another session or past its expiry is removed.

Accessibility: the dialog is a `Dialog` (labelled, described by the failure line, focus moves in and back), focus
follows the step (the first control, then the code field), the failure (`alert`) and progress (`status`) regions stay
mounted, Cancel and the close button are unavailable while a verification runs (the method radios stay focusable and
keep their choice), and an empty field is reported beside it
instead of being sent, until the person types in it. A stacked dialog is the platform's: the confirmation behind it is
inert and Escape closes only the top one (proven in Chromium by `fixtures/ui-site`).

## AuthFlow

Password login, the second step of a login that asks for one, the email link, passkey and provider logins, and the
password reset, as one component that moves between its own screens.

```svelte
<script lang="ts">
  import { goto } from '$app/navigation';
  import AuthFlow from '@tasselli/sveltekit-ui/AuthFlow.svelte';

  let { data } = $props(); // data.auth: the state the root load read, for the first paint
  let mode = $state('login');
</script>

<AuthFlow
  bind:mode
  initialState={data.auth}
  providers={['google', 'microsoft']}
  providerLabel={(id) => ({ google: 'Google', microsoft: 'Microsoft' })[id] ?? id}
  onSignedIn={() => goto('/app', { refreshAll: true })}
  onAccountNotLinked={(params) => goto('/sign-up', { state: { registration: params?.registration } })}
>
  {#snippet header()}<Logo />{/snippet}
  {#snippet footer()}<p>No account? <a href="/sign-up">Create one</a></p>{/snippet}
</AuthFlow>
```

`data.auth` is the BFF's own state answer, the shape `client.state()` reads (`status`, `csrf`, `binding`, `flow` and the
rest). The Kit exports no server helper for it: a root load reads it with SvelteKit's `fetch`, which runs the `getState`
route in the same process with the browser's cookies and passes on the cookies the route sets.

```ts
// src/routes/+layout.server.ts
import { routePolicy } from '@tasselli/sveltekit-seo/policy';
import { routes } from '../lib/routes';

export const load = async (event) => {
  // A public page is the same for every visitor: it reads no state (see public pages). Without public pages, drop this.
  if (routePolicy(routes, event).visibility === 'public') return {};
  return { auth: await (await event.fetch('/api/state')).json() };
};
```

The state names the person and carries their CSRF token, and whatever a `load` returns is written into the page. A
product with [public pages](public-pages.md) therefore leaves them out, as above: a cache may keep a public page and
serve it to someone else.

SvelteKit does not read the layout's data again on a plain `goto`. After a sign-in or a sign-out navigate with
`refreshAll: true`, as these examples do, so nothing built from `data.auth` still shows the previous person.

The screens (`mode`, bindable) and what each calls:

| Screen | Operations | Notes |
| --- | --- | --- |
| `login` | `/login/password`; `/login/passkey` then `/login/passkey/complete`; a provider's begin operation | The passkey button shows only where WebAuthn works, the provider rows when `providers` is given. Passkey login is usernameless, unless `passkeyByLogin` and a login typed select `/login/passkey/identifier`. |
| second step (from the state) | `/login/second-factor/totp`, `/recovery`; `/login/second-factor/passkey` then `/complete`; `/login/second-factor/device-key-approval` then `/complete` until the person approved ([approval in the app](#approval-in-the-app)); `/cancel` | Shown whenever the state says `second-factor-required`, in any `mode`. Offers the methods the state lists and the browser can run. |
| `email-link` | `/login/email-link` | The answer never says whether an account matched. |
| `email-link-complete` | `/login/email-link/complete` | `token` is the code of the link, which the product reads from its URL (a fragment keeps it out of server logs) and binds. |
| `reset-request` | `/password-reset/request` | Takes the same username or email as the login. |
| `reset-complete` | `/password-reset/complete`; reads `GET <apiBase>/password-policy` for the hint | The hint appears only when the read answers `minimumLength` and `maximumLength`. After 409 `Authentication.PasswordWriteRefused` the code and the password are cleared, the form goes and new instructions are offered (`kit.auth.reset_refused`). |
| `oidc-return` | `/login/oidc/complete`, once, when the page mounts | The page `oidc.returnPath` points at. A `flowError` in the state is shown instead and sends nothing; with `flowErrorReason: 'factorElsewhere'` the text is `kit.error.mfa_factor_elsewhere`. |

**The code of an emailed link.** AuthFlow never reads the address: the product reads the code and binds it to
`token`. Put the code in the link's fragment (`#token=...`), which the browser does not send to the server. Once it is
read, remove it from the address bar without adding a history entry, so it does not stay in the history, a bookmark, a
copied link or a shared screen:

```svelte
<script lang="ts">
  import { onMount } from 'svelte';

  let mode = $state('email-link-complete'); // or 'reset-complete'
  let token = $state('');

  onMount(() => {
    token = new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
    // Same entry, same history state (SvelteKit keeps its own data there), no fragment.
    if (token) history.replaceState(history.state, '', location.pathname + location.search);
  });
</script>

<AuthFlow bind:mode bind:token />
```

SvelteKit's `goto(url, { replace: true, shallow: true })` cannot run here: on the first page `onMount` runs before the
router has started, and Kit 3 throws for a navigation before start. Kit may log a development warning for the direct
History API call; the call keeps `history.state`, so the router's data stays intact.

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `mode` | `login` | Bindable. The component changes it when the person follows a link inside the flow. |
| `initialState` | none | The state the server read. The component reads the current one when it mounts and keeps it afterwards. A state with `sessionError` (a refused refresh, the first read after it) shows `sessionEndMessage` of `/ceremony` until the person acts: `kit.error.mfa_login_required` when the access policy asked for a second factor (`sessionErrorCode`), else `kit.error.session_expired`. |
| `token` | `''` | Bindable. The code of an emailed link. It is yours: a change of screen empties what the person typed, not this. |
| `providers`, `providerLabel` | none, the id | The providers to offer. |
| `providerPath(provider)` | `/oidc/<id>/begin` | The ceremony operation that begins a provider's login: the product's `oidcBegin` entry. |
| `passkeys`, `emailLink`, `passwordReset` | `true` | Switch a way off. |
| `loginIdentifier` | `username-or-email` | What the host accepts in the login field, on the sign-in, email link and password reset screens. With `email` the field is labelled "Email", the password reset asks for the email only, and a value without `@` is marked in the form and not sent. Set it when the host finds an account by its address only: it answers a reset for a username as it answers any other, and no message goes out. |
| `passkeyByLogin` | `false` | With the login field filled, the passkey button runs `/login/passkey/identifier` with `{ login }` and then its `/complete`: options listing that person's passkeys (the BFF's `passkeyIdentifierLogin`), so a passkey the browser cannot offer by itself signs in. With the field empty it stays discoverable. |
| `passkeyAutofill` | `false` | From 0.4.5. Offers the person's passkeys in the autofill of the login field (conditional mediation), where the browser can. The request ends when the person signs in another way. Every visible sign-in page begins a passkey login (`/login/passkey`), which stores a challenge, when it loads, after a step that failed (a wrong password) and when the challenge expires: limit anonymous requests before you turn it on. These begins count toward Tasselli's `PasskeyLoginNetworkLimit` (30 a minute per client network), which the passkey button needs too: raise it for people who share a network address. One browser holds one challenge, so with two sign-in tabs the pick in the older one is refused once as expired. |
| `headingLevel` | `1` | The level of the heading. |
| `rememberDays` | none | Days the host remembers a device, for "for N days" in the remember checkbox; a whole number of 2 or more. |
| `navigate(url)` | `location.assign` | Opens the provider's address. Only a path of this site is followed: it starts with `/`, holds no backslash, and resolves to the page's own origin (`//host` and `/\host` do not). |
| `onSignedIn(state)` | none | Called once the state is `authenticated`; the product navigates. |
| `onAccountNotLinked(params)` | none | Called with `{ registration, registrationExpiresAt, provider }` of `Authentication.AccountNotLinked`; the first two are missing when the host offers no registration. `provider` is the id the sign-in began with, for example to say "No account uses this Google account". The handle is a credential for the sign-up route: pass it in navigation state, not in the URL (a URL reaches logs and referrers). |
| `onBusyChange(activity)` | none | Called when the flow gets busy and when it is idle again, so the page can lock its own controls and say what is running (see below). |
| `header`, `footer`, `providerRow` | none | Snippets: `header(context)` and `footer(context)` get `{ screen, title, busy }`; `providerRow({ provider, label, start, disabled })` replaces one provider's button. |
| `passwordSuffix(control)` | none | Snippet after each password input (the sign-in password and the reset's new password), for example a show/hide button. `control` is a `PasswordSuffixControl`: `{ name, visible, toggle(), setVisible(visible) }`, `name` being `password` or `newPassword`; each field keeps its own state. The input is `type="text"` while `visible`, `autocomplete` is unchanged, and it is hidden again as each attempt starts (so it is a password field when the request leaves, and stays hidden while the answer is awaited) and whenever the screen changes, including a `mode` the product sets. The Kit adds no style and no label: the product's button names itself (for example `aria-pressed` and "Show password"). Without it the fields are unchanged. 0.3.2. |

Behavior worth knowing:

- Every step keeps what the person typed except secrets: the password, the code and the new password are cleared after
  each attempt, success or not. An empty required field is marked beside it and nothing is sent; the mark goes as
  soon as the person types in that field.
- A step that failed is explained in the `alert` region (the product's `errorMessage` first, then `kit.error.*`), with the
  `traceId` as the copyable reference. The fields the failed step sent point at that line (`aria-describedby`) until
  the next attempt or until the person edits that field (the line itself stays), so a screen reader reads the reason
  with the field. After a failed second step the component reads the state again: a continuation
  the BFF dropped (a repeated step, `Bff.FlowExpired`) returns the person to the login with the reason, instead of a
  screen that can no longer work.
- With Tasselli 0.34 and `RememberedFactor`, a pending second step the host offers to remember shows one checkbox under
  the code (not for a recovery code): "Trust this browser" for scope `anyNetwork`, "Remember this device on this network"
  for scope `zone`. The host's answer carries the offer and the scope, not the lifetime: the product passes it as
  `rememberDays` (a whole number of days of 2 or more) to have "for N days" added, else the label names no duration. A
  ticked box adds `rememberFactor: true` to the TOTP or passkey completion.
- The pending second step lapses at the state's `expiresAt` (epoch milliseconds): the screen says so and offers to start
  again, which calls `/cancel`. Focus that was in the form moves to the heading. The time it shows (`kit.auth.valid_until`) is formatted in the browser, after mount.
- A new screen takes focus on its heading; the first screen never does (a page does not take focus on load). The `alert`
  and `status` regions stay mounted. While a request runs the buttons, links and method radios are `aria-disabled`, not
  `disabled`: they keep focus and ignore activation, so focus never falls to the page. While a provider login leaves
  the page the controls stay locked, and they unlock when the browser restores the page from its back/forward cache.
- A person who is already signed in sees the status line `kit.auth.signed_in` and no form.
- `onBusyChange` gets an `AuthFlowActivity` (from `AuthFlow.svelte`), or `undefined` for idle: `password`, `passkey`, `totp`,
  `recovery`, `email-link`, `password-reset`, `provider` or `cancel`. It is called on each change, not at mount, never
  during server rendering, and with `undefined` when the component goes away while busy. `onSignedIn` comes before the
  final `undefined`. While the browser leaves for a provider the value stays `provider`, and becomes `undefined` if the
  page comes back from the back/forward cache. A passkey waiting in the autofill is not busy until the person picks one,
  and neither is the wait for an approval in the app. An error it throws is ignored. The page cannot make the flow busy.
- Server rendering shows the screen of `initialState` (or the login) without the passkey button or the time, which need
  the browser, and with the submit buttons disabled: sign-in needs JavaScript, and until it runs the browser must not
  submit the form itself. After hydration the first two appear and the buttons work.

## Approval in the app

A Tasselli 0.39 host with `AddTasselliDeviceKeyApprovals` (RFC 0011) lets a person confirm a browser sign-in or a step-up
in the app that holds their device key. The screens offer it when the state lists `deviceKeyApproval`: in `AuthFlow` after
the authenticator and the passkey and before a recovery code, in `StepUpDialog` after the passkey and the authenticator. A
host that does not enable it never lists it, and nothing changes.

The screen asks for a code at once when it opens on the method, and 0.4 seconds after the person moved to it, so arrow
keys through the methods ask for none. It shows:

- the QR code of the link, drawn by the product's `qr` renderer (the one of the [SecurityPanel](#securitypanel)). Without
  a renderer, or when it fails or takes over 3 seconds, the link stands in its place;
- the number to enter in the app, in large type;
- the status, "Waiting for your phone", then "Continue on your phone" once the app opened the code;
- the time left, counted from the seconds the BFF sent, so a wrong clock on the device does not matter;
- "New code", which ends the code on screen and asks for another. Nothing asks for one by itself: each code is one of the
  5 attempts of a sign-in.

In a window under 40rem, and on a touch screen of any width, an "Open in the app" link takes the place of the QR code: the
app is on this device. "Show the QR code" under it reveals the code, for a tablet without the app and for a zoomed page. The
link opens in a tab of its own, so the page goes on waiting. iOS opens a link in the app only when it
leaves the current site: give the host's `Link` a domain or subdomain other than the page's.

| The code ended because | Text |
| --- | --- |
| the person refused it, or a newer code replaced it (`Authentication.ApprovalRefused`) | `kit.approval.refused` |
| its time ran out (`Authentication.ApprovalExpired`, or the countdown) | `kit.approval.expired` |
| it was used or is not known (`Authentication.InvalidProof`, `Bff.ChallengeExpired`) | `kit.approval.spent`, never as a refusal |

The page polls after `retryAfterSeconds`, one request at a time, five times slower (at least every 10 seconds) while it is
hidden and at once when it shows again. It stops when the code ends, when the person picks another method or cancels, and
when the component goes. A lost answer, a 5xx or a 429 keeps the code and polls again. The number and each status are
announced once, in a `status` region that changes only with them; the countdown is outside it. Nothing moves, so reduced
motion changes nothing. `AuthFlow` does not offer to remember the device with this method: the host takes no
`rememberFactor` with it.

For an account change the approval is begun with `purpose: 'accountChange'`. For a confirmable write the step-up request
carries `originalRequestId`, and the approval is begun with it: the host takes an approval for an action only when it was
begun for that action. A product's own step-up handler passes it on:

```ts
import { approvalOperations, beginApproval, watchApproval } from '@tasselli/sveltekit-ui/stepup';

const path = approvalOperations.stepUp; // or approvalOperations.signIn, which takes no purpose
const code = await beginApproval(client, path, request.purpose ? { purpose: request.purpose } : { originalRequestId: request.originalRequestId });
// Show code.number, and code.link as a QR code or a link. Never log them.
const stop = watchApproval(client, path, code, { opened, approved, ended, failed });
```

`ended` gets `refused`, `expired` or `spent`; `failed` any other error; `stop()` ends the polling. An approval that was
already on its way when `stop` ran is still reported, since the person did approve. One that lands while the
`StepUpDialog` closes verifies nothing there, but the BFF keeps its proof until it expires.

## EmailConfirmation

The page an emailed confirmation link opens. Opening it confirms nothing; the person presses the button. The whole
flow, the product's backend route and the policy it keeps are in [confirm an email address](email-confirmation.md).

```svelte
<script lang="ts">
  import { goto } from '$app/navigation';
  import EmailConfirmation from '@tasselli/sveltekit-ui/EmailConfirmation.svelte';
</script>

<EmailConfirmation onConfirmed={() => goto('/login')} validateToken={(token) => tasselliLinkToken.test(token)}>
  {#snippet footer({ outcome })}
    {#if outcome !== 'ready' && outcome !== 'confirmed'}<a href="/sign-up/resend">Send a new email</a>{/if}
  {/snippet}
</EmailConfirmation>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `operation` | `/email-confirmation/complete` | The ceremony operation: the product's `emailConfirmation` entry. |
| `token` | `''` | Bindable. When empty at mount, read from the fragment (`tokenParameter`) by `takeLinkToken`, which removes the fragment from the address and the history entry. Cleared after the answer. |
| `tokenParameter` | `token` | The fragment parameter that holds the token. |
| `validateToken(token)` | none | The product's strict shape check; a token it refuses reads as `invalid` and is never sent. |
| `headingLevel` | `1` | The level of the heading. |
| `onConfirmed(value)` | none | Called once confirmed, with the `value` the entry's `answer` lets through. |
| `header`, `footer` | none | Snippets; both get `{ outcome, busy }`, `outcome` being `ready`, `confirmed`, `invalid`, `unknown` or `missing`. |

Behavior worth knowing:

- Nothing is sent on load, and nothing ever by a GET: the one request is the POST of the button, with the CSRF token
  and a request id. A press while it runs is ignored (the button is `aria-disabled`, not `disabled`, so it keeps focus).
- The token is read only from the fragment. A token in the query is not read: it has already reached the server's logs.
- The token is taken at client boot by `captureLinkToken` in `hooks.client.ts` when the product calls it, before the
  router starts, so `page.url` never holds it; otherwise when the component mounts.
- 400 `Authentication.InvalidProof` (the entry's uniform refusal) and 400 `Bff.InvalidInput` (a token the BFF could not
  take) both read `kit.email_confirmation.invalid`, and the button goes. 409 `Bff.OutcomeUnknown` and
  `Bff.ResponseInterrupted` read `kit.email_confirmation.unknown` (outcome `unknown`): an earlier send may have
  confirmed the address, so the link is not sent again. Any other failure (409 `Authentication.Conflict`, network,
  429, 5xx) is shown as in the other screens, with the trace id, and the button stays for another try.
- Without a token the page reads `kit.email_confirmation.missing` and shows no button.
- Once the outcome is known the heading takes focus, so focus does not fall to the page when the button goes. The
  `alert` and `status` regions stay mounted.
- It renders `<meta name="referrer" content="no-referrer">` in the head. The button exists only after mount, once the
  token is read; server rendering, and a browser without JavaScript, show the text and a `<noscript>` line
  (`kit.email_confirmation.no_script`) instead of a button that could not work.

## EmailConfirmationCode

The signed-in person confirms their email address with a code from the mail (Tasselli 0.30, Code mode): they ask for
a code, type it, and can ask for a new one after a cooldown. The flow, the BFF entries and what the product configures
are in [confirm an email address by code](email-confirmation-code.md).

```svelte
<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import EmailConfirmationCode from '@tasselli/sveltekit-ui/EmailConfirmationCode.svelte';
  let { data, form } = $props(); // data.email from emailConfirmationForm's load
</script>

<EmailConfirmationCode page={data.email} form={form?.step ? form : null} onConfirmed={() => invalidateAll()} />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `operations` | `/email-confirmation/request`, `/resend`, `/code` | The operations of the product's `emailConfirmationCode` entries. |
| `page` | none | `emailConfirmationForm`'s `load` answer: the hidden `csrf` and `requestId` fields of the forms, and the confirmation in progress, so a reload shows the code step again. Without it the forms need JavaScript. |
| `form` | `null` | SvelteKit's `form` after a post without JavaScript; its outcome is shown as the client's would be. |
| `actions` | `?/request`, `?/code` | The form actions the forms post to without JavaScript. |
| `title` | `kit.email_code.title` | The heading. |
| `headingLevel` | `2` | The level of the heading. |
| `onConfirmed(value)` | none | Called once confirmed, with `{ confirmed, address }`, or nothing for a confirmation already used. |
| `header`, `footer` | none | Snippets; both get `{ outcome, busy }`, `outcome` being `start`, `code`, `link`, `confirmed`, `spent` or `unknown`. |

Behavior worth knowing:

- The code goes in one `EmailCodeInput`, not six boxes: `autocomplete="one-time-code"`, `inputmode="numeric"` for
  Numeric and `inputmode="text"` with `autocapitalize="characters"` for Alphanumeric, `spellcheck="false"`, and
  `maxlength="7"` once mounted (six characters and the space); the server renders `maxlength="32"`, so a code typed
  without JavaScript keeps its separators for the BFF to strip. Typing keeps only the characters of the format and shows them as
  `123 456`; a pasted code loses its spaces, hyphens, underscores and full stops and is upper-cased.
- The format comes from the BFF's answer to the request (`codeFormat`), never from the product's markup.
- A code that is not six characters of the format reads `kit.email_code.invalid_numeric` or `_alphanumeric` at the
  input and is not sent. 400 `Authentication.EmailConfirmationWrongCode` reads `kit.email_code.wrong` at the input,
  which keeps the code for another try. Either error goes as soon as the person edits the code.
  `Authentication.EmailConfirmationExhausted` reads `kit.email_code.exhausted`;
  `Authentication.EmailConfirmationExpired`, `Authentication.InvalidProof` and `Bff.ChallengeExpired` read
  `kit.email_code.spent`. Both end the code step (outcome `spent`) and leave the button for a new code.
  409 `Authentication.EmailConfirmationUsed` reads as confirmed. 409 `Bff.OutcomeUnknown` and
  `Bff.ResponseInterrupted` read `kit.email_code.unknown`: the code is not sent again.
- The resend button waits for the answer's `resendAt`, its label counting down (`kit.email_code.resend_wait`); a 429
  (`Bff.ResendTooSoon` or the backend's) restarts the wait, up to its `retryAt`, and reads `kit.email_code.too_soon`. A wait longer than a minute is named in hours and minutes, in the label
  (`kit.email_code.resend_wait_long`) and once in the message (`kit.email_code.too_soon_wait`), which goes when the wait is over.
- No text says that a mail was sent: the backend answers a request alike whether one went out or not.
- Without JavaScript both steps are plain forms posting to the page's form actions, with the token and a request id
  from `page`; a resubmitted form repeats its request id: after a success it gets that answer back, after a refusal it runs again
  (a wrong code resubmitted spends another attempt). Without JavaScript the
  resend wait is the BFF's 429, not a countdown. A live region present at page load is not announced, so after such a
  post the failure takes focus (`autofocus`): the code input for a wrong or malformed code, whose description holds
  the error, else the heading.
- A press while a request runs is ignored (`aria-disabled`, focus kept). After the request the code input takes focus,
  and once the code step ends the heading does.

`EmailCodeInput` (`@tasselli/sveltekit-ui/EmailCodeInput.svelte`) is the input alone, for a product
that builds its own screen: `label`, `format` (`numeric` by default), bindable `value` (as shown, grouped), `name`
(`code`), `hint`, `error` (announced politely, sets `aria-invalid`) and `oncode(code)`, called with the characters
typed so far.

## LinkPassword

The page an emailed password link opens: Tasselli's password reset by default, or a registration finished with a
password on the product's own wire. The same link handling as `EmailConfirmation`; the whole flow is in
[password links](password-links.md).

```svelte
<LinkPassword validateToken={(token) => tasselliLinkToken.test(token)} onDone={() => goto('/login')}>
  {#snippet footer({ outcome })}
    {#if outcome !== 'ready' && outcome !== 'done'}<a href="/forgot-password">Send new instructions</a>{/if}
  {/snippet}
</LinkPassword>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `operation` | `/password-reset/complete` | The ceremony operation that takes the token and the password. |
| `passwordField` | `newPassword` | The password's name in the body (`password` for a registration wire). |
| `token`, `tokenParameter`, `validateToken` | `''`, `token`, none | As for `EmailConfirmation`. |
| `rule` | read from `<apiBase>/password-policy` | `{ min, max }` shown as the hint; given, nothing is read. |
| `title` | `kit.link_password.title` | The heading. |
| `headingLevel` | `1` | The level of the heading. |
| `onDone(value)` | none | Called once the password is saved, with the answer's `value` (none for Tasselli's reset or a 204). |
| `header`, `footer` | none | Snippets; both get `{ outcome, busy }`, `outcome` being `ready`, `done`, `invalid`, `refused`, `unknown` or `missing`. |
| `passwordSuffix(control)` | none | Snippet after the password input, for example a show/hide button. `control` is a `PasswordSuffixControl`: `{ name, visible, toggle(), setVisible(visible) }`, `name` being `newPassword` whatever `passwordField` sends. The input is `type="text"` while `visible`, `autocomplete` is unchanged, and it is hidden again as each attempt starts (so it is a password field when the request leaves, and stays hidden while the answer is awaited) and after it, when the password is cleared. Without it the field is unchanged. 0.3.2. |

Behavior worth knowing:

- Nothing is sent on load. The submit sends `{ token, <passwordField>: password }` once; a submit while it runs is
  ignored, and an empty password is marked beside the field and sends nothing; the mark goes when the person types.
- The password is cleared after every attempt. 422 `Authentication.PasswordPolicy` keeps the token in memory, points
  the field at the reason until the person types a new one, and allows another password.
- 409 `Authentication.PasswordWriteRefused` (outcome `refused`), a refused link (`invalid`) and an unknown outcome
  (`unknown`) clear both inputs and end the form: the link cannot be used again. Other 409s keep their meaning and the
  form stays.
- Without JavaScript: the heading, the text and `kit.link_password.no_script` in `<noscript>`; no form.

## ChangePassword

The password form of a signed-in person: the current password and the new one, sent to the BFF's `/password/change`.

```svelte
<StepUpDialog />
<ChangePassword onChanged={({ restrictionLifted }) => restrictionLifted && goto('/')} />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `initialState` | none | The state the page already has. The component reads it again once mounted. |
| `title`, `headingLevel` | `kit.change_password.title`, `2` | The heading. |
| `onChanged(result)` | none | After the change: `restrictionLifted`, a forced change is over and the session is a full one; `otherSessionsRevoked`, the person's other sessions ended. |
| `passwordSuffix(control)` | none | Content after each input, as in `StepUpDialog`; `name` is `currentPassword` or `newPassword`. |
| `class` | none | On the section. |

- **The current password is always asked**: Tasselli checks it in every session, one opened with a recovery code included. A
  person who does not know it uses the reset of `AuthFlow`. Wrong, it reads `kit.change_password.wrong_current` on its field.
- **A forced change** (`password.changeRequired` in the state) is the same form with a note above it. Show the component on the
  page you send such a session to, and leave it from `onChanged`.
- **A second factor** is asked through the provider's step-up handler, before anything is sent, where the host wants a fresh
  one for account changes ([FreshFactor](#fresh-factor-for-account-changes)). Closing that dialog sends nothing and keeps what was typed.
  In a recovery session this needs a factor the person still has.
- The hint is the length rule of the state. Any other rule of the host is known from its refusal, 422
  `Authentication.PasswordPolicy`, shown on the new password.
- Both inputs are emptied after every attempt that was sent. When the answer does not arrive whole the state is
  read again: a forced change that the same session no longer asks for counts as done (`restrictionLifted` as the state says), and otherwise the text says that the password may have
  changed.
- An account without a password, and a page without a session, get a line of text and no form. Without JavaScript there is no form.

## SecurityPanel

The person's sign-in methods in one place: the factors the state reports, the list from the BFF, adding an authenticator
app or a passkey, removing a factor, replacing the recovery codes, and ending sessions.

```svelte
<script lang="ts">
  import QRCode from 'qrcode'; // the product's choice; the Kit ships no encoder
  import SecurityPanel from '@tasselli/sveltekit-ui/SecurityPanel.svelte';
</script>

<UiProvider {client} qr={(uri) => QRCode.toDataURL(uri, { width: 180, margin: 1 })}>
  <SecurityPanel initialState={data.auth} onSignedOut={() => goto('/login', { refreshAll: true })} onChanged={() => invalidateAll()} />
  <StepUpDialog />
</UiProvider>
```

| Part | Reads or calls |
| --- | --- |
| Summary | `identity.factors` of the state: password, authenticator, passkey count, recovery codes. `mfa.setupRequired` and `degradedRecovery` show a note. `mfa.factorElsewhere` (Tasselli 0.35: the one factor is a device key of another client, a native app) shows `kit.security.factor_elsewhere` instead, and the panel offers no authenticator or passkey, since the host refuses an enrollment from the browser. |
| Network | `identity.access` of the state (Tasselli 0.34, `AddTasselliAccess`): one line under the summary, `kit.security.network_recognized` with the zone's display name when `access.zone` is set, `kit.security.network_outside` when it is `null`. Nothing when the state has no `access` member. The name is shown as text, isolated when it carries bidirectional characters. |
| Remembered devices | `identity.access.rememberedFactor` of the state (Tasselli 0.34, `RememberedFactor`); no section without it. Says whether this device is remembered, until when and where (`scope`). "Forget this device" (`/remembered-factors/forget`, only while `active`, no step-up) and "Forget all devices" (`/remembered-factors/forget-all`, with a step-up) each behind a confirmation. The state in the answer replaces the panel's. |
| List | `GET <apiBase>/factors`: `[{ id, name, method, createdAt, lastUsedAt }]` (`lastUsedAt` from Tasselli 0.34, shown when set). A failure says so and offers to try again. |
| Authenticator app | `/factors/totp/enrollment` (`{ name }`; one-time `{ sharedSecret, provisioningUri, expiresAt }`), `/factors/totp/enrollment/complete` (`{ code }`). Offered when `mfa.allowedFactors` has `totp` and none is set up (Tasselli keeps one). |
| Passkey | `/factors/passkeys/enrollment` (`{ publicKey, expiresAt }`), `/factors/passkeys/enrollment/complete` (`{ credential, name }`). Offered when allowed and the browser supports WebAuthn; otherwise a line says passkeys are not available here. |
| Rename | `/factors/rename` (`{ factorId, name }`), offered with `renameFactors` (Tasselli 0.34). A valid session is enough. |
| Remove | `DELETE`-method `/factors/remove` (`{ factorId }`), behind a confirmation. |
| Recovery codes | `/factors/recovery-codes` (one-time `{ codes }`), behind a confirmation that warns when codes exist. Needs an authenticator or a passkey. Shown one per line, with a copy button and a download as a text file (0.4.0). |
| Sessions | `GET <apiBase>/sessions` (Tasselli 0.30): the live sessions, this device first and marked, a staff session marked as support access without naming anyone; each row shows the device name (or `Web browser` or `App`), when it signed in and was last active, and the user agent, all as text, shortened to 60 and 90 characters. The device name is the client's own text and may read like a mark
("This device"); the real marks are separate badges, and inside the confirmation title and a button's accessible name
the name is isolated (FIRST STRONG ISOLATE ... POP DIRECTORY ISOLATE, with the name's own embeddings, overrides and
isolates removed) so bidi characters in it cannot reorder the sentence. The loading, failure and empty lines sit in a live region mounted with the section. A row's sign out is `/session/revoke` (`{ sessionId }`) behind a confirmation: another session's goes through step-up and the list is read again; this device's needs none and calls `onSignedOut`. A read the host or the session cannot answer (404 or 405, a restricted session, inside an impersonation) shows no list and no failure; any other failure offers to try again. Then `/session/revoke-others` (the list is read again) and `/session/revoke-all` (then `onSignedOut`), each behind a confirmation. After this browser's session ended the panel shows nothing of the account and says to sign in (`kit.error.sign_in_required`), with or without `onSignedOut`. |

A product that reads `GET <apiBase>/state?tenantId=` (`client.state({ tenantId })`) before it lets someone into a
tenant gets the policy's refusal as `access.reason` (`outsideZone`, `unknownAddress`, `rule` or `country`; Tasselli 0.34). `accessReasonMessage(ui, reason)`
of `@tasselli/sveltekit-ui/ceremony` answers the `kit.access.reason_*` text for one of them, or `undefined` for no reason
and for a name it does not know, so the product shows its own words or none. The BFF sends the one `tenantId` member on
(1 to 128 characters, as Tasselli accepts it) and nothing else of the query; a repeated, blank or malformed one answers
400 `Bff.InvalidInput` and reaches no backend. Every other refusal carries a code and no
reason, and has its words under `kit.error.*`.

While the state has no person (`unavailable`, for example a snapshot the product's `stateCheck` refuses), the panel
reads no list and offers no action; the BFF refuses those operations as well.

Which writes ask for a step-up is the BFF table's choice (`stepUp` on an entry), not the panel's. With the default
table:

- Removing a factor and replacing the recovery codes send a held proof (`stepUp: 'proof'`).
- Adding an authenticator app or a passkey asks at the begin (`stepUp: 'begin'`); the completion sends no proof.
- Signing out one other session, the other sessions or every session sends a held proof in the step-up header. Tasselli
  checks the age of the session's own sign-in for a revocation (ten minutes by default): right after a sign-in no
  step-up is asked, and past that age Tasselli 0.30 takes one fresh proof per revocation (never an elevation window).
  Tasselli 0.29 redeems none there, so the person signs in again. Their confirmations set
  `requiresStepUp`: a refusal goes to the step-up handler and the sign out runs once more. Signing out this device
  from its own row needs none.

A passkey is added through `createPasskeyEnrollment` (see [passkey ceremonies](ui.md#passkey-ceremonies)): the begin,
one browser ceremony and the completion. After a step-up the panel attempts the ceremony by itself once. When the
browser refuses it for lack of the person's own press (Safari, iOS after a dialog), the panel keeps the begin's options
and shows `kit.security.passkey_create`; that press reuses them, with no second begin and no second verification. Held
options belong to the session that began them and to their `expiresAt`: while they wait, the panel checks their
lifetime every second and rereads the state every five seconds and when the page becomes visible again, and it
rereads the state before the ceremony on a press. Expired options, or a state with another session or none, drop them
(`kit.error.flow_expired` as the status), and a ceremony under way then completes nothing. Only an expiry under the same
session sends a best-effort `/cancel`: after a session change the BFF context, shared by the browser's tabs, belongs to
the new session, so the panel drops its own state and leaves that session's pending login, step-up proof or enrollment
alone. Every `/cancel` the panel sends (Cancel, unmount, expiry, for a passkey or an authenticator app) names the
session and the backend binding (`binding` of the state) the enrollment began under, taken from the state the panel
holds before its begin, and the BFF drops nothing under any other: a tab that has not yet noticed a sign-out, another
sign-in or a new binding in the same browser cannot end the work held there now. A state without `binding` (a product
`shapeState` that leaves it out) makes the panel send no `/cancel`; its challenge lapses at its own expiry. After the
teardown cancel of an unmount the panel sends nothing more: an expiry check or a step-up verification that ends later
runs no `/cancel` and no begin again. A held passkey enrollment also ends when a state names another binding. The fallback press needs `expiresAt` in the begin answer (Tasselli's carries it); without it the panel shows the
error instead of the press.

**A session raised by the enrollment (Tasselli 0.32, 0.4.0).** Tasselli 0.32 raises a Primary session to
MultiFactor when a factor enrollment carries a fresh step-up proof of the first factor (a password reauthentication),
minted for that session: the person keeps the session and needs no new sign-in. Tasselli never asks for that proof.
Without it the enrollment completes as on 0.31 and answers `signInAgainForMfa`. So the panel cannot react to a
refusal; it asks before the begin, and only when the product opts in with `primaryProof` (the product knows its host is
0.32 or later). Then, on a session whose state reads `session.assurance` `primary` and `reauthentication.password` true,
Add calls the provider's step-up handler with `{ factor: 'primary' }` before the begin; a mounted `StepUpDialog` offers
only the password. The BFF holds the proof and sends it once in the step-up header (`X-Tasselli-Step-Up`) with the begin,
through the `stepUp: 'begin'` entry; Tasselli records it on the challenge, and the completion raises the session.
Closing the dialog starts no enrollment. Without a handler, on a session already above Primary, or for a person with
no password reauthentication (an email link or provider only), the panel begins as before, unless it serves a
provider (below). When the begin itself
asks for a step-up (an old sign-in), the dialog offers the password first, so that proof raises the session too unless
the person picks another method. The completion answer replaces every access and refresh cookie of the session;
the BFF keeps the new ones and, as after a refresh, treats the resealed client cookie as the same binding, so the CSRF
token, a held proof and `onBindingChange` are left alone (the browser still receives only `signInAgainForMfa`, now
false), and the panel reads the state again,
which shows MultiFactor. The raise is best effort: past Tasselli's `StepUpMaximumAge` (10 minutes by default) between
the password and the completion, or on a restricted or impersonated session, the factor is still added and the panel
shows `kit.security.sign_in_again` as before. A 0.31 host takes the proof at the begin and raises nothing, so the
person is asked for a password with no gain: leave `primaryProof` off there.

**A provider-only person (Tasselli 0.33, 0.4.2).** With `primaryProof` and `reauthenticationProviders` (the same list
the `StepUpDialog` has), a Primary session whose state lists no password reauthentication but one of those providers
is asked too: Add calls the handler with `{ factor: 'primary', resume: { enrollment, name } }` (without the list the
request stays `{ factor: 'primary' }`), and the dialog offers the provider. The browser goes to the provider and back
to the `returnPath` of the BFF's `providerReauthentication` entry, which must be the page of the panel. There the
panel, finding a live marker with `resume` for its session after its first state read, removes it, has the BFF hold
the provider's proof (`/reauthentication/external/complete`) and begins the enrollment it names with the name the
person typed: an authenticator app shows its key, and a passkey runs its ceremony, keeping the options for the
person's press when the browser wants one (the page loaded without it). The completion then raises the session as
after a password. A refused completion (the provider refused, the flow lapsed after 5 minutes) shows the failure on the
name step and begins nothing; a provider refusal reported by the state (read by the server for `initialState` or by
the panel's first read) shows its own code, `kit.error.reauthentication_rejected` for
`Authentication.ReauthenticationRejected`, and calls no completion. While an enrollment is open, the panel's feedback line (failures,
this refusal included, and the working status) sits at the end of that enrollment, beside its form; otherwise at the
end of the panel (0.4.3).

Give the panel and the mounted `StepUpDialog` the same `reauthenticationProviders`. A request with `resume` that the
handler cannot serve (a dialog without that list facing a person with no password) is answered `undefined` without
opening, and the panel then begins the enrollment as without a proof, as 0.4.1 did (`kit.security.sign_in_again`
after it): a half-configured pair never blocks an enrollment, it only loses the raise. A product handler of its own
does the same: answer `undefined` to a `resume` request it cannot serve, `false` when the person closed it.

When the BFF does refuse with 409 `Bff.StepUpRequired`, the panel (for an enrollment begin) or the confirmation (for the
rest) calls the provider's step-up handler (a mounted [`StepUpDialog`](#stepupdialog)) and runs the write again once when
the person verified. With no handler, or when the person does not verify, it shows `kit.confirm.step_up_required`;
nothing is delivered and nothing is retried silently.

### Replace a lost authenticator app

A person who lost the phone signs in with a recovery code, and the account still has the old app. When the host allows it the
panel offers "Replace the authenticator app" in that session (`degradedRecovery` in the state): the same steps as a first
app, on `/factors/totp/enrollment`. The old app works until the first code of the new one is verified; then Tasselli removes it
and ends every other session of the person, and this session stays. New recovery codes still need a second factor, which the
person can now prove with the new app.

- The host allows it with `AllowRecoverySessions` and `AllowRecoveryFactorReplacement`, for every person or for the subjects you
  choose: read there what it means for the strength of a recovery code. From Tasselli 0.41 the state says so
  (`mfa.recoveryReplacement`), and the panel needs nothing else. On an older host set `recoveryReplacement`, only where the option
  is on. `recoveryReplacement={false}` never offers it.
- The host refuses when the option is off, and when the recovery sign-in is older than its `StepUpMaximumAge`. Both read
  `kit.security.replace_refused`, also when the sign-in grows too old between the key and its first code: another recovery code,
  or support. No verification is asked, since one would raise the
  session above the recovery code, and such a session may not replace the app.
- When the answer to the first code is lost the panel reads the methods again. Another app in the list means that the replacement
  was made, and ends it as usual; the same one reads `kit.security.replace_kept`, and the person can try again. When the list
  cannot be read, `kit.security.replace_unknown` says to keep the new app and not to sign out yet: the recovery code just used
  may have been the last.
- It asks for no fresh factor in `FreshFactor` mode either: the factor to prove is the one that is lost.
- The `actions` snippet gets `replaceTotp` beside `addTotp`.

### Fresh factor for account changes

A Tasselli 0.36 host with `AccountChange.Mode = FreshFactor` (RFC 0010) writes `identity.accountChange` in the state
(see [the BFF side](ceremonies.md#fresh-factor-for-account-changes)). While it is there and the person has an
authenticator, a passkey or an app that can approve, the panel calls the step-up handler before each account change, with
`{ purpose: 'accountChange', accountChange: { level } }`:

- before an enrollment begins, at `multiFactor`;
- before a removal, at `phishingResistant` for a passkey when `removalLevel` is `matchRemoved` and the browser supports
  passkeys, else at `multiFactor`;
- before new recovery codes, at `multiFactor`.

A mounted `StepUpDialog` then begins its step-up with `purpose: 'accountChange'` and offers only the methods that reach
the level: the authenticator, the passkey and the approval in the app at `multiFactor`, the passkey at `phishingResistant`, and the password and
the providers at `primary` only. Its description is `kit.stepup.account_change_description`. The panel asks nothing,
and the dialog answers at once without opening, while the BFF still holds an unused account change proof
(`stepUpProof.purpose` of the state); a plain proof never serves such a request, and an account change proof never
serves a plain one. The change goes once the person verified; closing the dialog sends nothing, and the confirmation
shows `kit.confirm.step_up_required` without asking again.

A product's own step-up handler (`UiProvider`'s `stepUp`) must honor `purpose` and `accountChange` of the request: begin
its step-up with `{ purpose: 'accountChange' }` (`beginTotp(client, 'accountChange')`, `verifyWithPasskey(client, {
purpose })`, `verifyWithPassword(client, password, 'accountChange')`) and offer the methods that reach the level. A
handler that ignores them gets a plain proof, which the host refuses for the change.

The Kit asks `phishingResistant` before removing any passkey under `matchRemoved`; the host asks it only for a
user-verified passkey that counts, so for another passkey the Kit asks more than needed (a passkey instead of any
second factor).

The host may still refuse: a proof that falls short (a removal that needs a passkey, a proof older than
`maximumAgeSeconds`) answers 409 `Bff.StepUpRequired` with `params.purpose: 'accountChange'`, the `level` and the
`methods`. The panel or the confirmation calls the handler with that refusal, the dialog offers what it names, and the
change runs once more, without asking again before it. A refusal that leaves no method this browser can use, for a
level above `primary`, shows why: `kit.stepup.account_change_elsewhere` when the state's `mfa.factorElsewhere` says
the factor is a device key in a native app, `kit.stepup.account_change_passkey` when a passkey is needed and the
browser has no WebAuthn, and `kit.stepup.account_change_unavailable` otherwise (passkeys that are not user-verified, or
a policy that allows neither TOTP nor passkey, also leave none). A person without a factor is not asked for a second
factor before the change, since the session still counts for a first enrollment; if it is too old the refusal names
`primary`, and the dialog offers the password or a provider, begun with the purpose. With `primaryProof` the panel
still asks such a person for the first factor before an enrollment, as before, and in this mode that proof is begun
with the purpose; a provider's return marker keeps the purpose for the completion.

A removal refused because the proving factor was added too recently (409 `Authentication.RecentFactorCooldown`) shows
`kit.error.recent_factor_cooldown_at` with the time from `params.availableAt`. A 401
`Authentication.AccountChangeProofRequired` on an enrollment's completion (its begin's proof grew too old) shows
`kit.error.account_change_proof`; Cancel and Add start over. A Recovery session older than the current recovery codes
is refused a removal with 403 `Authentication.SessionRestricted`, shown as a failure.

`ChangePassword` does this for a password, a forced change included. A form of your own asks first, then sends the change,
and keeps the refusal path:

```ts
import { accountChangeRequest } from '@tasselli/sveltekit-ui/stepup';
import { runAction } from '@tasselli/sveltekit-ui/confirm';

const request = accountChangeRequest(await client.state());
if (request && (await ui.stepUp?.(request)) !== true) return; // the person closed the dialog: nothing is sent
const outcome = await runAction(() => client.operation('/password/change', { currentPassword, newPassword }), { stepUp: ui.stepUp });
```

`accountChangeRequest(state, level?)` answers the request in `FreshFactor` mode for a person with a factor, and
undefined otherwise: in `Session` mode the form sends the change as before, with no step-up and no `purpose`. A
`passwordChangeRequired` session may run that step-up; Tasselli refuses it every other step-up.

Secrets the BFF delivers once are treated as such. The authenticator key and the recovery codes are held in the panel only
while they are shown: the key leaves the page when the enrollment ends or is cancelled (which also calls `/cancel` to
drop the BFF's challenge), the codes when the person presses "I saved them", and both when the panel is destroyed
(an enrollment still running then calls `/cancel` too, best effort). A
one-time answer is never requested again by the panel: a retry would answer 409
`Bff.OneTimeResponseAlreadyDelivered`, which the panel reports. The key and, when there is no QR, the provisioning
address are plain text with a copy button (announced), so a person who cannot scan can still enter it.

**Recovery codes on screen and in a file (0.4.0).** A Tasselli code (32 hex characters) is shown in groups of four
split by a space (`0123 4567 89AB ...`), as the email code field groups its digits, one code per line. A line breaks
only between groups, never inside one, so a narrow screen or large text wraps a code over two lines instead of
scrolling sideways. A code of any other shape is shown as it came. Copy and the download carry the grouped form the person sees; Tasselli strips
spaces and hyphens from a recovery code before it checks it, and `AuthFlow` sends the code as typed, so a pasted or
retyped grouped code signs in. The download (only for the codes, never for the authenticator key) is a
`text/plain;charset=utf-8` file built in the browser on the press: a header (`appName` as
`kit.security.codes_file_app`, else `kit.security.codes_title`; `account` when given; the time the codes arrived,
through `formatInstant`; `kit.security.codes_file_once`), a blank line, one code per line, LF line ends and a final
one. Its object URL exists from the press to the next task, and one still pending is revoked when the panel goes, so
the codes do not outlive the panel through it. The browser does not tell whether the file was kept, so the status
says the download started (`kit.copy.downloaded`).

**Without recovery codes.** A product that does not offer them passes `recoveryCodes={false}`. The section and its row
in the summary are then not in the page, and the note shown to a person who signed in with a code asks for a new method
only (`kit.security.degraded_recovery_no_codes`). `recoveryCodesFilename`, `appName` and `account` have nothing left to
name. If the prop becomes `false` while new codes are on screen, they stay until the person presses "I saved them": the old
ones are already replaced. The prop only hides: it turns nothing off. Codes a person already has stay valid, and `AuthFlow`
offers "Recovery code" for as long as the host lists `recovery` in the methods of a login. To withdraw them, set
`AllowRecoverySessions` to false on the host, and do not mount `/factors/recovery-codes` in the product's routes, so that no
new ones are made.

**The QR code.** The spec named the `qrcode` package; the Kit adds no dependency. `qr` (a prop, or `UiProvider`'s) is
`(uri) => string | Promise<string>` answering a `data:image/(png|gif|jpeg|webp|svg+xml)` URL, which `QRCode.toDataURL`
does; any other answer, or a throw, falls back to the text. The image is an `<img>` with a text alternative, never
markup the Kit inserts. The address the renderer receives is the `otpauth://` URI, and it carries the shared secret
(`secret=`): whoever reads it can generate the person's codes. Encode it in the browser with a local library; never
send it to a remote QR service or put it in an image URL, a log or analytics. The same renderer draws the link of an
[approval in the app](#approval-in-the-app), which is to be kept from logs too.

**Passkeys and the browser's own press.** A passkey ceremony may be refused by Safari and iOS unless it follows the
person's own press. When the enrollment began after a step-up dialog (a long gap), the panel stops after the BFF
answered the options and asks the person to press "Create the passkey", which then runs the browser ceremony and the
completion. Without a step-up it runs straight through.

Focus and announcements: each enrollment form takes focus on its first field (the code field, once the key is shown;
a refused code points it at the failure line with `aria-describedby` until the person edits it, and an empty one is
marked until the person types),
the button that follows a step-up takes it on the second press, and the list heading takes it after a change; removing
a factor returns focus to that heading when the row is gone. What the person should hear after a confirmation is said once
its dialog has closed (the panel is inert while a modal is open).

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `initialState` | none | The state the server read; the panel reads the current one and the list when it mounts. |
| `qr` | the provider's | The QR renderer. |
| `onSignedOut()` | none | Every session, this one included, was ended. |
| `onChanged(state)` | none | A factor was added, renamed or removed, or codes were replaced; the state after it. |
| `sessions` | `true` | Show the sessions section. |
| `recoveryCodes` | `true` | Show the recovery codes section and its row in the summary (see above, "Without recovery codes"). |
| `primaryProof` | `false` | Tasselli 0.32 and later: ask for the password before an enrollment begins on a Primary session, so the completion raises the session to MultiFactor (see above) (0.4.0). |
| `recoveryReplacement` | what the state says | In a session opened with a recovery code, offer to [replace the lost authenticator app](#replace-a-lost-authenticator-app). Set it for a host up to 0.40.0 with `AllowRecoveryFactorReplacement`; `false` never offers it. |
| `reauthenticationProviders` | none | Tasselli 0.33, with `primaryProof`: the providers whose reauthentication the BFF serves, as given to `StepUpDialog`; a provider-only person proves the first factor there and the enrollment resumes on return (see above) (0.4.2). |
| `renameFactors` | `false` | Tasselli 0.34: offer to rename a method. The product serves `/factors/rename` with its own `+server.ts`, as [each operation](ceremonies.md). |
| `canRemoveFactor(factor)` | every method | Offer "Remove" for this method. The row, its details and "Rename" stay, and the panel shows no reason: a `factorRow` snippet can give one. It hides the button only and is **not a permission**: whoever can call `/factors/remove` still can, so a rule that must hold belongs in the backend. |
| `formatInstant` | the provider's | Formats the instants of the session list. |
| `headingLevel` | `2` | Level of the section headings (2 to 5). |
| `recoveryCodesFilename` | `recovery-codes.txt` (also for `''`) | Name of the text file the new recovery codes download as (0.4.0). |
| `appName` | none | The product's name, on the first line of the recovery codes file (`kit.security.codes_file_app`); without it the line is `kit.security.codes_title` (0.4.0). |
| `account` | none | The account as the person knows it (an email address, a user name), on the recovery codes file; without it the file has no account line (0.4.0). |
| `empty` | none | Snippet that replaces the line shown when the list has no method. |
| `factorRow(context)` | none | Snippet that replaces the name and details of one method: `{ factor, label, method, added, used }` (`used` is undefined when the host does not say when it was last used). The rename and remove buttons stay the Kit's. |
| `actions(context)` | none | Snippet that replaces the buttons that start adding a method: `{ addTotp, addPasskey, busy }`; a start is `undefined` when that method cannot be added now, and does nothing while `busy`. |
| `extra` | none | Snippet after the last section. |

## AccessibilityPanel

Edits the accessibility preferences of [`/accessibility`](accessibility.md): presets, text, colors, highlights, motion and
keyboard. Each change applies at once and is kept on the device, or saved to the person's account after a short wait.

```svelte
<script lang="ts">
  import { AccessibilityApplier } from '@tasselli/sveltekit-presentation/accessibility';
  import AccessibilityPanel from '@tasselli/sveltekit-ui/AccessibilityPanel.svelte';

  // `applier` is the started one of the root layout; `port` is the product's AccountPreferences.
  let { data, applier, port } = $props();
</script>

{#key data.owner?.userId}
  <AccessibilityPanel
    {applier}
    account={port}
    owner={data.owner}
    initial={data.account?.overrides}
    onUnauthenticated={() => goto('/login', { refreshAll: true })}
  />
{/key}
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `account`, `owner` | none | The product's `AccountPreferences` port and the signed-in person (`{ userId, sessionId }`). Both are needed to save to the account; without them the preferences stay on the device. Re-create the panel (`{#key}`) when the person changes. |
| `applier` | none | The started `AccessibilityApplier` of the page (anything with `update(overrides)`). The panel calls it on every change, so the page changes live. |
| `storage` | `createAccessibilityStorage(localStorage)` | The device store; a browser that blocks storage still applies the preferences. |
| `initial` | none | What the server rendered (`accessibilityMarkup`): shown until the stores answer, so the first paint and the panel agree. |
| `delay` | `600` | The wait between the last change and the account save, in milliseconds. |
| `onChange(overrides)` | none | Called after each change. |
| `onUnauthenticated()` | none | The account said the session ended: the panel falls back to the device and tells the product. |
| `headingLevel` | `2` | Level of the group headings (2 to 5). |

What it does with the account, which is the product-free part of the first consumer's page logic, now in `AccessibilityEditor`
(`/preferences`, plain TypeScript, usable without the panel): the account record is read on mount; a change is applied
and kept as a draft on the device, then saved through `writeAccountPreferences` by one `AccessibilityController`, so
saves never overlap and a late answer never reaches another person; an edit made during a save is saved right after.
When the device and the account hold different settings the panel shows the device's and asks (use the account's, keep
the device's and save them, or this session only). A save that meets a newer record offers the newer settings or the
person's own. An account out of reach keeps the change, says so and offers "Try again now". `unauthenticated` forgets
everything account-bound (the device copy stays).

Presets (`larger-text`, `reduced-motion`, `focus`, `easier-reading`) are check boxes. Removing one keeps a value another
active preset needs, and the box stays checked then, with a status line that says so. A preset and the reset can be undone
with the inline "Undo". Every group is a real `fieldset` with a legend, the switches are native check boxes with
`role="switch"` and a hint, radio names are per instance (two panels never merge), and one polite `status` region says
where the settings are kept and what happened. Fonts, colors and the page's own markup are the product's:
the panel only chooses among the values of the schema, it names no font and no brand (the family `dyslexia-oriented` is
labelled "Dyslexia-oriented", not by a typeface).

## Test the screens

The screens need a `CeremonyClient`, which is three functions, so a unit test passes a fake that records its calls and
answers `{ state, value }` as the BFF does (the Kit's own `test/fixtures.ts` is one: `fakeClient(handlers, state, reads)`).
Mount them as the [primitives' tests](ui.md#test-screens-that-use-the-components) do (jsdom, Testing Library). jsdom has
no WebAuthn: stand in for `navigator.credentials` and `window.PublicKeyCredential`, and set `window.isSecureContext`,
for a passkey test. To check the answers a real BFF gives, wire the presentation client to the handlers of `createBff`
through an in-memory browser, as the Kit's `ceremonies.node.test.ts` does with the fakes of
`@tasselli/sveltekit-bff/testing`, or use the contract test against a real Tasselli host
([testing](testing.md)). `fixtures/ui-site` drives the real presentation client in Chromium with `page.route` answering
the `/api` calls: that is where a stacked step-up dialog and a sign-in are proven.

## Known limits

- Proven in Chromium only, with the BFF's answers staged by `page.route` (and, in unit tests, by the BFF's own handlers
  over a fake backend). The screens have not been run against a real Tasselli host by the contract test, and no real
  passkey authenticator or screen reader has been used.
- `EmailConfirmation` and `LinkPassword` have run against a real Tasselli host only below the component: the contract
  test drives their BFF operations against a product route on one-time intents and Tasselli's reset routes, the node
  fixture serves the confirmation page from a real SvelteKit build, and Chromium drives both components with staged
  answers. `fixtures/node-app` serves both pages from a real SvelteKit build, and Chromium drives them there with
  JavaScript off (the `<noscript>` line, no control, no request) and on (the token taken before the router starts,
  never in `page.url`). That fixture runs on plain HTTP, which is not a secure context, so its confirmation POST is
  proven in `fixtures/ui-site` instead.
- No step-up by recovery code and no login-provider link or unlink: the Kit's BFF has no route for them, and the
  screens do not offer what the BFF cannot do. A step-up by provider (`StepUpDialog` with `reauthenticationProviders`) and the session
  list (`SecurityPanel`) are offered.
- `AuthFlow` does not offer "keep me signed in" (`persistent` of `/login/password`) and has no registration screen:
  both are product decisions.
- The first consumer's `MfaGate`, member security section and every role, workspace or company panel are product code
  and are not part of the Kit.

## Failures

The text of a failure comes from the product's `errorMessage` first, then from the Kit's words for the codes the
ceremonies produce (`kit.error.*`), then from `kit.error.generic`. The server's message is never shown; a `traceId` is
shown as the copyable reference, in a closed row when the provider has [`errorCode="closed"`](ui.md#set-up-once). A browser's WebAuthn refusal (`DOMException`) has its own messages (`kit.passkey.*`).

## Catalog keys

Every key is in the reserved `kit` namespace of `messages/en.json`, next to [the primitives' keys](ui.md#copy-the-kit-catalog). A
product translates them or overrides any of them through `UiProvider`'s `messages`.

| Key | English default | Read by |
| --- | --- | --- |
| `kit.error.invalid_credentials` | The sign-in details are not right. Check them and try again. | `Authentication.InvalidCredentials` |
| `kit.error.invalid_proof` | That code was not accepted. It may be wrong, expired or already used. | `Authentication.InvalidProof` |
| `kit.error.too_many_attempts` | Too many attempts. Wait a moment and try again. | `Authentication.AttemptsExceeded`, `Authentication.ActionConfirmationLimit` |
| `kit.error.too_many_attempts_wait` | Too many attempts. Try again in {time}. | The same codes, when the wait they name is longer than a minute. A product that words only `kit.error.too_many_attempts` keeps its words |
| `kit.error.account_blocked` | This account cannot be used right now. Contact support. | `Authentication.AccountBlocked` |
| `kit.error.session_limit` | This account is signed in on too many devices. Sign out on one of them, then try again. | `Authentication.SessionLimit`: the account has all the sessions the host allows |
| `kit.error.factor_exists` | This method is already set up. | `Authentication.FactorAlreadyExists` |
| `kit.error.last_login_method` | This is your only way to sign in. Add another one first, then remove it. | `Authentication.LastLoginMethod`, from the removal of a passkey (Tasselli 0.40) or of a linked provider |
| `kit.error.password_policy` | This password does not meet the rules. Choose another one. | `Authentication.PasswordPolicy` |
| `kit.error.password_write_refused` | The password could not be saved. Nothing was changed. | `Authentication.PasswordWriteRefused` |
| `kit.error.password_too_long` | This password is too long. Choose a shorter one. | `Bff.PasswordTooLong` |
| `kit.error.upload_incomplete` | The file did not arrive in full. Send it again. | `Bff.BodyIncomplete`, from a [route that takes a file](transport.md#uploads) |
| `kit.error.upload_type` | This kind of file is not accepted here. | `Bff.UnsupportedMediaType` |
| `kit.error.uploads_busy` | The file could not be sent right now. Try again in a moment. | `Bff.UploadsBusy` |
| `kit.error.input_too_large` | This is too large to send. | `Bff.InputTooLarge` |
| `kit.error.session_changed` | Your sign-in changed in the meantime, so nothing was sent. Reload the page and try again. | `Bff.BindingChanged` |
| `kit.error.rate_limited` | Too many requests at once. Wait a moment and try again. | `Bff.RateLimited` |
| `kit.error.flow_expired` | This step expired. Start again. | `Bff.FlowExpired`, `Bff.ChallengeExpired`, `Bff.LoginExpired`, `Authentication.ActionChallengeExpired` |
| `kit.error.network` | The server could not be reached. Check the connection and try again. | `Bff.NetworkFailure` |
| `kit.error.outcome_unknown` | The result is not known. Reload the page to see where things stand. | `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` |
| `kit.error.one_time_delivered` | This was already shown once and cannot be shown again. Start again. | `Bff.OneTimeResponseAlreadyDelivered` |
| `kit.error.access_denied` | This is not allowed from where you are or in this situation. Contact your administrator if you need access. | `Authentication.AccessDenied` (Tasselli 0.34) |
| `kit.error.access_unavailable` | Access could not be checked right now. Try again in a moment. | `Authentication.AccessPolicyUnavailable` (Tasselli 0.34), a 503 worth trying again |
| `kit.error.mfa_setup_required` | A second factor is required here and this account has none. Set one up, or contact your administrator. | `Authentication.MfaSetupRequired` (Tasselli 0.34) |
| `kit.error.mfa_factor_elsewhere` | This account's second factor is in the app on your device. Finish this in the app, or contact your administrator. | `Authentication.MfaSetupRequired` with `params.reason: 'factorElsewhere'` (Tasselli 0.35) |
| `kit.error.mfa_login_required` | A second factor is required here. Sign in again and use it. | `Authentication.MfaLoginRequired` (Tasselli 0.34), and a `Bff.SessionExpired` or an ended session the access policy refused at refresh with it |
| `kit.error.session_expired` | Your session ended. Sign in again. | `Bff.SessionExpired`, and the `AuthFlow` notice of a state with `sessionError` |
| `kit.error.sign_in_required` | Sign in to continue. | `Bff.SignInRequired` |
| `kit.error.action_unavailable` | This action cannot be confirmed right now. Try again later or contact support. | `Bff.ActionConfirmationUnavailable` (Kit 0.5): the host does not say it can challenge a confirmable write; also the host's own `Authentication.ActionConfirmationNotConfigured` (a first call to a write that declares no action) and `Authentication.ActionConfirmationUnavailable` (a Recovery session, or a store that is down) |
| `kit.error.confirmation_loop` | This kept changing, so it was not confirmed. Reload the page and try again. | `Bff.ConfirmationLoop` (Kit 0.5): a third fresh challenge in a row |
| `kit.error.phrase_mismatch` | That does not match. Type it exactly as shown. | `Authentication.ActionPhraseMismatch` without the attempts left |
| `kit.error.phrase_mismatch_left` | That does not match. {count} attempts left. | `Authentication.ActionPhraseMismatch` with `params.attemptsLeft` |
| `kit.error.account_change_proof` | Confirm it is you to make this change, then try again. | `Authentication.AccountChangeProofRequired` (Tasselli 0.36) that reaches the page as it is, on an enrollment's completion |
| `kit.error.recent_factor_cooldown` | A sign-in method added recently cannot remove this one yet. Try again later, or confirm with an older method. | `Authentication.RecentFactorCooldown` (Tasselli 0.36) without a usable `params.availableAt` |
| `kit.error.recent_factor_cooldown_at` | A sign-in method added recently cannot remove this one before {time}. Try again then, or confirm with an older method. | `Authentication.RecentFactorCooldown` with `params.availableAt`, formatted in the document's language |
| `kit.error.required` | Fill in this field. | an empty required field |
| `kit.access.reason_outside_zone` | Your organization allows this only from its own networks. Connect from one of them and try again. | `access.reason` `outsideZone` (Tasselli 0.34) |
| `kit.access.reason_unknown_address` | Your network address could not be checked, so access is not allowed. Try again later or contact your administrator. | `access.reason` `unknownAddress` (Tasselli 0.34) |
| `kit.access.reason_rule` | An access rule of this organization does not allow it from here. Contact your administrator if you need access. | `access.reason` `rule` (Tasselli 0.34) |
| `kit.access.reason_country` | Your organization does not allow access from the country you are in. Contact your administrator if you need access. | `access.reason` `country` (Tasselli 0.34) |
| `kit.passkey.cancelled` | The passkey request was cancelled or timed out. | `NotAllowedError`, `AbortError` |
| `kit.passkey.already_registered` | This passkey is already registered. | `InvalidStateError` |
| `kit.passkey.not_supported` | This device does not support that kind of passkey. | `NotSupportedError` |
| `kit.passkey.wrong_origin` | The browser refused the passkey for this site. | `SecurityError` |
| `kit.passkey.failed` | The passkey could not be used. Try again. | any other passkey failure |
| `kit.auth.password` | Password | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.method_password` | Password | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.method_passkey` | Passkey | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.method_totp` | Authenticator app | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.method_approval` | App on your phone | `AuthFlow`, `StepUpDialog` |
| `kit.auth.code_totp` | Authenticator code | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.verify` | Verify | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.stepup.title` | Verify your identity | `StepUpDialog` |
| `kit.stepup.description` | This action needs a recent verification. | `StepUpDialog` |
| `kit.stepup.primary_description` | Enter your password so this session also counts the method you are adding, without signing in again. | `StepUpDialog` (a `primary` request) |
| `kit.stepup.primary_provider_description` | Verify again so this session also counts the method you are adding, without signing in again. | `StepUpDialog` (a `primary` request with a provider offered) |
| `kit.stepup.method_legend` | Verification method | `StepUpDialog` |
| `kit.stepup.loading` | Checking how you can verify | `StepUpDialog` |
| `kit.stepup.no_methods` | No verification method is available for this account. | `StepUpDialog` |
| `kit.stepup.account_change_description` | Confirm it is you to change your password or sign-in methods. | `StepUpDialog` (an account change request, without a `description` prop) |
| `kit.stepup.account_change_elsewhere` | This change needs your second factor, which is in the app on your device. Make the change in the app. | `StepUpDialog` (an account change refusal that names no method, with the state's `mfa.factorElsewhere`) |
| `kit.stepup.account_change_passkey` | This change needs your passkey, and this browser cannot use passkeys. Make the change in a browser or on a device that can. | `StepUpDialog` (a `phishingResistant` change in a browser without WebAuthn) |
| `kit.stepup.account_change_unavailable` | This browser cannot run the verification this change needs. Make the change on a device where you can verify, or contact your administrator. | `StepUpDialog` (an account change with no method left, for any other reason) |
| `kit.stepup.totp_hint` | Enter the code from your authenticator app. | `StepUpDialog` |
| `kit.stepup.passkey_hint` | Use your passkey when the browser asks. | `StepUpDialog` |
| `kit.stepup.method_provider` | {provider} | `StepUpDialog` (the choice of a provider) |
| `kit.stepup.provider_hint` | You will continue at {provider} and come back here. | `StepUpDialog` |
| `kit.approval.scan` | Scan the code with the app on your phone, then enter this number there. | `AuthFlow`, `StepUpDialog` (with the QR code) |
| `kit.approval.open_hint` | Open the request in the app, then enter this number there. | `AuthFlow`, `StepUpDialog` (with the link) |
| `kit.approval.number` | Number to enter in the app | `AuthFlow`, `StepUpDialog` |
| `kit.approval.qr_alt` | QR code to scan with the app on your phone | `AuthFlow`, `StepUpDialog` |
| `kit.approval.open` | Open in the app | `AuthFlow`, `StepUpDialog` |
| `kit.approval.show_qr` | Show the QR code | `AuthFlow`, `StepUpDialog` (under the link, when there is a code to show) |
| `kit.approval.starting` | Getting a code | `AuthFlow`, `StepUpDialog` |
| `kit.approval.waiting` | Waiting for your phone | `AuthFlow`, `StepUpDialog` |
| `kit.approval.opened` | Continue on your phone | `AuthFlow`, `StepUpDialog` |
| `kit.approval.expires` | Expires in {time} | `AuthFlow`, `StepUpDialog` |
| `kit.approval.new_code` | New code | `AuthFlow`, `StepUpDialog` |
| `kit.approval.refused` | The request was refused. If you still want to continue, get a new code. | `Authentication.ApprovalRefused` |
| `kit.approval.expired` | This code expired. Get a new one to continue. | `Authentication.ApprovalExpired`, and the end of the countdown |
| `kit.approval.spent` | This code can no longer be used. Get a new one to continue. | `AuthFlow`, `StepUpDialog` (`Authentication.InvalidProof` or `Bff.ChallengeExpired` while a code waits) |
| `kit.error.account_not_linked` | No account is linked to this sign-in yet. | `Authentication.AccountNotLinked` |
| `kit.error.reauthentication_rejected` | The provider did not confirm it was you. Try again. | `Authentication.ReauthenticationRejected` |
| `kit.auth.method_recovery` | Recovery code | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.code_recovery` | Recovery code | `AuthFlow`, `StepUpDialog`, `SecurityPanel` |
| `kit.auth.login` | Username or email | `AuthFlow` |
| `kit.auth.login_email` | Email | `AuthFlow` with `loginIdentifier="email"` |
| `kit.auth.login_not_email` | Type the full email address, such as name@example.com. | `AuthFlow` with `loginIdentifier="email"`, a login without `@` |
| `kit.auth.submit_login` | Sign in | `AuthFlow` |
| `kit.auth.signed_in` | You are signed in. | `AuthFlow` |
| `kit.auth.unavailable` | Sign-in is not available right now. Try again later. | `AuthFlow`, for an `unavailable` state; one refused by the host's access policy shows `kit.error.access_denied` or `kit.error.access_unavailable` instead |
| `kit.auth.provider_failed` | The sign-in with your provider did not finish. Try again. | `AuthFlow` |
| `kit.auth.expired` | This sign-in expired. Start again. | `AuthFlow` |
| `kit.auth.title_login` | Sign in | `AuthFlow` |
| `kit.auth.title_second_factor` | Confirm it is you | `AuthFlow` |
| `kit.auth.title_email_link` | Sign in with an email link | `AuthFlow` |
| `kit.auth.title_email_link_complete` | Enter your code | `AuthFlow` |
| `kit.auth.title_reset_request` | Reset your password | `AuthFlow` |
| `kit.auth.title_reset_complete` | Choose a new password | `AuthFlow` |
| `kit.auth.title_oidc_return` | Finishing sign-in | `AuthFlow` |
| `kit.auth.second_factor_legend` | Second step | `AuthFlow` |
| `kit.auth.use_passkey` | Use a passkey | `AuthFlow` |
| `kit.auth.valid_until` | Valid until {time} | `AuthFlow` |
| `kit.auth.remember_any` | Trust this browser | `AuthFlow` (Tasselli 0.34) |
| `kit.auth.remember_any_days` | Trust this browser for {days} days | `AuthFlow` (Tasselli 0.34) |
| `kit.auth.remember_zone` | Remember this device on this network | `AuthFlow` (Tasselli 0.34) |
| `kit.auth.remember_zone_days` | Remember this device on this network for {days} days | `AuthFlow` (Tasselli 0.34) |
| `kit.auth.cancel` | Cancel sign-in | `AuthFlow` |
| `kit.auth.start_over` | Start again | `AuthFlow` |
| `kit.auth.no_second_factor` | None of the second steps this account asks for can be used in this browser. | `AuthFlow` |
| `kit.auth.other_ways` | Other ways to sign in | `AuthFlow` |
| `kit.auth.passkey_login` | Sign in with a passkey | `AuthFlow` |
| `kit.auth.provider_button` | Continue with {provider} | `AuthFlow`, `StepUpDialog` (a provider chosen) |
| `kit.auth.forgot_password` | Forgot your password? | `AuthFlow` |
| `kit.auth.email_link_option` | Email me a sign-in link | `AuthFlow` |
| `kit.auth.email_link_text` | We email a link to the address on your account. | `AuthFlow` |
| `kit.auth.send_link` | Send link | `AuthFlow` |
| `kit.auth.link_sent` | If an account matches, an email is on its way. | `AuthFlow` |
| `kit.auth.have_code` | I have a code | `AuthFlow` |
| `kit.auth.link_code` | Code from the email | `AuthFlow` |
| `kit.auth.complete_link` | Sign in | `AuthFlow` |
| `kit.auth.request_new_link` | Send a new link | `AuthFlow` |
| `kit.auth.back_to_login` | Back to sign in | `AuthFlow` |
| `kit.auth.reset_text` | Enter your username or email and we send instructions. | `AuthFlow` |
| `kit.auth.reset_text_email` | Enter your email and we send instructions. | `AuthFlow` with `loginIdentifier="email"`. A product that words only `kit.auth.reset_text` keeps its words here, also over `kitMessagesIt` |
| `kit.auth.send_reset` | Send instructions | `AuthFlow` |
| `kit.auth.reset_sent` | If an account matches, instructions are on their way. | `AuthFlow` |
| `kit.auth.new_password` | New password | `AuthFlow` |
| `kit.auth.password_rule` | At least {min} characters, at most {max}. | `AuthFlow` |
| `kit.auth.complete_reset` | Set password | `AuthFlow` |
| `kit.auth.reset_done` | Your password was changed. You can sign in now. | `AuthFlow` |
| `kit.auth.request_new_instructions` | Send new instructions | `AuthFlow` |
| `kit.auth.finishing` | Finishing your sign-in | `AuthFlow` |
| `kit.auth.retry` | Try again | `AuthFlow` |
| `kit.passkey.unsupported` | Passkeys are not available in this browser. | `SecurityPanel` |
| `kit.copy.copy` | Copy | `CopyValue` |
| `kit.copy.copy_label` | Copy {name} | `CopyValue` |
| `kit.copy.copied` | Copied | `CopyValue` |
| `kit.copy.failed` | Copy failed. Select the text and copy it by hand. | `CopyValue` |
| `kit.copy.download` | Download .txt | `CopyValue` |
| `kit.copy.download_label` | Download .txt with {name} | `CopyValue` |
| `kit.copy.downloaded` | Download started: {file} | `CopyValue` |
| `kit.security.methods_title` | Sign-in methods | `SecurityPanel` |
| `kit.security.methods_text` | What you use to sign in and to confirm sensitive actions. | `SecurityPanel` |
| `kit.security.summary_password` | Password | `SecurityPanel` |
| `kit.security.summary_totp` | Authenticator app | `SecurityPanel` |
| `kit.security.summary_passkeys` | Passkeys | `SecurityPanel` |
| `kit.security.summary_codes` | Recovery codes | `SecurityPanel` |
| `kit.security.on` | Set up | `SecurityPanel` |
| `kit.security.off` | Not set up | `SecurityPanel` |
| `kit.security.passkey_count` | {count} registered | `SecurityPanel` |
| `kit.security.setup_required` | Your account needs a second sign-in method. Add one below. | `SecurityPanel` |
| `kit.security.factor_elsewhere` | Your second sign-in method is in the app on your device, and a method cannot be added here. Finish setting up your account in the app. | `SecurityPanel` |
| `kit.security.degraded_recovery` | You signed in with a recovery code. Add a method and new recovery codes. | `SecurityPanel` |
| `kit.security.degraded_recovery_no_codes` | You signed in with a recovery code. Add a method. | `SecurityPanel` with `recoveryCodes={false}` |
| `kit.security.network_recognized` | Recognized network: {name} | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.network_outside` | Outside your organization's networks | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_title` | Remembered devices | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_text` | A remembered device skips the second factor when you sign in with your password. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_here` | This device is remembered until {date}. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_here_open` | This device is remembered. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_not_here` | This device is not remembered. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_zone` | It counts on your organization's networks only. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.remembered_any` | It counts on any network. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_device` | Forget this device | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_device_title` | Forget this device? | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_device_text` | You will be asked for a second factor the next time you sign in here. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_device_done` | This device is forgotten. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_all` | Forget all devices | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_all_title` | Forget all devices? | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_all_text` | Every device you remembered will ask for a second factor at its next sign-in. Your sessions stay. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_all_done` | All devices are forgotten. | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.forget_confirm` | Forget | `SecurityPanel` (Tasselli 0.34) |
| `kit.security.sign_in_again` | Sign in again to use your new method when you sign in. | `SecurityPanel` |
| `kit.security.loading` | Loading your methods | `SecurityPanel` |
| `kit.security.load_failed` | Your methods could not be loaded. | `SecurityPanel` |
| `kit.security.retry` | Try again | `SecurityPanel` |
| `kit.security.none` | You have no second sign-in method yet. | `SecurityPanel` |
| `kit.security.factor_meta` | {method}, added {date} | `SecurityPanel` |
| `kit.security.factor_meta_used` | {method}, added {date}, last used {used} | `SecurityPanel` |
| `kit.security.rename` | Rename | `SecurityPanel` |
| `kit.security.rename_label` | Rename {name} | `SecurityPanel` |
| `kit.security.rename_save` | Save | `SecurityPanel` |
| `kit.security.renamed` | The method was renamed. | `SecurityPanel` |
| `kit.security.remove` | Remove | `SecurityPanel` |
| `kit.security.remove_label` | Remove {name} | `SecurityPanel` |
| `kit.security.remove_title` | Remove {name}? | `SecurityPanel` |
| `kit.security.remove_text` | You can no longer sign in or confirm actions with it. | `SecurityPanel` |
| `kit.security.removed` | The method was removed. | `SecurityPanel` |
| `kit.security.add_totp` | Add an authenticator app | `SecurityPanel` |
| `kit.security.add_passkey` | Add a passkey | `SecurityPanel` |
| `kit.security.totp_exists` | An authenticator app is already set up. | `SecurityPanel` |
| `kit.security.method_name` | Name | `SecurityPanel` |
| `kit.security.method_name_hint` | Helps you tell your methods apart. | `SecurityPanel` |
| `kit.security.default_totp_name` | Authenticator app | `SecurityPanel` |
| `kit.security.default_passkey_name` | Passkey | `SecurityPanel` |
| `kit.security.continue` | Continue | `SecurityPanel` |
| `kit.security.cancel` | Cancel | `SecurityPanel` |
| `kit.security.totp_title` | Set up an authenticator app | `SecurityPanel` |
| `kit.security.totp_scan` | Scan the code with your authenticator app, or enter the key by hand. | `SecurityPanel` |
| `kit.security.totp_enter_key` | Enter the key by hand | `SecurityPanel` |
| `kit.security.totp_enter_address` | Or open this address in an app that takes it | `SecurityPanel` |
| `kit.security.qr_alt` | QR code for your authenticator app | `SecurityPanel` |
| `kit.security.secret_name` | the key | `SecurityPanel` |
| `kit.security.address_name` | the address | `SecurityPanel` |
| `kit.security.totp_verify` | Verify and turn on | `SecurityPanel` |
| `kit.security.totp_done` | The authenticator app is set up. | `SecurityPanel` |
| `kit.security.replace_totp` | Replace the authenticator app | `SecurityPanel` with `recoveryReplacement` |
| `kit.security.replace_title` | Replace your authenticator app | `SecurityPanel` with `recoveryReplacement` |
| `kit.security.replace_text` | Set up the app on the device you have now. When you verify its first code the old app stops working, and your other devices are signed out. | `SecurityPanel` with `recoveryReplacement` |
| `kit.security.replace_done` | The new authenticator app is set up, and the old one no longer works. | `SecurityPanel` with `recoveryReplacement` |
| `kit.security.replace_refused` | The app cannot be replaced from this session. Sign out and sign in again with another recovery code, or contact support. | `SecurityPanel` with `recoveryReplacement` |
| `kit.security.replace_kept` | The old app was not replaced, so the new one does not work yet. You can try again now. | `SecurityPanel` with `recoveryReplacement`: that answer was lost, and the list still has the old app |
| `kit.security.replace_unknown` | We could not tell whether the new app is active. Keep it on your device: it may have replaced the old one already. Do not sign out yet: reload the page and look at the date of the app in the list. | `SecurityPanel` with `recoveryReplacement`: that answer was lost, and the list cannot be read |
| `kit.security.passkey_title` | Add a passkey | `SecurityPanel` |
| `kit.security.passkey_text` | Your browser asks you to confirm with your device. | `SecurityPanel` |
| `kit.security.passkey_ready` | You are verified. Press the button to create the passkey now. | `SecurityPanel` |
| `kit.security.passkey_create` | Create the passkey | `SecurityPanel` |
| `kit.security.passkey_done` | The passkey was added. | `SecurityPanel` |
| `kit.security.codes_title` | Recovery codes | `SecurityPanel` |
| `kit.security.codes_text` | Codes you can use once each if you lose your other methods. | `SecurityPanel` |
| `kit.security.codes_need_factor` | Set up an authenticator app or a passkey first. | `SecurityPanel` |
| `kit.security.codes_generate` | Generate recovery codes | `SecurityPanel` |
| `kit.security.codes_confirm_title` | Generate new recovery codes? | `SecurityPanel` |
| `kit.security.codes_confirm_text` | Your current codes stop working. | `SecurityPanel` |
| `kit.security.codes_confirm` | Generate | `SecurityPanel` |
| `kit.security.codes_shown` | Save these codes now. They are shown only once. | `SecurityPanel` |
| `kit.security.codes_name` | the recovery codes | `SecurityPanel` |
| `kit.security.codes_saved` | I saved them | `SecurityPanel` |
| `kit.security.codes_list` | Your recovery codes | `SecurityPanel` |
| `kit.security.codes_file_app` | {app} recovery codes | `SecurityPanel` (recovery codes file, with `appName`) |
| `kit.security.codes_file_account` | Account: {account} | `SecurityPanel` (recovery codes file, with `account`) |
| `kit.security.codes_file_date` | Generated: {date} | `SecurityPanel` (recovery codes file) |
| `kit.security.codes_file_once` | Each code works once. Keep this file somewhere safe. | `SecurityPanel` (recovery codes file) |
| `kit.security.sessions_title` | Sessions | `SecurityPanel` |
| `kit.security.sessions_text` | Where you are signed in. | `SecurityPanel` |
| `kit.security.revoke_others` | Sign out other sessions | `SecurityPanel` |
| `kit.security.revoke_others_title` | Sign out your other sessions? | `SecurityPanel` |
| `kit.security.revoke_others_text` | You stay signed in here. | `SecurityPanel` |
| `kit.security.revoked_others` | Your other sessions were signed out. | `SecurityPanel` |
| `kit.security.revoke_all` | Sign out everywhere | `SecurityPanel` |
| `kit.security.revoke_all_title` | Sign out everywhere? | `SecurityPanel` |
| `kit.security.revoke_all_text` | This session ends too, and you sign in again. | `SecurityPanel` |
| `kit.security.revoke_confirm` | Sign out | `SecurityPanel` |
| `kit.security.sessions_loading` | Loading your sessions | `SecurityPanel` |
| `kit.security.sessions_failed` | Your sessions could not be loaded. | `SecurityPanel` |
| `kit.security.sessions_none` | No session is listed. | `SecurityPanel` |
| `kit.security.sessions_scope` | Sessions in your other apps are not listed. Signing out other sessions ends them too. | `SecurityPanel` |
| `kit.security.session_browser` | Web browser | `SecurityPanel` |
| `kit.security.session_app` | App | `SecurityPanel` |
| `kit.security.session_current` | This device | `SecurityPanel` |
| `kit.security.session_support` | Support access | `SecurityPanel` |
| `kit.security.session_meta` | Signed in {created}, last active {active} | `SecurityPanel` |
| `kit.security.session_revoke_label` | Sign out {name}, signed in {date} | `SecurityPanel` |
| `kit.security.session_revoke_title` | Sign out {name}? | `SecurityPanel` |
| `kit.security.session_revoke_text` | That session ends. Signing in there again needs your sign-in methods; on a trusted device the password may be enough. | `SecurityPanel` |
| `kit.security.session_revoked` | The session was signed out. | `SecurityPanel` |
| `kit.security.session_current_label` | Sign out on this device | `SecurityPanel` |
| `kit.security.session_current_title` | Sign out on this device? | `SecurityPanel` |
| `kit.security.session_current_text` | You sign in again here. | `SecurityPanel` |
| `kit.a11y.presets_title` | Presets | `AccessibilityPanel` |
| `kit.a11y.preset_larger_text` | Larger text | `AccessibilityPanel` |
| `kit.a11y.preset_larger_text_text` | Bigger text with more space between lines. | `AccessibilityPanel` |
| `kit.a11y.preset_reduced_motion` | Reduced motion | `AccessibilityPanel` |
| `kit.a11y.preset_reduced_motion_text` | Fewer animations and transitions. | `AccessibilityPanel` |
| `kit.a11y.preset_focus` | Focus | `AccessibilityPanel` |
| `kit.a11y.preset_focus_text` | A reading line, fewer images and softer colors. | `AccessibilityPanel` |
| `kit.a11y.preset_easier_reading` | Easier reading | `AccessibilityPanel` |
| `kit.a11y.preset_easier_reading_text` | A legible font, more spacing and underlined links. | `AccessibilityPanel` |
| `kit.a11y.text_title` | Text | `AccessibilityPanel` |
| `kit.a11y.highlights_title` | Highlights | `AccessibilityPanel` |
| `kit.a11y.colors_title` | Colors | `AccessibilityPanel` |
| `kit.a11y.motion_title` | Motion and reading | `AccessibilityPanel` |
| `kit.a11y.keyboard_title` | Keyboard | `AccessibilityPanel` |
| `kit.a11y.text_size` | Text size | `AccessibilityPanel` |
| `kit.a11y.line_spacing` | Line spacing | `AccessibilityPanel` |
| `kit.a11y.letter_spacing` | Letter spacing | `AccessibilityPanel` |
| `kit.a11y.word_spacing` | Word spacing | `AccessibilityPanel` |
| `kit.a11y.font_weight` | Font weight | `AccessibilityPanel` |
| `kit.a11y.text_align` | Text alignment | `AccessibilityPanel` |
| `kit.a11y.font` | Font | `AccessibilityPanel` |
| `kit.a11y.cursor` | Cursor size | `AccessibilityPanel` |
| `kit.a11y.theme` | Color scheme | `AccessibilityPanel` |
| `kit.a11y.contrast` | Contrast | `AccessibilityPanel` |
| `kit.a11y.saturation` | Saturation | `AccessibilityPanel` |
| `kit.a11y.animations` | Animations | `AccessibilityPanel` |
| `kit.a11y.reading_guide` | Reading guide | `AccessibilityPanel` |
| `kit.a11y.option_normal` | Normal | `AccessibilityPanel` |
| `kit.a11y.option_system` | System | `AccessibilityPanel` |
| `kit.a11y.option_none` | None | `AccessibilityPanel` |
| `kit.a11y.percent` | {value}% | `AccessibilityPanel` |
| `kit.a11y.spacing_wide` | Wide | `AccessibilityPanel` |
| `kit.a11y.spacing_wider` | Wider | `AccessibilityPanel` |
| `kit.a11y.weight_bold` | Bold | `AccessibilityPanel` |
| `kit.a11y.align_page` | As the page sets | `AccessibilityPanel` |
| `kit.a11y.align_start` | Start | `AccessibilityPanel` |
| `kit.a11y.font_default` | Default | `AccessibilityPanel` |
| `kit.a11y.font_high_legibility` | High legibility | `AccessibilityPanel` |
| `kit.a11y.font_dyslexia` | Dyslexia-oriented | `AccessibilityPanel` |
| `kit.a11y.cursor_large` | Large | `AccessibilityPanel` |
| `kit.a11y.theme_light` | Light | `AccessibilityPanel` |
| `kit.a11y.theme_dark` | Dark | `AccessibilityPanel` |
| `kit.a11y.contrast_standard` | Standard | `AccessibilityPanel` |
| `kit.a11y.contrast_high` | High | `AccessibilityPanel` |
| `kit.a11y.saturation_low` | Low | `AccessibilityPanel` |
| `kit.a11y.saturation_high` | High | `AccessibilityPanel` |
| `kit.a11y.saturation_monochrome` | Monochrome | `AccessibilityPanel` |
| `kit.a11y.motion_reduced` | Reduced | `AccessibilityPanel` |
| `kit.a11y.guide_line` | Line | `AccessibilityPanel` |
| `kit.a11y.guide_mask` | Mask | `AccessibilityPanel` |
| `kit.a11y.system_hint` | System follows your device setting. | `AccessibilityPanel` |
| `kit.a11y.underline_links` | Underline links | `AccessibilityPanel` |
| `kit.a11y.underline_links_text` | Links are always underlined. | `AccessibilityPanel` |
| `kit.a11y.emphasize_focus` | Emphasize focus | `AccessibilityPanel` |
| `kit.a11y.emphasize_focus_text` | A stronger outline on the focused control. | `AccessibilityPanel` |
| `kit.a11y.highlight_headings` | Highlight headings | `AccessibilityPanel` |
| `kit.a11y.highlight_headings_text` | Headings stand out from the text. | `AccessibilityPanel` |
| `kit.a11y.highlight_controls` | Highlight controls | `AccessibilityPanel` |
| `kit.a11y.highlight_controls_text` | Buttons and fields get a visible frame. | `AccessibilityPanel` |
| `kit.a11y.hide_images` | Hide decorative images | `AccessibilityPanel` |
| `kit.a11y.hide_images_text` | Images that carry no meaning are hidden. | `AccessibilityPanel` |
| `kit.a11y.single_key` | Single-key shortcuts | `AccessibilityPanel` |
| `kit.a11y.single_key_text` | Turn off to avoid shortcuts that one key press triggers. | `AccessibilityPanel` |
| `kit.a11y.status_device_saved` | Saved on this device. | `AccessibilityPanel` |
| `kit.a11y.status_device_failed` | This device could not keep your settings. | `AccessibilityPanel` |
| `kit.a11y.status_account_saved` | Saved to your account. | `AccessibilityPanel` |
| `kit.a11y.status_account_pending` | Not saved to your account yet. | `AccessibilityPanel` |
| `kit.a11y.status_unavailable` | Your account is out of reach. Your settings are kept on this device until it is back. | `AccessibilityPanel` |
| `kit.a11y.status_session_only` | Applied for this session only. | `AccessibilityPanel` |
| `kit.a11y.mismatch` | This device and your account have different settings. | `AccessibilityPanel` |
| `kit.a11y.mismatch_choose` | Which settings do you want? | `AccessibilityPanel` |
| `kit.a11y.use_account` | Use my account settings | `AccessibilityPanel` |
| `kit.a11y.use_device` | Keep this device's settings | `AccessibilityPanel` |
| `kit.a11y.session_only` | This session only | `AccessibilityPanel` |
| `kit.a11y.conflict` | Your account settings were changed somewhere else. | `AccessibilityPanel` |
| `kit.a11y.use_conflict` | Use the newer settings | `AccessibilityPanel` |
| `kit.a11y.keep_conflict` | Keep my changes | `AccessibilityPanel` |
| `kit.a11y.save_account` | Save to my account | `AccessibilityPanel` |
| `kit.a11y.retry` | Try again now | `AccessibilityPanel` |
| `kit.a11y.reset` | Reset to defaults | `AccessibilityPanel` |
| `kit.a11y.reset_done` | Settings reset to the defaults. | `AccessibilityPanel` |
| `kit.a11y.preset_applied` | Preset applied. | `AccessibilityPanel` |
| `kit.a11y.preset_removed` | Preset removed. | `AccessibilityPanel` |
| `kit.a11y.preset_kept` | Preset removed. Values another preset needs were kept. | `AccessibilityPanel` |
| `kit.a11y.undo` | Undo | `AccessibilityPanel` |
| `kit.a11y.undone` | Change undone. | `AccessibilityPanel` |
| `kit.a11y.device_title` | This device | `AccessibilityPanel` |
| `kit.a11y.device_text` | Keep a copy here, for pages that cannot read your account, such as the sign-in page. | `AccessibilityPanel` |
| `kit.a11y.copy_device` | Copy to this device | `AccessibilityPanel` |
| `kit.a11y.copied_device` | Copied to this device. | `AccessibilityPanel` |
| `kit.email_confirmation.title` | Confirm your email address | `EmailConfirmation` |
| `kit.email_confirmation.text` | Confirm that this email address is yours to finish setting up your account. | `EmailConfirmation` |
| `kit.email_confirmation.submit` | Confirm email address | `EmailConfirmation` |
| `kit.email_confirmation.confirmed` | Your email address is confirmed. | `EmailConfirmation` |
| `kit.email_confirmation.invalid` | This link does not work any more. It may be incomplete, expired or already used. Ask for a new email. | `EmailConfirmation`: `Authentication.InvalidProof`, `Bff.InvalidInput` |
| `kit.email_confirmation.missing` | This page needs the link from your email. Open the link from the email again, or ask for a new one. | `EmailConfirmation`: no token in the address |
| `kit.email_confirmation.unknown` | We could not tell whether your address was confirmed. Try signing in; if that does not work, ask for a new email. | `EmailConfirmation`: `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` |
| `kit.email_confirmation.no_script` | This page needs JavaScript to confirm your address. Turn it on and open the link from the email again. | `EmailConfirmation`, in `<noscript>` |
| `kit.email_code.title` | Confirm your email address | `EmailConfirmationCode`, unless `title` is given |
| `kit.email_code.intro` | Ask for a code by email to confirm that this address is yours. | `EmailConfirmationCode`: before a request |
| `kit.email_code.request` | Email me a code | `EmailConfirmationCode`: the first request |
| `kit.email_code.label` | Confirmation code | `EmailConfirmationCode`: the code input |
| `kit.email_code.hint_numeric` | Enter the 6-digit code from the email. It can take a few minutes to arrive. | `EmailConfirmationCode`: Numeric |
| `kit.email_code.hint_alphanumeric` | Enter the 6-character code from the email, letters and digits. It can take a few minutes to arrive. | `EmailConfirmationCode`: Alphanumeric |
| `kit.email_code.submit` | Confirm | `EmailConfirmationCode` |
| `kit.email_code.resend` | Send a new code | `EmailConfirmationCode`: Code mode |
| `kit.email_code.resend_wait` | Send a new code ({seconds} s) | `EmailConfirmationCode`: while the resend waits |
| `kit.email_code.resend_wait_long` | Send a new code (in {time}) | `EmailConfirmationCode`: while the resend waits for more than a minute. A product that words only `kit.email_code.resend_wait` keeps its words |
| `kit.email_code.link` | Open the link in the email to confirm your address. It can take a few minutes to arrive. | `EmailConfirmationCode`: Link mode |
| `kit.email_code.resend_link` | Send a new email | `EmailConfirmationCode`: Link mode |
| `kit.email_code.confirmed` | Your email address is confirmed. | `EmailConfirmationCode`; also `Authentication.EmailConfirmationUsed` |
| `kit.email_code.wrong` | That code is not right. Check it and try again. | `EmailConfirmationCode`: `Authentication.EmailConfirmationWrongCode` |
| `kit.email_code.exhausted` | Too many wrong codes. Ask for a new code. | `EmailConfirmationCode`: `Authentication.EmailConfirmationExhausted` |
| `kit.email_code.spent` | This code does not work any more. Ask for a new code. | `EmailConfirmationCode`: `Authentication.EmailConfirmationExpired`, `Authentication.InvalidProof`, `Bff.ChallengeExpired` |
| `kit.email_code.invalid_numeric` | Enter the 6 digits of the code. | `EmailConfirmationCode`: Numeric, a malformed code or `Bff.InvalidInput` |
| `kit.email_code.invalid_alphanumeric` | Enter the 6 letters and digits of the code. | `EmailConfirmationCode`: Alphanumeric, a malformed code or `Bff.InvalidInput` |
| `kit.email_code.too_soon` | Wait a moment before asking for a new code. | `EmailConfirmationCode`: `Bff.ResendTooSoon`, 429 |
| `kit.email_code.too_soon_wait` | You can ask for a new code in {time}. | `EmailConfirmationCode`: a 429 with a wait longer than a minute. A product that words only `kit.email_code.too_soon` keeps its words |
| `kit.email_code.unknown` | We could not tell whether your address was confirmed. Reload the page to see where things stand. | `EmailConfirmationCode`: `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` |
| `kit.link_password.title` | Choose a new password | `LinkPassword`, unless `title` is given |
| `kit.link_password.text` | Choose the password you will sign in with. | `LinkPassword` |
| `kit.link_password.submit` | Save password | `LinkPassword` |
| `kit.link_password.done` | Your password is saved. Sign in with it. | `LinkPassword` |
| `kit.link_password.invalid` | This link does not work any more. It may be incomplete, expired or already used. Ask for new instructions. | `LinkPassword`: `Authentication.InvalidProof`, `Bff.InvalidInput` |
| `kit.link_password.refused` | Your password was not changed, and this link cannot be used again. Ask for new instructions. | `LinkPassword`: `Authentication.PasswordWriteRefused` |
| `kit.link_password.unknown` | We could not tell whether your password was saved. Try signing in with it; if that does not work, ask for new instructions. | `LinkPassword`: `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` |
| `kit.link_password.missing` | This page needs the link from your email. Open the link from the email again, or ask for new instructions. | `LinkPassword`: no token in the address |
| `kit.link_password.no_script` | This page needs JavaScript to set your password. Turn it on and open the link from the email again. | `LinkPassword`, in `<noscript>` |
| `kit.change_password.title` | Change your password | `ChangePassword`, unless `title` is given |
| `kit.change_password.current` | Current password | `ChangePassword` |
| `kit.change_password.submit` | Change password | `ChangePassword` |
| `kit.change_password.required` | Choose a new password before you go on. | `ChangePassword`: the state says `password.changeRequired` |
| `kit.change_password.wrong_current` | The current password is not right. Try again. | `ChangePassword`: 400 `Authentication.InvalidCredentials` |
| `kit.change_password.unknown` | We could not tell whether your password was changed. Try again; if your current password is refused, the new one is in use. | `ChangePassword`: the answer did not arrive whole |
| `kit.change_password.done` | Your password is changed. | `ChangePassword` |
| `kit.change_password.done_others` | Your password is changed. Your other devices were signed out. | `ChangePassword`: other sessions ended |
| `kit.change_password.none` | This account has no password, so there is none to change. | `ChangePassword`: an account without a password |
| `kit.auth.reset_refused` | Your password was not changed, and this link cannot be used again. Ask for new instructions. | `AuthFlow`: `Authentication.PasswordWriteRefused` on `reset-complete` |
