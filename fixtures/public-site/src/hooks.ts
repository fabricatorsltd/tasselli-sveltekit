import { reroute as rerouteLocalized } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { routes } from './lib/routes';

// Maps /de/preise to /pricing, so src/routes holds one untranslated tree.
export const reroute = rerouteLocalized(routes);
