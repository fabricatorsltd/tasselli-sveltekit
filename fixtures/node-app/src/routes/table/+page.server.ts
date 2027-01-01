import type { PageServerLoad } from './$types';

// `?strict`: the page under a policy that refuses style attributes.
export const load: PageServerLoad = ({ url, setHeaders }) => {
  if (url.searchParams.has('strict')) setHeaders({ 'content-security-policy': "style-src-attr 'none'" });
};
