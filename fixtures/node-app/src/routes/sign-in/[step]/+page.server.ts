import { csrfOf } from '../../../lib/server/csrf';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => ({ csrf: await csrfOf(event) });
