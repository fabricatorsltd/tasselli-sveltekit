<script lang="ts">
  import './theme.css';
  import { getUiContext } from './context.js';
  import { addItem, edit, listOf, objectOf, placeText, removeItem, renameState, statesOf, valueAt, wordOf, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Select from './Select.svelte';
  import WorkflowKeyField from './WorkflowKeyField.svelte';
  import WorkflowPicker from './WorkflowPicker.svelte';
  import WorkflowTexts from './WorkflowTexts.svelte';

  // One state: its names, its category, its marks, its key, and whether it is retired. Not exported.
  let { index, published }: { index: number; published: boolean } = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  const path = $derived<Path>(['states', index]);
  const state = $derived(objectOf(valueAt(form.drawing.definition, path)));
  const marks = $derived(listOf(state.marks).map(wordOf));
  const category = $derived(wordOf(state.category));
  const categories = $derived([
    { value: 'to-do', label: ui.t('kit.workflows.category_to_do') },
    { value: 'in-progress', label: ui.t('kit.workflows.category_in_progress') },
    { value: 'done', label: ui.t('kit.workflows.category_done') },
  ]);
</script>

<WorkflowTexts legend={ui.t('kit.workflows.name')} path={[...path, 'label']} maxlength={form.limits.titleLength} />
<div data-kit-path={placeText([...path, 'category'])}>
  <Select label={ui.t('kit.workflows.category')} placeholder options={!category || categories.some((option) => option.value === category) ? categories : [...categories, { value: category, label: category }]} value={category} hint={ui.t('kit.workflows.category_hint')} error={form.errorAt([...path, 'category'])} onchange={(value) => form.apply((drawing) => edit(drawing, [...path, 'category'], value))} />
</div>
{#if form.kind.marks.length > 0 || marks.length > 0}
  <WorkflowPicker
    legend={ui.t('kit.workflows.marks')}
    path={[...path, 'marks']}
    chosen={marks}
    options={form.kind.marks.map((mark) => ({ value: mark.key, label: form.describe('mark', mark.key, mark.description) }))}
    addLabel={ui.t('kit.workflows.mark_add')}
    hint={ui.t('kit.workflows.marks_hint')}
    onadd={(value) => form.apply((drawing) => addItem(drawing, [...path, 'marks'], value))}
    onremove={(place) => form.apply((drawing) => removeItem(drawing, [...path, 'marks'], place))}
  />
{/if}
{#if published || state.retired === true}
  <label class="kit-flow-check">
    <input type="checkbox" checked={state.retired === true} onchange={(event) => form.apply((drawing) => edit(drawing, [...path, 'retired'], event.currentTarget.checked ? true : undefined))} />
    <span>{ui.t('kit.workflows.retired')}<span class="kit-flow-check__hint">{ui.t('kit.workflows.retired_hint')}</span></span>
  </label>
{/if}
<WorkflowKeyField path={[...path, 'key']} {published} taken={(key) => statesOf(form.drawing.definition).some((other, at) => at !== index && wordOf(other.key).toLowerCase() === key.toLowerCase())} onrename={(key) => form.apply((drawing) => renameState(drawing, index, key))} />

<style>
  .kit-flow-check {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-flow-check input {
    flex: none;
    margin-block-start: 0.3em;
    accent-color: var(--kit-color-accent);
  }
  .kit-flow-check__hint {
    display: block;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
</style>
