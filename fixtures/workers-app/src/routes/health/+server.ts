import { json } from '@sveltejs/kit';
import { visibleTraceId } from '@fabricatorsltd/tasselli-sveltekit-bff/trace';
import { bff } from '../../lib/server/bff';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ locals }) =>
  json({ traceId: visibleTraceId(locals.trace), presentation: locals.presentation, ceremonies: Object.keys(bff.ceremonies.table.entries).length });
