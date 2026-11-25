<script lang="ts">
  import './theme.css';
  import { onDestroy, type Snippet } from 'svelte';
  import { getUiContext } from './context.js';
  import Button from './Button.svelte';

  // A value the person copies (a secret, an address, a list of codes), with a copy button whose result is announced.
  // When the clipboard is refused the value is selected, so it can be copied by hand. Not exported.
  let { name, value, children, class: className }: { name: string; value: string; children?: Snippet; class?: string } = $props();

  const ui = getUiContext();
  let outcome = $state<'idle' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let element = $state<HTMLElement>();

  onDestroy(() => clearTimeout(timer));

  async function copy() {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(value);
      outcome = 'copied';
    } catch {
      outcome = 'failed';
      const selection = element?.ownerDocument.getSelection();
      if (element && selection) {
        const range = element.ownerDocument.createRange();
        range.selectNodeContents(element);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    timer = setTimeout(() => (outcome = 'idle'), 4000);
  }
</script>

<div class={['kit-copy', className]}>
  <div bind:this={element} class="kit-copy__value">{#if children}{@render children()}{:else}<code>{value}</code>{/if}</div>
  <Button small aria-label={ui.t('kit.copy.copy_label', { name })} onclick={copy}>{ui.t('kit.copy.copy')}</Button>
  <span class="kit-copy__feedback" role="status">{outcome === 'copied' ? ui.t('kit.copy.copied') : outcome === 'failed' ? ui.t('kit.copy.failed') : ''}</span>
</div>

<style>
  .kit-copy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
  }
  .kit-copy__value {
    min-width: 0;
    padding: var(--kit-space-2) var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface-subtle);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .kit-copy__value :global(code) {
    font-family: var(--kit-font-mono);
  }
  .kit-copy__feedback {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-copy__feedback:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
