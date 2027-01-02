# @tasselli/sveltekit-ui

Customizable Svelte 5 primitives and ceremony screens for SvelteKit products: `Dialog`, `ConfirmDialog` (with Shift to
skip and a step-up hook), `Button`, `Field`, `DataTable`, `Toast`, `Select`, `Notice`, `SessionEndNotice` and `CopyValue`, and on the BFF ceremonies `StepUpDialog`,
`AuthFlow`, `EmailConfirmation`, `LinkPassword`, `ChangePassword`, `SecurityPanel` and `AccessibilityPanel`, and on the BFF's notification
routes `NotificationBell`, `NotificationInbox` and `NotificationPreferences`, and on its webhook routes `WebhookSubscriptions`. Neutral by default: the theme is a table of `--kit-*` CSS
custom properties, the copy is the reserved `kit` catalog namespace with product overrides, icons and error messages come
from callbacks. No product concept, token, font or icon. Components render on the server and behave in the browser.

Import `@tasselli/sveltekit-ui/theme.css` once, wrap the app in `<UiProvider>` and import each component from its own
subpath. The ceremony screens call the operations of `@tasselli/sveltekit-bff` (`createBff`) through the client of
`@tasselli/sveltekit-presentation/client`, passed as the `client` prop of `UiProvider`.

- Components (each its own subpath): `/Dialog.svelte`, `/ConfirmDialog.svelte`, `/Button.svelte`, `/Icon.svelte`, `/Field.svelte`, `/DataTable.svelte`,
  `/Toast.svelte`, `/Select.svelte`, `/Notice.svelte`, `/SessionEndNotice.svelte`, `/CopyValue.svelte`, `/StepUpDialog.svelte`, `/AuthFlow.svelte`,
  `/SecurityPanel.svelte`, `/AccessibilityPanel.svelte`, `/EmailConfirmation.svelte`, `/EmailConfirmationCode.svelte`,
  `/EmailCodeInput.svelte`, `/LinkPassword.svelte`, `/ChangePassword.svelte`,
  `/NotificationBell.svelte`, `/NotificationInbox.svelte`, `/NotificationPreferences.svelte`, `/WebhookSubscriptions.svelte`, `/WorkflowEditor.svelte`, `/WorkflowActions.svelte`, and `/UiProvider.svelte`, which passes copy, icons, the
  error-message callback, the step-up handler, the BFF client, the QR renderer and the toaster to everything below it.
- `/context`, `/messages` (and `/messages/en.json` and `/messages/it.json`, the English and Italian `kit` catalogs; `/messages/it` exports the Italian one as `kitMessagesIt`), `/toast` (`createToaster`), `/confirm`
  (the shift skip rule and `runAction`), `/focus`, `/ceremony` (the client type and failure text), `/passkeys` (WebAuthn
  codecs), `/stepup` (the step-up operations, and from 0.4.2 the provider verification of Tasselli 0.33), `/preferences` (`AccessibilityEditor`), `/link` (`captureLinkToken`, `takeLinkToken`),
  `/notifications` (`createNotificationFeed`, `signalrLive`, `eventSourceLive`), `/webhooks` (the webhook screen's types and helpers),
  `/workflows` (`workflowApi`, `readWorkflowView` and the types of the workflow screens),
  `/theme.css`.

The code without Svelte, the messages and the theme are in `@tasselli/ui-core`, a dependency; this package exports its names.

Peer dependencies: `svelte` ^5.57.3, and optionally `@tasselli/sveltekit-presentation` (needed only by
`/AccessibilityPanel.svelte`). The ceremony screens call a presentation client structurally and ship no
QR encoder.
