import { robotsHandler } from '@tasselli/sveltekit-seo/robots';
import { routes } from '../../lib/routes';

export const GET = robotsHandler({ routes });
