import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

// A write of the product's own, which checks no origin itself.
const write: RequestHandler = ({ request }) => json({ written: request.method });

export const POST = write;
export const PUT = write;
export const PATCH = write;
export const DELETE = write;

/** The product calls its own route on the server. */
export const GET: RequestHandler = ({ fetch }) => fetch('/api/product-write', { method: 'POST', headers: { origin: 'https://elsewhere.example', 'content-type': 'application/json' }, body: '{}' });
