<script lang="ts">
  import { onDestroy } from 'svelte';
  import { getUiContext } from './context.js';
  import Button from './Button.svelte';

  // The error code (the request's trace id) with a copy button. When the clipboard is refused the code is selected,
  // so it can be copied by hand. The outcome is announced politely.
  let { code }: { code: string } = $props();

  const ui = getUiContext();
  let outcome = $state<'idle' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let element = $state<HTMLElement>();

  onDestroy(() => clearTimeout(timer));

  async function copy() {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(code);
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

<span class="kit-code">
  <span class="kit-code__label">{ui.t('kit.notice.code_label')}</span>
  <code bind:this={element} class="kit-code__id">{code}</code>
  <Button small aria-label={ui.t('kit.notice.copy_label', { code })} onclick={copy}>{ui.t('kit.notice.copy')}</Button>
  <span class="kit-code__feedback" role="status">{outcome === 'copied' ? ui.t('kit.notice.copied') : outcome === 'failed' ? ui.t('kit.notice.copy_failed') : ''}</span>
</span>

<style>
  .kit-code {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2);
    font-size: var(--kit-font-size-small);
  }
  .kit-code__label {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-code__id {
    font-family: var(--kit-font-mono);
    overflow-wrap: anywhere;
    user-select: all;
  }
  /* An empty live region stays in the accessibility tree, so the outcome that arrives later is announced. */
  .kit-code__feedback:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
