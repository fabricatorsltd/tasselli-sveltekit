import { linkPageHeaders } from '@fabricatorsltd/tasselli-sveltekit-bff/links';
import type { PageServerLoad } from './$types';

// The page an emailed confirmation link opens: no Referer, no cache, not indexed. The token is in the fragment, which
// this load never sees.
export const load: PageServerLoad = ({ setHeaders }) => {
  setHeaders(linkPageHeaders);
};
