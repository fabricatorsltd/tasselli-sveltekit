import { error } from '@sveltejs/kit';
import { docs } from '../../../../lib/content';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ params }) => {
  if (params.rest !== '' && !docs.some((doc) => doc.path === params.rest)) error(404, 'Not found');
  return { path: params.rest };
};
