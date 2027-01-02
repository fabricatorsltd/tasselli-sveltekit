<script lang="ts">
  import './theme.css';
  import { getUiContext } from './context.js';
  import Icon from './Icon.svelte';
  import type { SelectProps } from './props.js';

  // A native <select>: the platform supplies the keyboard behavior, the picker and the touch UI. The label is a
  // real <label> (visually hidden with `hideLabel`), so the control is always named.
  let { options, label, name, value = $bindable(''), hideLabel = false, placeholder, hint, error, size, fill = false, disabled = false, required, onchange, class: className }: SelectProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const placeholderText = $derived(placeholder === true ? ui.t('kit.select.placeholder') : placeholder);
  const describedby = $derived([hint ? `${id}-hint` : undefined, `${id}-error`].filter(Boolean).join(' '));

  function changed(event: Event & { currentTarget: HTMLSelectElement }) {
    value = event.currentTarget.value;
    onchange?.(value);
  }
</script>

<div class={['kit-select', fill && 'kit-select--fill', size === 'small' && 'kit-select--small', className]}>
  <label class={['kit-select__label', hideLabel && 'kit-select__label--hidden']} for="{id}-select">{label}</label>
  <span class="kit-select__box">
    <select id="{id}-select" class="kit-select__control" {name} {value} {disabled} {required} aria-invalid={error ? true : undefined} aria-describedby={describedby} onchange={changed}>
      {#if placeholderText !== undefined}<option value="" disabled>{placeholderText}</option>{/if}
      {#each options as option (option.value)}
        <option value={option.value} disabled={option.disabled}>{option.label}</option>
      {/each}
    </select>
    <Icon name="chevron-down" class="kit-select__icon" />
  </span>
  {#if hint}<p id="{id}-hint" class="kit-select__hint">{hint}</p>{/if}
  <p id="{id}-error" class="kit-select__error" aria-live="polite">{error ?? ''}</p>
</div>

<style>
  .kit-select {
    display: inline-flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-select--fill {
    display: flex;
    width: 100%;
  }
  .kit-select__label {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-select__label--hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .kit-select__box {
    position: relative;
    display: block;
  }
  .kit-select__control {
    appearance: none;
    box-sizing: border-box;
    width: 100%;
    min-height: var(--kit-control-height);
    padding: 0 calc(var(--kit-space-3) + 1.5em) 0 var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .kit-select--small .kit-select__control {
    min-height: var(--kit-control-height-small);
    font-size: var(--kit-font-size-small);
  }
  .kit-select__control:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-select__control:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .kit-select__control[aria-invalid='true'] {
    border-color: var(--kit-color-error);
  }
  :global(.kit-select__icon) {
    position: absolute;
    inset-block: 0;
    inset-inline-end: var(--kit-space-3);
    margin-block: auto;
    pointer-events: none;
    color: var(--kit-color-text-muted);
  }
  .kit-select__hint {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-select__error {
    margin: 0;
    color: var(--kit-color-error);
    font-size: var(--kit-font-size-small);
  }
  /* An empty live region stays in the accessibility tree, so the error that arrives later is announced. */
  .kit-select__error:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (forced-colors: active) {
    .kit-select__control {
      border-color: FieldText;
    }
    :global(.kit-select__icon) {
      color: ButtonText;
    }
  }
</style>
