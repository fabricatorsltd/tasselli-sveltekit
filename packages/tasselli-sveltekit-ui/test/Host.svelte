<script lang="ts">
  // Mounts a component inside a UiProvider for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import ConfirmDialog from '../src/ConfirmDialog.svelte';
  import Toast from '../src/Toast.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ConfirmDialogProps } from '../src/confirm.js';

  let { config = {}, confirm, toast = false }: { config?: UiConfig; confirm?: ConfirmDialogProps; toast?: boolean } = $props();
</script>

<UiProvider {...config}>
  {#if confirm}<ConfirmDialog {...confirm} />{/if}
  {#if toast}<Toast />{/if}
</UiProvider>
