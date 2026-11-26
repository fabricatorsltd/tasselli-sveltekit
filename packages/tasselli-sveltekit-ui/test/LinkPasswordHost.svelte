<script lang="ts">
  // Mounts a LinkPassword inside a UiProvider and shows the bound token, for the component tests.
  import { untrack } from 'svelte';
  import UiProvider from '../src/UiProvider.svelte';
  import LinkPassword from '../src/LinkPassword.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { LinkPasswordProps } from '../src/props.js';

  let { config = {}, flow = {}, token: initialToken = '' }: { config?: UiConfig; flow?: LinkPasswordProps; token?: string } = $props();
  let token = $state(untrack(() => initialToken));
</script>

<UiProvider {...config}>
  <LinkPassword {...flow} bind:token />
</UiProvider>
<output data-testid="token">{token}</output>
