<script lang="ts">
  import './theme.css';
  import { onMount, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import Dialog from './Dialog.svelte';
  import { ariaKeys, describeKeys, isMacPlatform, paletteDialogClass } from './shortcuts.js';
  import type { CommandPaletteProps, PaletteCommand, PaletteItem, PaletteSearchAnswer, PaletteUsageList } from './props.js';

  // The command palette: a text field that searches the host and the product's own commands, in a listbox, inside a modal
  // dialog. It follows the WAI-ARIA APG combobox pattern with a listbox popup: focus stays in the input, the active option
  // is named by aria-activedescendant, Up and Down move it and wrap, Enter chooses it. Escape clears the text first and
  // closes the dialog when there is none. It renders text only, navigates nowhere (`onselect` does) and carries no string
  // of its own: the copy is the `kit.palette.*` keys.
  let { open = $bindable(false), search, frequent, recent, commands = [], groupLabel, onselect, minimumLength = 2, item: itemSnippet, empty: emptySnippet, footer: footerSnippet, groupHeading, class: className }: CommandPaletteProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const usageLimit = 5;
  const announceSpacingMs = 1_000;

  let text = $state('');
  let active = $state(0);
  let loading = $state(false);
  let failed = $state(false);
  let incomplete = $state(false);
  // What the last search that reached its end answered, as the host sent it (rank order).
  let found = $state<PaletteSearchAnswer['results']>([]);
  let frequentList = $state<PaletteUsageList['items']>([]);
  let recentList = $state<PaletteUsageList['items']>([]);
  // The query the shown results belong to, so the empty state never speaks of a search that did not run.
  let searched = $state('');
  let announced = $state('');
  let mac = $state(false);
  let input = $state<HTMLInputElement>();
  let list = $state<HTMLElement>();

  let searching: AbortController | undefined;
  let reading: AbortController | undefined;
  let ticket = 0;
  let announceAt = 0;
  let announceTimer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    mac = isMacPlatform();
    return () => {
      searching?.abort();
      reading?.abort();
      if (announceTimer !== undefined) clearTimeout(announceTimer);
    };
  });

  const query = $derived(text.replace(/\s+/gu, ' ').trim());

  // Without marks and case: "cafe" finds "Cafe" written with an accent on the e.
  const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const matches = (command: PaletteCommand, words: string[]) => {
    const haystack = fold([command.title, command.subtitle ?? '', ...(command.keywords ?? [])].join(' '));
    return words.every((word) => haystack.includes(word));
  };

  const commandItem = (command: PaletteCommand): PaletteItem => ({
    source: 'command',
    key: `command:${command.id}`,
    id: command.id,
    title: command.title,
    subtitle: command.subtitle ?? null,
    link: command.link,
    group: 'commands',
    shortcut: command.shortcut,
    usage: command.usage,
  });
  const usageItem = (entry: PaletteUsageList['items'][number], group: 'frequent' | 'recent'): PaletteItem => ({
    source: 'usage',
    key: `${group}:${entry.kind}:${entry.id}`,
    id: entry.id,
    title: entry.title,
    subtitle: entry.subtitle,
    link: entry.link,
    group,
    shortcut: undefined,
    usage: { kind: entry.kind, id: entry.id },
  });
  const resultItem = (entry: PaletteSearchAnswer['results'][number]): PaletteItem => ({
    source: 'result',
    key: `result:${entry.type}:${entry.id}`,
    id: `${entry.type}:${entry.id}`,
    title: entry.title,
    subtitle: entry.subtitle,
    link: entry.link,
    group: entry.group,
    shortcut: undefined,
    usage: { kind: 'record', id: `${entry.type}:${entry.id}` },
  });

  interface Section {
    key: string;
    label: string;
    items: Array<{ entry: PaletteItem; index: number }>;
  }

  // With no text: frequent, recent (without what is frequent) and the commands. With text: the commands that match, then
  // the groups of the results in the order of each group's best result, which is the order they arrived in.
  const sections = $derived.by<Section[]>(() => {
    const raw: Array<{ key: string; label: string; entries: PaletteItem[] }> = [];
    if (query === '') {
      const top = frequentList.slice(0, usageLimit).map((entry) => usageItem(entry, 'frequent'));
      const shown = new Set(top.map((entry) => `${entry.usage!.kind}:${entry.usage!.id}`));
      const latest = recentList.filter((entry) => !shown.has(`${entry.kind}:${entry.id}`)).slice(0, usageLimit).map((entry) => usageItem(entry, 'recent'));
      for (const entry of latest) shown.add(`${entry.usage!.kind}:${entry.usage!.id}`);
      if (top.length) raw.push({ key: 'frequent', label: ui.t('kit.palette.frequent'), entries: top });
      if (latest.length) raw.push({ key: 'recent', label: ui.t('kit.palette.recent'), entries: latest });
      const own = commands.map(commandItem).filter((entry) => !(entry.usage && shown.has(`${entry.usage.kind}:${entry.usage.id}`)));
      if (own.length) raw.push({ key: 'commands', label: ui.t('kit.palette.commands'), entries: own });
    } else {
      const words = fold(query).split(' ');
      const own = commands.filter((command) => matches(command, words)).map(commandItem);
      if (own.length) raw.push({ key: 'commands', label: ui.t('kit.palette.commands'), entries: own });
      if (query.length >= minimumLength && searched === query) {
        const groups = new Map<string, PaletteItem[]>();
        for (const entry of found) {
          const mapped = resultItem(entry);
          const bucket = groups.get(mapped.group);
          if (bucket) bucket.push(mapped);
          else groups.set(mapped.group, [mapped]);
        }
        for (const [group, entries] of groups) raw.push({ key: `group:${group}`, label: groupLabel?.(group) ?? group, entries });
      }
    }
    // An item shows once: the first of a repeated key wins (two commands of one id, a result the host sent twice).
    const seen = new Set<string>();
    let index = 0;
    return raw
      .map(({ key, label, entries }) => ({
        key,
        label,
        entries: entries.filter((entry) => {
          if (seen.has(entry.key)) return false;
          seen.add(entry.key);
          return true;
        }),
      }))
      .filter(({ entries }) => entries.length > 0)
      .map(({ key, label, entries }) => ({ key, label, items: entries.map((entry) => ({ entry, index: index++ })) }));
  });

  const flat = $derived(sections.flatMap((section) => section.items));
  const current = $derived(flat.length === 0 ? -1 : Math.min(active, flat.length - 1));
  const optionId = (index: number) => `${id}-option-${index}`;

  function say(message: string) {
    announceAt = Date.now();
    announced = message;
  }

  // The count, or the failure, is announced when the results settle, at most once a second: a person who keeps typing
  // hears the last one.
  function announce() {
    if (announceTimer !== undefined) clearTimeout(announceTimer);
    announceTimer = undefined;
    const wait = announceAt + announceSpacingMs - Date.now();
    const now = () => {
      announceTimer = undefined;
      if (failed) return say(ui.t('kit.palette.failed'));
      const count = flat.length;
      const base = count === 0 ? ui.t('kit.palette.no_results') : ui.t(count === 1 ? 'kit.palette.result_count_one' : 'kit.palette.result_count_other', { count });
      say(incomplete ? `${base} ${ui.t('kit.palette.incomplete')}` : base);
    };
    if (wait <= 0) now();
    else announceTimer = setTimeout(now, wait);
  }

  function stopSearching() {
    searching?.abort();
    searching = undefined;
    ticket++;
  }

  function runSearch(value: string) {
    stopSearching();
    failed = false;
    if (value.length < minimumLength || !search) {
      found = [];
      incomplete = false;
      loading = false;
      searched = '';
      if (value !== '' && commands.length) announce();
      return;
    }
    const own = new AbortController();
    searching = own;
    const mine = ticket;
    loading = true;
    Promise.resolve()
      .then(() => search(value, own.signal))
      .then(
        (answer) => {
          if (mine !== ticket || own.signal.aborted) return;
          found = answer?.results ?? [];
          incomplete = (answer?.incomplete.length ?? 0) > 0;
          searched = value;
          loading = false;
          announce();
        },
        () => {
          if (mine !== ticket || own.signal.aborted) return;
          found = [];
          incomplete = false;
          failed = true;
          searched = value;
          loading = false;
          announce();
        },
      );
  }

  function readUsage() {
    reading?.abort();
    frequentList = [];
    recentList = [];
    if (!frequent && !recent) return;
    const own = new AbortController();
    reading = own;
    // A failed or missing list leaves the palette with what it has: usage is a convenience.
    const read = (call: typeof frequent, set: (items: PaletteUsageList['items']) => void) =>
      call &&
      Promise.resolve()
        .then(() => call(own.signal))
        .then(
          (answer) => {
            if (!own.signal.aborted && answer && Array.isArray(answer.items)) set(answer.items);
          },
          () => undefined,
        );
    void read(frequent, (items) => (frequentList = items));
    void read(recent, (items) => (recentList = items));
  }

  function reset() {
    stopSearching();
    reading?.abort();
    reading = undefined;
    if (announceTimer !== undefined) clearTimeout(announceTimer);
    announceTimer = undefined;
    announceAt = 0;
    text = '';
    active = 0;
    loading = false;
    failed = false;
    incomplete = false;
    found = [];
    searched = '';
    announced = '';
    frequentList = [];
    recentList = [];
  }

  // Opening starts clean and reads the lists; closing aborts every request in flight.
  $effect(() => {
    if (open) untrack(() => {
      reset();
      readUsage();
    });
    else untrack(reset);
  });

  // The text changed: search it.
  $effect(() => {
    const value = query;
    if (!open) return;
    untrack(() => {
      active = 0;
      runSearch(value);
    });
  });

  // The highlighted option stays in view.
  $effect(() => {
    const index = current;
    if (index < 0 || !list) return;
    list.ownerDocument.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  });

  function choose(entry: PaletteItem) {
    open = false;
    onselect?.(entry);
  }

  function clear() {
    text = '';
    input?.focus();
  }

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (flat.length === 0) return;
      active = event.key === 'ArrowDown' ? (current + 1) % flat.length : (current - 1 + flat.length) % flat.length;
    } else if (event.key === 'Enter') {
      const entry = flat[current]?.entry;
      if (entry) {
        event.preventDefault();
        choose(entry);
      }
    } else if (event.key === 'Escape' && text !== '') {
      // Clears the text first. Stopped here, the key never reaches the dialog and the browser makes no close request of it.
      event.preventDefault();
      event.stopPropagation();
      clear();
    }
  }

  // The same guard once more, for a browser that routes Escape to the dialog first.
  function cancel(event: Event) {
    if (text === '') return;
    event.preventDefault();
    clear();
  }

  const hasShortcutLabel = (shortcut: string | undefined) => (shortcut === undefined ? undefined : ariaKeys(shortcut, { mac }));
</script>

<Dialog bind:open title={ui.t('kit.palette.title')} class={className ? `${paletteDialogClass} ${className}` : paletteDialogClass} initialFocus={() => input} oncancel={cancel}>
  {#if open}
    <div class="kit-palette__field">
      <input
        bind:this={input}
        bind:value={text}
        class="kit-palette__input"
        type="text"
        role="combobox"
        aria-expanded={flat.length > 0}
        aria-controls="{id}-list"
        aria-autocomplete="list"
        aria-activedescendant={current < 0 ? undefined : optionId(current)}
        aria-label={ui.t('kit.palette.label')}
        placeholder={ui.t('kit.palette.placeholder')}
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        enterkeyhint="go"
        onkeydown={keydown}
      />
    </div>
    <div id="{id}-list" class="kit-palette__list" role="listbox" aria-label={ui.t('kit.palette.label')} aria-busy={loading} bind:this={list}>
      {#each sections as section, position (section.key)}
        <div class="kit-palette__group" role="group" aria-labelledby="{id}-group-{position}">
          <div id="{id}-group-{position}" class="kit-palette__heading" role="presentation">
            {#if groupHeading}{@render groupHeading(section.label, section.key)}{:else}{section.label}{/if}
          </div>
          {#each section.items as { entry, index } (entry.key)}
            <!-- Focus stays in the input: the option is reached through aria-activedescendant, not by Tab. -->
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_interactive_supports_focus -->
            <div
              id={optionId(index)}
              class="kit-palette__option"
              role="option"
              aria-selected={index === current}
              aria-keyshortcuts={hasShortcutLabel(entry.shortcut)}
              data-active={index === current ? '' : undefined}
              onmousedown={(event) => event.preventDefault()}
              onmousemove={() => (active = index)}
              onclick={() => choose(entry)}
            >
              {#if itemSnippet}
                {@render itemSnippet(entry, index === current)}
              {:else}
                <span class="kit-palette__text">
                  <span class="kit-palette__title"><bdi>{entry.title}</bdi></span>
                  {#if entry.subtitle}<span class="kit-palette__subtitle"><bdi>{entry.subtitle}</bdi></span>{/if}
                </span>
                {#if entry.shortcut}
                  <span class="kit-palette__keys" aria-hidden={hasShortcutLabel(entry.shortcut) === undefined ? undefined : 'true'}>
                    {#each describeKeys(entry.shortcut, { mac }) as part}
                      {#if part.type === 'then'}<span class="kit-palette__then">{ui.t('kit.palette.key_then')}</span>{:else}<kbd>{part.text}</kbd>{/if}
                    {/each}
                  </span>
                {/if}
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>
    {#if flat.length === 0 && !loading}
      {#if emptySnippet}
        {@render emptySnippet(query)}
      {:else if failed}
        <p class="kit-palette__note">{ui.t('kit.palette.failed')}</p>
      {:else}
        <p class="kit-palette__note">{query.length >= minimumLength && searched === query ? ui.t('kit.palette.no_results') : ui.t('kit.palette.empty_hint')}</p>
      {/if}
    {:else if failed}
      <p class="kit-palette__note">{ui.t('kit.palette.failed')}</p>
    {/if}
    {#if loading}<p class="kit-palette__note">{ui.t('kit.palette.loading')}</p>{/if}
    {#if incomplete}<p class="kit-palette__note">{ui.t('kit.palette.incomplete')}</p>{/if}
    <div class="kit-palette__live" role="status" aria-live="polite" aria-atomic="true">{announced}</div>
  {/if}
  {#snippet footer()}
    {#if footerSnippet}
      {@render footerSnippet()}
    {:else}
      <ul class="kit-palette__hints">
        <li><kbd>&uarr;</kbd><kbd>&darr;</kbd> {ui.t('kit.palette.hint_move')}</li>
        <li><kbd>{ui.t('kit.palette.key_enter')}</kbd> {ui.t('kit.palette.hint_open')}</li>
        <li><kbd>{ui.t('kit.palette.key_escape')}</kbd> {ui.t('kit.palette.hint_close')}</li>
      </ul>
    {/if}
  {/snippet}
</Dialog>

<style>
  :global(.kit-palette) {
    --kit-dialog-width: var(--kit-palette-width);
  }
  .kit-palette__field {
    margin-bottom: var(--kit-space-3);
  }
  .kit-palette__input {
    box-sizing: border-box;
    width: 100%;
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font: inherit;
  }
  .kit-palette__input:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-palette__list {
    max-height: var(--kit-palette-max-height);
    overflow: auto;
    overscroll-behavior: contain;
  }
  .kit-palette__group + .kit-palette__group {
    margin-top: var(--kit-space-2);
  }
  .kit-palette__heading {
    padding: var(--kit-space-1) var(--kit-space-3);
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-palette__option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-3);
    padding: var(--kit-space-2) var(--kit-space-3);
    border-radius: var(--kit-radius-small);
    cursor: pointer;
  }
  /* The background alone is too faint to find (WCAG 1.4.11): an inset ring in the focus color marks the active option. */
  .kit-palette__option[data-active] {
    background: var(--kit-color-option-active);
    box-shadow: inset 0 0 0 var(--kit-focus-width) var(--kit-color-focus);
    outline: var(--kit-border-width) solid transparent;
  }
  .kit-palette__text {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .kit-palette__title,
  .kit-palette__subtitle {
    overflow-wrap: anywhere;
  }
  .kit-palette__subtitle {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-palette__keys,
  .kit-palette__hints {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--kit-space-1);
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-palette__hints {
    flex-wrap: wrap;
    gap: var(--kit-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-palette__hints li {
    display: flex;
    align-items: center;
    gap: var(--kit-space-1);
  }
  .kit-palette__note {
    margin: var(--kit-space-2) var(--kit-space-3) 0;
    color: var(--kit-color-text-muted);
  }
  kbd {
    padding: 0 var(--kit-space-1);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius-small);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font-family: var(--kit-font-mono);
    font-size: var(--kit-font-size-small);
  }
  .kit-palette__live {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (forced-colors: active) {
    .kit-palette__option[data-active] {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
  }
</style>
