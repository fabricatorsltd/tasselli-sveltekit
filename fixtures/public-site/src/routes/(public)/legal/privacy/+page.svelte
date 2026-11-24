<script lang="ts">
  import { page } from '$app/state';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { m } from '../../../../lib/messages';

  const locale = $derived(page.data.seo.locale as string);
</script>

<Seo title={m.legal_title} description={m.legal_description} siteName={m.site_name} />

<main>
  <h1>{m.legal_heading(undefined, { locale })}</h1>
  <p>{m.legal_body(undefined, { locale })}</p>
</main>
