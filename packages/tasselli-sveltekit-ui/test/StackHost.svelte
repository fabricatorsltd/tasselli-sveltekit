<script lang="ts">
  // Two StepUpDialogs in one UiProvider, each mounted on demand, and a ConfirmDialog that asks for a step-up.
  import UiProvider from '../src/UiProvider.svelte';
  import StepUpDialog from '../src/StepUpDialog.svelte';
  import ConfirmDialog from '../src/ConfirmDialog.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ConfirmDialogProps } from '../src/confirm.js';

  let { config = {}, older = true, newer = true, confirm }: { config?: UiConfig; older?: boolean; newer?: boolean; confirm: ConfirmDialogProps } = $props();
</script>

<UiProvider {...config}>
  {#if older}<StepUpDialog title="Older check" />{/if}
  {#if newer}<StepUpDialog title="Newer check" />{/if}
  <ConfirmDialog {...confirm} />
</UiProvider>
