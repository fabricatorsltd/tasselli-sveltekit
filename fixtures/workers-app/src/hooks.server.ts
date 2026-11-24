import { getRequestEvent } from '$app/server';
import { createHandle, createHandleError } from '@fabricatorsltd/tasselli-sveltekit-bff/hooks';
import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';
import { pageMarkup } from './lib/accessibility';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';

usePresentation(() => getRequestEvent().locals.presentation);

// On Workers the request URL carries the Host the edge received (Miniflare also rewrites the Host header).
export const handle = createHandle({ config, routes, trace: { trust: 'cf-ray' }, hostCheck: 'url', pageMarkup });
export const handleError = createHandleError();
