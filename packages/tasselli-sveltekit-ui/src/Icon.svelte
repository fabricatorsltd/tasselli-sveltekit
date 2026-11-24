<script lang="ts">
  import { getUiContext, type UiIconName } from './context.js';

  // A decorative glyph: the product's resolver first, then a neutral built-in drawing.
  let { name, class: className }: { name: UiIconName; class?: string } = $props();

  const ui = getUiContext();
  const Custom = $derived(ui.icon?.(name));
  const paths: Record<UiIconName, string> = {
    close: 'M4 4l8 8M12 4l-8 8',
    'chevron-down': 'M3.5 6l4.5 4.5L12.5 6',
    info: 'M8 7v4.5M8 4.5v.01',
    success: 'M3.5 8.5l3 3 6-7',
    warning: 'M8 5v4M8 11.5v.01',
    error: 'M5.5 5.5l5 5M10.5 5.5l-5 5',
  };
</script>

{#if Custom}
  <Custom class={className} />
{:else}
  <svg class={className} viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    {#if name === 'info' || name === 'warning' || name === 'error'}
      <circle cx="8" cy="8" r="6.5" />
    {/if}
    <path d={paths[name]} />
  </svg>
{/if}
