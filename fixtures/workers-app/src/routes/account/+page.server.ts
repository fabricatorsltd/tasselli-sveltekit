import { realtimeBff } from '../../lib/server/realtime';
import type { PageServerLoad } from './$types';

// Binds a new browser, or refreshes a session about to lapse, before its call: both hold the browser's lock meanwhile.
export const load: PageServerLoad = async (event) => {
  await realtimeBff.layer.withContext(event, (context) => realtimeBff.session.authenticatedUpstream(event, context, '/notifications/scopes'));
};
