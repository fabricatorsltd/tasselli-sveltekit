# Build screens with the UI primitives

`@tasselli/sveltekit-ui` holds the Svelte 5 primitives every product screen needs: `Dialog`,
`ConfirmDialog`, `Button`, `Icon`, `Field`, `DataTable`, `Toast`, `Select`, `Notice`, `SessionEndNotice` and `CopyValue`. They carry no product concept, no brand and no
copy of their own: the theme is a table of CSS custom properties with neutral defaults, the text is the reserved `kit`
catalog namespace with product overrides, and icons and error messages come from callbacks the product passes. The
ceremony screens (step-up, sign-in, security and accessibility panels) have [their own guide](ceremonies-ui.md);
`ConfirmDialog` has the hook the step-up dialog plugs into.

```sh
npm install --save-exact @tasselli/sveltekit-ui@0.11.0
```

Peer dependencies: `svelte` ^5.57.3, and optionally `@tasselli/sveltekit-presentation` (only the accessibility
panel and `/preferences` import it). Every subpath is Workers-safe; the components render on the server (no `window` or
`document` at module scope) and take their browser behavior from `onMount`, effects and event handlers. Components ship
as Svelte source in `dist`, so a product's Vite compiles them.

## Set up once

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import Toast from '@tasselli/sveltekit-ui/Toast.svelte';
  import { createToaster } from '@tasselli/sveltekit-ui/toast';
  import { afterNavigate } from '$app/navigation';
  import { m } from '#lib/paraglide/messages.js';
  import { productIcons } from '#lib/icons.ts';
  import { messageForError } from '#lib/errors.ts';
  import { stepUp } from '#lib/step-up.ts';

  let { children } = $props();
  const toaster = createToaster(); // one per application instance, never at module scope
  afterNavigate(() => toaster.clearOnNavigation());
</script>

<UiProvider
  {toaster}
  messages={(key, params) => m[key]?.(params)}
  icon={productIcons}
  errorMessage={messageForError}
  {stepUp}
>
  {@render children()}
  <Toast />
</UiProvider>
```

| `UiProvider` prop | Purpose |
| --- | --- |
| `messages` | Copy for the `kit` namespace: a table of overrides by key, or a function `(key, params) => string \| undefined` (a Paraglide lookup). A key it does not answer reads the English default. |
| `icon` | `(name) => Component \| undefined`. The component is rendered inside a `1em` wrapper that is `aria-hidden`, so it stays decorative whatever it renders. **Changed:** a `class` given to an icon (the Kit's own sizing and position classes) goes on that wrapper, and your component receives `class="kit-icon__glyph"`. Size the glyph to `1em` and size the icon with `font-size` (or by styling the wrapper), not with a class read inside your component. `undefined` keeps the neutral built-in drawing. Names: `close`, `chevron-down`, `info`, `success`, `warning`, `error`, `bell`. |
| `errorMessage` | `(error) => string \| undefined`: the text for a failure. `undefined` falls back to the Kit's words for the codes it knows (the `kit.error.*` table of [the ceremony screens](ceremonies-ui.md#catalog-keys): the access refusals, `Bff.SessionExpired`, `Bff.SignInRequired` and the others), then to `kit.confirm.step_up_required` for a step-up refusal, then to the generic `kit.error.generic` message. A raw `error.message` is never shown. |
| `stepUp` | `(request) => boolean \| void \| Promise<...>`: runs the product's step-up ceremony; see [ConfirmDialog](#confirmdialog). Without one, a mounted [`StepUpDialog`](ceremonies-ui.md#stepupdialog) registers itself. |
| `toaster` | The toaster `<Toast>` shows. |
| `client`, `apiBase` | The BFF client of the [ceremony screens](ceremonies-ui.md#give-the-components-a-client) (a `CeremonyClient`: the presentation client satisfies it), and where the BFF mounts its API (default `/api`), for the reads. |
| `qr` | `(uri) => string \| Promise<string>`: draws the QR code of an authenticator enrollment, and of an [approval in the app](ceremonies-ui.md#approval-in-the-app), as a `data:image/...` URL; see [SecurityPanel](ceremonies-ui.md#securitypanel). |
| `formatInstant` | `(instant) => string`: formats the instants the components show (the session list of `SecurityPanel`), for example `formatInstant` of `@tasselli/sveltekit-presentation/time` for the request's locale and zone. Without one: the browser's `Intl` in the document language. |
| `errorCode` | `shown` (default) or `closed`: whether a failure shows its error code at once, or in a closed row named `kit.notice.details` that the person opens. It covers `Notice` and every ceremony screen. |

A provider inside another one overrides only what it sets. Without any provider the components use the English
defaults, no custom icons and no toaster. `getUiContext()` (from `/context`) is for component initialization only, as
any Svelte context.

Import the stylesheet once if you want the defaults to load before your own CSS (each component imports it anyway,
and its rules have zero specificity, so yours win in any order):

```ts
import '@tasselli/sveltekit-ui/theme.css';
```

## Copy: the `kit` catalog

The package ships its English strings as `@tasselli/sveltekit-ui/messages/en.json`, flat inlang keys under
the reserved `kit` namespace. Copy the file into the product's message directory (or merge it), translate it, and the
catalog check of `@tasselli/sveltekit-tools` validates it like any other (`namespace: 'kit'` next to the
product's own). `kitMessages` and `kitMessageKeys` (from `/messages`) expose the same table in code.

An Italian translation of every key ships as `@tasselli/sveltekit-ui/messages/it.json`, and as `kitMessagesIt` from
`/messages/it` (a subpath of its own, so a product without Italian never bundles it). Pass it as the source for an
Italian page, or copy the file into the product's catalog as its `it` locale:

```svelte
<UiProvider messages={locale === 'it' ? kitMessagesIt : undefined}>
```

| Key | English default | Read by |
| --- | --- | --- |
| `kit.dialog.close` | Close | `Dialog` close button |
| `kit.confirm.confirm` | Confirm | `ConfirmDialog` |
| `kit.confirm.cancel` | Cancel | `ConfirmDialog` |
| `kit.confirm.working` | Working | `ConfirmDialog` (announced while the action runs) |
| `kit.confirm.shift_skip` | Hold Shift to skip this confirmation. | `ConfirmDialog` hint with `shiftSkip` |
| `kit.confirm.typed_label` | Type {phrase} to confirm | `ConfirmDialog` typed confirmation |
| `kit.confirm.step_up_required` | Verify your identity to continue. | default text of a step-up refusal |
| `kit.confirm.action_checking` | Preparing the confirmation | `ConfirmDialog` with `confirmable` (announced while the first run waits) |
| `kit.confirm.action_target` | Affects: {name} | `ConfirmDialog` with `confirmable`: the resource the host names |
| `kit.confirm.action_target_more` | Affects: {name} and {count} more | the same, for a batch (`count` is the number of other targets) |
| `kit.confirm.action_target_count` | Affects {count} items | the same, for a batch whose first target has no display name |
| `kit.confirm.action_notice_expired` | The earlier confirmation is no longer valid. Confirm again. | a fresh challenge with the reason `expired` |
| `kit.confirm.action_notice_changed` | This changed while you were confirming. Check it and confirm again. | a fresh challenge with the reason `changed` |
| `kit.confirm.action_notice_stale` | Your sign-in is too old for this action. Confirm again and verify your identity. | a fresh challenge with the reason `stale` |
| `kit.error.generic` | Something went wrong. Try again. | default text of any other failure |
| `kit.table.empty` | Nothing to show. | `DataTable` |
| `kit.table.loading` | Loading | `DataTable` |
| `kit.toast.dismiss` | Dismiss | `Toast` |
| `kit.toast.region` | Messages | `Toast`, the name of its landmark |
| `kit.select.placeholder` | Select an option | `Select` with `placeholder` |
| `kit.notice.info`, `.success`, `.warning`, `.error` | Information, Success, Warning, Error | `Notice` (the kind, for assistive technology) |
| `kit.notice.code_label` | Error code | `Notice` error code |
| `kit.notice.details` | Technical details | The closed row of an error code, with `errorCode="closed"` |
| `kit.notice.copy` | Copy | `Notice` error code |
| `kit.notice.copy_label` | Copy error code {code} | `Notice` copy button name |
| `kit.notice.copied` | Copied | `Notice` |
| `kit.notice.copy_failed` | Copy failed. Select the code and copy it by hand. | `Notice` |
| `kit.session_end.region` | End of the session | `SessionEndNotice` |
| `kit.session_end.warning` | Your session ends in {time}. Using the page does not extend it: sign in again to go on. | `SessionEndNotice` |
| `kit.session_end.ended` | Your session has ended. What is on this page stays as it is. Sign in again before you send it. | `SessionEndNotice` |
| `kit.session_end.signed_out` | You are no longer signed in. What is on this page stays as it is. Sign in again before you send it. | `SessionEndNotice` |
| `kit.session_end.other_person` | Another person has signed in in this browser. This page still belongs to the previous account. | `SessionEndNotice` |
| `kit.session_end.back` | You are signed in. The form was not sent: send it again. | `SessionEndNotice` |
| `kit.session_end.less_than_minute` | less than a minute | `SessionEndNotice` |
| `kit.session_end.minute_one` | {count} minute | `SessionEndNotice`, and a long wait in `kit.error.too_many_attempts_wait` and `EmailConfirmationCode` |
| `kit.session_end.minute_other` | {count} minutes | `SessionEndNotice`, and a long wait in `kit.error.too_many_attempts_wait` and `EmailConfirmationCode` |
| `kit.session_end.hour_one` | {count} hour | `SessionEndNotice`, and a long wait in `kit.error.too_many_attempts_wait` and `EmailConfirmationCode` |
| `kit.session_end.hour_other` | {count} hours | `SessionEndNotice`, and a long wait in `kit.error.too_many_attempts_wait` and `EmailConfirmationCode` |
| `kit.session_end.hours_minutes` | {hours} and {minutes} | `SessionEndNotice`, and a long wait in `kit.error.too_many_attempts_wait` and `EmailConfirmationCode` |
| `kit.session_end.sign_in` | Sign in again | `SessionEndNotice` |
| `kit.session_end.sign_in_tab` | Sign in again in a new tab | `SessionEndNotice` |
| `kit.session_end.sign_in_here` | Sign in here | `SessionEndNotice` |
| `kit.session_end.sign_in_here_hint` | Signing in here leaves this page: what you have not saved is lost. | `SessionEndNotice` |
| `kit.session_end.close` | Close this notice | `SessionEndNotice` |

Every component also takes its visible text as props (`label`, `confirmLabel`, `hint`, `placeholder`, ...), so a
screen can say something specific without a catalog key.

## Theme

Every color, radius, spacing, type and motion value is a custom property named `--kit-*`, defined with the neutral
default below on `:root` at zero specificity (`:where(:root)`). A product sets the ones it wants on `:root`, on a
wrapper or on one component; its rule wins whatever the stylesheet order.

```css
:root {
  --kit-color-accent: #0a5c36;
  --kit-radius: 0.25rem;
}
```

A light accent works as the fill of a button and not as the color of a text. Give the links a darker color of their own, and
one for the dark scheme:

```css
:root {
  --kit-color-accent: #facc15;
  --kit-color-accent-contrast: #1a1a1a;
  --kit-color-link: #854d0e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --kit-color-link: #fde047;
  }
}
```

The defaults follow the system color scheme and the accessibility attributes of [the preferences](accessibility.md):
dark values apply under `prefers-color-scheme: dark` unless `data-theme` or `data-color-scheme` says `light`, and
always under `dark`. A product that sets its own colors per scheme and contrast through `AccessibilityTheme.colors()`
can name these properties there (they match `--[A-Za-z0-9_-]{1,64}`). The Kit reads `--font-sans` (through
`--kit-font-family`) and sizes in `rem`, so the accessibility font and text scale apply; it never defines `--font-sans`
or `--text-scale`, which the preferences own.

Default contrast is tested: body and muted text reach 4.5:1 on every surface, status text on its tint and button text
on its fill reach 4.5:1, and control borders and the focus ring reach 3:1, in light and dark.

| Property | Light | Dark | Used for |
| --- | --- | --- | --- |
| `--kit-color-text` | `#1a1a1a` | `#f4f4f5` | Body text |
| `--kit-color-text-muted` | `#595959` | `#b4b4bb` | Secondary text: descriptions, hints, table headers |
| `--kit-color-surface` | `#ffffff` | `#18181b` | Dialog, field, select, table and toast background |
| `--kit-color-surface-subtle` | `#f4f4f5` | `#27272a` | Hover and secondary backgrounds |
| `--kit-color-border` | `#d4d4d8` | `#3f3f46` | Decorative separators: table rows, dialog footer |
| `--kit-color-border-control` | `#71717a` | `#8b8b94` | Borders of controls (needs 3:1 against the surface) |
| `--kit-color-accent` | `#1d4ed8` | `#93c5fd` | Primary button, and the links while `--kit-color-link` is not set |
| `--kit-color-accent-contrast` | `#ffffff` | `#0b1220` | Text on the primary button |
| `--kit-color-link` | `initial` | same | Links and the unread mark, as text on the surface; unset, they take the accent. Set it, per scheme, when your accent does not reach 4.5:1 as text (see below) |
| `--kit-color-danger` | `#b91c1c` | `#fca5a5` | Destructive button |
| `--kit-color-danger-contrast` | `#ffffff` | `#2a0a0a` | Text on the destructive button |
| `--kit-color-focus` | `#1d4ed8` | `#93c5fd` | Focus ring |
| `--kit-color-option-active` | `#e0e7ff` | `#1e3a8a` | The highlighted option of the command palette |
| `--kit-color-backdrop` | `rgb(0 0 0 / 0.5)` | `rgb(0 0 0 / 0.7)` | Behind a modal dialog |
| `--kit-color-info` | `#1e40af` | `#bfdbfe` | Info notice text and border |
| `--kit-color-info-surface` | `#eff6ff` | `#172554` | Info notice background |
| `--kit-color-success` | `#166534` | `#bbf7d0` | Success notice text and border |
| `--kit-color-success-surface` | `#f0fdf4` | `#14301f` | Success notice background |
| `--kit-color-warning` | `#92400e` | `#fde68a` | Warning notice text and border |
| `--kit-color-warning-surface` | `#fffbeb` | `#33270a` | Warning notice background |
| `--kit-color-error` | `#991b1b` | `#fecaca` | Error notice and field error text, invalid borders |
| `--kit-color-error-surface` | `#fef2f2` | `#3b1212` | Error notice background |
| `--kit-color-scheme` | `light` | `dark` | The scheme of what the browser draws inside a date field: its icon and its calendar. Set it to `dark` where you give the Kit dark surfaces by other means |
| `--kit-font-family` | `var(--font-sans, system-ui, sans-serif)` | same | Every component; reads the accessibility `--font-sans` |
| `--kit-font-mono` | `ui-monospace, monospace` | same | Error codes |
| `--kit-font-size` | `1rem` | same | Body size |
| `--kit-font-size-small` | `0.875rem` | same | Hints, errors, table headers, small buttons |
| `--kit-font-size-title` | `1.25rem` | same | Dialog title |
| `--kit-line-height` | `1.5` | same | Body line height |
| `--kit-font-weight-strong` | `600` | same | Titles, labels, table headers |
| `--kit-space-1` | `0.25rem` | same | Smallest gap |
| `--kit-space-2` | `0.5rem` | same | Small gap |
| `--kit-space-3` | `0.75rem` | same | Medium gap |
| `--kit-space-4` | `1rem` | same | Large gap |
| `--kit-space-5` | `1.5rem` | same | Dialog padding |
| `--kit-radius` | `0.5rem` | same | Dialogs, controls, notices |
| `--kit-radius-small` | `0.25rem` | same | Hint bubble |
| `--kit-dialog-radius` | `initial` | same | Corners of a dialog; unset, they take `--kit-radius` |
| `--kit-notice-border-color` | `initial` | same | Border of a notice, of every kind; unset, it takes the color of the text |
| `--kit-border-width` | `1px` | same | Control and notice borders (2px under more contrast) |
| `--kit-focus-width` | `2px` | same | Focus ring width (3px under more contrast) |
| `--kit-focus-offset` | `2px` | same | Focus ring offset |
| `--kit-control-height` | `2.5rem` | same | Minimum height of buttons, fields and selects |
| `--kit-control-height-small` | `2rem` | same | Minimum height of small buttons and selects, and width of the close buttons. For touch, give it `2.75rem` (44px) in a `(pointer: coarse)` rule |
| `--kit-shadow-raised` | `0 0.5rem 1.5rem rgb(0 0 0 / 0.2)` | `0 0.5rem 1.5rem rgb(0 0 0 / 0.6)` | Dialog, toast and hint shadow |
| `--kit-duration` | `150ms` | same | Every transition and animation (about 0 under reduced motion) |
| `--kit-easing` | `ease-out` | same | Timing function |
| `--kit-dialog-width` | `32rem` | same | Dialog width, capped to the viewport |
| `--kit-toast-width` | `24rem` | same | Toast width, capped to the viewport |
| `--kit-palette-width` | `40rem` | same | Command palette width, capped to the viewport |
| `--kit-palette-max-height` | `24rem` | same | Height of the palette's list before it scrolls |
| `--kit-z-toast` | `1000` | same | Stacking order of the toast region |

More contrast (`prefers-contrast: more` or `data-contrast="high"`): muted text takes the text color, decorative
borders take the control border color, borders are 2px and the focus ring 3px. Reduced motion (`prefers-reduced-motion:
reduce`, or `data-motion="reduced"` or `"none"`): `--kit-duration` becomes about zero, so no animation or transition
plays. Like `data-contrast="standard"`, `data-motion="standard"` keeps the standard motion whatever the system setting
says; without the attribute the system setting applies. Forced colors (`forced-colors: active`): components use system colors (`CanvasText`, `ButtonText`, `FieldText`,
`GrayText`) and keep their borders, so nothing depends on a background color.

## Dialog

A modal dialog on the native `<dialog>` element: the browser makes the rest of the page inert and routes Escape; the
component adds the wiring around it.

```svelte
<script lang="ts">
  import Dialog from '@tasselli/sveltekit-ui/Dialog.svelte';
  let open = $state(false);
</script>

<button type="button" onclick={() => (open = true)}>Rename</button>
<Dialog bind:open title="Rename project" description="The name shows in every list.">
  <input aria-label="Name" />
  {#snippet footer()}
    <button type="button" onclick={() => (open = false)}>Done</button>
  {/snippet}
</Dialog>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `open` | `false` | Bindable. Set it to open or close; Escape, the backdrop and the buttons set it to `false` at once. |
| `title` | required | The heading; it labels the dialog (`aria-labelledby`). |
| `description` | none | Text under the title; it describes the dialog (`aria-describedby`). |
| `describedby` | none | More ids that describe the dialog, after the description (a message in the body that must be read on open). |
| `role` | `dialog` | `alertdialog` for an interruption that needs an answer. |
| `dismissible` | `true` | Escape and a click on the backdrop close it. `false` for a blocking dialog: Escape is cancelled (a second press too) and the close button is hidden, so give it its own buttons. |
| `closeButton` | the value of `dismissible` | The close button in the header. |
| `initialFocus` | first control of the body, then of the footer, then the dialog | A selector, an element or a function answering the element that takes focus. Focus the least destructive control first. |
| `returnFocus` | none | Where focus goes when the element focused before opening is gone (a row that was deleted). |
| `oncancel(event)` | none | Runs with the native `cancel` event (Escape) before the dialog handles it; `preventDefault()` keeps the dialog open. Chromium may close on Escape anyway when the page had no user activation, so also handle the key on `keydown`, as [the palette](search-ui.md) does. |
| `onclose(reason)` | none | After closing: `escape`, `backdrop`, `close-button`, `method` (the prop or `close()`), or `native`. |
| `class` | none | On the `<dialog>` root. |

Snippets: `children` (body), `footer` (actions row, right aligned), `header` (extra content after the title). Methods:
`show()` and `close()`.

Behavior: focus moves into the dialog when it opens, Tab and Shift+Tab wrap inside it (the browser's inert page is the
first line, the wrap the second), and focus returns to the element that had it. A click that starts inside the dialog
and ends on the backdrop (a text selection) does not close it. Key repeat is off for Enter and Space on buttons inside a
`Dialog`: a held key presses once; text entry keeps its repeat. The second click of a double click that lands on the
backdrop does not close the dialog (a double click on the trigger opens it and keeps it open), and a dialog closed and
opened again at once stays open. The page behind does not
scroll while a dialog is open.
When the content is longer than the dialog, its body scrolls. A person reads it with the arrow keys once something in it has
the focus, such as a link or a button. While the body overflows and holds nothing of the kind (text alone, or only fields,
which use the arrow keys themselves), the body itself is a Tab stop: a `group` named by the title, with a focus ring. It
follows the content and the size, and changes neither the first focus nor the wrap of Tab.
Without `showModal` (an old browser) the dialog opens non-modally and stays labelled and closable.

## ConfirmDialog

Wraps the trigger and the action it confirms. A plain press opens a dialog with Cancel and Confirm; Confirm runs
`action`, closes the dialog on success and calls `onDone(value)`.

```svelte
<ConfirmDialog
  title="Delete invoice 1042?"
  description="This cannot be undone."
  label="Delete"
  confirmLabel="Delete invoice"
  tone="danger"
  action={() => client.post('/api/invoices/1042/delete', csrf)}
  onDone={() => toaster.show('Invoice deleted')}
/>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `title`, `description` | title required | As in `Dialog` (the dialog is an `alertdialog`). |
| `action` | required | `(call?: ActionCall) => unknown \| Promise<unknown>`. A rejection keeps the dialog open (or opens it) and shows the error. It gets no argument, except in a confirmable dialog. |
| `label` | none | Text of the default trigger button. Without `label` and `trigger` no trigger is rendered: open it with `open` or `show()`. |
| `trigger` | default button | A snippet that receives the props to spread onto your own element: `{#snippet trigger(props)}<MyButton {...props}>Delete</MyButton>{/snippet}`. The element must forward the handlers (`onclick`, `onkeydown`, `onkeyup`, `onpointerdown`, `onblur`) and `aria-*`: spread all of them. |
| `confirmLabel`, `cancelLabel` | catalog | Button texts. |
| `tone` | `neutral` | `danger` styles Confirm as destructive and focuses Cancel first; `neutral` focuses Confirm. |
| `triggerTone` | `neutral` | The look of the default trigger button (`label`): `neutral`, `primary` or `danger`. `tone` does not reach it, so a row of destructive actions stays calm unless you ask. |
| `shiftSkip` | off | See below. |
| `typed` | none | `{ phrase, label?, caseSensitive? }`: the person must type the phrase before Confirm works (Enter in the input confirms). Excludes `shiftSkip`. |
| `requiresStepUp` | `false` | The action needs a step-up: Shift never skips the dialog. |
| `stepUp` | the provider's | The step-up handler for this action. |
| `isStepUp` | `isStepUpRequired` | Which failures are step-up refusals. |
| `confirmable` | `false` | Tasselli 0.34 action confirmation: opening the dialog runs `action` and shows the host's challenge; see [Confirm through the host](#confirm-through-the-host). |
| `resume`, `resumeKey` | none | With `confirmable`: the BFF operation that sends the held write again (`<operation>/resume`), and what tells the dialogs of one operation on a page apart (a row id). |
| `item` | none | What the action is about, as an id of yours (with the revision, when there is one). It is not shown. When it changes under an open dialog or a step-up, nothing runs and the dialog asks again. |
| `verify` | `/action-confirmations/verify` | With `confirmable`: the BFF operation that verifies a challenge. |
| `client` | the provider's | With `confirmable`: the BFF client that reads the capability, verifies and resumes, as the ceremony components take it. With no client at all the dialog shows a failure, calls `onError` with a `TypeError` and runs nothing, as `StepUpDialog` does: it does not fall back to the classic flow, which would hide that the host's challenge is never used. |
| `onDone(value)`, `onError(error)` | none | `onError` takes a failure that is not a step-up refusal; without it the dialog shows the message. |
| `hint` | catalog `kit.confirm.shift_skip` | The hint under the trigger with `shiftSkip`. |
| `open` | `false` | Bindable, to open it from elsewhere (a menu item). |
| `returnFocus`, `disabled`, `class`, `dialogClass` | none | `class` is on the wrapper of the trigger; `dialogClass` on the dialog. |

While the action runs, Confirm and Cancel ignore presses, the dialog cannot be dismissed, a polite status says
`kit.confirm.working`, and the action cannot start twice. A held Enter or Space counts once: a repeated key on the
trigger or on a dialog button is ignored, and Confirm ignores the keyboard click of a key still held from the trigger,
so holding Enter opens the dialog once and neither confirms nor reopens it. Confirm also ignores the second click of a
double click, so a double click on the trigger never confirms. The error line is part of the dialog's
description, so the message of a failed skip is read when the dialog opens.

`action` reads the page when it runs. In a list, give each row its own dialog with a keyed `{#each}`, so a dialog never
moves to another row. When what the dialog asks about changed since it opened, at Confirm or once the person verified their
identity, the action does not run: the dialog says that it changed (`kit.confirm.action_notice_changed`), empties the typed
phrase and waits for a new Confirm. With `item={invoice.id}` only another `item` counts, and data read again may change the
words. Without it a change of `title`, `description`, `typed.phrase` or `resumeKey` counts, so a question that does not name the
item, such as "Delete?", needs `item`. A dialog closed during the verification runs nothing, and neither does one that left the
page: keep it mounted until the verification ends, also inside a menu that closes.

A name inside `title`, `description` or `typed` may be written by someone else. The dialog removes the bidirectional
embeddings and overrides (U+202A to U+202E) from the title, the description and the label, and shows a phrase that is
not plain printable ASCII isolated, without its controls. It cannot tell where a name starts inside your sentence: to keep a
right-to-left name from moving the punctuation around it, put U+2068 before the name and U+2069 after it, and remove
those characters from the name itself first.

### Shift to skip

`shiftSkip` is off by default. With it on:

| Press | Result |
| --- | --- |
| Click, Enter or Space on the trigger | The dialog opens and focus moves into it. |
| Shift+click | The action runs at once, no dialog. The second click of a Shift double click is ignored. A click a script dispatches (`isTrusted` false) never skips: it opens the dialog. |
| Shift+Enter or Shift+Space on the focused trigger | The same. The component decides on `keydown`, cancels the browser's own activation (and the `keyup` of Space) and ignores a keyboard click that still follows, so the action runs once. A held, repeating key runs it once. The guard ends on the key's `keyup` or when the trigger loses focus, so a key released elsewhere does not block the next press. A key event a script dispatches (`isTrusted` false) never skips: it opens the dialog. Chromium is proven in a real browser; Firefox and WebKit are not run yet. |
| Touch | Always the dialog, with or without Shift. |
| Any press on an action with `requiresStepUp` | The dialog; Shift is ignored and the hint is not shown. |
| Any press on a `typed` confirmation | The dialog. |

With `shiftSkip` on, the trigger is described (`aria-describedby`) by a hint from `kit.confirm.shift_skip`, shown on
keyboard focus (`:focus-visible`) and on hover by a pointer that can hover, and dismissed with Escape. A tap does not
show it: a touch-only device has no Shift to hold. The hint wraps within 16rem (less on a narrow viewport). The `typed` and `shiftSkip` props exclude each other in the types:

```svelte
<ConfirmDialog title="Delete Acme?" action={remove} typed={{ phrase: 'Acme' }} shiftSkip />
<!--                                                                             ~~~~~~~~~ type error -->
```

(a JavaScript caller that passes both gets the dialog). `activation()` and `isSkipKey()` from `/confirm` hold the
rule, so a product that builds its own trigger can reuse it.

### Confirm through the host

With Tasselli 0.34's action confirmation (Kit 0.5) the host, not the page, says what is being confirmed: it answers a
write without a ticket with a challenge and no effect (`RequireTasselliActionConfirmation`), and the BFF holds that
challenge. `confirmable` makes the dialog work from it:

```svelte
<ConfirmDialog
  confirmable
  resume="/projects/delete/resume"
  title="Delete this project?"
  label="Delete"
  tone="danger"
  action={(call) => client.operation('/projects/delete', { id }, { method: 'DELETE', ...call })}
  onDone={refresh}
/>
```

`action` passes its `call` on to the operation: `{ confirmable: true }` asks the BFF for the first send of a confirmable
write, which the BFF refuses with 409 `Bff.ActionConfirmationUnavailable`, before any upstream call, unless the host
says it can challenge. The table entry is a `confirm` entry; see [the ceremonies](ceremonies.md#confirm-a-product-write).

| Step | What happens |
| --- | --- |
| The dialog opens | The state is read through `client` (else the provider's; with neither the dialog fails, see the `client` prop). If `identity.features.actionConfirmation` is not true (an older host, or one without the guard), the dialog is the classic one: a confirmation, then `action()` with no argument, and `typed` applies. Otherwise `action({ confirmable: true })` runs at once. There is no generic "Are you sure?" step: a write without a ticket has no effect, and a script that sends it gets the challenge and nothing is deleted. |
| The challenge arrives | The dialog shows only the host's data: the resource's display name (`kit.confirm.action_target`, or `_more` for a batch), the phrase field (`Type {phrase} to confirm`, replacing any `typed` prop, and `phraseMatches` keeps Confirm inert until it matches the phrase as shown, without the characters nobody sees and with every space as a plain one; a host before 0.40.0 leaves out the bidi embeddings, overrides and isolates only, one before 0.37.0 none, so a phrase with others is refused there) and the reason after a fresh challenge. A challenge with no phrase needs one press of Confirm. Focus goes to the phrase field, else to Confirm; with `tone="danger"` it goes to the text of the challenge instead, else to Cancel, so an Enter pressed as it arrives confirms nothing. |
| Confirm | `verify` runs with `{ originalRequestId, phrase }`. When the host's assurance is not met the BFF answers `Bff.StepUpRequired` and the step-up handler runs, limited to the `methods` the challenge names (`primary` for a password or a provider, `totp`, `passkey`). |
| After the verification | `action({ confirmable: true })` runs again. The page repeats the same operation, so the client reuses the request id and the BFF sends the held ticket once. The dialog closes and calls `onDone(value)`. |
| A fresh challenge | The write changed, the authentication is too old or the ticket lapsed: the dialog shows the new challenge with `kit.confirm.action_notice_changed`, `_stale` or `_expired`. The third in a row on a resume answers 409 `Bff.ConfirmationLoop`, and the dialog stops with `kit.error.confirmation_loop`. |
| The host already did it | `Bff.ActionAlreadyCompleted` is a success: the dialog closes and calls `onDone()` with no value, so the page refreshes its data. |
| A mistyped phrase | `kit.error.phrase_mismatch_left` with the attempts left; the field keeps what was typed. |
| A challenge that ended | `Authentication.ActionChallengeExpired` (or `Bff.ChallengeExpired`): the dialog asks the action for a fresh challenge once and says so. |

A verification at a provider takes the page away (`StepUpDialog` with `reauthenticationProviders`). With `resume` set the
dialog leaves a return marker (`StepUpRequest.resume`: `{ kind: 'action', operation, originalRequestId, key? }`), and the
page that mounts it again takes the marker back, completes the provider proof, sends the held write again through the
`resume` operation (the BFF uses the body it held, so the page needs none) and shows the fresh challenge; the person types
the phrase again and the write goes through the same operation. Without `resume` a provider verification only holds the
proof, and the person confirms again. Give each dialog of a list its own `resumeKey`.

`shiftSkip` never skips a confirmable dialog. `sendConfirmable`, `challengeOf`, `confirmsActions` and `stepUpFor` from
`/confirm` hold the rules, for a product that builds its own dialog.

### Failures and the step-up hook

A failure is never silent. After a skip, the dialog is closed, so:

| Failure | Result |
| --- | --- |
| A step-up refusal and a step-up handler (prop, else provider) | `await stepUp({ error })`. `true`: the action runs again once. Anything else, or a second refusal: the dialog opens and shows `kit.confirm.step_up_required` (or the product's `errorMessage`). |
| A step-up refusal and no handler | The dialog opens with that message. |
| Any other failure with `onError` | `onError(error)`; the dialog stays closed after a skip. |
| Any other failure without `onError` | The dialog opens (or stays open) with `errorMessage(error)`, Confirm retries. |

The same table applies when the action fails from inside the dialog (`onError` is also called, and the message stays in
the dialog). A step-up refusal is an `AppRequestError` with the code `Bff.StepUpRequired` (409): the BFF's `stepUpWrite`
answers it for every Tasselli refusal (`StepUpRequired`, `ReauthenticationRequired`, `InvalidProof`).
`isStepUpRequired(error)` reads the code structurally, without importing the presentation package. A step-up handler is
the plug of [`StepUpDialog`](ceremonies-ui.md#stepupdialog), which registers itself when it is mounted in a provider; your own looks like this:

```ts
const stepUp: StepUpHandler = async ({ error }) => (await openStepUpDialog()) === 'verified';
```

`runAction(action, { isStepUp, stepUp })` from `/confirm` is the same flow without the component.

## Button

The button of the Kit's own dialogs and forms, for a screen of yours that sits beside them.

```svelte
<Button onclick={preview}>Preview</Button>
<Button type="submit" tone="primary" aria-disabled={saving}>Save</Button>
<Button tone="danger" small aria-label="Remove Ada" onclick={remove}>Remove</Button>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `tone` | `neutral` | `primary` for the main action, `danger` for one that destroys. |
| `small` | `false` | The lower button of rows and notices. |
| `element` | none | The `<button>`, bindable, for example to give it the focus. |
| `class` | none | On the button. |

It is a native `<button>`, and every other attribute and handler goes on it. `type` is `button` unless you give one, so it never
submits a form by accident. While a request runs prefer `aria-disabled` to `disabled`, which takes the focus away: the button
looks disabled and keeps the focus, but it still fires, so your handler ignores the press, and a form's `onsubmit` the second
send. Button text that says what happens needs no `aria-label`; an icon alone does.

## Icon

The glyph the components draw, for a screen of yours that sits beside them.

```svelte
<Icon name="warning" />
<Icon name="success" label="Saved" />
```

`name` is one of `close`, `chevron-down`, `info`, `success`, `warning`, `error` and `bell`: your `icon` resolver is asked first, as
in the components, then the Kit's own drawing is used. It is as large as the text around it and takes its color. Without `label`
it is hidden from assistive technology, so the text beside it says the same.

## Field

A labelled text or date input.

```svelte
<Field label="Email" name="email" type="email" bind:value={email} hint="We send the receipt here." error={emailError} required autocomplete="email" />
<Field label="Start" name="start" type="date" bind:value={start} min="2026-01-01" />
```

With `type="date"` the browser draws the field and its calendar in the format and language of the person, and `value` is always an
ISO 8601 date such as `2026-03-31`: no time and no time zone. It is empty while the date is missing or incomplete, so
`onchange` with an empty value is no error yet. `min` and `max` take the same form; the browser checks them only when it submits
the form itself, and a person can type a date outside them, so check the value too.

The label is a real `<label for>` with an id generated per instance (two fields named alike never collide). `hint` and
`error` are tied to the input with `aria-describedby`, after any ids of your own `aria-describedby`. The error region
is always in the page and in the accessibility tree, `aria-live="polite"`: while empty it is visually hidden and takes
no room (never `display: none`), so an error that appears is a change of its text and is announced. `aria-invalid` is
set while the error exists. `required` sets the native attribute and
adds a decorative `*`. Other native input attributes pass through (`autocomplete`, `inputmode`, `maxlength`,
`pattern`, `disabled`, handlers). `suffix` is a snippet after the input (a reveal button for a password; `AuthFlow`,
`StepUpDialog`, `LinkPassword` and `ChangePassword` take `passwordSuffix` for theirs). `class` is on the root.

## Select

A native `<select>`: the platform supplies the keyboard behavior, the picker and the touch UI.

```svelte
<Select label="Role" options={[{ value: 'a', label: 'Admin' }, { value: 'm', label: 'Member', disabled: true }]} bind:value={role} placeholder />
```

Props: `options` (`{ value, label, disabled? }`), `label`, `name`, `value` (bindable), `hideLabel` (the real label stays,
visually hidden), `placeholder` (`true` for the catalog text, or a string: a first, empty, disabled option), `hint`,
`error`, `size="small"`, `fill`, `disabled`, `required`, `onchange(value)`, `class`. The error region behaves as
`Field`'s.

## DataTable

A list as a grid with ARIA table roles; the cell content is yours.

```svelte
<DataTable {columns} {rows} key={(row) => row.id} label="People" template="2fr 1fr auto">
  {#snippet cell(row, column)}
    {#if column.id === 'name'}{row.name}{:else if column.id === 'actions'}<RowMenu {row} />{:else}{row.role}{/if}
  {/snippet}
  {#snippet empty()}<p>No people yet.</p>{/snippet}
</DataTable>
```

`columns` are `{ id, header, srHeader?, align?, mobile?, rowHeader? }`: `srHeader` names a column whose header is visually
empty, `align: 'end'` right-aligns, `rowHeader` makes the cell the row's name (`rowheader`), and `mobile` (`inline` or
`line`) says how the cell behaves when rows stack. `template` is the CSS `grid-template-columns` (default equal
columns). `rowProps` marks a row: a function of the row that returns its `class`, `aria-current` (`'true'` for the one in use)
and `data-` attributes, or nothing. The row is the component's element, so a class of a Svelte component needs `:global`, as in
`:global(.late)`. Say what a mark means in a cell too, not with a color alone. A `template` is the one style
the Kit writes as an attribute in the server's HTML. Under a `Content-Security-Policy` without `style-src-attr 'unsafe-inline'`
(or the same in `style-src`) the browser drops and reports that attribute: the columns are equal until the page starts, then
the component sets the template from its script, which the policy allows. Nothing else in the table needs the permission, and
without a `template` nothing is reported. `label` or `labelledby` names the table; the types require one of them. One `role="status"` region stays
mounted under the table: `loading` sets `aria-busy` and changes its text to `kit.table.loading`, and an empty `rows`
changes it to `kit.table.empty` or your `empty` snippet, so both are announced politely. The `empty` snippet sits in
that live region: keep it to short text and put actions (an add button) outside the table. With rows and not loading it
is empty and visually hidden. When the table's own container is narrower than 34rem (a container query, not the
viewport) its header row is hidden visually and each row stacks: an `inline` cell (the default) shows its column title
before the content, hidden from assistive technology (which reads the column header); a `line` cell takes the whole
line without it. The component is generic
over the row type. It does not sort, page or select: the product owns those.

## Notice

An inline message: `kind` is `info` (default), `success`, `warning` or `error`.

```svelte
<Notice kind="error" error={failure} />            <!-- text from errorMessage(failure), code from failure.traceId -->
<Notice kind="success" text="Saved." />
<Notice kind="warning">{#snippet children()}Check the <a href="/billing">billing</a> page.{/snippet}{#snippet actions()}<button type="button">Retry</button>{/snippet}</Notice>
```

The message of an error is `role="alert"`, of the other kinds `role="status"`. The error code and the `actions` are outside that
region, so they are not read with the message. The kind is also written for assistive technology
(`kit.notice.*`) and drawn as a glyph, so it never rests on color. `code` (or the `traceId` of `error`) shows the
error code with a copy button; when the clipboard is refused the code is selected and the message says to copy it by
hand. To keep codes out of sight, give `UiProvider` `errorCode="closed"`: the code and its button wait in a closed row, and
support can still ask for them.

Announcements: an `alert` that is inserted with its text is generally announced. A `status` that is inserted together
with its text is often not: only a live region that is already in the page, whose text then changes, is dependable.
For a message that appears after the page has loaded and is not an error, keep the `Notice` mounted and change its
text, or use the toaster. With an empty `text` and no `children`, `error` or `code` it shows nothing and takes no space,
its `actions` included, while the region stays in the page:

```svelte
<Notice kind="success" text={saved ? 'Saved.' : ''} />
```

A message that is in the page from the start needs no announcement: pass `live={false}` to leave out the role. Changing `kind` on a mounted `Notice` changes its role, which assistive technology does not
reliably follow either; replace the component instead.

## SessionEndNotice

A session ends at a fixed moment, whatever the person does on the page. `SessionEndNotice` warns before that moment and says
when it came (WCAG 2.2.1). It needs Tasselli 0.40, whose state says when the session ends
([`session.endsAt`](session.md#the-authentication-state)); with an older host it shows nothing. Put it once in the layout of
the signed-in pages, before the content:

```svelte
<SessionEndNotice state={data.state} signInHref="/sign-in" onEnd={({ reason }) => stopPolling(reason)} />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's `client` | Reads the state again. The presentation client also tells the notice of each state it sees, a sign-in on this page included. |
| `state` | none | The state the page was rendered with. Leave it out when the client was created with it. Each new value counts, so a sign-in through a form action is seen too. Without either, the notice reads the state once when it starts. |
| `warnAtMs` | `[600_000, 120_000]` | How long before the end to warn. Keep the shortest well over 20 seconds: a person needs the time to act. |
| `signInHref` | none | The sign-in page, linked in a new tab, which keeps this page, and here, with a line that says what is lost. The page has to let a person who is still signed in sign in again. |
| `onSignIn()` | none | Signs in again without leaving the page, for example in a dialog. Its button takes the place of the link that leaves the page. The notice goes away after the sign-in and its button with it: give that dialog a `returnFocus`. Not offered for `otherPerson`, where the page can [write nothing more](presentation.md#when-another-person-signs-in-under-the-page): `signInHref` is, when set. |
| `onEnd({ reason })` | none | Called once for each end of a session: `time`, `signedOut` (closed before its time: a sign-out in another tab, too long without use) or `otherPerson` (another person signed in in this browser). It is called again when a later session ends, and when an end that a wrong clock caused was taken back and the real one comes, and with `otherPerson` when another person signs in after an end. |
| `holdForms` | `true` | Once the session is over, a form that the browser would post stays on the page; see [Forms](#forms-after-the-end). |
| `class` | none | On the notice. |

Each threshold shows the notice once, with the time left in hours and minutes. Closing it lasts until the next one, and puts
the focus back where it was. The end shows it again. A new sign-in of the same person takes it away, in this tab or another.
Signing out on the page itself shows nothing.

**What it does not know.** A session that nobody uses can end earlier, when its idle time is up, and so can one that is revoked:
the state does not say when, so no warning comes before. The notice then says that the person is no longer signed in, once a
read finds it.

**What it does not do.** It never takes the focus, never navigates and, besides [holding forms](#forms-after-the-end), changes
nothing else in the page, so what the person wrote stays. It is in the flow of the page and covers nothing; if you make it
`sticky` with `class`, set `scroll-padding` on the page, or it can hide the field that has the focus. While a modal dialog is
open the rest of the page cannot be reached, so the notice moves to the top of the dialog and goes back when it closes. The
dialog scrolls when it is too small for both, and the field that has the focus stays in view.

**Screen readers.** Two live regions are in the page from the start, also in the server's HTML, and are empty. Each stage is
announced once, politely; the shortest threshold and the end as an `alert`. The minutes that go by are not announced. A stage
reached in a hidden tab is announced when the tab is shown.

**When it reads.** Before it shows a stage, every two minutes while it warns, and when the tab, the window or the network
comes back, so also after the computer slept; while no stage is near, a return to the tab or the window reads at most every 30
seconds. It counts from the clock of the server, so a wrong clock of the computer changes nothing. One that is changed while
the network is down can show the end too early: the next good read takes it back. An answer that nobody is signed in is asked
for once more before the end is shown, since a sign-in in another tab can overtake a read. Its reads [never renew the session](session.md#read-the-state-without-renewing-the-session), and it goes on
with what it knows when one fails. After the end no timer reads. Tabs of one browser read one at a time and share the answer
(`navigator.locks`, `BroadcastChannel`, by the provider's `apiBase`). A session revoked at the host is seen while its access
credential still works, or with the next request of the person.

**After the end.** A write through `client.operation` fails with 401 and the page stays; once the person has signed in again
in another tab, the same write goes through. When another person signed in, no write of the page does: once the client has found
them each one ends with `Bff.StaleResponse` and is not sent, the sign-in and the sign-out of the page included. What was typed
stays on the page, and nothing is sent until the page [is loaded again](presentation.md#when-another-person-signs-in-under-the-page).
On `otherPerson`, offer that: the notice does not reload the page by itself. A page that navigates on any 401 loses its text: use `onEnd` to stop the reads
of your own that would do so.

### Forms after the end

A form with `method="post"` that the browser itself sends replaces the page, and after the end its answer is a sign-in or an
error: what was typed is lost. While the session is over the notice keeps such a form on the page, shows itself again if it was
closed, and asks the host once more. It never sends the form by itself. When the person is signed in again, in another tab for
example, it says that the form was not sent and that they can send it again.

It leaves alone:

- a form that a script handles (`preventDefault`): the screens of the Kit, `client.operation` in a handler, and
  `use:enhance`. With `use:enhance` call `cancel()` in your own function after `onEnd`, if a redirect or an error page would
  take the text away;
- a form with `method="get"`, one that opens in another tab or frame, and one that posts to another origin;
- a form that posts to the path of `signInHref`, and one inside an element with `data-kit-after-end`. **Give that attribute to
  a sign-in or sign-out form that posts to another path**, or it is held too:

```svelte
<form method="post" action="/sign-out" data-kit-after-end><button>Sign out</button></form>
```

A form belongs to the person who wrote in it, or whose session ended while it was in the page, and goes only while that person is
signed in. Under another person it stays until it is emptied (`reset`) or the page is loaded again, also when the page has new
data or that person signed in on it.

Limits:

- an end that the page does not know yet, such as a revoked or idle session that no read has found, holds nothing;
- `form.submit()` in a script fires no event, and a handler that calls `stopPropagation()` hides it: neither form is held;
- text typed before the page is hydrated, or set by a script, does not tell whose the form is. If new `state` data then names
  another person before the notice found the end, the form goes;
- a form that a script empties without `form.reset()` stays with the person who wrote in it first;
- a form that carries a token of the page is refused after the new sign-in, since its token is the old one, and the answer
  replaces the page: send it with `client.operation`;
- without a `client` the notice cannot ask the host. A form then goes again after new `state` data, or once the notice of another
  tab has told this one of the sign-in.

`holdForms={false}` turns all this off.

## CopyValue

A value the person copies (a key, an address, a list of codes), with a copy button and, when asked, a download.

```svelte
<h3>API key</h3>
<CopyValue name="the API key" value={apiKey} />

<h3>Codes</h3>
<CopyValue name="the codes" value={codes.join('\n')} download={{ filename: 'codes.txt', content: () => `${codes.join('\n')}\n` }}>
  <ul>{#each codes as code (code)}<li><code>{code}</code></li>{/each}</ul>
</CopyValue>
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `name` | required | What the value is, in the person's language. It completes the accessible name of the buttons ("Copy the API key"), so never put the value in it. |
| `value` | required | The text the copy button puts on the clipboard. Shown as text in a `<code>`, unless `children` draws it. |
| `download` | none | `{ filename, content }`: a second button saves a UTF-8 text file. `content()` runs on the press and answers the whole file. Give a `.txt` name: the button says "Download .txt". |
| `children` | none | Snippet that replaces how the value is shown. It must read as `value` does, since that is what the person selects when the clipboard is refused. |
| `class` | none | On the root. |

The component draws no label of its own, and `name` is heard but not seen: put a visible heading or label before it.

A `role="status"` region, in the page from the start, says what each press came to. "Copied" shows for four seconds. When
the browser refuses the clipboard, the shown text is selected and the advice to copy it by hand stays until the next press.
Line breaks and repeated spaces of `value` show as they are, so a copy by hand is the same text. After a download it says
that the download started, since the browser does not tell whether the file was kept. A new `value` clears the result of the
one before. The texts are the `kit.copy.*` keys of [the ceremony screens' table](ceremonies-ui.md#catalog-keys).

The component writes the value nowhere but on the clipboard and in the file, but the value is in the page for as long as the
component is mounted, and the clipboard keeps it after that. For a secret, mount it only while the person needs it, and
drop the value from your own state when they are done, as `SecurityPanel` and `WebhookSubscriptions` do.

## Toast

The host of one transient message; mount `<Toast />` once near the root.

```ts
toaster.show('Invoice deleted', { action: { label: 'Undo', run: undoDelete } });
toaster.show('Could not save', { kind: 'alert' });
```

| Option | Default | Purpose |
| --- | --- | --- |
| `duration` | `6000`; `0` with an `action` | Milliseconds; `0` keeps the toast until it is replaced or dismissed. A toast with an action has no deadline unless you give one: a control that disappears on a timer is out of reach for some people (WCAG 2.2.1). |
| `kind` | `status` | `alert` is announced at once (assertive), `status` politely. |
| `action` | none | `{ label, run, pending? }`. While `pending`, the button ignores presses and Escape does not dismiss. |
| `keepOnNavigation` | `false` | Survives exactly one `toaster.clearOnNavigation()`. |
| `restoreFocus` | the element focused before | Where focus goes when the person dismisses the toast from inside it. |

The host is a landmark (`role="region"`, named `kit.toast.region`), so mount it beside `<main>`, not inside another landmark.
Two live regions (polite and assertive) stay in it from the first render, so the first message is announced.
The deadline pauses while the pointer is over the toast or focus is inside it (WCAG 2.2.1); there is a dismiss button,
and Escape dismisses from inside. A new `show` replaces the message, and an identical text is announced again.
The toaster is a value: create one per application with `createToaster()` and hand it to `UiProvider` (or `<Toast
{toaster} />`). A module-level toaster would be shared by every request on the server, so the package exports none.

A toast raised while a modal dialog is open is covered and silent: `showModal()` makes everything outside the dialog
inert, which removes it from the accessibility tree, and the toast host sits outside. Show feedback for an action
in the dialog itself (a `Notice`, or the `ConfirmDialog` error line), or raise the toast after the dialog closed.

## Class and snippets

Every component accepts `class` on its root. The parts a product changes are snippets: `Dialog` (`children`, `footer`,
`header`), `ConfirmDialog` (`trigger`, `children`), `Field` (`suffix`), `DataTable` (`cell`, `empty`), `Notice`
(`children`, `actions`), `CopyValue` (`children`), and the password fields of `AuthFlow`, `StepUpDialog`, `LinkPassword` and `ChangePassword` (`passwordSuffix`,
0.3.2).
Types are exported from each component's module:
`import type { DataColumn } from '@tasselli/sveltekit-ui/DataTable.svelte'`,
`import type { ConfirmDialogProps } from '@tasselli/sveltekit-ui/ConfirmDialog.svelte'`.

## Subpaths

| Subpath | Runtime | Surface |
| --- | --- | --- |
| `/UiProvider.svelte`, `/Dialog.svelte`, `/ConfirmDialog.svelte`, `/Button.svelte`, `/Icon.svelte`, `/Field.svelte`, `/DataTable.svelte`, `/Toast.svelte`, `/Select.svelte`, `/Notice.svelte`, `/SessionEndNotice.svelte`, `/CopyValue.svelte`, `/StepUpDialog.svelte`, `/AuthFlow.svelte`, `/SecurityPanel.svelte`, `/AccessibilityPanel.svelte`, `/EmailConfirmation.svelte`, `/LinkPassword.svelte`, `/ChangePassword.svelte`, `/NotificationBell.svelte`, `/NotificationInbox.svelte`, `/NotificationPreferences.svelte`, `/WebhookSubscriptions.svelte`, `/WorkflowEditor.svelte`, `/WorkflowActions.svelte`, `/CommandPalette.svelte` | Workers-safe (render on the server, behave in the browser) | the components |
| `/context` | Workers-safe | `setUiContext`, `getUiContext`, `isStepUpRequired`, `stepUpRequiredCode`, `kitErrorMessage`, and the `UiConfig`, `IconResolver`, `ErrorMessage`, `StepUpHandler` types |
| `/messages` | Workers-safe | `kitMessages`, `kitMessageKeys`, `createTranslate`, `lookupMessage`, `formatMessage` |
| `/messages/en.json` | file | the English `kit` catalog |
| `/messages/it` | Workers-safe | `kitMessagesIt` |
| `/messages/it.json` | file | the Italian `kit` catalog |
| `/toast` | Workers-safe | `createToaster`, `PausableTimer`, `defaultToastDuration` |
| `/confirm` | Workers-safe | `activation`, `isSkipKey`, `phraseMatches`, `runAction`, `isStepUpRequired`, `stepUpRequiredCode`, `sendConfirmable`, `challengeOf`, `confirmsActions`, `stepUpFor`, `isAlreadyCompleted`, `challengeNoticeKeys`, `actionConfirmationVerifyPath` |
| `/focus` | Workers-safe | `tabbables`, `wrapTab`, `restoreFocus` |
| `/ceremony` | Workers-safe | `CeremonyClient`, `CeremonyAuthState`, `ceremonyErrorMessage`, `isExpiredFlow`, `accessReasonMessage`, `sessionEndMessage`; see [the ceremony screens](ceremonies-ui.md) |
| `/passkeys` | Workers-safe | `supportsPasskeys`, `supportsPasskeyAutofill`, `getPasskey`, `createPasskey`, the option and credential codecs, `passkeyFailureKey`, `runPasskeyCeremony`, `passkeyTimeoutMs`, `isActivationFailure`, `createPasskeyEnrollment`; see [passkey ceremonies](#passkey-ceremonies) |
| `/stepup` | Workers-safe | `stepUpMethods`, `verifyWithPassword`, `beginTotp`, `completeTotp`, `verifyWithPasskey` |
| `/link` | Workers-safe | `captureLinkToken`, `takeLinkToken`; see [confirm an email address](email-confirmation.md) |
| `/preferences` | Workers-safe | `AccessibilityEditor`: the account, device and conflict logic behind `AccessibilityPanel` |
| `/notifications` | Workers-safe | `createNotificationFeed`, `signalrLive`, `eventSourceLive`, `checkedNotificationLink`, `notificationErrorKey`, `backoff`, the item, page, preference and client types; see [show the notification inbox](notifications-ui.md) |
| `/webhooks` | Workers-safe | `webhookQuery`, `webhookRecoveryPeriods`, the subscription, delivery, attempt, recovery, action and client types; see [let tenants manage their outbound webhooks](webhooks.md) |
| `/workflows` | Workers-safe | `workflowApi`, `readWorkflowView`, the kind, workflow, version, problem, view and client types; see [let an administrator draw workflows](workflows.md) |
| `/shortcuts` | Workers-safe | `createShortcuts`, `defaultOpenKeys`, `describeKeys`, `ariaKeys`, `parseKeys`, `isCharacterShortcut`, `isMacPlatform`, `sequenceGapMs`, `paletteDialogClass`; see [the command palette](search-ui.md) |
| `/theme.css` | file | the default theme |

## Passkey ceremonies

`getPasskey(options, { signal, timeoutMs })` and `createPasskey(options, { signal, timeoutMs })` hand the browser an
abort signal and settle even when the browser never answers it (a password manager can hide its prompt without
settling `navigator.credentials`): `AbortError` when `signal` aborts, `TimeoutError` after `timeoutMs`, which defaults
to `passkeyTimeoutMs(options)` (the options' `timeout`, else 2 minutes, plus 5 seconds so the browser's own timeout
reports first). `passkeyFailureKey` maps both to `kit.passkey.cancelled`, so the screen gives its controls back.
`runPasskeyCeremony(call, timeoutMs, signal)` is the same guard for another WebAuthn call. `verifyWithPasskey(client,
{ signal })` passes the signal through.

From 0.4.5, `getPasskey(options, { conditional: true, signal })` shows no prompt: the browser offers the passkeys in the autofill of
a field with `autocomplete="username webauthn"`, and the call waits, without a time limit unless `timeoutMs` sets one.
Ask `supportsPasskeyAutofill()` first, and abort it before another passkey request or another way of signing in.

`createPasskeyEnrollment({ begin, complete, create?, hint?, fail?, now? })` is the enrollment controller:

- a ceremony the browser refuses for lack of a user gesture (`NotAllowedError`, Safari and iOS after a step-up round
  trip) keeps the begin's options; the next `run()` goes straight to the ceremony and the completion, with no second
  begin and so no second verification. Options are reused only while at least the ceremony time (at most a minute) of
  their `expiresAt` is left, and `ready` says whether a press can reuse them;
- `begin(resume)` gets the function a step-up dialog runs after a verification: it resumes the enrollment once. A
  resumed run that needs another verification ends in `hint('proof')`, and one without a gesture in
  `hint('activation')`, never in a loop;
- `reset()` drops kept options and makes a run in progress end without completing: call it on cancel, on a session
  change and when the panel closes; `run({ signal })` cancels the ceremony.

## Test screens that use the components

The components need a browser-like DOM. In Vitest add `jsdom`, `@testing-library/svelte` and its Vite plugin
(`svelteTesting()` from `@testing-library/svelte/vite`) and resolve the `browser` condition; jsdom has no
`HTMLDialogElement.showModal`, so stand in for it with `open` and `close` (the Kit's own test setup is
`packages/tasselli-sveltekit-ui/test/setup.ts`). Do not rely on the stand-in for modal behavior (inert page, Escape,
focus return, top layer): prove those in a real browser. The Kit does so in `fixtures/ui-site` with Playwright
(`npm run test:ui`).

## Known limits

- Proven in Chromium only (`npm run test:ui`): modal behavior, the key events of the shift skip, a step-up dialog over a
  confirmation and a sign-in with a second step. Firefox and WebKit are not run; the keyup and click guard of the shift
  skip is written for them but untested there. A real passkey ceremony (a hardware or platform authenticator) is not
  run anywhere: the tests stand in for `navigator.credentials`, including a stalled one. `AuthFlow`, `StepUpDialog`
  and `SecurityPanel` get the default time limit. `SecurityPanel`'s passkey enrollment (automatic attempt after a
  step-up, press fallback, expiry and session-change fences) is run in Chromium with its virtual authenticator.
- No screen reader has been run against the components. The roles, names, live regions and focus order are asserted in
  the DOM, which is not the same thing.
- `::backdrop` does not inherit custom properties in older Safari: the backdrop color has a literal fallback there, so
  a product theme for `--kit-color-backdrop` reaches it only in current browsers.
- A toast is not visible or announced while a modal dialog is open (see Toast).
