import { error } from '@sveltejs/kit';
import { posts } from '../../../../lib/content';
import type { PageServerLoad } from './$types';

// Malformed or unknown input answers 404, never 500.
export const load: PageServerLoad = ({ params }) => {
  const post = posts.find((candidate) => candidate.slug === params.slug);
  if (!post) error(404, 'Not found');
  return { slug: post.slug };
};
