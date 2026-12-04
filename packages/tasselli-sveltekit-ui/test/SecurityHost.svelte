<script lang="ts">
  // Mounts a SecurityPanel inside a UiProvider, with a StepUpDialog when asked, for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import SecurityPanel from '../src/SecurityPanel.svelte';
  import StepUpDialog from '../src/StepUpDialog.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { SecurityPanelProps, StepUpDialogProps } from '../src/props.js';

  let { config = {}, panel = {}, dialog = false }: { config?: UiConfig; panel?: Partial<SecurityPanelProps>; dialog?: boolean | StepUpDialogProps } = $props();
</script>

<UiProvider {...config}>
  {#if dialog}<StepUpDialog {...dialog === true ? {} : dialog} />{/if}
  <SecurityPanel {...panel} />
</UiProvider>
