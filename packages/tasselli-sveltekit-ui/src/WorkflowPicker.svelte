<script lang="ts">
  import './theme.css';
  import { tick, type Snippet } from 'svelte';
  import { getUiContext } from './context.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import { placeText, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Button from './Button.svelte';
  import Select from './Select.svelte';

  // A list to choose into: what is chosen, each with a button that takes it away, and a select with what is left. It
  // stays usable with hundreds of options, and shows an entry the host no longer offers. Not exported.
  interface Props {
    legend: string;
    /** The place of the list, for its own problem; each entry's place is below it. */
    path: Path;
    chosen: readonly string[];
    options: readonly { value: string; label: string }[];
    addLabel: string;
    max?: number;
    hint?: string | undefined;
    onadd: (value: string) => void;
    onremove: (index: number) => void;
    children?: Snippet;
  }
  let { legend, path, chosen, options, addLabel, max = Infinity, hint, onadd, onremove, children }: Props = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  const id = $props.id();
  let picked = $state('');
  let list = $state<HTMLElement>();
  const left = $derived(options.filter((option) => !chosen.includes(option.value)));
  const isFull = $derived(chosen.length >= max);
  const labelOf = (value: string) => options.find((option) => option.value === value)?.label ?? value;
  const error = $derived(form.errorAt(path));

  function add() {
    if (!picked || isFull) return;
    const label = labelOf(picked);
    onadd(picked);
    picked = '';
    form.say(ui.t('kit.workflows.added', { name: isolate(label) }));
    void tick().then(() => list?.querySelector<HTMLElement>('select')?.focus());
  }

  async function remove(index: number) {
    const label = labelOf(chosen[index]!);
    onremove(index);
    form.say(ui.t('kit.workflows.removed', { name: isolate(label) }));
    await tick();
    const buttons = list?.querySelectorAll<HTMLElement>('[data-kit-remove]') ?? [];
    (buttons[Math.min(index, buttons.length - 1)] ?? list?.querySelector<HTMLElement>('select') ?? list)?.focus();
  }
</script>

<fieldset bind:this={list} tabindex="-1" class="kit-flow-picker" data-kit-path={placeText(path)} aria-describedby="{id}-hint {id}-error">
  <legend>{legend}</legend>
  {#if hint}<p id="{id}-hint" class="kit-flow-picker__hint">{hint}</p>{/if}
  {@render children?.()}
  {#if chosen.length > 0}
    <ul>
      {#each chosen as value, index (index)}
        {@const wrong = form.errorAt([...path, index])}
        <li data-kit-path={placeText([...path, index])}>
          <span class="kit-flow-picker__entry"><bdi>{labelOf(value)}</bdi>{#if wrong}<span id="{id}-{index}" class="kit-flow-picker__error">{wrong}</span>{/if}</span>
          <Button small data-kit-remove aria-label={ui.t('kit.workflows.remove_label', { name: isolate(labelOf(value)) })} aria-describedby={wrong ? `${id}-${index}` : undefined} onclick={() => void remove(index)}>{ui.t('kit.workflows.remove')}</Button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if isFull}
    <p class="kit-flow-picker__hint">{ui.t('kit.workflows.at_most', { count: max })}</p>
  {:else if left.length > 0}
    <div class="kit-flow-picker__add">
      <Select label={addLabel} hideLabel placeholder={addLabel} options={left} bind:value={picked} fill />
      <Button aria-label={addLabel} aria-disabled={!picked || undefined} onclick={add}>{ui.t('kit.workflows.add')}</Button>
    </div>
  {/if}
  <p id="{id}-error" class="kit-flow-picker__error" aria-live="polite">{error ?? ''}</p>
</fieldset>

<style>
  .kit-flow-picker {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .kit-flow-picker:focus {
    outline: none;
  }
  .kit-flow-picker legend {
    margin-block-end: var(--kit-space-1);
    padding: 0;
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-picker ul {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-flow-picker li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-2);
    padding-inline-start: var(--kit-space-3);
    border-inline-start: 0.1875rem solid var(--kit-color-border-control);
  }
  .kit-flow-picker__entry {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .kit-flow-picker__add {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-flow-picker__add :global(.kit-select) {
    flex: 1;
    min-width: 0;
  }
  .kit-flow-picker__hint,
  .kit-flow-picker__error {
    display: block;
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow-picker__error {
    color: var(--kit-color-error);
  }
  .kit-flow-picker__error:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
