<script lang="ts">
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import EmailConfirmationCode from '@tasselli/sveltekit-ui/EmailConfirmationCode.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const client = createClient();
</script>

<UiProvider {client}>
  <EmailConfirmationCode page={data.email} form={form ?? null} />
</UiProvider>
