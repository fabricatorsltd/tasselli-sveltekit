<script lang="ts">
  // Mounts an EmailConfirmation inside a UiProvider and shows the bound token, for the component tests.
  import { untrack } from 'svelte';
  import UiProvider from '../src/UiProvider.svelte';
  import EmailConfirmation from '../src/EmailConfirmation.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { EmailConfirmationProps } from '../src/props.js';

  let { config = {}, flow = {}, token: initialToken = '' }: { config?: UiConfig; flow?: EmailConfirmationProps; token?: string } = $props();
  let token = $state(untrack(() => initialToken));
</script>

<UiProvider {...config}>
  <EmailConfirmation {...flow} bind:token />
</UiProvider>
<output data-testid="token">{token}</output>
