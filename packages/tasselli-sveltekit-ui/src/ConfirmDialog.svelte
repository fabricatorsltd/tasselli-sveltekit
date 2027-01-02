<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { actionConfirmationVerifyPath, activation, isSkipKey, type ConfirmDialogProps, type ConfirmTriggerProps, type ActivationSource } from './confirm.js';
  import { confirmationError, createConfirmation, phraseGiven } from '@tasselli/ui-core/confirmation';
  import { isolate } from '@tasselli/ui-core/isolate';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import Field from './Field.svelte';

  // Wraps the trigger and the action it confirms. A plain press opens the dialog. With `shiftSkip`, Shift+click and
  // Shift+Enter or Shift+Space on the trigger run the action at once, unless the action needs a step-up or the
  // person must type a phrase. A failure is never silent: a step-up refusal goes to the step-up handler, anything
  // else (and a refusal nobody handled) opens the dialog with the message.
  //
  // With `confirmable` (Tasselli 0.34 action confirmation) opening the dialog runs the action: the host answers a write
  // without a ticket with a challenge and no effect, and the dialog shows what the challenge says. Confirm verifies it
  // and runs the action again, which the BFF sends with the ticket. Without the host's capability the dialog is the
  // classic one.
  //
  // What the dialog asks and what may run is in `core/confirmation.ts`; here are the drawing, the focus and the presses.
  let {
    title,
    description,
    action,
    label,
    confirmLabel,
    cancelLabel,
    tone = 'neutral',
    triggerTone = 'neutral',
    requiresStepUp = false,
    stepUp,
    isStepUp,
    onDone,
    onError,
    hint,
    disabled = false,
    open = $bindable(false),
    returnFocus,
    trigger,
    children,
    class: className,
    dialogClass,
    shiftSkip,
    typed,
    confirmable = false,
    resume,
    resumeKey,
    item,
    verify = actionConfirmationVerifyPath,
    client,
  }: ConfirmDialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  let hintHidden = $state(false);
  let pointerType: string | undefined;
  let consumedKey: string | undefined;
  // Enter or Space pressed on the trigger and not released yet: the dialog it opens ignores the click it may still cause.
  let heldKey: string | undefined;
  let body = $state<HTMLElement>();

  // Getters, so the flow reads each prop when it needs it.
  const confirmation = createConfirmation({
    t: ui.t,
    get open() {
      return open;
    },
    set open(value) {
      open = value;
    },
    // The item, or without one the words.
    get question() {
      return JSON.stringify(item === undefined ? [title, description, typed?.phrase, resumeKey] : { item });
    },
    get action() {
      return action;
    },
    get typed() {
      return typed;
    },
    get confirmable() {
      return confirmable;
    },
    get resume() {
      return resume;
    },
    get resumeKey() {
      return resumeKey;
    },
    get verify() {
      return verify;
    },
    // The prop, else the provider's, as the ceremony components take it.
    get client() {
      return client ?? ui.client;
    },
    get stepUp() {
      return stepUp ?? ui.stepUp;
    },
    get isStepUp() {
      return isStepUp;
    },
    get onDone() {
      return onDone;
    },
    get onError() {
      return onError;
    },
    shown: (what) => void (what === 'challenge' ? focusChallenge() : focusCancel()),
  });
  let asks = $state.raw(confirmation.current());
  confirmation.subscribe((next) => (asks = next));

  // A typed confirmation is never skipped, whatever a JavaScript caller passes; neither is a confirmable one.
  const skipping = $derived(shiftSkip === true && !typed && !confirmable);
  const hintShown = $derived(skipping && !requiresStepUp);
  const hintText = $derived(hint ?? ui.t('kit.confirm.shift_skip'));
  const typedOk = $derived(phraseGiven(asks, typed));
  const errorText = $derived(confirmationError(ui, asks));
  // The resource's name comes from the host and may carry bidi controls: it is isolated, and a blank one is left out.
  const targetText = $derived.by(() => {
    const { challenge } = asks;
    if (!challenge) return '';
    const name = challenge.resource.displayName.trim() === '' ? undefined : isolate(challenge.resource.displayName);
    if (name === undefined) return challenge.count > 1 ? ui.t('kit.confirm.action_target_count', { count: challenge.count }) : '';
    return challenge.count > 1 ? ui.t('kit.confirm.action_target_more', { name, count: challenge.count - 1 }) : ui.t('kit.confirm.action_target', { name });
  });

  // A name inside the product's sentence may come from anyone. An embedding or an override there would reorder the words
  // around it: they go from the title, the description and the label, while the product's own isolates stay. The phrase is
  // wholly from outside, so it is shown isolated unless it is plain printable ASCII, which cannot reorder anything.
  const sentence = (text: string) => text.replace(/[\u202a-\u202e]/g, '');
  const phraseShown = (text: string) => (/^[\x20-\x7e]*$/.test(text) ? text : isolate(text));

  export function show() {
    begin();
  }

  function begin() {
    consumedKey = undefined;
    confirmation.begin();
  }

  function press(source: ActivationSource, shiftKey: boolean, type?: string) {
    if (disabled || asks.pending) return;
    const result = activation({ shiftSkip: skipping, typed: !!typed, requiresStepUp, shiftKey, source, pointerType: type });
    if (result === 'run') confirmation.skip();
    else begin();
  }

  // Confirm is gone, and it may have held focus: Cancel is what is left.
  async function focusCancel() {
    await tick();
    body?.closest('dialog')?.querySelector<HTMLElement>('[data-kit-cancel]')?.focus();
  }

  async function focusChallenge() {
    await tick();
    // A destructive Confirm never takes focus by itself: an Enter pressed as the challenge arrives would run it. The text
    // of the challenge takes it, so a screen reader reads what is affected, else Cancel.
    const field = body?.querySelector<HTMLElement>('[data-kit-initial]');
    const text = tone === 'danger' ? body?.querySelector<HTMLElement>('[data-kit-challenge]') : undefined;
    const target = field ?? text ?? body?.closest('dialog')?.querySelector<HTMLElement>(tone === 'danger' ? '[data-kit-cancel]' : '[data-kit-confirm]');
    target?.focus();
  }

  // Opening a confirmable dialog (by a press, `show()` or the bound `open`) asks the action for its challenge once;
  // closing puts the dialog back to its classic state.
  $effect(() => {
    if (!open) {
      untrack(confirmation.closed);
      return;
    }
    // Read here: a dialog that becomes confirmable while it is open asks then.
    void confirmable;
    untrack(confirmation.opened);
  });

  // Back from a provider verification this dialog began (`resume`).
  onMount(() => {
    void confirmation.returned();
    return () => confirmation.destroy();
  });

  const triggerProps = $derived<ConfirmTriggerProps>({
    type: 'button',
    disabled,
    'aria-haspopup': 'dialog',
    'aria-busy': asks.pending || undefined,
    'aria-describedby': hintShown ? `${id}-hint` : undefined,
    title: undefined,
    onpointerdown: (event) => {
      pointerType = event.pointerType;
      consumedKey = undefined;
    },
    onclick: (event) => {
      // The click a browser makes from a key press we already handled (Space acts on keyup) is not a second press.
      if (consumedKey && event.detail === 0) {
        event.preventDefault();
        return;
      }
      const type = pointerType;
      pointerType = undefined;
      const source: ActivationSource = event.detail === 0 ? 'keyboard' : 'pointer';
      // A click a script dispatches is never a skip.
      const shiftKey = event.shiftKey && event.isTrusted;
      // The second click of a Shift double click is not a second skip.
      if (event.detail > 1 && activation({ shiftSkip: skipping, typed: !!typed, requiresStepUp, shiftKey, source, pointerType: type }) === 'run') return;
      press(source, shiftKey, type);
    },
    onblur: () => {
      // A key released after focus left never reaches the trigger's keyup.
      consumedKey = undefined;
      // Focus that leaves for anything but the dialog this press opened ends the hold as well.
      if (!open) heldKey = undefined;
    },
    onkeydown: (event) => {
      if (event.key === 'Escape') hintHidden = true;
      if (event.key === 'Enter' || event.key === ' ') {
        // A held key repeats: only its first press counts, so it cannot open, confirm and reopen in a loop.
        if (event.repeat) {
          event.preventDefault();
          return;
        }
        heldKey = event.key;
      }
      if (!isSkipKey(event)) return;
      // The browser's own activation could be a click without Shift (Safari), so a skip is decided here.
      if (activation({ shiftSkip: skipping, typed: !!typed, requiresStepUp, shiftKey: true, source: 'keyboard' }) !== 'run') return;
      event.preventDefault();
      // A key event a script dispatches is never a skip: it opens the dialog, as a plain press would.
      if (!event.isTrusted) {
        press('keyboard', false);
        return;
      }
      if (event.repeat || consumedKey) return;
      consumedKey = event.key;
      press('keyboard', true);
    },
    onkeyup: (event) => {
      if (event.key === heldKey) heldKey = undefined;
      if (consumedKey === undefined || event.key !== consumedKey) return;
      event.preventDefault();
      // An engine that still sends the activation click does so right after this handler returns, in the same task.
      setTimeout(() => (consumedKey = undefined));
    },
  });

  // A closed dialog has no click to guard against.
  $effect(() => {
    if (!open) heldKey = undefined;
  });

  const initial = $derived(typed ? undefined : tone === 'danger' ? '[data-kit-cancel]' : '[data-kit-confirm]');
  const typedField = $derived(asks.mode === 'challenge' ? (asks.challenge?.phrase ? { label: ui.t('kit.confirm.typed_label', { phrase: isolate(asks.challenge.phrase.text) }) } : undefined) : typed ? { label: typed.label === undefined ? ui.t('kit.confirm.typed_label', { phrase: phraseShown(typed.phrase) }) : sentence(typed.label) } : undefined);
  // The error is described first, as before; in a confirmable challenge the target and a fresh-challenge notice follow, so a
  // screen reader announces what the action affects and why it asks again when the dialog speaks.
  const describedby = $derived([`${id}-error`, ...(asks.mode === 'challenge' && asks.challenge ? [targetText ? `${id}-target` : undefined, asks.notice ? `${id}-notice` : undefined] : [])].filter(Boolean).join(' '));
  const statusText = $derived(asks.pending ? (asks.mode === 'asking' ? ui.t('kit.confirm.action_checking') : ui.t('kit.confirm.working')) : '');

  function confirmPressed(event: MouseEvent) {
    // Confirm takes a press that started in the dialog, not the click of a key still held from the trigger.
    if (event.detail === 0 && heldKey !== undefined) return;
    // Nor the second click of a double click on whatever opened it, which lands here before the question was read.
    if (event.detail > 1) return;
    confirmation.confirm();
  }

  function enter(event: KeyboardEvent) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) confirmation.confirm();
  }
</script>

<!-- The wrapper only resets the hint's Escape dismissal when the pointer or focus leaves; it is not a control. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<span class={['kit-confirm', className]} onpointerleave={() => (hintHidden = false)} onfocusout={() => (hintHidden = false)}>
  {#if trigger}
    {@render trigger(triggerProps)}
  {:else if label !== undefined}
    <Button {...triggerProps} tone={triggerTone}>{label}</Button>
  {/if}
  {#if hintShown}
    <span id="{id}-hint" class={['kit-confirm__hint', hintHidden && 'kit-confirm__hint--hidden']}>{hintText}</span>
  {/if}
</span>

<!-- Capture phase: a keyup that a handler inside the page stops still ends the hold. Any other key pressed ends it too. -->
<svelte:window
  onkeyupcapture={(event) => event.key === heldKey && (heldKey = undefined)}
  onkeydowncapture={(event) => !event.repeat && event.key !== heldKey && (heldKey = undefined)}
  onblur={() => (heldKey = undefined)}
/>

<Dialog bind:open title={sentence(title)} description={description === undefined ? undefined : sentence(description)} {describedby} role="alertdialog" dismissible={!asks.pending} closeButton={!asks.pending} initialFocus={initial} {returnFocus} class={dialogClass}>
  <div bind:this={body}>
    {#if asks.mode === 'challenge' && asks.challenge}
      {#if targetText}<p id="{id}-target" class="kit-confirm__target" tabindex="-1" data-kit-challenge aria-describedby={asks.notice ? `${id}-notice` : undefined}>{targetText}</p>{/if}
      {#if asks.notice}<p id="{id}-notice" class="kit-confirm__notice" tabindex="-1" data-kit-challenge>{asks.notice}</p>{/if}
    {/if}
    {#if typedField}
      <Field label={typedField.label} name="{id}-typed" bind:value={() => asks.phrase, confirmation.type} autocomplete="off" autocapitalize="off" spellcheck={false} data-kit-initial onkeydown={enter} />
    {/if}
    {#if children}{@render children()}{/if}
  </div>
  <p id="{id}-error" class="kit-confirm__error" role="alert">{errorText}</p>
  <p class="kit-confirm__status" role="status">{statusText}</p>
  {#snippet footer()}
    <Button data-kit-cancel aria-disabled={asks.pending} onclick={() => !asks.pending && (open = false)}>{cancelLabel ?? ui.t('kit.confirm.cancel')}</Button>
    {#if asks.mode !== 'failed'}
      <Button data-kit-confirm tone={tone === 'danger' ? 'danger' : 'primary'} aria-disabled={asks.pending || !typedOk || asks.mode === 'asking'} onclick={confirmPressed}>{confirmLabel ?? ui.t('kit.confirm.confirm')}</Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .kit-confirm {
    position: relative;
    display: inline-block;
  }
  .kit-confirm__hint {
    position: absolute;
    z-index: 1;
    inset-block-start: 100%;
    inset-inline-start: 0;
    margin-block-start: var(--kit-space-1);
    padding: var(--kit-space-1) var(--kit-space-2);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius-small);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size-small);
    line-height: var(--kit-line-height);
    inline-size: max-content;
    max-inline-size: min(16rem, calc(100vw - 2 * var(--kit-space-4)));
    overflow-wrap: anywhere;
    box-shadow: var(--kit-shadow-raised);
    visibility: hidden;
    opacity: 0;
    transition:
      opacity var(--kit-duration) var(--kit-easing),
      visibility var(--kit-duration) var(--kit-easing);
  }
  /* Shown to a keyboard (focus-visible) and to a pointer that hovers; a touch-only device has no Shift to hold. */
  .kit-confirm:has(:global(:focus-visible)) > .kit-confirm__hint:not(.kit-confirm__hint--hidden) {
    visibility: visible;
    opacity: 1;
  }
  @media (hover: hover) {
    .kit-confirm:hover > .kit-confirm__hint:not(.kit-confirm__hint--hidden) {
      visibility: visible;
      opacity: 1;
    }
  }
  .kit-confirm__target {
    margin: 0 0 var(--kit-space-3);
    font-weight: var(--kit-font-weight-strong);
    overflow-wrap: anywhere;
  }
  .kit-confirm__notice {
    margin: 0 0 var(--kit-space-3);
    color: var(--kit-color-text-muted);
  }
  .kit-confirm__target:focus,
  .kit-confirm__notice:focus {
    outline: none;
  }
  .kit-confirm__error {
    margin: var(--kit-space-3) 0 0;
    color: var(--kit-color-error);
  }
  /* An empty live region stays in the accessibility tree, so the text that arrives later is announced. */
  .kit-confirm__error:empty,
  .kit-confirm__status:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .kit-confirm__status {
    margin: var(--kit-space-3) 0 0;
    color: var(--kit-color-text-muted);
  }
</style>
