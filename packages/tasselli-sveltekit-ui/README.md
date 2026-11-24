# @fabricatorsltd/tasselli-sveltekit-ui

Customizable Svelte 5 primitives for SvelteKit products: `Dialog`, `ConfirmDialog` (with Shift to skip and a step-up
hook), `Field`, `DataTable`, `Toast`, `Select` and `Notice`. Neutral by default: the theme is a table of `--kit-*` CSS
custom properties, the copy is the reserved `kit` catalog namespace with product overrides, icons and error messages come
from callbacks. No product concept, token, font or icon. Components render on the server and behave in the browser.

Guide: https://github.com/fabricatorsltd/tasselli-sveltekit/blob/main/docs/content/ui.md

- Components (each its own subpath): `/Dialog.svelte`, `/ConfirmDialog.svelte`, `/Field.svelte`, `/DataTable.svelte`,
  `/Toast.svelte`, `/Select.svelte`, `/Notice.svelte`, and `/UiProvider.svelte`, which passes copy, icons, the
  error-message callback, the step-up handler and the toaster to everything below it.
- `/context`, `/messages` (and `/messages/en.json`, the English `kit` catalog), `/toast` (`createToaster`), `/confirm`
  (the shift skip rule and `runAction`), `/focus`, `/theme.css`.

Peer dependency: `svelte` ^5.57.3.
