<script lang="ts">
  import './theme.css';
  import { onDestroy } from 'svelte';
  import { getUiContext } from './context.js';
  import { isKey, placeText, valueAt, wordOf, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Field from './Field.svelte';

  // The key of a state or a transition. It can change until it is published; then entities, and the code of the
  // application, know it. It is written when the person leaves the field, since other places follow it; one that is refused
  // stays in the field and holds the drawing back. Not exported.
  let { path, taken, published, onrename }: { path: Path; taken: (key: string) => boolean; published: boolean; onrename: (key: string) => void } = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  const id = $props.id();
  const key = $derived(wordOf(valueAt(form.drawing.definition, path)));
  let refused = $state<string>();

  function leave(event: Event & { currentTarget: HTMLInputElement }) {
    const next = event.currentTarget.value.trim();
    refused = undefined;
    if (next === key) return form.hold(false);
    if (!isKey(next)) refused = ui.t('kit.workflows.problem_invalid_key');
    else if (taken(next)) refused = ui.t('kit.workflows.problem_duplicate');
    else onrename(next);
    form.hold(refused !== undefined);
  }
  onDestroy(() => form.hold(false));
</script>

{#if published}
  <p class="kit-flow-key"><span>{ui.t('kit.workflows.key')}</span> <code>{key}</code> <span>{ui.t('kit.workflows.key_fixed')}</span></p>
{:else}
  <div data-kit-path={placeText(path)}>
    <Field label={ui.t('kit.workflows.key')} name="{id}-key" value={key} hint={ui.t('kit.workflows.key_hint')} error={refused ?? form.errorAt(path)} maxlength={form.limits.keyLength} autocomplete="off" autocapitalize="off" spellcheck={false} onchange={leave} />
  </div>
{/if}

<style>
  .kit-flow-key {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    overflow-wrap: anywhere;
  }
</style>
