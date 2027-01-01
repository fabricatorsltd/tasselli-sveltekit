<script lang="ts">
  import './theme.css';
  import { untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import type { NotificationFeedState } from './notifications.js';
  import Icon from './Icon.svelte';
  import NotificationInbox from './NotificationInbox.svelte';
  import type { NotificationBellProps } from './props.js';

  // A button with the unread count that opens the inbox in a popover below it. A disclosure, not a dialog: the page
  // stays usable, Tab moves from the button into the inbox, Escape and a press outside close it and Escape puts focus
  // back on the button. The count is in the button's name, and a change of it is announced politely.
  let { feed, allowedOrigins, formatInstant, headingLevel = 2, removable, item, open = $bindable(false), class: className }: NotificationBellProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  // The feed's state now, then each change (a new `feed` prop subscribes again).
  let current = $state<NotificationFeedState>(untrack(() => feed.current()));
  let wrapper = $state<HTMLElement>();
  let button = $state<HTMLButtonElement>();
  let announced = $state('');
  // The count last heard, by value (a change of language is no news); the first one is not announced, nor a change
  // while the inbox is open, which says itself what the person did.
  let heard: string | undefined;

  $effect(() => feed.subscribe((next) => (current = next)));
  // Started for as long as the bell is mounted, on the feed it was given (again for a new one).
  $effect(() => {
    const started = feed;
    return untrack(() => started.start());
  });

  const cap = 999;
  const badge = $derived(current.capped || current.unread > cap ? ui.t('kit.notifications.badge_capped', { count: cap }) : String(current.unread));
  const label = $derived.by(() => {
    if (!current.counted || current.unread === 0) return ui.t('kit.notifications.title');
    if (current.capped) return ui.t('kit.notifications.bell_unread_capped', { count: cap });
    return current.unread === 1 ? ui.t('kit.notifications.bell_unread_one', { count: 1 }) : ui.t('kit.notifications.bell_unread_other', { count: current.unread });
  });

  $effect(() => {
    // With no count there is nothing to say, and what was said may be another person's.
    if (!current.counted) {
      announced = '';
      return;
    }
    const text =
      current.unread === 0
        ? ui.t('kit.notifications.announce_none')
        : current.capped
          ? ui.t('kit.notifications.announce_capped', { count: cap })
          : current.unread === 1
            ? ui.t('kit.notifications.announce_one', { count: 1 })
            : ui.t('kit.notifications.announce_other', { count: current.unread });
    const key = `${current.unread}:${current.capped}`;
    if (heard !== undefined && heard !== key && !untrack(() => open)) announced = text;
    heard = key;
  });

  function close(refocus: boolean) {
    if (!open) return;
    open = false;
    if (refocus) button?.focus();
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    close(true);
  }

  function pointerdown(event: PointerEvent) {
    if (open && wrapper && event.target instanceof Node && !wrapper.contains(event.target)) close(false);
  }

  // Focus that leaves the bell for another control closes it; focus that leaves the page does not.
  function focusout(event: FocusEvent) {
    const next = event.relatedTarget;
    if (open && wrapper && next instanceof Node && !wrapper.contains(next)) close(false);
  }
</script>

<svelte:document onpointerdown={pointerdown} />

<div class={['kit-bell', className]} bind:this={wrapper} onkeydown={keydown} onfocusout={focusout} role="presentation">
  <button bind:this={button} type="button" class="kit-bell__button" aria-label={label} aria-expanded={open} aria-controls={open ? `${id}-panel` : undefined} onclick={() => (open = !open)}>
    <Icon name="bell" class="kit-bell__icon" />
    {#if current.counted && current.unread > 0}<span class="kit-bell__badge" aria-hidden="true">{badge}</span>{/if}
  </button>
  <span class="kit-bell__live" role="status">{announced}</span>
  {#if open}
    <div id="{id}-panel" class="kit-bell__panel">
      <NotificationInbox {feed} {allowedOrigins} {formatInstant} {headingLevel} {removable} {item} onFollow={() => close(false)} />
    </div>
  {/if}
</div>

<style>
  .kit-bell {
    position: relative;
    display: inline-block;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-bell__button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--kit-control-height);
    min-height: var(--kit-control-height);
    padding: 0;
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font: inherit;
    font-size: 1.25rem;
    cursor: pointer;
    transition: background-color var(--kit-duration) var(--kit-easing);
  }
  .kit-bell__button:hover {
    background: var(--kit-color-surface-subtle);
  }
  .kit-bell__button:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-bell__badge {
    position: absolute;
    inset-block-start: -0.4rem;
    inset-inline-end: -0.4rem;
    min-width: 1.25rem;
    padding: 0 0.3rem;
    border-radius: 999px;
    background: var(--kit-color-danger);
    color: var(--kit-color-danger-contrast);
    font-size: 0.75rem;
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.25rem;
    text-align: center;
  }
  .kit-bell__panel {
    position: absolute;
    inset-block-start: calc(100% + var(--kit-space-2));
    inset-inline-end: 0;
    z-index: var(--kit-z-toast);
    box-sizing: border-box;
    inline-size: min(var(--kit-dialog-width), calc(100vw - 2 * var(--kit-space-4)));
    max-block-size: min(32rem, 80vh);
    overflow: auto;
    padding: var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    box-shadow: var(--kit-shadow-raised);
  }
  .kit-bell__live:empty,
  .kit-bell__live {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (forced-colors: active) {
    .kit-bell__button {
      border-color: ButtonText;
    }
    .kit-bell__badge {
      border: 1px solid CanvasText;
    }
  }
</style>
