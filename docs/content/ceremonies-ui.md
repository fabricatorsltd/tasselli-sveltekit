# Build the sign-in and security screens

`@fabricatorsltd/tasselli-sveltekit-ui` also holds the screens that talk to the BFF ceremonies of
[`/ceremonies`](ceremonies.md): `StepUpDialog`, `AuthFlow`, `SecurityPanel` and `AccessibilityPanel`. They carry no
product concept, no brand and no copy of their own, as the [primitives](ui.md) do: the theme is the same `--kit-*`
table, the text is the reserved `kit` catalog namespace, and icons and error messages come from the product's
`UiProvider`. They are written against the presentation client of `@fabricatorsltd/tasselli-sveltekit-presentation/client`
and Foundation 0.28.0.

## Give the components a client

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { createClient } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
  import UiProvider from '@fabricatorsltd/tasselli-sveltekit-ui/UiProvider.svelte';
  import StepUpDialog from '@fabricatorsltd/tasselli-sveltekit-ui/StepUpDialog.svelte';

  let { children } = $props();
  const client = createClient(); // browser only: it reads `crypto`; create it where the page runs
</script>

<UiProvider {client}>
  {@render children()}
  <StepUpDialog />
</UiProvider>
```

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
| Authenticator code | `stepUp.methods` has `totp` and the person has an authenticator | `/step-up/totp`, `/step-up/totp/complete` |

A recovery code and a provider are not offered: the Kit's BFF has no step-up route for them (a product adds an `oidcBegin`
entry and its own screen). The BFF holds the proof server-side: the dialog never sees it and only learns that the
verification worked. With no usable method it says so and offers Cancel; a state that cannot be read shows the
failure, never an empty dialog.

Mounted inside a `UiProvider`, the dialog registers as the provider's step-up handler. A `ConfirmDialog` whose action
the BFF refuses with 409 `Bff.StepUpRequired` then opens it, waits, and runs the action again once when the person
verified. An explicit `stepUp` prop of the provider wins over the dialog, and an enclosing provider's handler is the
fallback. Requests take turns: each proof is used once, so two refused actions never share a verification.

```svelte
<StepUpDialog bind:open onVerified={retry} onCancel={leaveAsItWas} />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `open` | `false` | Bindable. Opening reads the state again. |
| `title`, `description` | catalog | Replace `kit.stepup.title` and `kit.stepup.description`. |
| `register` | `true` | Register as the provider's step-up handler. |
| `onVerified()`, `onCancel()` | none | After a verification (before it closes); when it closed without one. |
| `class` | none | On the dialog. |

Methods: `run()` opens the dialog and answers `true` after a verification, `false` after it closed without one;
`show()` and `close()`. The plain-TypeScript parts are `stepUpMethods(state, { passkeys })`, `verifyWithPassword`,
`beginTotp`, `completeTotp` and `verifyWithPasskey` from `/stepup`, for a product that builds its own screen.

Accessibility: the dialog is a `Dialog` (labelled, described by the failure line, focus moves in and back), focus
follows the step (the first control, then the code field), the failure (`alert`) and progress (`status`) regions stay
mounted, Cancel and the close button are unavailable while a verification runs, and an empty field is reported beside it
instead of being sent. A stacked dialog is the platform's: the confirmation behind it is inert and Escape closes only
the top one (proven in Chromium by `fixtures/ui-site`).

## Failures

The text of a failure comes from the product's `errorMessage` first, then from the Kit's words for the codes the
ceremonies produce (`kit.error.*`), then from `kit.error.generic`. The server's message is never shown; a `traceId` is
shown as the copyable reference. A browser's WebAuthn refusal (`DOMException`) has its own messages (`kit.passkey.*`).

## Catalog keys

| Key | English default | Read by |
| --- | --- | --- |
| `kit.error.invalid_credentials` | The sign-in details are not right. Check them and try again. | `Authentication.InvalidCredentials` |
| `kit.error.invalid_proof` | That code was not accepted. It may be wrong, expired or already used. | `Authentication.InvalidProof` |
| `kit.error.too_many_attempts` | Too many attempts. Wait a moment and try again. | `Authentication.AttemptsExceeded` |
| `kit.error.account_blocked` | This account cannot be used right now. Contact support. | `Authentication.AccountBlocked` |
| `kit.error.factor_exists` | This method is already set up. | `Authentication.FactorAlreadyExists` |
| `kit.error.flow_expired` | This step expired. Start again. | `Bff.FlowExpired`, `Bff.ChallengeExpired`, `Bff.LoginExpired` |
| `kit.error.network` | The server could not be reached. Check the connection and try again. | `Bff.NetworkFailure` |
| `kit.error.outcome_unknown` | The result is not known. Reload the page to see where things stand. | `Bff.OutcomeUnknown`, `Bff.ResponseInterrupted` |
| `kit.error.one_time_delivered` | This was already shown once and cannot be shown again. Start again. | `Bff.OneTimeResponseAlreadyDelivered` |
| `kit.error.required` | Fill in this field. | an empty required field |
| `kit.passkey.cancelled` | The passkey request was cancelled or timed out. | `NotAllowedError`, `AbortError` |
| `kit.passkey.already_registered` | This passkey is already registered. | `InvalidStateError` |
| `kit.passkey.not_supported` | This device does not support that kind of passkey. | `NotSupportedError` |
| `kit.passkey.wrong_origin` | The browser refused the passkey for this site. | `SecurityError` |
| `kit.passkey.failed` | The passkey could not be used. Try again. | any other passkey failure |
| `kit.auth.password` | Password | password fields |
| `kit.auth.method_password` | Password | method names |
| `kit.auth.method_passkey` | Passkey | method names |
| `kit.auth.method_totp` | Authenticator app | method names |
| `kit.auth.code_totp` | Authenticator code | authenticator code field |
| `kit.auth.verify` | Verify | `StepUpDialog` |
| `kit.stepup.title` | Verify your identity | `StepUpDialog` |
| `kit.stepup.description` | This action needs a recent verification. | `StepUpDialog` |
| `kit.stepup.method_legend` | Verification method | `StepUpDialog` choice |
| `kit.stepup.loading` | Checking how you can verify | `StepUpDialog` (announced) |
| `kit.stepup.no_methods` | No verification method is available for this account. | `StepUpDialog` |
| `kit.stepup.totp_hint` | Enter the code from your authenticator app. | `StepUpDialog` |
| `kit.stepup.passkey_hint` | Use your passkey when the browser asks. | `StepUpDialog` |
| `kit.stepup.different_method` | Use another method | `StepUpDialog` |
