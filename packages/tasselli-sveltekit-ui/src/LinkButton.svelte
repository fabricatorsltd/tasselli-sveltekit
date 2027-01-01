<script lang="ts">
  import './theme.css';
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';

  // A button that looks like a link, for an action that stays on the page (not exported).
  interface Props extends Omit<HTMLButtonAttributes, 'class' | 'children'> {
    class?: string;
    children: Snippet;
  }
  let { class: className, children, ...rest }: Props = $props();
</script>

<button type="button" class={['kit-link-button', className]} {...rest}>{@render children()}</button>

<style>
  .kit-link-button {
    padding: 0;
    border: 0;
    background: none;
    color: var(--kit-color-link, var(--kit-color-accent));
    font: inherit;
    font-family: var(--kit-font-family);
    text-decoration: underline;
    cursor: pointer;
  }
  .kit-link-button:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
    border-radius: var(--kit-radius-small);
  }
  .kit-link-button:disabled,
  .kit-link-button[aria-disabled='true'] {
    opacity: 0.6;
    cursor: not-allowed;
  }
  @media (forced-colors: active) {
    .kit-link-button {
      color: LinkText;
    }
  }
</style>
