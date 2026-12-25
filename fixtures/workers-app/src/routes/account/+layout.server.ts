import { error, redirect } from '@sveltejs/kit';
import { realtimeBff } from '../../lib/server/realtime';
import type { LayoutServerLoad } from './$types';

// A page for signed-in people, as a product guards one. SvelteKit answers as soon as this load throws, while the load of the
// page beside it is still at work: Workers end the request there (dropped-smoke.mjs).
export const load: LayoutServerLoad = async (event) => {
  const state = await realtimeBff.layer.withContext(event, (context) => realtimeBff.session.readState(event, context));
  if (state.status === 'unavailable') error(state.error.status, 'Unavailable');
  if (state.status !== 'authenticated') redirect(303, '/sign-in');
  return { userId: state.identity.userId };
};
