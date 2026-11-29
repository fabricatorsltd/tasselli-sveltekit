import { csrfOf } from '../../../lib/server/csrf';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async (event) => ({ innerCsrf: await csrfOf(event) });
