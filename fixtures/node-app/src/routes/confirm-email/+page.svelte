<script lang="ts">
  import { page } from '$app/state';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import EmailConfirmation from '@tasselli/sveltekit-ui/EmailConfirmation.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';

  const client = createClient();
</script>

<UiProvider {client}>
  <EmailConfirmation />
</UiProvider>
<!-- What the router holds as the address: the browser test checks the token never reached it. -->
<output data-testid="router-url">{page.url.href}</output>
