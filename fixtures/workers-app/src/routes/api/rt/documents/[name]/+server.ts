import { fileResponse } from '@tasselli/sveltekit-bff/files';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';
import { realtimeBff } from '../../../../../lib/server/realtime';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  try {
    const path = `/documents/${encodeURIComponent(event.params.name)}/content`;
    return await realtimeBff.layer.withContext(event, async (context) => fileResponse(await realtimeBff.session.call(event, context, path), { inline: event.url.searchParams.has('inline') }));
  } catch (error) {
    return errorResponse(error, event);
  }
};
