<script lang="ts">
  // Mounts an AuthFlow inside a UiProvider and shows the bound mode and token, for the component tests.
  import { untrack } from 'svelte';
  import UiProvider from '../src/UiProvider.svelte';
  import AuthFlow from '../src/AuthFlow.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { AuthFlowMode, AuthFlowProps } from '../src/props.js';

  let { config = {}, flow = {}, mode: initialMode = 'login', token: initialToken = '' }: { config?: UiConfig; flow?: AuthFlowProps; mode?: AuthFlowMode; token?: string } = $props();
  let mode = $state<AuthFlowMode>(untrack(() => initialMode));
  let token = $state(untrack(() => initialToken));

  /** Moves the bound mode from outside, as a product's own navigation does. */
  export function setMode(next: AuthFlowMode) {
    mode = next;
  }
</script>

<UiProvider {...config}>
  <AuthFlow {...flow} bind:mode bind:token />
</UiProvider>
<output data-testid="mode">{mode}</output>
<output data-testid="token">{token}</output>
