<script lang="ts">
  import './theme.css';
  import { onDestroy, type Snippet } from 'svelte';
  import { getUiContext } from './context.js';
  import Button from './Button.svelte';

  // A value the person copies (a secret, an address, a list of codes), with a copy button whose result is announced.
  // When the clipboard is refused the value is selected, so it can be copied by hand. With `download` a second button
  // saves a text file: its content is built on the press and its object URL is revoked once the download has started
  // (and at the latest when the component goes), so the value does not outlive the page. Not exported.
  let {
    name,
    value,
    download,
    children,
    class: className,
  }: { name: string; value: string; download?: { filename: string; content: () => string }; children?: Snippet; class?: string } = $props();

  const ui = getUiContext();
  let outcome = $state<'idle' | 'copied' | 'failed' | 'downloaded'>('idle');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let element = $state<HTMLElement>();
  let link: string | undefined;
  let revoking: ReturnType<typeof setTimeout> | undefined;

  onDestroy(() => {
    clearTimeout(timer);
    release();
  });

  function release() {
    clearTimeout(revoking);
    if (link !== undefined) URL.revokeObjectURL(link);
    link = undefined;
  }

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

  function save() {
    if (!download || !element) return;
    clearTimeout(timer);
    release();
    const page = element.ownerDocument;
    link = URL.createObjectURL(new Blob([download.content()], { type: 'text/plain;charset=utf-8' }));
    const anchor = page.createElement('a');
    anchor.href = link;
    anchor.download = download.filename;
    anchor.hidden = true;
    page.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Revoked on the next task rather than in this one, a margin for a browser that reads the URL after the click
    // returns. Not proven outside Chromium.
    revoking = setTimeout(release, 0);
    outcome = 'downloaded';
    timer = setTimeout(() => (outcome = 'idle'), 4000);
  }
</script>

<div class={['kit-copy', className]}>
  <div bind:this={element} class="kit-copy__value">{#if children}{@render children()}{:else}<code>{value}</code>{/if}</div>
  <div class="kit-copy__actions">
    <Button small aria-label={ui.t('kit.copy.copy_label', { name })} onclick={copy}>{ui.t('kit.copy.copy')}</Button>
    {#if download}<Button small aria-label={ui.t('kit.copy.download_label', { name })} onclick={save}>{ui.t('kit.copy.download')}</Button>{/if}
  </div>
  <span class="kit-copy__feedback" role="status">{outcome === 'copied' ? ui.t('kit.copy.copied') : outcome === 'failed' ? ui.t('kit.copy.failed') : outcome === 'downloaded' ? ui.t('kit.copy.downloaded', { file: download?.filename ?? '' }) : ''}</span>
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
  .kit-copy__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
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
