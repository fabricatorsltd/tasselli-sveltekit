<script lang="ts">
  import { createClient } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
  import EmailConfirmation from '@fabricatorsltd/tasselli-sveltekit-ui/EmailConfirmation.svelte';
  import UiProvider from '@fabricatorsltd/tasselli-sveltekit-ui/UiProvider.svelte';

  const client = createClient();
</script>

<UiProvider {client}>
  <EmailConfirmation />
</UiProvider>
