import { seo } from '@fabricatorsltd/tasselli-sveltekit-seo/head';
import { routes } from '../../lib/routes';
import { config } from '../../lib/server/bff';
import type { LayoutServerLoad } from './$types';

// The head URLs (canonical, hreflang) come from the route table and the configured origin, never from the Host.
export const load: LayoutServerLoad = (event) => ({ seo: seo(routes, event, { origin: config(event).publicOrigin }) });
