<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { runAction } from './confirm.js';
  import { getUiContext } from './context.js';
  import type { WorkflowActionsProps } from './props.js';
  import { readWorkflowView, type WorkflowTransitionView } from './workflows.js';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';

  // The state of one entity and the transitions this person may make, from the view that a route of the product answers.
  // The server decides every move again, so a button here is an offer: one whose conditions are not met stays in the page
  // with the reason, and a move that fails because somebody else moved first reads the view again and says so.
  let { view = $bindable(), onMove, onReload, disabled = false, label, class: className }: WorkflowActionsProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const shown = $derived(readWorkflowView(view));
  const waiting = $derived(shown.transitions.filter((transition) => !transition.allowed));
  let moving = $state<string>();
  let reading = $state(false);
  let status = $state('');
  let failure = $state<unknown>();
  // The view on the page is not the one of the entity any more, and it could not be read again.
  let stale = $state(false);
  let place = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  const locked = $derived(disabled || moving !== undefined || reading);

  const codeOf = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);
  const traceOf = (error: unknown) => (typeof error === 'object' && error !== null && typeof (error as { traceId?: unknown }).traceId === 'string' ? (error as { traceId: string }).traceId : undefined);
  const movedFirst = new Set<unknown>(['Workflows.Changed', 'Workflows.OtherState']);
  // After these the buttons may be others than those on the page.
  const outdated = new Set<unknown>([...movedFirst, 'Workflows.ConditionNotMet', 'Workflows.NotAllowed']);

  // Another view takes buttons away: focus goes to the state when it was on one that left.
  async function show(next: unknown) {
    const focused = root?.contains(document.activeElement);
    if (next !== undefined && next !== null) view = readWorkflowView(next);
    stale = false;
    await tick();
    if (focused && !root?.contains(document.activeElement)) place?.focus();
  }

  async function move(transition: WorkflowTransitionView) {
    if (locked || !transition.allowed) return;
    moving = transition.key;
    status = '';
    failure = undefined;
    const before = view;
    const from = shown.state;
    try {
      const outcome = await runAction(() => onMove(transition, from), { stepUp: ui.stepUp });
      if (outcome.status === 'failed') throw outcome.error;
      if (outcome.value !== undefined && outcome.value !== null) await show(outcome.value);
      else if (onReload && view === before) await show(await onReload());
      else await show(undefined);
      status = ui.t('kit.workflows.moved', { name: transition.to.label });
    } catch (error) {
      failure = error;
      if (outdated.has(codeOf(error))) {
        stale = true;
        if (onReload) await reload(true);
      }
    } finally {
      moving = undefined;
    }
  }

  async function reload(quiet = false) {
    if (!onReload || reading) return;
    reading = true;
    try {
      await show(await onReload());
      if (!quiet) failure = undefined;
    } catch (error) {
      if (!quiet) failure = error;
    } finally {
      reading = false;
    }
  }

  // Said once the view was read again, so the words fit what is on the page.
  const failureText = $derived.by(() => {
    if (failure === undefined) return '';
    if (movedFirst.has(codeOf(failure)) && ui.known(failure) === undefined) return stale ? ui.t('kit.workflows.error_changed') : ui.t('kit.workflows.moved_first', { name: shown.state.label });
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
        <Button aria-disabled={locked || !transition.allowed || undefined} aria-busy={moving === transition.key || undefined} aria-describedby={transition.allowed ? undefined : `${id}-${transition.key}`} onclick={() => void move(transition)}><bdi>{transition.label}</bdi></Button>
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
  <Feedback error={failureText} code={movedFirst.has(codeOf(failure)) ? undefined : traceOf(failure)} {status} />
  {#if stale && onReload && !reading && moving === undefined}<div><Button small onclick={() => void reload()}>{ui.t('kit.workflows.read_again')}</Button></div>{/if}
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
