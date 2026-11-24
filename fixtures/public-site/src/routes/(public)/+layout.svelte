<script lang="ts">
  import { page } from '$app/state';
  import { localizedPath } from '@fabricatorsltd/tasselli-sveltekit-seo/head';
  import { routePolicy } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
  import { reportWebVitals } from '@fabricatorsltd/tasselli-sveltekit-seo/vitals';
  import { onMount } from 'svelte';
  import { m } from '../../lib/messages';
  import { routes } from '../../lib/routes';

  let { children } = $props();

  const locale = $derived(page.data.seo.locale as string);
  const link = (id: string, params?: Record<string, string>) => localizedPath(routes, id, locale, { params });
  const others = $derived(page.data.seo.alternates.filter((entry: { hreflang: string }) => entry.hreflang !== 'x-default' && entry.hreflang !== locale));

  // Field metrics for the public pages: one request per metric to the product endpoint, never for a private page the
  // visitor navigated to before the metric was sent. The page's route decides, as on the server.
  onMount(() => void reportWebVitals({ endpoint: '/api/vitals', include: () => routePolicy(routes, { url: page.url, route: page.route }).visibility === 'public' }));
</script>

<header>
  <a href={link('/')}>{m.site_name(undefined, { locale })}</a>
  <nav aria-label="Main">
    <a href={link('pricing')}>{m.nav_pricing(undefined, { locale })}</a>
    <a href={link('blog', { slug: 'first-post' })}>{m.nav_blog(undefined, { locale })}</a>
    <a href={link('/docs/[...rest]')}>{m.nav_docs(undefined, { locale })}</a>
    <a href={link('legal')}>{m.nav_legal(undefined, { locale })}</a>
    <a href={link('/[page]', { page: 'about' })}>{m.nav_about(undefined, { locale })}</a>
    <a href="/login">{m.nav_signin(undefined, { locale })}</a>
  </nav>
  <p>
    {#each others as other (other.hreflang)}
      <a href={other.href} hreflang={other.hreflang} lang={other.hreflang}>{other.hreflang.toUpperCase()}</a>
    {/each}
  </p>
</header>

{@render children()}
