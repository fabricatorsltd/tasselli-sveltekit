<script lang="ts">
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import LinkPassword from '@tasselli/sveltekit-ui/LinkPassword.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';

  const client = createClient();
</script>

<UiProvider {client}>
  <LinkPassword rule={{ min: 12, max: 128 }} />
</UiProvider>
