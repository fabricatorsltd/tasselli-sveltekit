import type { RequestEvent } from '@sveltejs/kit';
import { robotsHandler } from '@fabricatorsltd/tasselli-sveltekit-seo/robots';
import { aiCrawlers, routes } from '../../lib/routes';
import { config } from '../../lib/server/bff';
import type { RequestHandler } from './$types';

const robots = robotsHandler<RequestEvent>({ routes, aiCrawlers, sitemap: (event) => `${config(event).publicOrigin}/sitemap.xml` });

export const GET: RequestHandler = (event) => robots(event);
