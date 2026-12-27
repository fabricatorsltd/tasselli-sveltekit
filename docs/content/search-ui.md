# Show the command palette

`@tasselli/sveltekit-ui` draws the palette of [search and usage memory](search.md) and holds the keyboard shortcuts that open
it. The palette follows the WAI-ARIA combobox pattern with a listbox popup, inside the Kit's `Dialog`.

## Set it up

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import { createSearchClient, createUsageRecorder } from '@tasselli/sveltekit-presentation/search-client';
  import CommandPalette from '@tasselli/sveltekit-ui/CommandPalette.svelte';
  import { createShortcuts, defaultOpenKeys } from '@tasselli/sveltekit-ui/shortcuts';

  let { data } = $props();
  // `data.auth` is the state the page was rendered with: the client writes for its person and for nobody else.
  const client = createClient({ state: untrack(() => data.auth) });
  const search = createSearchClient(client);
  const recorder = createUsageRecorder(client);
  let open = $state(false);

  const shortcuts = createShortcuts({ bindings: [{ id: 'palette.open', keys: defaultOpenKeys, run: () => (open = true) }] });
  onMount(() => shortcuts.attach());

  const commands = [{ id: 'orders', title: 'Orders', link: '/orders', usage: { kind: 'page', id: 'orders.list' } }];
  const groupNames: Record<string, string> = { orders: 'Orders', invoices: 'Invoices' };
</script>

<CommandPalette
  bind:open
  {commands}
  search={(text, signal) => search.search(text, { signal })}
  frequent={(signal) => search.frequent({ limit: 5, signal })}
  recent={(signal) => search.recent({ limit: 10, signal })}
  groupLabel={(group) => groupNames[group] ?? group}
  onselect={(item) => {
    if (item.usage) recorder.record(item.usage.kind, item.usage.id);
    if (item.link) void goto(item.link);
  }}
/>
```

The client [starts from the state of the page](presentation.md#start-from-the-state-of-the-page).

The palette navigates nowhere and records nothing: `onselect` gets the item (`source`, `id`, `title`, `subtitle`, `link`,
`group`, `shortcut`, `usage`) after the palette closed. Titles and subtitles are rendered as text, never as HTML, each in its own `<bdi>`. Without a
`search` the palette shows the commands only, which is also what a host without the routes gives (the search client stops
on a 404).

| Prop | Default | Purpose |
| --- | --- | --- |
| `open` | `false` | Bindable. |
| `search(text, signal)` | none | Answers `{ results, incomplete }` for a text of `minimumLength` or more. The signal aborts when the text changes, the palette closes or the component goes away. |
| `frequent(signal)`, `recent(signal)` | none | Read once each time the palette opens; five frequent and five recent items show, an item once. |
| `commands` | `[]` | The product's own items, filtered by the text (title, subtitle and `keywords`, without case or marks) and shown first. Each may carry `shortcut` and `usage`. Give each its own `id`: of two with one `id`, only the first shows. |
| `groupLabel(group)` | the id | The name of a result group. Groups are listed in the order of each group's best result. |
| `onselect(item)` | none | The person chose an option. |
| `minimumLength` | `2` | Keep it equal to the host's. |
| `class` | none | On the dialog, which also carries `kit-palette`. |

Snippets: `item(item, active)` replaces an option's content, `empty(query)` the empty state, `footer` the key hints and
`groupHeading(label, key)` a heading. The group keys of the first sections are `frequent`, `recent` and `commands`.

## Behavior

- The input is `role="combobox"` with `aria-expanded`, `aria-controls`, `aria-autocomplete="list"` and
  `aria-activedescendant`; focus stays in it. The list is `role="listbox"` (`aria-busy` while loading), each group a
  `role="group"` labelled by its heading (`role="presentation"`, as in the APG grouped listbox), each item a
  `role="option"` with `aria-selected`. The active option has the `--kit-color-option-active` background and an inset
  ring in `--kit-color-focus` (its own outline in forced colors), so it is found without telling the background apart.
- An item shows once: a command `id`, a result's type and id, or a usage item that repeats is shown the first time only.
- Up and Down move the active option and wrap; Enter chooses it; Home and End stay with the text field.
- Escape clears a non-empty input and closes the dialog when the input is empty (proven in Chromium only; see the
  [spec deltas](../spec-deltas.md)). The input's `keydown` handles it first
  (`preventDefault()` and `stopPropagation()`), which keeps the browser from turning the key into a close request;
  `Dialog` also has an `oncancel(event)` prop that runs before its own handling and may call `preventDefault()`, which the
  palette uses as a second guard. Chromium ignores a `preventDefault()` on `cancel` without a user activation since the
  last one, so the `keydown` guard is the one relied on.
- A polite live region announces the result count once the results settle, or that the search failed, at most once a
  second. Zero results show an empty state, and a non-empty `incomplete` shows "Some results could not be loaded" without naming a provider.
- A shortcut is drawn as `<kbd>` elements and named in `aria-keyshortcuts` on the option (a sequence cannot be, so its keys
  stay readable).
- Closing the palette aborts every request in flight.

New properties: `--kit-palette-width` (default `40rem`), `--kit-palette-max-height` (the list, `24rem`) and
`--kit-color-option-active` (the highlighted option), documented with the others in [the theme](ui.md#theme).

## Shortcuts

`createShortcuts({ bindings, enabled, characterShortcuts })` from `@tasselli/sveltekit-ui/shortcuts` listens to `keydown`
on the document (`attach()`, or `handle(event)` when the product wires the event itself).

| Option | Default | Purpose |
| --- | --- | --- |
| `bindings` | required | `{ id, keys, run, preventDefault? }`. `keys` are steps separated by one space (`g e`), each with modifiers joined by `+` (`Mod+K`, `Ctrl+Shift+P`). `Mod` is Cmd on macOS and Ctrl elsewhere. The opening binding is `defaultOpenKeys`, `Mod+K`. A binding cannot be the start of another. |
| `enabled` | on | A boolean or a function; off silences everything. |
| `characterShortcuts` | `false` | A boolean or a function: the person's switch for single characters and sequences of printable keys without a modifier (WCAG 2.1.4, Character Key Shortcuts). |

A character shortcut is off until the product turns it on, can be remapped (the product passes any `keys`), never fires
while focus is in an `input`, `textarea`, `select` or contenteditable element, and a sequence waits at most one second
between keys. A binding with any step that has no Ctrl, Alt or Meta (Enter, Space, Backspace, an arrow, F2, Shift+Down)
never fires from such a field either, since the field needs the key; outside one it needs no switch. The product must give the person a way to turn them off and stores that switch itself: the Kit's
accessibility preferences are a strict, versioned record and do not carry it. A modified shortcut such as Ctrl+K works
from a text field too. A Ctrl+Alt binding never takes the character AltGr types on a European layout (AltGr+E, the euro
sign, arrives with Ctrl and Alt held). Nothing fires during IME composition, nor while a modal dialog other than the
palette is open.

`describeKeys(keys)` gives the parts to draw (`{ type: 'key', text }` and `{ type: 'then' }` between the steps of a
sequence), `ariaKeys(keys)` the value of `aria-keyshortcuts` (`undefined` for a sequence), `isCharacterShortcut(keys)` and
`parseKeys(keys)` the rest. The module has no string of its own.

## Catalog keys

| Key | English default | Read by |
| --- | --- | --- |
| `kit.palette.title` | Search | `CommandPalette` (the dialog's name) |
| `kit.palette.label` | Search or run a command | `CommandPalette` |
| `kit.palette.placeholder` | Search or run a command | `CommandPalette` |
| `kit.palette.frequent` | Frequently used | `CommandPalette` |
| `kit.palette.recent` | Recent | `CommandPalette` |
| `kit.palette.commands` | Commands | `CommandPalette` |
| `kit.palette.empty_hint` | Type to search. | `CommandPalette` |
| `kit.palette.no_results` | No results for this search. | `CommandPalette` |
| `kit.palette.incomplete` | Some results could not be loaded. | `CommandPalette` |
| `kit.palette.failed` | The search is not available right now. Try again. | `CommandPalette` |
| `kit.palette.loading` | Searching | `CommandPalette` |
| `kit.palette.result_count_one` | 1 result | `CommandPalette` |
| `kit.palette.result_count_other` | {count} results | `CommandPalette` |
| `kit.palette.hint_move` | to move | `CommandPalette` |
| `kit.palette.hint_open` | to open | `CommandPalette` |
| `kit.palette.hint_close` | to close | `CommandPalette` |
| `kit.palette.key_enter` | Enter | `CommandPalette` |
| `kit.palette.key_escape` | Esc | `CommandPalette` |
| `kit.palette.key_then` | then | `CommandPalette` |
