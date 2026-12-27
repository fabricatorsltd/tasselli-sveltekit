<script lang="ts">
  import './theme.css';

  // The inputs of the workflow editor that `Field` does not have: a text on several lines, a number, a day, an instant.
  // Not exported. It looks and is described as `Field` is, and hands on what is typed without writing it back, so a number
  // that is not finished ("1.") stays as it is.
  interface Props {
    label: string;
    value: string;
    type?: 'number' | 'date' | 'datetime-local' | 'multiline';
    hint?: string | undefined;
    error?: string | undefined;
    maxlength?: number | undefined;
    min?: number | undefined;
    step?: string | undefined;
    lang?: string | undefined;
    required?: boolean;
    oninput: (value: string) => void;
  }
  let { label, value, type = 'multiline', hint, error, maxlength, min, step, lang, required = false, oninput }: Props = $props();

  const id = $props.id();
  // What was typed last, and the value it became: while that is still the value, the field shows what was typed.
  let typed = $state.raw<{ text: string; value: string }>();
  const shown = $derived(typed && typed.value === value ? typed.text : value);
  function take(text: string) {
    oninput(text);
    typed = { text, value };
  }
  const describedby = $derived([hint ? `${id}-hint` : undefined, `${id}-error`].filter(Boolean).join(' '));
</script>

<div class="kit-flow-input">
  <label class="kit-flow-input__label" for="{id}-input">{label}{#if required}<span aria-hidden="true"> *</span>{/if}</label>
  {#if type === 'multiline'}
    <textarea id="{id}-input" class="kit-flow-input__control" rows="3" {lang} {maxlength} {required} value={shown} aria-invalid={error ? true : undefined} aria-describedby={describedby} oninput={(event) => take(event.currentTarget.value)}></textarea>
  {:else}
    <input id="{id}-input" class="kit-flow-input__control" {type} {min} {step} {required} value={shown} aria-invalid={error ? true : undefined} aria-describedby={describedby} oninput={(event) => take(event.currentTarget.value)} />
  {/if}
  {#if hint}<p id="{id}-hint" class="kit-flow-input__hint">{hint}</p>{/if}
  <p id="{id}-error" class="kit-flow-input__error" aria-live="polite">{error ?? ''}</p>
</div>

<style>
  .kit-flow-input {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    min-width: 0;
  }
  .kit-flow-input__label {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-input__control {
    box-sizing: border-box;
    width: 100%;
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: inherit;
    color-scheme: inherit;
    font: inherit;
  }
  textarea.kit-flow-input__control {
    padding-block: var(--kit-space-2);
    resize: vertical;
  }
  .kit-flow-input__control:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-flow-input__control[aria-invalid='true'] {
    border-color: var(--kit-color-error);
  }
  .kit-flow-input__hint,
  .kit-flow-input__error {
    margin: 0;
    font-size: var(--kit-font-size-small);
    color: var(--kit-color-text-muted);
  }
  .kit-flow-input__error {
    color: var(--kit-color-error);
  }
  /* An empty live region stays in the accessibility tree, so the error that arrives later is announced. */
  .kit-flow-input__error:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (forced-colors: active) {
    .kit-flow-input__control {
      border-color: FieldText;
    }
    .kit-flow-input__control[aria-invalid='true'] {
      border-width: 3px;
    }
  }
</style>
