<script lang="ts">
  import { page } from '$app/state';
  import { breadcrumbList, faqPage } from '@fabricatorsltd/tasselli-sveltekit-seo/schema';
  import Seo from '@fabricatorsltd/tasselli-sveltekit-seo/Seo.svelte';
  import { m } from '../../../lib/messages';

  const locale = $derived(page.data.seo.locale as string);
  const graph = $derived([
    breadcrumbList([{ name: m.site_name(undefined, { locale }), url: page.data.seo.origin }, { name: m.nav_pricing(undefined, { locale }) }]),
    faqPage([{ question: m.faq_question(undefined, { locale }), answer: m.faq_answer(undefined, { locale }) }]),
  ]);
</script>

<Seo
  title={m.pricing_title}
  description={m.pricing_description}
  siteName={m.site_name}
  image={{ src: '/og/pricing.png', alt: m.pricing_image_alt, width: 1200, height: 630 }}
  jsonLd={graph}
/>

<main>
  <h1>{m.pricing_heading(undefined, { locale })}</h1>
  <p>{m.pricing_body(undefined, { locale })}</p>
  <h2>{m.faq_question(undefined, { locale })}</h2>
  <p>{m.faq_answer(undefined, { locale })}</p>
</main>
