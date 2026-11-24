<script lang="ts">
  import './theme.css';
  import { getUiContext } from './context.js';
  import { activation, isSkipKey, phraseMatches, runAction, type ConfirmDialogProps, type ConfirmTriggerProps, type ActivationSource } from './confirm.js';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import Field from './Field.svelte';

  // Wraps the trigger and the action it confirms. A plain press opens the dialog. With `shiftSkip`, Shift+click and
  // Shift+Enter or Shift+Space on the trigger run the action at once, unless the action needs a step-up or the
  // person must type a phrase. A failure is never silent: a step-up refusal goes to the step-up handler, anything
  // else (and a refusal nobody handled) opens the dialog with the message.
  let {
    title,
    description,
    action,
    label,
    confirmLabel,
    cancelLabel,
    tone = 'neutral',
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
  }: ConfirmDialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  let pending = $state(false);
  let failure = $state<{ error: unknown } | undefined>();
  let phrase = $state('');
  let hintHidden = $state(false);
  let pointerType: string | undefined;
  let consumedKey: string | undefined;
  // Enter or Space pressed on the trigger and not released yet: the dialog it opens ignores the click it may still cause.
  let heldKey: string | undefined;

  // A typed confirmation is never skipped, whatever a JavaScript caller passes.
  const skipping = $derived(shiftSkip === true && !typed);
  const hintShown = $derived(skipping && !requiresStepUp);
  const hintText = $derived(hint ?? ui.t('kit.confirm.shift_skip'));
  const typedOk = $derived(!typed || phraseMatches(typed, phrase));
  const errorText = $derived(failure ? ui.errorMessage(failure.error) : '');

  export function show() {
    begin();
  }

  function begin() {
    consumedKey = undefined;
    failure = undefined;
    phrase = '';
    open = true;
  }

  function press(source: ActivationSource, shiftKey: boolean, type?: string) {
    if (disabled || pending) return;
    const result = activation({ shiftSkip: skipping, typed: !!typed, requiresStepUp, shiftKey, source, pointerType: type });
    if (result === 'run') void execute(false);
    else begin();
  }

  async function execute(fromDialog: boolean) {
    if (pending) return;
    pending = true;
    failure = undefined;
    const outcome = await runAction(action, { isStepUp, stepUp: stepUp ?? ui.stepUp });
    pending = false;
    if (outcome.status === 'done') {
      open = false;
      onDone?.(outcome.value);
      return;
    }
    const handled = !outcome.stepUp && onError !== undefined;
    if (handled) onError(outcome.error);
    // The person sees what happened: inside the open dialog, or in the dialog this opens after a skip.
    if (fromDialog || !handled) {
      failure = { error: outcome.error };
      open = true;
    }
  }

  const triggerProps = $derived<ConfirmTriggerProps>({
    type: 'button',
    disabled,
    'aria-haspopup': 'dialog',
    'aria-busy': pending || undefined,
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
</script>

<!-- The wrapper only resets the hint's Escape dismissal when the pointer or focus leaves; it is not a control. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<span class={['kit-confirm', className]} onpointerleave={() => (hintHidden = false)} onfocusout={() => (hintHidden = false)}>
  {#if trigger}
    {@render trigger(triggerProps)}
  {:else if label !== undefined}
    <Button {...triggerProps}>{label}</Button>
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

<Dialog bind:open {title} {description} describedby="{id}-error" role="alertdialog" dismissible={!pending} closeButton={!pending} initialFocus={initial} {returnFocus} class={dialogClass}>
  {#if typed}
    <Field
      label={typed.label ?? ui.t('kit.confirm.typed_label', { phrase: typed.phrase })}
      name="{id}-typed"
      bind:value={phrase}
      autocomplete="off"
      autocapitalize="off"
      spellcheck={false}
      data-kit-initial
      onkeydown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (typedOk && !event.repeat) void execute(true);
        }
      }}
    />
  {/if}
  {#if children}{@render children()}{/if}
  <p id="{id}-error" class="kit-confirm__error" role="alert">{errorText}</p>
  <p class="kit-confirm__status" role="status">{pending ? ui.t('kit.confirm.working') : ''}</p>
  {#snippet footer()}
    <Button data-kit-cancel aria-disabled={pending} onclick={() => !pending && (open = false)}>{cancelLabel ?? ui.t('kit.confirm.cancel')}</Button>
    <Button
      data-kit-confirm
      tone={tone === 'danger' ? 'danger' : 'primary'}
      aria-disabled={pending || !typedOk}
      onclick={(event: MouseEvent) => {
        // Confirm takes a press that started in the dialog, not the click of a key still held from the trigger.
        if (event.detail === 0 && heldKey !== undefined) return;
        if (typedOk) void execute(true);
      }}
    >{confirmLabel ?? ui.t('kit.confirm.confirm')}</Button>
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
