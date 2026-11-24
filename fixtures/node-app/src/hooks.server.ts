import { getRequestEvent } from '$app/server';
import { createHandle, createHandleError } from '@fabricatorsltd/tasselli-sveltekit-bff/hooks';
import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';
import { pageMarkup } from './lib/accessibility';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';

usePresentation(() => getRequestEvent().locals.presentation);

export const handle = createHandle({ config, routes, pageMarkup });
export const handleError = createHandleError();
