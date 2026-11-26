<script lang="ts">
  import { createClient } from '@fabricatorsltd/tasselli-sveltekit-presentation/client';
  import LinkPassword from '@fabricatorsltd/tasselli-sveltekit-ui/LinkPassword.svelte';
  import UiProvider from '@fabricatorsltd/tasselli-sveltekit-ui/UiProvider.svelte';

  const client = createClient();
</script>

<UiProvider {client}>
  <LinkPassword rule={{ min: 12, max: 128 }} />
</UiProvider>
