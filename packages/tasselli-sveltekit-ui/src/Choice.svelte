<script lang="ts">
  import './theme.css';

  // A group of native radio buttons under a legend. Not exported: the ceremony components and the accessibility panel
  // share it. The name is per instance, so two groups on a page never merge.
  interface Option {
    value: string;
    label: string;
    description?: string | undefined;
  }
  let { legend, options, value = $bindable(''), disabled = false, inline = false, describedby, onchange }: { legend: string; options: readonly Option[]; value?: string; disabled?: boolean; inline?: boolean; describedby?: string | undefined; onchange?: (value: string) => void } = $props();

  const id = $props.id();
</script>

<fieldset class="kit-choice" {disabled} aria-describedby={describedby}>
  <legend class="kit-choice__legend">{legend}</legend>
  <div class={['kit-choice__options', inline && 'kit-choice__options--inline']}>
    {#each options as option (option.value)}
      <label class="kit-choice__option">
        <input
          type="radio"
          name="{id}-choice"
          value={option.value}
          checked={value === option.value}
          onchange={() => {
            value = option.value;
            onchange?.(option.value);
          }}
        />
        <span class="kit-choice__text">{option.label}{#if option.description}<span class="kit-choice__description">{option.description}</span>{/if}</span>
      </label>
    {/each}
  </div>
</fieldset>

<style>
  .kit-choice {
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-choice__legend {
    padding: 0;
    margin-block-end: var(--kit-space-2);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-choice__options {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
  }
  .kit-choice__options--inline {
    flex-direction: row;
    flex-wrap: wrap;
  }
  .kit-choice__option {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
    min-height: 1.5rem;
    cursor: pointer;
  }
  .kit-choice__option input {
    flex: none;
    inline-size: 1.125rem;
    block-size: 1.125rem;
    margin: 0.2rem 0 0;
    accent-color: var(--kit-color-accent);
  }
  .kit-choice__option input:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-choice__text {
    display: flex;
    flex-direction: column;
  }
  .kit-choice__description {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-choice:disabled {
    opacity: 0.6;
  }
</style>
