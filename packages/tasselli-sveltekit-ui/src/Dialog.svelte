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
    describedby,
    role = 'dialog',
    dismissible = true,
    closeButton,
    initialFocus,
    returnFocus,
    onclose,
    oncancel,
    children,
    footer,
    header,
    class: className,
  }: DialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  let element = $state<HTMLDialogElement>();
  let body = $state<HTMLElement>();
  // The body overflows and nothing in it scrolls it from the keyboard: it takes the focus itself.
  let scrolls = $state(false);
  let previous: Element | null = null;
  // Set by whatever asked to close; a close nobody asked for (a form with method=dialog) is `native`.
  let reason: DialogCloseReason | undefined;
  let backdropPress = false;

  const showClose = $derived(closeButton ?? dismissible);
  const describedbyIds = $derived([description ? `${id}-description` : undefined, describedby].filter(Boolean).join(' ') || undefined);

  export function show() {
    open = true;
  }

  export function close() {
    open = false;
  }

  function present() {
    if (!element || element.open) return;
    previous = element.ownerDocument.activeElement;
    reason = undefined;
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
    // Not the notice of the session's end, which can be above the body: a person who opens a dialog starts with the dialog.
    const items = tabbables(dialog).filter((item) => item !== body && !item.closest('[data-session-end]'));
    const within = (part: string) => items.find((item) => dialog.querySelector(part)?.contains(item));
    target ??= within('[data-kit-body]') ?? within('[data-kit-footer]') ?? items[0];
    (target ?? dialog).focus();
  }

  // The prop and the element agree: opening sets the element, and any closing (Escape, a button, the prop) sets the prop.
  $effect(() => {
    if (!element) return;
    if (open) present();
    else dismiss('method');
  });

  function measure() {
    // Not under the person who is reading: without its tabindex the body would lose the focus. Its blur measures again.
    if (!body || body.ownerDocument.activeElement === body) return;
    const overflows = body.scrollHeight > body.clientHeight + 1 || body.scrollWidth > body.clientWidth + 1;
    scrolls = overflows && !tabbables(body).some(leavesArrows);
  }

  // A focused link or button leaves the arrow keys to the scroll; a field, a list and a radio group use them.
  function leavesArrows(item: HTMLElement): boolean {
    if (item instanceof HTMLInputElement) return ['button', 'submit', 'reset', 'image', 'checkbox', 'file'].includes(item.type);
    return !item.isContentEditable && !['select', 'textarea', 'audio', 'video'].includes(item.localName);
  }

  // Follows the size of the body and of what is in it, and its content.
  $effect(() => {
    if (!open || !body || typeof ResizeObserver === 'undefined') {
      scrolls = false;
      return;
    }
    const target = body;
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      for (const item of [target, ...target.children]) sizes.observe(item);
    };
    const content = new MutationObserver((changes) => {
      if (changes.some((change) => change.type === 'childList' && change.target === target)) watch();
      measure();
    });
    watch();
    content.observe(target, { childList: true, subtree: true, characterData: true, attributes: true });
    return () => {
      sizes.disconnect();
      content.disconnect();
    };
  });

  function closed() {
    // The `close` event of an earlier closing can arrive after the dialog was opened again: that one is still open.
    if (element?.open) return;
    const why = reason ?? 'native';
    reason = undefined;
    if (open) open = false;
    restoreFocus(previous, returnFocus);
    previous = null;
    onclose?.(why);
  }

  function cancelled(event: Event) {
    oncancel?.(event);
    if (!dismissible || event.defaultPrevented) {
      event.preventDefault();
      return;
    }
    reason ??= 'escape';
    // The browser closes the element right after this event; the prop follows at once, not when `close` arrives.
    if (open) open = false;
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && !dismissible) event.preventDefault();
    else if (event.repeat && (event.key === 'Enter' || event.key === ' ') && pressable(event.target)) event.preventDefault();
    else if (element) wrapTab(event, element);
  }

  // A held Enter or Space repeats; on a button only the first press counts. Text entry keeps its own repeat.
  function pressable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.localName === 'button' || target.localName === 'a' || target.localName === 'summary') return true;
    if (target instanceof HTMLInputElement) return ['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(target.type);
    return ['button', 'link', 'checkbox', 'radio', 'switch', 'menuitem', 'tab', 'option'].includes(target.getAttribute('role') ?? '');
  }

  function press(event: PointerEvent) {
    backdropPress = event.target === element;
  }

  function click(event: MouseEvent) {
    // The second click of a double click on whatever opened the dialog lands on the backdrop: it is not a dismissal.
    if (dismissible && backdropPress && event.target === element && event.detail < 2) dismiss('backdrop');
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
  aria-describedby={describedbyIds}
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
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={body}
    class="kit-dialog__body"
    data-kit-body
    tabindex={scrolls ? 0 : undefined}
    role={scrolls ? 'group' : undefined}
    aria-labelledby={scrolls ? `${id}-title` : undefined}
    onblur={() => queueMicrotask(measure)}
  >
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
    border-radius: var(--kit-dialog-radius, var(--kit-radius));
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
    min-width: var(--kit-control-height-small);
    padding: 0;
  }
  .kit-dialog__body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: var(--kit-space-3) var(--kit-space-5) var(--kit-space-4);
  }
  .kit-dialog__body:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: calc(-1 * var(--kit-focus-width));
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
