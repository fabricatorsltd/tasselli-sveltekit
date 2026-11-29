import { csrfOf } from '../../lib/server/csrf';
import type { LayoutServerLoad } from './$types';

// The sign-in page renders three server loads, which SvelteKit runs in parallel; each opens the context.
export const load: LayoutServerLoad = async (event) => ({ outerCsrf: await csrfOf(event) });
