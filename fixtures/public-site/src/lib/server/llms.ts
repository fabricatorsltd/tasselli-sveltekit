import type { RequestEvent } from '@sveltejs/kit';
import { llmsHandler } from '@fabricatorsltd/tasselli-sveltekit-seo/llms';
import { m } from '../messages';
import { routes } from '../routes';
import { config } from './bff';

export const llms = llmsHandler<RequestEvent>({
  routes,
  origin: (event) => config(event).publicOrigin,
  outline: {
    title: m.site_name,
    summary: m.llms_summary,
    sections: [
      {
        title: m.llms_section,
        links: [
          { route: 'pricing', title: m.nav_pricing, description: m.pricing_description },
          { route: '/docs/[...rest]', title: m.nav_docs, description: m.docs_description },
          { route: 'legal', title: m.nav_legal },
        ],
      },
    ],
  },
});

