<script lang="ts">
  // Mounts a component inside a UiProvider for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import ConfirmDialog from '../src/ConfirmDialog.svelte';
  import CopyValue from '../src/CopyValue.svelte';
  import Toast from '../src/Toast.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ConfirmDialogProps } from '../src/confirm.js';
  import type { CopyValueProps } from '../src/props.js';

  let { config = {}, confirm, copy, toast = false }: { config?: UiConfig; confirm?: ConfirmDialogProps; copy?: CopyValueProps; toast?: boolean } = $props();
</script>

<UiProvider {...config}>
  {#if confirm}<ConfirmDialog {...confirm} />{/if}
  {#if copy}<CopyValue {...copy} />{/if}
  {#if toast}<Toast />{/if}
</UiProvider>
