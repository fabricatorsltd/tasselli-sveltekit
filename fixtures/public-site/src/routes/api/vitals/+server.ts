import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

// The product endpoint of the web vitals reporter. This one keeps the last reports in memory for the fixture's test.
const received: unknown[] = [];

export const POST: RequestHandler = async ({ request }) => {
  const report = await request.json();
  if (received.length < 50) received.push(report);
  return new Response(null, { status: 204 });
};

export const GET: RequestHandler = () => json(received);
