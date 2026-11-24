<script lang="ts">
  import './theme.css';
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';

  // The Kit's own button, used inside its dialogs and notices. Not exported: a product styles its buttons itself.
  interface Props extends Omit<HTMLButtonAttributes, 'class' | 'children'> {
    tone?: 'neutral' | 'primary' | 'danger';
    small?: boolean;
    class?: string;
    children: Snippet;
    element?: HTMLButtonElement | undefined;
  }
  let { tone = 'neutral', small = false, class: className, children, element = $bindable(), ...rest }: Props = $props();
</script>

<button bind:this={element} type="button" class={['kit-button', `kit-button--${tone}`, small && 'kit-button--small', className]} {...rest}>{@render children()}</button>

<style>
  .kit-button {
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font: inherit;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    cursor: pointer;
    transition:
      background-color var(--kit-duration) var(--kit-easing),
      border-color var(--kit-duration) var(--kit-easing);
  }
  .kit-button--small {
    min-height: 2rem;
    padding: 0 var(--kit-space-3);
    font-size: var(--kit-font-size-small);
  }
  .kit-button--primary {
    border-color: var(--kit-color-accent);
    background: var(--kit-color-accent);
    color: var(--kit-color-accent-contrast);
  }
  .kit-button--danger {
    border-color: var(--kit-color-danger);
    background: var(--kit-color-danger);
    color: var(--kit-color-danger-contrast);
  }
  .kit-button--neutral:hover:not(:disabled, [aria-disabled='true']) {
    background: var(--kit-color-surface-subtle);
  }
  .kit-button--primary:hover:not(:disabled, [aria-disabled='true']),
  .kit-button--danger:hover:not(:disabled, [aria-disabled='true']) {
    filter: brightness(0.92);
  }
  .kit-button:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-button:disabled,
  .kit-button[aria-disabled='true'] {
    opacity: 0.6;
    cursor: not-allowed;
  }
  @media (forced-colors: active) {
    .kit-button {
      border-color: ButtonText;
    }
    .kit-button:disabled,
    .kit-button[aria-disabled='true'] {
      border-color: GrayText;
      color: GrayText;
      opacity: 1;
    }
  }
</style>
