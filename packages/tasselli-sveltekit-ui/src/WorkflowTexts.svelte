<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { editText, languagesOf, objectOf, placeText, valueAt, wordOf, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Button from './Button.svelte';
  import Field from './Field.svelte';
  import Select from './Select.svelte';
  import WorkflowInput from './WorkflowInput.svelte';

  // One text of the workflow in each of its languages, and in one it no longer lists, so that it can be taken away. With
  // `values` it also puts a placeholder where the caret was. Not exported.
  interface Props {
    legend: string;
    path: Path;
    multiline?: boolean;
    optional?: boolean;
    maxlength: number;
    hint?: string | undefined;
    values?: readonly { value: string; label: string }[];
  }
  let { legend, path, multiline = false, optional = false, maxlength, hint, values = [] }: Props = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  const id = $props.id();
  const texts = $derived(objectOf(valueAt(form.drawing.definition, path)));
  const listed = $derived(languagesOf(form.drawing.definition).filter((language, index, all) => language && all.indexOf(language) === index));
  const languages = $derived([...listed, ...Object.keys(texts).filter((language) => !listed.includes(language))]);
  const isRequired = (language: string) => language === listed[0] && (!optional || Object.keys(texts).length > 0);

  let group = $state<HTMLElement>();
  let value = $state('');
  let last: { language: string; start: number; end: number } | undefined;

  const write = (language: string, text: string) => form.apply((drawing) => editText(drawing, path, language, text, optional));

  function remember(event: Event, language: string) {
    const input = event.target;
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) last = { language, start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length };
  }

  async function insert() {
    if (!value) return;
    const language = last && languages.includes(last.language) ? last.language : languages[0]!;
    const text = wordOf(texts[language]);
    const start = Math.min(last?.language === language ? last.start : text.length, text.length);
    const end = Math.max(start, Math.min(last?.language === language ? last.end : text.length, text.length));
    const placeholder = `{${value}}`;
    if (text.length - (end - start) + placeholder.length > maxlength) return;
    write(language, text.slice(0, start) + placeholder + text.slice(end));
    await tick();
    const input = [...(group?.querySelectorAll<HTMLElement>('[data-kit-language]') ?? [])].find((item) => item.dataset.kitLanguage === language)?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
    input?.focus();
    input?.setSelectionRange(start + placeholder.length, start + placeholder.length);
  }
</script>

{#snippet control(language: string, label: string)}
  {@const error = form.errorAt([...path, language])}
  <div data-kit-path={placeText([...path, language])} data-kit-language={language} onfocusout={(event) => remember(event, language)}>
    {#if multiline}
      <WorkflowInput {label} value={wordOf(texts[language])} {maxlength} {error} lang={language} required={isRequired(language)} oninput={(text) => write(language, text)} />
    {:else}
      <Field {label} name="{id}-{language}" value={wordOf(texts[language])} {maxlength} {error} lang={language} required={isRequired(language)} autocomplete="off" oninput={(event) => write(language, event.currentTarget.value)} />
    {/if}
  </div>
{/snippet}

<div bind:this={group} class="kit-flow-texts">
  {#if languages.length === 1}
    {@render control(languages[0]!, legend)}
  {:else}
    <fieldset>
      <legend>{legend}</legend>
      <div class="kit-flow-texts__languages">
        {#each languages as language (language)}{@render control(language, form.languageName(language))}{/each}
      </div>
    </fieldset>
  {/if}
  {#if hint}<p>{hint}</p>{/if}
  {#if values.length > 0 && languages.length > 0}
    <div class="kit-flow-texts__insert">
      <Select label={ui.t('kit.workflows.placeholder')} size="small" placeholder={ui.t('kit.workflows.placeholder_choose')} options={values} bind:value />
      <Button small aria-label={ui.t('kit.workflows.placeholder_insert_label', { name: legend })} aria-disabled={!value || undefined} onclick={() => void insert()}>{ui.t('kit.workflows.placeholder_insert')}</Button>
    </div>
  {/if}
</div>

<style>
  .kit-flow-texts {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
    min-width: 0;
  }
  fieldset {
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-block-end: var(--kit-space-1);
    padding: 0;
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-texts__languages {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr));
    gap: var(--kit-space-2) var(--kit-space-3);
  }
  .kit-flow-texts__languages :global(label) {
    font-weight: normal;
    font-size: var(--kit-font-size-small);
  }
  p {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow-texts__insert {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--kit-space-2);
  }
  .kit-flow-texts__insert :global(.kit-select) {
    min-width: 0;
    max-width: 100%;
  }
</style>
