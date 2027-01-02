<script lang="ts">
  // Mounts a component inside a UiProvider for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import ConfirmDialog from '../src/ConfirmDialog.svelte';
  import CopyValue from '../src/CopyValue.svelte';
  import Feedback from '../src/Feedback.svelte';
  import Notice from '../src/Notice.svelte';
  import Toast from '../src/Toast.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ConfirmDialogProps } from '../src/confirm.js';
  import type { CopyValueProps, NoticeProps } from '../src/props.js';

  let { config = {}, confirm, copy, notice, feedback, toast = false }: { config?: UiConfig; confirm?: ConfirmDialogProps; copy?: CopyValueProps; notice?: NoticeProps; feedback?: { error?: string; code?: string }; toast?: boolean } = $props();
</script>

<UiProvider {...config}>
  {#if confirm}<ConfirmDialog {...confirm} />{/if}
  {#if copy}<CopyValue {...copy} />{/if}
  {#if notice}<Notice {...notice} />{/if}
  {#if feedback}<Feedback {...feedback} />{/if}
  {#if toast}<Toast />{/if}
</UiProvider>
