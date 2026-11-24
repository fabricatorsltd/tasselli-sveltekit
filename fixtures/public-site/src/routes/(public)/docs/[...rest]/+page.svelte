<script lang="ts">
  import { page } from '$app/state';
  import { localizedPath } from '@fabricatorsltd/tasselli-sveltekit-seo/head';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { docs } from '../../../../lib/content';
  import { m } from '../../../../lib/messages';
  import { routes } from '../../../../lib/routes';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const locale = $derived(page.data.seo.locale as string);
  const doc = $derived(docs.find((candidate) => candidate.path === data.path));
</script>

<Seo
  title={doc ? (inputs, options) => `${doc.title(inputs, options)} | ${m.site_name(inputs, options)}` : m.docs_title}
  description={doc ? (inputs, options) => doc.body(inputs, options) : m.docs_description}
  siteName={m.site_name}
/>

<main>
  {#if doc}
    <h1>{doc.title(undefined, { locale })}</h1>
    <p>{doc.body(undefined, { locale })}</p>
  {:else}
    <h1>{m.docs_heading(undefined, { locale })}</h1>
    <ul>
      {#each docs as entry (entry.path)}
        <li><a href={localizedPath(routes, '/docs/[...rest]', locale, { params: { rest: entry.path } })}>{entry.title(undefined, { locale })}</a></li>
      {/each}
    </ul>
  {/if}
</main>
