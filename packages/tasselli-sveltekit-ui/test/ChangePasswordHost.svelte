<script lang="ts">
  // Mounts a ChangePassword inside a UiProvider, with a StepUpDialog when asked, for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import ChangePassword from '../src/ChangePassword.svelte';
  import StepUpDialog from '../src/StepUpDialog.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { ChangePasswordProps } from '../src/props.js';

  let { config = {}, form = {}, dialog = false }: { config?: UiConfig; form?: ChangePasswordProps; dialog?: boolean } = $props();
</script>

<UiProvider {...config}>
  {#if dialog}<StepUpDialog />{/if}
  <ChangePassword {...form} />
</UiProvider>
