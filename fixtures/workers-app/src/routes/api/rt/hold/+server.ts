import { json } from '@sveltejs/kit';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';
import { realtimeBff } from '../../../../lib/server/realtime';
import type { RequestHandler } from './$types';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clock = Date.now;

// A call that keeps the browser's lock for `hold` ms and answers from when to when it had it. With `answer` the request ends
// after that many ms, whatever its call is doing: Workers drop it there, holding the lock or waiting for it. `later` moves
// the clock of the isolate on by that many ms while the request runs. With `renew` the call refreshes the session first.
export const POST: RequestHandler = async (event) => {
  const { hold, answer, later, renew } = Object.fromEntries(event.url.searchParams);
  if (later !== undefined) Date.now = () => clock() + Number(later);
  try {
    const call = realtimeBff.layer.withContext(event, async (context) => {
      const from = Date.now();
      if (renew !== undefined) await realtimeBff.session.refresh(event, context);
      await sleep(Number(hold));
      return json({ from, to: Date.now() });
    });
    return await (answer === undefined ? call : Promise.race([call, sleep(Number(answer)).then(() => new Response(null, { status: 202 }))]));
  } catch (error) {
    return errorResponse(error, event);
  } finally {
    if (later !== undefined) Date.now = clock;
  }
};
