<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { runAction } from './confirm.js';
  import { getUiContext, type StepUpHandler } from './context.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import type { WorkflowActionsProps } from './props.js';
  import { readWorkflowView, type WorkflowTransitionView, type WorkflowView } from './workflows.js';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import Feedback from './Feedback.svelte';
  import WorkflowInput from './WorkflowInput.svelte';

  // The state of one entity and the transitions this person may make, from the view that a route of the product answers.
  // The server decides every move again, so a button here is an offer: one whose conditions are not met stays in the page
  // with the reason, and a move that fails because somebody else moved first reads the view again and says so. Where the
  // person may pass the conditions, the button asks them for a reason in a dialog, and the move carries it.
  let { view = $bindable(), onMove, onReload, item, disabled = false, label, class: className }: WorkflowActionsProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const shown = $derived(readWorkflowView(view));
  const waiting = $derived(shown.transitions.filter((transition) => !transition.allowed));
  // What a move said, and the work under way, belong to the view they were for: another one in its place, of another entity
  // perhaps, shows neither, and an answer that comes after it is dropped.
  interface Note {
    on: unknown;
    status?: string;
    failure?: unknown;
    /** The view on the page is not the one of the entity any more, and it could not be read again. */
    stale?: 'moved' | 'refused' | undefined;
    /** The person verified their identity for a move of what was here before: it was not made. */
    changed?: boolean;
    /** Shown in the dialog that asks for the reason, which stays open. */
    inDialog?: boolean;
  }
  let note = $state.raw<Note>();
  let work = $state.raw<{ on: unknown; key?: string; item?: string | number | undefined; state?: string; asked?: unknown }>();
  const said = $derived(note?.on === view ? note : undefined);
  // With `item` a newer view of the same entity in the same state is not another one: its buttons wait for the move too.
  const isSame = (on: unknown, about: string | number | undefined, state: string | undefined) => on === view || (about !== undefined && item === about && shown.state.key === state);
  const working = $derived(work && isSame(work.on, work.item, work.state) ? work : undefined);
  // The transition whose reason the dialog asks for, and what it was opened on; kept until the dialog has closed.
  let asking = $state.raw<{ on: unknown; item: string | number | undefined; state: string; transition: WorkflowTransitionView }>();
  let open = $state(false);
  let reason = $state('');
  let reasonError = $state<string>();
  const reasonLength = 1000;
  // The same transition in the view on the page, while that is still of the same entity in the same state. A view that was
  // changed in place is the same object in another state.
  const asked = $derived(asking && item === asking.item && shown.state.key === asking.state && isSame(asking.on, asking.item, asking.state) ? shown.transitions.find((transition) => transition.key === asking!.transition.key && (transition.allowed || transition.canOverride)) : undefined);
  let field = $state<HTMLElement>();
  let place = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  let gone = false;
  onMount(() => () => void (gone = true));
  // After a move that could not be read again the buttons are those of the state before.
  const locked = $derived(disabled || working !== undefined || said?.stale === 'moved');

  const codeOf = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);
  const traceOf = (error: unknown) => (typeof error === 'object' && error !== null && typeof (error as { traceId?: unknown }).traceId === 'string' ? (error as { traceId: string }).traceId : undefined);
  const movedFirst = new Set<unknown>(['Workflows.Changed', 'Workflows.OtherState']);
  // After these the buttons may be others than those on the page.
  const outdated = new Set<unknown>([...movedFirst, 'Workflows.ConditionNotMet', 'Workflows.NotAllowed']);

  // Another view takes buttons away: focus goes to the state when it was on one that left.
  async function show(next: WorkflowView | undefined) {
    const focused = root?.contains(document.activeElement);
    if (next) view = next;
    await tick();
    if (focused && !root?.contains(document.activeElement)) place?.focus();
  }

  // The step-up gives focus back to what it opened over, which may have left the page meanwhile.
  async function land() {
    await tick();
    if (!gone && document.activeElement === document.body) place?.focus();
  }

  /** What an answer holds: a view, or undefined for nothing and for anything else. */
  function viewIn(answer: unknown): WorkflowView | undefined {
    try {
      return readWorkflowView(answer);
    } catch {
      return undefined;
    }
  }

  function press(transition: WorkflowTransitionView) {
    if (locked) return;
    if (transition.allowed) return void move(transition);
    if (!transition.canOverride) return;
    note = undefined;
    reason = '';
    reasonError = undefined;
    asking = { on: view, item, state: shown.state.key, transition };
    open = true;
  }

  function confirm(event: MouseEvent) {
    // Not the second click of a double click on the button that opened the dialog, which lands here.
    if (event.detail > 1 || locked || !asked) return;
    const text = reason.trim();
    reasonError = text === '' ? ui.t('kit.workflows.problem_missing') : text.length > reasonLength ? ui.t('kit.workflows.problem_too_long', { max: reasonLength }) : undefined;
    if (reasonError) return field?.querySelector('textarea')?.focus();
    void move(asked, text);
  }

  // The reason was written for one entity in one state: it goes away with them. A move on its way says itself what came of it.
  $effect(() => {
    if (!open || asked) return;
    untrack(() => {
      open = false;
      reason = '';
      if (work?.asked !== asking) note = { on: view, changed: true };
    });
  });

  function closed() {
    asking = undefined;
    reason = '';
  }

  async function move(transition: WorkflowTransitionView, why?: string) {
    if (locked) return;
    const before = view;
    const from = shown.state;
    const about = item;
    const mine = { on: before, key: transition.key, item, state: from.key, asked: why === undefined ? undefined : asking };
    work = mine;
    note = undefined;
    // `onMove` reads the page when it runs, so after a step-up it runs again only for the entity the person pressed the button
    // of, in the state they saw.
    let changed = false;
    let hasVerified = false;
    const handler = ui.stepUp;
    const again: StepUpHandler | undefined =
      handler &&
      (async (request) => {
        const verified = await handler(request);
        hasVerified = true;
        if (verified !== true) return verified;
        changed = gone || item !== about || shown.state.key !== from.key || !isSame(before, about, from.key) || (why !== undefined && !asked);
        return !changed;
      });
    const outcome = await runAction(() => (why === undefined ? onMove(transition, from) : onMove(transition, from, why)), { stepUp: again });
    if (gone) return;
    if (changed) {
      if (!working || work === mine) note = { on: view, changed: true };
      if (work === mine) work = undefined;
      return land();
    }
    if (isSame(before, about, from.key)) {
      const now = view;
      // What comes next is said on the page, and focus goes back to it.
      if (outcome.status === 'done' || outdated.has(codeOf(outcome.error))) open = false;
      if (outcome.status === 'done') await moved(now, transition.to.label, outcome.value);
      else await refused(now, outcome.error);
    }
    if (hasVerified) await land();
    if (work === mine) work = undefined;
  }

  // The move is made, whatever happens to the reading after it.
  async function moved(before: unknown, name: string, answer: unknown) {
    let next = viewIn(answer);
    const isNothing = answer === undefined || answer === null;
    let isRead = next !== undefined || (isNothing && !onReload);
    if (!next && onReload) {
      try {
        const again = await onReload();
        next = again === undefined || again === null ? undefined : readWorkflowView(again);
        isRead = true;
      } catch {
        // Said below, with a button that reads it again.
      }
      if (view !== before) return;
    }
    await show(next);
    note = isRead ? { on: view, status: ui.t('kit.workflows.moved', { name }) } : { on: view, status: ui.t('kit.workflows.moved_unread', { name }), stale: 'moved' };
  }

  async function refused(before: unknown, error: unknown) {
    if (!outdated.has(codeOf(error))) return void (note = { on: before, failure: error, inDialog: open });
    if (onReload) {
      try {
        const again = await onReload();
        if (view !== before) return;
        await show(again === undefined || again === null ? undefined : readWorkflowView(again));
        note = { on: view, failure: error };
        return;
      } catch {
        // The refusal is what the person needs to know; the button reads it again.
      }
      if (view !== before) return;
    }
    note = { on: before, failure: error, stale: 'refused' };
  }

  async function reload() {
    if (!onReload || working) return;
    const before = view;
    const mine = { on: before };
    work = mine;
    try {
      const again = await onReload();
      if (view !== before) return;
      await show(again === undefined || again === null ? undefined : readWorkflowView(again));
      note = undefined;
    } catch (error) {
      // After a move that was made the words stay: this failure is only of the reading.
      if (view === before && said?.stale !== 'moved') note = { on: before, failure: error, stale: 'refused' };
    } finally {
      if (work === mine) work = undefined;
    }
  }

  // Said once the view was read again, so the words fit what is on the page.
  const failureText = $derived.by(() => {
    if (said?.changed) return ui.t('kit.confirm.action_notice_changed');
    const failure = said?.failure;
    if (failure === undefined) return '';
    if (movedFirst.has(codeOf(failure)) && ui.known(failure) === undefined) return said?.stale ? ui.t('kit.workflows.error_changed') : ui.t('kit.workflows.moved_first', { name: shown.state.label });
    return ui.errorMessage(failure);
  });
</script>

<div bind:this={root} class={['kit-flow-actions', className]} role="group" aria-label={label ?? ui.t('kit.workflows.actions_label')}>
  <p bind:this={place} tabindex="-1" class="kit-flow-actions__state">
    <span class="kit-flow-actions__label">{ui.t('kit.workflows.state_label')}</span>
    <strong class="kit-flow-actions__mark"><bdi>{shown.state.label}</bdi></strong>
  </p>
  {#if shown.transitions.length > 0}
    <div class="kit-flow-actions__buttons">
      {#each shown.transitions as transition (transition.key)}
        <Button aria-disabled={locked || !(transition.allowed || transition.canOverride) || undefined} aria-haspopup={transition.canOverride ? 'dialog' : undefined} aria-busy={working?.key === transition.key || undefined} aria-describedby={transition.allowed ? undefined : `${id}-${transition.key}`} onclick={() => press(transition)}><bdi>{transition.label}</bdi></Button>
      {/each}
    </div>
  {/if}
  {#if waiting.length > 0}
    <ul class="kit-flow-actions__reasons">
      {#each waiting as transition (transition.key)}
        <li><strong><bdi>{transition.label}</bdi></strong> <span id="{id}-{transition.key}"><bdi>{transition.message ?? ui.t('kit.workflows.not_ready')}</bdi>{#if transition.canOverride}{' '}{ui.t('kit.workflows.override_offer')}{/if}</span></li>
      {/each}
    </ul>
  {/if}
  <Feedback error={said?.inDialog ? '' : failureText} code={movedFirst.has(codeOf(said?.failure)) ? undefined : traceOf(said?.failure)} status={said?.status ?? ''} />
  {#if said?.stale && onReload && !working}<div><Button small onclick={() => void reload()}>{ui.t('kit.workflows.read_again')}</Button></div>{/if}
  {#if asking}
    {@const transition = asked ?? asking.transition}
    {@const pending = working !== undefined}
    <Dialog bind:open title={ui.t('kit.workflows.override_title', { name: isolate(transition.label) })} description={isolate(transition.message ?? ui.t('kit.workflows.not_ready'))} dismissible={!pending} closeButton={!pending} returnFocus={() => place} onclose={closed}>
      <div bind:this={field}>
        <WorkflowInput label={ui.t('kit.workflows.override_reason')} value={reason} required hint={ui.t('kit.workflows.override_reason_hint', { max: reasonLength })} error={reasonError} oninput={(text) => { reason = text; reasonError = undefined; }} />
      </div>
      <Feedback error={said?.inDialog ? failureText : ''} code={traceOf(said?.failure)} status={pending ? ui.t('kit.confirm.working') : ''} />
      {#snippet footer()}
        <Button aria-disabled={pending || undefined} onclick={() => !pending && (open = false)}>{ui.t('kit.confirm.cancel')}</Button>
        <Button tone="primary" aria-disabled={locked || undefined} onclick={confirm}>{ui.t('kit.confirm.confirm')}</Button>
      {/snippet}
    </Dialog>
  {/if}
</div>

<style>
  .kit-flow-actions {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    min-width: 0;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
    overflow-wrap: anywhere;
  }
  .kit-flow-actions__state {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--kit-space-2);
    margin: 0;
  }
  .kit-flow-actions__state:focus {
    outline: none;
  }
  .kit-flow-actions__label {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow-actions__mark {
    padding: 0 var(--kit-space-2);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius-small);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-actions__buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-flow-actions__buttons :global(.kit-button) {
    max-width: 100%;
    padding-block: var(--kit-space-1);
  }
  .kit-flow-actions__reasons {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
</style>
