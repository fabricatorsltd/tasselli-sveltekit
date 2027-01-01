<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { checkedNotificationLink, notificationErrorKey, type NotificationFeedState, type NotificationItem } from './notifications.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';
  import Icon from './Icon.svelte';
  import LinkButton from './LinkButton.svelte';
  import type { NotificationInboxProps } from './props.js';

  // The list of the feed: newest first, each item with its tone, title, text, time and read state, a link the browser
  // checked once more, mark read, remove (when the product turns it on), mark all read and load more. Server
  // text is rendered as text only. While mounted the feed reads the list (not only the count) after each notice.
  let { feed, allowedOrigins = [], formatInstant, headingLevel = 2, removable = false, onFollow, item: itemSnippet, class: className }: NotificationInboxProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  // The feed's state now, then each change (a new `feed` prop subscribes again).
  let current = $state<NotificationFeedState>(untrack(() => feed.current()));
  let status = $state('');
  // `removal` is the id of the item whose removal failed.
  let failure = $state<{ error: unknown; removal?: string } | undefined>();
  let origin = $state<string | undefined>();
  let list = $state<HTMLElement>();
  let heading = $state<HTMLElement>();

  // Counts the inboxes shown: another feed, or the same one emptied for another scope, another person or a sign-out. What
  // was said of one is not said of the next.
  let inbox = 0;
  // Removals under way: the list read that follows a refusal is not news of its own.
  let removing = $state(0);

  $effect(() => {
    let listed = false;
    inbox += 1;
    failure = undefined;
    status = '';
    return feed.subscribe((next) => {
      if (next.listed !== listed) {
        if (listed) inbox += 1;
        listed = next.listed;
        failure = undefined;
        status = '';
      }
      // The list of the next person is read: a sign-in asked for before is over, also when this read fails.
      if (next.loading && !next.listed) failure = undefined;
      current = next;
    });
  });
  // An item that held the focus and left with a list read hands it to the heading, instead of dropping it to the page.
  $effect.pre(() => {
    void current.items;
    const held = document.activeElement?.closest('[data-id]');
    if (!held || !list?.contains(held)) return;
    void tick().then(() => {
      if (!held.isConnected && document.activeElement === document.body) heading?.focus();
    });
  });

  onMount(() => {
    origin = window.location.origin;
  });
  // The list is shown for as long as the inbox is mounted, on the feed it was given (again for a new one).
  $effect(() => {
    const shown = feed;
    return untrack(() => shown.showList());
  });

  const itemElement = (id: string) => [...(list?.querySelectorAll<HTMLElement>('[data-id]') ?? [])].find((element) => element.dataset.id === id);

  const Heading = $derived(`h${headingLevel}` as 'h2');
  const formatter = $derived(formatInstant ?? ui.formatInstant);
  // A read that failed says the list could not load; a write that failed says why, or the generic line.
  const failureOf = (error: unknown, read = false) => {
    const known = ui.known(error);
    if (known !== undefined) return known;
    const key = notificationErrorKey(error);
    return key ? ui.t(key) : read ? ui.t('kit.notifications.failed') : ui.errorMessage(error);
  };
  const codeOf = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);
  const statusOf = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined);
  const unreadMandatory = (error: unknown) => codeOf(error) === 'Notifications.Mandatory';
  // A removal is about one item: what these codes say of the whole inbox or of a setting does not fit it.
  const removalFailureOf = (error: unknown) => {
    const known = ui.known(error);
    if (known !== undefined) return known;
    if (unreadMandatory(error)) return ui.t('kit.notifications.remove_unread');
    // An older host has no such route and answers a bare 404.
    return statusOf(error) === 404 ? ui.t('kit.notifications.remove_failed') : failureOf(error);
  };
  const readError = $derived(current.error === undefined ? '' : failureOf(current.error, true));
  const errorText = $derived(failure ? (failure.removal ? removalFailureOf : failureOf)(failure.error) : readError);
  // A removal that failed is shown in its item, which may be far from the end of the list, as long as it is there. The alert
  // under the list, which is always in the page, says it then without being seen.
  const refusedId = $derived(current.items.some((entry) => entry.id === failure?.removal) ? failure?.removal : undefined);
  const toneNames = $derived<Record<NotificationItem['tone'], string>>({
    info: ui.t('kit.notice.info'),
    success: ui.t('kit.notice.success'),
    warning: ui.t('kit.notice.warning'),
    error: ui.t('kit.notice.error'),
  });
  // Keeps a server title from reordering the text around it in a label.

  const instantText = (instant: string) => {
    try {
      const text = formatter?.(instant);
      if (text) return text;
    } catch {
      // The browser's own formatting below.
    }
    const at = Date.parse(instant);
    return Number.isNaN(at) ? instant : new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
  };

  const linkOf = (entry: NotificationItem) => (origin === undefined ? null : checkedNotificationLink(entry.link, origin, allowedOrigins));

  // Whether what a write answered is about the inbox still shown. A 401 that the client already took for a sign-out emptied
  // the feed without an error: it is said as long as nobody else's inbox is read.
  const still = (at: number, error?: unknown) => at === inbox || (statusOf(error) === 401 && !current.listed && !current.loading && current.error === undefined);

  // Said again when it is the text already there: the region is empty in between.
  async function say(at: number, text: string) {
    status = '';
    await tick();
    if (still(at)) status = text;
  }

  // The button goes once the item is read: focus stays on the item instead of falling to the page.
  async function markRead(entry: NotificationItem) {
    failure = undefined;
    status = '';
    const at = inbox;
    try {
      await feed.markRead(entry.id);
      if (!still(at)) return;
      await say(at, ui.t('kit.notifications.marked_read'));
      itemElement(entry.id)?.focus();
    } catch (error) {
      if (still(at, error)) failure = { error };
    }
  }

  // The item goes at once and its button with it: focus moves to the next item, else the one before, else the heading. A
  // mandatory item that comes back to be read first takes the focus again, unless the person has moved on.
  async function remove(entry: NotificationItem) {
    failure = undefined;
    status = '';
    const index = current.items.findIndex((item) => item.id === entry.id);
    const neighbor = current.items[index + 1] ?? current.items[index - 1];
    const at = inbox;
    removing += 1;
    const removal = feed.remove(entry.id);
    // Awaited below, after the focus moved: until then a failure is nobody's.
    removal.catch(() => undefined);
    await tick();
    const landing = (neighbor && itemElement(neighbor.id)) ?? heading;
    landing?.focus();
    try {
      await removal;
      if (still(at)) await say(at, ui.t('kit.notifications.removed'));
    } catch (error) {
      if (!still(at, error)) return;
      failure = undefined;
      await tick();
      if (!still(at, error)) return;
      failure = { error, removal: entry.id };
      await tick();
      if (unreadMandatory(error) && document.activeElement === landing) itemElement(entry.id)?.focus();
    } finally {
      removing -= 1;
    }
  }

  async function markAllRead() {
    if (current.unread === 0 && current.items.every((entry) => entry.read)) return;
    failure = undefined;
    status = '';
    const at = inbox;
    try {
      await feed.markAllRead();
      if (!still(at)) return;
      await say(at, ui.t('kit.notifications.marked_all_read'));
      heading?.focus();
    } catch (error) {
      if (still(at, error)) failure = { error };
    }
  }

  // Following a link marks the item read without holding the navigation back.
  function follow(entry: NotificationItem) {
    if (!entry.read) feed.markRead(entry.id).catch(() => undefined);
    onFollow?.(entry);
  }

  async function loadMore() {
    const before = current.items.length;
    failure = undefined;
    await feed.loadMore();
    await tick();
    // The button is gone after the last page: focus moves to the first item it brought.
    if (!current.more) list?.querySelectorAll<HTMLElement>('[data-id]')[before]?.focus();
  }

  function retry() {
    failure = undefined;
    void feed.refresh();
  }
</script>

<section class={['kit-inbox', className]} aria-labelledby="{id}-title" aria-busy={current.loading || undefined}>
  <header class="kit-inbox__header">
    <svelte:element this={Heading} bind:this={heading} id="{id}-title" class="kit-inbox__title" tabindex="-1">{ui.t('kit.notifications.title')}</svelte:element>
    {#if current.listed && current.items.length > 0}
      <Button small aria-disabled={current.unread === 0 && current.items.every((entry) => entry.read)} onclick={markAllRead}>{ui.t('kit.notifications.mark_all_read')}</Button>
    {/if}
  </header>

  {#if !current.listed}
    {#if current.loading}<p class="kit-inbox__muted">{ui.t('kit.notifications.loading')}</p>{/if}
  {:else if current.items.length === 0}
    {#if !current.more}<p class="kit-inbox__muted">{ui.t('kit.notifications.empty')}</p>{/if}
  {:else}
    <ul class="kit-inbox__list" bind:this={list}>
      {#each current.items as entry (entry.id)}
        {@const href = linkOf(entry)}
        <li class={['kit-inbox__item', !entry.read && 'kit-inbox__item--unread']} data-id={entry.id} tabindex="-1">
          <Icon name={entry.tone} label={toneNames[entry.tone]} class="kit-inbox__tone kit-inbox__tone--{entry.tone}" />
          <div class="kit-inbox__body" lang={entry.locale}>
            {#if itemSnippet}
              {@render itemSnippet(entry)}
            {:else}
              {#if href}
                <a class="kit-inbox__name" {href} onclick={() => follow(entry)}>{entry.title}</a>
              {:else}
                <strong class="kit-inbox__name">{entry.title}</strong>
              {/if}
              {#if entry.text}<span class="kit-inbox__text">{entry.text}</span>{/if}
            {/if}
          </div>
          <div class={['kit-inbox__side', removable && 'kit-inbox__side--removable']}>
            <span class="kit-inbox__meta">
              {#if !entry.read}<span class="kit-inbox__unread">{ui.t('kit.notifications.unread')}</span>{/if}
              <time datetime={entry.createdAt}>{instantText(entry.createdAt)}</time>
            </span>
            {#if !entry.read || removable}
              <span class="kit-inbox__actions">
                {#if !entry.read}
                  <Button small aria-label={ui.t('kit.notifications.mark_read_label', { title: isolate(entry.title) })} onclick={() => markRead(entry)}>{ui.t('kit.notifications.mark_read')}</Button>
                {/if}
                {#if removable}
                  <Button small aria-label={ui.t('kit.notifications.remove_label', { title: isolate(entry.title) })} onclick={() => remove(entry)}>{ui.t('kit.notifications.remove')}</Button>
                {/if}
              </span>
            {/if}
          </div>
          {#if entry.id === refusedId}<p class="kit-inbox__refusal">{errorText}</p>{/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if current.more}
    <div><Button aria-disabled={current.loading} onclick={() => (current.loading ? undefined : loadMore())}>{ui.t('kit.notifications.load_more')}</Button></div>
  {/if}

  <Feedback class={refusedId === undefined ? undefined : 'kit-inbox__feedback--in-item'} error={errorText || undefined} status={status || (current.loading && current.listed && !failure && removing === 0 ? ui.t('kit.notifications.loading') : undefined)} />
  {#if errorText && !failure}<div><LinkButton onclick={retry}>{ui.t('kit.notifications.retry')}</LinkButton></div>{/if}
</section>

<style>
  .kit-inbox {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-inbox__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-2) var(--kit-space-4);
  }
  .kit-inbox__title {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-inbox__title:focus {
    outline: none;
  }
  .kit-inbox__title:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-inbox__muted {
    margin: 0;
    color: var(--kit-color-text-muted);
  }
  .kit-inbox__list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-inbox__item {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: var(--kit-space-3);
    padding: var(--kit-space-3) 0;
    padding-inline-start: var(--kit-space-2);
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
    border-inline-start: 3px solid transparent;
  }
  .kit-inbox__item:focus {
    outline: none;
  }
  .kit-inbox__item:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-inbox__item--unread {
    border-inline-start-color: var(--kit-color-accent);
  }
  .kit-inbox :global(.kit-inbox__tone) {
    margin-block-start: 0.2rem;
  }
  .kit-inbox :global(.kit-inbox__tone--info) {
    color: var(--kit-color-info);
  }
  .kit-inbox :global(.kit-inbox__tone--success) {
    color: var(--kit-color-success);
  }
  .kit-inbox :global(.kit-inbox__tone--warning) {
    color: var(--kit-color-warning);
  }
  .kit-inbox :global(.kit-inbox__tone--error) {
    color: var(--kit-color-error);
  }
  .kit-inbox__body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .kit-inbox__name {
    font-weight: var(--kit-font-weight-strong);
  }
  a.kit-inbox__name {
    color: var(--kit-color-link, var(--kit-color-accent));
  }
  a.kit-inbox__name:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
    border-radius: var(--kit-radius-small);
  }
  .kit-inbox__text {
    color: var(--kit-color-text);
  }
  .kit-inbox__side {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: flex-end;
    gap: var(--kit-space-2);
  }
  .kit-inbox__meta {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--kit-space-2);
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-inbox__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--kit-space-2);
  }
  .kit-inbox__unread {
    color: var(--kit-color-link, var(--kit-color-accent));
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-inbox__refusal {
    flex-basis: 100%;
    margin: 0;
    color: var(--kit-color-error);
  }
  .kit-inbox :global(.kit-inbox__feedback--in-item .kit-feedback__error) {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (max-width: 30rem) {
    .kit-inbox__side {
      flex-basis: 100%;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
    }
    .kit-inbox__side--removable {
      flex-wrap: wrap;
    }
    .kit-inbox__side--removable .kit-inbox__actions {
      margin-inline-start: auto;
    }
  }
  @media (forced-colors: active) {
    .kit-inbox__item--unread {
      border-inline-start-color: Highlight;
    }
  }
</style>
