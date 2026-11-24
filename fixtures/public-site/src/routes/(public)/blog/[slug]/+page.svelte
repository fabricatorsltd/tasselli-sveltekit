<script lang="ts">
  import { page } from '$app/state';
  import { article, breadcrumbList } from '@fabricatorsltd/tasselli-sveltekit-seo/schema';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { posts } from '../../../../lib/content';
  import { m } from '../../../../lib/messages';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const locale = $derived(page.data.seo.locale as string);
  const post = $derived(posts.find((candidate) => candidate.slug === data.slug)!);
  const graph = $derived([
    breadcrumbList([{ name: m.site_name(undefined, { locale }), url: page.data.seo.origin }, { name: m.nav_blog(undefined, { locale }), url: page.data.seo.canonical }]),
    article({ headline: post.title(undefined, { locale }), url: page.data.seo.canonical, datePublished: post.published, author: { name: 'Acme' }, inLanguage: locale }),
  ]);
</script>

<Seo
  title={(inputs, options) => post.title(inputs, options)}
  description={(inputs, options) => post.body(inputs, options)}
  siteName={m.site_name}
  type="article"
  jsonLd={graph}
/>

<main>
  <h1>{post.title(undefined, { locale })}</h1>
  <p>{post.body(undefined, { locale })}</p>
  <p><time datetime={post.published}>{post.published}</time></p>
</main>
