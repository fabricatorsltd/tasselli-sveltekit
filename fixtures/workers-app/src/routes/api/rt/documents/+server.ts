import { json } from '@sveltejs/kit';
import { withUpload } from '@tasselli/sveltekit-bff/files';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';
import { downloads, realtimeBff } from '../../../../lib/server/realtime';
import type { RequestHandler } from './$types';

export const GET = () => json(downloads);

const clock = Date.now;

// An upload. `answer` and `later` do what they do in ../hold: the request ends after that many ms, whatever its upload is
// doing, and the clock of the isolate is that many ms ahead while the request runs.
export const POST: RequestHandler = async (event) => {
  const { answer, later } = Object.fromEntries(event.url.searchParams);
  if (later !== undefined) Date.now = () => clock() + Number(later);
  try {
    const call = withUpload(realtimeBff, event, '/documents', async (context, file) =>
      json((await realtimeBff.session.authenticatedUpstream(event, context, '/documents', { method: 'POST', ...file })).data));
    return await (answer === undefined ? call : Promise.race([call, new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(null, { status: 202 })), Number(answer)))]));
  } catch (error) {
    return errorResponse(error, event);
  } finally {
    if (later !== undefined) Date.now = clock;
  }
};
