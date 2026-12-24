<script lang="ts">
  // Mounts a StepUpDialog, and optionally a ConfirmDialog, inside a UiProvider for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import StepUpDialog from '../src/StepUpDialog.svelte';
  import ConfirmDialog from '../src/ConfirmDialog.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ConfirmDialogProps } from '../src/confirm.js';
  import type { StepUpDialogApi, StepUpDialogProps } from '../src/props.js';

  let { config = {}, dialog = {}, confirm, open = $bindable(false) }: { config?: UiConfig; dialog?: StepUpDialogProps; confirm?: ConfirmDialogProps; open?: boolean } = $props();
  let api = $state<StepUpDialogApi>();

  export function run(request?: { factor?: 'primary'; resume?: Record<string, string>; methods?: ('primary' | 'totp' | 'passkey' | 'deviceKeyApproval')[]; originalRequestId?: string; purpose?: 'accountChange'; accountChange?: { level?: string; methods?: string[] } }): Promise<boolean> {
    return api!.run(request);
  }

  export function close(): void {
    api!.close();
  }
</script>

<UiProvider {...config}>
  <StepUpDialog bind:this={api} bind:open {...dialog} />
  {#if confirm}<ConfirmDialog {...confirm} />{/if}
</UiProvider>
