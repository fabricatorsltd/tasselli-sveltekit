import { robotsHandler } from '@fabricatorsltd/tasselli-sveltekit-seo/robots';
import { routes } from '../../lib/routes';

export const GET = robotsHandler({ routes, sitemap: 'https://app.example/sitemap.xml' });
