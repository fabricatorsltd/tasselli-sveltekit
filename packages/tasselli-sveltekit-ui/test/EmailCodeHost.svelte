<script lang="ts">
  // Mounts an EmailConfirmationCode inside a UiProvider, and a bare EmailCodeInput, for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import EmailConfirmationCode from '../src/EmailConfirmationCode.svelte';
  import EmailCodeInput from '../src/EmailCodeInput.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { EmailCodeFormat, EmailConfirmationCodeProps } from '../src/props.js';

  let { config = {}, flow = {}, input }: { config?: UiConfig; flow?: EmailConfirmationCodeProps; input?: EmailCodeFormat } = $props();
  let value = $state('');
  let typed = $state('');
</script>

<UiProvider {...config}>
  {#if input}
    <EmailCodeInput label="Code" format={input} bind:value oncode={(code) => (typed = code)} />
    <output data-testid="value">{value}</output>
    <output data-testid="code">{typed}</output>
  {:else}
    <EmailConfirmationCode {...flow} />
  {/if}
</UiProvider>
