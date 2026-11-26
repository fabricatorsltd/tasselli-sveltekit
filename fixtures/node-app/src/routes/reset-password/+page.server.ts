import { linkPageHeaders } from '@fabricatorsltd/tasselli-sveltekit-bff/links';
import type { PageServerLoad } from './$types';

// The page an emailed reset link opens: no Referer, no cache, not indexed.
export const load: PageServerLoad = ({ setHeaders }) => {
  setHeaders(linkPageHeaders);
};
