<script lang="ts">
  import './theme.css';
  import { onMount, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { PausableTimer, toastDismissible, toastShouldPause, type ToastRecord } from './toast.js';
  import Button from './Button.svelte';
  import Icon from './Icon.svelte';
  import type { ToastProps } from './props.js';

  // The host of a toaster's message, mounted once near the root. Two live regions stay in the page (polite and
  // assertive) so a message is announced when it appears. The deadline pauses while the pointer is over the toast or
  // focus is inside it, Escape and the dismiss button close it. A message with an action has no deadline by default
  // (the toaster sets its duration to 0), so it stays until it is replaced or dismissed.
  let { toaster: own, class: className }: ToastProps = $props();

  const ui = getUiContext();
  const toaster = $derived(own ?? ui.toaster);
  let record = $state<ToastRecord | undefined>();
  let region = $state<HTMLElement>();
  const timer = new PausableTimer();
  let hovered = false;
  let focusWithin = false;
  let before: HTMLElement | undefined;

  $effect(() => {
    const source = toaster;
    record = source?.current();
    const stop = source?.subscribe(() => (record = source.current()));
    return () => {
      stop?.();
      timer.cancel();
    };
  });

  // Only a new message restarts the deadline.
  $effect(() => {
    const shown = record;
    timer.cancel();
    if (!shown || shown.duration <= 0) return;
    const source = untrack(() => toaster);
    timer.start(shown.duration, () => source?.clear(shown.serial));
    untrack(() => {
      hovered = !!region?.querySelector(':hover');
      focusWithin = !!region?.contains(region.ownerDocument.activeElement);
      if (toastShouldPause(hovered, focusWithin)) timer.pause();
    });
  });

  onMount(() => () => timer.cancel());

  function sync() {
    if (toastShouldPause(hovered, focusWithin)) timer.pause();
    else timer.resume();
  }

  function close() {
    const shown = record;
    const restore = shown?.restoreFocus;
    const back = before;
    const owned = !!region?.contains(region.ownerDocument.activeElement);
    toaster?.dismiss();
    focusWithin = false;
    before = undefined;
    if (!owned) return;
    if (restore) restore();
    else if (back?.isConnected) back.focus();
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !toastDismissible(record)) return;
    event.preventDefault();
    close();
  }

  function focusin(event: FocusEvent) {
    const from = event.relatedTarget;
    if (!focusWithin && from instanceof HTMLElement && !region?.contains(from)) before = from;
    focusWithin = true;
    sync();
  }

  function focusout(event: FocusEvent) {
    if (region?.contains(event.relatedTarget as Node | null)) return;
    focusWithin = false;
    sync();
  }
</script>

{#snippet message(shown: ToastRecord)}
  <div class="kit-toast">
    <Icon name={shown.kind === 'alert' ? 'error' : 'info'} class="kit-toast__icon" />
    <span class="kit-toast__text">{shown.text}</span>
    {#if shown.action}
      {@const action = shown.action}
      <Button small aria-disabled={action.pending || undefined} onclick={() => !action.pending && action.run()}>{action.label}</Button>
    {/if}
    {#if toastDismissible(shown)}
      <Button small class="kit-toast__dismiss" aria-label={ui.t('kit.toast.dismiss')} onclick={close}><Icon name="close" /></Button>
    {/if}
  </div>
{/snippet}

<!-- A landmark, so that a toast outside the page's main is found with the other parts of the page. Its role never changes:
     the live regions inside announce only while what is around them stays the same. -->
<!-- The region handles pointer, focus and Escape for the toast inside it; it is not itself a control. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={region}
  class={['kit-toast-region', className]}
  role="region"
  aria-label={ui.t('kit.toast.region')}
  onmouseenter={() => {
    hovered = true;
    sync();
  }}
  onmouseleave={() => {
    hovered = false;
    sync();
  }}
  onfocusin={focusin}
  onfocusout={focusout}
  onkeydown={keydown}
>
  <div role="status" aria-live="polite" aria-atomic="true">
    {#key record?.serial}{#if record && record.kind === 'status'}{@render message(record)}{/if}{/key}
  </div>
  <div role="alert" aria-live="assertive" aria-atomic="true">
    {#key record?.serial}{#if record && record.kind === 'alert'}{@render message(record)}{/if}{/key}
  </div>
</div>

<style>
  .kit-toast-region {
    position: fixed;
    z-index: var(--kit-z-toast);
    inset-block-end: var(--kit-space-4);
    inset-inline: var(--kit-space-4);
    display: flex;
    flex-direction: column;
    align-items: center;
    pointer-events: none;
  }
  .kit-toast-region > div {
    width: min(var(--kit-toast-width), 100%);
  }
  .kit-toast {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: var(--kit-space-3);
    padding: var(--kit-space-3) var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    box-shadow: var(--kit-shadow-raised);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    animation: kit-toast-in var(--kit-duration) var(--kit-easing);
  }
  :global(.kit-toast__icon) {
    flex: none;
    font-size: 1.25em;
  }
  .kit-toast__text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  :global(.kit-toast__dismiss) {
    flex: none;
    min-width: var(--kit-control-height-small);
    padding: 0;
  }
  @keyframes kit-toast-in {
    from {
      opacity: 0;
      transform: translateY(0.5rem);
    }
  }
  @media (forced-colors: active) {
    .kit-toast {
      border-color: CanvasText;
    }
  }
</style>
