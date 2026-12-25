import { json } from '@sveltejs/kit';
import { withUpload } from '@tasselli/sveltekit-bff/files';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';
import { downloads, realtimeBff } from '../../../../lib/server/realtime';
import type { RequestHandler } from './$types';

export const GET = () => json(downloads);

const clock = Date.now;

// An upload. `answer` and `later` do what they do in ../hold: the request ends after that many ms, whatever its upload is
// doing, and the clock of the isolate is that many ms ahead while the request runs. `stepUp` sends the file with a step-up,
// and `proof` holds one for it first.
export const POST: RequestHandler = async (event) => {
  const { answer, later, stepUp, proof } = Object.fromEntries(event.url.searchParams);
  if (later !== undefined) Date.now = () => clock() + Number(later);
  try {
    if (proof !== undefined) await realtimeBff.layer.withContext(event, async (context) => realtimeBff.elevation.holdProof(context, { proof }, event));
    const call = stepUp === undefined
      ? withUpload(realtimeBff, event, '/documents', async (context, file) =>
          json((await realtimeBff.session.authenticatedUpstream(event, context, '/documents', { method: 'POST', ...file })).data))
      : withUpload(realtimeBff, event, '/documents', async (context, file) =>
          json((await realtimeBff.elevation.stepUpWrite(event, context, '/documents', undefined, { ...file })).data), { stepUp: true });
    return await (answer === undefined ? call : Promise.race([call, new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(null, { status: 202 })), Number(answer)))]));
  } catch (error) {
    return errorResponse(error, event);
  } finally {
    if (later !== undefined) Date.now = clock;
  }
};
