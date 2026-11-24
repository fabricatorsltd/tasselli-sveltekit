import { formatInstant } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => ({
  presentation: locals.presentation,
  released: formatInstant('2026-07-01T12:00:00Z', { dateStyle: 'medium', timeStyle: 'short', hour12: false }),
});
