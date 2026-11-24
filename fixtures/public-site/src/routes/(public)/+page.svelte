<script lang="ts">
  import { page } from '$app/state';
  import { organization, website } from '@fabricatorsltd/tasselli-sveltekit-seo/schema';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { m } from '../../lib/messages';
  import { posts } from '../../lib/content';
  import { localizedPath } from '@fabricatorsltd/tasselli-sveltekit-seo/head';
  import { routes } from '../../lib/routes';

  const locale = $derived(page.data.seo.locale as string);
  const origin = $derived(page.data.seo.origin as string);
  const graph = $derived([
    organization({ name: m.site_name(undefined, { locale }), url: origin }),
    website({ name: m.site_name(undefined, { locale }), url: origin, inLanguage: locale }),
  ]);
</script>

<Seo title={m.home_title} description={m.home_description} siteName={m.site_name} jsonLd={graph} />

<main>
  <h1>{m.home_heading(undefined, { locale })}</h1>
  <p>{m.home_body(undefined, { locale })}</p>
  <ul>
    {#each posts as post (post.slug)}
      <li><a href={localizedPath(routes, 'blog', locale, { params: { slug: post.slug } })}>{post.title(undefined, { locale })}</a></li>
    {/each}
  </ul>
</main>
