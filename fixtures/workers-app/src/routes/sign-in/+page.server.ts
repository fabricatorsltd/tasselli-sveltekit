import { realtimeBff } from '../../lib/server/realtime';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) =>
  realtimeBff.layer.withContext(event, async (context) => ({ csrf: await realtimeBff.layer.csrfToken(event, context), ended: context.product.ended }));
