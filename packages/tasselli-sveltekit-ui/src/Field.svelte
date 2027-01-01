<script lang="ts">
  import './theme.css';
  import type { FieldProps } from './props.js';

  // A labelled text input: the label is a real <label>, the hint and the error are tied to the input, and an error
  // marks it invalid and is announced politely when it appears. A product's own aria-describedby ids come first.
  let { label, name, type = 'text', value = $bindable(''), hint, error, suffix, required, class: className, 'aria-describedby': own, ...rest }: FieldProps = $props();

  const id = $props.id();
  const describedby = $derived([own ?? undefined, hint ? `${id}-hint` : undefined, `${id}-error`].filter(Boolean).join(' '));
</script>

<div class={['kit-field', className]}>
  <label class="kit-field__label" for="{id}-input">{label}{#if required}<span class="kit-field__mark" aria-hidden="true"> *</span>{/if}</label>
  <div class="kit-field__control">
    <input {...rest} id="{id}-input" class="kit-field__input" {name} {type} {required} aria-invalid={error ? true : undefined} aria-describedby={describedby} bind:value />
    {#if suffix}{@render suffix()}{/if}
  </div>
  {#if hint}<p id="{id}-hint" class="kit-field__hint">{hint}</p>{/if}
  <p id="{id}-error" class="kit-field__error" aria-live="polite">{error ?? ''}</p>
</div>

<style>
  .kit-field {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-field__label {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-field__control {
    display: flex;
    align-items: stretch;
    gap: var(--kit-space-2);
  }
  .kit-field__input {
    flex: 1;
    min-width: 0;
    box-sizing: border-box;
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: inherit;
    font: inherit;
  }
  /* The browser draws the parts of a date and its calendar: they follow the scheme of the surface behind them. */
  .kit-field__input[type='date'] {
    color-scheme: var(--kit-color-scheme);
  }
  .kit-field__input:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-field__input:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .kit-field__input[aria-invalid='true'] {
    border-color: var(--kit-color-error);
  }
  .kit-field__hint {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-field__error {
    margin: 0;
    color: var(--kit-color-error);
    font-size: var(--kit-font-size-small);
  }
  /* An empty live region stays in the accessibility tree, so the error that arrives later is announced. */
  .kit-field__error:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (forced-colors: active) {
    .kit-field__input {
      border-color: FieldText;
    }
    .kit-field__input[aria-invalid='true'] {
      border-width: 3px;
    }
  }
</style>
