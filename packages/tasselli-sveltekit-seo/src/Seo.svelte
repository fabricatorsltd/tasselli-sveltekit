<script lang="ts">
  import type {} from '@sveltejs/kit';
  import { page } from '$app/state';
  import { headTags, type SeoData, type SeoProps } from './head.js';

  let { data, title, description, image, type, twitterCard, siteName, jsonLd, markdown }: SeoProps = $props();

  const tags = $derived.by(() => {
    const resolved = data ?? (page.data as { seo?: SeoData }).seo;
    if (!resolved) throw new Error('<Seo> needs the data of seo(routes, event, { origin }) in the page data (page.data.seo) or in its data prop.');
    return headTags(resolved, { title, description, image, type, twitterCard, siteName, jsonLd, markdown });
  });
</script>

<svelte:head>
  {#each tags as tag, index (index)}
    {#if tag.tag === 'title'}
      <title>{tag.text}</title>
    {:else if tag.tag === 'meta'}
      {#if tag.name !== undefined}
        <meta name={tag.name} content={tag.content} />
      {:else}
        <meta property={tag.property} content={tag.content} />
      {/if}
    {:else if tag.tag === 'link'}
      <link rel={tag.rel} href={tag.href} hreflang={tag.hreflang} type={tag.type} />
    {:else}
      {@html tag.html}
    {/if}
  {/each}
</svelte:head>
