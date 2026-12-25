import { realtimeBff } from '../../lib/server/realtime';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => ({ csrf: await realtimeBff.layer.withContext(event, (context) => realtimeBff.layer.csrfToken(event, context)) });
