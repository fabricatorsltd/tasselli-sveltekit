import { llms } from '../../../lib/server/llms';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => llms(event);
