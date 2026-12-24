import { json } from '@sveltejs/kit';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';
import { bindingTransport } from '../../../../lib/server/bff';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  try {
    const result = await bindingTransport.upstream<{ value: unknown }>(event, `/orders/${encodeURIComponent(event.params.id)}`);
    return json(result.data.value, { headers: result.headers });
  } catch (error) {
    return errorResponse(error, event);
  }
};
