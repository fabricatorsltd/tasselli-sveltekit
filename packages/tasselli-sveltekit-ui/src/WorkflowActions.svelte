<script lang="ts">
  import './theme.css';
  import { onMount, tick } from 'svelte';
  import { runAction } from './confirm.js';
  import { getUiContext, type StepUpHandler } from './context.js';
  import type { WorkflowActionsProps } from './props.js';
  import { readWorkflowView, type WorkflowTransitionView, type WorkflowView } from './workflows.js';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';

  // The state of one entity and the transitions this person may make, from the view that a route of the product answers.
  // The server decides every move again, so a button here is an offer: one whose conditions are not met stays in the page
  // with the reason, and a move that fails because somebody else moved first reads the view again and says so.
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
  }
  let note = $state.raw<Note>();
  let work = $state.raw<{ on: unknown; key?: string; item?: string | number | undefined; state?: string }>();
  const said = $derived(note?.on === view ? note : undefined);
  // With `item` a newer view of the same entity in the same state is not another one: its buttons wait for the move too.
  const isSame = (on: unknown, about: string | number | undefined, state: string | undefined) => on === view || (about !== undefined && item === about && shown.state.key === state);
  const working = $derived(work && isSame(work.on, work.item, work.state) ? work : undefined);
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

  /** What an answer holds: a view, or undefined for nothing and for anything else. */
  function viewIn(answer: unknown): WorkflowView | undefined {
    try {
      return readWorkflowView(answer);
    } catch {
      return undefined;
    }
  }

  async function move(transition: WorkflowTransitionView) {
    if (locked || !transition.allowed) return;
    const before = view;
    const from = shown.state;
    const about = item;
    const mine = { on: before, key: transition.key, item, state: from.key };
    work = mine;
    note = undefined;
    // `onMove` reads the page when it runs, so after a step-up it runs again only for the entity the person pressed the button
    // of, in the state they saw.
    let changed = false;
    const handler = ui.stepUp;
    const again: StepUpHandler | undefined =
      handler &&
      (async (request) => {
        const verified = await handler(request);
        if (verified !== true) return verified;
        changed = gone || item !== about || !isSame(before, about, from.key);
        return !changed;
      });
    const outcome = await runAction(() => onMove(transition, from), { stepUp: again });
    if (gone) return;
    if (changed) {
      if (!working || work === mine) note = { on: view, changed: true };
      if (work === mine) work = undefined;
      return;
    }
    if (isSame(before, about, from.key)) {
      const now = view;
      if (outcome.status === 'done') await moved(now, transition.to.label, outcome.value);
      else await refused(now, outcome.error);
    }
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
    if (!outdated.has(codeOf(error))) return void (note = { on: before, failure: error });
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
        <Button aria-disabled={locked || !transition.allowed || undefined} aria-busy={working?.key === transition.key || undefined} aria-describedby={transition.allowed ? undefined : `${id}-${transition.key}`} onclick={() => void move(transition)}><bdi>{transition.label}</bdi></Button>
      {/each}
    </div>
  {/if}
  {#if waiting.length > 0}
    <ul class="kit-flow-actions__reasons">
      {#each waiting as transition (transition.key)}
        <li><strong><bdi>{transition.label}</bdi></strong> <span id="{id}-{transition.key}"><bdi>{transition.message ?? ui.t('kit.workflows.not_ready')}</bdi></span></li>
      {/each}
    </ul>
  {/if}
  <Feedback error={failureText} code={movedFirst.has(codeOf(said?.failure)) ? undefined : traceOf(said?.failure)} status={said?.status ?? ''} />
  {#if said?.stale && onReload && !working}<div><Button small onclick={() => void reload()}>{ui.t('kit.workflows.read_again')}</Button></div>{/if}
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
