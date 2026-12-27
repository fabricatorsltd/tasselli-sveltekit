<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { getUiContext, type StepUpHandler } from './context.js';
  import { actionConfirmationVerifyPath, activation, challengeNoticeKeys, confirmsActions, isSkipKey, phraseMatches, runAction, sendConfirmable, stepUpFor, type ConfirmableOutcome, type ConfirmDialogProps, type ConfirmTriggerProps, type ActivationSource } from './confirm.js';
  import { ceremonyErrorMessage, errorCode, reauthenticationRefusal, type ActionChallenge } from './ceremony.js';
  import { isolate } from './isolate.js';
  import { completeProviderVerification, hasProviderReturn, takeProviderReturn } from './stepup.js';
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
    confirmable = false,
    resume,
    resumeKey,
    item,
    verify = actionConfirmationVerifyPath,
    client,
  }: ConfirmDialogProps = $props();

  const ui = getUiContext();
  // The confirmable flow's client: the prop, else the provider's, as the ceremony components take it.
  const api = $derived(client ?? ui.client);
  const id = $props.id();
  let pending = $state(false);
  let failure = $state<{ error: unknown } | undefined>();
  let phrase = $state('');
  // Set when what the dialog asks changed while the person verified: nothing ran, and they are asked again.
  let moved = $state(false);
  // Counts the closings, so a verification that outlives its opening runs nothing.
  let closings = 0;
  let hintHidden = $state(false);
  let pointerType: string | undefined;
  let consumedKey: string | undefined;
  // Enter or Space pressed on the trigger and not released yet: the dialog it opens ignores the click it may still cause.
  let heldKey: string | undefined;

  // The confirmable flow: `asking` while the capability is read and the action runs, `challenge` while the host's
  // challenge waits for the person, `failed` when nothing can be confirmed, `classic` as for any other dialog.
  let mode = $state<'classic' | 'asking' | 'challenge' | 'failed'>('classic');
  let challenge = $state<ActionChallenge | undefined>();
  let notice = $state('');
  // Set once the page came back from a provider verification: it has no body of its own to send, so the BFF's held write
  // is sent again by `resume`, under the request id of the first send.
  let resumedFrom: string | undefined;
  let asked = false;
  let destroyed = false;
  let body = $state<HTMLElement>();

  // A typed confirmation is never skipped, whatever a JavaScript caller passes; neither is a confirmable one.
  const skipping = $derived(shiftSkip === true && !typed && !confirmable);
  const hintShown = $derived(skipping && !requiresStepUp);
  const hintText = $derived(hint ?? ui.t('kit.confirm.shift_skip'));
  const typedOk = $derived(mode === 'challenge' ? !challenge?.phrase || phraseMatches({ phrase: challenge.phrase.text, caseSensitive: challenge.phrase.caseSensitive }, phrase) : !typed || phraseMatches(typed, phrase));
  const errorText = $derived(moved ? ui.t('kit.confirm.action_notice_changed') : failure ? ceremonyErrorMessage(ui, failure.error) : '');
  // What the person is asked about: the item, or without one the words. The action reads the page when it runs, so it runs only
  // for what the dialog opened with, also after a step-up.
  const question = () => JSON.stringify(item === undefined ? [title, description, typed?.phrase, resumeKey] : { item });
  let opened: string | undefined;
  // The resource's name comes from the host and may carry bidi controls: it is isolated, and a blank one is left out.
  const targetText = $derived.by(() => {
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
    failure = undefined;
    moved = false;
    phrase = '';
    open = true;
  }

  function press(source: ActivationSource, shiftKey: boolean, type?: string) {
    if (disabled || pending) return;
    const result = activation({ shiftSkip: skipping, typed: !!typed, requiresStepUp, shiftKey, source, pointerType: type });
    if (result === 'run') void execute(false);
    else begin();
  }

  // Something else is here now: nothing runs, and the person is asked about that.
  function askAgain() {
    failure = undefined;
    phrase = '';
    moved = true;
    opened = question();
    open = true;
  }

  async function execute(fromDialog: boolean) {
    if (pending) return;
    const asked = question();
    if (fromDialog && opened !== undefined && opened !== asked) return askAgain();
    pending = true;
    failure = undefined;
    moved = false;
    const opening = closings;
    let changed = false;
    let closed = false;
    const handler: StepUpHandler | undefined = stepUp ?? ui.stepUp;
    // The action runs again after a step-up only for what the person confirmed, in the dialog they confirmed it in: one that
    // left the page meanwhile, with its row or with a navigation, asks for nothing any more.
    const again: StepUpHandler | undefined =
      handler &&
      (async (request) => {
        const verified = await handler(request);
        if (verified !== true) return verified;
        closed = destroyed || (fromDialog && closings !== opening);
        changed = !closed && question() !== asked;
        return !closed && !changed;
      });
    // A classic call passes no argument: it is the write the page sends after its own confirmation.
    const outcome = await runAction(() => action(), { isStepUp, stepUp: again });
    pending = false;
    if (closed) return;
    if (changed) return askAgain();
    // The dialog was closed and opened again while this ran: what is on screen now is another question.
    const reopened = open && closings !== opening;
    if (outcome.status === 'done') {
      if (!reopened) open = false;
      onDone?.(outcome.value);
      return;
    }
    const handled = !outcome.stepUp && onError !== undefined;
    if (handled) onError(outcome.error);
    // The person sees what happened: inside the open dialog, or in the dialog this opens after a skip.
    if (!reopened && (fromDialog || !handled)) {
      failure = { error: outcome.error };
      open = true;
    }
  }

  // What a confirmable send came to, for the open dialog.
  function settle(outcome: ConfirmableOutcome, reason?: string) {
    if (destroyed) return;
    pending = false;
    if (outcome.status === 'done' || outcome.status === 'completed') {
      open = false;
      onDone?.(outcome.status === 'done' ? outcome.value : undefined);
      return;
    }
    if (outcome.status === 'challenge') {
      challenge = outcome.challenge;
      mode = 'challenge';
      const shown = outcome.challenge.reason;
      notice = shown === 'required' ? (reason ?? '') : ui.t(challengeNoticeKeys[shown]);
      failure = undefined;
      phrase = '';
      void focusChallenge();
      return;
    }
    mode = 'failed';
    failure = { error: outcome.error };
    onError?.(outcome.error);
    // Confirm is gone, and it may have held focus: Cancel is what is left.
    void tick().then(() => body?.closest('dialog')?.querySelector<HTMLElement>('[data-kit-cancel]')?.focus());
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

  const call = () => (resumedFrom !== undefined && resume !== undefined ? api!.operation(resume, { originalRequestId: resumedFrom }) : action({ confirmable: true }));

  // Opened in confirmable mode: the capability is read from the checked state, then the action runs for its challenge.
  async function ask(reason?: string) {
    pending = true;
    failure = undefined;
    challenge = undefined;
    notice = '';
    mode = 'asking';
    // Without a client the host's capability cannot be read, and a quiet classic dialog would hide that the host's
    // challenge is never used: the dialog fails as a ceremony component without a client does, and nothing is sent.
    if (!api) {
      settle({ status: 'failed', error: new TypeError('ConfirmDialog with confirmable needs a client: pass `client` or give the UiProvider one.') });
      return;
    }
    if (resumedFrom === undefined) {
      let can = false;
      try {
        can = confirmsActions(await api.state());
      } catch (error) {
        if (destroyed) return;
        pending = false;
        mode = 'classic';
        failure = { error };
        return;
      }
      if (destroyed) return;
      if (!can) {
        // An older host, or one without the guard: the classic dialog, so no write goes out before a confirmation.
        pending = false;
        mode = 'classic';
        return;
      }
    }
    settle(await sendConfirmable(call), reason);
  }

  // Confirm in a challenge: verify it (a step-up refusal goes to the handler, limited to the methods that meet the
  // assurance), then send the write again for its ticket.
  async function confirmChallenge() {
    const current = challenge;
    if (pending || !current || !api) return;
    pending = true;
    failure = undefined;
    const handler: StepUpHandler | undefined = stepUp ?? ui.stepUp;
    const wrapped = handler && ((request: Parameters<StepUpHandler>[0]) => handler({ ...request, ...stepUpFor(current, resume === undefined ? undefined : { operation: resume, key: resumeKey }) }));
    const client = api;
    const verified = await runAction(() => client.operation(verify, { originalRequestId: current.originalRequestId, ...(current.phrase ? { phrase } : {}) }), { isStepUp, stepUp: wrapped });
    if (destroyed) return;
    if (verified.status === 'failed') {
      const code = errorCode(verified.error);
      // The challenge ended (expired, locked, another binding): the person starts over with a fresh one.
      if (code === 'Authentication.ActionChallengeExpired' || code === 'Bff.ChallengeExpired') {
        resumedFrom = undefined;
        await ask(ui.t('kit.confirm.action_notice_expired'));
        return;
      }
      pending = false;
      failure = { error: verified.stepUp ? Object.assign(new Error('step-up'), { code: 'Bff.StepUpRequired' }) : verified.error };
      if (code === 'Authentication.ActionPhraseMismatch') {
        const left = (verified.error as { params?: Record<string, unknown> }).params?.attemptsLeft;
        if (typeof left === 'number') challenge = { ...current, attemptsLeft: left };
      }
      return;
    }
    settle(await sendConfirmable(call));
  }

  // Opening a confirmable dialog (by a press, `show()` or the bound `open`) asks the action for its challenge once;
  // closing puts the dialog back to its classic state.
  $effect(() => {
    if (!open) {
      closings += 1;
      asked = false;
      opened = undefined;
      // What was typed and what failed belong to this opening, however it closed and however the next one starts.
      untrack(() => {
        phrase = '';
        failure = undefined;
        mode = 'classic';
        challenge = undefined;
        notice = '';
        moved = false;
        resumedFrom = undefined;
      });
      return;
    }
    untrack(() => (opened ??= question()));
    if (!confirmable || asked) return;
    asked = true;
    untrack(() => void ask());
  });

  // Back from a provider verification this dialog began (`resume`): the BFF turns the provider's answer into a held proof,
  // and the held write is sent again for a fresh challenge, which the person confirms with that proof in hand.
  onMount(() => {
    void returned();
    return () => {
      destroyed = true;
    };
  });

  async function returned() {
    const client = api;
    if (!confirmable || resume === undefined || !client) return;
    const mine = (back: Readonly<Record<string, string>>) => back.kind === 'action' && back.operation === resume && back.key === resumeKey;
    if (!hasProviderReturn('resume', mine)) return;
    let state;
    try {
      state = await client.state();
    } catch {
      return;
    }
    if (destroyed) return;
    const back = takeProviderReturn(state.status === 'authenticated' ? state.identity.session.id : undefined, 'resume', mine);
    if (!back?.resume) return;
    asked = true;
    resumedFrom = back.resume.originalRequestId;
    mode = 'asking';
    pending = true;
    open = true;
    // The provider refused (or the person cancelled there): its own code, and nothing to resume.
    const refused = reauthenticationRefusal(state);
    if (refused) {
      settle({ status: 'failed', error: refused });
      return;
    }
    try {
      await completeProviderVerification(client);
    } catch (error) {
      settle({ status: 'failed', error });
      return;
    }
    settle(await sendConfirmable(call));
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
  const typedField = $derived(mode === 'challenge' ? (challenge?.phrase ? { label: ui.t('kit.confirm.typed_label', { phrase: isolate(challenge.phrase.text) }) } : undefined) : typed ? { label: typed.label === undefined ? ui.t('kit.confirm.typed_label', { phrase: phraseShown(typed.phrase) }) : sentence(typed.label) } : undefined);
  // The error is described first, as before; in a confirmable challenge the target and a fresh-challenge notice follow, so a
  // screen reader announces what the action affects and why it asks again when the dialog speaks.
  const describedby = $derived([`${id}-error`, ...(mode === 'challenge' && challenge ? [targetText ? `${id}-target` : undefined, notice ? `${id}-notice` : undefined] : [])].filter(Boolean).join(' '));
  const statusText = $derived(pending ? (mode === 'asking' ? ui.t('kit.confirm.action_checking') : ui.t('kit.confirm.working')) : '');

  function confirmPressed(event: MouseEvent) {
    // Confirm takes a press that started in the dialog, not the click of a key still held from the trigger.
    if (event.detail === 0 && heldKey !== undefined) return;
    // Nor the second click of a double click on whatever opened it, which lands here before the question was read.
    if (event.detail > 1) return;
    if (!typedOk || pending) return;
    if (mode === 'challenge') void confirmChallenge();
    else void execute(true);
  }

  function enter(event: KeyboardEvent) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (typedOk && !event.repeat && !pending) {
      if (mode === 'challenge') void confirmChallenge();
      else void execute(true);
    }
  }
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

<Dialog bind:open title={sentence(title)} description={description === undefined ? undefined : sentence(description)} {describedby} role="alertdialog" dismissible={!pending} closeButton={!pending} initialFocus={initial} {returnFocus} class={dialogClass}>
  <div bind:this={body}>
    {#if mode === 'challenge' && challenge}
      {#if targetText}<p id="{id}-target" class="kit-confirm__target" tabindex="-1" data-kit-challenge aria-describedby={notice ? `${id}-notice` : undefined}>{targetText}</p>{/if}
      {#if notice}<p id="{id}-notice" class="kit-confirm__notice" tabindex="-1" data-kit-challenge>{notice}</p>{/if}
    {/if}
    {#if typedField}
      <Field label={typedField.label} name="{id}-typed" bind:value={phrase} autocomplete="off" autocapitalize="off" spellcheck={false} data-kit-initial onkeydown={enter} />
    {/if}
    {#if children}{@render children()}{/if}
  </div>
  <p id="{id}-error" class="kit-confirm__error" role="alert">{errorText}</p>
  <p class="kit-confirm__status" role="status">{statusText}</p>
  {#snippet footer()}
    <Button data-kit-cancel aria-disabled={pending} onclick={() => !pending && (open = false)}>{cancelLabel ?? ui.t('kit.confirm.cancel')}</Button>
    {#if mode !== 'failed'}
      <Button data-kit-confirm tone={tone === 'danger' ? 'danger' : 'primary'} aria-disabled={pending || !typedOk || mode === 'asking'} onclick={confirmPressed}>{confirmLabel ?? ui.t('kit.confirm.confirm')}</Button>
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
