import { error } from '@sveltejs/kit';
import { pages } from '../../../lib/content';
import type { PageServerLoad } from './$types';

// A content-managed page: an unknown slug answers 404.
export const load: PageServerLoad = ({ params }) => {
  const page = pages.find((candidate) => candidate.slug === params.page);
  if (!page) error(404, 'Not found');
  return { slug: page.slug };
};
