import { realtime } from '../../../../lib/server/realtime';
import type { RequestHandler } from './$types';

const clock = Date.now;

// The upgrade of a socket, which takes no query of its own. `answer` and `later` do what they do in ../hold: the request
// ends after that many ms, whatever the hub does, and the clock of the isolate is that many ms ahead while it runs.
export const GET: RequestHandler = async (event) => {
  const { answer, later } = Object.fromEntries(event.url.searchParams);
  if (later !== undefined) Date.now = () => clock() + Number(later);
  try {
    const url = new URL('/realtime/notices', event.url);
    const headers = new Headers(event.request.headers);
    for (const [name, value] of Object.entries({ upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', origin: url.origin })) headers.set(name, value);
    const connect = Promise.resolve(realtime.handle({ event: { ...event, url, request: new Request(url, { headers }) }, resolve: async () => new Response(null, { status: 404 }) }));
    return await (answer === undefined ? connect : Promise.race([connect, new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(null, { status: 202 })), Number(answer)))]));
  } finally {
    if (later !== undefined) Date.now = clock;
  }
};
