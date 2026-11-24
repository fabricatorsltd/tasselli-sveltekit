<script lang="ts">
  import { page } from '$app/state';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { pages } from '../../../lib/content';
  import { m } from '../../../lib/messages';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const locale = $derived(page.data.seo.locale as string);
  const content = $derived(pages.find((candidate) => candidate.slug === data.slug)!);
</script>

<Seo title={(inputs, options) => content.title(inputs, options)} description={(inputs, options) => content.body(inputs, options)} siteName={m.site_name} />

<main>
  <h1>{content.title(undefined, { locale })}</h1>
  <p>{content.body(undefined, { locale })}</p>
</main>
