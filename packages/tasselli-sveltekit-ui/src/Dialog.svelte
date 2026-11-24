<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { restoreFocus, tabbables, wrapTab } from './focus.js';
  import Button from './Button.svelte';
  import Icon from './Icon.svelte';
  import type { DialogCloseReason, DialogProps } from './props.js';

  // A modal dialog on the native <dialog> element: the browser makes the rest of the page inert and handles Escape.
  // This component adds the title and description wiring, the first focus, Tab wrapping, the return of focus and
  // the backdrop click.
  let {
    open = $bindable(false),
    title,
    description,
    role = 'dialog',
    dismissible = true,
    closeButton,
    initialFocus,
    returnFocus,
    onclose,
    children,
    footer,
    header,
    class: className,
  }: DialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  let element = $state<HTMLDialogElement>();
  let previous: Element | null = null;
  // Set by whatever asked to close; a close nobody asked for (a form with method=dialog) is `native`.
  let reason: DialogCloseReason | undefined;
  let backdropPress = false;

  const showClose = $derived(closeButton ?? dismissible);

  export function show() {
    open = true;
  }

  export function close() {
    open = false;
  }

  function present() {
    if (!element || element.open) return;
    previous = element.ownerDocument.activeElement;
    // Without showModal (an old browser) the dialog opens non-modally: still labelled, still closable.
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    void tick().then(focusFirst);
  }

  function dismiss(why: DialogCloseReason) {
    if (!element?.open) return;
    reason ??= why;
    if (typeof element.close === 'function') element.close();
    else {
      element.removeAttribute('open');
      element.dispatchEvent(new Event('close'));
    }
    // The element is closed now but its `close` event is queued: without this a prop set to true right after would be a no-op.
    if (open) open = false;
  }

  function focusFirst() {
    const dialog = element;
    if (!dialog?.open) return;
    let target: HTMLElement | null | undefined;
    if (typeof initialFocus === 'string') target = dialog.querySelector<HTMLElement>(initialFocus);
    else if (typeof initialFocus === 'function') target = initialFocus();
    else target = initialFocus;
    target ??= tabbables(dialog.querySelector('[data-kit-body]') ?? dialog)[0] ?? tabbables(dialog.querySelector('[data-kit-footer]') ?? dialog)[0] ?? tabbables(dialog)[0];
    (target ?? dialog).focus();
  }

  // The prop and the element agree: opening sets the element, and any closing (Escape, a button, the prop) sets the prop.
  $effect(() => {
    if (!element) return;
    if (open) present();
    else dismiss('method');
  });

  function closed() {
    const why = reason ?? 'native';
    reason = undefined;
    if (open) open = false;
    restoreFocus(previous, returnFocus);
    previous = null;
    onclose?.(why);
  }

  function cancelled(event: Event) {
    if (!dismissible) {
      event.preventDefault();
      return;
    }
    reason ??= 'escape';
    // The browser closes the element right after this event; the prop follows at once, not when `close` arrives.
    if (open) open = false;
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && !dismissible) event.preventDefault();
    else if (element) wrapTab(event, element);
  }

  function press(event: PointerEvent) {
    backdropPress = event.target === element;
  }

  function click(event: MouseEvent) {
    if (dismissible && backdropPress && event.target === element) dismiss('backdrop');
    backdropPress = false;
  }
</script>

<!-- The backdrop is part of the dialog element: a click on it is the only way to tell it from the content. Escape is the keyboard way. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog
  bind:this={element}
  class={['kit-dialog', className]}
  {role}
  aria-modal="true"
  aria-labelledby="{id}-title"
  aria-describedby={description ? `${id}-description` : undefined}
  tabindex="-1"
  onclose={closed}
  oncancel={cancelled}
  onkeydown={keydown}
  onpointerdown={press}
  onclick={click}
>
  <header class="kit-dialog__header">
    <h2 id="{id}-title" class="kit-dialog__title">{title}</h2>
    {#if header}{@render header()}{/if}
    {#if showClose}
      <Button small class="kit-dialog__close" aria-label={ui.t('kit.dialog.close')} onclick={() => dismiss('close-button')}><Icon name="close" /></Button>
    {/if}
  </header>
  <div class="kit-dialog__body" data-kit-body>
    {#if description}<p id="{id}-description" class="kit-dialog__description">{description}</p>{/if}
    {#if children}{@render children()}{/if}
  </div>
  {#if footer}<div class="kit-dialog__footer" data-kit-footer>{@render footer()}</div>{/if}
</dialog>

<style>
  .kit-dialog {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), calc(100vw - 2 * var(--kit-space-4)));
    max-height: calc(100dvh - 2 * var(--kit-space-4));
    margin: auto;
    padding: 0;
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    box-shadow: var(--kit-shadow-raised);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
  }
  .kit-dialog[open] {
    display: flex;
    flex-direction: column;
    animation: kit-dialog-in var(--kit-duration) var(--kit-easing);
  }
  .kit-dialog:focus {
    outline: none;
  }
  .kit-dialog::backdrop {
    background: var(--kit-color-backdrop, rgb(0 0 0 / 0.5));
  }
  .kit-dialog__header {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-3);
    padding: var(--kit-space-4) var(--kit-space-5) 0;
  }
  .kit-dialog__title {
    flex: 1;
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  :global(.kit-dialog__close) {
    flex: none;
    min-width: 2rem;
    padding: 0;
  }
  .kit-dialog__body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: var(--kit-space-3) var(--kit-space-5) var(--kit-space-4);
  }
  .kit-dialog__description {
    margin: 0 0 var(--kit-space-3);
    color: var(--kit-color-text-muted);
  }
  .kit-dialog__footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--kit-space-2);
    padding: var(--kit-space-3) var(--kit-space-5) var(--kit-space-4);
    border-top: var(--kit-border-width) solid var(--kit-color-border);
  }
  :global(html:has(.kit-dialog[open])) {
    overflow: hidden;
  }
  @keyframes kit-dialog-in {
    from {
      opacity: 0;
      transform: translateY(0.5rem);
    }
  }
  @media (forced-colors: active) {
    .kit-dialog {
      border-color: CanvasText;
    }
    .kit-dialog__footer {
      border-top-color: CanvasText;
    }
  }
</style>
