<script lang="ts">
  // The ceremony components against the real presentation client; the spec answers the `/api` calls it makes
  // (page.route), so the wire shapes are the BFF's. `?scene=` picks what the page shows.
  import { createClient } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
  import AuthFlow from '@fabricatorsltd/tasselli-sveltekit-ui/AuthFlow.svelte';
  import ConfirmDialog from '@fabricatorsltd/tasselli-sveltekit-ui/ConfirmDialog.svelte';
  import EmailConfirmation from '@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte';
  import LinkPassword from '@fabricatorsltd/tasselli-sveltekit-ui/LinkPassword.svelte';
  import SecurityPanel from '@fabricatorsltd/tasselli-sveltekit-ui/SecurityPanel.svelte';
  import StepUpDialog from '@fabricatorsltd/tasselli-sveltekit-ui/StepUpDialog.svelte';
  import UiProvider from '@fabricatorsltd/tasselli-sveltekit-ui/UiProvider.svelte';

  const scene = new URLSearchParams(location.search).get('scene') ?? 'stepup';
  const client = createClient();
  let result = $state('none');
  let panel = $state(true);
</script>

<UiProvider {client}>
  <main>
    {#if scene === 'stepup'}
      <button type="button" data-testid="before">Before</button>
      <StepUpDialog />
      <ConfirmDialog title="Delete protected?" label="Protected delete" action={() => client.operation('/protected')} onDone={() => (result = 'deleted')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'auth'}
      <AuthFlow providers={['google']} providerLabel={() => 'Google'} onSignedIn={() => (result = 'signed-in')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'auth-identifier'}
      <AuthFlow passkeyByLogin onSignedIn={() => (result = 'signed-in')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'confirm-email'}
      <EmailConfirmation onConfirmed={() => (result = 'confirmed')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'security'}
      <StepUpDialog />
      {#if panel}<SecurityPanel sessions={false} />{/if}
      <button type="button" onclick={() => (panel = false)}>Close the panel</button>
    {:else if scene === 'link-password'}
      <LinkPassword onDone={() => (result = 'saved')} />
      <output data-testid="result">{result}</output>
    {/if}
  </main>
</UiProvider>
