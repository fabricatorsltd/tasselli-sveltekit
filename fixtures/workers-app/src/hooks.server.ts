import { getRequestEvent } from '$app/server';
import { sequence } from '@sveltejs/kit/hooks';
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';
import { pageMarkup } from './lib/accessibility';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';
import { realtime } from './lib/server/realtime';

usePresentation(() => getRequestEvent().locals.presentation);

// On Workers the request URL carries the Host the edge received (Miniflare also rewrites the Host header).
// The realtime handle first: its 101 passes no presentation, cache or security header work.
export const handle = sequence(realtime.handle, createHandle({ config, routes, trace: { trust: 'cf-ray' }, hostCheck: 'url', pageMarkup }));
export const handleError = createHandleError();
