import { routePolicy } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { routes } from '../lib/routes';
import type { LayoutServerLoad } from './$types';

// A route group does not skip the root layout, so this load returns early for public routes: no private data in the
// document and no cookie for a crawler.
export const load: LayoutServerLoad = ({ locals, url }) => {
  if (routePolicy(routes, url).visibility === 'public') return {};
  return { user: locals.user ?? null };
};
